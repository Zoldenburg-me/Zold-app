/**
 * A SEPA payout sends the memo stored when its transfer was built, and settles
 * when Monerium echoes that memo back.
 *
 * The gap this closes (board #167): execution recomputed the memo, so a
 * transfer built under an older paymentMemo format (the full transfer id, for
 * an empty reference or one that folds to nothing like "€€€") was refused by
 * redeemToIban before any order and sat in MANUAL_REVIEW with 0 orders, on the
 * daily cap. Rows here are written as such a build left them, then reloaded
 * from disk as a restart would.
 *
 * The real executor, redeemToIban and pollRedeemOrdersOnce on a temp store.
 * Stubbed: Monerium's POST /orders and GET /orders/:id (no network), and the
 * authorizer bytecode read (no chain). Fee 0 but in one refusal, which stops
 * before the fee, so no Safe UserOperation runs.
 * NOT PROVEN HERE: what Monerium or the payee's bank shows for the memo.
 *
 *   npm run sepa-memo:test
 */
// Must be first: pins chain and keys.
import "./_local-chain.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

// A database this run created, whatever TRANSF_DB_PATH the shell exports.
process.env.TRANSF_DB_PATH = join(mkdtempSync(join(tmpdir(), "zold-sepa-memo-")), "db.json");
process.env.SEPA_FEE_EUR = "0";
// A live deployment: without it the executor refuses before the fee debit.
process.env.MONERIUM_CLIENT_ID = "sepa-memo-client";
process.env.MONERIUM_CLIENT_SECRET = "sepa-memo-secret";

const { initStore, store } = await import("../services/api/src/store.js");
const { executeSepaTransfer } = await import("../services/api/src/orchestrator.js");
const { MoneriumClient } = await import("../services/api/src/adapters/monerium-client.js");
const { pollRedeemOrdersOnce, redeemToIban } = await import("../services/api/src/adapters/monerium-sandbox.js");
const { MONERIUM } = await import("../services/api/src/config.js");
const { moneriumRedeemMessage, paymentMemo } = await import("../services/api/src/sepa.js");
const chain = await import("../services/api/src/chain.js");

await initStore();
(chain.publicClient as any).getBytecode = async () => undefined;

const device = privateKeyToAccount(generatePrivateKey());
const SAFE = "0x00000000000000000000000000000000000000b1";
const TO = "0x0000000000000000000000000000000000000002";
const IBAN = "DE89370400440532013000";
const stamp = new Date().toISOString();
await store.addUser({
  id: "u-memo",
  name: "Memo Test",
  country: "DE",
  kycStatus: "approved",
  iban: "",
  address: SAFE,
  authorizerAddress: device.address,
  passkeySafe: { status: "active", address: SAFE },
  createdAt: stamp,
} as any);

/** Monerium's side: what each order carried, and the memo its read echoes. */
const placed = new Map<string, any>();
let echo: (body: any) => string | undefined = (body) => body.memo;
(MoneriumClient.prototype as any).placeOrder = async (body: any) => {
  const id = `ord-${placed.size + 1}`;
  placed.set(id, body);
  return { id, state: "placed" };
};
(MoneriumClient.prototype as any).getOrder = async (id: string) => {
  const body = placed.get(id);
  return {
    id,
    kind: "redeem",
    currency: "eur",
    amount: body.amount,
    address: body.address,
    chain: MONERIUM.chain,
    counterpart: body.counterpart,
    memo: echo(body),
    state: "processed",
    meta: { state: "processed" },
  };
};

const deadline = () => Math.floor(Date.now() / 1000) + 120;

/** A transfer as the builder left it, with `memo` as the memo it stored. */
async function built(id: string, reference: string | undefined, memo: string, sendEur = 40) {
  const d = deadline();
  await store.addTransfer({
    id,
    userId: "u-memo",
    quoteId: `q-${id}`,
    rail: "sepa",
    recipientName: "Recipient Name",
    recipientIban: IBAN,
    ...(reference !== undefined ? { reference } : {}),
    state: "CREATED",
    sendEur,
    receiveEur: 40,
    receiveKes: 0,
    fundingSource: "safe",
    txs: [],
    moneriumRedeem: { ...moneriumRedeemMessage(40, IBAN, stamp), memo, signature: "0x1234" },
    auth: {
      to: TO,
      amountWei: chain.eur.toWei(sendEur).toString(),
      destination: chain.destinationCommitment("sepa", { iban: IBAN, name: "Recipient Name" }),
      deadline: d,
      authorizedAt: stamp,
    },
    createdAt: stamp,
    updatedAt: stamp,
  } as any);
  return d;
}

async function send(id: string, d: number) {
  const t = (await store.findTransfer(id))!;
  const signature = await device.signTypedData(
    chain.paymentAuthorizationTypedData({
      account: SAFE,
      amountWei: BigInt(t.auth!.amountWei),
      to: TO,
      transferId: chain.transferIdHash(id),
      destination: t.auth!.destination as `0x${string}`,
      deadline: d,
    }) as any,
  );
  return executeSepaTransfer(t, (await store.findUser("u-memo"))!, { deadline: d, signature });
}

let n = 0;
const ok = (label: string) => console.log(`  ok  ${++n}. ${label}`);

// (a) and (b): built under the full-id format, reference empty or folding to nothing.
const cases: Array<[string, string | undefined]> = [
  ["11111111-2222-4333-8444-555555555555", undefined],
  ["22222222-3333-4444-8555-666666666666", ""],
  ["33333333-4444-4555-8666-777777777777", "€€€"],
];
const deadlines: number[] = [];
for (const [id, ref] of cases) deadlines.push(await built(id, ref, `Powered by Zold ${id}`));
// A crash after the build: the next process reads the rows back from disk.
await initStore();
for (const [i, [id, ref]] of cases.entries()) {
  assert.notEqual(paymentMemo(id, ref), `Powered by Zold ${id}`, "the stored memo is not what paymentMemo makes today");
  const after = await send(id, deadlines[i]);
  assert.equal(after.state, "PAYOUT_SUBMITTED", `${JSON.stringify(ref)}: ${after.error}`);
  const order = placed.get(after.sepa!.orderId!);
  assert.equal(order.memo, `Powered by Zold ${id}`, "the order carries the stored memo");
  ok(`reference ${JSON.stringify(ref)} built under the old format: one order, carrying the stored memo, after a restart`);
}
await pollRedeemOrdersOnce();
for (const [id] of cases) assert.equal((await store.findTransfer(id))!.state, "PAID", "Monerium's echo matches the stored memo");
ok("each settles PAID when Monerium echoes the stored memo");

// (c) A normal reference: built and sent today, the memo is unchanged.
const NORMAL = "44444444-5555-4666-8777-888888888888";
const memoNow = paymentMemo(NORMAL, "INV-2026/0042");
assert.equal(memoNow, "INV-2026/0042 Powered by Zold 44444444");
const dNormal = await built(NORMAL, "INV-2026/0042", memoNow);
const normal = await send(NORMAL, dNormal);
assert.equal(normal.state, "PAYOUT_SUBMITTED", normal.error);
assert.equal(placed.get(normal.sepa!.orderId!).memo, memoNow);
// The payee as the company rail names them: the IBAN's country, last word last.
assert.deepEqual(placed.get(normal.sepa!.orderId!).counterpart.details, { firstName: "Recipient", lastName: "Name", country: "DE" });
{
  const { counterpartOf } = await import("../services/api/src/adapters/monerium-client.js");
  assert.deepEqual(counterpartOf("Anna Maria Huber", "AT611904300234573201").details, { firstName: "Anna Maria", lastName: "Huber", country: "AT" }, "an Austrian payee is not reported as German");
}
await pollRedeemOrdersOnce();
assert.equal((await store.findTransfer(NORMAL))!.state, "PAID");
ok("a normal reference sends and settles on the same memo as before");

// Fail closed: an echo that is not the stored memo is never PAID.
for (const [label, wrong] of [
  ["a different memo", () => "Powered by Zold 55555555"],
  ["no memo", () => undefined],
] as const) {
  const id = label === "no memo" ? "66666666-7777-4888-8999-000000000000" : "55555555-6666-4777-8888-999999999999";
  echo = wrong;
  const after = await send(id, await built(id, "", `Powered by Zold ${id}`));
  assert.equal(after.state, "PAYOUT_SUBMITTED", after.error);
  await pollRedeemOrdersOnce();
  const end = (await store.findTransfer(id))!;
  assert.equal(end.state, "MANUAL_REVIEW", `Monerium echoing ${label}`);
  assert.match(end.error ?? "", /does not match this transfer \(payment memo/);
  ok(`Monerium echoing ${label} holds the transfer in review, never PAID`);
}

// No stored memo, or a blank one, refuses before the fee debit and any order:
// FAILED, so the daily cap is released.
for (const [id, memo] of [
  ["77777777-8888-4999-8aaa-bbbbbbbbbbbb", undefined],
  ["88888888-9999-4aaa-8bbb-cccccccccccc", ""],
  ["99999999-aaaa-4bbb-8ccc-dddddddddddd", "  "],
] as const) {
  const d = await built(id, "", "");
  await store.updateTransfer(id, { moneriumRedeem: { ...(await store.findTransfer(id))!.moneriumRedeem!, memo } as any });
  const before = placed.size;
  const after = await send(id, d);
  assert.equal(placed.size, before, "no order without a stored memo");
  assert.equal(after.state, "FAILED", after.error);
  assert.match(after.error ?? "", /no signed payment reference/);
  assert.ok(!after.txs.some((t) => t.step.startsWith("monerium.redeem")), "no redeem was attempted");
  ok(`a transfer that stored memo ${JSON.stringify(memo)} places no order and fails`);
}

// With a fee to take, a blank memo still refuses first: the transfer never
// reaches DEBITED and records no fee step.
{
  const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const d = await built(id, "", "  ", 41.5);
  const states: string[] = [];
  const update = store.updateTransfer.bind(store);
  (store as any).updateTransfer = (tid: string, patch: any) => {
    if (tid === id && patch.state) states.push(patch.state);
    return update(tid, patch);
  };
  const before = placed.size;
  try {
    const after = await send(id, d);
    assert.equal(after.state, "FAILED", after.error);
    assert.match(after.error ?? "", /no signed payment reference/);
  } finally { (store as any).updateTransfer = update; }
  assert.ok(!states.includes("DEBITED"), `reached ${states.join(" -> ")}`);
  assert.ok(!(await store.findTransfer(id))!.txs.some((t) => /fee/.test(t.step)), "a fee step was recorded");
  assert.equal(placed.size, before, "an order was placed");
  ok("with a fee > 0, a blank stored memo fails before the fee debit: never DEBITED, no fee taken");
}

// redeemToIban refuses a memo that is not the one the authorization carries.
{
  const auth = { ...moneriumRedeemMessage(40, IBAN, new Date().toISOString()), memo: "Powered by Zold 12345678", signature: "0x1234" as const };
  const before = placed.size;
  await assert.rejects(
    redeemToIban((await store.findUser("u-memo"))!, 40, { iban: IBAN, firstName: "R", lastName: "N", country: "DE" }, "Powered by Zold 87654321", auth),
    /does not match this payout/,
  );
  assert.equal(placed.size, before, "an order was placed");
  ok("redeemToIban refuses a memo that differs from the authorization's");
}

console.log(`\nSEPA STORED MEMO TEST PASSED — ${n} checks`);
process.exit(0);
