/**
 * Send links: the payer sets a limit and shares a link; the payee fills in an
 * amount within it, what it was for and where to be paid; the payer pays it
 * from the app's own send screens and ties that payment to the link, which
 * then follows the payment to PAID.
 *
 * In-process routers, no chain, no Monerium.
 *
 * Run: npm run send-link:test
 */
import "./_test-env.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
process.env.TRANSF_CHAIN_ID = "31337";
process.env.TRANSF_RPC_URL ??= "http://127.0.0.1:18545";
process.env.LOCAL_HARNESS = "";
process.env.CRYPTO_SEND_ENABLED = "1";

const { initStore, store } = await import("../services/api/src/store.js");

const { resolveOrg } = await import("../services/api/src/routes/org-context.js");
const { createInvoiceLinkRouter, notifyRequester } = await import("../services/api/src/routes/business/invoice-links.js");
const { createInvoiceRoutes } = await import("../services/api/src/routes/business/invoices.js");
const { CHAIN_ID } = await import("../services/api/src/config.js");

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`FAIL  ${name}\n      ${(err as Error).stack}`); process.exitCode = 1; }
};

await initStore();
const now = new Date().toISOString();
await store.addUser({ id: "u_tony", name: "Tony Payer", country: "DE", kycStatus: "approved", createdAt: now } as any);
await store.addUser({ id: "u_other", name: "Olive Other", country: "DE", kycStatus: "approved", createdAt: now } as any);
await store.addOrganisation({
  id: "org_p", type: "personal", name: "Tony Payer", legalName: "Tony Payer",
  address: { line1: "1 Main Street", postalCode: "10115", city: "Berlin", country: "DE" },
  reporting: { currency: "EUR", timeZone: "UTC", costBasisMethod: "FIFO" }, verifications: {},
  createdAt: now, updatedAt: now,
} as any);
await store.addOrganisation({
  id: "org_b", type: "business", name: "Tony GmbH", legalName: "Tony GmbH",
  address: { line1: "1 Main Street", postalCode: "10115", city: "Berlin", country: "DE" },
  reporting: { currency: "EUR", timeZone: "UTC", costBasisMethod: "FIFO" }, verifications: {},
  createdAt: now, updatedAt: now,
} as any);
await store.addMember({ id: "m_tony_b", orgId: "org_b", userId: "u_tony", email: "", role: "owner", status: "active", invitedAt: now, acceptedAt: now });
await store.addMember({ id: "m_tony", orgId: "org_p", userId: "u_tony", email: "", role: "owner", status: "active", invitedAt: now, acceptedAt: now });

const app = express();
app.use(express.json());
const requireSession = async (req: any, res: any) => {
  const id = req.header("x-user");
  if (id) return { userId: id };
  res.status(401).json({ error: "no session" });
  return undefined;
};
const ctxOf = async (req: any, res: any) => await resolveOrg(req, res, requireSession);
app.use("/api/orgs", createInvoiceRoutes({ ctxOf }));
app.use("/api/invoice-links", createInvoiceLinkRouter());
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((r) => server.once("listening", () => r()));
const API = `http://127.0.0.1:${(server.address() as any).port}`;
const call = async (method: string, p: string, asUser?: string, body?: unknown) => {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: { "content-type": "application/json", ...(asUser ? { "x-user": asUser } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: (await res.json().catch(() => ({}))) as any };
};
const newLink = async (maxTotal: string | number = "13", note?: string) => {
  const r = await call("POST", "/api/orgs/org_p/invoices", "u_tony", { sendLink: { maxTotal, ...(note ? { note } : {}) } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return { id: r.data.invoice.id as string, token: r.data.linkToken as string, linkPath: r.data.linkPath as string };
};
const IBAN = "DE89370400440532013000";
const OTHER_IBAN = "DE89370400440532013001";
const WALLET = `0x${"ab".repeat(20)}`;
const fill = (token: string, over: Record<string, unknown> = {}) =>
  call("POST", `/api/invoice-links/${token}/submit`, undefined, {
    amount: "11.45", forWhat: "Dinner at Lotti", name: "Bob Example", payTo: { kind: "bank", bank: { iban: IBAN } }, ...over,
  });
const listed = async (id: string) => (await call("GET", "/api/orgs/org_p/invoices", "u_tony")).data.invoices.find((i: any) => i.id === id);
let seq = 0;
const transfer = async (over: Record<string, unknown> = {}) => {
  const id = `tr_${++seq}`;
  await store.addTransfer({ id, userId: "u_tony", rail: "sepa", recipientName: "Bob Example", recipientIban: IBAN, sendEur: 11.45, receiveEur: 11.45, state: "CREATED", createdAt: new Date().toISOString(), updatedAt: now, ...over } as any);
  return id;
};
const cryptoSend = async (over: Record<string, unknown> = {}) => {
  const id = `cs_${++seq}`;
  const held = await store.holdDailyCap(`test:${id}`, 11.45, 1e9, () => 0);
  if (!held.ok) throw new Error("cap hold refused");
  await store.addCryptoSendUnderHold({ id, userId: "u_tony", to: WALLET, token: "EURE", amount: "11.45", capEur: 11.45, state: "SUBMITTED", deadline: Math.floor(Date.now() / 1000) + 600, createdAt: new Date().toISOString(), updatedAt: now, ...over } as any, held.holdId);
  return id;
};

console.log("\nMaking a send link");

await check("a send link is a euro link at /send/ with its limit in cents", async () => {
  const r = await call("POST", "/api/orgs/org_p/invoices", "u_tony", { sendLink: { maxTotal: "13,5", note: "Dinner" }, currency: "USD" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.match(r.data.linkPath, /^\/send\/.+/);
  assert.equal(r.data.invoice.currency, "EUR", "a send link is paid from euro whatever the request says");
  assert.deepEqual(r.data.invoice.sendLink, { maxTotal: "13.50", note: "Dinner" });
});

await check("a send link cannot have a password: its page has no password step", async () => {
  const r = await call("POST", "/api/orgs/org_p/invoices", "u_tony", { sendLink: { maxTotal: "20" }, password: "correct horse battery staple 42" });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.match(r.data.error, /cannot have a password/);
});

await check("a wallet send whose authorize answer was lost still ties, and the payee's page sees it paid", async () => {
  const l = await newLink("13");
  await fill(l.token, { payTo: { kind: "wallet", chainId: CHAIN_ID, address: WALLET } });
  const unsigned = await cryptoSend({ state: "CREATED" });
  const r = await call("POST", `/api/orgs/org_p/invoices/${l.id}/paying`, "u_tony", { cryptoSendId: unsigned });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await call("GET", `/api/invoice-links/${l.token}`)).data.invoice.state, "SUBMITTED", "unsigned: nothing is on its way yet");
  assert.equal((await store.findInvoice(l.id))?.state, "PAYING", "but the payer's side keeps Pay off");
  await store.updateCryptoSend(unsigned, { state: "SUBMITTED" });
  assert.equal((await call("GET", `/api/invoice-links/${l.token}`)).data.invoice.state, "PAYING", "signed: on its way");
  await store.updateCryptoSend(unsigned, { state: "SENT", txHash: `0x${"aa".repeat(32)}` as `0x${string}` });
  assert.equal((await call("GET", `/api/invoice-links/${l.token}`)).data.invoice.state, "PAID", "the payee's own read follows the payment");
});

await check("a send link is made only in a personal org", async () => {
  const r = await call("POST", "/api/orgs/org_b/invoices", "u_tony", { sendLink: { maxTotal: "13" } });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.match(r.data.error, /personal account/);
});

await check("a limit of zero, a word or over €10,000 is refused", async () => {
  for (const maxTotal of ["0", "abc", "10000.01", "1.234"]) {
    const r = await call("POST", "/api/orgs/org_p/invoices", "u_tony", { sendLink: { maxTotal } });
    assert.equal(r.status, 400, `${maxTotal}: ${JSON.stringify(r.data)}`);
  }
  const ok = await call("POST", "/api/orgs/org_p/invoices", "u_tony", { sendLink: { maxTotal: "10000" } });
  assert.equal(ok.status, 201);
});

await check("the link shows the note but never the limit, a hash or an org id", async () => {
  const l = await newLink("13.37", "Dinner");
  const r = await call("GET", `/api/invoice-links/${l.token}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.invoice.sendLink, { note: "Dinner" });
  assert.equal(r.data.invoice.payor.name, "Tony Payer");
  // Timestamps left out: "…:13.375Z" would match the limit by chance.
  const text = JSON.stringify(r.data, (_k, v) => (typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? undefined : v));
  assert.ok(!text.includes("13.37") && !text.includes("maxTotal"), text);
  assert.ok(!text.includes("linkTokenHash") && !text.includes("org_p") && !text.includes("m_tony"), text);
  assert.deepEqual(r.data.payoutChains.map((c: any) => c.chainId), [CHAIN_ID]);
});

console.log("\nFilling it in");

await check("one cent over the limit is refused; exactly the limit is taken", async () => {
  const l = await newLink("13");
  const over = await fill(l.token, { amount: "13.01" });
  assert.equal(over.status, 400);
  assert.equal(over.data.code, "OVER_LIMIT");
  assert.ok(!over.data.error.includes("13"), over.data.error);
  const at = await fill(l.token, { amount: "13" });
  assert.equal(at.status, 200, JSON.stringify(at.data));
  assert.equal(at.data.invoice.state, "SUBMITTED");
  assert.equal(at.data.invoice.total, "13.00");
});

await check("five amounts over the limit lock the link's submit; the limit never shows", async () => {
  const l = await newLink("13");
  for (let i = 0; i < 5; i++) assert.equal((await fill(l.token, { amount: "20" })).status, 400);
  const locked = await fill(l.token);
  assert.equal(locked.status, 429, JSON.stringify(locked.data));
  assert.ok(!JSON.stringify(locked.data).includes("13"), locked.data.error);
  assert.match(locked.data.error, /for a new link/);
});

await check("a filled-in link shows its destination masked; the payer's list has it in full", async () => {
  const l = await newLink("13");
  await fill(l.token);
  const pub = await call("GET", `/api/invoice-links/${l.token}`);
  assert.equal(pub.data.invoice.payTo.bank.iban, "DE89••••3000");
  assert.ok(!JSON.stringify(pub.data).includes(IBAN));
  assert.equal((await listed(l.id)).payTo.bank.iban, IBAN);
  const w = await newLink("13");
  await fill(w.token, { payTo: { kind: "wallet", chainId: CHAIN_ID, address: WALLET } });
  const wpub = await call("GET", `/api/invoice-links/${w.token}`);
  assert.ok(!JSON.stringify(wpub.data).toLowerCase().includes(WALLET), "wallet masked");
});

await check("what was filled in becomes one line, the name is the account holder, and the link locks", async () => {
  const l = await newLink("13");
  const r = await fill(l.token);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const inv = r.data.invoice;
  assert.deepEqual(inv.lines, [{ description: "Dinner at Lotti", quantity: "1", unitPrice: "11.45", amount: "11.45" }]);
  assert.equal(inv.supplier.orgName, "Bob Example");
  assert.match(inv.supplier.invoiceNumber, /^LINK-[0-9A-F-]{8}$/);
  assert.equal(inv.payTo.kind, "bank");
  assert.equal(inv.payTo.bank.iban, "DE89••••3000", "the answer is masked too");
  assert.equal((await store.findInvoice(l.id))?.payTo?.bank?.iban, IBAN, "stored in full for the payer");
  assert.equal(inv.payTo.bank.holderName, "Bob Example");
  const again = await fill(l.token, { amount: "1" });
  assert.equal(again.status, 409);
  assert.equal(again.data.error, "This link was already filled in.");
  assert.equal(again.data.invoice.total, "11.45", "the second try changed nothing");
});

await check("no reason, no name, a bad IBAN, no destination or a wallet on another chain is refused", async () => {
  const l = await newLink("13");
  for (const over of [
    { forWhat: "" },
    { name: "B" },
    { payTo: { kind: "bank", bank: { iban: "DE00 1234" } } },
    { payTo: undefined },
    { payTo: { kind: "wallet", chainId: 1, address: WALLET } },
    { amount: "0" },
    { amount: "11.456" },
  ]) {
    const r = await fill(l.token, over);
    assert.equal(r.status, 400, `${JSON.stringify(over)}: ${JSON.stringify(r.data)}`);
  }
  assert.equal((await store.findInvoice(l.id))?.state, "LINK_CREATED", "nothing refused moved the link");
});

await check("a wallet on this deployment's chain is taken", async () => {
  const l = await newLink("13");
  const r = await fill(l.token, { payTo: { kind: "wallet", chainId: CHAIN_ID, address: WALLET } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.invoice.payTo.kind, "wallet");
});

await check("a send link is paid in EURe: a wallet asking for USDC is refused, so /paying never ignores it", async () => {
  // Only the regular invoice link takes USDC on a euro invoice (parsePayTo's usdcOnEuro); /paying ties EURe sends only.
  const l = await newLink("13");
  const r = await fill(l.token, { payTo: { kind: "wallet", chainId: CHAIN_ID, address: WALLET, asset: "USDC" } });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.equal((await listed(l.id)).state, "LINK_CREATED", "nothing was filled in");
  // Nor can the payer choose USDC for one at Pay.
  assert.equal((await fill(l.token, { payTo: { kind: "wallet", chainId: CHAIN_ID, address: WALLET } })).status, 200);
  const pay = await call("POST", `/api/orgs/org_p/invoices/${l.id}/pay`, "u_tony", { payIn: "USDC" });
  assert.equal(pay.status, 400, JSON.stringify(pay.data));
  assert.equal(pay.data.error, "A send link is paid in EURe.");
  assert.equal((await listed(l.id)).state, "SUBMITTED", "no run was drafted");
});

await check("the email for a filled-in send link is the send-link one", async () => {
  const l = await newLink("13");
  await fill(l.token);
  const inv = (await store.findInvoice(l.id))!;
  // No confirmed email on file: told nothing, and the send-link path is taken without throwing.
  assert.equal(await notifyRequester(inv, { mailOn: true }), "no-email");
});

console.log("\nPaying it");

await check("a bank payment ties on only if it is the caller's, to the link's IBAN, for the link's amount", async () => {
  const l = await newLink("13");
  await fill(l.token);
  const path = `/api/orgs/org_p/invoices/${l.id}/paying`;
  assert.equal((await call("POST", path, "u_tony", { transferId: await transfer({ userId: "u_other" }) })).status, 404, "someone else's payment");
  assert.equal((await call("POST", path, "u_tony", { transferId: await transfer({ recipientIban: OTHER_IBAN }) })).status, 409, "another IBAN");
  assert.equal((await call("POST", path, "u_tony", { transferId: await transfer({ sendEur: 11.44, receiveEur: 11.44 }) })).status, 409, "a cent short");
  assert.equal((await call("POST", path, "u_tony", { transferId: await transfer({ state: "FAILED" }) })).status, 409, "a failed payment");
  assert.equal((await call("POST", path, "u_tony", { transferId: await transfer({ createdAt: now }) })).status, 409, "made before the link was filled in");
  assert.equal((await call("POST", path, "u_tony", { transferId: await transfer({ sendEur: 11.454, receiveEur: 11.454 }) })).status, 409, "a fraction of a cent over");
  assert.equal((await call("POST", path, "u_tony", { transferId: await transfer({ receiveEur: 10.95 }) })).status, 409, "a fee taken out of what arrives");
  assert.equal((await call("POST", path, "u_tony", {})).status, 400, "no payment named");
  assert.equal((await store.findInvoice(l.id))?.state, "SUBMITTED");

  const good = await transfer();
  const r = await call("POST", path, "u_tony", { transferId: good });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.invoice.state, "PAYING");
  assert.equal((await call("POST", path, "u_tony", { transferId: good })).status, 409, "already being paid");

  const l2 = await newLink("13");
  await fill(l2.token);
  const twice = await call("POST", `/api/orgs/org_p/invoices/${l2.id}/paying`, "u_tony", { transferId: good });
  assert.equal(twice.status, 409);
  assert.match(twice.data.error, /already pays another link/);

  await store.updateTransfer(good, { state: "PAID" } as any);
  assert.equal((await listed(l.id)).state, "PAID", "the link follows its transfer");
});

await check("a refunded bank payment puts the link back to pay", async () => {
  const l = await newLink("13");
  await fill(l.token);
  const t = await transfer();
  await call("POST", `/api/orgs/org_p/invoices/${l.id}/paying`, "u_tony", { transferId: t });
  await store.updateTransfer(t, { state: "REFUNDED" } as any);
  const inv = await listed(l.id);
  assert.equal(inv.state, "SUBMITTED");
  assert.equal(inv.payment?.transferId, undefined);
});

await check("a wallet payment ties on only to the link's address, in EURe, for exactly the amount", async () => {
  const l = await newLink("13");
  await fill(l.token, { payTo: { kind: "wallet", chainId: CHAIN_ID, address: WALLET } });
  const path = `/api/orgs/org_p/invoices/${l.id}/paying`;
  assert.equal((await call("POST", path, "u_tony", { cryptoSendId: await cryptoSend({ to: `0x${"cd".repeat(20)}` }) })).status, 409, "another address");
  assert.equal((await call("POST", path, "u_tony", { cryptoSendId: await cryptoSend({ token: "USDC" }) })).status, 409, "dollars");
  assert.equal((await call("POST", path, "u_tony", { cryptoSendId: await cryptoSend({ amount: "11.454" }) })).status, 409, "a fraction of a cent over");
  assert.equal((await call("POST", path, "u_tony", { cryptoSendId: await cryptoSend({ userId: "u_other" }) })).status, 404, "someone else's send");
  assert.equal((await call("POST", path, "u_tony", { cryptoSendId: await cryptoSend({ state: "CREATED", deadline: Math.floor(Date.now() / 1000) - 1 }) })).status, 409, "never signed, past its deadline");
  assert.equal((await call("POST", path, "u_tony", { cryptoSendId: await cryptoSend({ createdAt: now }) })).status, 409, "made before the link was filled in");
  assert.equal((await call("POST", path, "u_tony", { transferId: await transfer() })).status, 409, "a bank payment for a wallet link");

  const good = await cryptoSend({ amount: "11.450000", to: WALLET.toUpperCase().replace("0X", "0x") });
  const r = await call("POST", path, "u_tony", { cryptoSendId: good });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.invoice.state, "PAYING");
  await store.updateCryptoSend(good, { state: "SENT", txHash: `0x${"ef".repeat(32)}` as `0x${string}` });
  const paid = await listed(l.id);
  assert.equal(paid.state, "PAID");
  assert.equal(paid.payment.txHash, `0x${"ef".repeat(32)}`);
});

await check("a failed wallet send puts the link back to pay", async () => {
  const l = await newLink("13");
  await fill(l.token, { payTo: { kind: "wallet", chainId: CHAIN_ID, address: WALLET } });
  const s = await cryptoSend();
  await call("POST", `/api/orgs/org_p/invoices/${l.id}/paying`, "u_tony", { cryptoSendId: s });
  await store.updateCryptoSend(s, { state: "FAILED" });
  assert.equal((await listed(l.id)).state, "SUBMITTED");
});

await check("only a filled-in send link can be tied to a payment", async () => {
  const open = await newLink("13");
  assert.equal((await call("POST", `/api/orgs/org_p/invoices/${open.id}/paying`, "u_tony", { transferId: await transfer() })).status, 409, "not filled in yet");
  const plain = await call("POST", "/api/orgs/org_p/invoices", "u_tony", {});
  assert.equal(plain.status, 201);
  assert.equal((await call("POST", `/api/orgs/org_p/invoices/${plain.data.invoice.id}/paying`, "u_tony", { transferId: await transfer() })).status, 404, "an ordinary invoice link");
  const stranger = await call("POST", `/api/orgs/org_p/invoices/${open.id}/paying`, "u_other", { transferId: await transfer({ userId: "u_other" }) });
  assert.ok(stranger.status === 403 || stranger.status === 404, `someone outside the org: ${stranger.status}`);
});

await check("the limit is checked last: a refusal for anything else is the same far under and far over it, and is not a miss", async () => {
  const l = await newLink("13");
  for (const over of [{ forWhat: "" }, { name: "B" }, { payTo: { kind: "bank", bank: { iban: "DE00370400440532013000" } } }, { payTo: null }, { payTo: { kind: "wallet", chainId: 1, address: WALLET } }]) {
    const low = await fill(l.token, { amount: "0.01", ...over });
    const high = await fill(l.token, { amount: "9999.99", ...over });
    assert.equal(low.status, 400, JSON.stringify(low.data));
    assert.deepEqual([high.status, high.data], [low.status, low.data], `${JSON.stringify(over)}: the answer does not depend on the amount`);
  }
  const ok = await fill(l.token, { amount: "13" });
  assert.equal(ok.status, 200, `ten refusals, none counted as a miss: ${JSON.stringify(ok.data)}`);
});

await check("a wallet send past its deadline cannot be claimed, so it never goes out while its link reads to pay", async () => {
  const l = await newLink("13");
  await fill(l.token, { payTo: { kind: "wallet", chainId: CHAIN_ID, address: WALLET } });
  const deadline = Math.floor(Date.now() / 1000) + 2;
  const id = await cryptoSend({ state: "CREATED", deadline });
  assert.equal((await call("POST", `/api/orgs/org_p/invoices/${l.id}/paying`, "u_tony", { cryptoSendId: id })).status, 200);
  await new Promise((r) => setTimeout(r, (deadline + 1) * 1000 - Date.now()));
  assert.equal((await listed(l.id)).state, "SUBMITTED", "the link is to pay again");
  assert.equal(await store.claimCryptoSend(id), false, "authorize can no longer claim it");
  assert.equal((await store.findCryptoSend(id))?.state, "CREATED");
});

await check("a bank payment whose approval window closed unsigned does not tie", async () => {
  const l = await newLink("13");
  await fill(l.token);
  const expired = await transfer({ auth: { deadline: Math.floor(Date.now() / 1000) - 1 } });
  const r = await call("POST", `/api/orgs/org_p/invoices/${l.id}/paying`, "u_tony", { transferId: expired });
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.code, "PAYMENT_DEAD");
  assert.equal((await listed(l.id)).state, "SUBMITTED");
});

await check("another member of the personal org cannot tie their payment to the maker's link", async () => {
  await store.addMember({ id: "m_other_p", orgId: "org_p", userId: "u_other", email: "", role: "payer", status: "active", invitedAt: now, acceptedAt: now });
  const l = await newLink("13");
  await fill(l.token);
  const r = await call("POST", `/api/orgs/org_p/invoices/${l.id}/paying`, "u_other", { transferId: await transfer({ userId: "u_other" }) });
  assert.equal(r.status, 403, JSON.stringify(r.data));
  assert.equal((await listed(l.id)).state, "SUBMITTED", "the link stays the maker's to pay");
  assert.equal((await call("POST", `/api/orgs/org_p/invoices/${l.id}/paying`, "u_tony", { transferId: await transfer() })).status, 200);
});

await check("the maker reads a send link again; another member cannot", async () => {
  const l = await newLink("13");
  const again = await call("GET", `/api/orgs/org_p/invoices/${l.id}/link`, "u_tony");
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.linkPath, l.linkPath);
  await store.updateMember("m_other_p", { role: "admin" });
  assert.equal((await call("GET", `/api/orgs/org_p/invoices/${l.id}/link`, "u_other")).status, 403);
});

await check("reconciling an issued invoice closes its open payment link", async () => {
  await store.addInvoice({ id: "inv_out", orgId: "org_p", direction: "outgoing", linkTokenHash: "h_out", state: "SUBMITTED", lines: [], currency: "EUR", total: "50.00", createdByMemberId: "m_tony", createdAt: now, updatedAt: now } as any);
  await store.addPaymentRequest({ id: "pr_out", orgId: "org_p", userId: "u_tony", invoiceId: "inv_out", handle: "tony", code: "ABCD1234", state: "OPEN", payments: [], expiresAt: new Date(Date.now() + 86_400_000).toISOString(), createdAt: now, updatedAt: now } as any);
  const r = await call("POST", "/api/orgs/org_p/invoices/inv_out/reconcile", "u_tony", { note: "paid by cheque" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.invoice.state, "RECONCILED");
  assert.equal((await store.list("paymentRequests")).find((p) => p.id === "pr_out")!.state, "CANCELLED");
});

server.close();
console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
