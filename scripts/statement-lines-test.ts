/**
 * Statement lines — the ledger writer, offline.
 *
 * The projection is pure, so it is checked against fixtures: one euro line
 * per economic event (SEPA in, SEPA out plus fee, a failed payout and its
 * reversal, a USDC deposit converted, one held, the monthly sweep), stable
 * keys, and no line for a receipt nobody could value. Then the writer
 * against a real store: a re-run adds nothing, a fact that changed is
 * refreshed, and an account code a human set survives both.
 *
 * Run: npm run statement:test
 */
import "./_test-env.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.TRANSF_DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), "zold-statement-")), "db.json");
process.env.TRANSF_CHAIN_ID = "31337";

const { lineId, linesInMonth, mergeStatementLines, projectStatementLines } = await import("../services/api/src/bookkeeping/statement.js");
const { LEDGER_EXPORT_COLUMNS, ledgerExportRows, vatSplits } = await import("../services/api/src/domain/ledger.js");
type Inputs = import("../services/api/src/bookkeeping/statement.js").StatementInputs;

let passed = 0;
const check = (name: string, fn: () => void | Promise<void>) => {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ok  ${name}`); })
    .catch((err) => { console.error(`FAIL  ${name}\n      ${(err as Error).message}`); process.exitCode = 1; });
};

const SAFE = `0x${"aa".repeat(20)}` as `0x${string}`;
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const base = (): Inputs => ({
  orgId: "org_1",
  accountId: "acc_1",
  userId: "u_1",
  safeAddress: SAFE,
  timeZone: "UTC",
  transfers: [],
  deposits: [],
  issueOrders: [],
  sweeps: [],
  invoices: [],
  paymentRequests: [],
  swapsHaveExecuted: false,
});

const req = (over: any = {}) => ({
  id: "pr_1", code: "ABCDEFGHJKMNPQR", userId: "u_1", handle: "zold", amountEur: 119, currency: "EUR" as const,
  methods: ["crypto", "bank"] as ("crypto" | "bank")[], state: "PAID" as const, cryptoQuotes: [], payments: [],
  source: { kind: "app" as const }, expiresAt: "2026-10-01T00:00:00.000Z", createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
  externalInvoiceNumber: "RE-2026-0042",
  ...over,
});

console.log("\nProjection");

await check("a processed issue order is one SEPA-in line with the bank facts and the invoice number from the memo's pay-link", () => {
  const inp = base();
  inp.paymentRequests = [req()];
  inp.issueOrders = [{ orderId: "ord-1", userId: "u_1", amountEur: 119, counterpartyName: "Kunde AG", counterpartyIban: "DE89370400440532013000", memo: "ABCDE-FGHJK-MNPQR Rechnung", processedAt: "2026-09-03T09:00:00.000Z", recordedAt: "2026-09-03T09:05:00.000Z" }];
  inp.deposits = [{ id: "d-mint", userId: "u_1", chainId: 31337, token: "EURE", txHash: H(1), logIndex: 0, amountUnits: "119000000000000000000", from: `0x${"00".repeat(20)}` as any, amountEur: 119, creditedEur: 119, holding: "none", settledAt: "2026-09-03T09:01:00.000Z", settlementAsset: "EURE", txs: [], detectedAt: "2026-09-03T09:01:00.000Z", updatedAt: "2026-09-03T09:01:00.000Z" }];
  const lines = projectStatementLines(inp, "2026-09-26T00:00:00.000Z");
  assert.equal(lines.length, 1, JSON.stringify(lines));
  const s = lines[0].statement!;
  assert.equal(s.event, "sepa_in");
  assert.equal(s.key, "monerium:issue:ord-1");
  assert.equal(s.amountCents, 11900);
  assert.equal(lines[0].direction, "in");
  assert.equal(lines[0].amount, "119.00");
  assert.equal(s.counterparty.iban, "DE89370400440532013000");
  assert.equal(s.reference, "RE-2026-0042", "the external invoice number is the reference");
  assert.equal(s.links.invoiceNumber, "RE-2026-0042");
  assert.equal(s.links.paymentRequestId, "pr_1");
  assert.deepEqual(s.links.txHashes, [H(1)], "the mint transaction is linked, not a second line");
  assert.equal(s.bookingDate, "2026-09-03");
  assert.equal(lines[0].id, lineId("org_1", "monerium:issue:ord-1"));
});

await check("two equal credits on one day cite two mints, the nearest each, never the same one", () => {
  const inp = base();
  const order = (id: string, at: string) => ({ orderId: id, userId: "u_1", amountEur: 100, processedAt: at, recordedAt: at });
  const mint = (id: string, n: number, at: string) => ({ id, userId: "u_1", chainId: 31337, token: "EURE", txHash: H(n), logIndex: 0, amountUnits: "100000000000000000000",
    from: `0x${"00".repeat(20)}` as any, amountEur: 100, creditedEur: 100, holding: "none", settledAt: at, settlementAsset: "EURE", txs: [], arrivedAt: at, detectedAt: at, updatedAt: at });
  inp.issueOrders = [order("ord-b", "2026-09-07T15:00:00.000Z"), order("ord-a", "2026-09-07T09:00:00.000Z")];
  inp.deposits = [mint("m-1", 41, "2026-09-07T09:00:10.000Z"), mint("m-2", 42, "2026-09-07T15:00:10.000Z")] as any;
  const byOrder = Object.fromEntries(projectStatementLines(inp).map((l) => [l.statement!.links.orderId, l.statement!.links.depositId]));
  assert.deepEqual(byOrder, { "ord-a": "m-1", "ord-b": "m-2" });
  const both = projectStatementLines(inp);
  inp.deposits = [mint("m-1", 41, "2026-09-07T09:00:10.000Z")] as any;
  const oneLines = projectStatementLines(inp);
  const one = oneLines.map((l) => l.statement!.links.depositId);
  assert.deepEqual(one.filter(Boolean), ["m-1"], "one mint is one order's; the other credit cites none");
  // A credit that loses its mint loses its hash too, the row's copy included (the export reads it).
  const lost = mergeStatementLines(both, oneLines).toUpdate.find((u) => u.id === lineId("org_1", "monerium:issue:ord-b"))!;
  assert.ok("txHash" in lost.patch && lost.patch.txHash === undefined);
  assert.deepEqual(lost.patch.statement!.links.txHashes, []);
});

await check("a PAID SEPA payout is a debit line plus a fee line when a fee was taken", () => {
  const inp = base();
  inp.transfers = [{ id: "t-1", userId: "u_1", quoteId: "q", rail: "sepa", state: "PAID", sendEur: 50.99, receiveEur: 50, recipientName: "Vermieter GmbH", recipientIban: "DE02120300000000202051", reference: "Miete September", txs: [{ step: "safe.redeem", hash: H(2) }], sepa: { mode: "sandbox", orderId: "ord-r", state: "processed" }, createdAt: "2026-09-05T08:00:00.000Z", updatedAt: "2026-09-05T10:00:00.000Z" } as any];
  const lines = projectStatementLines(inp);
  assert.equal(lines.length, 2);
  const [payout, fee] = lines.map((l) => l.statement!).sort((a, b) => a.amountCents - b.amountCents);
  assert.equal(payout.amountCents, -5000);
  assert.equal(payout.key, "transfer:t-1:payout");
  assert.equal(payout.reference, "Miete September");
  assert.equal(payout.links.orderId, "ord-r");
  assert.equal(fee.amountCents, -99);
  assert.equal(fee.key, "transfer:t-1:fee");
  assert.equal(fee.counterparty.name, "Zold");
});

await check("a line's days are the org's: 23:30 UTC on 31 December is 1 January in Berlin", () => {
  const inp = { ...base(), timeZone: "Europe/Berlin" };
  inp.transfers = [{ id: "t-ny", userId: "u_1", quoteId: "q", rail: "sepa", state: "PAID", sendEur: 50, receiveEur: 50, recipientName: "Vermieter GmbH", reference: "Miete", txs: [{ step: "safe.redeem", hash: H(9) }], sepa: { mode: "sandbox", orderId: "ord-ny", state: "processed" }, createdAt: "2026-12-31T23:30:00.000Z", updatedAt: "2026-12-31T23:30:00.000Z" } as any];
  const [line] = projectStatementLines(inp);
  assert.equal(line.statement!.bookingDate, "2027-01-01");
  assert.equal(line.statement!.valueDate, "2027-01-01");
  const utc = projectStatementLines({ ...inp, timeZone: "UTC" })[0].statement!;
  assert.equal(utc.valueDate, "2026-12-31", "the same instant is still 31 December in UTC");
});

await check("a CREATED or DEBITED transfer produces no line — money that has not left is not a movement", () => {
  const inp = base();
  inp.transfers = [
    { id: "t-c", userId: "u_1", quoteId: "q", rail: "sepa", state: "CREATED", sendEur: 10, recipientName: "X", txs: [], createdAt: "2026-09-05T08:00:00.000Z", updatedAt: "2026-09-05T08:00:00.000Z" } as any,
    { id: "t-d", userId: "u_1", quoteId: "q", rail: "sepa", state: "DEBITED", sendEur: 10, recipientName: "X", txs: [], createdAt: "2026-09-05T08:00:00.000Z", updatedAt: "2026-09-05T08:00:00.000Z" } as any,
  ];
  assert.equal(projectStatementLines(inp).length, 0);
});

await check("a REFUNDED transfer is a debit and a reversal, with the deduction visible between them", () => {
  const inp = base();
  inp.transfers = [{ id: "t-r", userId: "u_1", quoteId: "q", rail: "sepa", state: "REFUNDED", sendEur: 40, recipientName: "Someone", recipientIban: "DE02120300000000202051", txs: [{ step: "safe.debit", hash: H(3) }, { step: "safe.refundTransfer", hash: H(4) }], error: "venue refused", refund: { amountEur: 39.5, recoveredFrom: "Safe-funded EURe", deductions: "€0.50 gas", at: "2026-09-07T12:00:00.000Z" }, auth: { authorizedAt: "2026-09-07T11:00:00.000Z" }, createdAt: "2026-09-07T10:00:00.000Z", updatedAt: "2026-09-07T12:00:00.000Z" } as any];
  // The whole send left the Safe: the step recovery reads as a full debit.
  inp.transfers[0].txs[0].step = "safe.transfer(orchestrator)";
  const lines = projectStatementLines(inp);
  assert.equal(lines.length, 2);
  const debit = lines.find((l) => l.statement!.key === "transfer:t-r:debit")!.statement!;
  const refund = lines.find((l) => l.statement!.key === "transfer:t-r:refund")!.statement!;
  assert.equal(debit.amountCents, -4000);
  assert.equal(debit.valueDate, "2026-09-07");
  assert.deepEqual(debit.links.txHashes, [H(3)]);
  assert.equal(refund.event, "sepa_out_reversal");
  assert.equal(refund.amountCents, 3950);
  assert.deepEqual(refund.links.txHashes, [H(4)]);
  assert.equal(debit.amountCents + refund.amountCents, -50, "the deduction is the net of the two lines");
});

const refunded = (id: string, amountEur: number, txs: { step: string; hash: string }[]) =>
  ({ id, userId: "u_1", quoteId: "q", rail: "sepa", state: "REFUNDED", sendEur: 10, receiveEur: 9.01, recipientName: "Someone", txs, error: "redeem refused", refund: { amountEur, recoveredFrom: "operator-resolved", deductions: amountEur ? "none" : "€0.99 not returned", at: "2026-09-08T12:00:00.000Z" }, createdAt: "2026-09-08T10:00:00.000Z", updatedAt: "2026-09-08T12:00:00.000Z" }) as any;

await check("a REFUNDED transfer that returned nothing still books what left the Safe, with no reversal", () => {
  const inp = base();
  inp.transfers = [refunded("t-z", 0, [{ step: "safe.transfer(fee)", hash: H(8) }])];
  const lines = projectStatementLines(inp);
  assert.equal(lines.length, 1, JSON.stringify(lines.map((l) => l.statement!.key)));
  const debit = lines[0].statement!;
  assert.equal(debit.key, "transfer:t-z:debit");
  assert.equal(debit.amountCents, -99, "the debit is what left the Safe: the fee, not the whole send");
});

await check("a REFUNDED transfer where nothing left the Safe books nothing", () => {
  const inp = base();
  inp.transfers = [refunded("t-n", 0, [])];
  assert.equal(projectStatementLines(inp).length, 0);
});

await check("a fee-only refund nets to zero: the fee out and the fee back", () => {
  const inp = base();
  inp.transfers = [refunded("t-f", 0.99, [{ step: "safe.transfer(fee)", hash: H(8) }, { step: "safe.refundTransfer", hash: H(9) }])];
  const lines = projectStatementLines(inp).map((l) => l.statement!);
  assert.deepEqual(lines.map((l) => [l.key, l.amountCents]), [["transfer:t-f:debit", -99], ["transfer:t-f:refund", 99]]);
});

const usdcDeposit = (over: any = {}) => ({
  id: "d-1", userId: "u_1", chainId: 31337, token: "USDC", txHash: H(5), logIndex: 3, amountUnits: "137000000", amountUsdc: 137, from: `0x${"bb".repeat(20)}`,
  receipt: { amountEur: 120.14, rate: 1.1403, rateProvider: "ecb via api.frankfurter.dev", rateAsOf: "2026-09-10", ratedAt: "2026-09-10T10:00:00.000Z", blockTimestamp: "2026-09-10T09:58:00.000Z" },
  holding: "converted", settledAt: "2026-09-10T10:00:00.000Z", settlementAsset: "EURE", creditedEur: 119.62, provider: "dex", rate: 1.1452, midRate: 1.1403, realisedGainEur: -0.52,
  conversion: { userOpHash: H(6), txHash: H(7), blockNumber: 12, at: "2026-09-10T10:02:00.000Z", amountInUnits: "137000000", gasCostWei: "1200", gasPaidBy: "sponsored" },
  paymentRequestId: "pr_1",
  txs: [{ step: "safe.swap(usdc->eure)", hash: H(7) }, { step: "userOperation", hash: H(6) }],
  detectedAt: "2026-09-10T10:00:00.000Z", updatedAt: "2026-09-10T10:02:30.000Z",
  ...over,
});

await check("a converted USDC deposit is a receipt line and a disposal line: the income once, then the realised gain", () => {
  const inp = base();
  inp.paymentRequests = [req()];
  inp.deposits = [usdcDeposit() as any];
  const lines = projectStatementLines(inp);
  assert.equal(lines.length, 2);
  const held = lines.find((l) => l.statement!.key === "deposit:d-1:held")!;
  const disposal = lines.find((l) => l.statement!.key === "deposit:d-1:disposal")!;
  assert.equal(held.statement!.event, "crypto_held");
  assert.equal(held.statement!.amountCents, 12014, "the receipt at its ECB value, not the credited EURe");
  assert.equal(held.txType, "invoice_payment");
  assert.equal(held.at, "2026-09-10T09:58:00.000Z", "the receipt is dated by the chain's block time");
  assert.deepEqual(held.statement!.links.txHashes, [H(5)]);
  assert.equal(held.statement!.unexecuted, undefined, "a receipt is not a swap figure");
  assert.equal(disposal.statement!.event, "crypto_disposal");
  assert.equal(disposal.statement!.amountCents, -52, "credited minus the receipt value");
  assert.equal(disposal.txType, "realised_loss", "never a second invoice_payment; a loss books as an expense");
  assert.equal(disposal.at, "2026-09-10T10:02:00.000Z", "the disposal is dated by the conversion's block time");
  assert.deepEqual(disposal.statement!.links.txHashes, [H(7)], "the conversion's chain tx — never only the userOp hash");
  assert.equal(disposal.statement!.links.userOpHash, H(6));
  assert.match(disposal.note!, /book value €120\.14 at receipt\) for €119\.62 EURe via dex/);
  assert.equal(held.statement!.reference, "RE-2026-0042");
  assert.equal(disposal.statement!.reference, "RE-2026-0042", "both lines name the invoice");
  assert.equal(held.statement!.counterparty.address, `0x${"bb".repeat(20)}`);
  assert.equal(held.statement!.amountCents + disposal.statement!.amountCents, 11962, "together they are the EURe that arrived");
  assert.equal(disposal.statement!.unexecuted, true);
  inp.swapsHaveExecuted = true;
  assert.equal(projectStatementLines(inp).find((l) => l.statement!.key === "deposit:d-1:disposal")!.statement!.unexecuted, undefined);
});

await check("a zero gain still books the disposal, at 0.00", () => {
  const inp = base();
  inp.deposits = [usdcDeposit({ creditedEur: 120.14, realisedGainEur: 0 }) as any];
  const d = projectStatementLines(inp).find((l) => l.statement!.key === "deposit:d-1:disposal")!;
  assert.equal(d.statement!.amountCents, 0);
  assert.equal(d.txType, "realised_gain");
});

await check("a USDC deposit held unconverted is one receipt line at its ECB value; with no rate there is NO line", () => {
  const inp = base();
  inp.deposits = [usdcDeposit({ id: "d-h", holding: "held", settlementAsset: "USDC", creditedEur: undefined, creditedUsdc: 137, conversion: undefined, provider: undefined, rate: undefined, realisedGainEur: undefined, txs: [] }) as any];
  const lines = projectStatementLines(inp);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].statement!.event, "crypto_held");
  assert.equal(lines[0].statement!.amountCents, 12014);
  assert.match(lines[0].note!, /ECB reference rate of 2026-09-10/);
  inp.deposits = [usdcDeposit({ id: "d-w", holding: "awaiting_approval", settlementAsset: "USDC", creditedEur: undefined, conversion: undefined, txs: [] }) as any];
  assert.deepEqual(projectStatementLines(inp).map((l) => l.statement!.key), ["deposit:d-w:held"], "waiting for a signature is still paid");
  inp.deposits = [usdcDeposit({ id: "d-nr", holding: "held", settlementAsset: "USDC", creditedEur: undefined, receipt: undefined, conversion: undefined, txs: [] }) as any];
  assert.equal(projectStatementLines(inp).length, 0, "no rate, no value, no line");
});

await check("an unsettled deposit has no line yet", () => {
  const inp = base();
  inp.deposits = [usdcDeposit({ settledAt: undefined, holding: "awaiting_approval", creditedEur: undefined, conversion: undefined, txs: [] }) as any];
  assert.equal(projectStatementLines(inp).length, 0);
});

await check("converted with no receipt value: ONE payment line at the measured proceeds", () => {
  const inp = base();
  inp.paymentRequests = [req()];
  inp.deposits = [usdcDeposit({ receipt: undefined, realisedGainEur: undefined }) as any];
  const lines = projectStatementLines(inp);
  assert.equal(lines.length, 1);
  const s = lines[0].statement!;
  assert.equal(s.key, "deposit:d-1:converted");
  assert.equal(s.event, "crypto_converted");
  assert.equal(s.amountCents, 11962);
  assert.equal(lines[0].txType, "invoice_payment");
  assert.deepEqual(s.links.txHashes, [H(5), H(7)]);
  assert.match(lines[0].note!, /no ECB reference rate/);
});

await check("a partial fill books its own disposal; the rest's disposal follows, and the lines sum to what arrived", () => {
  const inp = base();
  const p1 = { creditedEur: 32.3, receiptPortionEur: 32.44, provider: "dex", rate: 1.1452, conversion: { txHash: H(30), at: "2026-09-10T10:01:00.000Z", amountInUnits: "37000000" } };
  inp.deposits = [usdcDeposit({ holding: "held", creditedEur: undefined, conversion: undefined, partials: [p1], txs: [{ step: "safe.swap(usdc->eure)", hash: H(30) }] }) as any];
  const held = projectStatementLines(inp).map((l) => l.statement!);
  assert.deepEqual(held.map((x) => [x.key, x.amountCents]), [["deposit:d-1:held", 12014], ["deposit:d-1:disposal:p1", -14]]);
  assert.deepEqual(held[1].links.txHashes, [H(30)]);

  inp.deposits = [usdcDeposit({ partials: [p1], conversion: { ...usdcDeposit().conversion, amountInUnits: "100000000" },
    txs: [{ step: "safe.swap(usdc->eure)", hash: H(30) }] }) as any];
  const all = projectStatementLines(inp).map((l) => l.statement!);
  assert.deepEqual(all.map((x) => x.key), ["deposit:d-1:held", "deposit:d-1:disposal:p1", "deposit:d-1:disposal"]);
  assert.equal(all.reduce((n, x) => n + x.amountCents, 0), 11962, "the receipt and both disposals are the EURe that arrived");
  assert.ok(!all[2].links.txHashes.includes(H(30)), "the partial's swap is on its own line, not the final one");
});

await check("a deposit already booked as one :converted line gets no receipt or disposal line beside it", () => {
  const inp = base();
  const legacy = projectStatementLines({ ...inp, deposits: [usdcDeposit({ receipt: undefined }) as any] });
  inp.deposits = [usdcDeposit() as any];
  const { toAdd } = mergeStatementLines(legacy, projectStatementLines(inp));
  assert.equal(toAdd.length, 0, "the income would be counted twice");
  // A first part booked at its proceeds blocks a receipt valued later just the same.
  const p1 = { creditedEur: 32.3, provider: "dex", rate: 1.1452, conversion: { txHash: H(30), at: "2026-09-10T10:01:00.000Z", amountInUnits: "37000000" } };
  const partLegacy = projectStatementLines({ ...inp, deposits: [usdcDeposit({ receipt: undefined, holding: "held", creditedEur: undefined, conversion: undefined, partials: [p1], txs: [] }) as any] });
  assert.deepEqual(partLegacy.map((l) => l.statement!.key), ["deposit:d-1:converted:p1"]);
  const valuedLater = projectStatementLines({ ...inp, deposits: [usdcDeposit({ holding: "held", creditedEur: undefined, conversion: undefined, partials: [p1], txs: [] }) as any] });
  assert.equal(mergeStatementLines(partLegacy, valuedLater).toAdd.length, 0, "no receipt beside a part already booked as the payment");
});

await check("a receipt tied to an invoice after it was written is refreshed to the invoice's payment", () => {
  const inp = base();
  const before = projectStatementLines({ ...inp, deposits: [usdcDeposit({ paymentRequestId: undefined }) as any] });
  inp.invoices = [{ id: "inv_1", orgId: "org_1", issued: { number: "RE-1" } } as any];
  const after = projectStatementLines({ ...inp, deposits: [usdcDeposit({ paymentRequestId: undefined, invoiceId: "inv_1" }) as any] });
  const { toAdd, toUpdate } = mergeStatementLines(before, after);
  assert.equal(toAdd.length, 0);
  const held = toUpdate.find((u) => u.id === before.find((l) => l.statement!.key === "deposit:d-1:held")!.id)!;
  assert.equal(held.patch.txType, "invoice_payment");
  assert.ok(!toUpdate.some((u) => u.patch.txType && u.id !== held.id), "the disposal keeps its type");
});

await check("USDC nobody invoiced or asked for is money in, as the same EURe would be; a pay link's or an invoice's is the payment", () => {
  const inp = base();
  inp.deposits = [usdcDeposit({ paymentRequestId: undefined }) as any];
  assert.equal(projectStatementLines(inp).find((l) => l.statement!.key === "deposit:d-1:held")!.txType, "transfer_in");
  inp.deposits = [usdcDeposit({ paymentRequestId: undefined, receipt: undefined }) as any];
  assert.equal(projectStatementLines(inp)[0].txType, "transfer_in", "the proceeds line too");
  inp.paymentRequests = [req()];
  inp.deposits = [usdcDeposit() as any];
  assert.equal(projectStatementLines(inp).find((l) => l.statement!.key === "deposit:d-1:held")!.txType, "invoice_payment");
  inp.paymentRequests = [];
  inp.invoices = [{ id: "inv_1", orgId: "org_1", issued: { number: "RE-1" } } as any];
  inp.deposits = [usdcDeposit({ paymentRequestId: undefined, invoiceId: "inv_1" }) as any];
  assert.equal(projectStatementLines(inp).find((l) => l.statement!.key === "deposit:d-1:held")!.txType, "invoice_payment");
});

await check("EURe sent from another wallet is one line dated by the block; a mint, a swap's output and a refund are not lines of their own", () => {
  const inp = base();
  const eure = (over: any) => ({ userId: "u_1", chainId: 31337, token: "EURE", logIndex: 0, amountUnits: "100000000000000000000", amountEur: 100, creditedEur: 100,
    settlementAsset: "EURE", holding: "none", settledAt: "2026-10-03T16:00:00.000Z", txs: [], detectedAt: "2026-10-03T16:00:00.000Z", updatedAt: "2026-10-03T16:00:00.000Z", ...over });
  inp.deposits = [
    eure({ id: "e-wallet", txHash: H(20), from: `0x${"22".repeat(20)}`, arrivedAt: "2026-10-02T23:50:26.000Z" }),
    eure({ id: "e-mint", txHash: H(21), from: `0x${"00".repeat(20)}` }),
    eure({ id: "e-swap", txHash: H(7), from: `0x${"cc".repeat(20)}` }),
    eure({ id: "e-refund", txHash: H(22), from: `0x${"dd".repeat(20)}` }),
    usdcDeposit() as any,
  ] as any;
  inp.transfers = [{ id: "t-r", userId: "u_1", txs: [{ step: "safe.refundTransfer", hash: H(22) }] } as any];
  const lines = projectStatementLines(inp).filter((l) => l.statement!.event === "eure_in");
  assert.equal(lines.length, 1, JSON.stringify(lines.map((l) => l.statement!.links)));
  const s = lines[0].statement!;
  assert.equal(s.amountCents, 10000);
  assert.equal(s.valueDate, "2026-10-02", "the block's day, not the day a late scan found it");
  assert.equal(s.counterparty.address, `0x${"22".repeat(20)}`);
  assert.deepEqual(s.links.txHashes, [H(20)]);
  assert.equal(lines[0].txType, "transfer_in");
});

await check("another userOp's EURe in a conversion's bundle is a line; the conversion's own output is not", () => {
  const inp = base();
  const eure = (over: any) => ({ userId: "u_1", chainId: 31337, token: "EURE", amountUnits: "50000000000000000000", amountEur: 50, creditedEur: 50,
    settlementAsset: "EURE", holding: "none", settledAt: "2026-10-03T16:00:00.000Z", txs: [], detectedAt: "2026-10-03T16:00:00.000Z", updatedAt: "2026-10-03T16:00:00.000Z", ...over });
  inp.deposits = [
    usdcDeposit({ txs: [{ step: "safe.swap(usdc->eure)", hash: H(7), outputLogIndexes: [4] }, { step: "userOperation", hash: H(6) }] }) as any,
    eure({ id: "e-own", txHash: H(7), logIndex: 4, from: `0x${"cc".repeat(20)}` }),
    eure({ id: "e-cotenant", txHash: H(7), logIndex: 1, from: `0x${"44".repeat(20)}` }),
  ] as any;
  const lines = projectStatementLines(inp).filter((l) => l.statement!.event === "eure_in");
  assert.deepEqual(lines.map((l) => l.statement!.links.depositId), ["e-cotenant"]);
  assert.equal(lines[0].statement!.amountCents, 5000);
});

await check("a sweep is one Kursdifferenz / Restbeträge line for the month", () => {
  const inp = base();
  inp.sweeps = [{ id: "sw-1", userId: "u_1", month: "2026-09", depositIds: ["d-1", "d-2"], amountInUnits: "2310000", creditedEur: 2.01, provider: "dex", rate: 1.149, conversion: { txHash: H(9), at: "2026-10-01T06:00:00.000Z" }, txs: [], at: "2026-10-01T06:01:00.000Z" }];
  const lines = projectStatementLines(inp);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].statement!.event, "sweep");
  assert.equal(lines[0].statement!.reference, "Kursdifferenz / Restbeträge 2026-09");
  assert.equal(lines[0].statement!.amountCents, 201);
  assert.equal(lines[0].txType, "realised_gain");
});

await check("another user's records never leak into this account's lines", () => {
  const inp = base();
  inp.deposits = [usdcDeposit({ userId: "u_2" }) as any];
  inp.issueOrders = [{ orderId: "o-x", userId: "u_2", amountEur: 5, processedAt: "2026-09-03T09:00:00.000Z", recordedAt: "2026-09-03T09:00:00.000Z" }];
  assert.equal(projectStatementLines(inp).length, 0);
});

await check("the projection is deterministic and month filtering goes by value date", () => {
  const inp = base();
  inp.deposits = [usdcDeposit() as any];
  inp.issueOrders = [{ orderId: "o-1", userId: "u_1", amountEur: 5, processedAt: "2026-08-31T23:00:00.000Z", recordedAt: "2026-09-01T00:00:00.000Z" }];
  const a = projectStatementLines(inp, "x");
  const b = projectStatementLines(inp, "x");
  assert.deepEqual(a, b);
  assert.deepEqual(linesInMonth(a, "2026-09").map((l) => l.statement!.key), ["deposit:d-1:disposal", "deposit:d-1:held"]);
  assert.deepEqual(linesInMonth(a, "2026-08").map((l) => l.statement!.key), ["monerium:issue:o-1"]);
});

console.log("\nMerge (idempotency)");

await check("merging a projection into itself changes nothing; a changed fact is refreshed; a human's account code is kept", () => {
  const inp = base();
  inp.deposits = [usdcDeposit({ conversion: undefined, txs: [{ step: "safe.swap(usdc->eure)", hash: "0xmock-user-op-hash" }] }) as any];
  const first = projectStatementLines(inp);
  const same = mergeStatementLines(first, projectStatementLines(inp));
  assert.equal(same.toAdd.length, 0);
  assert.equal(same.toUpdate.length, 0);
  const existing = first.map((e) => ({ ...e, accountCode: "4000", accountCodeAuto: false, statement: { ...e.statement!, documentCode: "ABCDEFGHJKMNPQR" } }));
  inp.deposits = [usdcDeposit() as any]; // the bundler receipt arrived: a real tx hash
  const { toAdd, toUpdate } = mergeStatementLines(existing, projectStatementLines(inp));
  assert.equal(toAdd.length, 0);
  assert.equal(toUpdate.length, 1);
  assert.equal(toUpdate[0].patch.accountCode, undefined, "the patch never touches the account code");
  assert.deepEqual(toUpdate[0].patch.statement!.links.txHashes, [H(7)]);
  assert.equal(toUpdate[0].patch.statement!.documentCode, "ABCDEFGHJKMNPQR", "the Beleg code survives a refresh");
});

console.log("\nWriter against the store");

const { initStore, store } = await import("../services/api/src/store.js");
const { writeStatementLines, writeStatementLinesFor, booksFor, noteMoneriumIssue } = await import("../services/api/src/bookkeeping/writer.js");
const imported = await import("../services/api/src/domain/safe-books.js");
const SAFE2 = `0x${"ab".repeat(20)}` as `0x${string}`;
await initStore();
const now = new Date().toISOString();
const user: any = { id: "u_1", name: "Zoldenburg UG", country: "DE", kycStatus: "approved", address: SAFE, createdAt: "2026-01-01T00:00:00.000Z", passkey: { credentialId: "c" }, passkeySafe: { status: "active", address: SAFE } };
await store.addUser(user);
await store.addUser({ ...user, id: "u_orphan", passkey: { credentialId: "c_u_orphan" }, address: `0x${"cc".repeat(20)}` });
await store.addOrganisation({ id: "org_1", type: "business", name: "Zoldenburg UG", plan: "business", reporting: { currency: "EUR", timeZone: "Europe/Berlin", costBasisMethod: "FIFO" }, verifications: {}, createdAt: now, updatedAt: now });
await store.addAccount({ id: "acc_1", orgId: "org_1", currency: "EUR", label: "EUR", status: "active", provider: "monerium", identifier: { iban: "EE382200221020145685" }, address: SAFE, backingUserId: "u_1", createdAt: now, updatedAt: now });
await store.addCryptoDeposit(usdcDeposit({ paymentRequestId: undefined }) as any);

await check("the writer maps a user to the org whose EUR account their Safe backs; a user with none writes nothing", async () => {
  assert.deepEqual(await booksFor("u_1"), { orgId: "org_1", accountId: "acc_1", since: "2026-01-01T00:00:00.000Z" });
  assert.equal(await booksFor("u_orphan"), undefined);
  assert.deepEqual(await writeStatementLinesFor((await store.findUser("u_orphan"))!), { added: 0, updated: 0 });
});

await check("a Safe connected to a company books there, from when its books start; a Zold-deployed Safe from its creation", async () => {
  await store.addUser({ ...user, id: "u_both", passkey: { credentialId: "c_u_both" }, address: `0x${"dd".repeat(20)}`, passkeySafe: { ...user.passkeySafe, createdAt: "2026-09-01T00:00:00.000Z" } });
  await store.addOrganisation({ id: "org_p", type: "personal", name: "Me", plan: "starter", reporting: { currency: "EUR", timeZone: "Europe/Berlin", costBasisMethod: "FIFO" }, verifications: {}, createdAt: now, updatedAt: now });
  await store.addOrganisation({ id: "org_b", type: "business", name: "Co", plan: "business", reporting: { currency: "EUR", timeZone: "Europe/Berlin", costBasisMethod: "FIFO" }, verifications: {}, createdAt: now, updatedAt: now });
  await store.addAccount({ id: "acc_p", orgId: "org_p", currency: "EUR", label: "EUR", status: "active", provider: "monerium", identifier: {}, address: `0x${"dd".repeat(20)}`, backingUserId: "u_both", createdAt: now, updatedAt: now });
  await store.addAccount({ id: "acc_b", orgId: "org_b", currency: "EUR", label: "EUR", status: "active", provider: "monerium", identifier: {}, address: `0x${"dd".repeat(20)}`, backingUserId: "u_both", createdAt: now, updatedAt: now });
  assert.deepEqual(await booksFor("u_both"), { orgId: "org_b", accountId: "acc_b", since: "2026-09-01T00:00:00.000Z" }, "no recorded date: worked out from the Safe");
  await store.updateAccount("acc_b", { backedSince: "2026-09-05T00:00:00.000Z" });
  assert.equal((await booksFor("u_both"))!.since, "2026-09-05T00:00:00.000Z", "a recorded date wins");
});

await check("an imported Safe's books start when it got its IBAN here, else at the import; the IBAN date is stamped by the store", async () => {
  const { safeBooksStart } = imported;
  const base = { createdAt: "2026-01-01T00:00:00.000Z", passkeySafe: { createdAt: "2026-01-02T00:00:00.000Z" } } as any;
  assert.equal(safeBooksStart(base), "2026-01-02T00:00:00.000Z", "deployed by Zold: from its creation");
  const imp = { ...base, passkeySafe: { ...base.passkeySafe, importedAt: "2026-05-01T00:00:00.000Z" } };
  assert.equal(safeBooksStart(imp), "2026-05-01T00:00:00.000Z", "imported, no IBAN: from the import");
  assert.equal(safeBooksStart({ ...imp, ibanSince: "2026-06-01T00:00:00.000Z" }), "2026-06-01T00:00:00.000Z", "imported: from the IBAN");
  await store.addUser({ ...user, id: "u_iban", passkey: { credentialId: "c_u_iban" }, address: `0x${"ee".repeat(20)}`, iban: "" } as any);
  assert.equal((await store.findUser("u_iban"))!.ibanSince, undefined);
  await store.updateUser("u_iban", { iban: "EE382200221020145685" });
  const first = (await store.findUser("u_iban"))!.ibanSince;
  assert.ok(first, "a new IBAN stamps its date");
  await store.updateUser("u_iban", { iban: "EE382200221020145685", name: "x" });
  assert.equal((await store.findUser("u_iban"))!.ibanSince, first, "the same IBAN again keeps it");
});

await check("lines from before the Safe's books start are not written", async () => {
  await store.addUser({ ...user, id: "u_imp", passkey: { credentialId: "c_u_imp" }, address: SAFE2, passkeySafe: { ...user.passkeySafe, address: SAFE2, importedAt: "2026-09-10T09:59:00.000Z" } });
  await store.addOrganisation({ id: "org_imp", type: "business", name: "Imp", plan: "business", reporting: { currency: "EUR", timeZone: "Europe/Berlin", costBasisMethod: "FIFO" }, verifications: {}, createdAt: now, updatedAt: now });
  await store.addAccount({ id: "acc_imp", orgId: "org_imp", currency: "EUR", label: "EUR", status: "active", provider: "monerium", identifier: {}, address: SAFE2, backingUserId: "u_imp", backedSince: "2026-09-10T10:03:00.000Z", createdAt: now, updatedAt: now });
  await store.addCryptoDeposit(usdcDeposit({ id: "d-old", userId: "u_imp", txHash: H(40), paymentRequestId: undefined }) as any);
  await writeStatementLinesFor((await store.findUser("u_imp"))!);
  assert.equal((await store.ledgerOf("org_imp")).length, 0, "the receipt (09:58) and the disposal (10:02) are both before the books start at 10:03");
  await store.updateAccount("acc_imp", { backedSince: "2026-09-10T09:00:00.000Z" });
  await writeStatementLinesFor((await store.findUser("u_imp"))!);
  assert.equal((await store.ledgerOf("org_imp")).length, 2, "the receipt and the disposal");
});

await check("first run writes the receipt and the disposal with rule-mapped codes; a second run adds nothing", async () => {
  const r1 = await writeStatementLines();
  assert.equal(r1.added, 2);
  const row = (await store.ledgerOf("org_1")).find((e) => e.statement!.key === "deposit:d-1:held")!;
  assert.ok(row, "the receipt line");
  assert.ok((await store.ledgerOf("org_1")).find((e) => e.statement!.key === "deposit:d-1:disposal"), "the disposal line");
  assert.equal(row.accountCodeAuto, true, "a default rule mapped it");
  assert.ok(row.accountCode, "invoice_payment maps to a default account");
  const r2 = await writeStatementLines();
  assert.deepEqual(r2, { added: 0, updated: 0 });
  assert.equal((await store.ledgerOf("org_1")).length, 2);
});

await check("a human's account code survives a later fact change; the Monerium issue snapshot is recorded once", async () => {
  const row = (await store.ledgerOf("org_1")).find((e) => e.statement!.key === "deposit:d-1:held")!;
  await store.updateLedgerEntry(row.id, { accountCode: "4100", accountCodeAuto: false });
  const rec = await noteMoneriumIssue({ id: "ord-9", kind: "issue", amount: "20.00", address: SAFE, memo: "hello", meta: { state: "processed", processedAt: "2026-09-12T08:00:00.000Z" }, counterpart: { identifier: { iban: "DE02120300000000202051" }, details: { name: "Kunde AG" } } }, { kind: "user", user });
  assert.ok(rec);
  assert.equal((await noteMoneriumIssue({ id: "ord-9", kind: "issue", amount: "999", address: SAFE, meta: { state: "processed" } }, { kind: "user", user }))!.amountEur, 20, "the first snapshot wins");
  const r = await writeStatementLines();
  assert.equal(r.added, 1);
  const rows = await store.ledgerOf("org_1");
  assert.equal(rows.length, 3);
  assert.equal(rows.find((e) => e.statement!.key === "deposit:d-1:held")!.accountCode, "4100");
  const sepa = rows.find((e) => e.statement!.key === "monerium:issue:ord-9")!;
  assert.equal(sepa.statement!.counterparty.iban, "DE02120300000000202051");
  assert.equal(sepa.amount, "20.00");
});

await check("an invoice payment's VAT follows what it put against the invoice, cumulatively", () => {
  let n = 0;
  const entry = (invoiceId: string, amountCents: number, links: Record<string, unknown>, txType = "invoice_payment") =>
    ({ txType, at: "2026-11-27", direction: "in", asset: "EUR", amount: String(amountCents / 100), tags: [],
       statement: { key: `k${String(++n).padStart(2, "0")}`, valueDate: `2026-11-${String(n).padStart(2, "0")}`, amountCents,
         links: { invoiceId, txHashes: [], ...links } } }) as never;
  const invoices = new Map<string, { grossCents: number; vatCents: number; settledCents?: Record<string, number> }>([
    ["crypto", { grossCents: 11900, vatCents: 1900, settledCents: { "deposit:d1": 11900 } }],
    ["parts", { grossCents: 11900, vatCents: 1900, settledCents: { "deposit:d3": 11900 } }],
    ["over", { grossCents: 11900, vatCents: 1900, settledCents: { "monerium:o1": 6000, "monerium:o2": 6000 } }],
    ["exact", { grossCents: 11906, vatCents: 1901, settledCents: { "monerium:o3": 5953, "monerium:o4": 5953 } }],
    ["manual", { grossCents: 11900, vatCents: 1900 }],
  ]);
  const quoted = entry("crypto", 11960, { depositId: "d1" });           // USDC valued €0.60 above its quote
  const gain = entry("crypto", 60, { depositId: "d1" }, "realised_gain");
  const partA = entry("parts", 6001, { depositId: "d3" });              // one receipt booked in two lines
  const partB = entry("parts", 6000, { depositId: "d3" });
  const over1 = entry("over", 6000, { orderId: "o1", depositId: "mint1" }, "transfer_in"); // two SEPA credits, €1 over
  const over2 = entry("over", 6000, { orderId: "o2", depositId: "mint2" }, "transfer_in");
  const ex1 = entry("exact", 5953, { orderId: "o3" }, "transfer_in");  // two halves that add up exactly
  const ex2 = entry("exact", 5953, { orderId: "o4" }, "transfer_in");
  const manual = entry("manual", 11900, {});                          // linked by hand, no settlement
  const split = vatSplits([quoted, gain, partA, partB, over1, over2, ex1, ex2, manual], invoices);
  const vat = (...es: never[]) => es.reduce((t, e) => t + split.get(e)!.vatCents, 0);
  assert.deepEqual(split.get(quoted), { netCents: 10060, vatCents: 1900 }, "the invoiced VAT, not more");
  assert.equal(split.get(gain), undefined, "a gain is not revenue with VAT in it");
  assert.equal(vat(partA, partB), 1900, "two lines of one receipt share its VAT");
  assert.equal(vat(over1, over2), 1900, "an overpayment carries no VAT");
  assert.equal(vat(ex1, ex2), 1901, "installments add up to the invoiced VAT, not a cent more");
  assert.deepEqual(split.get(manual), { netCents: 10000, vatCents: 1900 });
  const row = ledgerExportRows([manual], invoices)[0];
  assert.equal(row.netValue, "100.00");
  assert.equal(row.vatValue, "19.00");
  assert.ok(LEDGER_EXPORT_COLUMNS.includes("vatValue" as never));
});

console.log(`\nstatement-lines: ${passed} checks passed${process.exitCode ? " (with failures)" : ""}`);
