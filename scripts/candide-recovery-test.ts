/**
 * Email/SMS recovery through Candide's guardian — enrolment and a full
 * lost-device recovery, against a stub recovery service.
 *
 * The stub speaks the SDK's wire shape (read from the SDK bundle, not
 * guessed): /v1/auth/register, /v1/auth/submit, /v1/auth/signature/request,
 * /v1/auth/signature/submit, /v1/config/getNetworkConfig and
 * /v1/recoveries/{create,execute,finalize}. It records every body so the
 * assertions can check what actually crossed the wire — the Safe-signed SIWE
 * statement, the new owner set, the guardian signature.
 *
 * Chain and bundler are simulated (LOCAL_HARNESS on hardhat): the property under test
 * is the state machine and its invariants, chiefly that the NEW passkey cannot
 * sign in until the recovery is finalized. The on-chain half (adding the
 * guardian, executing, finalizing) runs against Base Sepolia's 3-minute
 * module with a real Candide service URL, not here.
 *
 * Run: npm run recovery:candide:test
 */
// Must be first: pins the chain/keys before config.js reads the environment.
import "./_local-chain.js";
import assert from "node:assert/strict";
import { freePort } from "./_free-port.js";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { operatorKit, type OperatorKit } from "./_operator.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API_PORT = Number(process.env.TRANSF_API_PORT ?? 3041);
const RPC_URL = process.env.TRANSF_RPC_URL ?? "http://127.0.0.1:8545";
const RPC_PORT = new URL(RPC_URL).port || "8545";
const API = `http://127.0.0.1:${API_PORT}`;
const STUB_PORT = Number(process.env.TRANSF_STUB_PORT ?? await freePort());
const STUB = `http://127.0.0.1:${STUB_PORT}`;
const bin = (n: string) => (n === "tsx" ? path.join(ROOT, "node_modules/tsx/dist/cli.mjs") : path.join(ROOT, "node_modules/.bin", n));

const MODULE = "0x949d01d424bE050D09C16025dd007CB59b3A8c66"; // Candide's 3-minute test module
const GUARDIAN = "0x00000000000000000000000000000000C0FFEE01";
const OTP = "246810";
const EMAIL = "recover.me@example.com";
/** Stands for the operator in `call`: the request goes through the kit. */
const OPERATOR = "operator";
const PHONE_RAW = "+49 151 1234567";
const PHONE = "+491511234567";

let token = "";
const children: ChildProcess[] = [];

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();
const b64url = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const unb64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

function enc(v: any): Buffer {
  const head = (major: number, len: number) => {
    if (len < 24) return Buffer.from([(major << 5) | len]);
    if (len < 256) return Buffer.from([(major << 5) | 24, len]);
    const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(len, 1); return b;
  };
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const b = Buffer.from(v); return Buffer.concat([head(2, b.length), b]);
  }
  if (typeof v === "string") {
    const b = Buffer.from(v, "utf8"); return Buffer.concat([head(3, b.length), b]);
  }
  if (v instanceof Map) {
    const parts: Buffer[] = [head(5, v.size)];
    for (const [k, val] of v) parts.push(enc(k), enc(val));
    return Buffer.concat(parts);
  }
  throw new Error("enc: unsupported");
}

function rawToDer(raw: Buffer): Buffer {
  const int = (b: Buffer) => {
    let v = b; while (v.length > 1 && v[0] === 0) v = v.subarray(1);
    if (v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
    return Buffer.concat([Buffer.from([0x02, v.length]), v]);
  };
  const r = int(raw.subarray(0, 32));
  const s = int(raw.subarray(32));
  return Buffer.concat([Buffer.from([0x30, r.length + s.length]), r, s]);
}

const ORIGIN = `http://localhost:${API_PORT}`;
const clientData = (type: string, challenge: string) =>
  b64url(Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN }), "utf8"));

/** A software P-256 authenticator that produces real attestations and assertions. */
async function makePasskey(label: string) {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const cose = enc(new Map<number, any>([[1, 2], [3, -7], [-1, 1], [-2, unb64url(jwk.x!)], [-3, unb64url(jwk.y!)]]));
  const credId = Buffer.from(`candide-recovery-${label}-${randomBytes(4).toString("hex")}`);
  const authData = (flags: number, count: number, includeAttestation = false) => {
    const base = Buffer.alloc(37);
    sha256("localhost").copy(base, 0);
    base[32] = flags;
    base.writeUInt32BE(count, 33);
    if (!includeAttestation) return base;
    const cred = Buffer.alloc(18 + credId.length);
    cred.writeUInt16BE(credId.length, 16);
    credId.copy(cred, 18);
    return Buffer.concat([base, cred, cose]);
  };
  let count = 0;
  return {
    credentialId: b64url(credId),
    jwk,
    register: (challenge: string) => ({
      credentialId: b64url(credId),
      attestation: b64url(enc(new Map<string, any>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData(0x45, 0, true)]]))),
      clientDataJSON: clientData("webauthn.create", challenge),
    }),
    assert: async (challenge: string) => {
      count += 1;
      const clientDataJSON = clientData("webauthn.get", challenge);
      const authenticatorData = authData(0x05, count);
      const raw = Buffer.from(await webcrypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        Buffer.concat([authenticatorData, sha256(unb64url(clientDataJSON))]),
      ));
      return { credentialId: b64url(credId), authenticatorData: b64url(authenticatorData), clientDataJSON, signature: b64url(rawToDer(raw)) };
    },
  };
}

// --- the stub Candide recovery service ---------------------------------------

const seen = {
  registrations: [] as any[],
  submits: [] as any[],
  signatureRequests: [] as any[],
  signatureSubmits: [] as any[],
  creates: [] as any[],
  executes: [] as any[],
  finalizes: [] as any[],
  deletes: [] as any[],
  networkConfigCalls: 0,
};
const registered: { id: string; channel: string; target: string; challengeId: string }[] = [];
const pendingReg = new Map<string, { channel: string; target: string }>();
const sigRequests = new Map<string, { auths: { challengeId: string; channel: string; target: string; verified: boolean }[] }>();
let recoveryCounter = 0;
/** How the stub reports a wrong recovery code: an error body (the SDK throws),
 *  or `{ success: false }` after a short delay, so parallel guesses overlap. */
let wrongCodeAs: "error" | "delayed-failure" = "error";
/** While set, the stub holds its answer to a signature request until this resolves. */
let holdSignatureRequest: Promise<void> | null = null;

const stub = createServer((req, res) => {
  const send = (code: number, body: any) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const url = new URL(req.url ?? "/", STUB);
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    const body = raw ? JSON.parse(raw) : {};
    const p = url.pathname;
    if (p === "/v1/config/getNetworkConfig") {
      seen.networkConfigCalls++;
      return send(200, {
        name: "hardhat", chainId: 31337, moduleAddress: MODULE,
        sponsorships: { execution: { enabled: true, rateLimit: { maxPerAccount: 5, period: 86400 } }, finalization: { enabled: true } },
        alertChannels: ["email", "sms"],
      });
    }
    if (p === "/v1/auth/register") {
      seen.registrations.push(body);
      if (!body.message?.includes(body.target) || !/^0x[0-9a-f]+$/i.test(body.signature ?? "")) {
        return send(200, { code: 400, message: "bad SIWE" });
      }
      const challengeId = `reg-chal-${registered.length + pendingReg.size + 1}`;
      pendingReg.set(challengeId, { channel: body.channel, target: body.target });
      return send(200, { challengeId });
    }
    if (p === "/v1/auth/submit") {
      seen.submits.push(body);
      const pending = pendingReg.get(body.challengeId);
      if (!pending) return send(200, { code: 404, message: "unknown challenge" });
      if (body.challenge !== OTP) return send(200, { code: 400, message: "invalid code" });
      pendingReg.delete(body.challengeId);
      const id = `reg-${registered.length + 1}`;
      registered.push({ id, ...pending, challengeId: body.challengeId });
      return send(200, { registrationId: id, guardianAddress: GUARDIAN });
    }
    if (p === "/v1/auth/delete") {
      seen.deletes.push(body);
      const i = registered.findIndex((r) => r.id === body.registrationId);
      if (i >= 0) registered.splice(i, 1);
      return send(200, { success: true });
    }
    if (p === "/v1/auth/signature/request") {
      if (holdSignatureRequest) await holdSignatureRequest;
      seen.signatureRequests.push(body);
      const requestId = `sigreq-${seen.signatureRequests.length}`;
      const auths = registered.map((r, i) => ({ challengeId: `${requestId}-otp-${i + 1}`, channel: r.channel, target: r.target, verified: false }));
      sigRequests.set(requestId, { auths });
      return send(200, { requestId, requiredVerifications: auths.length, auths: auths.map(({ verified: _v, ...a }) => a) });
    }
    if (p === "/v1/auth/signature/submit") {
      seen.signatureSubmits.push(body);
      const r = sigRequests.get(body.requestId);
      const auth = r?.auths.find((a) => a.challengeId === body.challengeId);
      if (!r || !auth) return send(200, { code: 404, message: "unknown challenge" });
      if (body.challenge !== OTP && wrongCodeAs === "delayed-failure") {
        setTimeout(() => send(200, { success: false }), 50);
        return;
      }
      if (body.challenge !== OTP) return send(200, { code: 400, message: "invalid code" });
      auth.verified = true;
      if (r.auths.every((a) => a.verified)) {
        return send(200, { success: true, signer: GUARDIAN, signature: `0x${"ab".repeat(65)}` });
      }
      return send(200, { success: true });
    }
    if (p === "/v1/recoveries/create") {
      seen.creates.push(body);
      const now = new Date().toISOString();
      return send(200, {
        id: `rec-${++recoveryCounter}`, emoji: "🦄🔑", account: body.account, newOwners: body.newOwners, newThreshold: body.newThreshold,
        chainId: body.chainId, nonce: "0x0", signatures: [body.signature], executeData: { sponsored: true }, finalizeData: { sponsored: true },
        status: "PENDING", discoverable: true, createdAt: now, updatedAt: now,
      });
    }
    if (p === "/v1/recoveries/execute") { seen.executes.push(body); return send(200, { success: true }); }
    if (p === "/v1/recoveries/finalize") { seen.finalizes.push(body); return send(200, { success: true }); }
    send(404, { code: 404, message: `unhandled ${p}` });
  });
});

let opKit: OperatorKit | undefined;
async function rpc(method: string, params: unknown[]) {
  const res = await fetch(RPC_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

/** Put code at `safe` that answers every call, getOwners() included, with
 *  `owners`; "0x" removes it and the harness assumes the recovered set again. */
async function plantOwners(safe: string, owners: string[] | null) {
  if (!owners) return rpc("hardhat_setCode", [safe, "0x"]);
  const word = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
  const payload = word("20") + word(owners.length.toString(16)) + owners.map(word).join("");
  const len = (payload.length / 2).toString(16).padStart(4, "0");
  // PUSH2 len, PUSH1 14, PUSH1 0, CODECOPY, PUSH2 len, PUSH1 0, RETURN; the payload follows the 14 bytes.
  return rpc("hardhat_setCode", [safe, `0x61${len}600e600039${"61" + len}6000f3${payload}`]);
}

async function call(pathname: string, body?: any, method?: string, bearer = token, extra: Record<string, string> = {}) {
  // The operator calls through a passkey session; a change gets a fresh
  // approval.
  if (bearer === OPERATOR) {
    if (!opKit) throw new Error(`an operator call (${pathname}) before the operator kit is enrolled`);
    const r = await opKit.call(method ?? "POST", pathname, body ?? {});
    return { status: r.status, data: r.body, text: JSON.stringify(r.body) };
  }
  const headers: Record<string, string> = { ...extra };
  if (body) headers["content-type"] = "application/json";
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await fetch(API + pathname, { method: method ?? (body ? "POST" : "GET"), ...(body ? { body: JSON.stringify(body) } : {}), headers });
  const text = await res.text();
  let data: any = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { status: res.status, data, text };
}

function bg(cmd: string, args: string[], env: Record<string, string> = {}) {
  const c = spawn(cmd, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...env } });
  children.push(c);
  return c;
}

let pass = 0;
const t = async (label: string, fn: () => Promise<void>) => {
  await fn();
  pass++;
  console.log(`  ok  ${label}`);
};

for (const [name, url] of [[`api :${API_PORT}`, `${API}/api/health`], [`chain :${RPC_PORT}`, RPC_URL], [`stub :${STUB_PORT}`, `${STUB}/v1/config/getNetworkConfig`]] as const) {
  const busy = await fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => true).catch(() => false);
  if (busy) {
    console.error(`${name} is already in use — stop it (or a leftover test) and re-run.`);
    process.exit(1);
  }
}

try {
  await new Promise<void>((r) => stub.listen(STUB_PORT, r));

  console.log("1/4 chain + deploy…");
  bg(process.execPath, [bin("hardhat"), "node", "--port", RPC_PORT]);
  for (const s = Date.now(); Date.now() - s < 30_000; ) {
    try {
      const r = await fetch(RPC_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }) });
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(spawnSync(process.execPath, [bin("tsx"), "scripts/deploy.ts"], { cwd: ROOT, stdio: "inherit", env: { ...process.env, TRANSF_RPC_URL: RPC_URL } }).status, 0, "deploy failed");

  console.log("2/4 API with a stub Candide recovery service…");
  const apiEnv: Record<string, string> = {
    TRANSF_API_PORT: String(API_PORT),
    TRANSF_RPC_URL: RPC_URL,
    PORT: String(API_PORT),
    RP_ID: "localhost",
    WEBAUTHN_ORIGINS: `${API},http://localhost:${API_PORT}`,
    MONERIUM_CLIENT_ID: "",
    MONERIUM_CLIENT_SECRET: "",
    MG_ANCHOR_DOMAIN: "",
    CANDIDE_CHAIN_ID: "31337",
    CANDIDE_RPC_URL: RPC_URL,
    CANDIDE_RECOVERY_GUARDIAN_ADDRESS: "",
    CANDIDE_RECOVERY_MODULE_ADDRESS: MODULE,
    RECOVERY_SERVICE_URL: STUB,
    RECOVERY_SIMULATED_GRACE_SECONDS: "2",
    RECOVERY_SWEEP_MS: "3600000",
    LOCAL_HARNESS: "1",
    KYC_AUTO_APPROVE: "1",
  };
  let api = bg(process.execPath, [bin("tsx"), "services/api/src/server.ts"], apiEnv);
  const waitForApi = async () => {
    for (const s = Date.now(); Date.now() - s < 30_000; ) {
      try { if ((await fetch(`${API}/api/health`)).ok) return; } catch {}
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error("API did not come up");
  };
  await waitForApi();
  // server.ts runs the recovery sweep once 5 s after boot; RECOVERY_SWEEP_MS
  // pushes every later run out of the test. That one run must land before a
  // recovery enters its grace period, or it finalizes during the 2.5 s wait
  // and the "nothing reached Candide" check counts the sweep, not the caller.
  const bootSweepDue = Date.now() + 5_000;
  const afterBootSweep = async () => {
    await new Promise((r) => setTimeout(r, Math.max(0, bootSweepDue - Date.now())));
    // A due timer runs in the timers phase before the loop polls again, so a
    // request answered after the due time, then one more, means it has run.
    await fetch(`${API}/api/health`);
    await fetch(`${API}/api/health`);
  };

  opKit = await operatorKit({ base: API, origin: API, rpId: "127.0.0.1", dataDir: process.env.TRANSF_DATA_DIR! });
  const health = await call("/api/health");
  assert.equal(health.data.capabilities?.emailSmsRecovery, true, "capability must be published when the service URL is set");

  console.log("3/4 enrolment: email + SMS channels, then the guardian on the Safe…");
  const created = await call("/api/users", { name: "Recovery Rosa", email: EMAIL, country: "DE" });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const userId: string = created.data.id;
  token = created.data.sessionToken;
  const oldToken = token;
  const passkey = await makePasskey("original");
  {
    const challenge = await call("/api/webauthn/challenge", { purpose: "register" });
    const registered = await call(`/api/users/${userId}/passkey`, passkey.register(challenge.data.challenge));
    assert.equal(registered.status, 201, JSON.stringify(registered.data));
    const deploy = await call(`/api/users/${userId}/passkey-safe/deployment`, {});
    assert.ok(deploy.status < 300, JSON.stringify(deploy.data));
    if (deploy.data.challenge) {
      const submitted = await call(deploy.data.submitTo, await passkey.assert(deploy.data.challenge));
      assert.ok(submitted.status < 300, JSON.stringify(submitted.data));
    }
    const me = await call(`/api/users/${userId}`);
    assert.equal(me.data.passkeySafe?.status, "active", "the passkey Safe must be active before enrolment");
  }
  const safeAddress: string = (await call(`/api/users/${userId}`)).data.address;

  await t("a deployed Safe's passkey cannot be swapped through registration: refused, Safe plan untouched", async () => {
    const before = (await call(`/api/users/${userId}`)).data.passkeySafe;
    const other = await makePasskey("swap-attempt");
    const challenge = await call("/api/webauthn/challenge", { purpose: "register" });
    const r = await call(`/api/users/${userId}/passkey`, other.register(challenge.data.challenge));
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.code, "SAFE_OWNER_ON_CHAIN");
    assert.deepEqual((await call(`/api/users/${userId}`)).data.passkeySafe, before);
  });

  // Signup rules that exist for recovery's sake: the email is what a lost
  // device names, so it must exist and must resolve to ONE claimable account.
  await t("signup refuses an account with no email", async () => {
    const r = await call("/api/users", { name: "No Email", country: "DE" }, undefined, "");
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.error, /email/);
  });
  await t("signup refuses a second claimable account on the same email, case-insensitively", async () => {
    const r = await call("/api/users", { name: "Second Rosa", email: EMAIL.toUpperCase(), country: "DE" }, undefined, "");
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.code, "EMAIL_IN_USE");
  });
  await t("replacing a passkey before the Safe exists needs the old one, and signs out every other session", async () => {
    const acct = await call("/api/users", { name: "Swap Sam", email: "swap@example.com", country: "DE" }, undefined, "");
    assert.equal(acct.status, 201, JSON.stringify(acct.data));
    const id: string = acct.data.id;
    const mine: string = acct.data.sessionToken;
    const first = await makePasskey("swap-first");
    const reg1 = await call("/api/webauthn/challenge", { purpose: "register" }, undefined, mine);
    assert.equal((await call(`/api/users/${id}/passkey`, first.register(reg1.data.challenge), undefined, mine)).status, 201);
    const login = await call("/api/webauthn/challenge", { purpose: "login" }, undefined, "");
    const other = await call("/api/passkey/login", await first.assert(login.data.challenge), undefined, "");
    assert.equal(other.status, 200, JSON.stringify(other.data));
    const second = await makePasskey("swap-second");
    const reg2 = await call("/api/webauthn/challenge", { purpose: "register" }, undefined, mine);
    const refused = await call(`/api/users/${id}/passkey`, second.register(reg2.data.challenge), undefined, mine);
    assert.equal(refused.status, 401, `a session alone must not replace the passkey: ${JSON.stringify(refused.data)}`);
    const reg3 = await call("/api/webauthn/challenge", { purpose: "register" }, undefined, mine);
    const step = await call("/api/webauthn/challenge", { purpose: "step_up", action: "passkey.replace" }, undefined, mine);
    const replaced = await call(`/api/users/${id}/passkey`, {
      ...second.register(reg3.data.challenge),
      stepUp: await first.assert(step.data.challenge),
    }, undefined, mine);
    assert.equal(replaced.status, 201, JSON.stringify(replaced.data));
    assert.equal(replaced.data.passkey.credentialId, second.credentialId);
    assert.equal((await call(`/api/users/${id}`, undefined, undefined, other.data.sessionToken)).status, 401, "the other session is revoked");
    assert.equal((await call(`/api/users/${id}`, undefined, undefined, mine)).status, 200, "the session that approved it stays");
  });
  await t("an abandoned signup with no passkey does not lock its email", async () => {
    const first = await call("/api/users", { name: "Abandoned", email: "abandoned@example.com", country: "DE" }, undefined, "");
    assert.equal(first.status, 201, JSON.stringify(first.data));
    const again = await call("/api/users", { name: "Abandoned Again", email: "abandoned@example.com", country: "DE" }, undefined, "");
    assert.equal(again.status, 201, JSON.stringify(again.data));
  });

  await t("recovery reports available with no channels and no guardian", async () => {
    const r = await call(`/api/users/${userId}/recovery/candide`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.available, true);
    assert.equal(r.data.guardianStatus, "none");
    assert.deepEqual(r.data.channels, []);
    assert.equal(r.data.gracePeriodSeconds, 180, "the 3-minute module's grace period");
  });

  await t("a malformed phone number is refused before it reaches Candide", async () => {
    const r = await call(`/api/users/${userId}/recovery/candide/channels`, { channel: "sms", target: "12345" });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /international format/);
    assert.equal(seen.registrations.length, 0);
  });

  let emailReg: any;
  await t("registering an email returns a Safe-message challenge over the SIWE statement", async () => {
    const r = await call(`/api/users/${userId}/recovery/candide/channels`, { channel: "email", target: EMAIL.toUpperCase() });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.credentialId, passkey.credentialId);
    assert.match(r.data.message, new RegExp(EMAIL), "the statement names the (normalised) target");
    assert.match(r.data.message, /via email/);
    assert.match(r.data.message, new RegExp(safeAddress, "i"), "SIWE is for the Safe, not an EOA");
    assert.equal(r.data.target, "re••••••••@example.com");
    assert.equal(seen.registrations.length, 0, "nothing reaches Candide before the owner signs");
    emailReg = r.data;
  });

  await t("the passkey-signed statement is registered with Candide as an EIP-1271 Safe signature", async () => {
    const r = await call(emailReg.submitTo, await passkey.assert(emailReg.challenge));
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.otpSent, true);
    assert.equal(seen.registrations.length, 1);
    const sent = seen.registrations[0];
    assert.equal(sent.account.toLowerCase(), safeAddress.toLowerCase());
    assert.equal(sent.channel, "email");
    assert.equal(sent.target, EMAIL);
    assert.equal(sent.message, emailReg.message, "the very statement the passkey signed");
    assert.match(sent.signature, /^0x[0-9a-f]{200,}$/i, "a Safe contract signature, not a 65-byte EOA one");
    emailReg = { ...emailReg, ...r.data };
  });

  await t("a wrong code is refused and the registration survives for a retry", async () => {
    const r = await call(emailReg.submitTo, { otp: "000000" });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.error, /not accepted|invalid code/);
  });

  await t("the right code records the channel and Candide's guardian, not yet on the Safe", async () => {
    const r = await call(emailReg.submitTo, { otp: OTP });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.recovery.guardianAddress, GUARDIAN);
    assert.equal(r.data.recovery.guardianStatus, "pending_setup");
    assert.equal(r.data.recovery.channels.length, 1);
    assert.equal(r.data.next, "guardian");
    assert.equal(r.data.recovery.channels[0].target, "re••••••••@example.com", "the channel target is masked");
    assert.equal(r.data.passkeySafe.candideRecovery.channels[0].target, "re••••••••@example.com", "…on the account payload too");
  });

  await t("a lost-device recovery cannot start while the guardian is not on the Safe", async () => {
    const r = await call("/api/recovery/candide", { email: EMAIL }, undefined, "");
    assert.equal(r.status, 404);
  });

  await t("the guardian operation is not submitted on an approval of a different challenge", async () => {
    const prep = await call(`/api/users/${userId}/recovery/candide/guardian`, {});
    assert.equal(prep.status, 201, JSON.stringify(prep.data));
    const done = await call(prep.data.submitTo, await passkey.assert(b64url(randomBytes(32))));
    assert.equal(done.status, 401, JSON.stringify(done.data));
    const me = await call(`/api/users/${userId}/recovery/candide/guardian`, {});
    assert.equal(me.status, 201, "the guardian is still not on the Safe");
  });

  await t("adding the guardian is a user-signed Safe operation that enables the module", async () => {
    const prep = await call(`/api/users/${userId}/recovery/candide/guardian`, {});
    assert.equal(prep.status, 201, JSON.stringify(prep.data));
    assert.equal(prep.data.enablesModule, true);
    assert.equal(prep.data.guardianAddress, GUARDIAN);
    const done = await call(prep.data.submitTo, await passkey.assert(prep.data.challenge));
    assert.equal(done.status, 201, JSON.stringify(done.data));
    assert.equal(done.data.recovery.guardianStatus, "active");
  });

  await t("a phone number is normalised and registered as a second channel", async () => {
    const r = await call(`/api/users/${userId}/recovery/candide/channels`, { channel: "sms", target: PHONE_RAW });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(PHONE.replace("+", "\\+")));
    const signed = await call(r.data.submitTo, await passkey.assert(r.data.challenge));
    assert.equal(signed.status, 200, JSON.stringify(signed.data));
    const verified = await call(signed.data.submitTo, { otp: OTP });
    assert.equal(verified.status, 201, JSON.stringify(verified.data));
    assert.equal(verified.data.recovery.channels.length, 2);
    assert.equal(verified.data.recovery.guardianStatus, "active", "the guardian is already on the Safe");
    assert.equal(verified.data.next, null);
    assert.equal(seen.registrations[1].target, PHONE);
  });

  await t("the same channel cannot be registered twice", async () => {
    const r = await call(`/api/users/${userId}/recovery/candide/channels`, { channel: "email", target: EMAIL });
    assert.equal(r.status, 409);
  });

  console.log("4/4 recovery from a device with no passkey…");
  const newPasskey = await makePasskey("replacement");
  let recovery: any;
  let secret = "";
  let otpTicket = "";
  /** A no-session recovery call from the browser that started it. */
  const rc = (pathname: string, body?: any, method?: string, s = secret, tk = otpTicket) =>
    call(pathname, body, method, "", { ...(s ? { "x-recovery-secret": s } : {}), ...(tk ? { "x-recovery-otp-ticket": tk } : {}) });

  await t("an unknown email gets a generic refusal", async () => {
    const r = await call("/api/recovery/candide", { email: "nobody@example.com" }, undefined, "");
    assert.equal(r.status, 404);
  });

  await t("starting recovery names the channels (masked) and issues a passkey registration challenge", async () => {
    const r = await call("/api/recovery/candide", { email: EMAIL }, undefined, "");
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.status, "PASSKEY_PENDING");
    assert.equal(r.data.channels.length, 2);
    assert.ok(!r.text.includes(EMAIL) && !r.text.includes(PHONE), "targets are masked on the public surface");
    assert.ok(r.data.registerChallenge, "a WebAuthn registration challenge bound to this recovery");
    for (const k of ["userId", "safeAddress", "guardianAddress", "recoveryModuleAddress", "userHandle"]) {
      assert.equal(r.data[k], undefined, `${k} is not shown to whoever knows the email`);
    }
    assert.ok(!/0x[0-9a-fA-F]{40}/.test(r.text) && !r.text.includes(userId), "the start names no address and no account id");
    assert.match(r.data.recoverySecret ?? "", /^[A-Za-z0-9_-]{40,}$/, "a per-request secret, handed out once");
    assert.ok(!r.text.includes("accessHash"), "the stored hash is not on the public surface");
    recovery = r.data;
    secret = r.data.recoverySecret;
  });

  await t("a second caller naming the email never gets the first request's id; they get their own, and the first, never resumed, is superseded", async () => {
    const other = await call("/api/recovery/candide", { email: EMAIL }, undefined, "");
    assert.equal(other.status, 201, JSON.stringify(other.data));
    assert.notEqual(other.data.id, recovery.id);
    assert.ok(!other.text.includes(recovery.id), "the first request's id is not disclosed");
    assert.ok(other.data.recoverySecret && other.data.recoverySecret !== secret);
    // The superseded request is dead: its own passkey step refuses.
    const stale = await rc(recovery.submitTo, newPasskey.register(recovery.registerChallenge));
    assert.equal(stale.status, 409, JSON.stringify(stale.data));
    assert.equal(stale.data.status, "CANCELED");
    // The one without its secret cannot register a passkey on the new request either.
    const hijack = await rc(other.data.submitTo, newPasskey.register(other.data.registerChallenge), undefined, secret);
    assert.equal(hijack.status, 404, JSON.stringify(hijack.data));
    recovery = other.data;
    secret = other.data.recoverySecret;
    // The hijack attempt consumed nothing: resume re-issues a register challenge.
    const resumed = await call("/api/recovery/candide", { email: EMAIL, recoverySecret: secret }, undefined, "");
    assert.equal(resumed.status, 200, JSON.stringify(resumed.data));
    assert.equal(resumed.data.id, recovery.id);
    recovery = { ...recovery, ...resumed.data };
  });

  await t("the starting browser resumes its own request with its secret; no second secret is issued", async () => {
    const r = await call("/api/recovery/candide", { email: EMAIL, recoverySecret: secret }, undefined, "");
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.id, recovery.id);
    assert.equal(r.data.recoverySecret, undefined);
  });

  await t("the id alone does not drive a request: no secret, or a wrong one, reads as not found", async () => {
    const none = await rc(`/api/recovery/candide/${recovery.id}`, undefined, undefined, "");
    assert.equal(none.status, 404, JSON.stringify(none.data));
    const wrong = await rc(`/api/recovery/candide/${recovery.id}`, undefined, undefined, "not-the-secret");
    assert.equal(wrong.status, 404, JSON.stringify(wrong.data));
    const ok = await rc(`/api/recovery/candide/${recovery.id}`);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.ok(!ok.text.includes("accessHash"));
  });

  await t("a request its holder just resumed is not superseded; a stranger's own new one is not protected by its age", async () => {
    const third = await call("/api/recovery/candide", { email: EMAIL }, undefined, "");
    assert.equal(third.status, 409, JSON.stringify(third.data));
    assert.equal(third.data.code, "RECOVERY_IN_PROGRESS");
    assert.ok(!third.data.recoverySecret && !third.text.includes(recovery.id));
    // The resume merged into the stored row: its secret still opens it.
    const again = await call("/api/recovery/candide", { email: EMAIL, recoverySecret: secret }, undefined, "");
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.equal(again.data.id, recovery.id, "the owner's request lives on");
    assert.equal(again.data.status, "PASSKEY_PENDING");
    recovery = { ...recovery, ...again.data };
  });


  let pendingFirst: Awaited<ReturnType<typeof rc>> | undefined;
  await t("a second passkey submit while the first waits on the guardian is refused, and a read-back says it is pending", async () => {
    let release = () => {};
    holdSignatureRequest = new Promise<void>((r) => { release = r; });
    // The browser's own ticket, kept before it submits, so a lost answer does not lose it.
    const browserTicket = randomBytes(32).toString("base64url");
    const first = rc(recovery.submitTo, { ...newPasskey.register(recovery.registerChallenge), otpTicket: browserTicket });
    try {
      let read: any;
      for (const s = Date.now(); Date.now() - s < 5000; await new Promise((r) => setTimeout(r, 25))) {
        read = await rc(`/api/recovery/candide/${recovery.id}`);
        if (read.data.passkeySubmitting) break;
      }
      assert.equal(read.status, 200, JSON.stringify(read.data));
      assert.equal(read.data.status, "PASSKEY_PENDING");
      assert.equal(read.data.passkeySubmitting, true, "the read-back tells the browser not to make another passkey");
      const retry = await makePasskey("retry-while-pending");
      const second = await rc(recovery.submitTo, retry.register(recovery.registerChallenge));
      assert.equal(second.status, 409, JSON.stringify(second.data));
      assert.equal(second.data.code, "PASSKEY_SUBMIT_IN_PROGRESS");
    } finally {
      holdSignatureRequest = null;
      release();
    }
    const r = await first;
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.otpTicket, browserTicket, "the ticket is the one the browser kept");
    assert.equal(seen.signatureRequests.length, 1, "one guardian request, for the first passkey");
    const after = await rc(`/api/recovery/candide/${recovery.id}`);
    assert.equal(after.data.status, "OTP_PENDING");
    assert.equal(after.data.passkeySubmitting, undefined);
    assert.equal(after.data.otpTicket, undefined, "the ticket is never on a read");
    // The first submit's answer stands in for the one checked below.
    pendingFirst = r;
  });

  await t("registering the new passkey asks Candide for OTPs on every channel with the new owner set", async () => {
    const r = pendingFirst!;
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.status, "OTP_PENDING");
    assert.equal(r.data.candide.auths.length, 2);
    assert.equal(r.data.candide.newPasskeyRegistered, true);
    assert.ok(!r.text.includes("attestation"), "the new credential is not on the public surface");
    assert.ok(!r.text.includes(userId) && !r.text.toLowerCase().includes(safeAddress.toLowerCase()), "before the codes, the request still names no account or Safe");
    assert.ok(!/0x[0-9a-fA-F]{40}/.test(r.text), "nor any address, the new owner's included");
    assert.match(r.data.otpTicket ?? "", /^[A-Za-z0-9_-]{40,}$/, "a ticket for the browser that registered the passkey");
    assert.ok(!r.text.includes("otpTicketHash"));
    otpTicket = r.data.otpTicket;
    const req = seen.signatureRequests[0];
    assert.equal(req.account.toLowerCase(), safeAddress.toLowerCase());
    assert.equal(req.newOwners.length, 1, "passkey-only Safe: one new owner");
    assert.match(req.newOwners[0], /^0x[0-9a-fA-F]{40}$/);
    assert.equal(req.newThreshold, 1);
    recovery = r.data;
  });

  await t("the new passkey cannot sign in before the recovery is finalized", async () => {
    const challenge = await call("/api/webauthn/challenge", { purpose: "login" }, undefined, "");
    const r = await call("/api/passkey/login", await newPasskey.assert(challenge.data.challenge), undefined, "");
    assert.equal(r.status, 404, JSON.stringify(r.data));
  });

  await t("a caller without the secret cannot submit codes", async () => {
    const r = await rc(`/api/recovery/candide/${recovery.id}/otp`, { challengeId: recovery.candide.auths[0].challengeId, otp: OTP }, undefined, "");
    assert.equal(r.status, 404, JSON.stringify(r.data));
    assert.equal(seen.signatureSubmits.length, 0, "nothing reached Candide");
  });

  await t("codes are refused without the ticket from the browser that registered the passkey", async () => {
    const none = await rc(`/api/recovery/candide/${recovery.id}/otp`, { challengeId: recovery.candide.auths[0].challengeId, otp: OTP }, undefined, secret, "");
    assert.equal(none.status, 403, JSON.stringify(none.data));
    assert.equal(none.data.code, "WRONG_BROWSER");
    const wrong = await rc(`/api/recovery/candide/${recovery.id}/otp`, { challengeId: recovery.candide.auths[0].challengeId, otp: OTP }, undefined, secret, "not-the-ticket");
    assert.equal(wrong.status, 403, JSON.stringify(wrong.data));
    assert.equal(seen.signatureSubmits.length, 0, "nothing reached Candide");
  });

  await t("one verified channel is not enough — nothing executes", async () => {
    const r = await rc(`/api/recovery/candide/${recovery.id}/otp`, { challengeId: recovery.candide.auths[0].challengeId, otp: OTP });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.status, "OTP_PENDING");
    assert.equal(r.data.candide.auths[0].verified, true);
    assert.equal(seen.creates.length, 0);
  });

  await t("a wrong code on the second channel is refused", async () => {
    const r = await rc(`/api/recovery/candide/${recovery.id}/otp`, { challengeId: recovery.candide.auths[1].challengeId, otp: "999999" });
    assert.equal(r.status, 400);
    assert.equal(seen.creates.length, 0);
  });

  await afterBootSweep();
  await t("the last channel verified: Candide signs, the recovery is created and executed, the grace period starts", async () => {
    const r = await rc(`/api/recovery/candide/${recovery.id}/otp`, { challengeId: recovery.candide.auths[1].challengeId, otp: OTP });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.status, "GRACE_PERIOD");
    assert.ok(r.data.candide.finalizeAfter);
    assert.ok(seen.networkConfigCalls >= 1, "the module Candide recovers through was read");
    assert.equal(seen.creates.length, 1);
    assert.equal(seen.creates[0].signer, GUARDIAN);
    assert.match(seen.creates[0].signature, /^0xabab/);
    assert.deepEqual(seen.creates[0].newOwners, seen.signatureRequests[0].newOwners);
    assert.equal(seen.executes.length, 1);
    recovery = r.data;
  });

  await t("a caller who knows only the email cannot obtain a GRACE_PERIOD request's id", async () => {
    const r = await call("/api/recovery/candide", { email: EMAIL }, undefined, "");
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.code, "RECOVERY_IN_PROGRESS");
    assert.ok(!r.text.includes(recovery.id), "no id on the refusal");
    assert.equal(r.data.recoverySecret, undefined);
    const bySafe = await call("/api/recovery/candide", { safeAddress }, undefined, "");
    assert.equal(bySafe.status, 409, JSON.stringify(bySafe.data));
    assert.ok(!bySafe.text.includes(recovery.id));
    // Executed on chain: an operator cannot clear it either; only the owner's passkey cancels.
    const operator = await call(`/api/admin/recoveries/candide/${recovery.id}/reject`, { reason: "executed already" }, "POST", OPERATOR);
    assert.equal(operator.status, 409, JSON.stringify(operator.data));
    assert.equal((await rc(`/api/recovery/candide/${recovery.id}`)).data.status, "GRACE_PERIOD");
  });

  await t("finalizing inside the grace period is refused", async () => {
    const r = await rc(`/api/recovery/candide/${recovery.id}/finalize`, {});
    assert.equal(r.status, 425, JSON.stringify(r.data));
    assert.equal(seen.finalizes.length, 0);
  });

  await new Promise((r) => setTimeout(r, 2500));

  await t("after the grace period, a caller holding only the id gets neither finalization nor a session", async () => {
    const none = await rc(`/api/recovery/candide/${recovery.id}/finalize`, {}, undefined, "");
    assert.equal(none.status, 404, JSON.stringify(none.data));
    const wrong = await rc(`/api/recovery/candide/${recovery.id}/finalize`, {}, undefined, "guessed");
    assert.equal(wrong.status, 404, JSON.stringify(wrong.data));
    assert.ok(!none.text.includes("sessionToken") && !wrong.text.includes("sessionToken"));
    assert.equal(seen.finalizes.length, 0, "nothing reached Candide");
  });

  const STRAY = "0x00000000000000000000000000000000BADBAD01";
  for (const [name, onChain] of [
    ["the new owner plus one the recovery meant to remove", () => [seen.creates[0].newOwners[0], STRAY]],
    ["a Safe still missing the new owner", () => [STRAY]],
  ] as const) {
    await t(`finalization refuses ${name}: nothing is bound, the request stays in its grace period`, async () => {
      await plantOwners(safeAddress, onChain());
      try {
        const r = await rc(`/api/recovery/candide/${recovery.id}/finalize`, {});
        assert.equal(r.status, 502, JSON.stringify(r.data));
        assert.equal(r.data.status, "GRACE_PERIOD");
        assert.match(r.data.error, /do not show the recovered set/);
        assert.ok(!r.text.includes("sessionToken"));
        assert.equal((await rc(`/api/recovery/candide/${recovery.id}`)).data.status, "GRACE_PERIOD", "still finalizable once the chain agrees");
        const c = await call("/api/webauthn/challenge", { purpose: "login" }, undefined, "");
        assert.equal((await call("/api/passkey/login", await newPasskey.assert(c.data.challenge), undefined, "")).status, 404, "the new passkey is not bound");
      } finally {
        await plantOwners(safeAddress, null);
      }
    });
  }

  await t("after the grace period, finalization binds the new passkey and hands out NO session", async () => {
    const before = seen.finalizes.length;
    // On chain the owner is exactly the new passkey, in another case than the request holds.
    const owner: string = seen.creates[0].newOwners[0];
    await plantOwners(safeAddress, [owner === owner.toLowerCase() ? owner.toUpperCase().replace(/^0X/, "0x") : owner.toLowerCase()]);
    let r;
    try {
      r = await rc(`/api/recovery/candide/${recovery.id}/finalize`, {});
    } finally {
      await plantOwners(safeAddress, null);
    }
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.status, "FINALIZED");
    assert.equal(seen.finalizes.length, before + 1);
    assert.equal(seen.finalizes[0].id, "rec-1");
    assert.equal(r.data.account, undefined, "no account payload");
    assert.ok(!r.text.includes("sessionToken"), "no bearer session from the no-session route");
  });

  await t("the recovering browser signs in by proving the new passkey through the ordinary login", async () => {
    const c = await call("/api/webauthn/challenge", { purpose: "login" }, undefined, "");
    const r = await call("/api/passkey/login", await newPasskey.assert(c.data.challenge), undefined, "");
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.id, userId);
    assert.ok(r.data.sessionToken);
    token = r.data.sessionToken;
  });

  await t("the lost device's sessions are revoked and its spending key unbound", async () => {
    const old = await call(`/api/users/${userId}`, undefined, undefined, oldToken);
    assert.equal(old.status, 401, JSON.stringify(old.data));
    const me = await call(`/api/users/${userId}`);
    assert.equal(me.status, 200);
    assert.equal(me.data.authorizerAddress, undefined);
  });

  await t("the new passkey signs in; the old one no longer does", async () => {
    const c1 = await call("/api/webauthn/challenge", { purpose: "login" }, undefined, "");
    const ok = await call("/api/passkey/login", await newPasskey.assert(c1.data.challenge), undefined, "");
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.id, userId);
    const c2 = await call("/api/webauthn/challenge", { purpose: "login" }, undefined, "");
    const gone = await call("/api/passkey/login", await passkey.assert(c2.data.challenge), undefined, "");
    assert.equal(gone.status, 404);
  });

  await t("the Safe plan now carries the new passkey's public key", async () => {
    const me = await call(`/api/users/${userId}`);
    const x = `0x${Buffer.from(newPasskey.jwk.x!, "base64url").toString("hex")}`;
    assert.equal(me.data.passkeySafe.passkeyPublicKey.x.toLowerCase(), x.toLowerCase());
    assert.equal(me.data.passkeySafe.candideRecovery.guardianStatus, "active", "the channels survive the recovery");
  });

  await t("removing a channel is a Safe-signed request to Candide", async () => {
    const info = await call(`/api/users/${userId}/recovery/candide`);
    const sms = info.data.channels.find((c: any) => c.channel === "sms");
    const prep = await call(`/api/users/${userId}/recovery/candide/channels/${sms.registrationId}`, undefined, "DELETE");
    assert.equal(prep.status, 201, JSON.stringify(prep.data));
    assert.match(prep.data.message, new RegExp(sms.registrationId));
    const done = await call(prep.data.submitTo, await newPasskey.assert(prep.data.challenge));
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.equal(done.data.recovery.channels.length, 1);
    assert.equal(seen.deletes[0].registrationId, sms.registrationId);
  });

  await t("cancel refuses when the module holds no pending recovery", async () => {
    const r = await call(`/api/users/${userId}/recovery/candide/cancel`, {});
    assert.equal(r.status, 409);
  });

  await t("there is no co-signer removal route", async () => {
    const r = await call(`/api/users/${userId}/passkey-safe/cosigner-removal`, {});
    assert.equal(r.status, 404, JSON.stringify(r.data));
  });

  /** A fresh recovery of the same account, through to OTP_PENDING, by someone guessing codes. */
  const guesserRecovery = async (label: string) => {
    const pk = await makePasskey(label);
    const start = await call("/api/recovery/candide", { email: EMAIL }, undefined, "");
    assert.equal(start.status, 201, JSON.stringify(start.data));
    const s = start.data.recoverySecret;
    const reg = await rc(start.data.submitTo, pk.register(start.data.registerChallenge), undefined, s, "");
    assert.equal(reg.status, 200, JSON.stringify(reg.data));
    assert.equal(reg.data.status, "OTP_PENDING");
    const tk = reg.data.otpTicket;
    const challengeId = reg.data.candide.auths[0].challengeId;
    return {
      challengeId,
      guess: (otp: string) => rc(`/api/recovery/candide/${reg.data.id}/otp`, { challengeId, otp }, undefined, s, tk),
      state: () => rc(`/api/recovery/candide/${reg.data.id}`, undefined, undefined, s, tk),
    };
  };

  await t("five wrong codes, sent one after another, cancel the recovery", async () => {
    const r = await guesserRecovery("guesser-one-by-one");
    for (let i = 1; i <= 5; i++) {
      const g = await r.guess("000000");
      assert.equal(g.status, 400, `guess ${i}: ${JSON.stringify(g.data)}`);
    }
    const sixth = await r.guess("000000");
    assert.equal(sixth.status, 429, JSON.stringify(sixth.data));
    assert.equal((await r.state()).data.status, "CANCELED");
  });

  await t("wrong codes sent all at once still stop at five", async () => {
    wrongCodeAs = "delayed-failure";
    try {
      const r = await guesserRecovery("guesser-parallel");
      const reached = () => seen.signatureSubmits.filter((b) => b.challengeId === r.challengeId).length;
      const all = await Promise.all(Array.from({ length: 20 }, () => r.guess("000000")));
      assert.ok(reached() <= 5, `${reached()} guesses reached Candide`);
      assert.ok(all.filter((g) => g.status === 400).length <= 5, all.map((g) => g.status).join(","));
      assert.equal((await r.state()).data.status, "CANCELED");
    } finally {
      wrongCodeAs = "error";
    }
  });

  await t("a stranger's request held at OTP_PENDING blocks the owner until an operator rejects it with a reason", async () => {
    await guesserRecovery("stranger-holding-the-account");
    const blocked = await call("/api/recovery/candide", { email: EMAIL }, undefined, "");
    assert.equal(blocked.status, 409, JSON.stringify(blocked.data));
    assert.equal(blocked.data.code, "RECOVERY_IN_PROGRESS");
    // Only an operator session sees or rejects Candide requests; a user session is not enough.
    assert.equal((await call("/api/admin/recoveries/candide", undefined, "GET")).status, 401);
    const list = await call("/api/admin/recoveries/candide", undefined, "GET", OPERATOR);
    assert.equal(list.status, 200, JSON.stringify(list.data));
    const held = list.data.requests.find((r: any) => r.userId === userId && r.status === "OTP_PENDING");
    assert.ok(held, JSON.stringify(list.data));
    assert.ok(!list.text.includes("recoverySecret") && !list.text.includes("otpTicket") && !list.text.includes("Hash"), "no secrets in the operator view");
    assert.equal((await call(`/api/admin/recoveries/candide/${held.id}/reject`, { reason: "not the owner" })).status, 401);
    assert.equal((await call(`/api/admin/recoveries/candide/${held.id}/reject`, {}, "POST", OPERATOR)).status, 400, "a reason is required");
    const rejected = await call(`/api/admin/recoveries/candide/${held.id}/reject`, { reason: "not requested by the account owner" }, "POST", OPERATOR);
    assert.equal(rejected.status, 200, JSON.stringify(rejected.data));
    assert.equal(rejected.data.status, "CANCELED");
    const fresh = await call("/api/recovery/candide", { email: EMAIL }, undefined, "");
    assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
    // A request past the owner's codes is on chain: only the owner's passkey can cancel it.
    const late = await call(`/api/admin/recoveries/candide/${recovery.id}/reject`, { reason: "too late" }, "POST", OPERATOR);
    assert.equal(late.status, 409, JSON.stringify(late.data));
  });

  await t("the owner check is set equality: order and case ignored, a repeat or an extra refused", async () => {
    const { sameOwnerSet } = await import("../services/api/src/routes/recovery-candide.js");
    const a = "0x000000000000000000000000000000000000aBcD", b = "0x0000000000000000000000000000000000001234";
    assert.equal(sameOwnerSet([b.toUpperCase().replace(/^0X/, "0x"), a], [a.toLowerCase(), b]), true);
    assert.equal(sameOwnerSet([a, b], [a]), false, "extra owner");
    assert.equal(sameOwnerSet([a], [a, b]), false, "missing owner");
    assert.equal(sameOwnerSet([a, b], [a, a]), false, "a repeated new owner does not count twice");
    assert.equal(sameOwnerSet([a, a], [a, b]), false);
    assert.equal(sameOwnerSet([], []), false, "an empty set recovers nothing");
  });

  console.log(`\nCANDIDE RECOVERY TEST PASSED — ${pass}/${pass}`);
  console.log("NOT covered here: the on-chain half (module enable, guardian add, execute, finalize against the real 3-minute");
  console.log("module) and a real OTP — those need RECOVERY_SERVICE_URL from Candide and a Base Sepolia Safe.");
} finally {
  for (const c of children) c.kill("SIGTERM");
  stub.close();
}
