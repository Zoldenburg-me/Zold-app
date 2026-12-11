/**
 * Recovery with a Turnkey guardian, offline: the chain is a stub, the
 * guardian key a local account standing in for the Turnkey wallet, the new
 * passkey a software one.
 *
 * Proves, not just the happy path:
 *  - only an account whose Safe has an active Google/Apple guardian can
 *    start one; a request is resumed only with its secret; a stranger who
 *    knows the email cannot lock the owner out (parallel requests, at most
 *    five open, none while a recovery is on chain);
 *  - nothing is relayed until the owner's "someone asked" alert has gone out
 *    (fail closed: no mail, no relay);
 *  - the new passkey waits on the request, never on the account, until the
 *    chain shows it as the owner;
 *  - a signature is accepted only from the guardian recorded on the request,
 *    over the digest recomputed from the module (refused on a mismatch),
 *    while the module still lists that guardian at threshold 1 and holds no
 *    other recovery; then it is relayed with v 27/28 and the grace period
 *    comes from the chain;
 *  - finalise binds the new passkey only once the owners match; the sweep
 *    expires and finalises; the owner sees an open request and can cancel it;
 *  - the alert mail, the on-chain cancel and the public view cover the mode.
 *
 * What it cannot prove: a real Turnkey signature, the relayed transaction,
 * or the module's grace period. No chain runs here.
 */
import "./_test-env.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { privateKeyToAccount } from "viem/accounts";
import { keccak256, toHex, type Hex } from "viem";
import { makeSoftwarePasskey } from "./_software-passkey.js";
import { filterSeq } from "../services/api/src/seq.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { createTurnkeyRecoveryRouter } = await import("../services/api/src/routes/recovery-turnkey-requests.js");
const { setOperator } = await import("../services/api/src/operators/principal.js");
const { sweepTurnkeyRecoveries } = await import("../services/api/src/recovery/turnkey-recovery.js");
const { recoveryTypedData, recoveryDigest } = await import("../services/api/src/recovery/zoldenburg-guardian.js");
const { FINISHED_SHOWN_MS, finishedRequestFor, publicRecoveryRequest } = await import("../services/api/src/recovery.js");
const { store } = await import("../services/api/src/store.js");
type Chain = import("../services/api/src/recovery/turnkey-recovery.js").TurnkeyRecoveryChain;

let failed = 0;
let passed = 0;
const check = async (name: string, fn: () => unknown) => {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${(e as Error).message}`);
  }
};

const ORIGIN = "http://localhost:3000";
const addr = (c: string) => `0x${c.repeat(40)}` as `0x${string}`;
const MODULE = addr("9");
const SAFE = addr("a");
const guardian = privateKeyToAccount(keccak256(toHex("turnkey-recovery-guardian")));
const stranger = privateKeyToAccount(keccak256(toHex("turnkey-recovery-stranger")));
const now = new Date().toISOString();

const passkey = (label: string) => ({ credentialId: label, rpId: "localhost", publicKey: { jwk: { kty: "EC" }, alg: "ES256" }, signCount: 0, createdAt: now });
const safe = (extra: Record<string, unknown> = {}) => ({ address: SAFE, status: "active", threshold: 1, passkeyPublicKey: { x: "0x01", y: "0x02" }, createdAt: now, ...extra });
const tkGuardian = (status = "active", address: `0x${string}` = guardian.address) => ({ kind: "self-social", address, turnkeySubOrgId: "sub-1", status, createdAt: now, activeAt: now });
const user = (id: string, extra: Record<string, unknown>) => ({
  id, name: id, email: `${id}@example.com`, country: "DE", kycStatus: "approved", iban: "", address: SAFE, createdAt: now, passkey: passkey(`old-${id}`), ...extra,
});
await store.addUser(user("u_rec", { passkeySafe: safe({ socialGuardians: [tkGuardian()] }) }) as any);
await store.addUser(user("u_none", { passkeySafe: safe() }) as any);
await store.addUser(user("u_created", { passkeySafe: safe({ socialGuardians: [tkGuardian("created")] }) }) as any);
await store.addUser(user("u_imported", { passkeySafe: safe({ importedAt: now, socialGuardians: [tkGuardian()] }) }) as any);

// ---- the chain, as the module would answer ---------------------------------
const chainState = {
  guardians: [guardian.address] as `0x${string}`[],
  threshold: 1,
  pending: null as null | { newOwners: `0x${string}`[]; newThreshold: number; executeAfter: number },
  owners: [addr("e")] as string[],
  digestOff: false,
};
const relayed: { td: any; signer: string; signature: Hex }[] = [];
const finalized: string[] = [];
const verifiers: unknown[] = [];
const GRACE_END = Math.floor(Date.now() / 1000) + 3600;
const chain: Chain = {
  async readState() {
    return { moduleAddress: MODULE, moduleEnabled: true, guardians: [...chainState.guardians], threshold: chainState.threshold, pending: chainState.pending };
  },
  async nonce() { return 0n; },
  async onChainDigest(td) { return chainState.digestOff ? (`0x${"00".repeat(32)}` as Hex) : recoveryDigest(td); },
  async relayRecovery(td, signer, signature) {
    relayed.push({ td, signer, signature });
    chainState.pending = { newOwners: td.message.newOwners, newThreshold: Number(td.message.newThreshold), executeAfter: GRACE_END };
    return { txHash: `0x${"5a".repeat(32)}` as `0x${string}` };
  },
  async relayFinalize(_module, safeAddress) {
    finalized.push(safeAddress);
    if (chainState.pending) chainState.owners = chainState.pending.newOwners;
    return { txHash: `0x${"f1".repeat(32)}` as `0x${string}` };
  },
  async safeOwners() { return [...chainState.owners] as `0x${string}`[]; },
  async deployVerifier(owner) { verifiers.push(owner); return "0xverifier"; },
};

let switchOn = true;
const requireUserSession = async (req: express.Request, res: express.Response, userId: string) => {
  if (req.get("x-test-user") === userId) return true;
  res.status(401).json({ error: "sign in" });
  return false;
};
const app = express();
app.use(express.json());
let mailOn = true;
const ownerAlerted = (r: any) => mailOn && Boolean(r.ownerAlerts?.requested);
const markAlerted = async (rid: string) => await store.updateRecoveryRequest(rid, { ownerAlerts: { requested: new Date().toISOString() } });
const activityReads: { subOrgId: string; activityId: string }[] = [];
const turnkey = () => ({
  async signActivity(subOrgId: string, activityId: string) {
    activityReads.push({ subOrgId, activityId });
    return { id: activityId, status: "ACTIVITY_STATUS_COMPLETED" };
  },
});
// Stands in for the operator gate server.ts mounts on /api/admin.
app.use((req, _res, next) => { if (req.get("x-test-operator")) setOperator(req, { id: "op_1", name: "Op", sessionId: "s_1" }); next(); });
app.use("/api", createTurnkeyRecoveryRouter({ requireUserSession, enabled: () => switchOn, chain, ownerAlerted, turnkey }));
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(500).json({ error: String(err?.message ?? err) }));
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as any).port}/api`;
const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(`${base}${p}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
};
/** Turnkey's answer shape: r, s and v (the recovery id 00/01), hex without 0x. */
const turnkeySign = async (account: typeof guardian, digest: Hex) => {
  const sig = await account.sign({ hash: digest });
  return { r: sig.slice(2, 66), s: sig.slice(66, 130), v: (parseInt(sig.slice(130, 132), 16) - 27).toString(16).padStart(2, "0") };
};

try {
  console.log("starting");

  await check("switch off: the routes answer 404 TURNKEY_OFF", async () => {
    switchOn = false;
    try {
      const r = await call("POST", "/recovery/turnkey/requests", { email: "u_rec@example.com" });
      assert.equal(r.status, 404);
      assert.equal(r.body.code, "TURNKEY_OFF");
    } finally {
      switchOn = true;
    }
  });

  await check("only an account with an active Google/Apple guardian on its own Safe can start", async () => {
    for (const email of ["nobody@example.com", "u_none@example.com", "u_created@example.com", "u_imported@example.com"]) {
      const r = await call("POST", "/recovery/turnkey/requests", { email });
      assert.equal(r.status, 404, email);
    }
  });

  let id = "";
  let secret = "";
  let challenge = "";
  await check("start: a secret once, the request PASSKEY_PENDING for the guardian on the account", async () => {
    const r = await call("POST", "/recovery/turnkey/requests", { email: "u_rec@example.com" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.mode, "turnkey");
    assert.equal(r.body.status, "PASSKEY_PENDING");
    for (const k of ["userId", "safeAddress", "guardianAddress", "recoveryModuleAddress", "userHandle"]) {
      assert.equal(r.body[k], undefined, `${k} is not shown to whoever knows the email`);
    }
    assert.ok(!/0x[0-9a-fA-F]{40}/.test(JSON.stringify(r.body)), "the start names no address");
    assert.equal(r.body.turnkey?.guardianSubOrgId, undefined);
    const row = (await store.findRecoveryRequest(r.body.id))!;
    assert.equal(row.guardianAddress, guardian.address);
    assert.equal(row.recoveryModuleAddress.toLowerCase(), MODULE.toLowerCase());
    assert.ok(Date.parse(row.expiresAt) - Date.now() <= 3600_000, "an unapproved Google/Apple recovery times out within the hour");
    assert.match(r.body.recoverySecret, /^[A-Za-z0-9_-]{40,}$/);
    assert.equal(r.body.submitTo, `/api/recovery/turnkey/requests/${r.body.id}/passkey`);
    assert.equal(r.body.turnkey?.accessHash, undefined, "the secret's hash never leaves");
    ({ id, recoverySecret: secret, registerChallenge: challenge } = r.body);
  });

  const auth = () => ({ "x-recovery-secret": secret });

  let strangerId = "";
  await check("a second start without the secret is a separate request (a stranger cannot lock the owner out); with it, the same request resumes", async () => {
    const r = await call("POST", "/recovery/turnkey/requests", { email: "u_rec@example.com" });
    assert.equal(r.status, 201);
    assert.notEqual(r.body.id, id);
    strangerId = r.body.id;
    const again = await call("POST", "/recovery/turnkey/requests", { email: "u_rec@example.com", recoverySecret: secret });
    assert.equal(again.status, 200);
    assert.equal(again.body.id, id);
    assert.equal(again.body.recoverySecret, undefined, "the secret is handed out once");
    challenge = again.body.registerChallenge;
  });

  await check("a request id without its secret is a 404", async () => {
    assert.equal((await call("GET", `/recovery/turnkey/requests/${id}`)).status, 404);
    assert.equal((await call("GET", `/recovery/turnkey/requests/${id}`, undefined, { "x-recovery-secret": "nope" })).status, 404);
  });

  await check("the digest is not offered before the new passkey exists", async () => {
    const r = await call("GET", `/recovery/turnkey/requests/${id}/digest`, undefined, auth());
    assert.equal(r.status, 409);
  });

  /** Runs `fn` just before the `n`th store.lockUser of the next call: the
   *  moment between a route's first read and its transaction's re-read. */
  const onLockUser = (n: number, fn: () => Promise<unknown>) => {
    const real = store.lockUser;
    let seen = 0;
    (store as any).lockUser = async (userId: string) => {
      if (++seen === n) {
        (store as any).lockUser = real;
        await fn();
      }
      return real(userId);
    };
    return () => ((store as any).lockUser = real);
  };

  await check("a request that lapses during the passkey ceremony expires: 410, and its passkey is not held", async () => {
    const key = await makeSoftwarePasskey("turnkey-recovery-lapse", ORIGIN);
    const lapsing = (await call("POST", "/recovery/turnkey/requests", { email: "u_rec@example.com" })).body;
    // The first lock is the request's own read; the second is the submit's transaction.
    const restore = onLockUser(2, () => store.updateRecoveryRequest(lapsing.id, { expiresAt: new Date(Date.now() - 1000).toISOString() }));
    try {
      const r = await call("POST", `/recovery/turnkey/requests/${lapsing.id}/passkey`, key.register(lapsing.registerChallenge), { "x-recovery-secret": lapsing.recoverySecret });
      assert.equal(r.status, 410, JSON.stringify(r.body));
    } finally {
      restore();
    }
    const row = (await store.findRecoveryRequest(lapsing.id))!;
    assert.equal(row.status, "EXPIRED");
    assert.equal(row.turnkey?.newPasskey, undefined);
  });

  await check("a start that finds a recovery under way only under the lock answers 409 and adds nothing", async () => {
    const before = (await store.list("recoveryRequests")).length;
    // The pre-check passes; the request enters its waiting period before the start's transaction.
    const restore = onLockUser(1, () => store.updateRecoveryRequest(id, { status: "GRACE_PERIOD" }));
    try {
      const r = await call("POST", "/recovery/turnkey/requests", { email: "u_rec@example.com" });
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.equal(r.body.code, "RECOVERY_IN_PROGRESS");
    } finally {
      restore();
      await store.updateRecoveryRequest(id, { status: "PASSKEY_PENDING" });
    }
    assert.equal((await store.list("recoveryRequests")).length, before);
  });

  const newKey = await makeSoftwarePasskey("turnkey-recovery-new", ORIGIN);
  await check("the new passkey is held on the request, not the account, and never shown", async () => {
    const r = await call("POST", `/recovery/turnkey/requests/${id}/passkey`, newKey.register(challenge), auth());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, "REVIEW_PENDING");
    assert.equal(r.body.turnkey.newPasskeyRegistered, true);
    assert.equal(r.body.turnkey.newPasskey, undefined);
    assert.equal((await store.findUser("u_rec"))!.passkey!.credentialId, "old-u_rec", "the account keeps its passkey");
    assert.equal((await store.findRecoveryRequest(id))!.turnkey!.newOwners!.length, 1);
  });

  console.log("signing");

  await check("a pending signature is read in the request's own guardian sub-org, behind its secret", async () => {
    activityReads.length = 0;
    const r = await call("GET", `/recovery/turnkey/requests/${id}/activity/act-1`, undefined, auth());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.activity.status, "ACTIVITY_STATUS_COMPLETED");
    assert.deepEqual(activityReads, [{ subOrgId: (await store.findRecoveryRequest(id))!.turnkey!.guardianSubOrgId, activityId: "act-1" }]);
    assert.equal((await call("GET", `/recovery/turnkey/requests/${id}/activity/act-1`)).status, 404, "no secret, no read");
    assert.equal((await call("GET", `/recovery/turnkey/requests/${id}/activity/a.b`, undefined, auth())).status, 400);
    assert.equal(activityReads.length, 1);
  });

  let digest = "" as Hex;
  await check("the digest is the module's ExecuteRecovery hash for the new owner", async () => {
    const r = await call("GET", `/recovery/turnkey/requests/${id}/digest`, undefined, auth());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const rq = (await store.findRecoveryRequest(id))!;
    const expected = recoveryDigest(recoveryTypedData({ moduleAddress: MODULE, safeAddress: SAFE, newOwners: rq.turnkey!.newOwners!, newThreshold: 1, nonce: 0n }));
    assert.equal(r.body.digest, expected);
    assert.deepEqual(Object.keys(r.body), ["digest"], "the sub-org and address come from the guardian's own login");
    digest = r.body.digest;
  });

  await check("a digest the module would not compute is refused (DIGEST_MISMATCH)", async () => {
    chainState.digestOff = true;
    try {
      const r = await call("GET", `/recovery/turnkey/requests/${id}/digest`, undefined, auth());
      assert.equal(r.status, 503, "503, not 502: Cloudflare replaces a 502's body");
      assert.equal(r.body.code, "DIGEST_MISMATCH");
      await markAlerted(id);
      const s = await call("POST", `/recovery/turnkey/requests/${id}/signature`, await turnkeySign(guardian, digest), auth());
      assert.equal(s.body.code, "DIGEST_MISMATCH");
      assert.equal(relayed.length, 0);
    } finally {
      chainState.digestOff = false;
      await store.updateRecoveryRequest(id, { ownerAlerts: undefined });
    }
  });

  await check("nothing is relayed before the owner's alert went out, or without mail at all", async () => {
    const r = await call("POST", `/recovery/turnkey/requests/${id}/signature`, await turnkeySign(guardian, digest), auth());
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "OWNER_NOT_ALERTED");
    await markAlerted(id);
    mailOn = false;
    try {
      const off = await call("POST", `/recovery/turnkey/requests/${id}/signature`, await turnkeySign(guardian, digest), auth());
      assert.equal(off.body.code, "OWNER_NOT_ALERTED");
    } finally {
      mailOn = true;
    }
    assert.equal(relayed.length, 0);
  });

  await check("mid-relay the request reads as being approved, and stops once the relay lets go", async () => {
    await store.updateRecoveryRequest(id, { status: "RELAYING", relaying: { from: "REVIEW_PENDING", at: new Date().toISOString(), token: "t-test" } });
    try {
      const r = await call("GET", `/recovery/turnkey/requests/${id}`, undefined, auth());
      assert.equal(r.body.status, "REVIEW_PENDING");
      assert.equal(r.body.turnkey.approving, true);
    } finally {
      await store.updateRecoveryRequest(id, { status: "REVIEW_PENDING", relaying: undefined });
    }
    const r = await call("GET", `/recovery/turnkey/requests/${id}`, undefined, auth());
    assert.equal(r.body.turnkey.approving, undefined);
  });

  await check("a signature from anyone but the request's guardian is refused, nothing relayed", async () => {
    const r = await call("POST", `/recovery/turnkey/requests/${id}/signature`, await turnkeySign(stranger, digest), auth());
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "WRONG_SIGNER");
    assert.equal(relayed.length, 0);
  });

  await check("a malformed signature is refused", async () => {
    const r = await call("POST", `/recovery/turnkey/requests/${id}/signature`, { r: "11", s: "22", v: "00" }, auth());
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "BAD_SIGNATURE");
  });

  await check("a threshold above 1 is refused: collecting several approvals is not built", async () => {
    chainState.threshold = 2;
    try {
      const r = await call("POST", `/recovery/turnkey/requests/${id}/signature`, await turnkeySign(guardian, digest), auth());
      assert.equal(r.status, 409);
      assert.equal(r.body.code, "NEEDS_MORE_APPROVALS");
      assert.equal(relayed.length, 0);
    } finally {
      chainState.threshold = 1;
    }
  });

  await check("a guardian the module no longer lists is refused", async () => {
    chainState.guardians = [];
    try {
      const r = await call("POST", `/recovery/turnkey/requests/${id}/signature`, await turnkeySign(guardian, digest), auth());
      assert.equal(r.status, 409);
      assert.equal(r.body.code, "GUARDIAN_GONE");
    } finally {
      chainState.guardians = [guardian.address];
    }
  });

  await check("another recovery already on the module is refused", async () => {
    chainState.pending = { newOwners: [addr("d")], newThreshold: 1, executeAfter: GRACE_END };
    try {
      const r = await call("POST", `/recovery/turnkey/requests/${id}/signature`, await turnkeySign(guardian, digest), auth());
      assert.equal(r.status, 409);
      assert.equal(r.body.code, "RECOVERY_PENDING");
      assert.equal(relayed.length, 0);
    } finally {
      chainState.pending = null;
    }
  });

  await check("the guardian's signature is relayed with v 27/28, and the grace period comes from the chain", async () => {
    const r = await call("POST", `/recovery/turnkey/requests/${id}/signature`, await turnkeySign(guardian, digest), auth());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, "GRACE_PERIOD");
    assert.equal(relayed.length, 1);
    assert.equal(relayed[0].signer, guardian.address);
    assert.ok(["1b", "1c"].includes(relayed[0].signature.slice(130)), relayed[0].signature);
    assert.equal(r.body.turnkey.finalizeAfter, new Date(GRACE_END * 1000).toISOString());
    assert.equal((await store.findRecoveryRequest(id))!.turnkey!.recoveryHash, digest);
    assert.equal(verifiers.length, 1, "the new passkey's verifier is deployed ahead of its first use");
  });

  await check("a second signature does nothing", async () => {
    const r = await call("POST", `/recovery/turnkey/requests/${id}/signature`, await turnkeySign(guardian, digest), auth());
    assert.equal(r.status, 409);
    assert.equal(relayed.length, 1);
  });

  await check("the other open request is closed once one is on chain, and no new one starts while it is", async () => {
    assert.equal((await store.findRecoveryRequest(strangerId))!.status, "CANCELED");
    const r = await call("POST", "/recovery/turnkey/requests", { email: "u_rec@example.com" });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "RECOVERY_IN_PROGRESS");
  });

  console.log("owner");

  await check("the owner sees the request and the module's pending recovery", async () => {
    const r = await call("GET", "/users/u_rec/recovery/turnkey/requests", undefined, { "x-test-user": "u_rec" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.requests.length, 1);
    assert.equal(r.body.requests[0].id, id);
    assert.equal(r.body.requests[0].turnkey.newPasskey, undefined);
    assert.equal(r.body.onChain.pendingRecovery.executeAfter, GRACE_END);
  });

  await check("another user's session cannot read them", async () => {
    const r = await call("GET", "/users/u_rec/recovery/turnkey/requests", undefined, { "x-test-user": "u_none" });
    assert.equal(r.status, 401);
  });

  console.log("finalising");

  await check("finalise before the grace period ends is refused", async () => {
    const r = await call("POST", `/recovery/turnkey/requests/${id}/finalize`, {}, auth());
    assert.equal(r.status, 425);
  });

  await check("after the grace period, finalise binds the new passkey once the owners match", async () => {
    await store.updateRecoveryRequest(id, { turnkey: { ...(await store.findRecoveryRequest(id))!.turnkey!, finalizeAfter: new Date(Date.now() - 1000).toISOString() } });
    // Two at once (a double tap, or the sweep): one relays, the other waits.
    const realFinalize = chain.relayFinalize;
    chain.relayFinalize = async (m, safe) => { await new Promise((ok) => setTimeout(ok, 50)); return realFinalize(m, safe); };
    let both: any[];
    try {
      both = await Promise.all([1, 2].map(() => call("POST", `/recovery/turnkey/requests/${id}/finalize`, {}, auth())));
    } finally {
      chain.relayFinalize = realFinalize;
    }
    const r = both.find((x) => x.status === 200)!;
    assert.ok(r, JSON.stringify(both.map((x) => x.body)));
    assert.equal(both.find((x) => x !== r).body.code, "BUSY");
    assert.equal(r.body.status, "FINALIZED");
    assert.deepEqual(finalized, [SAFE], "finalizeRecovery relayed once");
    assert.equal((await store.findUser("u_rec"))!.passkey!.credentialId, newKey.credentialId, "the account now signs in with the new passkey");
  });

  await check("coming back with the finished request's secret answers it finished, not a new recovery", async () => {
    const before = (await store.recoveryRequestsForUser("u_rec")).length;
    const r = await call("POST", "/recovery/turnkey/requests", { email: "u_rec@example.com", recoverySecret: secret });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.id, id);
    assert.equal(r.body.status, "FINALIZED");
    assert.equal(r.body.registerChallenge, undefined, "no new passkey asked for");
    assert.equal((await store.recoveryRequestsForUser("u_rec")).length, before, "no new request");
  });

  await check("only a recently finished request answers: an old one, or a stopped one, lets a new start through", async () => {
    const mine = (r: any) => r.id === id;
    const finishedAt = Date.parse((await store.findRecoveryRequest(id))!.finalizedAt!);
    assert.ok(await finishedRequestFor("u_rec", "turnkey", mine, finishedAt + FINISHED_SHOWN_MS - 1000));
    assert.equal(await finishedRequestFor("u_rec", "turnkey", mine, finishedAt + FINISHED_SHOWN_MS + 1000), undefined, "past the window: a new loss");
    await store.updateRecoveryRequest(id, { status: "CANCELED" });
    try {
      assert.equal(await finishedRequestFor("u_rec", "turnkey", mine), undefined, "stopped: never answered as done");
    } finally {
      await store.updateRecoveryRequest(id, { status: "FINALIZED" });
    }
  });

  console.log("sweep and cancel");

  await check("the sweep expires an unanswered request and finalises one past its grace period", async () => {
    const mk = async (status: string, extra: Record<string, unknown> = {}) => {
      const r: any = {
        id: `sw-${status}`, userId: "u_none", safeAddress: SAFE, mode: "turnkey", status, requestedAt: now,
        expiresAt: new Date(Date.now() - 1000).toISOString(), recoveryDelayHours: 1, guardianAddress: guardian.address,
        recoveryModuleAddress: MODULE, factors: { kyc: "pending", otp: "pending", liveness: "pending", manualReview: "pending" }, turnkey: {}, ...extra,
      };
      await store.addRecoveryRequest(r);
      return r.id;
    };
    const expiring = await mk("PASSKEY_PENDING");
    const owners = [addr("7")];
    const sweptKey = await makeSoftwarePasskey("turnkey-recovery-swept", ORIGIN);
    const grace = await mk("GRACE_PERIOD", { turnkey: { newPasskey: { ...passkey(sweptKey.credentialId), publicKey: { jwk: sweptKey.jwk, alg: "ES256" } }, newOwners: owners, newThreshold: 1, finalizeAfter: new Date(Date.now() - 1000).toISOString() } });
    chainState.pending = { newOwners: owners, newThreshold: 1, executeAfter: 1 };
    const n = await sweepTurnkeyRecoveries(new Date(), chain);
    assert.equal((await store.findRecoveryRequest(expiring))!.status, "EXPIRED");
    assert.equal((await store.findRecoveryRequest(grace))!.status, "FINALIZED");
    assert.equal(n, 1);
    chainState.pending = null;
  });

  await check("the sweep never writes EXPIRED over a row that moved after it read the list", async () => {
    await store.addRecoveryRequest({
      id: "sw-moved", userId: "u_none", safeAddress: SAFE, mode: "turnkey", status: "PASSKEY_PENDING", requestedAt: now,
      expiresAt: new Date(Date.now() - 1000).toISOString(), recoveryDelayHours: 1, guardianAddress: guardian.address,
      recoveryModuleAddress: MODULE, factors: { kyc: "pending", otp: "pending", liveness: "pending", manualReview: "pending" }, turnkey: {},
    } as any);
    const realList = store.list;
    let moved = false;
    (store as any).list = async (name: any) => {
      const snap = await realList.call(store, name);
      // The guardian's approval lands between the sweep's read and its write.
      if (name === "recoveryRequests" && !moved) {
        moved = true;
        await store.updateRecoveryRequest("sw-moved", { status: "GRACE_PERIOD" });
      }
      return snap;
    };
    try {
      await sweepTurnkeyRecoveries(new Date(), chain);
    } finally {
      (store as any).list = realList;
    }
    assert.equal((await store.findRecoveryRequest("sw-moved"))!.status, "GRACE_PERIOD");
    await store.updateRecoveryRequest("sw-moved", { status: "FINALIZED" });
  });

  await check("the owner cancels a request still waiting for the guardian", async () => {
    await store.updateUser("u_none", { passkeySafe: { ...(await store.findUser("u_none"))!.passkeySafe!, socialGuardians: [tkGuardian()] as any } });
    chainState.owners = [addr("e")];
    const start = await call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" });
    assert.equal(start.status, 201, JSON.stringify(start.body));
    const other = await call("POST", `/users/u_none/recovery/turnkey/requests/${start.body.id}/cancel`, {}, { "x-test-user": "u_rec" });
    assert.equal(other.status, 401);
    const r = await call("POST", `/users/u_none/recovery/turnkey/requests/${start.body.id}/cancel`, {}, { "x-test-user": "u_none" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await store.findRecoveryRequest(start.body.id))!.status, "CANCELED");
  });

  const waitingFor = async (userId: string) =>
    (await store.recoveryRequestsForUser(userId)).filter((r) => r.mode === "turnkey" && ["PASSKEY_PENDING", "REVIEW_PENDING"].includes(r.status));

  await check("at most five requests wait per account; a start past the cap is refused and never pushes one out", async () => {
    for (const r of (await waitingFor("u_none"))) await store.updateRecoveryRequest(r.id, { status: "EXPIRED" });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" })).body.id);
    const flood = await call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" });
    assert.equal(flood.status, 429, JSON.stringify(flood.body));
    assert.equal(flood.body.code, "TOO_MANY_RECOVERIES");
    for (const id of ids) assert.equal((await store.findRecoveryRequest(id))!.status, "PASSKEY_PENDING", "the owner mid passkey prompt is not pushed out");
    // A slot frees itself when a request times out.
    await store.updateRecoveryRequest(ids[0], { expiresAt: new Date(Date.now() - 1000).toISOString() });
    const next = await call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" });
    assert.equal(next.status, 201, JSON.stringify(next.body));
  });

  await check("an operator clears a stranger's request that holds a slot; nobody else can", async () => {
    for (const r of (await waitingFor("u_none"))) await store.updateRecoveryRequest(r.id, { status: "EXPIRED" });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" })).body.id);
    assert.equal((await call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" })).status, 429, "the owner is locked out");
    const op = { "x-test-operator": "1" };
    assert.equal((await call("GET", "/admin/recoveries/turnkey")).status, 401, "operators only");
    assert.equal((await call("POST", `/admin/recoveries/turnkey/${ids[0]}/reject`, { reason: "not the owner" })).status, 401);
    const list = await call("GET", "/admin/recoveries/turnkey", undefined, op);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(ids.every((id) => list.body.requests.some((r: any) => r.id === id)));
    assert.ok(!JSON.stringify(list.body).includes("accessHash"));
    assert.equal((await call("POST", `/admin/recoveries/turnkey/${ids[0]}/reject`, {}, op)).status, 400, "a reason is required");
    const rejected = await call("POST", `/admin/recoveries/turnkey/${ids[0]}/reject`, { reason: "not the owner" }, op);
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    const stored = (await store.findRecoveryRequest(ids[0]))!;
    assert.equal(stored.status, "CANCELED");
    assert.equal(stored.reviewedBy, "operator:op_1");
    assert.equal((await call("POST", `/admin/recoveries/turnkey/${ids[0]}/reject`, { reason: "again" }, op)).status, 409, "once");
    assert.equal((await call("POST", "/admin/recoveries/turnkey/no-such-id/reject", { reason: "x" }, op)).status, 404);
    const owner = await call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" });
    assert.equal(owner.status, 201, "the freed slot lets the owner start");
    for (const r of (await waitingFor("u_none"))) await store.updateRecoveryRequest(r.id, { status: "EXPIRED" });
  });

  await check("a stranger's starts never expire the owner's request; with every slot taken, starts are refused", async () => {
    for (const r of (await waitingFor("u_none"))) await store.updateRecoveryRequest(r.id, { status: "EXPIRED" });
    const register = async (start: any, label: string) => {
      const key = await makeSoftwarePasskey(label, ORIGIN);
      const r = await call("POST", `/recovery/turnkey/requests/${start.id}/passkey`, key.register(start.registerChallenge), { "x-recovery-secret": start.recoverySecret });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    };
    const owner = (await call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" })).body;
    await register(owner, "turnkey-recovery-owner");
    // Ten at once: the cap is counted after the chain read, so a race cannot pass it.
    const strangers = (await Promise.all(Array.from({ length: 10 }, () => call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" })))).map((r) => r.body);
    assert.equal((await store.findRecoveryRequest(owner.id))!.status, "REVIEW_PENDING", "the owner's request survives");
    assert.equal((await waitingFor("u_none")).length, 5);
    const live = await filterSeq(strangers, async (b) => Boolean(b.id) && (await store.findRecoveryRequest(b.id))!.status === "PASSKEY_PENDING");
    for (const [i, b] of live.entries()) await register(b, `turnkey-recovery-stranger-${i}`);
    const refused = await call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" });
    assert.equal(refused.status, 429, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "TOO_MANY_RECOVERIES");
    assert.equal((await store.findRecoveryRequest(owner.id))!.status, "REVIEW_PENDING");
    for (const r of (await waitingFor("u_none"))) await store.updateRecoveryRequest(r.id, { status: "EXPIRED" });
  });

  await check("a signature racing the owner's cancel is refused before the relay", async () => {
    await store.updateUser("u_created", { passkeySafe: { ...(await store.findUser("u_created"))!.passkeySafe!, socialGuardians: [tkGuardian()] as any } });
    const start = await call("POST", "/recovery/turnkey/requests", { email: "u_created@example.com" });
    const h = { "x-recovery-secret": start.body.recoverySecret };
    const key = await makeSoftwarePasskey("turnkey-recovery-race", ORIGIN);
    await call("POST", `/recovery/turnkey/requests/${start.body.id}/passkey`, key.register(start.body.registerChallenge), h);
    await markAlerted(start.body.id);
    const d = await call("GET", `/recovery/turnkey/requests/${start.body.id}/digest`, undefined, h);
    const realNonce = chain.nonce;
    chain.nonce = async (m, s) => {
      // The owner cancels while the API is reading the module.
      await store.updateRecoveryRequest(start.body.id, { status: "CANCELED" });
      return realNonce(m, s);
    };
    try {
      const before = relayed.length;
      const r = await call("POST", `/recovery/turnkey/requests/${start.body.id}/signature`, await turnkeySign(guardian, d.body.digest), h);
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.equal(relayed.length, before, "nothing relayed");
    } finally {
      chain.nonce = realNonce;
    }
  });

  await check("the owner's cancel waits while a signature is being relayed, so the relay cannot overwrite it", async () => {
    const start = await call("POST", "/recovery/turnkey/requests", { email: "u_created@example.com" });
    const h = { "x-recovery-secret": start.body.recoverySecret };
    const key = await makeSoftwarePasskey("turnkey-recovery-cancel-race", ORIGIN);
    await call("POST", `/recovery/turnkey/requests/${start.body.id}/passkey`, key.register(start.body.registerChallenge), h);
    await markAlerted(start.body.id);
    const d = await call("GET", `/recovery/turnkey/requests/${start.body.id}/digest`, undefined, h);
    const realRelay = chain.relayRecovery;
    const pendingBefore = chainState.pending;
    let cancel: any;
    chain.relayRecovery = async (td, signer, sig) => {
      cancel = await call("POST", `/users/u_created/recovery/turnkey/requests/${start.body.id}/cancel`, {}, { "x-test-user": "u_created" });
      return realRelay(td, signer, sig);
    };
    try {
      const r = await call("POST", `/recovery/turnkey/requests/${start.body.id}/signature`, await turnkeySign(guardian, d.body.digest), h);
      assert.equal(cancel.status, 409, JSON.stringify(cancel.body));
      assert.equal(cancel.body.code, "BEING_SIGNED");
      assert.equal(r.body.status, "GRACE_PERIOD", "on chain, and the row says so");
    } finally {
      chain.relayRecovery = realRelay;
      chainState.pending = pendingBefore;
      await store.updateRecoveryRequest(start.body.id, { status: "CANCELED" });
    }
  });

  // A relay that landed but was never recorded (its caller cut off): the module
  // holds the recovery while the row still says REVIEW_PENDING.
  const landedUnrecorded = async (label: string) => {
    const start = await call("POST", "/recovery/turnkey/requests", { email: "u_created@example.com" });
    const h = { "x-recovery-secret": start.body.recoverySecret };
    const key = await makeSoftwarePasskey(label, ORIGIN);
    await call("POST", `/recovery/turnkey/requests/${start.body.id}/passkey`, key.register(start.body.registerChallenge), h);
    await markAlerted(start.body.id);
    const d = await call("GET", `/recovery/turnkey/requests/${start.body.id}/digest`, undefined, h);
    const row = (await store.findRecoveryRequest(start.body.id))!;
    assert.equal(row.status, "REVIEW_PENDING");
    chainState.pending = { newOwners: row.turnkey!.newOwners as `0x${string}`[], newThreshold: 1, executeAfter: GRACE_END };
    return { id: start.body.id as string, h, digest: d.body.digest as `0x${string}` };
  };
  const ownerCancel = (id: string) => call("POST", `/users/u_created/recovery/turnkey/requests/${id}/cancel`, {}, { "x-test-user": "u_created" });

  await check("a signature retried after its relay landed unrecorded records the grace period over its own reserve; the owner's cancel cannot slip in", async () => {
    const pendingBefore = chainState.pending;
    const { id, h, digest } = await landedUnrecorded("turnkey-recovery-retry-cancel");
    const realRead = chain.readState;
    const realOwners = chain.safeOwners;
    let reads = 0;
    let cancel: any;
    // Every chain call after the first module read is where the owner's cancel lands.
    const cancelOnce = async () => { if (!cancel) cancel = await ownerCancel(id); };
    chain.readState = async (plan) => { if (++reads > 1) await cancelOnce(); return realRead(plan); };
    chain.safeOwners = async (safe) => { await cancelOnce(); return realOwners(safe); };
    try {
      const before = relayed.length;
      const r = await call("POST", `/recovery/turnkey/requests/${id}/signature`, await turnkeySign(guardian, digest), h);
      assert.equal(relayed.length, before, "nothing relayed again");
      assert.ok(cancel, "the owner's cancel ran during the signature");
      assert.equal(cancel.status, 409, JSON.stringify(cancel.body));
      assert.equal(r.body.status, "GRACE_PERIOD", JSON.stringify(r.body));
      const row = (await store.findRecoveryRequest(id))!;
      assert.equal(row.status, "GRACE_PERIOD", "the row follows the chain, not the cancel");
      assert.equal(row.turnkey!.finalizeAfter, new Date(GRACE_END * 1000).toISOString());
    } finally {
      chain.readState = realRead;
      chain.safeOwners = realOwners;
      chainState.pending = pendingBefore;
      await store.updateRecoveryRequest(id, { status: "CANCELED" });
    }
  });

  await check("the owner's cancel of a request whose recovery is on chain is refused, and the row moves to the grace period", async () => {
    const pendingBefore = chainState.pending;
    const { id } = await landedUnrecorded("turnkey-recovery-cancel-onchain");
    try {
      const r = await ownerCancel(id);
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.equal(r.body.code, "NOT_CANCELABLE");
      assert.equal((await store.findRecoveryRequest(id))!.status, "GRACE_PERIOD");
    } finally {
      chainState.pending = pendingBefore;
      await store.updateRecoveryRequest(id, { status: "CANCELED" });
    }
  });

  await check("the owner's cancel refuses when the module cannot be read, and leaves the request as it was", async () => {
    const pendingBefore = chainState.pending;
    const { id } = await landedUnrecorded("turnkey-recovery-cancel-unread");
    const realRead = chain.readState;
    chain.readState = async () => { throw new Error("rpc down"); };
    try {
      const r = await ownerCancel(id);
      assert.equal(r.status, 503, JSON.stringify(r.body));
      assert.equal(r.body.code, "UNAVAILABLE");
      assert.equal((await store.findRecoveryRequest(id))!.status, "REVIEW_PENDING");
    } finally {
      chain.readState = realRead;
      chainState.pending = pendingBefore;
      await store.updateRecoveryRequest(id, { status: "CANCELED" });
    }
  });

  const operatorReject = (id: string) => call("POST", `/admin/recoveries/turnkey/${id}/reject`, { reason: "not the owner" }, { "x-test-operator": "1" });

  await check("an operator cannot reject a request whose recovery is on chain; the row moves to the grace period", async () => {
    const pendingBefore = chainState.pending;
    const { id } = await landedUnrecorded("turnkey-recovery-reject-onchain");
    try {
      const r = await operatorReject(id);
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.equal(r.body.code, "NOT_CANCELABLE");
      assert.equal((await store.findRecoveryRequest(id))!.status, "GRACE_PERIOD");
    } finally {
      chainState.pending = pendingBefore;
      await store.updateRecoveryRequest(id, { status: "CANCELED" });
    }
  });

  await check("an operator's reject refuses when the module cannot be read, and leaves the request as it was", async () => {
    const pendingBefore = chainState.pending;
    const { id } = await landedUnrecorded("turnkey-recovery-reject-unread");
    const realRead = chain.readState;
    chain.readState = async () => { throw new Error("rpc down"); };
    try {
      const r = await operatorReject(id);
      assert.equal(r.status, 503, JSON.stringify(r.body));
      assert.equal((await store.findRecoveryRequest(id))!.status, "REVIEW_PENDING");
    } finally {
      chain.readState = realRead;
      chainState.pending = pendingBefore;
      await store.updateRecoveryRequest(id, { status: "CANCELED" });
    }
  });

  await check("a failure below us answers a fixed message and a log reference, never its cause", async () => {
    const realRead = chain.readState;
    chain.readState = async () => { throw new Error("bundler said: nonce too low at https://rpc.example/v1/SECRETKEY"); };
    try {
      const r = await call("POST", "/recovery/turnkey/requests", { email: "u_created@example.com" });
      assert.equal(r.status, 503);
      assert.equal(r.body.code, "UNAVAILABLE");
      assert.match(r.body.ref, /^[0-9a-f]{8}$/);
      assert.doesNotMatch(JSON.stringify(r.body), /nonce|bundler|SECRETKEY|rpc\.example/);
    } finally {
      chain.readState = realRead;
    }
  });

  await check("an expired request answers 410 to its starter", async () => {
    const start = await call("POST", "/recovery/turnkey/requests", { email: "u_none@example.com" });
    await store.updateRecoveryRequest(start.body.id, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    const r = await call("GET", `/recovery/turnkey/requests/${start.body.id}`, undefined, { "x-recovery-secret": start.body.recoverySecret });
    assert.equal(r.status, 410);
  });
} finally {
  server.close();
}

console.log("covered elsewhere");

await check("the public view hides the new passkey and the secret's hash", () => {
  const out: any = publicRecoveryRequest({ id: "x", mode: "turnkey", turnkey: { accessHash: "h", newPasskey: passkey("p") as any, guardianSubOrgId: "sub-1" } } as any);
  assert.equal(out.turnkey.accessHash, undefined);
  assert.equal(out.turnkey.newPasskey, undefined);
  assert.equal(out.turnkey.newPasskeyRegistered, true);
});

await check("the alert mail, the on-chain cancel and the alert's completion time cover the turnkey mode", () => {
  const alerts = readFileSync(path.join(ROOT, "services/api/src/recovery/owner-alerts.ts"), "utf8");
  assert.match(alerts, /r\.mode !== "zoldenburg" && r\.mode !== "candide" && r\.mode !== "turnkey"/);
  assert.match(alerts, /r\.turnkey\?\.finalizeAfter/);
  const cancel = readFileSync(path.join(ROOT, "services/api/src/routes/recovery-candide.ts"), "utf8");
  assert.match(cancel, /r\.mode === "candide" \|\| r\.mode === "zoldenburg" \|\| r\.mode === "turnkey"/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
