/**
 * The operator dashboard's read routes.
 *
 * - every route answers only to an operator session, never a user session;
 * - no Monerium token, secret or ciphertext reaches the JSON;
 * - the live Monerium read uses the account's OWN connection, refuses an
 *   account without a stored token or keys (the app client would answer with
 *   every app account's data), stores nothing and is audited;
 * - the issues feed and onboarding stages say where an account is stuck.
 *
 * Offline: in-process express, a throwaway db, and Monerium answered by a
 * fetch stub.
 *
 *   npm run admin:test
 */
// Must be first: pins chain, keys and a throwaway database.
import "./_local-chain.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";

process.env.TRANSF_DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), "zold-admin-")), "db.json");
// No real partner credentials in a test, and a key so a token can be stored.
for (const k of ["MONERIUM_CLIENT_ID", "MONERIUM_CLIENT_SECRET", "MONERIUM_OAUTH_CLIENT_ID"]) process.env[k] = "";
process.env.MONERIUM_TOKEN_ENCRYPTION_KEY = "admin-test-encryption-key-0123456789abcdef";
// The dashboard on the local API's origin, whatever ADMIN_ORIGIN a developer's .env holds.
process.env.ADMIN_ORIGIN = "";

const { initStore, store } = await import("../services/api/src/store.js");
const { createAdminRouter } = await import("../services/api/src/routes/admin.js");
const { createAdminUsersRouter } = await import("../services/api/src/routes/admin-users.js");
const { createOperatorGate } = await import("../services/api/src/operators/gate.js");
const { createOperatorAuthRouter } = await import("../services/api/src/routes/operator-auth.js");
const { OPERATOR: OPERATOR_CONFIG, SECURITY } = await import("../services/api/src/config.js");
const { operatorKit } = await import("./_operator.js");
const { SECRETS } = await import("../services/api/src/stored-secrets.js");
const { MONERIUM } = await import("../services/api/src/config.js");

await initStore();
const now = new Date().toISOString();
const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
const safe = (n: string) => `0x${n.repeat(40)}` as `0x${string}`;
const OTHER_WALLET = `0x${"7e".repeat(20)}`;
const pk = { x: "1", y: "2" };

// Connected, IBAN active, Zoldenburg guardian on chain.
await store.addUser({
  id: "u_live", name: "Live", email: "live@example.com", country: "DE", kycStatus: "approved", iban: "DE89370400440532013000",
  address: safe("a"), createdAt: now, passkey: { credentialId: "c1", rpId: "localhost", createdAt: now } as any,
  passkeySafe: { address: safe("a"), status: "active", threshold: 1, passkeyPublicKey: pk,
    recoveryChoice: { choice: "zoldenburg", at: now }, recovery: { moduleAddress: safe("9"), guardianAddress: safe("8"), threshold: 1, status: "active" } },
  monerium: { connectedAt: now, method: "oauth", profileId: "prof-live", accessTokenEnc: SECRETS.moneriumAccessToken.seal("u_live", "user-oauth-token"),
    refreshTokenEnc: SECRETS.moneriumRefreshToken.seal("u_live", "user-refresh-token"), profiles: [{ id: "prof-live", kind: "personal", state: "approved" }] },
} as any);
// Names a method but holds no token: a live read must refuse, not fall back.
await store.addUser({
  id: "u_hollow", name: "Hollow", email: "hollow@example.com", country: "DE", kycStatus: "pending", iban: "",
  address: safe("b"), createdAt: now, passkeySafe: { address: safe("b"), status: "active", threshold: 1, passkeyPublicKey: pk },
  monerium: { connectedAt: now, method: "oauth", profileId: "prof-hollow" },
  moneriumRefusal: { code: "NO_CORPORATE_PROFILE", error: "no company profile", at: now },
} as any);
await store.addTransfer({
  id: "t_fail", userId: "u_live", quoteId: "q", rail: "sepa", state: "FAILED", sendEur: 10, receiveEur: 10, txs: [],
  recipientName: "Payee GmbH", recipientIban: "DE02120300000000202051",
  error: "redeem refused", createdAt: hourAgo, updatedAt: hourAgo,
} as any);
await store.recordMoneriumIssue({
  orderId: "o_in", userId: "u_live", amountEur: 25, counterpartyName: "Payer AG", counterpartyIban: "DE12500105170648489890",
  processedAt: hourAgo, recordedAt: hourAgo,
});

// Monerium answers through this stub; anything else goes to the real fetch.
const realFetch = globalThis.fetch;
const moneriumCalls: { url: string; auth: string | null }[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(MONERIUM.baseUrl)) return realFetch(input, init);
  const auth = new Headers(init?.headers).get("authorization");
  moneriumCalls.push({ url, auth });
  const p = new URL(url).pathname;
  const body =
    p === "/auth/context" ? { userId: "m-user", email: "live@example.com" }
    : p === "/profiles" ? { profiles: [{ id: "prof-live", kind: "personal", name: "Live", state: "approved", perms: ["read"] }, { id: "prof-other", kind: "corporate", name: "Other Co", state: "approved" }] }
    : p === "/profiles/prof-live" ? { id: "prof-live", kind: "personal", state: "approved" }
    // The login also holds an IBAN, an address and orders on another wallet.
    : p === "/ibans" ? { ibans: [{ iban: "DE89370400440532013000", bic: "MONEDEB1", profile: "prof-live", address: safe("a"), chain: MONERIUM.chain, extra: "x" }, { iban: "DE12500105170648489890", profile: "prof-live", address: OTHER_WALLET, chain: MONERIUM.chain }] }
    : p === `/addresses/${safe("a")}` ? { address: safe("a"), profile: "prof-live", chains: ["base"] }
    : p === "/addresses" ? { addresses: [{ address: safe("a"), profile: "prof-live", chains: ["base"] }, { address: OTHER_WALLET, profile: "prof-live", chains: ["gnosis"] }] }
    : p === "/orders" ? { orders: [{ id: "o1", kind: "issue", amount: "5", currency: "eur", state: "processed", address: safe("a") }, { id: "o2", kind: "issue", amount: "9", currency: "eur", state: "processed", address: OTHER_WALLET }] }
    : null;
  return new Response(JSON.stringify(body ?? { message: "not stubbed" }), { status: body ? 200 : 404, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const app = express();
app.use(express.json());
app.use("/api/admin", createOperatorGate());
app.use("/api", createOperatorAuthRouter());
app.use("/api", createAdminRouter());
app.use("/api", createAdminUsersRouter());
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((r) => server.once("listening", () => r()));
const API = `http://127.0.0.1:${(server.address() as any).port}`;
const kit = await operatorKit({ base: API, origin: OPERATOR_CONFIG.adminOrigin, rpId: OPERATOR_CONFIG.rpId, dataDir: path.dirname(process.env.TRANSF_DB_PATH!) });
const get = async (p: string, token: string | null = kit.sessionToken) => {
  const res = await realFetch(`${API}${p}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.status, text: await res.text() };
};

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.error(`FAIL  ${name}\n      ${(err as Error).message}`); }
}

const ROUTES = ["/api/admin/overview", "/api/admin/issues", "/api/admin/users", "/api/admin/users/u_live", "/api/admin/users/u_live/monerium", "/api/admin/monerium"];

await check("every dashboard route refuses without an operator session", async () => {
  for (const r of ROUTES) {
    assert.equal((await get(r, null)).status, 401, r);
    assert.equal((await get(r, "wrong-token-of-sufficient-length-000000")).status, 401, r);
  }
});

await check("no Monerium token, secret or ciphertext reaches any dashboard JSON", async () => {
  for (const r of ROUTES) {
    const { status, text } = await get(r);
    assert.equal(status, 200, r);
    for (const bad of ["accessTokenEnc", "refreshTokenEnc", "clientSecretEnc", "user-oauth-token", (await store.findUser("u_live"))!.monerium!.accessTokenEnc!]) {
      assert.ok(!text.includes(bad), `${r} leaks ${bad.slice(0, 20)}`);
    }
  }
});

await check("onboarding stage names the first step not done", async () => {
  const users = JSON.parse((await get("/api/admin/users")).text);
  const by = Object.fromEntries(users.map((u: any) => [u.id, u]));
  assert.equal(by.u_live.onboarding.stage, "active");
  assert.equal(by.u_live.recoveryEnrolment.zoldenburg, "active");
  assert.equal(by.u_hollow.onboarding.stage, "iban", "connected, not approved; recovery is optional and no stage");
});

await check("the issues feed carries the failed transfer and the Monerium refusal", async () => {
  const { issues } = JSON.parse((await get("/api/admin/issues")).text);
  assert.ok(issues.some((i: any) => i.id === "transfer:t_fail" && i.severity === "error"));
  assert.ok(issues.some((i: any) => i.id === "refusal:u_hollow" && i.source === "monerium"));
});

await check("stored Monerium data is returned without asking Monerium", async () => {
  moneriumCalls.length = 0;
  const body = JSON.parse((await get("/api/admin/users/u_live/monerium")).text);
  assert.equal(body.stored.row.profileState, "approved");
  assert.equal(body.live, undefined);
  assert.equal(moneriumCalls.length, 0);
});

await check("a live read refuses an account without a stored token and never asks Monerium", async () => {
  moneriumCalls.length = 0;
  const body = JSON.parse((await get("/api/admin/users/u_hollow/monerium?live=1")).text);
  assert.equal(body.live.available, false);
  assert.equal(moneriumCalls.length, 0, "no fallback to the app's credentials");
});

await check("a live read uses the account's own token, stores nothing and is audited", async () => {
  moneriumCalls.length = 0;
  const before = JSON.stringify(await store.findUser("u_live"));
  const body = JSON.parse((await get("/api/admin/users/u_live/monerium?live=1")).text);
  assert.equal(body.live.available, true);
  assert.ok(body.live.profile.ok && body.live.orders.ok && body.live.ibans.ok);
  assert.ok(moneriumCalls.length >= 6);
  assert.ok(moneriumCalls.every((c) => c.auth === "Bearer user-oauth-token"), "every call on the account's own token");
  assert.equal(JSON.stringify(await store.findUser("u_live")), before, "the live read wrote nothing to the account");
  const audit = (await store.auditFor("u_live", 10)).find((e: any) => e.kind === "operator.monerium_read");
  assert.ok(audit && String(audit.data.operator).startsWith("operator:"));
});

await check("the live read shows only this Safe's IBANs, address and orders, and no other profile's name", async () => {
  const text = (await get("/api/admin/users/u_live/monerium?live=1")).text;
  assert.ok(!text.toLowerCase().includes(OTHER_WALLET.toLowerCase()), "another wallet of the login reached the dashboard");
  assert.ok(!text.includes("DE12500105170648489890") && !text.includes("Other Co"));
  const { live } = JSON.parse(text);
  assert.deepEqual(live.ibans.data, [{ iban: "DE89370400440532013000", bic: "MONEDEB1", profile: "prof-live", address: safe("a"), chain: MONERIUM.chain }]);
  assert.deepEqual(live.addresses.data, [{ address: safe("a"), profile: "prof-live", chains: ["base"] }]);
  assert.deepEqual(live.orders.data.map((o: any) => o.id), ["o1"]);
  assert.deepEqual(live.profiles.data, [{ id: "prof-live", kind: "personal", name: "Live", state: "approved" }, { id: "prof-other", kind: "corporate" }]);
  assert.deepEqual(live.context.data, { email: "live@example.com" });
  assert.ok(!moneriumCalls.some((c) => new URL(c.url).pathname === "/addresses"), "the login's address list is never fetched");
});

await check("a row stored before the filter shows only this Safe's entries in the admin JSON", async () => {
  await store.updateUser("u_live", { monerium: { ...(await store.findUser("u_live"))!.monerium!,
    ibans: [{ iban: "DE12500105170648489890", profile: "prof-live", address: OTHER_WALLET, chain: "base" }],
    addresses: [{ address: OTHER_WALLET, profile: "prof-live" }, { address: safe("a"), profile: "prof-live" }] } } as any);
  for (const path of ["/api/admin/users/u_live/monerium", "/api/admin/users/u_live", "/api/admin/monerium"]) {
    const text = (await get(path)).text;
    const at = text.toLowerCase().indexOf(OTHER_WALLET.toLowerCase());
    assert.ok(at < 0 && !text.includes("DE12500105170648489890"), `another wallet in ${path}: ${text.slice(Math.max(0, at - 300), at + 60)}`);
  }
  const stored = JSON.parse((await get("/api/admin/users/u_live/monerium")).text).stored;
  assert.deepEqual(stored.addresses, [{ address: safe("a"), profile: "prof-live" }]);
  assert.equal(stored.row.addresses, 1);
});

await check("third-party IBANs are masked on the Monerium views, as on the transactions list", async () => {
  for (const path of ["/api/admin/monerium", "/api/admin/users/u_live/monerium"]) {
    const text = (await get(path)).text;
    for (const full of ["DE02120300000000202051", "DE12500105170648489890"]) assert.ok(!text.includes(full), `${full} in ${path}`);
    assert.ok(text.includes("DE02…51") && text.includes("DE12…90"), `masked IBANs missing in ${path}`);
  }
});

await check("a Stellar payout hash shows once in the route list, a legacy one still shows", async () => {
  const H = "ab".repeat(32);
  const H2 = "cd".repeat(32);
  const pickup = { referenceCode: "R1", provider: "anchor:test", status: "PENDING", anchorTransactionId: "anchor-tx" };
  await store.addTransfer({
    id: "t_anchor_sent", userId: "u_live", quoteId: "q", rail: "cash", state: "PAYOUT_READY", sendEur: 10, receiveKes: 1000,
    recipientName: "Payee", recipientPhone: "+254700000000", createdAt: now, updatedAt: now,
    txs: [{ step: "anchor.payment.pending", hash: "0x" }, { step: "anchor.payment.sent", hash: H }],
    pickup: { ...pickup, anchorPaymentHash: H },
  } as any);
  // Before anchor.payment.sent existed, the pickup was the only record of the hash.
  await store.addTransfer({
    id: "t_anchor_legacy", userId: "u_live", quoteId: "q", rail: "cash", state: "PAYOUT_READY", sendEur: 10, receiveKes: 1000,
    recipientName: "Payee", recipientPhone: "+254700000000", createdAt: now, updatedAt: now,
    txs: [{ step: "bridge.xyz.deposit.transfer", hash: "0x33" }],
    pickup: { ...pickup, anchorPaymentHash: H2 },
  } as any);
  const { transactions } = JSON.parse((await get("/api/admin/transactions")).text);
  const route = (id: string) => transactions.find((t: any) => t.id === id).route;
  assert.equal(route("t_anchor_sent").filter((r: any) => r.hash === H).length, 1, JSON.stringify(route("t_anchor_sent")));
  assert.equal(route("t_anchor_legacy").filter((r: any) => r.hash === H2 && r.step === "moneygram.anchor.payment").length, 1);
});

await check("a pickup hash that differs from the recorded send is still shown", async () => {
  const H = "ef".repeat(32);
  const H3 = "12".repeat(32);
  await store.addTransfer({
    id: "t_anchor_differs", userId: "u_live", quoteId: "q", rail: "cash", state: "MANUAL_REVIEW", sendEur: 10, receiveKes: 1000,
    recipientName: "Payee", recipientPhone: "+254700000000", createdAt: now, updatedAt: now,
    txs: [{ step: "anchor.payment.sent", hash: H }],
    pickup: { referenceCode: "R1", provider: "anchor:test", status: "PENDING", anchorTransactionId: "anchor-tx", anchorPaymentHash: H3 },
  } as any);
  const { transactions } = JSON.parse((await get("/api/admin/transactions")).text);
  const route = transactions.find((t: any) => t.id === "t_anchor_differs").route;
  assert.ok(route.some((r: any) => r.hash === H) && route.some((r: any) => r.hash === H3), JSON.stringify(route));
});

// ── Operator actions on one user: change email, delete ─────────────────────
const plainUser = (id: string, email: string) => ({
  id, name: `Name ${id}`, email, country: "DE", kycStatus: "approved", iban: "", address: safe(id.slice(-1)), createdAt: now,
  passkey: { credentialId: `cred-${id}`, rpId: "localhost", createdAt: now },
} as any);
const send = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await realFetch(`${API}${p}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
await store.addUser(plainUser("u_mail1", "old@example.com"));
await store.updateUser("u_mail1", { emailVerifiedAt: now });

await check("change email and delete refuse without an operator session, and without a step-up", async () => {
  assert.equal((await send("POST", "/api/admin/users/u_mail1/email", { email: "new@example.com" })).status, 401);
  assert.equal((await send("DELETE", "/api/admin/users/u_mail1")).status, 401);
  const noStepUp = { authorization: `Bearer ${kit.sessionToken}` };
  assert.equal((await send("POST", "/api/admin/users/u_mail1/email", { email: "new@example.com" }, noStepUp)).status, 403);
  assert.equal((await send("DELETE", "/api/admin/users/u_mail1", undefined, noStepUp)).status, 403);
  // An approval for one body does not carry another.
  const other = await kit.stepUp("POST", "/api/admin/users/u_mail1/email", { email: "else@example.com" });
  assert.equal((await send("POST", "/api/admin/users/u_mail1/email", { email: "new@example.com" }, { ...noStepUp, ...other })).status, 403);
  assert.equal((await store.findUser("u_mail1"))?.email, "old@example.com");
});

await check("change email refuses an invalid, an unchanged and a taken address", async () => {
  assert.equal((await kit.call("POST", "/api/admin/users/u_mail1/email", { email: "not-an-email" })).status, 400);
  const same = await kit.call("POST", "/api/admin/users/u_mail1/email", { email: " OLD@example.com " });
  assert.equal(same.body.code, "SAME_EMAIL");
  const taken = await kit.call("POST", "/api/admin/users/u_mail1/email", { email: "Hollow@Example.com" });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.code, "EMAIL_IN_USE");
  assert.equal((await kit.call("POST", "/api/admin/users/nobody/email", { email: "x@example.com" })).status, 404);
});

await check("change email takes effect unconfirmed and is audited without either address", async () => {
  const r = await kit.call("POST", "/api/admin/users/u_mail1/email", { email: " New@Example.com " });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { email: "new@example.com", noticeSent: false }, "mail is off in this test");
  const u = (await store.findUser("u_mail1"))!;
  assert.equal(u.email, "new@example.com");
  assert.equal(u.emailVerifiedAt, undefined, "the new address must be confirmed again");
  const row = (await store.auditFor("u_mail1", 5)).find((e: any) => e.kind === "operator.request" && e.data.method === "POST");
  assert.ok(row && row.data.status === 200 && String(row.data.operator).startsWith("operator:"));
  assert.ok(!JSON.stringify(row).includes("example.com"), "the audit row names no address");
});

await check("delete refuses a user with work in flight or who is an org's last owner", async () => {
  await store.addUser(plainUser("u_busy", "busy@example.com"));
  await store.addTransfer({ id: "t_busy", userId: "u_busy", quoteId: "q", rail: "sepa", state: "DEBITED", sendEur: 5, txs: [], createdAt: now, updatedAt: now } as any);
  const busy = await kit.call("DELETE", "/api/admin/users/u_busy");
  assert.equal(busy.status, 409);
  assert.deepEqual([busy.body.code, busy.body.transferIds], ["IN_FLIGHT", ["t_busy"]]);
  await store.addUser(plainUser("u_boss", "boss@example.com"));
  await store.addOrganisation({ id: "org_co", type: "business", name: "Co", createdAt: now, updatedAt: now } as any);
  await store.addMember({ id: "m_boss", orgId: "org_co", userId: "u_boss", email: "boss@example.com", role: "owner", status: "active", invitedAt: now } as any);
  await store.addMember({ id: "m_staff", orgId: "org_co", userId: "u_live", email: "live@example.com", role: "admin", status: "active", invitedAt: now } as any);
  const boss = await kit.call("DELETE", "/api/admin/users/u_boss");
  assert.deepEqual([boss.status, boss.body.code, boss.body.orgIds], [409, "LAST_OWNER", ["org_co"]]);
  assert.ok(await store.findUser("u_busy") && await store.findUser("u_boss"), "nothing was deleted");
  assert.equal((await kit.call("DELETE", "/api/admin/users/nobody")).status, 404);
});

await check("delete erases the user, its sessions and member rows, and keeps the money rows", async () => {
  await store.addUser({ ...plainUser("u_gone", "gone@example.com"), paymentPage: { handle: "gone" } });
  await store.addSession({ id: "s_gone", userId: "u_gone", tokenHash: "h-gone", createdAt: now, expiresAt: new Date(Date.now() + 3_600_000).toISOString() } as any);
  await store.addTransfer({ id: "t_gone", userId: "u_gone", quoteId: "q", rail: "sepa", state: "PAID", sendEur: 5, txs: [], createdAt: now, updatedAt: now } as any);
  await store.addOrganisation({ id: "org_gone", type: "personal", name: "Gone", createdAt: now, updatedAt: now } as any);
  await store.addMember({ id: "m_gone", orgId: "org_gone", userId: "u_gone", email: "gone@example.com", name: "Gone", role: "owner", status: "active", invitedAt: now } as any);
  const r = await kit.call("DELETE", "/api/admin/users/u_gone");
  assert.deepEqual([r.status, r.body], [200, { deleted: true }]);
  assert.equal(await store.findUser("u_gone"), undefined);
  assert.equal(await store.findUserByHandle("gone"), undefined);
  assert.equal(await store.findSessionByTokenHash("h-gone"), undefined);
  assert.equal((await store.findTransfer("t_gone"))?.userId, "u_gone", "the transfer stays, on the bare id");
  const m = (await store.findMember("m_gone"))!;
  assert.deepEqual([m.status, m.email, m.name], ["deactivated", "", undefined]);
  assert.equal((await get("/api/admin/users/u_gone")).status, 404);
  const row = (await store.auditFor("u_gone", 5)).find((e: any) => e.kind === "operator.request" && e.data.method === "DELETE");
  assert.ok(row && row.data.status === 200, "the deletion is audited");
});

await check("a passkey saved with no rpId is offered where the admin RP ID is still the app's", async () => {
  assert.equal(OPERATOR_CONFIG.rpId, SECURITY.rpId, "this suite runs with no ADMIN_ORIGIN");
  await store.addOperatorCredential(kit.operator.id, { credentialId: "legacy-1", key: { jwk: {}, alg: "ES256" }, signCount: 0, label: "Old", createdAt: new Date().toISOString() });
  const c = await realFetch(`${API}/api/admin/auth/login/challenge`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.ok((await c.json()).allowCredentials.some((x: any) => x.id === "legacy-1"));
});

server.close();
globalThis.fetch = realFetch;
if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log("\nadmin dashboard: all passed");
