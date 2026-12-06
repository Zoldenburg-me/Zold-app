/**
 * Email/SMS recovery through Candide's guardian, in two halves.
 *
 * ENROLMENT (`/users/:id/recovery/candide/*`, session required): the account
 * holder, with their working passkey, registers an email or phone with
 * Candide (a SIWE statement the Safe signs, then an OTP) and then adds
 * Candide's guardian to the Safe's recovery module in a user-signed
 * operation. Two passkey ceremonies, one OTP.
 *
 * RECOVERY (`/recovery/candide/*`, no session, since the device with the
 * passkey is gone): the person names the account, registers a new passkey in
 * this browser, passes an OTP on every channel they enrolled, and Candide
 * signs and executes the recovery. After the module's grace period,
 * finalisation swaps the Safe's owner to the new passkey, and only then is the
 * credential bound to the account.
 *
 * Until finalisation the new credential lives on the recovery request, not on
 * the user. Someone holding the OTP channels can start a recovery but cannot
 * sign in or spend before the grace period has run; that period is the owner's
 * window to cancel from their still-working device.
 *
 * The id is not a capability. Starting needs only an email, so the starter is
 * given a random secret once (stored hashed on the request) and every by-id
 * route requires it in `x-recovery-secret`. A second caller naming the same
 * email never learns the id and cannot drive the request. Registering the new
 * passkey gives that browser a second, single-use OTP ticket that every code
 * submission requires, so the owner's channel codes can only confirm the
 * credential this browser created. Finalisation issues no session: the new
 * passkey signs in through the ordinary passkey login.
 */
import express from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { HARNESS, RECOVERY, SECURITY } from "../config.js";
import { store, type RecoveryRequest, type User } from "../store.js";
import { operatorLabel, requireOperator } from "../http/guards.js";
import {
  CANDIDE,
  assertRecoveryModuleDeployed,
  hasCode,
  isDeployed,
  passkeyAccountAddress,
  prepareSafeSetupOperation,
  readRecoveryState,
  recoveryCancelTransaction,
  recoveryGracePeriodSeconds,
  recoveryGuardianSetupTransactions,
  safeMessageHash,
  safeOwners,
  SafeOperationUncertainError,
  signMessageAsPasskeySafe,
  submitPasskeySafeOperationWithReceipt,
  webauthnOwnerFromJwk,
  type PasskeySafeDeploymentPlan,
  type SubmittedOperation,
} from "../wallet/candide.js";
import {
  CandideGuardianError,
  assertModuleAgreement,
  candideRecoveryEnabled,
  deleteRegistration,
  deleteRegistrationStatement,
  executeRecovery,
  finalizeRecovery,
  maskTarget,
  normaliseChannelTarget,
  registerChannel,
  registrationStatement,
  requestSignatureChallenge,
  submitSignatureChallenge,
  verifyRegistration as verifyChannelOtp,
} from "../recovery/candide-guardian.js";
import { b64urlToBuf, issueChallenge, verifyAssertionForChallenge, verifyRegistration } from "../webauthn.js";
import { claimRelay, endRelay, hashSecret, presentedSecret, publicRecoveryRequest, relayStale, releaseRelay, secretMatchesHash, starterRecoveryRequest, type Relay } from "../recovery.js";
import { passkeySafeChallenge } from "../wallet/passkey-safe-plan.js";
import { hostedGuardianBlocked, ONE_GUARDIAN_MESSAGE } from "../recovery/one-guardian.js";
import { bindRecoveredPasskey, deployVerifierForOwner } from "../recovery/recovered-passkey.js";
import { ADDRESS_RE } from "../domain/contacts.js";
import { describeCause, describeError, shortErrorForClient, redactedMessage } from "../http/log-cause.js";
import { mapSeq } from "../seq.js";

export interface CandideRecoveryDeps {
  requireUserSession: (req: express.Request, res: express.Response, userId: string) => Promise<unknown>;
  publicUser: (user: User) => Promise<Record<string, unknown>>;
}

const CEREMONY_TTL_MS = 5 * 60_000;
const OTP_MAX_ATTEMPTS = 5;

/** In-flight enrolment ceremonies. Short-lived and process-local, like the
 *  Safe deployment ones: a ceremony that outlives a restart was abandoned. */
const pendingChannelRegistrations = new Map<
  string,
  {
    userId: string;
    channel: "email" | "sms";
    target: string;
    statement: string;
    challenge: string;
    moduleAddress: `0x${string}`;
    /** `signing` while one request has the signature in flight to Candide. */
    stage: "sign" | "signing" | "otp";
    challengeId?: string;
    otpAttempts: number;
    expiresAt: number;
  }
>();
const pendingSafeOperations = new Map<
  string,
  {
    userId: string;
    kind: "guardian" | "cancel";
    guardianAddress?: `0x${string}`;
    userOperation: any;
    /** What the passkey must sign: the prepared operation's hash. */
    challenge: string;
    expiresAt: number;
  }
>();
const pendingChannelRemovals = new Map<
  string,
  { userId: string; registrationId: string; statement: string; challenge: string; expiresAt: number }
>();

function prune<T extends { expiresAt: number }>(map: Map<string, T>, now = Date.now()) {
  for (const [id, entry] of map) if (entry.expiresAt < now) map.delete(id);
}


async function newCandideRequest(r: RecoveryRequest): Promise<RecoveryRequest> {
  await store.addRecoveryRequest(r);
  return r;
}

/** A request with no hash (created before secrets existed) matches nothing:
 *  the sweep still finalizes it, and its new passkey signs in normally. */
const secretMatches = (r: RecoveryRequest, secret: string) => secretMatchesHash(r.candide?.accessHash, secret);
const OTP_TICKET_HEADER = "x-recovery-otp-ticket";

/** The OTP ticket issued to the browser that registered the new passkey. */
function otpTicketMatches(r: RecoveryRequest, req: express.Request): boolean {
  return secretMatchesHash(r.candide?.otpTicketHash, req.get(OTP_TICKET_HEADER) ?? "");
}

function fail(res: express.Response, err: unknown) {
  if (err instanceof CandideGuardianError) {
    return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  // 503, not 502: Cloudflare replaces an origin 502's body with its own page.
  console.error(`recovery (candide): ${describeError(err)}`);
  return res.status(503).json({ error: shortErrorForClient(err) });
}

// ---------------------------------------------------------------------------
// public projections

function publicCandideRecovery(user: User) {
  const c = user.passkeySafe?.candideRecovery;
  const moduleAddress = c?.moduleAddress ?? user.passkeySafe?.recovery?.moduleAddress ?? CANDIDE.recoveryModuleAddress;
  const grace = recoveryGracePeriodSeconds(moduleAddress);
  return {
    available: candideRecoveryEnabled(),
    moduleAddress,
    gracePeriodSeconds: grace,
    guardianAddress: c?.guardianAddress,
    guardianStatus: c?.guardianStatus ?? "none",
    channels: (c?.channels ?? []).map((ch) => ({
      registrationId: ch.registrationId,
      channel: ch.channel,
      target: maskTarget(ch.channel, ch.target),
      verifiedAt: ch.verifiedAt,
    })),
  };
}

function publicRequest(r: RecoveryRequest) {
  return { ...starterRecoveryRequest(r), ...(passkeySubmits.has(r.id) ? { passkeySubmitting: true } : {}) };
}

/** Requests whose passkey submit is waiting on the guardian. A second submit
 *  meanwhile is refused, and a read says so: the browser must not run another
 *  ceremony with the same handle, which on a security key replaces the passkey
 *  the first submit is about to record. In memory: a restart ends the wait. */
const passkeySubmits = new Set<string>();

/** A ticket the browser made and kept before submitting, so a lost answer
 *  does not lose it (32 random bytes, base64url). */
const OTP_TICKET_RE = /^[A-Za-z0-9_-]{43,128}$/;

// ---------------------------------------------------------------------------
// shared: the user's plan, or a refusal

function activePlan(user: User): PasskeySafeDeploymentPlan {
  const plan = user.passkeySafe;
  if (!plan || plan.status !== "active" || user.address.toLowerCase() !== plan.address.toLowerCase()) {
    throw new CandideGuardianError("an active passkey Safe is required before recovery can be set up", 409, "NO_SAFE");
  }
  if (!user.passkey?.publicKey) {
    throw new CandideGuardianError("a verified passkey is required before recovery can be set up", 409, "NO_PASSKEY");
  }
  return plan as PasskeySafeDeploymentPlan;
}

async function verifyOwnerAssertion(user: User, body: any, challenge: string): Promise<User> {
  const { authenticatorData, clientDataJSON, signature } = (body ?? {}) as Record<string, unknown>;
  if (typeof authenticatorData !== "string" || typeof clientDataJSON !== "string" || typeof signature !== "string" ||
      !authenticatorData || !clientDataJSON || !signature) {
    throw new CandideGuardianError("authenticatorData, clientDataJSON and signature required", 400, "BAD_ASSERTION");
  }
  const passkey = user.passkey!;
  try {
    const { signCount } = await verifyAssertionForChallenge(
      authenticatorData,
      clientDataJSON,
      signature,
      passkey.publicKey!,
      passkey.signCount ?? 0,
      passkey.rpId ?? SECURITY.rpId,
      SECURITY.origins,
      challenge,
      true,
    );
    const updated = await store.recordPasskeyUse(user.id, passkey.credentialId, signCount);
    if (!updated) throw new Error("this passkey is no longer the account's passkey");
    return updated;
  } catch (err: any) {
    // A wrong approval is the caller's to redo, not a partner failure.
    throw new CandideGuardianError(`That passkey approval did not check out (${shortErrorForClient(err)}). Start again.`, 401, "BAD_ASSERTION");
  }
}

const toAssertion = (body: any) => ({
  authenticatorData: b64urlToBuf(body.authenticatorData),
  clientDataJSON: b64urlToBuf(body.clientDataJSON),
  signature: b64urlToBuf(body.signature),
});

/**
 * Submit an owner-approved Safe operation and answer only for what the chain
 * confirmed. An operation sent but not confirmed, or included and reverted,
 * answers 502 here and the caller records nothing as done.
 */
/**
 * The owner's cancel, confirmed on chain, ends the account's live requests.
 * The module holds one recovery per Safe, whoever's guardian started it, so
 * it ends a Zoldenburg or Turnkey one too. A relay holding RELAYING ends as
 * well: its outcome and its release write only from RELAYING, so they leave
 * the CANCELED row as it is.
 */
export async function cancelRecoveriesOnChainVeto(userId: string, now = new Date().toISOString()): Promise<void> {
  const LIVE = ["OTP_PENDING", "REVIEW_PENDING", "GRACE_PERIOD", "RELAYING"] as const;
  await store.tx(async () => {
    await store.lockUser(userId);
    for (const r of (await store.recoveryRequestsForUser(userId))) {
      if (r.mode === "candide" || r.mode === "zoldenburg" || r.mode === "turnkey") {
        await store.updateRecoveryRequestFrom(r.id, LIVE, { status: "CANCELED", canceledAt: now, cancelReason: "cancelled on chain by the account owner", relaying: undefined });
      }
    }
  });
}

async function submitConfirmed(
  plan: PasskeySafeDeploymentPlan,
  userOperation: any,
  body: any,
  res: express.Response,
): Promise<SubmittedOperation | undefined> {
  let op: SubmittedOperation;
  try {
    op = await submitPasskeySafeOperationWithReceipt(plan, userOperation, toAssertion(body));
  } catch (err) {
    if (!(err instanceof SafeOperationUncertainError)) throw err;
    console.error(`recovery: Safe operation ${err.userOpHash} unconfirmed:`, describeCause(err.cause));
    res.status(502).json({
      error: `${redactedMessage(err)} — nothing is recorded until it is confirmed; check the chain before retrying`,
      code: "SAFE_OP_UNCONFIRMED",
      opHash: err.userOpHash,
    });
    return undefined;
  }
  if (op.success !== true) {
    res.status(502).json({
      error: `the Safe operation ${op.userOpHash} was included but reverted — nothing changed on chain`,
      code: "SAFE_OP_REVERTED",
      opHash: op.userOpHash,
    });
    return undefined;
  }
  return op;
}

// ---------------------------------------------------------------------------
// finalisation — shared by the route and the sweep

/**
 * After the grace period: ask the service to finalize, confirm ON CHAIN that
 * the Safe's owners are the recovered set, and only then bind the new passkey
 * to the account. Returns the updated request; throws when it is too early.
 */
export async function finalizeCandideRecovery(
  request: RecoveryRequest,
  now = new Date(),
): Promise<RecoveryRequest> {
  if (request.status !== "GRACE_PERIOD" || !request.candide?.recoveryRequestId || !request.candide.newPasskey) {
    return request;
  }
  const c = request.candide;
  const np = c.newPasskey;
  const recoveryRequestId = c.recoveryRequestId;
  if (!np || !recoveryRequestId) return request;
  if (c.finalizeAfter && now < new Date(c.finalizeAfter)) {
    throw new CandideGuardianError(
      `the grace period runs until ${c.finalizeAfter} — the recovery can be finalized after that`,
      425,
      "GRACE_PERIOD",
    );
  }
  const user = await store.findUser(request.userId);
  if (!user?.passkeySafe) throw new CandideGuardianError("the account behind this recovery no longer exists", 410, "GONE");
  // The reserve (§2 rule 5), committed before the service is asked: a second
  // finaliser (the route, the sweep) finds it and refuses.
  const held = await claimRelay(request.id, "GRACE_PERIOD");
  if (!held) {
    throw new CandideGuardianError("this recovery is being finalized — check again in a minute", 409, "BUSY");
  }
  try {
    return await finalizeClaimed(request, held, c, np, recoveryRequestId, user, now);
  } finally {
    // Its own reserve only: a no-op once the outcome or a release ended it,
    // and never a reserve the sweep or the route took after that.
    await releaseRelay(request.id, held);
  }
}

async function finalizeClaimed(
  request: RecoveryRequest,
  held: Relay,
  c: NonNullable<RecoveryRequest["candide"]>,
  np: NonNullable<NonNullable<RecoveryRequest["candide"]>["newPasskey"]>,
  recoveryRequestId: string,
  user: User,
  now: Date,
): Promise<RecoveryRequest> {
  const newOwners = (c.newOwners ?? []).map((a) => a.toLowerCase());
  const attempts = (c.finalizeAttempts ?? 0) + 1;

  let finalizeError: string | undefined;
  try {
    await finalizeRecovery(request.recoveryModuleAddress, recoveryRequestId);
  } catch (err: any) {
    // The service may have finalized on its own sweep, in which case the
    // chain already shows the new owners and the error is moot; anything else
    // is recorded and retried by the next sweep.
    finalizeError = redactedMessage(err).slice(0, 200);
  }

  let owners: string[];
  // The harness has no bundler, so its Safe is usually not on chain and the
  // recovered set is assumed; where the harness chain does hold code at the
  // Safe, its owners are read like anywhere else.
  if (HARNESS.enabled && !(await hasCode(request.safeAddress))) {
    owners = finalizeError ? [] : newOwners;
  } else {
    try {
      owners = (await safeOwners(request.safeAddress)).map((a) => a.toLowerCase());
    } catch (err: any) {
      owners = [];
      finalizeError = `${finalizeError ? `${finalizeError}; ` : ""}could not read Safe owners: ${redactedMessage(err).slice(0, 120)}`;
    }
  }
  const recovered = sameOwnerSet(owners, newOwners);
  const current = async () => (await store.findRecoveryRequest(request.id)) ?? request;
  if (!recovered) {
    return (await releaseRelay(request.id, held, {
      candide: {
        ...c,
        finalizeAttempts: attempts,
        finalizeError: finalizeError ?? "the Safe's owners do not show the recovered set yet",
      },
    })) ?? (await current());
  }

  // The chain says the new passkey owns the Safe: the bind and the outcome
  // are one transaction, written over the reserve.
  return await store.tx(async () => {
    await bindRecoveredPasskey(user, np, now);
    console.log(`RECOVERY: ${request.id} finalized — ${user.id}'s Safe ${request.safeAddress} now owned by the new passkey`);
    return (await endRelay(request.id, held, {
      status: "FINALIZED",
      finalizedAt: now.toISOString(),
      factors: { ...request.factors, otp: "passed" },
      candide: { ...c, finalizeAttempts: attempts, finalizeError: undefined },
    })) ?? (await current());
  });
}

/** The Safe's owners are exactly the recovered set: no owner missing, none
 *  extra, order and case ignored. A repeated new owner fails closed. */
export function sameOwnerSet(owners: string[], newOwners: string[]): boolean {
  const want = new Set(newOwners.map((a) => a.toLowerCase()));
  const have = new Set(owners.map((a) => a.toLowerCase()));
  return want.size > 0 && want.size === newOwners.length && have.size === owners.length
    && have.size === want.size && [...have].every((o) => want.has(o));
}

/** Finalize every recovery whose grace period has run. The service sponsors
 *  finalisation, so nobody has to come back to press a button. */
export async function sweepCandideRecoveries(now = new Date()): Promise<number> {
  if (!candideRecoveryEnabled()) return 0;
  let n = 0;
  for (const snap of [...await store.list("recoveryRequests")]) {
    if (snap.mode !== "candide") continue;
    // Read again: an earlier row's chain calls give the OTP route time to move this one.
    const r = (await store.findRecoveryRequest(snap.id)) ?? snap;
    if (r.status === "GRACE_PERIOD" && r.candide?.finalizeAfter && now >= new Date(r.candide.finalizeAfter)) {
      try {
        const out = await finalizeCandideRecovery(r, now);
        if (out.status === "FINALIZED") n++;
      } catch (err: any) {
        console.error(`recovery sweep: ${r.id}: ${describeCause(err)}`);
      }
    } else if (["PASSKEY_PENDING", "OTP_PENDING"].includes(r.status) && now >= new Date(r.expiresAt)) {
      // Only from the status it was read in: one the OTP route has claimed
      // for its execute is RELAYING, and stays.
      await store.updateRecoveryRequestFrom(r.id, ["PASSKEY_PENDING", "OTP_PENDING"], { status: "EXPIRED" });
    } else if (r.status === "RELAYING" && r.relaying && relayStale(r)) {
      // A reserve whose process was cut off (a restart): back to the status
      // it came from, as such a crash left the row before the reserve
      // existed. From GRACE_PERIOD the next sweep finalizes from the chain's
      // owners. From OTP_PENDING the execute may have reached the service.
      console.error(`RECOVERY: ${r.id} held its ${r.relaying.from} reserve past the relay timeout; back to ${r.relaying.from}${r.relaying.from === "OTP_PENDING" ? " — check the module for a pending recovery of this Safe" : ""}`);
      await releaseRelay(r.id, r.relaying);
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// the router

export function createCandideRecoveryRouter(deps: CandideRecoveryDeps) {
  const router = express.Router();
  const wrap =
    (fn: (req: express.Request, res: express.Response) => Promise<unknown>) =>
    (req: express.Request, res: express.Response, next: express.NextFunction) =>
      Promise.resolve(fn(req, res)).catch((err) => (res.headersSent ? next(err) : fail(res, err)));

  const userFor = async (req: express.Request, res: express.Response): Promise<User | undefined> => {
    const user = await store.findUser(req.params.id);
    if (!user) {
      res.status(404).json({ error: "user not found" });
      return undefined;
    }
    if (!(await deps.requireUserSession(req, res, user.id))) return undefined;
    return user;
  };

  // ---- enrolment ---------------------------------------------------------

  router.get(
    "/users/:id/recovery/candide",
    wrap(async (req, res) => {
      const user = await userFor(req, res);
      if (!user) return;
      const out: Record<string, unknown> = publicCandideRecovery(user);
      if (user.passkeySafe?.status === "active" && user.passkeySafe.candideRecovery) {
        try {
          const state = await readRecoveryState(user.passkeySafe as PasskeySafeDeploymentPlan, [
            user.passkeySafe.candideRecovery.guardianAddress,
          ]);
          out.onChain = {
            moduleEnabled: state.moduleEnabled,
            guardians: state.guardians,
            threshold: state.threshold,
            pendingRecovery: state.pending,
          };
        } catch (err: any) {
          out.onChain = { error: redactedMessage(err).slice(0, 160) };
        }
      }
      out.requests = (await store
        .recoveryRequestsForUser(user.id))
        .filter((r) => r.mode === "candide")
        .map(publicRecoveryRequest);
      res.json(out);
    }),
  );

  router.post(
    "/users/:id/recovery/candide/channels",
    wrap(async (req, res) => {
      const user = await userFor(req, res);
      if (!user) return;
      if (!candideRecoveryEnabled()) {
        return res.status(503).json({ error: "email/SMS recovery is not available on this deployment — RECOVERY_SERVICE_URL is unset" });
      }
      // Gated on the Safe, not on KYC. The Safe can receive money as soon as
      // it is deployed, before any IBAN exists, so enrolment runs in
      // onboarding right after deployment while the account is still pending
      // at the Monerium gate. activePlan() is the check; a rejected account
      // can still recover what it holds.
      const plan = activePlan(user);
      const { channel, target } = normaliseChannelTarget(req.body?.channel, req.body?.target);
      if (user.passkeySafe?.candideRecovery?.channels.some((c) => c.channel === channel && c.target === target)) {
        return res.status(409).json({ error: `${target} is already registered for recovery` });
      }
      const moduleAddress = user.passkeySafe?.candideRecovery?.moduleAddress
        ?? (await assertModuleAgreement(user.passkeySafe?.recovery?.moduleAddress ?? CANDIDE.recoveryModuleAddress));
      await assertRecoveryModuleDeployed(moduleAddress);
      if (!HARNESS.enabled && !(await isDeployed(plan.address))) {
        return res.status(409).json({ error: "the passkey Safe must be deployed before recovery can be set up" });
      }
      prune(pendingChannelRegistrations);
      const statement = registrationStatement(plan.address, channel, target);
      const challenge = passkeySafeChallenge(safeMessageHash(plan.address, statement));
      const requestId = randomUUID();
      pendingChannelRegistrations.set(requestId, {
        userId: user.id,
        channel,
        target,
        statement,
        challenge,
        moduleAddress,
        stage: "sign",
        otpAttempts: 0,
        expiresAt: Date.now() + CEREMONY_TTL_MS,
      });
      res.status(201).json({
        requestId,
        channel,
        target: maskTarget(channel, target),
        credentialId: user.passkey!.credentialId,
        rpId: user.passkey!.rpId ?? SECURITY.rpId,
        challenge,
        message: statement,
        submitTo: `/api/users/${user.id}/recovery/candide/channels/${requestId}/signature`,
      });
    }),
  );

  router.post(
    "/users/:id/recovery/candide/channels/:requestId/signature",
    wrap(async (req, res) => {
      let user = await userFor(req, res);
      if (!user) return;
      prune(pendingChannelRegistrations);
      const pending = pendingChannelRegistrations.get(req.params.requestId);
      if (!pending || pending.userId !== user.id || pending.stage !== "sign") {
        return res.status(404).json({ error: "recovery registration not found or expired — start again" });
      }
      // Claimed before the first await: one approval, one registration and
      // one code sent. A failure gives it back for a retry.
      pending.stage = "signing";
      let challengeId: string;
      try {
        const plan = activePlan(user);
        user = await verifyOwnerAssertion(user, req.body, pending.challenge);
        const signature = await signMessageAsPasskeySafe(plan, plan.address, pending.statement, toAssertion(req.body));
        ({ challengeId } = await registerChannel(plan.address, pending.channel, pending.target, pending.statement, signature));
      } catch (err) {
        pending.stage = "sign";
        throw err;
      }
      pending.stage = "otp";
      pending.challengeId = challengeId;
      pending.expiresAt = Date.now() + 2 * CEREMONY_TTL_MS;
      res.json({
        requestId: req.params.requestId,
        channel: pending.channel,
        target: maskTarget(pending.channel, pending.target),
        otpSent: true,
        submitTo: `/api/users/${user.id}/recovery/candide/channels/${req.params.requestId}/otp`,
      });
    }),
  );

  router.post(
    "/users/:id/recovery/candide/channels/:requestId/otp",
    wrap(async (req, res) => {
      const user = await userFor(req, res);
      if (!user) return;
      prune(pendingChannelRegistrations);
      const pending = pendingChannelRegistrations.get(req.params.requestId);
      if (!pending || pending.userId !== user.id || pending.stage !== "otp" || !pending.challengeId) {
        return res.status(404).json({ error: "no code is outstanding for this registration — start again" });
      }
      if (++pending.otpAttempts > OTP_MAX_ATTEMPTS) {
        pendingChannelRegistrations.delete(req.params.requestId);
        return res.status(429).json({ error: "too many wrong codes — start the registration again" });
      }
      const plan = activePlan(user);
      const { registrationId, guardianAddress } = await verifyChannelOtp(pending.challengeId, req.body?.otp);
      pendingChannelRegistrations.delete(req.params.requestId);

      const existing = user.passkeySafe!.candideRecovery;
      if (existing && existing.guardianAddress.toLowerCase() !== guardianAddress.toLowerCase()) {
        // Candide's guardian key changed underneath an enrolled account. The
        // old one stays in the module until a user-signed operation replaces
        // it; refusing here keeps the record truthful.
        return res.status(409).json({
          error: `the recovery service now signs with ${guardianAddress} but this Safe's guardian is ${existing.guardianAddress} — contact support before adding channels`,
        });
      }
      const state = await readRecoveryState(plan, existing ? [existing.guardianAddress] : []);
      const onChain = state.guardians.some((g) => g.toLowerCase() === guardianAddress.toLowerCase());
      const channel = { registrationId, channel: pending.channel, target: pending.target, verifiedAt: new Date().toISOString() };
      // From the stored recovery, not `existing`: a channel added or removed
      // while the chain was read stays.
      const updated = await store.patchUserSub(user.id, "passkeySafe", (ps) => {
        const now = ps!.candideRecovery;
        return {
          ...ps!,
          candideRecovery: {
            moduleAddress: pending.moduleAddress,
            guardianAddress,
            channels: [...(now?.channels ?? []), channel],
            guardianStatus: onChain ? "active" : now?.guardianStatus ?? "pending_setup",
            ...(now?.guardianOpHash ? { guardianOpHash: now.guardianOpHash } : {}),
            ...(onChain && !now?.activatedAt ? { activatedAt: new Date().toISOString() } : now?.activatedAt ? { activatedAt: now.activatedAt } : {}),
          },
        };
      });
      res.status(201).json({
        ...(await deps.publicUser(updated)),
        recovery: publicCandideRecovery(updated),
        next: onChain ? null : "guardian",
      });
    }),
  );

  router.post(
    "/users/:id/recovery/candide/guardian",
    wrap(async (req, res) => {
      const user = await userFor(req, res);
      if (!user) return;
      const plan = activePlan(user);
      const c = user.passkeySafe!.candideRecovery;
      if (!c) return res.status(409).json({ error: "register an email or phone for recovery first" });
      const state = await readRecoveryState(plan);
      if (state.guardians.some((g) => g.toLowerCase() === c.guardianAddress.toLowerCase())) {
        const updated = await store.patchUserSub(user.id, "passkeySafe", (ps) => {
          const now = ps!.candideRecovery ?? c;
          return { ...ps!, candideRecovery: { ...now, guardianStatus: "active", activatedAt: now.activatedAt ?? new Date().toISOString() } };
        });
        return res.json({ ...(await deps.publicUser(updated)), recovery: publicCandideRecovery(updated), status: "active" });
      }
      if (hostedGuardianBlocked(user, state.guardians)) {
        return res.status(409).json({ error: ONE_GUARDIAN_MESSAGE, code: "OTHER_GUARDIAN" });
      }
      await assertRecoveryModuleDeployed(c.moduleAddress);
      // Threshold 1: Candide alone may recover. A second guardian raising it
      // to 2 needs a signer nobody runs today; recorded as a decision, not an
      // oversight.
      const txs = recoveryGuardianSetupTransactions(plan.address, c.moduleAddress, c.guardianAddress, 1, state.moduleEnabled);
      const prepared = await prepareSafeSetupOperation(plan, txs);
      prune(pendingSafeOperations);
      const requestId = randomUUID();
      pendingSafeOperations.set(requestId, {
        userId: user.id,
        kind: "guardian",
        guardianAddress: c.guardianAddress,
        userOperation: prepared.userOperation,
        challenge: passkeySafeChallenge(prepared.challenge),
        expiresAt: Date.now() + CEREMONY_TTL_MS,
      });
      res.status(201).json({
        requestId,
        credentialId: user.passkey!.credentialId,
        rpId: user.passkey!.rpId ?? SECURITY.rpId,
        challenge: passkeySafeChallenge(prepared.challenge),
        enablesModule: !state.moduleEnabled,
        guardianAddress: c.guardianAddress,
        submitTo: `/api/users/${user.id}/recovery/candide/guardian/${requestId}`,
      });
    }),
  );

  router.post(
    "/users/:id/recovery/candide/guardian/:requestId",
    wrap(async (req, res) => {
      const user = await userFor(req, res);
      if (!user) return;
      prune(pendingSafeOperations);
      const pending = pendingSafeOperations.get(req.params.requestId);
      if (!pending || pending.userId !== user.id || pending.kind !== "guardian") {
        return res.status(404).json({ error: "guardian setup request not found or expired" });
      }
      const plan = activePlan(user);
      const c = user.passkeySafe!.candideRecovery;
      if (!c) return res.status(409).json({ error: "register an email or phone for recovery first" });
      // Claimed BEFORE any await: one approval submits the operation once.
      pendingSafeOperations.delete(req.params.requestId);
      // The passkey must have approved THIS operation's hash.
      await verifyOwnerAssertion(user, req.body, pending.challenge);
      // Again right before submitting: another guardian may have landed since.
      if (hostedGuardianBlocked(user, (await readRecoveryState(plan)).guardians)) {
        return res.status(409).json({ error: ONE_GUARDIAN_MESSAGE, code: "OTHER_GUARDIAN" });
      }
      const op = await submitConfirmed(plan, pending.userOperation, req.body, res);
      if (!op) return;
      const opHash = op.userOpHash;
      const state = await readRecoveryState(plan, [c.guardianAddress]);
      const onChain = state.guardians.some((g) => g.toLowerCase() === c.guardianAddress.toLowerCase());
      if (!onChain) {
        return res.status(502).json({
          error: "the operation was submitted but the module does not list the guardian yet — check the chain before retrying",
          opHash,
        });
      }
      const updated = await store.patchUserSub(user.id, "passkeySafe", (ps) => ({
        ...ps!,
        candideRecovery: { ...(ps!.candideRecovery ?? c), guardianStatus: "active", guardianOpHash: opHash ?? undefined, activatedAt: new Date().toISOString() },
      }));
      res.status(201).json({ ...(await deps.publicUser(updated)), recovery: publicCandideRecovery(updated), opHash });
    }),
  );

  router.delete(
    "/users/:id/recovery/candide/channels/:registrationId",
    wrap(async (req, res) => {
      const user = await userFor(req, res);
      if (!user) return;
      const plan = activePlan(user);
      const c = user.passkeySafe!.candideRecovery;
      const channel = c?.channels.find((x) => x.registrationId === req.params.registrationId);
      if (!c || !channel) return res.status(404).json({ error: "no such recovery channel" });
      prune(pendingChannelRemovals);
      const statement = deleteRegistrationStatement(plan.address, channel.registrationId);
      const challenge = passkeySafeChallenge(safeMessageHash(plan.address, statement));
      const requestId = randomUUID();
      pendingChannelRemovals.set(requestId, {
        userId: user.id,
        registrationId: channel.registrationId,
        statement,
        challenge,
        expiresAt: Date.now() + CEREMONY_TTL_MS,
      });
      res.status(201).json({
        requestId,
        credentialId: user.passkey!.credentialId,
        rpId: user.passkey!.rpId ?? SECURITY.rpId,
        challenge,
        message: statement,
        submitTo: `/api/users/${user.id}/recovery/candide/channels/${channel.registrationId}/remove/${requestId}`,
      });
    }),
  );

  router.post(
    "/users/:id/recovery/candide/channels/:registrationId/remove/:requestId",
    wrap(async (req, res) => {
      let user = await userFor(req, res);
      if (!user) return;
      prune(pendingChannelRemovals);
      const pending = pendingChannelRemovals.get(req.params.requestId);
      if (!pending || pending.userId !== user.id || pending.registrationId !== req.params.registrationId) {
        return res.status(404).json({ error: "channel removal request not found or expired" });
      }
      // Taken before the first await: one approval, one removal at Candide.
      // A failure puts it back for a retry.
      pendingChannelRemovals.delete(req.params.requestId);
      try {
        const plan = activePlan(user);
        user = await verifyOwnerAssertion(user, req.body, pending.challenge);
        const signature = await signMessageAsPasskeySafe(plan, plan.address, pending.statement, toAssertion(req.body));
        await deleteRegistration(pending.registrationId, pending.statement, signature);
      } catch (err) {
        pendingChannelRemovals.set(req.params.requestId, pending);
        throw err;
      }
      const updated = await store.patchUserSub(user.id, "passkeySafe", (ps) => {
        const c = ps!.candideRecovery!;
        return { ...ps!, candideRecovery: { ...c, channels: c.channels.filter((x) => x.registrationId !== pending.registrationId) } };
      });
      res.json({ ...(await deps.publicUser(updated)), recovery: publicCandideRecovery(updated) });
    }),
  );

  // ---- the owner's veto ---------------------------------------------------

  router.post(
    "/users/:id/recovery/candide/cancel",
    wrap(async (req, res) => {
      const user = await userFor(req, res);
      if (!user) return;
      const plan = activePlan(user);
      const state = await readRecoveryState(plan);
      if (!state.pending) return res.status(409).json({ error: "no recovery is pending on this Safe" });
      const prepared = await prepareSafeSetupOperation(plan, [recoveryCancelTransaction(state.moduleAddress)]);
      prune(pendingSafeOperations);
      const requestId = randomUUID();
      pendingSafeOperations.set(requestId, {
        userId: user.id,
        kind: "cancel",
        userOperation: prepared.userOperation,
        challenge: passkeySafeChallenge(prepared.challenge),
        expiresAt: Date.now() + CEREMONY_TTL_MS,
      });
      res.status(201).json({
        requestId,
        credentialId: user.passkey!.credentialId,
        rpId: user.passkey!.rpId ?? SECURITY.rpId,
        challenge: passkeySafeChallenge(prepared.challenge),
        pendingRecovery: state.pending,
        submitTo: `/api/users/${user.id}/recovery/candide/cancel/${requestId}`,
      });
    }),
  );

  router.post(
    "/users/:id/recovery/candide/cancel/:requestId",
    wrap(async (req, res) => {
      const user = await userFor(req, res);
      if (!user) return;
      prune(pendingSafeOperations);
      const pending = pendingSafeOperations.get(req.params.requestId);
      if (!pending || pending.userId !== user.id || pending.kind !== "cancel") {
        return res.status(404).json({ error: "cancel request not found or expired" });
      }
      const plan = activePlan(user);
      // Claimed BEFORE any await: one approval submits the operation once.
      pendingSafeOperations.delete(req.params.requestId);
      // The passkey must have approved THIS operation's hash.
      await verifyOwnerAssertion(user, req.body, pending.challenge);
      // A cancel that is not confirmed on chain leaves the recovery running,
      // so nothing is marked CANCELED unless the chain says it happened.
      const op = await submitConfirmed(plan, pending.userOperation, req.body, res);
      if (!op) return;
      const opHash = op.userOpHash;
      await cancelRecoveriesOnChainVeto(user.id);
      res.json({ canceled: true, opHash });
    }),
  );

  // ---- recovery from a new device (no session) ---------------------------

  const findRecoverable = async (body: any): Promise<User | undefined> => {
    const email = typeof body?.email === "string" ? body.email : "";
    const address = typeof body?.safeAddress === "string" && ADDRESS_RE.test(body.safeAddress) ? body.safeAddress : "";
    const user = email ? (await store.findUserByEmail(email)) : address ? (await store.findUserBySafeAddress(address)) : undefined;
    if (!user) return undefined;
    const c = user.passkeySafe?.candideRecovery;
    if (!c || c.guardianStatus !== "active" || user.passkeySafe?.status !== "active") return undefined;
    return user;
  };

  const requestFor = async (req: express.Request, res: express.Response): Promise<RecoveryRequest | undefined> => {
    return store.tx(async () => {
      const found = await store.findRecoveryRequest(req.params.id);
      // A wrong or missing secret reads exactly like an unknown id: no oracle
      // for which ids exist.
      if (!found || found.mode !== "candide" || !secretMatches(found, presentedSecret(req))) {
        res.status(404).json({ error: "recovery not found" });
        return undefined;
      }
      // Read again under the user's row, the lock every writer of the request takes.
      await store.lockUser(found.userId);
      const r = (await store.findRecoveryRequest(found.id))!;
      if (["PASSKEY_PENDING", "OTP_PENDING"].includes(r.status) && Date.now() >= Date.parse(r.expiresAt)) {
        const expired = (await store.updateRecoveryRequestFrom(r.id, ["PASSKEY_PENDING", "OTP_PENDING"], { status: "EXPIRED" })) ?? r;
        res.status(410).json({ ...publicRequest(expired), error: "this recovery expired — start again" });
        return undefined;
      }
      return r;
    });
  };

  router.post(
    "/recovery/candide",
    wrap(async (req, res) => {
      if (!candideRecoveryEnabled()) {
        return res.status(503).json({ error: "email/SMS recovery is not available on this deployment" });
      }
      const user = await findRecoverable(req.body);
      if (!user) {
        return res.status(404).json({ error: "no account with email or SMS recovery set up matches that" });
      }
      const c = user.passkeySafe!.candideRecovery!;
      const now = new Date();
      const grace = recoveryGracePeriodSeconds(c.moduleAddress) ?? 0;
      // Read, cancel and insert under the user's row, the lock every writer of
      // a request takes: two starts cannot leave two open requests, and a
      // resume merges into the row as it is now.
      const decided = await store.tx(async () => {
        await store.lockUser(user.id);
        const open = (await store
          .recoveryRequestsForUser(user.id))
          .find((r) => r.mode === "candide" && (r.status === "RELAYING" || (["PASSKEY_PENDING", "OTP_PENDING", "GRACE_PERIOD"].includes(r.status) && Date.now() < Date.parse(r.expiresAt))));
        if (open && secretMatches(open, presentedSecret(req))) {
          // A resume starts a ceremony its holder is in: not superseded mid-way.
          const resumed = open.status === "PASSKEY_PENDING"
            ? await store.updateRecoveryRequestFrom(open.id, ["PASSKEY_PENDING"], { candide: { ...open.candide!, ceremonyAt: now.toISOString() } })
            : null;
          return { request: resumed ?? open, resumed: true as const };
        }
        // Only the browser that started a request may resume it. Anyone else who
        // names the account gets no id: a request with nothing invested yet
        // (PASSKEY_PENDING) is superseded by a fresh one of their own, which
        // still needs every OTP channel; one past that point, or one its holder
        // resumed within the last few minutes, is refused. A new request is not
        // protected by its age alone: a stranger restarting every few minutes
        // would otherwise lock the real owner out.
        if (open) {
          if (open.status !== "PASSKEY_PENDING") return "IN_PROGRESS" as const;
          const ceremonyAt = open.candide?.ceremonyAt;
          if (ceremonyAt && now.getTime() - Date.parse(ceremonyAt) < CEREMONY_TTL_MS) return "JUST_RESUMED" as const;
          const canceled = await store.updateRecoveryRequestFrom(open.id, ["PASSKEY_PENDING"], { status: "CANCELED", canceledAt: now.toISOString(), cancelReason: "superseded by a new recovery start" });
          if (!canceled) return "IN_PROGRESS" as const;
        }
        const secret = randomBytes(32).toString("base64url");
        const request = await newCandideRequest({
          id: randomUUID(),
          userId: user.id,
          safeAddress: user.passkeySafe!.address,
          mode: "candide",
          status: "PASSKEY_PENDING",
          requestedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + RECOVERY.requestTtlHours * 3600_000).toISOString(),
          recoveryDelayHours: Math.max(1, Math.round(grace / 3600)),
          guardianAddress: c.guardianAddress,
          recoveryModuleAddress: c.moduleAddress,
          factors: { kyc: "passed", otp: "pending", liveness: "pending", manualReview: "pending" },
          candide: { gracePeriodSeconds: grace, accessHash: hashSecret(secret) },
        });
        return { request, secret, resumed: false as const };
      });
      if (decided === "IN_PROGRESS") {
        return res.status(409).json({
          error: "a recovery for this account is already in progress — continue it in the browser that started it, or wait for it to finish or expire",
          code: "RECOVERY_IN_PROGRESS",
        });
      }
      if (decided === "JUST_RESUMED") {
        return res.status(409).json({
          error: "a recovery for this account is being completed — continue it in the browser that started it, or try again in a few minutes",
          code: "RECOVERY_IN_PROGRESS",
        });
      }
      const { request, resumed } = decided;
      const open = resumed;
      const secret = resumed ? undefined : decided.secret;
      const out: Record<string, unknown> = {
        ...publicRequest(request),
        // Returned once, at creation; the caller sends it back in the
        // x-recovery-secret header on every step.
        ...(secret ? { recoverySecret: secret } : {}),
        channels: c.channels.map((ch) => ({ channel: ch.channel, target: maskTarget(ch.channel, ch.target) })),
        gracePeriodSeconds: grace,
      };
      if (request.status === "PASSKEY_PENDING") {
        out.registerChallenge = issueChallenge("register", `recovery:${request.id}`);
        out.rpId = SECURITY.rpId;
        out.submitTo = `/api/recovery/candide/${request.id}/passkey`;
      }
      res.status(open ? 200 : 201).json(out);
    }),
  );

  router.post(
    "/recovery/candide/:id/passkey",
    wrap(async (req, res) => {
      const request = await requestFor(req, res);
      if (!request) return;
      if (request.status !== "PASSKEY_PENDING") {
        return res.status(409).json({ ...publicRequest(request), error: `recovery is ${request.status}` });
      }
      const user = await store.findUser(request.userId);
      if (!user?.passkeySafe) return res.status(410).json({ error: "the account behind this recovery no longer exists" });
      if (passkeySubmits.has(request.id)) {
        return res.status(409).json({ ...publicRequest(request), error: "a passkey for this recovery is still being checked", code: "PASSKEY_SUBMIT_IN_PROGRESS" });
      }
      // Held from this check until the OTP_PENDING write, across the guardian
      // request: a second submit is refused and never sends a second one.
      passkeySubmits.add(request.id);
      try {
        const { credentialId, attestation, clientDataJSON, otpTicket: offeredTicket } = req.body ?? {};
        if (offeredTicket !== undefined && (typeof offeredTicket !== "string" || !OTP_TICKET_RE.test(offeredTicket))) {
          return res.status(400).json({ error: "otpTicket must be 32 or more random bytes, base64url" });
        }
        if (!credentialId || typeof credentialId !== "string" || !attestation || !clientDataJSON) {
          return res.status(400).json({ error: "credentialId, attestation and clientDataJSON required" });
        }
        if ((await store.findUserByCredential(credentialId))) {
          return res.status(409).json({ error: "that passkey already belongs to an account" });
        }
        let reg;
        try {
          reg = verifyRegistration(attestation, clientDataJSON, SECURITY.rpId, SECURITY.origins, `recovery:${request.id}`);
        } catch (err: any) {
          return res.status(400).json({ error: redactedMessage(err) });
        }
        if (reg.credentialId !== credentialId) return res.status(400).json({ error: "credentialId does not match attestation" });
        if (reg.key.alg !== "ES256") return res.status(400).json({ error: "the new passkey must be a P-256 (ES256) credential to own a Safe" });
        const owner = webauthnOwnerFromJwk(reg.key.jwk);
        if (!owner) return res.status(400).json({ error: "could not read the new passkey's public key" });
        const plan = user.passkeySafe;
        // The new passkey becomes the ONLY owner.
        const newOwners: `0x${string}`[] = [passkeyAccountAddress(owner)];
        const newThreshold = 1;

        const sig = await requestSignatureChallenge(plan.address, newOwners, newThreshold);
        // Canceled or expired during the wait: record nothing. Read and written
        // in one transaction, so the status checked is the one written over.
        const otpTicket = typeof offeredTicket === "string" ? offeredTicket : randomBytes(32).toString("base64url");
        const written = await store.tx(async () => {
          await store.lockUser(request.userId);
          const current = await store.findRecoveryRequest(request.id);
          if (current?.status !== "PASSKEY_PENDING") return { current };
          return { updated: await store.updateRecoveryRequestFrom(request.id, ["PASSKEY_PENDING"], {
            status: "OTP_PENDING",
            candide: {
              ...(current.candide ?? {}),
              newPasskey: {
                credentialId,
                publicKey: reg.key,
                signCount: reg.signCount,
                rpId: SECURITY.rpId,
                attestation,
                createdAt: new Date().toISOString(),
              },
              newOwners,
              newThreshold,
              otpTicketHash: hashSecret(otpTicket),
              serviceRequestId: sig.requestId,
              requiredVerifications: sig.requiredVerifications,
              auths: sig.auths.map((a) => ({ challengeId: a.challengeId, channel: a.channel, target: a.target, verified: false })),
            },
          }) };
        });
        if (!written.updated) {
          const current = written.current;
          return res.status(409).json({ ...(current ? publicRequest(current) : {}), error: `recovery is ${current?.status ?? "gone"}` });
        }
        const updated = written.updated;
        // Returned once (or the browser's own, kept before it submitted): the
        // codes the owner receives confirm the credential registered HERE, so
        // only this browser may submit them.
        res.json({ ...publicRequest(updated), otpTicket, submitTo: `/api/recovery/candide/${request.id}/otp` });
      } finally {
        passkeySubmits.delete(request.id);
      }
    }),
  );

  router.post(
    "/recovery/candide/:id/otp",
    wrap(async (req, res) => {
      const request = await requestFor(req, res);
      if (!request) return;
      const c = request.candide;
      if (request.status !== "OTP_PENDING" || !c?.serviceRequestId || !c.auths || !c.newOwners || !c.newPasskey) {
        return res.status(409).json({ ...publicRequest(request), error: `recovery is ${request.status}` });
      }
      if (!otpTicketMatches(request, req)) {
        return res.status(403).json({
          error: "the passkey this recovery would install was not created in this browser — do not enter codes here; start recovery again from this device",
          code: "WRONG_BROWSER",
        });
      }
      const challengeId = String(req.body?.challengeId ?? "");
      const auth = c.auths.find((a) => a.challengeId === challengeId);
      if (!auth) return res.status(404).json({ error: "unknown challenge for this recovery" });
      if (auth.verified) return res.status(409).json({ error: "that channel is already verified" });
      // Bounded like enrolment: past the limit the request is canceled, so a
      // guesser must start over (and the owner sees a canceled attempt), while
      // Candide's own throttle stays the outer bound. Every guess is counted
      // on the stored row before the await, as enrolment does: parallel
      // guesses each see the one before, and a wrong code the SDK throws on
      // still counts.
      const counted = await store.countRecoveryOtpAttempt(request.id, OTP_MAX_ATTEMPTS);
      if (!counted) return res.status(409).json({ error: "this recovery is no longer waiting for codes" });
      if (counted.over) return res.status(429).json({ error: "too many wrong codes — this recovery is canceled; start again" });

      const result = await submitSignatureChallenge(c.serviceRequestId, challengeId, req.body?.otp);
      if (!result.success) {
        return res.status(400).json({ error: "the code was not accepted" });
      }
      const auths = c.auths.map((a) => (a.challengeId === challengeId ? { ...a, verified: true } : a));
      // Read again: the stored count includes guesses made during the await;
      // `c` is the copy from before it.
      const stored = (await store.findRecoveryRequest(request.id))?.candide;
      let patch: Partial<RecoveryRequest> = { candide: { ...c, ...stored, auths } };
      let held: Relay | null = null;

      if (result.guardianSignature && result.guardianAddress) {
        // Every channel is verified: Candide has signed. Execute now — the
        // grace period starts on chain, not when someone remembers to click.
        // The reserve is claimed first, one conditional write from
        // OTP_PENDING (§2 rule 5): a reject or the expiry either landed
        // before (and the claim fails) or comes after (and refuses RELAYING).
        held = await claimRelay(request.id, "OTP_PENDING");
        if (!held) return res.status(409).json({ error: "this recovery is no longer waiting for codes" });
        let executed: Awaited<ReturnType<typeof executeRecovery>>;
        try {
          executed = await executeRecovery(request.safeAddress, c.newOwners, c.newThreshold ?? 1, result.guardianAddress, result.guardianSignature);
        } catch (err) {
          await releaseRelay(request.id, held);
          throw err;
        }
        // Harness-only: a test cannot wait for even the 3-minute module.
        // HARNESS.enabled is false on every real-money chain by construction,
        // so this can never shorten a production grace period.
        const simulatedGrace = HARNESS.enabled ? Number(process.env.RECOVERY_SIMULATED_GRACE_SECONDS ?? "") : NaN;
        const grace = Number.isFinite(simulatedGrace) && simulatedGrace >= 0
          ? simulatedGrace
          : c.gracePeriodSeconds ?? recoveryGracePeriodSeconds(request.recoveryModuleAddress) ?? 0;
        const now = new Date();
        let verifierDeployTxHash: string | undefined;
        try {
          const owner = webauthnOwnerFromJwk(c.newPasskey.publicKey.jwk);
          if (owner) verifierDeployTxHash = await deployVerifierForOwner(owner);
        } catch (err: any) {
          console.error(`recovery ${request.id}: verifier deploy failed (the verifier sweep retries it): ${describeCause(err)}`);
        }
        patch = {
          status: "GRACE_PERIOD",
          factors: { ...request.factors, otp: "passed" },
          candide: {
            ...c,
            ...stored,
            auths,
            otpTicketHash: undefined,
            guardianAddress: result.guardianAddress,
            recoveryRequestId: executed.id,
            executedAt: now.toISOString(),
            gracePeriodSeconds: grace,
            finalizeAfter: new Date(now.getTime() + grace * 1000).toISOString(),
            ...(verifierDeployTxHash ? { verifierDeployTxHash } : {}),
          },
        };
        console.log(`RECOVERY: ${request.id} executed on chain for Safe ${request.safeAddress}; finalizable after ${patch.candide!.finalizeAfter}`);
      }
      // Executed: on chain now, so the write is what happened. It goes over
      // the reserve; one that an on-chain cancel ended meanwhile stays ended.
      const updated = held
        ? (await endRelay(request.id, held, patch)) ?? (await store.findRecoveryRequest(request.id))!
        : await store.updateRecoveryRequest(request.id, patch);
      res.json({
        ...publicRequest(updated),
        ...(updated.status === "GRACE_PERIOD" ? { finalizeVia: `/api/recovery/candide/${request.id}/finalize` } : {}),
      });
    }),
  );

  router.post(
    "/recovery/candide/:id/finalize",
    wrap(async (req, res) => {
      const request = await requestFor(req, res);
      if (!request) return;
      if (request.status === "FINALIZED") return res.json(publicRequest(request));
      if (request.status === "RELAYING") {
        return res.status(409).json({ ...publicRequest(request), error: "this recovery is being finalized — check again in a minute", code: "BUSY" });
      }
      if (request.status !== "GRACE_PERIOD") {
        return res.status(409).json({ ...publicRequest(request), error: `recovery is ${request.status}` });
      }
      const updated = await finalizeCandideRecovery(request);
      if (updated.status !== "FINALIZED") {
        return res.status(502).json({ ...publicRequest(updated), error: updated.candide?.finalizeError ?? "not finalized yet" });
      }
      // No session here. The new passkey is now the account's passkey, and
      // signing in with it (the ordinary login) is the proof of the new
      // credential; a session keyed on this route would be keyed on knowing
      // a secret that sat in a browser, not on holding the authenticator.
      res.json(publicRequest(updated));
    }),
  );

  router.get(
    "/recovery/candide/:id",
    wrap(async (req, res) => {
      const request = await requestFor(req, res);
      if (!request) return;
      res.json(publicRequest(request));
    }),
  );

  // An open request refuses every other starter (above), so a stranger who
  // names the account can hold one until it expires; the owner has lost the
  // passkey that could cancel it. An operator clears one that has not reached
  // the chain, as for a Zoldenburg request; once executed only the owner's
  // passkey can cancel.
  router.get(
    "/admin/recoveries/candide",
    wrap(async (req, res) => {
      if (!requireOperator(req, res)) return;
      const requests = await mapSeq((await store.list("recoveryRequests"))
        .filter((r) => r.mode === "candide" && ["PASSKEY_PENDING", "OTP_PENDING"].includes(r.status) && Date.now() < Date.parse(r.expiresAt))
        .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt))
        .slice(0, 200), async (r) => ({
          id: r.id,
          userId: r.userId,
          email: (await store.findUser(r.userId))?.email ?? null,
          safeAddress: r.safeAddress,
          status: r.status,
          requestedAt: r.requestedAt,
          expiresAt: r.expiresAt,
        }));
      res.json({ requests });
    }),
  );

  router.post(
    "/admin/recoveries/candide/:id/reject",
    wrap(async (req, res) => {
      if (!requireOperator(req, res)) return;
      const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";
      // The write is conditional on the status, as the OTP route's claim of
      // its reserve is: one of the two wins, and the other sees it.
      const out = await store.tx(async () => {
        const found = await store.findRecoveryRequest(req.params.id);
        if (!found || found.mode !== "candide") return { status: 404, body: { error: "recovery not found" } };
        // Read again under the user's row, which the OTP route's claim also takes.
        await store.lockUser(found.userId);
        const r = (await store.findRecoveryRequest(found.id))!;
        const from = ["PASSKEY_PENDING", "OTP_PENDING"] as const;
        if (!(from as readonly string[]).includes(r.status)) {
          return { status: 409, body: { error: `recovery is ${r.status === "RELAYING" ? "being executed" : r.status} — once executed only the owner's passkey can cancel it` } };
        }
        if (!reason) return { status: 400, body: { error: "give a reason — the person sees it" } };
        const updated = await store.updateRecoveryRequestFrom(r.id, from, {
          status: "CANCELED",
          canceledAt: new Date().toISOString(),
          cancelReason: reason,
          reviewedBy: operatorLabel(req),
        });
        return updated ? { updated } : { status: 409, body: { error: "recovery moved on — reload" } };
      });
      const { updated } = out;
      if (!updated) return res.status(out.status!).json(out.body);
      console.log(`RECOVERY: ${updated.id} rejected by ${operatorLabel(req)}`);
      res.json({ id: updated.id, status: updated.status, cancelReason: updated.cancelReason });
    }),
  );

  return router;
}
