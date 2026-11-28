/**
 * Segmentation wiring at the API.
 *
 * `npm run segments:test` covers the resolver rules offline. This covers:
 *
 *   - a blocked person is refused at signup and the refusal is audited even
 *     though no account exists;
 *   - the refusal copy never names the rule that fired;
 *   - the client gets capabilities but not the reasonCode;
 *   - the client cannot set or change the segment;
 *   - IN_COLLECTIONS and WALLET_ONLY accounts are refused a fiat partner call
 *     by the API, so a crafted request fails too.
 *
 * Starts and stops its own chain and API.
 * Run: npm run onboarding:test
 */
import "./_local-chain.js";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PIN = { USD: 1.1379, KES: 147.53 };
process.env.TRANSF_RATES_FIXED ??= JSON.stringify(PIN);
process.env.DEPLOY_EURUSD_RATE ||= String(Math.round(PIN.USD * 1e6));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API_PORT = Number(process.env.TRANSF_API_PORT ?? 3000);
const RPC_URL = process.env.TRANSF_RPC_URL ?? "http://127.0.0.1:8545";
const RPC_PORT = new URL(RPC_URL).port || "8545";
const API = `http://127.0.0.1:${API_PORT}`;
const bin = (name: string) => path.join(ROOT, "node_modules/.bin", name);

const children: ChildProcess[] = [];
let dbNow: () => Promise<any>;
function spawnBg(cmd: string, args: string[]) {
  const c = spawn(cmd, args, { cwd: ROOT, stdio: "ignore",
    env: { ...process.env, MONERIUM_CLIENT_ID: "", MONERIUM_CLIENT_SECRET: "", MG_ANCHOR_DOMAIN: "" } });
  children.push(c);
  return c;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(url: string, timeoutMs = 40_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await sleep(400);
  }
  throw new Error(`timed out waiting for ${url}`);
}
async function waitForRpc(url: string, timeoutMs = 40_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (r.ok) return;
    } catch {}
    await sleep(400);
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function call(method: string, pathname: string, opts: { token?: string; body?: any } = {}) {
  const r = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      ...(opts.body ? { "content-type": "application/json" } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

const NO_US = { usCitizen: false, usGreenCard: false, usTaxResident: false };
const signup = (body: any) => call("POST", "/api/users", { body });

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`  ok  ${name}`); };

for (const [name, url] of [[`api :${API_PORT}`, `${API}/api/health`], [`chain :${RPC_PORT}`, RPC_URL]] as const) {
  const busy = await fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => true).catch(() => false);
  if (busy) { console.error(`${name} is already in use — stop it and re-run.`); process.exit(1); }
}

try {
  console.log("1/4 starting local chain…");
  spawnBg(process.execPath, [bin("hardhat"), "node", "--port", RPC_PORT]);
  await waitForRpc(RPC_URL);

  console.log("2/4 deploying contracts…");
  assert.equal(spawnSync(process.execPath, [bin("tsx"), "scripts/deploy.ts"],
    { cwd: ROOT, stdio: "ignore" }).status, 0, "deploy failed");

  console.log("3/4 starting API…");
  // In this process, so the suite reads the API's own store (PGlite in memory).
  Object.assign(process.env, { MONERIUM_CLIENT_ID: "", MONERIUM_CLIENT_SECRET: "", MG_ANCHOR_DOMAIN: "" });
  await import("../services/api/src/server.js");
  const { storedText } = await import("./_stored-text.js");
  dbNow = async () => JSON.parse(await storedText());
  await waitFor(`${API}/api/health`);

  console.log("4/4 driving signup…\n");

  console.log("Blocked paths");

  const usPerson = await signup({
    name: "US Person", country: "DE", email: "us@example.com",
    citizenships: ["DE"], accountType: "individual",
    usAnswers: { ...NO_US, usCitizen: true },
  });
  await check("a US citizen resident in Germany is refused at signup", async () => {
    assert.equal(usPerson.status, 403);
    assert.equal(usPerson.data.code, "BLOCKED_US");
  });
  await check("the refusal says what Zold cannot offer, not which rule fired", async () => {
    assert.equal(usPerson.data.error, "Zold is not available to US persons.");
    const body = JSON.stringify(usPerson.data);
    for (const leak of ["reasonCode", "us_answer_citizen", "Monerium", "citizenship"]) {
      assert.ok(!body.includes(leak), `refusal leaked ${leak}`);
    }
  });

  const sanctioned = await signup({
    name: "S", email: "s@example.com", country: "DE", citizenships: ["RU"], accountType: "individual", usAnswers: NO_US,
  });
  await check("a sanctioned citizenship is refused with the country wording", async () => {
    assert.equal(sanctioned.status, 403);
    assert.equal(sanctioned.data.code, "BLOCKED_SANCTIONED");
  });

  const denied = await signup({
    name: "D", email: "d@example.com", country: "MM", citizenships: ["MM"], accountType: "individual", usAnswers: NO_US,
  });
  await check("a residence on the wallet deny list is UNSUPPORTED and is never called sanctioned", async () => {
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, "BLOCKED_UNSUPPORTED");
    assert.ok(!/sanction/i.test(JSON.stringify(denied.data)), "must not imply a sanction");
    // Monerium's country-policy message would name a partner to someone who
    // was never going to use it.
    assert.ok(!/monerium/i.test(JSON.stringify(denied.data)), "must not name a partner");
  });

  console.log("\nAllowed paths");

  const de = await signup({
    name: "Mira", country: "DE", email: "mira@example.com",
    citizenships: ["DE", "IN"], accountType: "individual", usAnswers: NO_US,
    consents: [{ kind: "zold_terms" }, { kind: "partner_share", partner: "Monerium + Gnosis Pay" }],
  });
  await check("an Indian citizen resident in Germany gets the full path", async () => {
    assert.equal(de.status, 201);
    assert.equal(de.data.segment.value, "EU_FULL");
    assert.ok(de.data.segment.capabilities.includes("card"));
  });
  await check("the client is given capabilities but NOT the rule that produced them", async () => {
    assert.equal(de.data.segment.reasonCode, undefined);
    assert.equal(de.data.usPersonAnswers, undefined, "raw US answers must not be echoed back");
  });

  const inUser = await signup({
    name: "Ravi", country: "IN", email: "ravi@example.com",
    citizenships: ["IN"], accountType: "individual", usAnswers: NO_US,
  });
  await check("an Indian resident is IN_COLLECTIONS and is told the path is gated", async () => {
    assert.equal(inUser.status, 201);
    assert.equal(inUser.data.segment.value, "IN_COLLECTIONS");
    assert.deepEqual([...inUser.data.segment.capabilities].sort(), ["onchain_balance", "safe", "xflow_collections"]);
    assert.match(inUser.data.segment.gate.needs, /incorporated in India/i);
  });

  const nigerian = await signup({
    name: "N", email: "n@example.com", country: "NG", citizenships: ["NG"], accountType: "individual", usAnswers: NO_US,
  });
  await check("a Nigerian resident gets a wallet-only account", async () => {
    assert.equal(nigerian.status, 201, JSON.stringify(nigerian.data));
    assert.equal(nigerian.data.segment.value, "WALLET_ONLY");
    assert.deepEqual([...nigerian.data.segment.capabilities].sort(), ["onchain_balance", "safe"]);
  });

  const br = await signup({
    name: "Ana", email: "ana@example.com", country: "BR", citizenships: ["BR"], accountType: "individual", usAnswers: NO_US,
  });
  await check("a Brazilian resident gets an account with no card", async () => {
    assert.equal(br.data.segment.value, "ONCHAIN_NO_CARD");
    assert.ok(!br.data.segment.capabilities.includes("card"));
  });

  const noCit = await signup({
    name: "Lea", email: "lea@example.com", country: "FR", accountType: "individual", usAnswers: NO_US,
  });
  await check("a signup that declares no citizenship is screened on residence", async () => {
    assert.equal(noCit.status, 201);
    assert.equal(noCit.data.segment.value, "EU_FULL");
  });
  await check("an undeclared citizenship is not recorded as the residence", async () => {
    const row = (await dbNow())
      .users.find((u: any) => u.id === noCit.data.id);
    assert.ok(row, "user row written");
    assert.equal(row.citizenships, undefined);
  });

  // The list comes from an anonymous body and is kept on the row (and in the
  // audit row on a refusal).
  const padded = await signup({
    name: "P", email: "padded@example.com", country: "DE", citizenships: Array(2000).fill("DE"), accountType: "individual", usAnswers: NO_US,
  });
  await check("a padded citizenships list keeps one entry per country", async () => {
    assert.equal(padded.status, 201, JSON.stringify(padded.data));
    assert.deepEqual((await dbNow()).users.find((u: any) => u.id === padded.data.id)?.citizenships, ["DE"]);
  });
  const paddedBlocked = await signup({
    name: "Q", email: "padded-ru@example.com", country: "DE", citizenships: [...Array(2000).fill("DE"), "RU"], accountType: "individual", usAnswers: NO_US,
  });
  await check("padding does not hide a sanctioned citizenship, and the refusal's audit row is not padded", async () => {
    assert.equal(paddedBlocked.status, 403);
    assert.equal(paddedBlocked.data.code, "BLOCKED_SANCTIONED");
    const last = (await dbNow()).audit.filter((a: any) => a.kind === "segment.decided").at(-1);
    assert.deepEqual(last?.data?.citizenships, ["DE", "RU"]);
  });
  const auditBefore = (await dbNow()).audit.length;
  const tooMany = await signup({
    name: "M", email: "many@example.com", country: "DE", accountType: "individual", usAnswers: NO_US,
    citizenships: ["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "GR", "HU", "IE", "IT", "LV"],
  });
  await check("more distinct citizenships than anyone holds is refused, and nothing is kept", async () => {
    assert.equal(tooMany.status, 400, JSON.stringify(tooMany.data));
    const db = (await dbNow());
    assert.ok(!db.users.some((u: any) => u.email === "many@example.com"));
    assert.equal(db.audit.length, auditBefore);
  });
  const sanctionedResidence = await signup({
    name: "R", email: "r@example.com", country: "RU", accountType: "individual", usAnswers: NO_US,
  });
  await check("a sanctioned residence is still refused with no citizenship declared", async () => {
    assert.equal(sanctionedResidence.status, 403);
    assert.equal(sanctionedResidence.data.code, "BLOCKED_SANCTIONED");
  });

  console.log("\nThe segment is not the client's to set");

  const forged = await signup({
    name: "Forger", email: "forger@example.com", country: "IN", citizenships: ["IN"], accountType: "individual",
    usAnswers: NO_US, segment: { value: "EU_FULL" },
  });
  await check("a segment in the signup body is ignored", async () => {
    assert.equal(forged.data.segment.value, "IN_COLLECTIONS");
  });

  console.log("\nCapabilities are enforced in code, not by hiding buttons");

  const inToken: string = inUser.data.sessionToken;
  const inId: string = inUser.data.id;

  const quote = await call("POST", "/api/quotes", {
    token: inToken, body: { userId: inId, sendEur: 50, rail: "sepa" },
  });
  await check("an IN_COLLECTIONS account cannot get a SEPA quote — refused 403 in the route", async () => {
    assert.equal(quote.status, 403);
    assert.equal(quote.data.code, "CAPABILITY_UNAVAILABLE");
    assert.equal(quote.data.capability, "monerium");
  });

  const ngQuote = await call("POST", "/api/quotes", {
    token: nigerian.data.sessionToken, body: { userId: nigerian.data.id, sendEur: 50, rail: "sepa" },
  });
  await check("a WALLET_ONLY account cannot get a SEPA quote", async () => {
    assert.equal(ngQuote.status, 403);
    assert.equal(ngQuote.data.capability, "monerium");
  });

  const safe = await call("POST", `/api/users/${inId}/passkey-safe/deployment`, { token: inToken });
  await check("an IN_COLLECTIONS account is not refused a Safe by the capability guard", async () => {
    // It may still fail for passkey reasons; the guard is what changed.
    assert.notEqual(safe.data.code, "CAPABILITY_UNAVAILABLE");
  });

  const ngMon = await call("POST", `/api/users/${nigerian.data.id}/monerium/connect/start`, { token: nigerian.data.sessionToken });
  await check("a WALLET_ONLY account cannot reach Monerium", async () => {
    assert.equal(ngMon.status, 403);
    assert.equal(ngMon.data.capability, "monerium");
  });

  const mon = await call("POST", `/api/users/${inId}/monerium/connect/start`, { token: inToken });
  await check("an IN_COLLECTIONS account cannot reach Monerium", async () => {
    assert.equal(mon.status, 403);
    assert.equal(mon.data.capability, "monerium");
  });

  const gp = await call("GET", "/api/gnosis-pay/config", { token: inToken });
  await check("an IN_COLLECTIONS account cannot reach Gnosis Pay", async () => {
    assert.equal(gp.status, 403);
    assert.equal(gp.data.capability, "gnosis_pay");
  });

  const euQuote = await call("POST", "/api/quotes", {
    token: de.data.sessionToken, body: { userId: de.data.id, sendEur: 50, rail: "sepa" },
  });
  await check("the same call from an EU_FULL account is NOT blocked by the guard", async () => {
    // It may still fail later for balance or Safe reasons; what matters is that
    // it is not the capability guard refusing it.
    assert.notEqual(euQuote.data.code, "CAPABILITY_UNAVAILABLE");
  });

  console.log("\nA signup with no country is decided later, from Home");

  const late = await signup({ name: "Late", email: "late@example.com", accountType: "company", companyName: "Late GmbH", consents: [{ kind: "zold_terms" }] });
  await check("it opens with its own Safe and nothing else", async () => {
    assert.equal(late.status, 201, JSON.stringify(late.data));
    assert.equal(late.data.segment.value, "UNDECIDED");
    assert.deepEqual(late.data.segment.capabilities, ["safe"]);
    assert.equal(late.data.country, "");
    assert.equal(late.data.companyName, "Late GmbH");
  });
  const lateTok: string = late.data.sessionToken, lateId: string = late.data.id;
  const lateMon = await call("POST", `/api/users/${lateId}/monerium/connect/start`, { token: lateTok });
  await check("an UNDECIDED account cannot reach Monerium", async () => {
    assert.equal(lateMon.status, 403);
    assert.equal(lateMon.data.capability, "monerium");
  });
  const lateHandle = await call("POST", `/api/users/${lateId}/handle`, { token: lateTok, body: { handle: "late-gmbh" } });
  await check("an UNDECIDED account cannot open a payment page", async () => {
    assert.equal(lateHandle.status, 403);
    assert.equal(lateHandle.data.capability, "onchain_balance");
  });
  const orgBody = { type: "business", entity: "company", name: "Late GmbH", country: "DE" };
  const lateOrg = await call("POST", "/api/orgs", { token: lateTok, body: orgBody });
  await check("an UNDECIDED login cannot create an organisation", async () => {
    assert.equal(lateOrg.status, 403);
    assert.equal(lateOrg.data.code, "RESIDENCE_NEEDED");
  });
  const residence = (token: string | undefined, id: string, body: any) => call("POST", `/api/users/${id}/residence`, { token, body });
  const noSession = await residence(undefined, lateId, { country: "DE", usAnswers: { usPerson: false, companyUsNexus: false } });
  await check("the residence answer needs the account's own session", async () => {
    assert.equal(noSession.status, 401);
    assert.equal((await residence(de.data.sessionToken, lateId, { country: "DE", usAnswers: { usPerson: false, companyUsNexus: false } })).status, 403);
  });
  await check("a company that was not asked the ownership question is not decided", async () => {
    assert.equal((await residence(lateTok, lateId, { country: "DE", usAnswers: { usPerson: false } })).status, 400);
  });
  const lateUs = await residence(lateTok, lateId, { country: "DE", usAnswers: { usPerson: true, companyUsNexus: false } });
  await check("a US person is refused there too, audited, and the account stays undecided", async () => {
    assert.equal(lateUs.status, 403);
    assert.equal(lateUs.data.code, "BLOCKED_US");
    const db = (await dbNow());
    assert.equal(db.users.find((u: any) => u.id === lateId).segment.value, "UNDECIDED");
    const row = db.audit.filter((a: any) => a.kind === "segment.decided").at(-1);
    assert.equal(row.data.outcome, "refused_at_residence");
  });
  const lateOk = await residence(lateTok, lateId, { country: "DE", usAnswers: { usPerson: false, companyUsNexus: false }, segment: { value: "EU_FULL" }, softSignals: { usPhoneCode: true } });
  await check("a German resident is decided EU_FULL, with the answers on the row", async () => {
    assert.equal(lateOk.status, 200, JSON.stringify(lateOk.data));
    assert.equal(lateOk.data.segment.value, "EU_FULL");
    assert.equal(lateOk.data.country, "DE");
    const row = (await dbNow()).users.find((u: any) => u.id === lateId);
    assert.equal(row.usPersonAnswers.length, 1);
    assert.equal(row.softSignals, undefined, "soft signals are not the client's to raise here");
  });
  await check("and then it may create its organisation", async () => {
    assert.equal((await call("POST", "/api/orgs", { token: lateTok, body: orgBody })).status, 201);
  });
  const again = await residence(lateTok, lateId, { country: "IN", usAnswers: { usPerson: false, companyUsNexus: false } });
  await check("it is decided once", async () => {
    assert.equal(again.status, 409);
    assert.equal(again.data.code, "RESIDENCE_SET");
    assert.equal((await residence(de.data.sessionToken, de.data.id, { country: "IN", usAnswers: { usPerson: false } })).status, 409);
  });

  console.log(`\nONBOARDING SEGMENTS TEST PASSED — ${passed}/${passed} checks.`);
  console.log("Blocked users are refused and audited; capabilities are enforced in the routes.");
} finally {
  for (const c of children) { try { c.kill("SIGTERM"); } catch {} }
  await sleep(400);
}
// The API listens in this process.
process.exit();
