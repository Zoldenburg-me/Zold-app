/**
 * Crypto sends (routes/crypto-sends.ts): EURe or USDC from the Safe to an ENS
 * name or a 0x address.
 *
 * Covers:
 *   - a name is resolved, shown, confirmed and resolved again before submit;
 *     a name that moved between the check and the signature sends nothing;
 *   - an address other than the one the user confirmed is refused at create;
 *   - a name with no address on the pay chain, a bad checksum, the account's
 *     own address and token contracts are refused;
 *   - the balance and the daily cap (EURe at face, USDC at the mid) bound it,
 *     no rate means no send, and an expired unsigned send stops counting;
 *   - a wrong passkey, and a second submit of the same signature, are refused;
 *   - a name starting with 0x is resolved, and ENS down at approval leaves
 *     the send approvable;
 *   - a Zold page's forwarder (by its address, or any name under our ENS
 *     parent we cannot place) takes only its listed tokens: EURe is refused;
 *   - off unless CRYPTO_SEND_ENABLED=1;
 *   - gas paid in the token being sent is reserved from the balance;
 *   - Activity lists approved sends, from the server, and the books carry a
 *     line for each sent one.
 *
 * Offline: the ENS resolver, balance and rate are injected; the Safe operation
 * is the hardhat harness stand-in. Run: npm run crypto-send:test
 */
import "./_local-chain.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { makeSoftwarePasskey } from "./_software-passkey.js";
process.env.CRYPTO_SEND_ENABLED = "1";
// The ENS gateway on, so names under zoldhq.com are known to be page names.
// Derived, not a literal: a throwaway key for this test only.
process.env.ENS_PARENT_NAME = "zoldhq.com";
process.env.ENS_RESOLVER_ADDRESS = "0x00000000000000000000000000000000000e45e5";
process.env.ENS_GATEWAY_KEY = (await import("viem")).keccak256((await import("viem")).toHex("zold crypto-send-test gateway key"));

const { store, initStore } = await import("../services/api/src/store.js");

const { addrs } = await import("../services/api/src/chain.js");
const { FX } = await import("../services/api/src/config.js");
const { safeFundedEurToday } = await import("../services/api/src/orchestrator.js");
const { createCryptoSendsRouter, settleUnconfirmedCryptoSends } = await import("../services/api/src/routes/crypto-sends.js");
const { isSanctioned, parseSanctionsResponse } = await import("../services/api/src/sanctions.js");
const sanctioned = new Set<string>();
let screenDown = false;
const { prepareTransferExecution } = await import("../services/api/src/wallet/candide.js");
// The harness stand-in, or one that also reports gas paid in a token.
let gasInToken: { token: `0x${string}`; units: bigint } | undefined;
let preparedToken: string | undefined;
// Circle's test USDC, where the deployment is a staging one; none here by default.
const TEST_USDC = "0x7777777777777777777777777777777777777777" as const;
let testUsdc: `0x${string}` | undefined;
const prepare: typeof prepareTransferExecution = async (...a) => ({ ...(preparedToken = a[1], await prepareTransferExecution(...a)), ...(gasInToken ? { gasTokenCost: gasInToken } : {}) });
const { buildActivity } = await import("../services/api/src/transfers/activity.js");
const { projectStatementLines } = await import("../services/api/src/bookkeeping/statement.js");
await initStore();

const SAFE = "0x1111111111111111111111111111111111111111";
const ALICE = "0x2222222222222222222222222222222222222222" as const;
const MALLORY = "0x3333333333333333333333333333333333333333" as const;
// A real checksummed address, and the same with one letter's case flipped.
const GOOD = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const BAD_SUM = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD";

const FWD = "0x4444444444444444444444444444444444444444" as const;
const KIM_SAFE = "0x5555555555555555555555555555555555555555" as const;
const names: Record<string, `0x${string}` | null | "down"> = {
  "alice.eth": ALICE, "nobase.eth": null, "0xsplits.eth": ALICE,
  // Names that resolve to a page's forwarder: a page name whose signed answer
  // is still within its validity, and a .eth name its owner pointed there.
  "kim.zoldhq.com": FWD, "kim.eth": FWD, "lee.zoldhq.com": KIM_SAFE, "gone.zoldhq.com": MALLORY,
};
let balance = 1_000n * 10n ** 18n;
let rate: number | undefined = 1.25; // USD per EUR

const ORIGIN = "http://localhost:3000";
const passkey = await makeSoftwarePasskey("cs", ORIGIN);
const other = await makeSoftwarePasskey("cs-other", ORIGIN);
const hex = (b64: string) => "0x" + Buffer.from(b64, "base64url").toString("hex");
const now = new Date().toISOString();
await store.addUser({
  id: "u-cs", name: "Kim", country: "DE", kycStatus: "approved", address: SAFE,
  wallet: { type: "candide-safe", deployed: true },
  passkey: { credentialId: passkey.credentialId, publicKey: { alg: "ES256", jwk: passkey.jwk }, signCount: 0, rpId: "localhost" },
  passkeySafe: { status: "active", address: SAFE, threshold: 1, importedAt: now, passkeyPublicKey: { x: hex(passkey.jwk.x!), y: hex(passkey.jwk.y!) } },
  createdAt: now,
} as any);

// Kim's page forwards through a Candide address that takes USDC only; Lee's
// page has no forwarder, so its address is Lee's Safe.
await store.addUser({
  id: "u-kim", name: "Kim", country: "DE", kycStatus: "approved", address: KIM_SAFE, createdAt: now,
  paymentPage: { handle: "kim", depositAddress: FWD, forwarder: { provider: "candide", recipient: KIM_SAFE, destinationChainId: 31337, sourceChainIds: [31337], custodialWithdrawer: KIM_SAFE, active: true, activatedAt: now },
    supportedTokens: [{ chainId: 31337, symbol: "USDC", address: addrs().usdc, decimals: 6 }], routesReadAt: now, settlementAsset: "USDC", autoConvert: false, createdAt: now },
} as any);
await store.addUser({
  id: "u-lee", name: "Lee", country: "DE", kycStatus: "approved", address: KIM_SAFE.replace("5555", "5556"), createdAt: now,
  paymentPage: { handle: "lee", depositAddress: KIM_SAFE.replace("5555", "5556"), settlementAsset: "EURE", autoConvert: false, createdAt: now },
} as any);
names["lee.zoldhq.com"] = KIM_SAFE.replace("5555", "5556") as `0x${string}`;
// Ann's page address is her passkey Safe, which differs from her stored address.
const ANN_SAFE = "0x6666666666666666666666666666666666666666" as const;
await store.addUser({
  id: "u-ann", name: "Ann", country: "DE", kycStatus: "approved", address: "0x6666666666666666666666666666666666666667", createdAt: now,
  passkeySafe: { status: "active", address: ANN_SAFE, threshold: 1, importedAt: now },
  paymentPage: { handle: "ann", depositAddress: ANN_SAFE, settlementAsset: "EURE", autoConvert: false, createdAt: now },
} as any);
names["ann.zoldhq.com"] = ANN_SAFE;
// A name under our parent that resolves to a user's Safe with no page there.
names["kimsafe.zoldhq.com"] = KIM_SAFE;

const app = express();
app.use(express.json());
app.use("/api", createCryptoSendsRouter({
  requireUserSession: async () => ({ id: "s" }),
  resolveName: async (n) => {
    if (!(n in names)) return { ok: false, status: 400, code: "BAD_NAME", error: "not a valid ENS name" };
    const a = names[n];
    if (a === "down") return { ok: false, status: 502, code: "ENS_UNAVAILABLE", error: "the ENS lookup failed — try again" };
    return a ? { ok: true, name: n, address: a } : { ok: false, status: 404, code: "NO_ADDRESS", error: `${n} has no address for this network` };
  },
  balanceOf: async () => balance,
  usdPerEur: async () => { if (rate === undefined) throw new Error("no rate"); return rate; },
  prepare,
  testUsdcAddress: () => testUsdc,
  screen: async (a) => { if (screenDown) throw new Error("oracle down"); return sanctioned.has(a); },
}));
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((r) => server.once("listening", () => r()));
const API = `http://127.0.0.1:${(server.address() as any).port}/api`;
const post = async (p: string, body: unknown) => {
  const res = await fetch(API + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, data: (await res.json().catch(() => ({}))) as any };
};
const create = (b: Record<string, unknown>) => post("/users/u-cs/crypto-sends", { token: "EURE", amount: "10", ...b });

let pass = 0;
const t = async (name: string, fn: () => Promise<void>) => { await fn(); pass++; console.log(`  ok  ${name}`); };
let failed = false;
try {
  await t("a name resolves, is confirmed, re-checked and sent; the signature is used once", async () => {
    const c = await create({ to: "alice.eth", confirmedAddress: ALICE });
    assert.equal(c.status, 201, JSON.stringify(c.data));
    assert.equal(c.data.to, ALICE);
    assert.equal(c.data.name, "alice.eth");
    assert.equal(c.data.amount, "10");
    assert.equal(c.data.userId, undefined, "the response carries no user id");
    const executionAssertion = await passkey.assert(c.data.safeExecution.challenge);
    const both = await Promise.all([1, 2].map(() => post(`/crypto-sends/${c.data.id}/authorize`, { executionAssertion })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both));
    const s = (await store.findCryptoSend(c.data.id))!;
    assert.equal(s.state, "SENT");
    assert.ok(s.txHash, "the tx hash is recorded");
  });

  await t("a name that moved after the check sends nothing and frees the cap", async () => {
    const c = await create({ to: "alice.eth", confirmedAddress: ALICE });
    assert.equal(c.status, 201);
    names["alice.eth"] = MALLORY;
    const r = await post(`/crypto-sends/${c.data.id}/authorize`, { executionAssertion: await passkey.assert(c.data.safeExecution.challenge) });
    names["alice.eth"] = ALICE;
    assert.equal(r.status, 409);
    assert.equal(r.data.code, "ADDRESS_CHANGED");
    const s = (await store.findCryptoSend(c.data.id))!;
    assert.equal(s.state, "FAILED");
    assert.ok(!s.txHash);
    const used = await safeFundedEurToday("u-cs");
    assert.equal(used, 10, `only the sent €10 counts, got ${used}`);
  });

  await t("a name starting with 0x is a name, not a bad address", async () => {
    const c = await create({ to: "0xsplits.eth", confirmedAddress: ALICE, amount: "1" });
    assert.equal(c.status, 201, JSON.stringify(c.data));
    assert.equal(c.data.name, "0xsplits.eth");
  });

  await t("ENS down at approval sends nothing and the send can be approved again", async () => {
    const c = await create({ to: "alice.eth", confirmedAddress: ALICE, amount: "1" });
    names["alice.eth"] = "down";
    const r = await post(`/crypto-sends/${c.data.id}/authorize`, { executionAssertion: await passkey.assert(c.data.safeExecution.challenge) });
    names["alice.eth"] = ALICE;
    assert.equal(r.status, 502);
    assert.equal((await store.findCryptoSend(c.data.id))!.state, "CREATED");
    const again = await post(`/crypto-sends/${c.data.id}/authorize`, { executionAssertion: await passkey.assert(c.data.safeExecution.challenge) });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.equal((await store.findCryptoSend(c.data.id))!.state, "SENT");
  });

  await t("a Zold page's forwarder takes USDC only: EURe is refused, USDC goes through", async () => {
    for (const to of ["kim.zoldhq.com", "kim.eth", FWD]) {
      const e = await create({ to, confirmedAddress: FWD, amount: "1" });
      assert.equal(e.status, 409, `${to}: ${JSON.stringify(e.data)}`);
      assert.equal(e.data.code, "PAGE_TOKEN_REFUSED");
      assert.match(e.data.error, /Send USDC/);
    }
    const u = await create({ to: "kim.eth", confirmedAddress: FWD, token: "USDC", amount: "1" });
    assert.equal(u.status, 201, JSON.stringify(u.data));
  });

  await t("a page without a forwarder is the Safe and takes EURe; an unknown page name does not", async () => {
    const lee = await create({ to: "lee.zoldhq.com", confirmedAddress: names["lee.zoldhq.com"], amount: "1" });
    assert.equal(lee.status, 201, JSON.stringify(lee.data));
    assert.equal((await create({ to: "ann.zoldhq.com", confirmedAddress: ANN_SAFE, amount: "1" })).status, 201, "a page whose address is the passkey Safe takes EURe");
    assert.equal((await create({ to: "kimsafe.zoldhq.com", confirmedAddress: KIM_SAFE, amount: "1" })).status, 201, "a name pointing at a user's Safe takes EURe");
    const held = await safeFundedEurToday("u-cs");
    const gone = await create({ to: "gone.zoldhq.com", confirmedAddress: MALLORY, amount: "1" });
    assert.equal(gone.data.code, "PAGE_TOKEN_REFUSED", "a name under our parent we cannot place fails closed");
    assert.equal(await safeFundedEurToday("u-cs"), held, "a refusal holds nothing against the cap");
    assert.equal((await create({ to: "gone.zoldhq.com", confirmedAddress: MALLORY, token: "USDC", amount: "1" })).data.code, "PAGE_TOKEN_REFUSED", "nor USDC: it cannot be checked");
  });

  await t("a forwarder that cannot forward now takes nothing: expired, never read, or no route here", async () => {
    const was = (await store.findUser("u-kim"))!.paymentPage!;
    const setPage = (page: any) => store.updateUser("u-kim", { paymentPage: page });
    const usdc = () => create({ to: "kim.eth", confirmedAddress: FWD, token: "USDC", amount: "1" });
    await setPage({ ...was, forwarder: { ...was.forwarder!, expiresAt: new Date(Date.now() - 1000).toISOString() } });
    const expired = await usdc();
    const { routesReadAt: _unread, ...neverRead } = was as any;
    await setPage(neverRead);
    const unread = await usdc();
    await setPage({ ...was, supportedTokens: [{ chainId: 42161, symbol: "USDC", address: addrs().usdc, decimals: 6 }] });
    const elsewhere = await usdc();
    await setPage(was);
    for (const [why, r] of [["expired", expired], ["never read from its routes", unread], ["routes only on another chain", elsewhere]] as const) {
      assert.equal(r.data.code, "PAGE_TOKEN_REFUSED", `${why}: ${JSON.stringify(r.data)}`);
      assert.match(r.data.error, /can't take payments from here right now/);
    }
    assert.equal((await usdc()).status, 201, "restored: USDC goes through again");
  });

  await t("an address other than the one confirmed is refused at create", async () => {
    const r = await create({ to: "alice.eth", confirmedAddress: MALLORY });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, "ADDRESS_CHANGED");
    assert.equal(r.data.address, ALICE, "the client is told the address to check again");
  });

  await t("no address on the pay chain, a bad checksum, own address and token contracts are refused", async () => {
    assert.equal((await create({ to: "nobase.eth", confirmedAddress: ALICE })).data.code, "NO_ADDRESS");
    assert.equal((await create({ to: BAD_SUM, confirmedAddress: BAD_SUM })).data.code, "BAD_ADDRESS");
    assert.equal((await create({ to: "0x123", confirmedAddress: "0x123" })).data.code, "BAD_ADDRESS");
    assert.equal((await create({ to: SAFE, confirmedAddress: SAFE })).data.code, "OWN_ADDRESS");
    assert.equal((await create({ to: addrs().eure, confirmedAddress: addrs().eure })).data.code, "BURN_ADDRESS");
    const plain = await create({ to: GOOD.toLowerCase(), confirmedAddress: GOOD });
    assert.equal(plain.status, 201, "an all-lowercase 0x address has no checksum to break");
    assert.equal(plain.data.to, GOOD);
  });

  await t("token, amount and balance are checked", async () => {
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, token: "DAI" })).data.code, "BAD_TOKEN");
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, amount: "0" })).data.code, "BAD_AMOUNT");
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, amount: "1.1234567" })).data.code, "BAD_AMOUNT");
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, amount: "-1" })).data.code, "BAD_AMOUNT");
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, amount: "0.004" })).data.code, "BELOW_MINIMUM", "under a cent the books would show nothing");
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, token: "USDC", amount: "0.01" })).data.code, "BELOW_MINIMUM", "0.01 USDC is under a euro cent");
    balance = 5n * 10n ** 18n;
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE })).data.code, "INSUFFICIENT_BALANCE");
    balance = 10n ** 30n;
  });

  await t("testnet USDC is a token only where the deployment has one, and is sent as itself", async () => {
    const send = () => create({ to: ALICE, confirmedAddress: ALICE, token: "USDC_TEST", amount: "1.25" });
    assert.equal((await send()).data.code, "BAD_TOKEN", "no staging dollar here, so no second one");
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, token: "constructor" })).data.code, "BAD_TOKEN");
    testUsdc = TEST_USDC;
    const r = await send();
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(preparedToken, TEST_USDC, "the passkey approves the test USDC, not the app's dollar");
    assert.equal(r.data.capEur, 1, "valued as a dollar at the mid");
    assert.equal((await store.list("cryptoSends")).find((c) => c.id === r.data.id)?.token, "USDC_TEST");
    assert.equal((await create({ to: TEST_USDC, confirmedAddress: TEST_USDC })).data.code, "BURN_ADDRESS");
    testUsdc = undefined;
  });

  await t("the daily cap counts USDC at the mid, and no rate means no send", async () => {
    const before = await safeFundedEurToday("u-cs");
    const u = await create({ to: ALICE, confirmedAddress: ALICE, token: "USDC", amount: "125" });
    assert.equal(u.status, 201, JSON.stringify(u.data));
    assert.equal(u.data.capEur, 100, "125 USDC at 1.25 USD per EUR is €100");
    assert.equal((await safeFundedEurToday("u-cs")) - before, 100);
    const left = FX.DAILY_CAP_EUR - (await safeFundedEurToday("u-cs"));
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, amount: String(Math.floor(left) + 1) })).data.code, "DAILY_CAP");
    rate = undefined;
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, token: "USDC", amount: "1" })).data.code, "NO_RATE");
    rate = 1.25;
  });

  await t("an expired unsigned send stops counting and cannot be approved", async () => {
    // Past the send's 10-minute approval window, by the clock the checks read.
    const later = () => new Date(Date.now() + 11 * 60_000);
    const liveBefore = await safeFundedEurToday("u-cs");
    const laterBefore = await safeFundedEurToday("u-cs", later());
    const c = await create({ to: ALICE, confirmedAddress: ALICE, amount: "1" });
    assert.equal((await safeFundedEurToday("u-cs")) - liveBefore, 1, "it counts while it can still be signed");
    assert.equal(await safeFundedEurToday("u-cs", later()), laterBefore, "and not once its window has closed");
    const realNow = Date.now;
    Date.now = () => realNow() + 11 * 60_000;
    try {
      const r = await post(`/crypto-sends/${c.data.id}/authorize`, { executionAssertion: await passkey.assert(c.data.safeExecution.challenge) });
      assert.equal(r.status, 410);
    } finally {
      Date.now = realNow;
    }
  });

  await t("another passkey, or a signature over another challenge, is refused", async () => {
    const c = await create({ to: ALICE, confirmedAddress: ALICE, amount: "1" });
    const wrongKey = await post(`/crypto-sends/${c.data.id}/authorize`, { executionAssertion: await other.assert(c.data.safeExecution.challenge) });
    assert.equal(wrongKey.status, 403);
    const wrongChallenge = await post(`/crypto-sends/${c.data.id}/authorize`, { executionAssertion: await passkey.assert(Buffer.from("other").toString("base64url")) });
    assert.equal(wrongChallenge.status, 401);
    assert.equal((await store.findCryptoSend(c.data.id))!.state, "CREATED", "a refused signature does not consume the send");
  });

  await t("with CRYPTO_SEND_ENABLED off, create and approve both refuse", async () => {
    const c = await create({ to: ALICE, confirmedAddress: ALICE, amount: "1" });
    process.env.CRYPTO_SEND_ENABLED = "0";
    const made = await create({ to: ALICE, confirmedAddress: ALICE, amount: "1" });
    const approve = await post(`/crypto-sends/${c.data.id}/authorize`, { executionAssertion: await passkey.assert(c.data.safeExecution.challenge) });
    process.env.CRYPTO_SEND_ENABLED = "1";
    assert.equal(made.data.code, "CRYPTO_SEND_OFF");
    assert.equal(approve.data.code, "CRYPTO_SEND_OFF");
    assert.equal((await store.findCryptoSend(c.data.id))!.state, "CREATED");
  });

  await t("Activity lists approved sends from the server, never unsigned ones or private fields", async () => {
    const mine = (await store.list("cryptoSends")).filter((c) => c.userId === "u-cs");
    const rows = buildActivity({ transfers: [], deposits: [], issues: [], cryptoSends: mine }).filter((r) => r.kind === "crypto_out") as any[];
    assert.ok(rows.some((r) => r.state === "SENT" && r.txHash), "a sent payment is there with its tx hash");
    assert.ok(rows.some((r) => r.state === "FAILED"), "a refused one is there as failed");
    assert.ok(!rows.some((r) => r.state === "CREATED"), "an unsigned send never moved and is not listed");
    assert.ok(rows.every((r) => r.userId === undefined && r.capEur === undefined));
  });

  await t("the books carry a line for each sent crypto send, at its euro value, and none for the rest", async () => {
    const mine = (await store.list("cryptoSends")).filter((c) => c.userId === "u-cs");
    const lines = projectStatementLines({
      orgId: "o1", accountId: "a1", userId: "u-cs", safeAddress: SAFE, timeZone: "UTC",
      transfers: [], deposits: [], issueOrders: [], sweeps: [], invoices: [], paymentRequests: [],
      cryptoSends: mine, swapsHaveExecuted: false,
    }).filter((l) => l.statement?.event === "crypto_out");
    const sent = mine.filter((c) => c.state === "SENT");
    assert.equal(lines.length, sent.length, "one line per SENT send, none for CREATED, SUBMITTED or FAILED");
    const usdc = mine.find((c) => c.state === "SENT" && c.token === "USDC");
    if (!usdc) {
      // Make one: a USDC send the chain confirmed.
      const u = await create({ to: ALICE, confirmedAddress: ALICE, token: "USDC", amount: "12.5" });
      const ok = await post(`/crypto-sends/${u.data.id}/authorize`, { executionAssertion: await passkey.assert(u.data.safeExecution.challenge) });
      assert.equal(ok.status, 200);
    }
    const all = projectStatementLines({
      orgId: "o1", accountId: "a1", userId: "u-cs", safeAddress: SAFE, timeZone: "UTC",
      transfers: [], deposits: [], issueOrders: [], sweeps: [], invoices: [], paymentRequests: [],
      cryptoSends: (await store.list("cryptoSends")).filter((c) => c.userId === "u-cs"), swapsHaveExecuted: false,
    }).filter((l) => l.statement?.event === "crypto_out");
    const eure = all.find((l) => l.tags.includes("eure"))!;
    assert.equal(eure.direction, "out");
    assert.equal(eure.amount, "10.00", "the first €10 EURe send, at face value");
    assert.equal(eure.counterparty?.address, ALICE);
    assert.ok(eure.txHash, "the chain transaction is on the line");
    const dollars = all.find((l) => l.tags.includes("usdc"))!;
    assert.equal(dollars.amount, "10.00", "12.5 USDC at 1.25 USD per EUR is €10.00");
    assert.match(dollars.note ?? "", /disposal gain or loss .* is not computed/);
    // Sent but not confirmed may still fail, and a line is never deleted: not booked.
    const pending = (await store.list("cryptoSends")).find((c) => c.userId === "u-cs" && c.state === "SENT" && c.token === "EURE")!;
    const at = (c: typeof pending) => projectStatementLines({
      orgId: "o1", accountId: "a1", userId: "u-cs", safeAddress: SAFE, timeZone: "UTC",
      transfers: [], deposits: [], issueOrders: [], sweeps: [], invoices: [], paymentRequests: [],
      cryptoSends: [c], swapsHaveExecuted: false,
    });
    assert.equal(at({ ...pending, state: "SUBMITTED" }).length, 0);
    assert.equal(at({ ...pending, updatedAt: "2099-01-01T00:00:00Z" })[0].at, pending.authorizedAt, "valued on the day it was approved, not on a later update");
  });

  await t("gas paid in USDC is reserved: a full-balance USDC send says the most it can send", async () => {
    balance = 100n * 10n ** 6n; // 100 USDC
    gasInToken = { token: addrs().usdc, units: 250_000n }; // 0.25 USDC
    const before = await safeFundedEurToday("u-cs");
    const all = await create({ to: ALICE, confirmedAddress: ALICE, token: "USDC", amount: "100" });
    assert.equal(all.status, 409, JSON.stringify(all.data));
    assert.equal(all.data.code, "INSUFFICIENT_FOR_GAS");
    assert.equal(all.data.maxSendable, "99.75");
    assert.match(all.data.error, /the most you can send is 99\.75/);
    assert.equal(await safeFundedEurToday("u-cs"), before, "the cap hold is released");
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, token: "USDC", amount: "99.75" })).status, 201);
    // EURe with USDC gas: the gas is not taken from EURe, so no reserve.
    balance = 100n * 10n ** 18n;
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE, amount: "100" })).status, 201);
    gasInToken = undefined;
    balance = 10n ** 30n;
  });

  await t("a sanctioned address is refused before the passkey, and no answer refuses too", async () => {
    sanctioned.add(MALLORY);
    const r = await create({ to: MALLORY, confirmedAddress: MALLORY });
    sanctioned.clear();
    assert.equal(r.status, 403);
    assert.equal(r.data.code, "SANCTIONED");
    screenDown = true;
    const down = await create({ to: MALLORY, confirmedAddress: MALLORY });
    screenDown = false;
    assert.equal(down.status, 503);
    assert.equal(down.data.code, "SCREENING_UNAVAILABLE");
  });

  await t("the screen is read again at approval: listed since fails the send, no answer can be retried", async () => {
    const made = await create({ to: MALLORY, confirmedAddress: MALLORY });
    assert.equal(made.status, 201);
    screenDown = true;
    const down = await post(`/crypto-sends/${made.data.id}/authorize`, { executionAssertion: await passkey.assert(made.data.safeExecution.challenge) });
    screenDown = false;
    assert.equal(down.status, 503);
    assert.equal((await store.findCryptoSend(made.data.id))!.state, "CREATED", "nothing was sent and it can be approved again");
    sanctioned.add(MALLORY);
    const listed = await post(`/crypto-sends/${made.data.id}/authorize`, { executionAssertion: await passkey.assert(made.data.safeExecution.challenge) });
    sanctioned.clear();
    assert.equal(listed.status, 403);
    assert.equal((await store.findCryptoSend(made.data.id))!.state, "FAILED");
  });

  await t("isSanctioned: test chains pass unread, real chains run check, failed or malformed reads throw", async () => {
    const never = async () => { throw new Error("must not read"); };
    assert.equal(await isSanctioned(ALICE, 84532, never), false);
    assert.equal(await isSanctioned(ALICE, 1, async () => false), false);
    assert.equal(await isSanctioned(ALICE, 8453, async () => true), true);
    assert.equal(await isSanctioned(ALICE, 8453, async () => false), false);
    await assert.rejects(isSanctioned(ALICE, 8453, never), /must not read/);
    assert.equal(parseSanctionsResponse({ sanctions: { complete: true, status: "SANCTIONED" } }), true);
    assert.equal(parseSanctionsResponse({ sanctions: { complete: true, status: "NONE" } }), false);
    assert.equal(parseSanctionsResponse({ sanctions: { complete: true, status: "UNSANCTIONED" } }), false);
    for (const bad of [
      null,
      {},
      { sanctions: { complete: false, status: "NONE" } },
      { sanctions: { complete: true, status: null } },
      { sanctions: { complete: true, status: "UNKNOWN" } },
    ]) {
      assert.throws(() => parseSanctionsResponse(bad));
    }
  });

  await t("an unconfirmed send settles from the bundler's receipt, and only from it", async () => {
    const pendingSend = async () => {
      const made = await create({ to: ALICE, confirmedAddress: ALICE, amount: "1" });
      assert.equal(made.status, 201);
      await store.claimCryptoSend(made.data.id);
      await store.updateCryptoSend(made.data.id, { userOpHash: `0x${made.data.id.replace(/-/g, "")}`, error: "sent, not yet confirmed" });
      return made.data.id as string;
    };
    const [lands, reverts] = [await pendingSend(), await pendingSend()];
    await settleUnconfirmedCryptoSends(async () => null);
    assert.equal((await store.findCryptoSend(lands))!.state, "SUBMITTED", "no receipt yet");
    await settleUnconfirmedCryptoSends(async () => { throw new Error("bundler down"); });
    assert.equal((await store.findCryptoSend(lands))!.state, "SUBMITTED", "a failed read changes nothing");
    const hashOf = async (id: string) => (await store.findCryptoSend(id))!.userOpHash;
    await settleUnconfirmedCryptoSends(async (h) => ({ success: h === (await hashOf(lands)), txHash: "0xabc" }));
    assert.equal((await store.findCryptoSend(lands))!.state, "SENT");
    assert.equal((await store.findCryptoSend(lands))!.txHash, "0xabc");
    assert.equal((await store.findCryptoSend(lands))!.error, undefined);
    assert.equal((await store.findCryptoSend(reverts))!.state, "FAILED");
  });

  await t("the connection lost while the confirmed outcome is written: the send is never FAILED; committed it stays SENT, rolled back it stays SUBMITTED with its hash and the sweep settles it", async () => {
    const updateCryptoSend = store.updateCryptoSend;
    try {
      for (const cut of ["before", "after"] as const) {
        const c = await create({ to: ALICE, confirmedAddress: ALICE, amount: "1" });
        assert.equal(c.status, 201);
        store.updateCryptoSend = (async (id, patch) => {
          if (id !== c.data.id || patch.state !== "SENT") return updateCryptoSend(id, patch);
          store.updateCryptoSend = updateCryptoSend;
          if (cut === "after") await updateCryptoSend(id, patch);
          throw new Error("Connection terminated unexpectedly");
        }) as typeof updateCryptoSend;
        const r = await post(`/crypto-sends/${c.data.id}/authorize`, { executionAssertion: await passkey.assert(c.data.safeExecution.challenge) });
        assert.equal(r.status, 500, `${cut}: ${JSON.stringify(r.data)}`);
        const s = (await store.findCryptoSend(c.data.id))!;
        assert.equal(s.state, cut === "after" ? "SENT" : "SUBMITTED", cut);
        assert.ok(s.userOpHash, `${cut}: the operation hash is kept`);
        if (cut === "before") {
          await settleUnconfirmedCryptoSends(async (h) => (h === s.userOpHash ? { success: true, txHash: "0xdef" } : null));
          assert.equal((await store.findCryptoSend(c.data.id))!.state, "SENT", "the sweep settles it from the receipt");
        }
      }
    } finally {
      store.updateCryptoSend = updateCryptoSend;
    }
  });

  await t("KYC is not the gate: a pending account sends, a segment without a balance does not", async () => {
    const u = (await store.findUser("u-cs"))!;
    await store.updateUser(u.id, { kycStatus: "pending" });
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE })).status, 201);
    await store.updateUser(u.id, { kycStatus: "approved", segment: { value: "BLOCKED_US" } as any });
    assert.equal((await create({ to: ALICE, confirmedAddress: ALICE })).status, 403);
    await store.updateUser(u.id, { segment: u.segment });
  });
} catch (err: any) {
  failed = true;
  console.error(`  FAIL ${err?.stack ?? err}`);
} finally {
  server.close();
}
if (failed) process.exit(1);
console.log(`\nCRYPTO SEND TEST PASSED — ${pass} checks`);
process.exit(0);
