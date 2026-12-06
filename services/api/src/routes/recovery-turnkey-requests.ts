/**
 * Recovering an account with its Turnkey guardian (recovery/turnkey-recovery.ts
 * holds the rules). Every route is a 404 while TURNKEY_GUARDIANS is off.
 *
 * The lost-device half, no Zold session (the device is new), each call
 * carrying the per-request secret the starting browser was given once
 * (`x-recovery-secret`), as for Zoldenburg recovery:
 * - POST /recovery/turnkey/requests {email}: start (or resume, with the
 *   secret); the account must have exactly one active Google/Apple guardian.
 *   Answers name no account, Safe or guardian (heldView): anyone who knows
 *   the email can start one.
 * - POST /recovery/turnkey/requests/:id/passkey: the new passkey, held on the
 *   request until the chain shows it as owner.
 * - GET  /recovery/turnkey/requests/:id[/digest]: status; the digest the
 *   guardian signs, recomputed from the module (the digest alone).
 * - GET  /recovery/turnkey/requests/:id/activity/:activityId: a pending
 *   signing activity, read in the request's guardian sub-org;
 * - POST /recovery/turnkey/requests/:id/signature {r,s,v}: Turnkey's answer;
 *   checked and relayed (multiConfirmRecovery, execute). The wait starts.
 * - POST /recovery/turnkey/requests/:id/finalize: after the wait.
 *
 * The owner's half, signed in: GET /users/:id/recovery/turnkey/requests (open
 * requests and the module's pending recovery, for the alert banner) and
 * POST …/requests/:rid/cancel before anything was signed. A recovery already
 * on chain is cancelled with the passkey (routes/recovery-candide.ts).
 */
import express from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { SECURITY } from "../config.js";
import { store, type RecoveryRequest, type User } from "../store.js";
import { describeError, redactedMessage } from "../http/log-cause.js";
import { hashSecret, presentedSecret, publicRecoveryRequest, secretMatchesHash } from "../recovery.js";
import {
  acceptTurnkeySignature,
  ownerWasAlerted,
  finalizeTurnkeyRecovery,
  isBeingSigned,
  syncTurnkeyFromChain,
  turnkeyGuardianFor,
  turnkeyRecoveryChain,
  turnkeyRecoveryDigest,
  type TurnkeyRecoveryChain,
} from "../recovery/turnkey-recovery.js";
import { passkeyAccountAddress, recoveryGracePeriodSeconds, webauthnOwnerFromJwk, type PasskeySafeDeploymentPlan } from "../wallet/candide.js";
import { TurnkeyGuardianError, turnkeyClient, turnkeyGuardiansEnabled, type TurnkeyGuardianClient } from "../wallet/turnkey.js";
import { issueChallenge, verifyRegistration } from "../webauthn.js";
import { wrap } from "./util.js";

export interface TurnkeyRecoveryDeps {
  requireUserSession: (req: express.Request, res: express.Response, userId: string) => Promise<unknown>;
  enabled?: () => boolean;
  /** The recovery module, or a stand-in under test. */
  chain?: TurnkeyRecoveryChain;
  /** Was the owner emailed about this request? (recovery/owner-alerts.ts) */
  ownerAlerted?: (r: RecoveryRequest) => boolean;
  /** Turnkey, or a stand-in under test. */
  turnkey?: () => Pick<TurnkeyGuardianClient, "signActivity">;
}

/**
 * Requests waiting for a guardian per account. Anyone who knows the email can
 * start one, so a new start past the cap expires the oldest request that has
 * no new passkey yet, and never one that has: a stranger's starts cannot
 * expire the owner's request once its passkey is in. With every slot holding
 * a passkey the start is refused until one times out (TURNKEY_REQUEST_TTL_MS).
 */
const MAX_OPEN = 5;
/** How long one passkey ceremony may take before its request can be evicted. */
const CEREMONY_TTL_MS = 5 * 60_000;
/** How long a Google/Apple recovery waits for its guardian's login. The
 *  login is the next step on the same page, so an hour is generous, and it
 *  frees a slot a stranger filled. The waiting period starts after. */
export const TURNKEY_REQUEST_TTL_MS = 3600_000;

const OPEN = ["PASSKEY_PENDING", "REVIEW_PENDING", "GRACE_PERIOD", "RELAYING"];
const secretMatches = (r: RecoveryRequest, secret: string) => secretMatchesHash(r.turnkey?.accessHash, secret);

/**
 * A request as its secret's holder sees it. Whoever knows the email can start
 * a request and hold its secret, so this names no account, Safe, module or
 * guardian (publicRecoveryRequest, for the owner's session, does).
 */
function heldView(r: RecoveryRequest) {
  const t = r.turnkey;
  return {
    id: r.id,
    mode: r.mode,
    // A relay runs for seconds; it shows as the status it came from.
    status: r.status === "RELAYING" && r.relaying ? r.relaying.from : r.status,
    requestedAt: r.requestedAt,
    expiresAt: r.expiresAt,
    recoveryDelayHours: r.recoveryDelayHours,
    ...(r.canceledAt ? { canceledAt: r.canceledAt } : {}),
    ...(r.finalizedAt ? { finalizedAt: r.finalizedAt } : {}),
    turnkey: {
      newPasskeyRegistered: Boolean(t?.newPasskey),
      ...(t?.executeTxHash ? { executeTxHash: t.executeTxHash } : {}),
      ...(t?.finalizeAfter ? { finalizeAfter: t.finalizeAfter } : {}),
      ...(t?.finalizeTxHash ? { finalizeTxHash: t.finalizeTxHash } : {}),
      ...(t?.finalizeError ? { finalizeError: FINALIZE_PENDING } : {}),
    },
  };
}

/** Our refusals keep their status and code; anything else is a 503 with a
 *  fixed message and a reference to the log line, never the cause (an RPC,
 *  bundler or Turnkey reply). 503, not 502: Cloudflare replaces a 502's body. */
function fail(res: express.Response, err: unknown) {
  if (err instanceof TurnkeyGuardianError) return res.status(err.status).json({ error: err.message, code: err.code });
  const ref = randomUUID().slice(0, 8);
  console.error(`recovery (turnkey) [${ref}]: ${describeError(err)}`);
  return res.status(503).json({ error: `this didn’t go through — try again in a minute (ref ${ref})`, code: "UNAVAILABLE", ref });
}

/** What a failed finalise tells the browser: it is retried, nothing more. */
const FINALIZE_PENDING = "finishing didn’t go through yet — it is tried again automatically";

/** The account's Turnkey requests still open: in their waiting period, or not yet timed out. */
const liveTurnkeyRequests = async (userId: string) =>
  (await store
    .recoveryRequestsForUser(userId))
    .filter((r) => r.mode === "turnkey" && OPEN.includes(r.status) && (r.status === "GRACE_PERIOD" || r.status === "RELAYING" || Date.now() < Date.parse(r.expiresAt)));

export function createTurnkeyRecoveryRouter({
  requireUserSession,
  enabled = turnkeyGuardiansEnabled,
  chain = turnkeyRecoveryChain,
  ownerAlerted = ownerWasAlerted,
  turnkey = turnkeyClient,
}: TurnkeyRecoveryDeps) {
  const router = express.Router();
  const off = (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (enabled()) return next();
    res.status(404).json({ error: "Turnkey guardians are not available on this deployment", code: "TURNKEY_OFF" });
  };
  router.use("/recovery/turnkey/requests", off);
  router.use("/users/:id/recovery/turnkey/requests", off);

  /** The request named in the path, if the caller holds its secret; expired
   *  ones are marked so and answered 410. */
  const requestFor = async (req: express.Request, res: express.Response): Promise<RecoveryRequest | undefined> => {
    return store.tx(async () => {
      const found = await store.findRecoveryRequest(req.params.id);
      if (!found || found.mode !== "turnkey" || !secretMatches(found, presentedSecret(req))) {
        res.status(404).json({ error: "recovery not found" });
        return undefined;
      }
      // Read again under the user's row, the lock every writer of the request takes.
      await store.lockUser(found.userId);
      const r = (await store.findRecoveryRequest(found.id))!;
      if (["PASSKEY_PENDING", "REVIEW_PENDING"].includes(r.status) && Date.now() >= Date.parse(r.expiresAt)) {
        const expired = await store.updateRecoveryRequestFrom(r.id, ["PASSKEY_PENDING", "REVIEW_PENDING"], { status: "EXPIRED" });
        res.status(410).json({ ...heldView(expired ?? r), error: "this recovery expired — start again" });
        return undefined;
      }
      return r;
    });
  };

  router.post(
    "/recovery/turnkey/requests",
    wrap(async (req, res) => {
      const email = typeof req.body?.email === "string" ? req.body.email : "";
      const user = email ? (await store.findUserByEmail(email)) : undefined;
      const guardian = turnkeyGuardianFor(user);
      if (!user || !guardian) return res.status(404).json({ error: "recovery not found" });
      const mine = await liveTurnkeyRequests(user.id);
      // The starting browser resumes its own request by the secret.
      const open = mine.find((r) => secretMatches(r, presentedSecret(req)));
      // Under way: in its waiting period, or its relay running (RELAYING).
      if (!open && mine.some((r) => r.status === "GRACE_PERIOD" || r.status === "RELAYING")) {
        return res.status(409).json({
          error: "a recovery of this account is already under way — continue it in the browser that started it",
          code: "RECOVERY_IN_PROGRESS",
        });
      }
      const plan = user.passkeySafe as PasskeySafeDeploymentPlan;
      // The module the guardian was added on, as the add route read it.
      let moduleAddress: `0x${string}`;
      try {
        moduleAddress = open?.recoveryModuleAddress ?? (await chain.readState(plan)).moduleAddress;
      } catch (err) {
        return fail(res, err);
      }
      const secret = open ? undefined : randomBytes(32).toString("base64url");
      let request = open;
      if (!request) {
        // Counted, evicted and added under the user lock, as the Zoldenburg
        // start: two starts at once cannot both pass MAX_OPEN, and the spare
        // is expired only while it still has no passkey.
        const added = await store.tx(async () => {
          await store.lockUser(user.id);
          const live = await liveTurnkeyRequests(user.id);
          // Re-checked under the lock: one may have entered its waiting period
          // since. This narrows the window, it does not close it: endRelay and
          // the chain sync move a request to GRACE_PERIOD without this lock. A
          // start that slips past only fails at relay (the module holds one recovery).
          if (live.some((r) => r.status === "GRACE_PERIOD" || r.status === "RELAYING")) return "UNDER_WAY" as const;
          const waiting = live.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
          if (waiting.length >= MAX_OPEN) {
            // The oldest with no passkey that its holder has not resumed in
            // the last few minutes: a flood of starts cannot push out someone
            // registering their new passkey. Age alone protects nothing, or a
            // stranger restarting every few minutes would hold every slot.
            const idleBefore = Date.now() - CEREMONY_TTL_MS;
            const spare = waiting.find((r) => r.status === "PASSKEY_PENDING" && !(r.turnkey?.ceremonyAt && Date.parse(r.turnkey.ceremonyAt) > idleBefore));
            if (!spare || !(await store.updateRecoveryRequestFrom(spare.id, ["PASSKEY_PENDING"], { status: "EXPIRED" }))) return undefined;
          }
          const now = new Date();
          const fresh: RecoveryRequest = {
            id: randomUUID(),
            userId: user.id,
            safeAddress: plan.address,
            mode: "turnkey",
            status: "PASSKEY_PENDING",
            requestedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + TURNKEY_REQUEST_TTL_MS).toISOString(),
            recoveryDelayHours: Math.max(1, Math.round((recoveryGracePeriodSeconds(moduleAddress) ?? 0) / 3600)),
            guardianAddress: guardian.address,
            recoveryModuleAddress: moduleAddress,
            factors: { kyc: "pending", otp: "pending", liveness: "pending", manualReview: "pending" },
            turnkey: { accessHash: hashSecret(secret!), guardianSubOrgId: guardian.turnkeySubOrgId },
          };
          await store.addRecoveryRequest(fresh);
          return fresh;
        });
        if (added === "UNDER_WAY") {
          return res.status(409).json({
            error: "a recovery of this account is already under way — continue it in the browser that started it",
            code: "RECOVERY_IN_PROGRESS",
          });
        }
        if (!added) {
          return res.status(429).json({ error: "too many recoveries of this account are waiting — try again in an hour", code: "TOO_MANY_RECOVERIES" });
        }
        request = added;
        console.log(`RECOVERY: ${request.id} started for ${user.id} with its Turnkey guardian`);
      }
      const out: Record<string, unknown> = {
        ...heldView(request),
        ...(secret ? { recoverySecret: secret } : {}),
        gracePeriodSeconds: recoveryGracePeriodSeconds(moduleAddress),
      };
      if (open && request.status === "PASSKEY_PENDING") {
        // A resume starts a ceremony its holder is in: not evicted mid-way.
        // Merged into the row as it is under the user lock, never a stale copy.
        const id = request.id;
        request = (await store.tx(async () => {
          await store.lockUser(user.id);
          const cur = await store.findRecoveryRequest(id);
          return cur && await store.updateRecoveryRequestFrom(id, ["PASSKEY_PENDING"], { turnkey: { ...cur.turnkey!, ceremonyAt: new Date().toISOString() } });
        })) ?? (await store.findRecoveryRequest(id)) ?? request;
      }
      if (request.status === "PASSKEY_PENDING") {
        out.registerChallenge = issueChallenge("register", `recovery:${request.id}`);
        out.rpId = SECURITY.rpId;
        out.submitTo = `/api/recovery/turnkey/requests/${request.id}/passkey`;
      }
      res.status(open ? 200 : 201).json(out);
    }),
  );

  router.post(
    "/recovery/turnkey/requests/:id/passkey",
    wrap(async (req, res) => {
      const request = await requestFor(req, res);
      if (!request) return;
      if (request.status !== "PASSKEY_PENDING") return res.status(409).json({ ...heldView(request), error: `recovery is ${request.status}` });
      if (!(await store.findUser(request.userId))?.passkeySafe) return res.status(410).json({ error: "the account behind this recovery no longer exists" });
      const { credentialId, attestation, clientDataJSON } = req.body ?? {};
      if (!credentialId || typeof credentialId !== "string" || !attestation || !clientDataJSON) {
        return res.status(400).json({ error: "credentialId, attestation and clientDataJSON required" });
      }
      if ((await store.findUserByCredential(credentialId))) return res.status(409).json({ error: "that passkey already belongs to an account" });
      let reg;
      try {
        reg = verifyRegistration(attestation, clientDataJSON, SECURITY.rpId, SECURITY.origins, `recovery:${request.id}`);
      } catch (err) {
        return res.status(400).json({ error: redactedMessage(err) });
      }
      if (reg.credentialId !== credentialId) return res.status(400).json({ error: "credentialId does not match attestation" });
      if (reg.key.alg !== "ES256") return res.status(400).json({ error: "the new passkey must be a P-256 (ES256) credential to own a Safe" });
      const owner = webauthnOwnerFromJwk(reg.key.jwk);
      if (!owner) return res.status(400).json({ error: "could not read the new passkey's public key" });
      // Canceled or evicted since the read above: record nothing (one
      // transaction under the user lock, as the Candide submit).
      const written = await store.tx(async () => {
        await store.lockUser(request.userId);
        const current = await store.findRecoveryRequest(request.id);
        if (current?.status !== "PASSKEY_PENDING") return { current };
        // Lapsed during the ceremony: it expires, it does not move on.
        if (Date.now() >= Date.parse(current.expiresAt)) {
          return { current: (await store.updateRecoveryRequestFrom(request.id, ["PASSKEY_PENDING"], { status: "EXPIRED" })) ?? current, lapsed: true };
        }
        return { updated: await store.updateRecoveryRequestFrom(request.id, ["PASSKEY_PENDING"], {
          status: "REVIEW_PENDING",
          turnkey: {
            ...current.turnkey!,
            newPasskey: { credentialId, publicKey: reg.key, signCount: reg.signCount, rpId: SECURITY.rpId, attestation, createdAt: new Date().toISOString() },
            // The new passkey becomes the ONLY owner.
            newOwners: [passkeyAccountAddress(owner)],
            newThreshold: 1,
          },
        }) };
      });
      if (!written.updated) {
        const current = written.current;
        if (written.lapsed) return res.status(410).json({ ...(current ? heldView(current) : {}), error: "this recovery expired — start again" });
        return res.status(409).json({ ...(current ? heldView(current) : {}), error: `recovery is ${current?.status ?? "gone"}` });
      }
      res.json(heldView(written.updated));
    }),
  );

  router.get(
    "/recovery/turnkey/requests/:id",
    wrap(async (req, res) => {
      let request = await requestFor(req, res);
      if (!request) return;
      request = await syncTurnkeyFromChain(request, chain).catch(() => request!);
      res.json({ ...heldView(request), gracePeriodSeconds: recoveryGracePeriodSeconds(request.recoveryModuleAddress) });
    }),
  );

  router.get(
    "/recovery/turnkey/requests/:id/digest",
    wrap(async (req, res) => {
      const request = await requestFor(req, res);
      if (!request) return;
      try {
        if (request.status !== "REVIEW_PENDING") throw new TurnkeyGuardianError(`recovery is ${request.status}`, 409, "NOT_WAITING");
        const { digest } = await turnkeyRecoveryDigest(request, chain);
        // The sub-org and the address to sign with come from the guardian's
        // own login (/recovery/turnkey/login), not from here.
        res.json({ digest });
      } catch (err) {
        fail(res, err);
      }
    }),
  );

  /** The guardian's signing activity that Turnkey left pending, read with our
   *  key in this request's guardian sub-org, so a passkey guardian is
   *  prompted once, not on every poll. */
  router.get(
    "/recovery/turnkey/requests/:id/activity/:activityId",
    wrap(async (req, res) => {
      const request = await requestFor(req, res);
      if (!request) return;
      try {
        const subOrgId = request.turnkey?.guardianSubOrgId;
        if (request.status !== "REVIEW_PENDING" || !subOrgId) throw new TurnkeyGuardianError(`recovery is ${request.status}`, 409, "NOT_WAITING");
        if (!/^[\w-]{1,64}$/.test(req.params.activityId)) throw new TurnkeyGuardianError("activityId required", 400, "BAD_ACTIVITY");
        res.json({ activity: await turnkey().signActivity(subOrgId, req.params.activityId) });
      } catch (err) {
        fail(res, err);
      }
    }),
  );

  router.post(
    "/recovery/turnkey/requests/:id/signature",
    wrap(async (req, res) => {
      const request = await requestFor(req, res);
      if (!request) return;
      try {
        const { r, s, v } = req.body ?? {};
        res.json(heldView(await acceptTurnkeySignature(request, { r, s, v }, chain, { ownerAlerted })));
      } catch (err) {
        fail(res, err);
      }
    }),
  );

  router.post(
    "/recovery/turnkey/requests/:id/finalize",
    wrap(async (req, res) => {
      const request = await requestFor(req, res);
      if (!request) return;
      if (request.status === "FINALIZED") return res.json(heldView(request));
      if (request.status === "RELAYING") {
        return res.status(409).json({ ...heldView(request), error: "this recovery is being finished — check again in a minute", code: "BUSY" });
      }
      if (request.status !== "GRACE_PERIOD") return res.status(409).json({ ...heldView(request), error: `recovery is ${request.status}` });
      try {
        const updated = await finalizeTurnkeyRecovery(request, chain);
        if (updated.status !== "FINALIZED") {
          return res.status(503).json({ ...heldView(updated), error: FINALIZE_PENDING });
        }
        // No session: the new passkey signs in through the ordinary login.
        res.json(heldView(updated));
      } catch (err) {
        fail(res, err);
      }
    }),
  );

  // ---- the owner's half ---------------------------------------------------

  const ownerFor = async (req: express.Request, res: express.Response): Promise<User | undefined> => {
    const user = await store.findUser(req.params.id);
    if (!user) {
      res.status(404).json({ error: "user not found" });
      return undefined;
    }
    return (await requireUserSession(req, res, user.id)) ? user : undefined;
  };

  router.get(
    "/users/:id/recovery/turnkey/requests",
    wrap(async (req, res) => {
      const user = await ownerFor(req, res);
      if (!user) return;
      const requests = (await store
        .recoveryRequestsForUser(user.id))
        .filter((r) => r.mode === "turnkey" && OPEN.includes(r.status))
        .map(publicRecoveryRequest);
      const out: Record<string, unknown> = { requests };
      if (user.passkeySafe?.status === "active") {
        try {
          const state = await chain.readState(user.passkeySafe as PasskeySafeDeploymentPlan);
          out.onChain = { pendingRecovery: state.pending, guardians: state.guardians };
        } catch (err) {
          console.error(`recovery (turnkey): owner's module read failed: ${describeError(err)}`);
          out.onChainError = "couldn’t read the recovery module just now";
        }
      }
      res.json(out);
    }),
  );

  router.post(
    "/users/:id/recovery/turnkey/requests/:rid/cancel",
    wrap(async (req, res) => {
      const user = await ownerFor(req, res);
      if (!user) return;
      const r = await store.findRecoveryRequest(req.params.rid);
      if (!r || r.userId !== user.id || r.mode !== "turnkey") return res.status(404).json({ error: "recovery not found" });
      // Its signature is being relayed now: the result would overwrite the
      // cancel. Once on chain, the passkey cancels it.
      const busy = () => res.status(409).json({ error: "this recovery is being approved right now — cancel it with your passkey in a moment", code: "BEING_SIGNED" });
      if (isBeingSigned(r)) return busy();
      if (!["PASSKEY_PENDING", "REVIEW_PENDING"].includes(r.status)) {
        return res.status(409).json({ error: `recovery is ${r.status} — a recovery on chain is cancelled with your passkey`, code: "NOT_CANCELABLE" });
      }
      // A relay that landed but was never recorded leaves the recovery on chain
      // with the row still waiting: a local cancel would hide one that still
      // executes. Ask the module first; no answer, no cancel.
      if (r.status === "REVIEW_PENDING" && r.turnkey?.newOwners?.length) {
        let synced: RecoveryRequest;
        try {
          synced = await syncTurnkeyFromChain(r, chain);
        } catch (err) {
          return fail(res, err);
        }
        if (synced.status !== "REVIEW_PENDING") {
          return res.status(409).json({ error: `recovery is ${synced.status} — a recovery on chain is cancelled with your passkey`, code: "NOT_CANCELABLE" });
        }
      }
      // Only from the status read: a signer that claimed it since holds RELAYING.
      const updated = await store.updateRecoveryRequestFrom(r.id, ["PASSKEY_PENDING", "REVIEW_PENDING"], { status: "CANCELED", canceledAt: new Date().toISOString(), cancelReason: "cancelled by the account owner" });
      if (!updated) return busy();
      console.log(`RECOVERY: ${r.id} cancelled by its owner before the guardian signed`);
      res.json(publicRecoveryRequest(updated));
    }),
  );

  return router;
}
