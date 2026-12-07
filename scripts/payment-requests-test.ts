/**
 * Payment requests (pay links) — the builders offline, then the routes and the
 * crypto attribution against a real hardhat chain.
 *
 * What the chain half proves: a USDC transfer of exactly the quoted amount to
 * the payee's page address is read from the chain by the deposit poller,
 * attributed to the request by amount, and the request goes PAID while the
 * deposit settles as USDC (auto-convert off). A deposit nobody asked for is
 * left alone. Bank-side attribution runs against the store with the shapes
 * Monerium and our own transfers produce, since hardhat has no Monerium.
 *
 * Run: npm run paylinks:test
 */
// Must be first: pins the chain/keys before config.js reads the environment.
import "./_local-chain.js";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { hardhatNode } from "./_free-port.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Its own node on a port the OS assigns: a fixed one collides with a parallel run.
const chain = await hardhatNode(ROOT);
const RPC = chain.url;
process.env.TRANSF_RPC_URL = RPC;
process.env.MONERIUM_CLIENT_ID = "";
process.env.MONERIUM_CLIENT_SECRET = "";
process.env.MG_ANCHOR_DOMAIN = "";
const MID = 1.1379;
process.env.TRANSF_RATES_FIXED = JSON.stringify({ USD: MID, INR: 109.87, KES: 147.53 });
process.env.DEPLOY_EURUSD_RATE ||= String(Math.round(MID * 1e6));

// A Candide forwarding stub, for the pages whose deposit address is a
// forwarder. Configured before config.js reads the environment; it answers
// with the app's USDC once the chain half has deployed it.
const FORWARDER = `0x${"33".repeat(20)}` as `0x${string}`;
const candide = {
  up: true, usdc: "", calls: 0, active: true as unknown, address: "",
  /** While set, an activation's answer waits for it; `held` counts the ones waiting. */
  hold: undefined as Promise<void> | undefined, held: 0,
};
const candideStub = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    candide.calls++;
    const { id, method } = JSON.parse(raw);
    if (candide.hold && method === "account_activateForwardingAddress") {
      candide.held++;
      await candide.hold;
    }
    res.setHeader("content-type", "application/json");
    if (!candide.up) return res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { message: "stub: down" } }));
    const result =
      method === "forwarding_getRoutes"
        ? { routes: [{ sourceChainId: 31337, destinationChainId: 31337, tokens: [{ address: candide.usdc, symbol: "USDC", decimals: 6, destinationAddress: candide.usdc }] }] }
        : method === "forwarding_getAddress"
          ? { address: candide.address || FORWARDER }
          : { address: candide.address || FORWARDER, active: candide.active, expiresAt: Math.floor(Date.now() / 1000) + 30 * 86_400 };
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
});
await new Promise<void>((r) => candideStub.listen(0, "127.0.0.1", () => r()));
candideStub.unref();
process.env.CANDIDE_FORWARDING_RPC_URL = `http://127.0.0.1:${(candideStub.address() as any).port}`;
process.env.CANDIDE_FORWARDING_ACCOUNT_API_KEY = "test-key";
process.env.CANDIDE_FORWARDING_CUSTODIAL_WITHDRAWER = `0x${"ee".repeat(20)}`;
process.env.CANDIDE_FORWARDING_SOURCE_CHAIN_IDS = "31337";

const bin = (n: string) => path.join(ROOT, "node_modules/.bin", n);
const children: ChildProcess[] = [chain.child];
const bg = (cmd: string, args: string[]) => {
  const c = spawn(cmd, args, { cwd: ROOT, stdio: "ignore", env: process.env });
  children.push(c);
  return c;
};
async function waitRpc(timeout = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }) });
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("chain did not come up");
}

let passed = 0;
const check = (label: string, cond: boolean, detail = "") => {
  assert.ok(cond, `${label}${detail ? ` — ${detail}` : ""}`);
  passed++;
  console.log(`   ok  ${label}`);
};

// ---------------------------------------------------------------------------
console.log("1/4 builders, offline…");
const pr = await import("../services/api/src/payment-requests.js");
const { PAYMENT_REQUESTS } = await import("../services/api/src/config.js");

const now = new Date("2026-09-05T12:00:00.000Z");
const mkReq = (over: Partial<import("../services/api/src/payment-requests.js").PaymentRequest> = {}) => ({
  id: randomUUID(), code: pr.newRequestCode(), userId: "u1", handle: "miriam", currency: "EUR" as const,
  amountEur: 25, methods: ["crypto", "bank"] as ("crypto" | "bank")[], state: "OPEN" as const, cryptoQuotes: [], payments: [],
  source: { kind: "app" as const }, expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
  createdAt: now.toISOString(), updatedAt: now.toISOString(), ...over,
});
const mid = { usdPerEur: MID, provider: "test", asOf: now.toISOString() };

{
  const code = pr.newRequestCode();
  check("codes are 15 Crockford characters", /^[0-9A-HJKMNP-TV-Z]{15}$/.test(code), code);
  check("display groups them 5-5-5", /^.{5}-.{5}-.{5}$/.test(pr.displayCode(code)));
  check("look-alikes fold: o->0, i/l->1, u->v, hyphens and case dropped",
    pr.normaliseCode("abcde-fghlk-mnpqr") === "ABCDEFGH1KMNPQR" && pr.normaliseCode("0OIL1U") === "00111V");
  check("a memo carries the code however it was typed", pr.textCarriesCode(`Rechnung 4711 ${pr.displayCode(code).toLowerCase()} danke`, code));
  check("and a memo without it does not", !pr.textCarriesCode("Rechnung 4711", code));
}

{
  const user: any = { id: "u1", name: "Miriam Z", iban: "EE1234", paymentPage: { handle: "miriam", depositAddress: `0x${"11".repeat(20)}` } };
  const v = pr.validateCreate({ amountEur: 40, description: "  Invoice   14 " }, user, now);
  check("defaults: both methods, description whitespace folded, one-week expiry",
    v.methods.join() === "crypto,bank" && v.description === "Invoice 14" &&
      Date.parse(v.expiresAt) - now.getTime() === PAYMENT_REQUESTS.defaultTtlMs);
  assert.throws(() => pr.validateCreate({ amountEur: 1.005 }, user, now), /two decimals/);
  assert.throws(() => pr.validateCreate({ amountEur: -1 }, user, now), /positive/);
  check("amounts are cents, positive", true);
  const noIban: any = { ...user, iban: "" };
  assert.throws(() => pr.validateCreate({ methods: ["bank"] }, noIban, now), (e: any) => e.status === 409 && /IBAN/.test(e.message));
  check("a method the payee cannot offer is refused with what would add it", true);
  const open = pr.validateCreate({ amountEur: "" }, user, now);
  check("an empty amount means the payer chooses", open.amountEur === undefined);
}

let q25: import("../services/api/src/payment-requests.js").CryptoQuote;
{
  q25 = pr.quoteCrypto(25, mid, [], now);
  const expected = Math.ceil(2500 * MID * 1.005 * 10_000) / 1e6;
  check(`€25 quotes ${expected} USDC: live mid plus the stated 50bps allowance, rounded up`, q25.amountUsdc === expected, `${q25.amountUsdc}`);
  check("the quote records the mid, its provider and the allowance", q25.rate === MID && q25.rateProvider === "test" && q25.allowanceBps === 50);
  const q2 = pr.quoteCrypto(25, mid, [q25.amountUsdc], now);
  check("a colliding amount is nudged by one micro-unit so two links stay distinct",
    Math.round((q2.amountUsdc - q25.amountUsdc) * 1e6) === 1, `${q2.amountUsdc}`);
  check("the payment URI carries the amount in base units",
    pr.requestPaymentUri({ address: `0x${"aa".repeat(20)}`, decimals: 6 }, 31337, `0x${"bb".repeat(20)}`, q25.amountUsdc)
      .endsWith(`&uint256=${Math.round(q25.amountUsdc * 1e6)}`));
}

{
  const later = (min: number) => new Date(now.getTime() + min * 60_000).toISOString();
  const rA = mkReq({ cryptoQuotes: [q25] });
  const dep = (amountUsdc: number, at = later(5)) => ({ token: "USDC" as const, amountUsdc, detectedAt: at, receipt: undefined });
  check("an exact amount matches in full", pr.matchDepositToRequests(dep(q25.amountUsdc), [rA])?.kind === "full");
  check("a hair under (within tolerance) still settles in full", pr.matchDepositToRequests(dep(q25.amountUsdc * 0.997), [rA])?.kind === "full");
  check("a little more than asked is an over-payment, still attributed", pr.matchDepositToRequests(dep(q25.amountUsdc + 1), [rA])?.kind === "over");
  check("double the amount is not this payment — it would swallow someone else's", pr.matchDepositToRequests(dep(q25.amountUsdc * 2), [rA]) === undefined);
  const q100 = pr.quoteCrypto(100, mid, [], now);
  const rBig = mkReq({ amountEur: 100, cryptoQuotes: [q100] });
  check("a deposit between two quotes is the short payment of the larger request, not an over-payment of the smaller",
    pr.matchDepositToRequests(dep(q100.amountUsdc * 0.6), [rA, rBig])?.request.id === rBig.id);
  check("half the amount is a partial payment", pr.matchDepositToRequests(dep(q25.amountUsdc / 2), [rA])?.kind === "partial");
  check("a tenth of the amount is not this payment at all", pr.matchDepositToRequests(dep(q25.amountUsdc * 0.1), [rA]) === undefined);
  check("a quote issued after the money arrived cannot be what the payer saw",
    pr.matchDepositToRequests(dep(q25.amountUsdc, new Date(now.getTime() - 60 * 60_000).toISOString()), [rA]) === undefined);
  check("with no receipt, the block's time decides, not when the poller saw it",
    pr.matchDepositToRequests({ ...dep(q25.amountUsdc, later(120)), arrivedAt: new Date(now.getTime() - 60 * 60_000).toISOString() }, [rA]) === undefined);
  const q26 = pr.quoteCrypto(26, mid, [], now);
  const rB = mkReq({ amountEur: 26, cryptoQuotes: [q26] });
  check("between two open requests the closest quoted amount wins",
    pr.matchDepositToRequests(dep(q26.amountUsdc), [rA, rB])?.request.id === rB.id);
  const rClosed = mkReq({ cryptoQuotes: [q25], state: "PAID" });
  check("a request that is not open is never a candidate", pr.matchDepositToRequests(dep(q25.amountUsdc), [rClosed]) === undefined);
  check("an EURe transfer is not a crypto payment of a USDC quote", pr.matchDepositToRequests({ ...dep(25), token: "EURE" }, [rA]) === undefined);
}

{
  const r = mkReq();
  const order = (memo: string, over: any = {}) => ({
    id: "ord-1", kind: "issue", amount: "25", address: `0x${"AB".repeat(20)}`, memo,
    meta: { state: "processed", processedAt: now.toISOString() },
    counterpart: { details: { firstName: "Alex", lastName: "Payer" } }, ...over,
  });
  const p = pr.matchMoneriumOrder(order(`invoice 14 ${pr.displayCode(r.code).toLowerCase()}`), r, `0x${"ab".repeat(20)}`);
  check("a processed Monerium issue order whose memo carries the code pays the request",
    p?.method === "bank" && p.amountEur === 25 && p.payerName === "Alex Payer" && p.settledAsset === "EURE", JSON.stringify(p));
  check("the amount is the order's, not the request's", pr.matchMoneriumOrder(order(r.code, { amount: "10" }), r, `0x${"ab".repeat(20)}`)?.kind === "partial");
  check("an order on someone else's address is ignored", pr.matchMoneriumOrder(order(r.code), r, `0x${"cd".repeat(20)}`) === undefined);
  check("a pending order is not money yet", pr.matchMoneriumOrder(order(r.code, { meta: { state: "pending" } }), r, `0x${"ab".repeat(20)}`) === undefined);
  check("a redeem is never a payment in", pr.matchMoneriumOrder(order(r.code, { kind: "redeem" }), r, `0x${"ab".repeat(20)}`) === undefined);

  const t: any = { id: "t-1", rail: "sepa", state: "PAID", recipientIban: "ee 12 34", reference: `${pr.displayCode(r.code)} thanks`, sendEur: 25.99, receiveEur: 25, updatedAt: now.toISOString() };
  const tp = pr.matchTransfer(t, r, "EE1234");
  check("our own PAID SEPA payout with the code as reference pays it", tp?.amountEur === 25 && tp.ref === "transfer:t-1");
  check("a payout to a different IBAN does not", pr.matchTransfer(t, r, "EE9999") === undefined);
  check("a payout still in flight does not", pr.matchTransfer({ ...t, state: "DEBITED" }, r, "EE1234") === undefined);

  let state = pr.applyPayment(r, tp!, now);
  check("a full payment marks the request PAID", state.added && state.request.state === "PAID" && Boolean(state.request.paidAt));
  const again = pr.applyPayment(state.request, tp!, now);
  check("the same ref is not booked twice", !again.added && again.request.payments.length === 1);
  const twin = pr.applyPayment(state.request, p!, now);
  check("the Monerium order for our own payout is the same money, merged onto one row with the payer's name",
    !twin.added && state.request.payments.length === 1 && state.request.payments[0].payerName === "Alex Payer" && state.request.payments[0].orderId === "ord-1");
  const rOpen = mkReq({ amountEur: undefined });
  const s2 = pr.applyPayment(rOpen, { ...tp!, ref: "x" }, now);
  check("an open-amount link stays OPEN and accumulates", s2.request.state === "OPEN" && pr.paidEur(s2.request) === 25);
  const rPart = mkReq({ amountEur: 50 });
  const s3 = pr.applyPayment(rPart, { ...tp!, ref: "a", transferId: "t-a", amountEur: 30, kind: "partial" }, now);
  const s4 = pr.applyPayment(s3.request, { ...tp!, ref: "b", transferId: "t-b", amountEur: 20, kind: "full" }, now);
  check("two partial payments that add up close the request", s3.request.state === "OPEN" && s4.request.state === "PAID");
  const rHundred = mkReq({ amountEur: 100 });
  const oA = pr.matchMoneriumOrder(order(rHundred.code, { id: "ord-A", amount: "50" }), rHundred, `0x${"ab".repeat(20)}`)!;
  const s5 = pr.applyPayment(rHundred, oA, now);
  const oB = pr.matchMoneriumOrder(order(rHundred.code, { id: "ord-B", amount: "50" }), s5.request, `0x${"ab".repeat(20)}`)!;
  const s6 = pr.applyPayment(s5.request, oB, now);
  check("two bank payments of the same amount on the same day are two payments, not twins",
    s6.added && s6.request.payments.length === 2 && s6.request.state === "PAID" && pr.paidEur(s6.request) === 100);
  const s7 = pr.applyPayment(s2.request, { ...tp!, ref: "y", transferId: "t-2" }, now);
  check("two of our own equal transfers are two payments", s7.added && pr.paidEur(s7.request) === 50);
  const orderFirst = pr.applyPayment(pr.applyPayment(mkReq(), p!, now).request, tp!, now);
  check("our transfer arriving after its own Monerium order still merges onto that row",
    !orderFirst.added && orderFirst.request.payments.length === 1 &&
      orderFirst.request.payments[0].orderId === "ord-1" && orderFirst.request.payments[0].transferId === "t-1");
  const reOrder = pr.applyPayment(twin.request, p!, now);
  const reTransfer = pr.applyPayment(orderFirst.request, tp!, now);
  check("the poller re-seeing either half of a merged payment books nothing twice",
    !reOrder.added && pr.paidEur(reOrder.request) === 25 && !reTransfer.added && pr.paidEur(reTransfer.request) === 25);
  check("an OPEN request past its date reads as EXPIRED without a write",
    pr.effectiveState(mkReq({ expiresAt: new Date(now.getTime() - 1).toISOString() }), now) === "EXPIRED" &&
      pr.effectiveState(mkReq(), now) === "OPEN");
}

{
  const user: any = {
    id: "user-secret-id", name: "Miriam Zoldenburg", email: "miriam@example.com", iban: "EE123456789012345678", country: "DE",
    ibanBic: { iban: "EE12 3456 7890 1234 5678", bic: "FAKEFK01", checkedAt: "2026-10-01T00:00:00.000Z" },
    kycStatus: "approved", address: `0x${"aa".repeat(20)}`, authorizerAddress: `0x${"cc".repeat(20)}`,
    paymentPage: { handle: "miriam", displayName: "Miriam Z", depositAddress: `0x${"dd".repeat(20)}`, recipientAddress: `0x${"aa".repeat(20)}`,
      forwarder: { custodialWithdrawer: `0x${"ee".repeat(20)}` }, settlementAsset: "EURE", autoConvert: false },
    monerium: { accessTokenEnc: "tokentoken" },
  };
  const ctx = { chainId: 31337, token: { symbol: "USDC", address: `0x${"11".repeat(20)}` as `0x${string}`, decimals: 6 }, baseUrl: "https://zoldhq.com", now, cryptoLive: true };
  const cryptoOnly = pr.publicPaymentRequest(mkReq({ methods: ["crypto"], cryptoQuotes: [q25] }), user, { ...ctx, quote: q25 });
  const s = JSON.stringify(cryptoOnly);
  for (const secret of ["miriam@example.com", "user-secret-id", "EE123456789012345678", "Miriam Zoldenburg", user.authorizerAddress, user.paymentPage.recipientAddress, user.paymentPage.forwarder.custodialWithdrawer, "tokentoken", "approved"]) {
    assert.ok(!s.includes(secret), `leaked ${secret} in ${s}`);
  }
  check("a crypto-only link leaks nothing: no email, id, IBAN, legal name, keys or KYC state", true);
  check("it carries the quoted amount, the page address and the URI", cryptoOnly.methods.crypto?.amountUsdc === q25.amountUsdc && cryptoOnly.methods.crypto?.address === user.paymentPage.depositAddress && cryptoOnly.methods.crypto?.uri.includes("uint256"));
  const withBank = pr.publicPaymentRequest(mkReq(), user, ctx);
  check("a link offering bank transfer names the IBAN, the holder and the code as reference — a SEPA transfer needs all three",
    withBank.methods.bank?.iban === user.iban && withBank.methods.bank?.holder === "Miriam Zoldenburg" && withBank.methods.bank?.reference === pr.displayCode(withBank.code.replace(/-/g, "")) && withBank.methods.bank?.bic === "FAKEFK01");
  check("the BIC is the one Monerium reported for this IBAN, and absent when none was",
    pr.publicPaymentRequest(mkReq(), { ...user, ibanBic: undefined }, ctx).methods.bank?.bic === undefined &&
    pr.publicPaymentRequest(mkReq(), { ...user, ibanBic: { ...user.ibanBic, iban: "EE00OTHER" } }, ctx).methods.bank?.bic === undefined);
  check("a lapsed forwarder leaves the crypto method out rather than show its address",
    pr.publicPaymentRequest(mkReq(), user, { ...ctx, cryptoLive: false }).methods.crypto === undefined);
  const { cryptoLive: _live, ...unasked } = ctx;
  check("a caller that did not say whether the address is live gets no address",
    pr.publicPaymentRequest(mkReq(), user, unasked as any).methods.crypto === undefined);
  check("but still no email or id", !JSON.stringify(withBank).includes("miriam@example.com") && !JSON.stringify(withBank).includes("user-secret-id"));
  check("without a live quote the crypto method is offered with no amount, not a made-up one", withBank.methods.crypto !== undefined && withBank.methods.crypto?.amountUsdc === undefined);
}

{
  const inv = await import("../services/api/src/domain/invoices.js");
  const dep: any = {
    id: "dep-1", token: "USDC", txHash: "0xfeed", amountUsdc: 1000, holding: "converted", settledAt: now.toISOString(),
    settlementAsset: "EURE", creditedEur: 872.5, realisedGainEur: -6.31, provider: "lifi",
    rate: 1.1461, midRate: 1.1379, detectedAt: now.toISOString(),
    receipt: { amountEur: 878.81, rate: 1.1379, rateProvider: "open.er-api.com", rateAsOf: "2026-09-10", ratedAt: now.toISOString(), blockTimestamp: now.toISOString() },
    txs: [{ step: "safe.swap(usdc->eure)", hash: "0xswap" }],
  };
  const c = inv.buildCryptoSettlement(dep) as any;
  check("a crypto settlement carries the wallet tx, the euro value at receipt and the rate's source",
    c.receiptTxHash === "0xfeed" && c.receiptAmountEur === 878.81 && c.receiptRateProvider === "open.er-api.com" && c.receiptRateAsOf === "2026-09-10");
  check("and the conversion carries its venue, its rate, the mid it was checked against and the swap tx",
    c.conversion.venue === "lifi" && c.conversion.rate === 1.1461 && c.conversion.midRate === 1.1379 && c.conversion.txHash === "0xswap");
  // 1000 USDC is 878.81 EUR at the mid and 872.52 at the venue's 1.1461, so the
  // venue kept 6.29 — signed as a cost, and NOT the 6.31 that receipt-minus-
  // credit would have reported, because that also contains market movement.
  check("the spread is measured against the mid and signed as a cost, not inferred from receipt-minus-credit",
    c.conversion.spreadEur === 6.29, `${c.conversion.spreadEur}`);
  check("the invoice is paid at the receipt value, not the conversion proceeds — the gain sits beside it",
    c.amountEur === 878.81 && c.conversion.creditedEur === 872.5 && c.realisedGainEur === -6.31, JSON.stringify(c));
  check("with no receipt value, the measured proceeds stand in",
    (inv.buildCryptoSettlement({ ...dep, receipt: undefined }) as any).amountEur === 872.5);
  const held = inv.buildCryptoSettlement({ ...dep, holding: "held", settlementAsset: "USDC", creditedEur: undefined, realisedGainEur: undefined }) as any;
  check("an asset still held has a receipt and NO conversion block — that is the true position, not a half-filled row",
    held.conversion === undefined && held.realisedGainEur === undefined && held.receiptAmountEur === 878.81 && held.amountEur === 878.81);

  const order = { id: "ord-9", kind: "issue", amount: "878.81", memo: "Rechnung RE-2026-0042 danke",
    meta: { state: "processed", processedAt: now.toISOString() },
    counterpart: { details: { firstName: "Ada", lastName: "Payer" }, identifier: { iban: "DE02120300000000202051" } } };
  const b = inv.buildBankSettlement(order as any, "invoice-number");
  check("a bank settlement carries the counterparty, their IBAN, the memo and how it was matched",
    b.method === "bank" && b.counterpartyName === "Ada Payer" && b.counterpartyIban === "DE02120300000000202051" &&
      b.memo === "Rechnung RE-2026-0042 danke" && b.matchedOn === "invoice-number" && b.amountEur === 878.81);
  const mk = (number: string) => ({ issued: { number } }) as any;
  check("a credit naming the invoice number matches it", inv.orderNamesInvoice(order as any, mk("RE-2026-0042")));
  check("punctuation and case do not stop it", inv.orderNamesInvoice({ ...order, memo: "re 2026 0042" } as any, mk("RE-2026-0042")));
  check("a short number is NEVER matched — booking a stranger's money against a customer's invoice is worse than missing one",
    !inv.orderNamesInvoice({ ...order, memo: "invoice 14 paid" } as any, mk("14")));
  check("and an unrelated memo does not match", !inv.orderNamesInvoice({ ...order, memo: "Miete September" } as any, mk("RE-2026-0042")));
  check("a longer number is not a match for its own prefix — INV-1000's payment must not close INV-100",
    !inv.orderNamesInvoice({ ...order, memo: "Invoice INV-1000" } as any, mk("INV-100")));
  check("nor the other way round once a series outgrows its padding",
    !inv.orderNamesInvoice({ ...order, memo: "RE-2026-10000" } as any, mk("RE-2026-1000")));
  check("a number glued to other letters is not a match either",
    !inv.orderNamesInvoice({ ...order, memo: "XRE20260042" } as any, mk("RE-2026-0042")));
  check("but the number at the very start or end of the memo still is",
    inv.orderNamesInvoice({ ...order, memo: "RE-2026-0042" } as any, mk("RE-2026-0042")) &&
      inv.orderNamesInvoice({ ...order, memo: "Zahlung RE2026 0042." } as any, mk("RE-2026-0042")));

  const twice = inv.withSettlement(inv.withSettlement([], b), b);
  check("one payment can never appear twice, however often the poller re-sees it", twice.length === 1);
  check("but an invoice settled by two different payments keeps both",
    inv.withSettlement([b], { ...b, ref: "monerium:ord-10", orderId: "ord-10" }).length === 2);
}

// ---------------------------------------------------------------------------
console.log("2/4 chain + routes…");
try {
  await waitRpc();
  const dep = spawnSync(process.execPath, [bin("tsx"), "scripts/deploy.ts"], { cwd: ROOT, stdio: "inherit", env: process.env });
  assert.equal(dep.status, 0, "deploy failed");

  const { initStore, store } = await import("../services/api/src/store.js");
  const { abis, addrs, deployerWallet, writeAndWait } = await import("../services/api/src/chain.js");
  const { pollCryptoDepositsOnce } = await import("../services/api/src/adapters/crypto-deposits.js");
  const routes = await import("../services/api/src/routes/payment-requests.js");
  await initStore();

  const owner = `0x${randomBytes(20).toString("hex")}` as `0x${string}`;
  const nowIso = new Date().toISOString();
  const miriam: any = {
    id: randomUUID(), name: "Miriam Zoldenburg", email: "miriam@example.com", country: "DE", address: owner, iban: "EE382200221020145685",
    kycStatus: "approved",
    passkey: { credentialId: "cred-m", publicKey: { x: "0x1", y: "0x2" } },
    passkeySafe: { status: "active", address: owner },
    paymentPage: {
      handle: "miriam", depositAddress: owner, recipientAddress: owner,
      forwarder: { provider: "local-safe", recipient: owner, destinationChainId: 31337, sourceChainIds: [31337], custodialWithdrawer: owner, active: true, activatedAt: nowIso },
      settlementAsset: "EURE", autoConvert: false, createdAt: nowIso, updatedAt: nowIso,
    },
    createdAt: nowIso,
  };
  await store.addUser(miriam);

  const { sendAfterCommit } = await import("../services/api/src/http/send-after-commit.js");
  const app = express().use(sendAfterCommit);
  app.use(express.json());
  app.use("/api", routes.createPaymentRequestRouter(async (req, res, userId) => {
    if (req.header("x-user") === userId) return { userId };
    res.status(403).json({ error: "forbidden" });
    return undefined;
  }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const API = `http://127.0.0.1:${(server.address() as any).port}`;
  const call = async (method: string, p: string, body?: unknown, asUser?: string) => {
    const res = await fetch(`${API}${p}`, {
      method, headers: { "content-type": "application/json", ...(asUser ? { "x-user": asUser } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };

  const created = await call("POST", `/api/users/${miriam.id}/payment-requests`, { amountEur: 25, description: "Invoice 14" }, miriam.id);
  check("POST creates a link with both methods and a fresh quote", created.status === 201 && created.body.methods.join() === "crypto,bank" && created.body.latestQuote?.amountUsdc === q25.amountUsdc, JSON.stringify(created.body));
  check("the URL is /pay/<handle>/<code>", new RegExp(`/pay/miriam/[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}$`).test(created.body.url), created.body.url);
  const code = created.body.code as string;
  check("someone else's session cannot create for this account", (await call("POST", `/api/users/${miriam.id}/payment-requests`, { amountEur: 1 }, "stranger")).status === 403);

  const pub = await call("GET", `/api/pay/miriam/${code.toLowerCase()}`);
  check("the public page resolves the code case-insensitively", pub.status === 200 && pub.body.code === code);
  check("it shows the quoted USDC, the IBAN, the holder and the reference", pub.body.methods.crypto.amountUsdc === q25.amountUsdc && pub.body.methods.bank.iban === miriam.iban && pub.body.methods.bank.holder === "Miriam Zoldenburg" && pub.body.methods.bank.reference === code);
  const leak = JSON.stringify(pub.body);
  check("and no email, user id or KYC state", !leak.includes("miriam@example.com") && !leak.includes(miriam.id) && !leak.includes("approved"));
  check("the code under someone else's handle is a 404", (await call("GET", `/api/pay/someone/${code}`)).status === 404);
  check("a link under the payee's own page shows the page's QR, with no code in it", pub.body.methods.crypto.qrUrl.endsWith("/api/pay/miriam/qr.svg"), pub.body.methods.crypto.qrUrl);
  const qr = await fetch(`${API}/api/pay/miriam/${code}/qr.svg`);
  check("the link's own QR route serves the deposit address as an SVG", qr.status === 200 && (qr.headers.get("content-type") || "").includes("svg") && (await qr.text()).includes("<svg"));
  check("the QR under someone else's handle is a 404", (await fetch(`${API}/api/pay/someone/${code}/qr.svg`)).status === 404);
  const sepaQr = await fetch(`${API}/api/pay/miriam/${code}/sepa-qr.svg`);
  check("the link's bank QR route serves an SVG", sepaQr.status === 200 && (sepaQr.headers.get("content-type") || "").includes("svg") && (await sepaQr.text()).includes("<svg"));
  check("the bank QR under someone else's handle is a 404", (await fetch(`${API}/api/pay/someone/${code}/sepa-qr.svg`)).status === 404);
  check("a malformed code is a 404, not an error", (await call("GET", `/api/pay/miriam/not-a-code`)).status === 404);
  {
    // A handle released and claimed again. POST /users/:id/handle frees the
    // old handle by writing the new one to paymentPage.handle; so do these.
    const pageFor = (handle: string, address: `0x${string}`) => ({ ...miriam.paymentPage, handle, depositAddress: address, recipientAddress: address });
    const aAddr = `0x${randomBytes(20).toString("hex")}` as `0x${string}`;
    const bAddr = `0x${randomBytes(20).toString("hex")}` as `0x${string}`;
    const amira: any = { ...miriam, passkey: { ...miriam.passkey, credentialId: "cred-a" }, id: randomUUID(), name: "Amira A", email: "amira@example.com", address: aAddr, passkeySafe: { status: "active", address: aAddr }, paymentPage: pageFor("acme-test", aAddr) };
    await store.addUser(amira);
    const minted = await call("POST", `/api/users/${amira.id}/payment-requests`, { amountEur: 40 }, amira.id);
    await store.updateUser(amira.id, { paymentPage: pageFor("a-other", aAddr) });
    check("a link minted under a handle its payee gave up still opens while nobody holds it", (await call("GET", `/api/pay/acme-test/${minted.body.code}`)).status === 200);
    const bruno: any = { ...miriam, passkey: { ...miriam.passkey, credentialId: "cred-b" }, id: randomUUID(), name: "Bruno B", email: "bruno@example.com", address: bAddr, passkeySafe: { status: "active", address: bAddr }, paymentPage: pageFor("acme-test", bAddr) };
    await store.addUser(bruno);
    const squatted = await call("GET", `/api/pay/acme-test/${minted.body.code}`);
    check("once another user claims that handle, the old payee's link under it is a 404", squatted.status === 404, `${squatted.status} ${JSON.stringify(squatted.body).slice(0, 200)}`);
    check("and its QR under that handle too", (await fetch(`${API}/api/pay/acme-test/${minted.body.code}/qr.svg`)).status === 404);
    check("the payee's current handle still opens it", (await call("GET", `/api/pay/a-other/${minted.body.code}`)).status === 200);
    const current = await call("GET", `/api/pay/a-other/${minted.body.code}`);
    check("and that page names the payee's handle, not the one another user now holds", current.body.handle === "a-other" && !JSON.stringify(current.body).includes("acme-test"), JSON.stringify(current.body).slice(0, 300));
    check("and its QR is the payee's own page's", current.body.methods.crypto.qrUrl.endsWith("/api/pay/a-other/qr.svg"), current.body.methods.crypto.qrUrl);
  }

  console.log("3/4 a USDC deposit of the quoted amount pays it…");
  const mintUsdc = (to: `0x${string}`, amountUsdc: number) =>
    writeAndWait(deployerWallet!, { address: addrs().usdc, abi: abis.MockToken, functionName: "mint", args: [to, BigInt(Math.round(amountUsdc * 1e6))] });
  await pollCryptoDepositsOnce(); // establishes the cursor
  await mintUsdc(owner, q25.amountUsdc);
  const n = await pollCryptoDepositsOnce();
  check("the poller saw the deposit (the page is watched while a link is open, auto-convert or not)", n === 1, `${n}`);
  const r1 = (await store.findPaymentRequest(created.body.id))!;
  const d1 = (await store.list("cryptoDeposits")).find((d) => d.paymentRequestId === r1.id);
  check("the deposit is attributed to the request by amount", Boolean(d1), JSON.stringify(await store.list("cryptoDeposits")));
  check("the request is PAID with one full crypto payment", r1.state === "PAID" && r1.payments.length === 1 && r1.payments[0].kind === "full" && r1.payments[0].amountUsdc === q25.amountUsdc, JSON.stringify(r1.payments));
  check("auto-convert is off, so the deposit settles on arrival and is held as USDC, convertible any time",
    Boolean(d1!.settledAt) && d1!.holding === "held" && d1!.settlementAsset === "USDC" && d1!.creditedUsdc === q25.amountUsdc && r1.payments[0].settledAsset === "USDC",
    `${d1!.holding} ${d1!.reason ?? ""}`);
  const pubPaid = await call("GET", `/api/pay/miriam/${code}`);
  check("the public page now reads PAID and lists the payment", pubPaid.body.state === "PAID" && pubPaid.body.payments[0].amountUsdc === q25.amountUsdc);
  check("a paid link cannot be cancelled", (await call("POST", `/api/users/${miriam.id}/payment-requests/${r1.id}/cancel`, {}, miriam.id)).status === 409);

  await mintUsdc(owner, 3.21);
  await pollCryptoDepositsOnce();
  const stray = (await store.list("cryptoDeposits")).find((d) => d.amountUsdc === 3.21)!;
  check("money nobody asked for is recorded as an ordinary deposit, attributed to no link", stray && !stray.paymentRequestId && (await store.findPaymentRequest(r1.id))!.payments.length === 1);

  // ── a link raised FOR an invoice carries it all the way to the settlement ──
  // The two events of a crypto-settled euro invoice (an asset acquired at its
  // euro value on receipt, then disposed of) are only auditable if the deposit
  // knows which invoice it paid, without a human linking it by hand.
  const orgId = randomUUID();
  await store.addOrganisation({
    id: orgId, type: "personal", name: "Miriam Zoldenburg", plan: "starter",
    reporting: { currency: "EUR", timeZone: "Europe/Berlin", costBasisMethod: "fifo" },
    verifications: {}, createdAt: nowIso, updatedAt: nowIso,
  } as any);
  await store.addMember({
    id: randomUUID(), orgId, userId: miriam.id, email: miriam.email, role: "owner",
    status: "active", createdAt: nowIso, updatedAt: nowIso,
  } as any);
  // Her personal org's EUR account IS her Safe — what the store migration writes.
  await store.addAccount({
    id: `acc_${randomUUID()}`, orgId, currency: "EUR", label: "EUR account", status: "active",
    provider: "monerium", identifier: {}, address: owner, backingUserId: miriam.id,
    createdAt: nowIso, updatedAt: nowIso,
  } as any);
  // One issued number per invoice: the store refuses a second (invoices_org_number).
  let issuedSeq = 0;
  const issuedSnapshot = (grossCents: number, over: any = {}) => ({
    number: `RE-2026-${String(++issuedSeq).padStart(4, "0")}`, issueDate: nowIso.slice(0, 10),
    issuer: { name: "Miriam Zoldenburg" }, recipient: { name: "A Customer" },
    vatTreatment: { kind: "exempt", reason: "kleinunternehmer" },
    netCents: grossCents, vatCents: 0, grossCents,
    buckets: [{ rate: 0, netCents: grossCents, vatCents: 0 }],
    currency: "EUR", ...over,
  });
  const mkInvoice = async (over: any = {}, issued: any = issuedSnapshot(2500)) => {
    const id = `inv_${randomUUID()}`;
    await store.addInvoice({
      id, orgId, direction: "outgoing", state: "SUBMITTED", linkTokenHash: randomBytes(16).toString("hex"),
      lines: [{ description: "Design work", quantity: "1", unitPrice: "25.00", amount: "25.00" }],
      currency: "EUR", total: "25.00", createdByMemberId: "m", createdAt: nowIso, updatedAt: nowIso,
      issued, ...over,
    } as any);
    return id;
  };

  const theirs = await mkInvoice();
  const incoming = await mkInvoice({ direction: "incoming" });
  const settledAlready = await mkInvoice({ state: "PAID" });
  const otherOrg = await mkInvoice({ orgId: randomUUID() });

  const bad = async (invoiceId: string) =>
    (await call("POST", `/api/users/${miriam.id}/payment-requests`, { amountEur: 25, methods: ["crypto"], invoiceId }, miriam.id)).status;
  check("a link cannot collect for an invoice from a supplier — that is a bill, paid from a draft", (await bad(incoming)) === 409);
  check("nor for an invoice that is already settled — two live ways to pay one invoice is how it gets paid twice", (await bad(settledAlready)) === 409);
  check("nor for another organisation's invoice", (await bad(otherOrg)) === 403);
  check("nor for an invoice that does not exist", (await bad(`inv_${randomUUID()}`)) === 404);

  const forInvoice = await call("POST", `/api/users/${miriam.id}/payment-requests`, { amountEur: 25, methods: ["crypto"], invoiceId: theirs }, miriam.id);
  check("a link raised for an invoice the org issued is created and carries it", forInvoice.status === 201 && forInvoice.body.invoiceId === theirs, JSON.stringify(forInvoice.body));
  check("a crypto-only link has no bank QR", (await fetch(`${API}/api/pay/miriam/${forInvoice.body.code}/sepa-qr.svg`)).status === 404);
  const qInv = forInvoice.body.latestQuote.amountUsdc as number;
  await mintUsdc(owner, qInv);
  await pollCryptoDepositsOnce();
  const dInv = (await store.list("cryptoDeposits")).find((d) => d.paymentRequestId === forInvoice.body.id)!;
  check("the invoice rides onto the deposit on attribution — nobody linked it by hand", dInv?.invoiceId === theirs, JSON.stringify({ id: dInv?.id, invoiceId: dInv?.invoiceId }));
  // An invoice written in dollars is still collected in euro, at the rate frozen
  // on the document — and the crypto quote follows from that euro figure.
  const inUsd = await mkInvoice({ currency: "USD", total: "1000.00" }, issuedSnapshot(100_000, {
    currency: "USD",
    conversion: { from: "USD", to: "EUR", rate: 1.1379, rateProvider: "test", rateAsOf: "2026-09-10",
      netCents: 87_881, vatCents: 0, grossCents: 87_881, buckets: [{ rate: 0, netCents: 87_881, vatCents: 0 }] },
  }));
  const wrongAmount = await call("POST", `/api/users/${miriam.id}/payment-requests`, { amountEur: 1000, methods: ["crypto"], invoiceId: inUsd }, miriam.id);
  check("a link cannot collect a different amount than the invoice says — €10 against a €1,000 invoice would mark it paid in full",
    wrongAmount.status === 409 && /878\.81/.test(wrongAmount.body.error ?? ""), JSON.stringify(wrongAmount.body));
  const usdLink = await call("POST", `/api/users/${miriam.id}/payment-requests`, { methods: ["crypto"], invoiceId: inUsd }, miriam.id);
  check("a USD invoice is collected as the euro amount frozen on it, not its face value",
    usdLink.status === 201 && usdLink.body.amountEur === 878.81, JSON.stringify(usdLink.body));
  check("and the crypto quote follows from that euro figure, so a dollar invoice is payable in USDC",
    usdLink.body.latestQuote?.amountUsdc > 1000 && usdLink.body.latestQuote.amountUsdc < 1010, JSON.stringify(usdLink.body.latestQuote));

  const invAfter = (await store.findInvoice(theirs))!;
  const st0 = (invAfter.settlements ?? [])[0];
  const st = st0?.method === "bank" || st0?.method === "wallet-receipt" ? undefined : st0;
  check("and the settlement is recorded even though auto-convert is off, because acquiring the asset is itself the event the books need",
    Boolean(st) && st!.depositId === dInv.id && st!.receivedAsset === "USDC" && st!.receivedAmount === qInv, JSON.stringify(invAfter.settlements));
  check("it carries the wallet transaction and the euro value at receipt, with the rate and whose feed it came from",
    st!.receiptTxHash === dInv.txHash && st!.receiptAmountEur === dInv.receipt?.amountEur &&
      st!.receiptRate === dInv.receipt?.rate && st!.receiptRateProvider === dInv.receipt?.rateProvider &&
      st!.receiptRateAsOf === dInv.receipt?.rateAsOf, JSON.stringify(st));
  check("with no conversion block and no realised gain — absent, not zero, because nothing has been disposed of yet",
    st!.conversion === undefined && st!.realisedGainEur === undefined);
  check("the invoice is PAID on arrival, before any conversion — the client paid when the money landed",
    (await store.findInvoice(theirs))!.state === "PAID" && st!.amountEur === dInv.receipt?.amountEur,
    JSON.stringify({ state: (await store.findInvoice(theirs))!.state, amountEur: st!.amountEur, receipt: dInv.receipt }));

  // Converting the held USDC later rewrites the same settlement row; it never
  // settles the invoice a second time. The swap itself needs a bundler, so the
  // EURe it would deliver is minted into the Safe and the settle step reads
  // that mint's logs, as crypto-deposit:test does.
  {
    const { settleConvertedDeposit, depositConversionBlocker, unconvertedUnits } = await import("../services/api/src/adapters/crypto-deposits.js");
    const { accountBalances, eur, usd } = await import("../services/api/src/chain.js");
    const rate = BigInt(Math.round(MID * 1e6));

    // What a swap took is read from its own Transfer logs: USDC out of the
    // Safe, less any paid to the paymaster as gas.
    {
      const { usdcSwappedIn } = await import("../services/api/src/adapters/crypto-deposits.js");
      const me = deployerWallet!.account.address;
      const venue = `0x${"7e".repeat(20)}` as `0x${string}`;
      const paymasterAddr = `0x${"9a".repeat(20)}` as `0x${string}`;
      await writeAndWait(deployerWallet!, { address: addrs().usdc, abi: abis.MockToken, functionName: "mint", args: [me, 10_000_000n] });
      const toVenue = await writeAndWait(deployerWallet!, { address: addrs().usdc, abi: abis.MockToken, functionName: "transfer", args: [venue, 3_250_000n] });
      const toPaymaster = await writeAndWait(deployerWallet!, { address: addrs().usdc, abi: abis.MockToken, functionName: "transfer", args: [paymasterAddr, 400_000n] });
      check("the USDC a swap took is measured from its logs, gas to the paymaster excluded, someone else's transfer not counted",
        (await usdcSwappedIn(toVenue, undefined, me, paymasterAddr)) === 3_250_000n &&
          (await usdcSwappedIn(toPaymaster, undefined, me, paymasterAddr)) === 0n &&
          (await usdcSwappedIn(toVenue, undefined, owner, null)) === 0n &&
          (await usdcSwappedIn(undefined, undefined, me, null)) === undefined);
    }

    // A partial fill first: the swap takes half. The rest stays held and
    // convertible; the invoice is not rewritten until it is all converted.
    const half = BigInt(dInv.amountUnits) / 2n;
    const firstBefore = eur.toWei((await accountBalances(owner)).safeBalanceEur);
    const firstOut = 12;
    const firstTx = await writeAndWait(deployerWallet!, { address: addrs().eure, abi: abis.MockToken, functionName: "mint", args: [owner, eur.toWei(firstOut)] });
    const part = await settleConvertedDeposit((await store.list("cryptoDeposits")).find((d) => d.id === dInv.id)!, miriam,
      { provider: "dex", rate, minOut: eur.toWei(11) }, firstBefore, [{ step: "safe.swap(usdc->eure)", hash: firstTx }],
      { txHash: firstTx, amountInUnits: half.toString() });
    const rest = BigInt(dInv.amountUnits) - half;
    check("a partial fill stays held for the rest, with that fill kept as a partial",
      part.holding === "held" && part.partials?.length === 1 && part.partials[0].creditedEur === firstOut &&
        unconvertedUnits(part) === rest && part.creditedUsdc === usd.fromUnits(rest), JSON.stringify(part));
    check("what a partial fill leaves can still be converted",
      depositConversionBlocker(miriam, part) === null, String(depositConversionBlocker(miriam, part)));
    check("the invoice is not marked converted by a partial fill",
      !(((await store.findInvoice(theirs))!.settlements ?? []) as any[]).find((x) => x.depositId === dInv.id)?.conversion);

    const before = eur.toWei((await accountBalances(owner)).safeBalanceEur);
    const out = 24.93;
    const total = Math.round((firstOut + out) * 100) / 100;
    const restTx = await writeAndWait(deployerWallet!, { address: addrs().eure, abi: abis.MockToken, functionName: "mint", args: [owner, eur.toWei(out)] });
    const conv = await settleConvertedDeposit((await store.list("cryptoDeposits")).find((d) => d.id === dInv.id)!, miriam,
      { provider: "dex", rate, minOut: eur.toWei(24) }, before,
      [{ step: "safe.swap(usdc->eure)", hash: firstTx }, { step: "safe.swap(usdc->eure)", hash: restTx }], { txHash: restTx });
    const after = (await store.findInvoice(theirs))!;
    const rows = (after.settlements ?? []).filter((x: any) => x.depositId === dInv.id) as any[];
    check("converting the rest leaves ONE settlement row for the deposit, carrying both fills' EURe",
      conv.holding === "converted" && rows.length === 1 && rows[0].conversion?.creditedEur === total &&
        conv.realisedGainEur === Math.round((total - dInv.receipt!.amountEur) * 100) / 100, JSON.stringify(after.settlements));
    check("its amount is still the receipt value and the invoice stays PAID once",
      rows[0].amountEur === dInv.receipt?.amountEur && after.state === "PAID" && rows[0].realisedGainEur === conv.realisedGainEur, JSON.stringify(rows[0]));
    const payRow = (await store.findPaymentRequest(forInvoice.body.id))!.payments.filter((p) => p.depositId === dInv.id);
    check("the pay-link payment row is rewritten in place to the EURe now held",
      payRow.length === 1 && payRow[0].settledAsset === "EURE" && payRow[0].settledEur === total, JSON.stringify(payRow));
  }

  // A customer who just paid the invoice by bank transfer, quoting its number —
  // the ordinary case, and the one nothing tied to the document before.
  const bankPaid = await mkInvoice({}, issuedSnapshot(2500, { number: "RE-2026-0777" }));
  const sepaOrder = {
    id: "ord-direct-1", kind: "issue", amount: "25.00", address: owner,
    memo: "RE-2026-0777 Danke fuer Ihre Arbeit",
    meta: { state: "processed", processedAt: new Date().toISOString() },
    counterpart: { details: { firstName: "Ada", lastName: "Payer" }, identifier: { iban: "DE02120300000000202051" } },
  };
  await routes.attributeMoneriumOrderToInvoice(sepaOrder as any);
  await routes.attributeMoneriumOrderToInvoice(sepaOrder as any); // the poller re-sees every order
  const bankInv = (await store.findInvoice(bankPaid))!;
  const bs: any = (bankInv.settlements ?? [])[0];
  check("a plain SEPA credit quoting the invoice number lands on that invoice, with the payer, their IBAN and the memo",
    (bankInv.settlements ?? []).length === 1 && bs?.method === "bank" && bs.counterpartyName === "Ada Payer" &&
      bs.counterpartyIban === "DE02120300000000202051" && bs.matchedOn === "invoice-number" && bs.amountEur === 25,
    JSON.stringify(bankInv.settlements));
  check("a credit that covers the invoice closes it: PAID, with the credit's time as paidAt",
    bankInv.state === "PAID" && bankInv.payment?.paidAt === bs?.at, JSON.stringify({ state: bankInv.state, payment: bankInv.payment }));
  let againStatus: number | undefined;
  try {
    await routes.createPaymentRequest(miriam, { methods: ["crypto"], expiresAt: new Date(Date.now() + 3_600_000).toISOString(), invoiceId: bankPaid }, { kind: "app" } as any, orgId);
  } catch (err: any) {
    againStatus = err?.status;
  }
  check("so a paid invoice cannot be collected a second time", againStatus === 409, String(againStatus));
  const invDomain = await import("../services/api/src/domain/invoices.js");
  check("and it cannot be deleted", await (async () => { try { invDomain.assertDeletable((await store.findInvoice(bankPaid))!); return false; } catch { return true; } })());
  const partly = await mkInvoice({}, issuedSnapshot(5000, { number: "RE-2026-0778" }));
  await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: "ord-direct-half", memo: "RE-2026-0778" } as any);
  {
    const { updateInvoice } = store;
    let invoiceWrites = 0;
    store.updateInvoice = (...a: Parameters<typeof updateInvoice>) => (invoiceWrites++, updateInvoice(...a));
    try {
      await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: "ord-direct-half", memo: "RE-2026-0778" } as any);
    } finally {
      store.updateInvoice = updateInvoice;
    }
    check("re-seeing a credit already on a part-paid invoice writes nothing", invoiceWrites === 0, String(invoiceWrites));
  }
  const partlyInv = (await store.findInvoice(partly))!;
  check("a credit short of the total leaves the invoice SUBMITTED and collectable for the rest",
    partlyInv.state === "SUBMITTED" && (partlyInv.settlements ?? []).length === 1, JSON.stringify({ state: partlyInv.state }));
  check("but an invoice with any payment on it cannot be deleted",
    (() => { try { invDomain.assertDeletable(partlyInv); return false; } catch { return true; } })());
  // A link made after part of it was paid asks only for the rest.
  const restLink = await routes.createPaymentRequest(miriam, { methods: ["bank", "crypto"], expiresAt: new Date(Date.now() + 3_600_000).toISOString(), invoiceId: partly }, { kind: "app" } as any, orgId);
  check("a link raised for a part-paid invoice asks only for what it still owes", restLink.amountEur === 25, String(restLink.amountEur));
  // The rest arrives as a deposit, not through the link: the invoice closes and so does its link.
  const restPaid = { ref: "deposit:rest-0778", method: "crypto", depositId: "rest-0778", amountEur: 25, at: new Date().toISOString() } as any;
  await routes.settleLiveInvoice(partly, invDomain.settlementRef(restPaid), (row) => invDomain.settlementUpdate(row, restPaid), true);
  check("an invoice paid in crypto outside its link closes the link too",
    (await store.findInvoice(partly))!.state === "PAID" && (await store.findPaymentRequest(restLink.id))!.state === "PAID",
    JSON.stringify({ invoice: (await store.findInvoice(partly))!.state, link: (await store.findPaymentRequest(restLink.id))!.state }));
  // A link open from the start: a credit quoting the number lowers what the link asks.
  const linkFirst = await mkInvoice({}, issuedSnapshot(5000, { number: "RE-2026-0779" }));
  const fullLink = await routes.createPaymentRequest(miriam, { methods: ["bank"], expiresAt: new Date(Date.now() + 3_600_000).toISOString(), invoiceId: linkFirst }, { kind: "app" } as any, orgId);
  await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: "ord-direct-linkfirst", amount: "20.00", memo: "RE-2026-0779" } as any);
  const lowered = (await store.findPaymentRequest(fullLink.id))!;
  check("a credit paid by invoice number lowers what its open link asks for", fullLink.amountEur === 50 && lowered.state === "OPEN" && lowered.amountEur === 30,
    JSON.stringify({ before: fullLink.amountEur, after: lowered.amountEur, state: lowered.state }));
  // A deposit on the link that has not settled on the invoice yet is not counted twice.
  const midway = await mkInvoice({}, issuedSnapshot(5000, { number: "RE-2026-0780" }));
  const midLink = await routes.createPaymentRequest(miriam, { methods: ["bank"], expiresAt: new Date(Date.now() + 3_600_000).toISOString(), invoiceId: midway }, { kind: "app" } as any, orgId);
  await store.recordPaymentRequestPayment(midLink.id, (row) => ({ payments: [...row.payments, { id: "p-unsettled", method: "crypto", ref: "deposit:unsettled-0780", depositId: "unsettled-0780", amountEur: 20, kind: "partial", at: new Date().toISOString() } as any] }));
  await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: "ord-direct-midway", amount: "10.00", memo: "RE-2026-0780" } as any);
  const mid = (await store.findPaymentRequest(midLink.id))!;
  check("a deposit on the link not yet settled on the invoice is not asked for again: €50 less €20 on the link less €10 by number leaves €20",
    mid.amountEur! - mid.payments.reduce((t, p) => t + p.amountEur, 0) === 20, JSON.stringify({ amountEur: mid.amountEur }));
  // The deposit settling later covers what the link would still ask: it asks for nothing more.
  const covered = await mkInvoice({}, issuedSnapshot(5000, { number: "RE-2026-0781" }));
  const covLink = await routes.createPaymentRequest(miriam, { methods: ["bank"], expiresAt: new Date(Date.now() + 3_600_000).toISOString(), invoiceId: covered }, { kind: "app" } as any, orgId);
  await store.recordPaymentRequestPayment(covLink.id, (row) => ({ payments: [...row.payments, { id: "p-unsettled-2", method: "crypto", ref: "deposit:unsettled-0781", depositId: "unsettled-0781", amountEur: 30, kind: "partial", at: new Date().toISOString() } as any] }));
  await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: "ord-direct-covered", amount: "20.00", memo: "RE-2026-0781" } as any);
  const cov = (await store.findPaymentRequest(covLink.id))!;
  check("a link whose unsettled deposit covers the rest asks for nothing more", cov.state === "OPEN" && cov.amountEur === 30, JSON.stringify({ amountEur: cov.amountEur, state: cov.state }));
  const settlingPage = await call("GET", `/api/pay/${covLink.handle}/${covLink.code}`);
  check("its public page reads settling and offers no way to pay, so nobody pays twice",
    settlingPage.status === 200 && settlingPage.body.settling === true && settlingPage.body.outstandingEur === 0 && !settlingPage.body.methods.bank && !settlingPage.body.methods.crypto,
    JSON.stringify({ status: settlingPage.status, settling: settlingPage.body.settling, methods: settlingPage.body.methods }));
  check("and it has no bank QR", (await call("GET", `/api/pay/${covLink.handle}/${covLink.code}/sepa-qr.svg`)).status === 404);
  // A crash after the invoice write left the link behind: seeing the payment again repairs it.
  await store.updatePaymentRequestFrom(covLink.id, ["OPEN"], { amountEur: 50 });
  const booked = (await store.findInvoice(covered))!.settlements![0];
  await routes.settleLiveInvoice(covered, invDomain.settlementRef(booked), (row) => invDomain.settlementUpdate(row, booked));
  check("a payment already on the invoice, seen again, brings its link back in line", (await store.findPaymentRequest(covLink.id))!.amountEur === 30, String((await store.findPaymentRequest(covLink.id))!.amountEur));
  // Reconciled by hand with part of it paid through the link: the link stops asking.
  await store.updateInvoice(linkFirst, { state: "RECONCILED", payment: { manual: { byMemberId: "m", at: new Date().toISOString() } } } as any);
  await routes.syncInvoiceLinks(linkFirst);
  check("an invoice reconciled by hand closes its open link", (await store.findPaymentRequest(fullLink.id))!.state === "PAID", (await store.findPaymentRequest(fullLink.id))!.state);
  const unrelated = await mkInvoice({}, issuedSnapshot(2500, { number: "RE-2026-0888" }));
  await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: "ord-direct-2", memo: "Miete September" } as any);
  check("a credit naming no invoice touches none of them", ((await store.findInvoice(unrelated))!.settlements ?? []).length === 0);
  await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: "ord-direct-3", address: `0x${"99".repeat(20)}` } as any);
  check("and a credit to an address we do not know is ignored rather than guessed at",
    ((await store.findInvoice(bankPaid))!.settlements ?? []).length === 1);
  const twoA = await mkInvoice({}, issuedSnapshot(2500, { number: "RE-2026-0901" }));
  const twoB = await mkInvoice({}, issuedSnapshot(2500, { number: "RE-2026-0902" }));
  await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: "ord-direct-4", memo: "RE-2026-0901 und RE-2026-0902" } as any);
  check("a credit naming two invoices is booked on neither — it cannot be split by guessing",
    ((await store.findInvoice(twoA))!.settlements ?? []).length === 0 && ((await store.findInvoice(twoB))!.settlements ?? []).length === 0);
  // Monerium issues several currencies and links one address on several chains:
  // only an EURe issue on our chain is a euro paid into this account.
  const { MONERIUM } = await import("../services/api/src/config.js");
  for (const [n, chain, currency] of [["0951", "ethereum", "eur"], ["0952", MONERIUM.chain, "gbp"], ["0953", "ethereum", "gbp"]]) {
    const inv = await mkInvoice({}, issuedSnapshot(2500, { number: `RE-2026-${n}` }));
    await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: `ord-elsewhere-${n}`, chain, currency, memo: `RE-2026-${n}` } as any);
    const after = (await store.findInvoice(inv))!;
    check(`a ${currency.toUpperCase()} issue on ${chain} quoting the invoice number books nothing and leaves it SUBMITTED`,
      after.state === "SUBMITTED" && (after.settlements ?? []).length === 0, JSON.stringify({ state: after.state, settlements: after.settlements }));
  }
  const onOurChain = await mkInvoice({}, issuedSnapshot(2500, { number: "RE-2026-0954" }));
  await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: "ord-ours-0954", chain: MONERIUM.chain, currency: "eur", memo: "RE-2026-0954" } as any);
  check("while an EURe issue on our chain, with both fields set, still pays it",
    (await store.findInvoice(onOurChain))!.state === "PAID", JSON.stringify((await store.findInvoice(onOurChain))!.settlements));

  // A business org Miriam is only a MEMBER of: its account is someone else's Safe.
  const bizOrg = randomUUID();
  await store.addOrganisation({
    id: bizOrg, type: "business", name: "Somebody GmbH", plan: "business",
    reporting: { currency: "EUR", timeZone: "Europe/Berlin", costBasisMethod: "fifo" },
    verifications: {}, createdAt: nowIso, updatedAt: nowIso,
  } as any);
  await store.addMember({
    id: randomUUID(), orgId: bizOrg, userId: miriam.id, email: miriam.email, role: "viewer",
    status: "active", createdAt: nowIso, updatedAt: nowIso,
  } as any);
  await store.addAccount({
    id: `acc_${randomUUID()}`, orgId: bizOrg, currency: "EUR", label: "EUR account", status: "active",
    provider: "monerium", identifier: {}, address: `0x${"77".repeat(20)}`, backingUserId: randomUUID(),
    createdAt: nowIso, updatedAt: nowIso,
  } as any);
  const bizInv = await mkInvoice({ orgId: bizOrg }, issuedSnapshot(2500, { number: "SG-2026-0555" }));
  await routes.attributeMoneriumOrderToInvoice({ ...sepaOrder, id: "ord-direct-5", memo: "SG-2026-0555" } as any);
  check("money reaching a member's own Safe does not close the company's invoice it quotes",
    ((await store.findInvoice(bizInv))!.settlements ?? []).length === 0);
  let refusedStatus: number | undefined;
  try {
    await routes.createPaymentRequest(miriam, { methods: ["crypto"], expiresAt: new Date(Date.now() + 3_600_000).toISOString(), invoiceId: bizInv }, { kind: "app" } as any, bizOrg);
  } catch (err: any) {
    refusedStatus = err?.status;
  }
  check("and a member cannot raise a link that collects the company's invoice into their own Safe", refusedStatus === 403, String(refusedStatus));

  const openReq = await call("POST", `/api/users/${miriam.id}/payment-requests`, { methods: ["crypto"], description: "tip jar" }, miriam.id);
  check("an open-amount link has no quote until the payer names an amount", openReq.status === 201 && openReq.body.amountEur === undefined && !openReq.body.latestQuote);
  const quoted = await call("POST", `/api/pay/miriam/${openReq.body.code}/quote`, { amountEur: 12 });
  check("the payer's amount is quoted and recorded on the link", quoted.status === 200 && quoted.body.methods.crypto.amountUsdc > 13, JSON.stringify(quoted.body));
  await mintUsdc(owner, quoted.body.methods.crypto.amountUsdc);
  await pollCryptoDepositsOnce();
  const r2 = (await store.findPaymentRequest(openReq.body.id))!;
  check("the deposit matches the payer's own quote; the link stays OPEN and shows €12 received", r2.state === "OPEN" && r2.payments.length === 1 && r2.payments[0].amountEur === 12, JSON.stringify(r2.payments));
  check("a bank-only link refuses to quote crypto", (await call("POST", `/api/pay/miriam/${(await call("POST", `/api/users/${miriam.id}/payment-requests`, { methods: ["bank"] }, miriam.id)).body.code}/quote`, { amountEur: 5 })).status === 409);

  const part = await call("POST", `/api/users/${miriam.id}/payment-requests`, { amountEur: 50, methods: ["crypto"] }, miriam.id);
  const q50 = part.body.latestQuote.amountUsdc as number;
  await mintUsdc(owner, Math.round(q50 * 0.6 * 1e6) / 1e6);
  await pollCryptoDepositsOnce();
  let r3 = (await store.findPaymentRequest(part.body.id))!;
  check("60% of the amount is a partial payment and the link stays open for the rest", r3.state === "OPEN" && r3.payments[0]?.kind === "partial" && r3.payments[0].amountEur === 30, JSON.stringify(r3.payments));
  const rest = await call("GET", `/api/pay/miriam/${part.body.code}`);
  const restUsdc = rest.body.methods.crypto?.amountUsdc as number;
  check("the page then quotes the €20 still owed, not the whole €50 again",
    rest.body.outstandingEur === 20 && restUsdc > 0 && restUsdc < q50 * 0.45, JSON.stringify(rest.body.methods.crypto));
  await mintUsdc(owner, restUsdc);
  await pollCryptoDepositsOnce();
  r3 = (await store.findPaymentRequest(part.body.id))!;
  check("paying what the page shows closes it at €50, not over", r3.state === "PAID" && r3.payments.length === 2 && pr.paidEur(r3) === 50, JSON.stringify(r3.payments));

  console.log("4/4 bank side and housekeeping…");
  const bankReq = await call("POST", `/api/users/${miriam.id}/payment-requests`, { amountEur: 40, methods: ["bank"] }, miriam.id);
  const bankCode = bankReq.body.code.replace(/-/g, "");
  const cancelled = await call("POST", `/api/users/${miriam.id}/payment-requests/${bankReq.body.id}/cancel`, {}, miriam.id);
  check("an unpaid link can be cancelled and the page says so", cancelled.body.state === "CANCELLED" && (await call("GET", `/api/pay/miriam/${bankReq.body.code}`)).body.state === "CANCELLED");

  const live = await call("POST", `/api/users/${miriam.id}/payment-requests`, { amountEur: 40, methods: ["bank"] }, miriam.id);
  const liveCode = live.body.code.replace(/-/g, "");
  await store.addTransfer({
    id: "t-paid", userId: "someone-else", quoteId: "q", rail: "sepa", recipientName: "Miriam Zoldenburg", recipientIban: miriam.iban,
    reference: `${live.body.code} invoice`, state: "PAID", sendEur: 40.99, receiveEur: 40, receiveKes: 0, txs: [], createdAt: nowIso, updatedAt: nowIso,
  } as any);
  const swept = await routes.sweepPaymentRequests();
  const r4 = (await store.findPaymentRequest(live.body.id))!;
  check("the sweep books our own PAID payout carrying the code, and the link is PAID", swept.matched === 1 && r4.state === "PAID" && r4.payments[0].transferId === "t-paid", JSON.stringify(r4.payments));
  const merged = await routes.attributeMoneriumOrder({ id: "ord-9", kind: "issue", amount: "40", address: owner, memo: `${live.body.code} invoice`, meta: { state: "processed", processedAt: nowIso }, counterpart: { details: { name: "Payer Ltd" } } });
  check("Monerium's view of the same credit merges onto that row instead of doubling it", merged!.payments.length === 1 && merged!.payments[0].payerName === "Payer Ltd" && merged!.payments[0].orderId === "ord-9");
  {
    // The poller re-sees every order every pass: one already on the row writes nothing.
    const writes: string[] = [];
    const { updatePaymentRequest, updateInvoice, recordPaymentRequestPayment, settleInvoice } = store;
    store.updatePaymentRequest = (...a: Parameters<typeof updatePaymentRequest>) => (writes.push(`request ${a[0]}`), updatePaymentRequest(...a));
    store.updateInvoice = (...a: Parameters<typeof updateInvoice>) => (writes.push(`invoice ${a[0]}`), updateInvoice(...a));
    // These decide on the stored row whether to write: counted when they do.
    store.recordPaymentRequestPayment = async (...a: Parameters<typeof recordPaymentRequestPayment>) => {
      const r = await recordPaymentRequestPayment(...a);
      if (r.written) writes.push(`request ${a[0]}`);
      return r;
    };
    store.settleInvoice = async (...a: Parameters<typeof settleInvoice>) => {
      const r = await settleInvoice(...a);
      if (r) writes.push(`invoice ${a[0]}`);
      return r;
    };
    try {
      const again = await routes.attributeMoneriumOrder({ id: "ord-9", kind: "issue", amount: "40", address: owner, memo: `${live.body.code} invoice`, meta: { state: "processed", processedAt: nowIso }, counterpart: { details: { name: "Payer Ltd" } } });
      await routes.sweepPaymentRequests();
      check("a poll and a sweep over an already-recorded paid order write nothing", again?.id === live.body.id && writes.length === 0, writes.join(", "));
      // A crash between the request write and the invoice write: the next poll heals the invoice, once.
      const healed = await mkInvoice({}, issuedSnapshot(4000, { number: "RE-2026-0999" }));
      await updatePaymentRequest(live.body.id, { invoiceId: healed });
      const ord9 = { id: "ord-9", kind: "issue", amount: "40", address: owner, memo: `${live.body.code} invoice`, meta: { state: "processed", processedAt: nowIso }, counterpart: { details: { name: "Payer Ltd" } } };
      await routes.attributeMoneriumOrder(ord9);
      await routes.attributeMoneriumOrder(ord9);
      check("an invoice settlement a crash left unwritten is written by the next poll, and only once",
        writes.join(",") === `invoice ${healed}` && ((await store.findInvoice(healed))!.settlements?.[0] as any)?.orderId === "ord-9", writes.join(", "));
    } finally {
      Object.assign(store, { updatePaymentRequest, updateInvoice, recordPaymentRequestPayment, settleInvoice });
    }
  }
  void bankCode; void liveCode;

  const soon = await call("POST", `/api/users/${miriam.id}/payment-requests`, { amountEur: 5, methods: ["bank"], expiresAt: new Date(Date.now() + 90_000).toISOString() }, miriam.id);
  await store.updatePaymentRequest(soon.body.id, { expiresAt: new Date(Date.now() - 1000).toISOString() });
  check("an expired link reads EXPIRED on its page before the sweep runs", (await call("GET", `/api/pay/miriam/${soon.body.code}`)).body.state === "EXPIRED");
  const swept2 = await routes.sweepPaymentRequests();
  check("and the sweep writes it down", swept2.expired === 1 && (await store.findPaymentRequest(soon.body.id))!.state === "EXPIRED");

  const list = await call("GET", `/api/users/${miriam.id}/payment-requests`, undefined, miriam.id);
  // 13, not 18: the five refused invoice links left no row behind.
  check("the owner's list carries every link, newest first, with what the payee can offer — and nothing a refusal created", list.body.requests.length === 13 && list.body.methods.length === 2 && Date.parse(list.body.requests[0].createdAt) >= Date.parse(list.body.requests[1].createdAt), `${list.body.requests.length}`);
  {
    // §2: the sweep reads the open requests, then awaits; a payment recorded
    // in between keeps the request PAID. The payment is made to land after
    // the sweep's read and before its write, on either backend.
    const late = await call("POST", `/api/users/${miriam.id}/payment-requests`, { amountEur: 6, methods: ["bank"], expiresAt: new Date(Date.now() + 90_000).toISOString() }, miriam.id);
    await store.updatePaymentRequest(late.body.id, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    const { updatePaymentRequestFrom } = store;
    let paid: Promise<unknown> | undefined;
    Object.assign(store, {
      updatePaymentRequestFrom: async (...a: Parameters<typeof updatePaymentRequestFrom>) => {
        await (paid ??= store.updatePaymentRequest(late.body.id, { state: "PAID", paidAt: nowIso }));
        return updatePaymentRequestFrom(...a);
      },
    });
    let swept3: Awaited<ReturnType<typeof routes.sweepPaymentRequests>>;
    try {
      swept3 = await routes.sweepPaymentRequests();
    } finally {
      Object.assign(store, { updatePaymentRequestFrom });
    }
    check("a payment recorded while the expiry sweep runs keeps the request PAID", swept3.expired === 0 && (await store.findPaymentRequest(late.body.id))!.state === "PAID", JSON.stringify(swept3));
  }

  {
    // A page whose deposit address is a Candide forwarder, claimed before the
    // token list came from Candide's routes: it stored EURe + USDC, and
    // Candide forwards only USDC, so an EURe send would be stranded.
    const { livePaymentPage, RENEW_RETRY_MS } = await import("../services/api/src/routes/payment-page.js");
    const { publicPayee } = await import("../services/api/src/pay.js");
    candide.usdc = addrs().usdc;
    const safe = `0x${randomBytes(20).toString("hex")}` as `0x${string}`;
    const ravi: any = {
      ...miriam, passkey: { ...miriam.passkey, credentialId: "cred-r" }, id: randomUUID(), email: "ravi@example.com", address: safe, passkeySafe: { status: "active", address: safe },
      paymentPage: {
        handle: "ravi", depositAddress: FORWARDER, recipientAddress: safe,
        forwarder: { provider: "candide", recipient: safe, destinationChainId: 31337, sourceChainIds: [31337], custodialWithdrawer: `0x${"ee".repeat(20)}`, active: true, expiresAt: new Date(Date.now() + 10 * 86_400_000).toISOString(), activatedAt: nowIso },
        supportedTokens: [
          { chainId: 31337, symbol: "EURE", address: addrs().eure, decimals: 18 },
          { chainId: 31337, symbol: "USDC", address: addrs().usdc, decimals: 6 },
        ],
        settlementAsset: "EURE", autoConvert: false, createdAt: nowIso, updatedAt: nowIso,
      },
    };
    await store.addUser(ravi);
    const tip = await call("POST", `/api/users/${ravi.id}/payment-requests`, { methods: ["crypto", "bank"] }, ravi.id);
    const fixed = await call("POST", `/api/users/${ravi.id}/payment-requests`, { amountEur: 20 }, ravi.id);

    candide.up = false;
    check("an old page's EURe + USDC list is never served", publicPayee((await store.findUser(ravi.id))!, { chainId: 31337, token: { symbol: "USDC", address: addrs().usdc, decimals: 6 } }).supportedTokens === undefined);
    check("and while Candide cannot refresh it, the page is closed", (await livePaymentPage((await store.findUser(ravi.id))!)) === false);
    const closed = await call("GET", `/api/pay/ravi/${fixed.body.code}`);
    check("its request page shows no crypto address, only the bank method", closed.status === 200 && closed.body.methods.crypto === undefined && closed.body.methods.bank?.iban === ravi.iban && !JSON.stringify(closed.body).includes(FORWARDER), JSON.stringify(closed.body.methods));
    const refused = await call("POST", `/api/pay/ravi/${tip.body.code}/quote`, { amountEur: 7 });
    check("and the quote route refuses rather than quote for an address it may not show", refused.status === 503 && (await store.findPaymentRequest(tip.body.id))!.cryptoQuotes.length === 0, JSON.stringify(refused));
    const before = candide.calls;
    await livePaymentPage((await store.findUser(ravi.id))!);
    await call("GET", `/api/pay/ravi/${fixed.body.code}`);
    check("a failed renewal is not retried on every hit", candide.calls === before, `${candide.calls - before} calls`);

    candide.up = true;
    const realNow = Date.now;
    Date.now = () => realNow() + RENEW_RETRY_MS + 1000;
    try {
      check("after the back-off a renewal is tried again, and opens the page", (await livePaymentPage((await store.findUser(ravi.id))!)) === true && candide.calls > before);
    } finally {
      Date.now = realNow;
    }
    const page = (await store.findUser(ravi.id))!.paymentPage!;
    check("the refreshed list is what Candide's routes forward: USDC only", !!page.routesReadAt && page.supportedTokens?.map((t) => t.symbol).join() === "USDC", JSON.stringify(page.supportedTokens));
    const open = await call("GET", `/api/pay/ravi/${fixed.body.code}`);
    check("and the request page shows the forwarder again", open.body.methods.crypto?.address === FORWARDER, JSON.stringify(open.body.methods));

    await store.updateUser(ravi.id, { paymentPage: { ...page, forwarder: { ...page.forwarder!, expiresAt: new Date(Date.now() - 60_000).toISOString() } } });
    candide.up = false;
    const lapsed = await call("POST", `/api/pay/ravi/${tip.body.code}/quote`, { amountEur: 7 });
    check("a lapsed forwarder is not quoted against on the quote route", lapsed.status === 503, JSON.stringify(lapsed));
    candide.up = true;

    // An activation stored as not active forwards nothing, however far off its expiry.
    const later = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const inactive = (p: typeof page) => ({ ...p, forwarder: { ...p.forwarder!, active: false, expiresAt: later } });
    const realNow2 = Date.now;
    let t = 2 * RENEW_RETRY_MS;
    const pastBackoff = () => { t += RENEW_RETRY_MS + 1000; Date.now = () => realNow2() + t; };
    try {
      await store.updateUser(ravi.id, { paymentPage: inactive((await store.findUser(ravi.id))!.paymentPage!) });
      candide.active = false;
      pastBackoff();
      check("a page whose stored activation is not active is closed while Candide still says not active", (await livePaymentPage((await store.findUser(ravi.id))!)) === false);
      const shown = await call("GET", `/api/pay/ravi/${fixed.body.code}`);
      check("and its request page shows no crypto address", shown.body.methods?.crypto === undefined && !JSON.stringify(shown.body).includes(FORWARDER), JSON.stringify(shown.body.methods));
      check("the refused renewal stored nothing", (await store.findUser(ravi.id))!.paymentPage!.forwarder!.active === false);
      candide.active = true;
      pastBackoff();
      check("once Candide activates it, the renewal opens the page", (await livePaymentPage((await store.findUser(ravi.id))!)) === true && (await store.findUser(ravi.id))!.paymentPage!.forwarder!.active === true);

      // Stored active, inside the renewal window, and Candide now answers the
      // same address as not active: a definite answer, not an outage.
      const renewDue = async () => { const p = (await store.findUser(ravi.id))!.paymentPage!; await store.updateUser(ravi.id, { paymentPage: { ...p, forwarder: { ...p.forwarder!, active: true, expiresAt: new Date(realNow2() + t + 6 * 3600_000).toISOString() } } }); };
      await renewDue();
      candide.active = false;
      pastBackoff();
      check("a renewal Candide answers not active closes a stored-active page", (await livePaymentPage((await store.findUser(ravi.id))!)) === false);
      check("and records the activation as not active", (await store.findUser(ravi.id))!.paymentPage!.forwarder!.active === false);
      check("the backoff that follows keeps it closed", (await livePaymentPage((await store.findUser(ravi.id))!)) === false);
      const unquoted = await call("POST", `/api/pay/ravi/${tip.body.code}/quote`, { amountEur: 7 });
      check("and the quote route refuses it", unquoted.status === 503, JSON.stringify(unquoted));
      candide.active = true;
      candide.up = false;
      pastBackoff();
      check("a later outage does not reopen it", (await livePaymentPage((await store.findUser(ravi.id))!)) === false);
      candide.up = true;
      pastBackoff();
      check("only a same-address active renewal reopens it", (await livePaymentPage((await store.findUser(ravi.id))!)) === true && (await store.findUser(ravi.id))!.paymentPage!.forwarder!.active === true);

      // Inside the renewal window, Candide unreachable: the old activation is
      // active, listed and still running, so the page stays open on it.
      await renewDue();
      candide.up = false;
      pastBackoff();
      check("an active page inside the renewal window stays open while Candide is down", (await livePaymentPage((await store.findUser(ravi.id))!)) === true);
      check("and through the backoff that follows", (await livePaymentPage((await store.findUser(ravi.id))!)) === true);
      candide.up = true;

      // What POST /handle writes for the same handle: a fresh activation.
      const saveActive = async () => {
        const p = (await store.findUser(ravi.id))!.paymentPage!;
        const at = new Date(realNow2() + t + 1).toISOString();
        await store.updateUser(ravi.id, { paymentPage: { ...p, forwarder: { ...p.forwarder!, active: true, activatedAt: at, activationId: randomUUID(), expiresAt: later }, routesReadAt: at, updatedAt: at } });
        return at;
      };
      // A renewal asked before the page was saved, answered "not active" after.
      await renewDue();
      candide.active = false;
      let release!: () => void;
      candide.hold = new Promise<void>((r) => (release = r));
      candide.held = 0;
      pastBackoff();
      const late = livePaymentPage((await store.findUser(ravi.id))!);
      for (let i = 0; i < 200 && candide.held === 0; i++) await new Promise((r) => setTimeout(r, 10));
      check("(the renewal is waiting on Candide's answer)", candide.held === 1);
      const savedAt = await saveActive();
      candide.hold = undefined;
      release();
      await late;
      const afterLate = (await store.findUser(ravi.id))!.paymentPage!.forwarder!;
      check("a late not-active answer to an earlier renewal does not overwrite the activation just saved", afterLate.active === true && afterLate.activatedAt === savedAt, JSON.stringify(afterLate));
      check("nor close the saved page through its backoff", (await livePaymentPage((await store.findUser(ravi.id))!)) === true);

      // The same race, with the save stamped in the very millisecond of the
      // activation the renewal started from: only the activation id tells them apart.
      await renewDue();
      candide.hold = new Promise<void>((r) => (release = r));
      candide.held = 0;
      pastBackoff();
      const sameMs = livePaymentPage((await store.findUser(ravi.id))!);
      for (let i = 0; i < 200 && candide.held === 0; i++) await new Promise((r) => setTimeout(r, 10));
      check("(a second renewal is waiting on Candide's answer)", candide.held === 1);
      {
        const p = (await store.findUser(ravi.id))!.paymentPage!;
        await store.updateUser(ravi.id, { paymentPage: { ...p, forwarder: { ...p.forwarder!, active: true, activationId: randomUUID(), expiresAt: later } } });
      }
      candide.hold = undefined;
      release();
      await sameMs;
      check("a late not-active answer does not overwrite a save stamped in the same millisecond", (await store.findUser(ravi.id))!.paymentPage!.forwarder!.active === true, JSON.stringify((await store.findUser(ravi.id))!.paymentPage!.forwarder));
      check("nor close that page through its backoff", (await livePaymentPage((await store.findUser(ravi.id))!)) === true);

      // A renewal that closed the page, then the page is saved: no waiting out the backoff.
      await renewDue();
      pastBackoff();
      check("(a not-active renewal closes the page again)", (await livePaymentPage((await store.findUser(ravi.id))!)) === false);
      candide.active = true;
      await saveActive();
      check("saving the page clears that backoff: it opens at once", (await livePaymentPage((await store.findUser(ravi.id))!)) === true);

      // A renewal that comes back with another address: the page keeps its address and stays closed.
      await store.updateUser(ravi.id, { paymentPage: { ...(await store.findUser(ravi.id))!.paymentPage!, forwarder: { ...(await store.findUser(ravi.id))!.paymentPage!.forwarder!, expiresAt: new Date(realNow2() + t + 60_000).toISOString() } } });
      candide.address = "0x4444444444444444444444444444444444444444";
      pastBackoff();
      check("a renewal that moves the address does not open the page", (await livePaymentPage((await store.findUser(ravi.id))!)) === false);
      check("nor replace the address the page shows", (await store.findUser(ravi.id))!.paymentPage!.depositAddress === FORWARDER);
    } finally {
      Date.now = realNow2;
      candide.active = true;
      candide.address = "";
      candide.hold = undefined;
    }
  }

  {
    // A payer who saved a page's forwarder address pays after its activation
    // lapsed, and nobody opened the page since: the deposit waits at the
    // forwarder until it is activated again, so the scanner renews it.
    const lapsedAddr = `0x${randomBytes(20).toString("hex")}` as `0x${string}`;
    const safe = `0x${randomBytes(20).toString("hex")}` as `0x${string}`;
    const lapsedAt = new Date(Date.now() - 3600_000).toISOString();
    const lena: any = {
      ...miriam, passkey: { ...miriam.passkey, credentialId: "cred-l" }, id: randomUUID(), email: "lena@example.com", address: safe, passkeySafe: { status: "active", address: safe },
      paymentPage: {
        handle: "lena", depositAddress: lapsedAddr, recipientAddress: safe,
        forwarder: { provider: "candide", recipient: safe, destinationChainId: 31337, sourceChainIds: [31337], custodialWithdrawer: `0x${"ee".repeat(20)}`, active: true, expiresAt: lapsedAt, activatedAt: nowIso, activationId: randomUUID() },
        supportedTokens: [{ chainId: 31337, symbol: "USDC", address: addrs().usdc, decimals: 6 }], routesReadAt: nowIso,
        settlementAsset: "USDC", autoConvert: false, createdAt: nowIso, updatedAt: nowIso,
      },
    };
    await store.addUser(lena);
    candide.address = lapsedAddr;
    try {
      await pollCryptoDepositsOnce();
      await mintUsdc(lapsedAddr, 7.5);
      await pollCryptoDepositsOnce();
      const renewed = (await store.findUser(lena.id))!.paymentPage!.forwarder!;
      check("a deposit at a lapsed page forwarder is recorded", (await store.list("cryptoDeposits")).some((d) => d.paymentAddress?.toLowerCase() === lapsedAddr.toLowerCase()));
      check("and the scanner renews the forwarder, so Candide's relayer picks the deposit up",
        Date.parse(renewed.expiresAt!) > Date.now() && renewed.activatedAt !== nowIso, JSON.stringify(renewed));
    } finally {
      candide.address = "";
    }
  }

  {
    // A share target that glued the message onto the link.
    const { createPageRouter } = await import("../services/api/src/routes/pages.js");
    const pages = express().use(sendAfterCommit).use(createPageRouter());
    const ps = pages.listen(0);
    const port = (ps.address() as any).port;
    const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`, { redirect: "manual" });
    const glued = await get(`/pay/miriam/HSC94-E52WR-26M44%20%E2%82%AC400.00:%20you%20can%20pay%20me%20here:`);
    check("a link with the share message glued on goes to the clean link",
      glued.status === 302 && glued.headers.get("location") === "/pay/miriam/HSC94-E52WR-26M44", `${glued.status} ${glued.headers.get("location")}`);
    check("a clean link is served as it is", (await get("/pay/miriam/HSC94-E52WR-26M44")).status === 200);
    check("a short or broken code is not stretched into a match",
      (await get("/pay/miriam/HSC94-E52WR%20extra")).status === 200 && (await get("/pay/miriam/HSC94-E52WR-26M4%20x")).status === 200);
    ps.close();
  }

  server.close();
  console.log(`\nPAYMENT REQUESTS TEST PASSED — ${passed} checks`);
} finally {
  for (const c of children) c.kill();
}
