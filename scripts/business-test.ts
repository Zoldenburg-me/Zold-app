/**
 * The organisation domain, proved without a chain or a network.
 *
 * Pure logic over domain/, so it runs offline and fast. The checks pin rules
 * that are easy to break unnoticed: plan gating never deletes, four-eyes
 * review, address-book drift, and a gated currency must not read as live.
 *
 *   npm run business:test
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { CAPABILITIES, can, capabilityMatrix } from "../services/api/src/domain/plans.js";
import { canReviewDraft, emailIsProven, roleCan, wouldOrphanOrg } from "../services/api/src/domain/roles.js";
import {
  currencyAvailability,
  initialStatusFor,
  suggestedCurrency,
} from "../services/api/src/domain/accounts.js";
import {
  ContactError,
  ibanChecksumValid,
  validateBankAccount,
} from "../services/api/src/domain/contacts.js";
import {
  currentFingerprint,
  findDriftedLines,
  importCsv,
  validateLine,
  assertTransition,
  DraftError,
} from "../services/api/src/domain/drafts.js";
import {
  assertPayable,
  paymentReference,
  assertDeletable,
  hashToken,
  newLinkToken,
  supplierView,
  ownerInvoiceView,
  tokenMatches,
  validateLines,
  InvoiceError,
} from "../services/api/src/domain/invoices.js";
import { applyRules, resolveAccountCode } from "../services/api/src/domain/coa.js";
import { computeCostBasis, monthlyBalances, positions, realisedByMonth, toCsv } from "../services/api/src/domain/ledger.js";
import type {
  AccountRule,
  Contact,
  DraftPayment,
  Invoice,
  LedgerEntry,
  Organisation,
} from "../services/api/src/domain/types.js";

let passed = 0;
const check = (name: string, fn: () => void) => {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${(err as Error).message}`);
    process.exitCode = 1;
  }
};

const org = (over: Partial<Organisation> = {}): Organisation => ({
  id: "org_1",
  type: "business",
  name: "Test GmbH",
  reporting: { currency: "EUR", timeZone: "Europe/Berlin", costBasisMethod: "FIFO" },
  verifications: {},
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

console.log("\nFeatures");

check("a business org with no plan reaches the chart of accounts", () => {
  assert.equal(can(org(), "coa.manage").allowed, true);
});

check("a personal org is refused members outright", () => {
  const v = can(org({ type: "personal" }), "members.manage");
  assert.equal(v.allowed, false);
  assert.match(v.reason!, /business product/);
});

check("cards report as not built", () => {
  const v = can(org(), "cards");
  assert.equal(v.allowed, false);
  assert.match(v.unavailable!, /issuer partner/);
});

check("a stored plan or trial changes nothing", () => {
  const ended = { grantsPlan: "business" as const, startedAt: "2026-01-01T00:00:00.000Z", endsAt: "2026-01-31T00:00:00.000Z" };
  assert.deepEqual(capabilityMatrix(org({ plan: "starter", trial: ended })), capabilityMatrix(org()));
});

check("every capability is returned, refused ones with reasons", () => {
  const matrix = capabilityMatrix(org({ type: "personal" }));
  assert.equal(Object.keys(matrix).length, Object.keys(CAPABILITIES).length);
  assert.ok(matrix["coa.manage"].reason);
});

console.log("\nRoles");

check("a viewer cannot send and an accountant cannot queue or sign", () => {
  assert.equal(roleCan("viewer", "transfers.queue"), false);
  assert.equal(roleCan("accountant", "transfers.queue"), false);
  assert.equal(roleCan("accountant", "transfers.sign"), false);
  assert.equal(roleCan("accountant", "coa.manage"), true);
  assert.equal(roleCan("payer", "transfers.queue"), true);
  assert.equal(roleCan("payer", "transfers.sign"), true, "a sole trader's payer still sends");
  assert.equal(roleCan("payer", "transfers.sign", "company"), false, "a company's payer queues; an owner signs");
  assert.equal(roleCan("payer", "coa.manage"), false, "money and books stay apart");
});

check("four eyes: the drafter cannot approve their own payment", () => {
  assert.equal(canReviewDraft("admin", "mem_a", "mem_b").allowed, true);
  const self = canReviewDraft("admin", "mem_a", "mem_a");
  assert.equal(self.allowed, false);
  assert.match(self.reason!, /other than the person who drafted/);
});

check("an org cannot lose its last owner, by role change or deactivation", () => {
  const members = [
    { id: "m1", role: "owner" as const, status: "active" },
    { id: "m2", role: "admin" as const, status: "active" },
  ];
  assert.equal(wouldOrphanOrg(members, "m1", { role: "admin" }), true);
  assert.equal(wouldOrphanOrg(members, "m1", { status: "deactivated" }), true);
  assert.equal(wouldOrphanOrg(members, "m2", { status: "deactivated" }), false);
});

check("an invitation seat needs a PROVEN email, not the one typed at signup", () => {
  const ch = (channel: string, target: string, verifiedAt?: string) => ({ channel, target, verifiedAt });
  const withChannels = (...channels: ReturnType<typeof ch>[]) => ({ passkeySafe: { candideRecovery: { channels } } });
  // Typed at signup, nothing verified: the claim alone never proves control.
  assert.equal(emailIsProven({}, "cfo@example.com"), false);
  assert.equal(emailIsProven(withChannels(ch("email", "cfo@example.com")), "cfo@example.com"), false);
  // A code sent to the address and entered back is the proof.
  assert.equal(emailIsProven(withChannels(ch("email", "cfo@example.com", "2026-09-24T00:00:00Z")), "CFO@Example.com "), true);
  // A verified phone, or a verified different address, proves nothing about this one.
  assert.equal(emailIsProven(withChannels(ch("sms", "cfo@example.com", "2026-09-24T00:00:00Z")), "cfo@example.com"), false);
  assert.equal(emailIsProven(withChannels(ch("email", "me@example.com", "2026-09-24T00:00:00Z")), "cfo@example.com"), false);
  assert.equal(emailIsProven(withChannels(ch("email", "", "2026-09-24T00:00:00Z")), ""), false);
  // Zold's own email code proves the account's current email, and only that one.
  assert.equal(emailIsProven({ email: "cfo@example.com", emailVerifiedAt: "2026-09-24T00:00:00Z" }, " CFO@example.com"), true);
  assert.equal(emailIsProven({ email: "cfo@example.com" }, "cfo@example.com"), false);
  assert.equal(emailIsProven({ email: "me@example.com", emailVerifiedAt: "2026-09-24T00:00:00Z" }, "cfo@example.com"), false);
  assert.equal(emailIsProven({ email: "", emailVerifiedAt: "2026-09-24T00:00:00Z" }, ""), false);
});

console.log("\nLocal accounts");

check("only EUR can be live, and every gated currency names what it needs", () => {
  // EUR's rail opens when Monerium credentials can be stored, i.e. with a
  // data key ring, so pin both states rather than inherit this checkout's.
  const before = process.env.DATA_ENCRYPTION_KEYS;
  const eurWith = (open: boolean) => {
    process.env.DATA_ENCRYPTION_KEYS = open ? `t1:${randomBytes(32).toString("base64url")}` : "";
    try {
      return currencyAvailability();
    } finally {
      if (before === undefined) delete process.env.DATA_ENCRYPTION_KEYS;
      else process.env.DATA_ENCRYPTION_KEYS = before;
    }
  };
  const closed = eurWith(false).find((c) => c.code === "EUR")!;
  assert.equal(closed.available, false);
  assert.equal(closed.token?.heldByUs, false, "a closed EUR rail must not show EURe as held");
  const open = eurWith(true).find((c) => c.code === "EUR")!;
  assert.equal(open.available, true);
  assert.equal(open.token?.heldByUs, true, "an open EUR rail shows EURe as held");
  const list = currencyAvailability();
  for (const c of list) {
    if (c.available) {
      assert.equal(c.code, "EUR", `${c.code} must not report as available`);
    } else {
      assert.ok(c.needs && c.needs.length > 20, `${c.code} must say what it needs`);
    }
  }
  assert.ok(list.length >= 5);
});

check("a gated currency is recorded, not silently opened", () => {
  const kes = initialStatusFor("KES");
  assert.equal(kes.status, "gated");
  assert.match(kes.gate!.needs, /dLocal|Yellow Card/);
  assert.match(kes.gate!.reason, /never moved money/);
});

check("a shown token never implies we hold it", () => {
  // CHF and NGN are listed because their tokens (ZCHF and cNGN) are real and
  // verified on chain, but no account backs them. Every token carries
  // heldByUs, which must be false wherever we custody nothing.
  const list = currencyAvailability();
  for (const c of list) {
    if (!c.token) continue;
    // heldByUs must track whether the rail is open. A real token on a closed
    // rail must not be shown as held.
    assert.equal(
      c.token.heldByUs, c.available,
      `${c.code}: heldByUs=${c.token.heldByUs} but available=${c.available} — a token can only be ` +
        `held where the rail is open`,
    );
    assert.ok(c.token.backing.length > 40, `${c.code}'s token must say what backs it`);
    assert.ok(
      Object.keys(c.token.contracts).length > 0,
      `${c.code}'s token must name at least one verified contract`,
    );
    for (const [chain, addr] of Object.entries(c.token.contracts)) {
      assert.match(addr, /^0x[0-9a-fA-F]{40}$/, `${c.code} ${chain} address is not an EVM address`);
    }
  }
});

check("a token being real does not make its currency available", () => {
  const list = currencyAvailability();
  const chf = list.find((c) => c.code === "CHF")!;
  const ngn = list.find((c) => c.code === "NGN")!;
  for (const c of [chf, ngn]) {
    assert.equal(c.available, false, `${c.code} must not report available`);
    assert.ok(c.token, `${c.code} should still SHOW its token`);
    // The needs line has to explain the gap the token does not close, or a
    // reader concludes the token IS the account.
    assert.match(c.needs!, /account|ramp|partner|issuer/i);
  }
  // ZCHF has no issuer who owes redemption; that is the fact a CHF holder most
  // needs and the one a "CHF" label hides.
  assert.match(chf.token!.backing, /no issuer who owes a holder redemption/i);
  // cNGN's regulator is Nigerian, which says nothing about the EEA.
  assert.match(ngn.token!.backing, /NIGERIAN perimeter, not an EEA one/i);
});

check("cNGN points at Base, where its supply actually is", () => {
  const ngn = currencyAvailability().find((c) => c.code === "NGN")!;
  assert.ok(ngn.token!.contracts.base, "Base is the deployment worth designing against");
  assert.match(ngn.token!.liquidityNote!, /Base/);
  // Ethereum and Polygon hold rounding error; listing them without saying so
  // would invite someone to route through an empty market.
  assert.match(ngn.token!.liquidityNote!, /effectively empty/i);
});

check("CHF has no provider candidate, and that differs from an ungranted one", () => {
  const chf = currencyAvailability().find((c) => c.code === "CHF")!;
  const usd = currencyAvailability().find((c) => c.code === "USD")!;
  assert.equal(chf.provider, "none", "no Swiss provider has been identified at all");
  assert.equal(usd.provider, "iron", "USD has a named partner we simply lack access to");
});

check("the suggested currency follows the org's country", () => {
  assert.equal(suggestedCurrency({ address: { country: "KE" } }), "KES");
  assert.equal(suggestedCurrency({ address: { country: "CH" } }), "CHF");
  assert.equal(suggestedCurrency({ address: { country: "NG" } }), "NGN");
  assert.equal(suggestedCurrency({ address: { country: "DE" } }), "EUR");
  assert.equal(suggestedCurrency({ address: { country: "BR" } }), "EUR", "fall back to the live rail");
});

console.log("\nAddress book");

check("a bad IBAN checksum is refused", () => {
  assert.equal(ibanChecksumValid("DE89370400440532013000"), true);
  assert.equal(ibanChecksumValid("DE89370400440532013001"), false);
  assert.throws(
    () =>
      validateBankAccount({
        currency: "EUR",
        country: "DE",
        holderName: "Acme",
        iban: "DE89370400440532013001",
      }),
    ContactError,
  );
});

check("a payout refuses to guess a missing identifier", () => {
  assert.throws(
    () => validateBankAccount({ currency: "GBP", country: "GB", holderName: "Acme" }),
    /sort code|sortCode|Faster Payments/i,
  );
  const gbp = validateBankAccount({
    currency: "GBP",
    country: "GB",
    holderName: "Acme",
    sortCode: "12-34-56",
    accountNumber: "12345678",
  });
  assert.equal(gbp.sortCode, "123456", "punctuation normalised");
});

check("the holder name is required — it is payout identity, not a label", () => {
  assert.throws(
    () => validateBankAccount({ currency: "EUR", country: "DE", holderName: "" }),
    /payout identity/,
  );
});

console.log("\nDraft payments");

const contact = (over: Partial<Contact> = {}): Contact => ({
  id: "con_1",
  orgId: "org_1",
  name: "Acme",
  wallets: [],
  bankAccounts: [
    {
      id: "cb_1",
      currency: "EUR",
      country: "DE",
      holderName: "Acme GmbH",
      iban: "DE89370400440532013000",
    },
  ],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const draftWith = (c: Contact): DraftPayment => {
  const line = validateLine(
    {
      contactId: c.id,
      destination: { kind: "bank", bankAccountId: "cb_1", displayName: "Acme GmbH" },
      asset: "EUR",
      amount: "250.00",
    },
    c,
  );
  return {
    id: "dft_1",
    orgId: "org_1",
    source: { kind: "account", accountId: "acc_1" },
    state: "REVIEWED",
    lines: [{ id: "dl_1", ...line }],
    createdByMemberId: "mem_a",
    activity: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
};

check("a line stores a fingerprint so drift can be detected at all", () => {
  const d = draftWith(contact());
  assert.ok(d.lines[0].destination.fingerprint, "no fingerprint means drift is invisible");
});

check("an unchanged address book shows no drift", () => {
  const c = contact();
  const d = draftWith(c);
  assert.deepEqual(findDriftedLines(d, new Map([[c.id, c]])), []);
});

check("EDITING A SAVED IBAN IN PLACE IS CAUGHT — the whole point of INVALID_DATA", () => {
  const c = contact();
  const d = draftWith(c);
  // Same bank-account id, different IBAN. Identity alone would miss this.
  const edited = contact({
    bankAccounts: [{ ...c.bankAccounts[0], iban: "DE02120300000000202051" }],
  });
  assert.deepEqual(findDriftedLines(d, new Map([[edited.id, edited]])), ["dl_1"]);
});

check("deleting the bank account, or the contact, is caught", () => {
  const c = contact();
  const d = draftWith(c);
  const stripped = contact({ bankAccounts: [] });
  assert.deepEqual(findDriftedLines(d, new Map([[stripped.id, stripped]])), ["dl_1"]);
  assert.deepEqual(findDriftedLines(d, new Map()), ["dl_1"]);
});

check("a fingerprint tracks the holder name too", () => {
  const c = contact();
  const before = currentFingerprint({ destination: draftWith(c).lines[0].destination }, c);
  const renamed = contact({
    bankAccounts: [{ ...c.bankAccounts[0], holderName: "Someone Else Ltd" }],
  });
  const after = currentFingerprint({ destination: draftWith(c).lines[0].destination }, renamed);
  assert.notEqual(before, after);
});

check("an executed draft is final", () => {
  assert.throws(() => assertTransition("EXECUTED", "DRAFT"), DraftError);
  assert.throws(() => assertTransition("DRAFT", "EXECUTED"), /cannot go from DRAFT to EXECUTED/);
});

check("a zero or negative amount is refused", () => {
  const bad = { destination: { kind: "bank", bankAccountId: "cb_1", displayName: "A" }, asset: "EUR" };
  assert.throws(() => validateLine({ ...bad, amount: "0" } as never), DraftError);
  assert.throws(() => validateLine({ ...bad, amount: "-5" } as never), DraftError);
  assert.throws(() => validateLine({ ...bad, amount: "abc" } as never), DraftError);
});

console.log("\nBulk CSV");

check("bad rows are reported, never silently dropped", () => {
  const csv = [
    "Recipient Address,Token,Amount,Recipient Name",
    "0x1111111111111111111111111111111111111111,USDC,100.00,Alice",
    "not-an-address,USDC,50.00,Bob",
    "0x2222222222222222222222222222222222222222,USDC,0,Carol",
  ].join("\n");
  const out = importCsv(csv, {
    recipientAddress: "Recipient Address",
    token: "Token",
    amount: "Amount",
    recipientName: "Recipient Name",
  });
  assert.equal(out.lines.length, 1);
  assert.equal(out.rejected.length, 2, "a dropped row must be reported");
  assert.deepEqual(out.rejected.map((r) => r.row), [3, 4], "1-based row numbers past the header");
});

check("a CSV row with a NUL or half an emoji is rejected and reported; the others import", () => {
  const csv = [
    "Recipient Address,Token,Amount,Recipient Name,Notes",
    "0x1111111111111111111111111111111111111111,USDC,1.00,Ann,ok \u{1F600}",
    "0x1111111111111111111111111111111111111111,USDC,1.00,Bo\u0000b,",
    "0x1111111111111111111111111111111111111111,USDC,1.00,Cy,half \ud83d",
  ].join("\n");
  const out = importCsv(csv, { recipientAddress: "Recipient Address", token: "Token", amount: "Amount", recipientName: "Recipient Name", notes: "Notes" });
  assert.equal(out.lines.length, 1);
  assert.deepEqual(out.rejected.map((r) => r.row), [3, 4]);
  assert.match(out.rejected[0].reason, /NUL character or half of an emoji/);
});

check("a rejection after a blank row names the row as it is in the file", () => {
  const csv = "Recipient Address,Token,Amount\n\n0x1111111111111111111111111111111111111111,USDC,1.00\n0xbad,USDC,1.00";
  const out = importCsv(csv, { recipientAddress: "Recipient Address", token: "Token", amount: "Amount" });
  assert.deepEqual(out.rejected.map((r) => r.row), [4]);
});

check("quoted fields with commas survive", () => {
  const csv =
    'Recipient Address,Token,Amount,Recipient Name\n0x1111111111111111111111111111111111111111,USDC,100.00,"Acme, Inc."';
  const out = importCsv(csv, {
    recipientAddress: "Recipient Address",
    token: "Token",
    amount: "Amount",
    recipientName: "Recipient Name",
  });
  assert.equal(out.lines[0].destination.displayName, "Acme, Inc.");
});

check("the row ceiling is enforced", () => {
  const rows = ["Recipient Address,Token,Amount"];
  for (let i = 0; i < 5; i++) {
    rows.push(`0x${String(i).padStart(40, "0")},USDC,1.00`);
  }
  assert.throws(
    () =>
      importCsv(rows.join("\n"), {
        recipientAddress: "Recipient Address",
        token: "Token",
        amount: "Amount",
      }, { maxRows: 2 }),
    /the limit is 2/,
  );
});

console.log("\nInvoices");

check("only the link hash is stored, and it compares in constant time", () => {
  const { token, hash } = newLinkToken();
  assert.notEqual(token, hash);
  assert.equal(hash, hashToken(token));
  assert.equal(tokenMatches(token, hash), true);
  assert.equal(tokenMatches(token + "x", hash), false);
});

const invoice = (over: Partial<Invoice> = {}): Invoice => ({
  id: "inv_1",
  orgId: "org_1",
  linkTokenHash: "deadbeef",
  state: "SUBMITTED",
  lines: [{ description: "Work", quantity: "2", unitPrice: "100.00", amount: "200.00" }],
  currency: "EUR",
  total: "200.00",
  createdByMemberId: "mem_a",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

check("the supplier view never leaks the org id or the link hash", () => {
  const view = supplierView(invoice({ linkPasswordHash: "secret" }), "Test GmbH") as Record<string, unknown>;
  assert.equal(view.linkTokenHash, undefined);
  assert.equal(view.linkPasswordHash, undefined);
  assert.equal(view.orgId, undefined);
  assert.equal(view.createdByMemberId, undefined);
  assert.equal((view.payor as { name: string }).name, "Test GmbH");
});

check("a submitted invoice's destination leaves masked, and the owner view never carries the sealed link", () => {
  const payTo = { kind: "bank" as const, bank: { currency: "EUR" as const, country: "DE", holderName: "S", iban: "DE89370400440532013000" } };
  assert.equal(supplierView(invoice({ payTo }), "X").payTo?.bank?.iban, "DE89••••3000");
  const own = ownerInvoiceView(invoice({ linkTokenEnc: "v2.sealed" })) as Record<string, unknown>;
  assert.equal(own.linkTokenEnc, undefined);
  assert.equal(own.linkKept, true);
  assert.equal((ownerInvoiceView(invoice()) as Record<string, unknown>).linkKept, false);
});

check("a submitted invoice is locked", () => {
  const view = supplierView(invoice(), "Test GmbH");
  assert.equal(view.editable, false);
  assert.equal(supplierView(invoice({ state: "LINK_CREATED" }), "X").editable, true);
});

check("the payment reference leads with the supplier's invoice number", () => {
  assert.equal(paymentReference({ supplier: { orgName: "S", email: "e", invoiceNumber: " R-17 " } }, "Acme GmbH"), "Invoice R-17 Acme GmbH");
  assert.equal(paymentReference({ supplier: undefined }, "Acme GmbH"), "Acme GmbH");
});

check("a SUBMITTED invoice is payable by SEPA in euro, or to a wallet in EURe or USDC, and each refusal names the gap", () => {
  const base = { id: "i", orgId: "o", linkTokenHash: "h", lines: [], currency: "EUR", total: "1.00", createdByMemberId: "m", createdAt: "t", updatedAt: "t" };
  const bank = { kind: "bank" as const, bank: { currency: "EUR" as const, country: "DE", holderName: "S", iban: "DE89370400440532013000" } };
  const wallet = { kind: "wallet" as const, address: "0x2222222222222222222222222222222222222222", chainId: 8453 };
  assert.deepEqual(assertPayable({ ...base, state: "SUBMITTED", payTo: bank } as any), { kind: "bank", iban: "DE89370400440532013000", holderName: "S", bic: undefined });
  assert.deepEqual(assertPayable({ ...base, state: "SUBMITTED", payTo: wallet } as any), { ...wallet, asset: "EURE" });
  assert.deepEqual(assertPayable({ ...base, state: "SUBMITTED", currency: "USD", payTo: wallet } as any), { ...wallet, asset: "USDC" });
  assert.throws(() => assertPayable({ ...base, state: "SUBMITTED", currency: "GBP", payTo: bank } as any), /EUR or USD/);
  assert.throws(() => assertPayable({ ...base, state: "PAYING", payTo: bank } as any), /already under way/);
  assert.throws(() => assertPayable({ ...base, state: "PAID", payTo: bank } as any), /already paid/);
  assert.throws(() => assertPayable({ ...base, state: "LINK_CREATED", payTo: bank } as any), /not submitted/);
  assert.throws(() => assertPayable({ ...base, state: "SUBMITTED", currency: "USD", payTo: bank } as any), /USDC to a wallet/);
  assert.throws(() => assertPayable({ ...base, state: "SUBMITTED" } as any), /IBAN or a wallet/);
  assert.throws(() => assertPayable({ ...base, state: "SUBMITTED", direction: "outgoing", payTo: bank } as any), /issued by you/);
});

check("an invoice with a payment against it cannot be deleted", () => {
  assert.throws(
    () => assertDeletable(invoice({ payment: { transferId: "t1" } })),
    InvoiceError,
  );
  assert.throws(() => assertDeletable(invoice({ state: "PAID" })), InvoiceError);
});

check("an invoice you issued cannot be deleted, open or paid; its draft can", () => {
  // Issued means numbered and sent: deleting it would leave a gap in the
  // invoice series. Only a cancellation invoice may cancel it.
  assert.throws(() => assertDeletable(invoice({ direction: "outgoing", state: "SUBMITTED" })), /issued/);
  assert.throws(() => assertDeletable(invoice({ direction: "outgoing", state: "PAID" })), InvoiceError);
  assert.throws(() => assertDeletable(invoice({ direction: "outgoing", state: "RECONCILED" })), InvoiceError);
  assert.doesNotThrow(() => assertDeletable(invoice({ direction: "outgoing", state: "DRAFT" })));
  // A supplier's invoice that nobody has paid stays deletable.
  assert.doesNotThrow(() => assertDeletable(invoice({ state: "SUBMITTED" })));
  assert.doesNotThrow(() => assertDeletable(invoice({ state: "LINK_CREATED" })));
});

check("line totals are computed, not taken from the payload", () => {
  const { lines, total } = validateLines([
    { description: "A", quantity: "3", unitPrice: "10.00", amount: "999.99" },
  ]);
  assert.equal(lines[0].amount, "30.00");
  assert.equal(total, "30.00");
  assert.throws(() => validateLines([{ description: "A", quantity: "1", unitPrice: "0" }]), /above zero/);
});

console.log("\nChart of accounts");

const rule = (over: Partial<AccountRule>): AccountRule => ({
  id: "r1",
  orgId: "org_1",
  scope: "default",
  match: {},
  direction: "both",
  accountCode: "6000",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

check("a contact rule beats a wallet rule beats a default", () => {
  const rules = [
    rule({ id: "r_default", scope: "default", match: { txType: "transfer_out" }, accountCode: "6000" }),
    rule({ id: "r_wallet", scope: "wallet", match: { walletId: "w1" }, accountCode: "6200" }),
    rule({ id: "r_contact", scope: "contact", match: { contactId: "c1" }, accountCode: "4000" }),
  ];
  const entry = { direction: "out" as const, asset: "USDC", txType: "transfer_out", walletId: "w1", contactId: "c1" };
  assert.equal(resolveAccountCode(rules, entry)!.accountCode, "4000");
  assert.equal(
    resolveAccountCode(rules.filter((r) => r.id !== "r_contact"), entry)!.accountCode,
    "6200",
  );
  assert.equal(
    resolveAccountCode(rules.filter((r) => r.scope === "default"), entry)!.accountCode,
    "6000",
  );
});

check("a rule run never overwrites a human's categorisation", () => {
  const entries: LedgerEntry[] = [
    {
      id: "e1", orgId: "org_1", source: { kind: "wallet", walletId: "w1" },
      direction: "out", asset: "USDC", amount: "10", tags: [], at: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z", accountCode: "9999", accountCodeAuto: false,
    },
    {
      id: "e2", orgId: "org_1", source: { kind: "wallet", walletId: "w1" },
      direction: "out", asset: "USDC", amount: "10", tags: [], at: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z", accountCode: "1111", accountCodeAuto: true,
    },
  ];
  const { entries: out, changed } = applyRules(
    [rule({ scope: "wallet", match: { walletId: "w1" }, accountCode: "6200" })],
    entries,
  );
  assert.equal(out[0].accountCode, "9999", "a hand-set code must survive");
  assert.equal(out[1].accountCode, "6200");
  assert.equal(changed, 1);
});

console.log("\nBookkeeping");

const led = (over: Partial<LedgerEntry>): LedgerEntry => ({
  id: "e", orgId: "org_1", source: { kind: "account", accountId: "acc_1" },
  direction: "in", asset: "USDC", amount: "0", tags: [],
  at: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

check("FIFO consumes the oldest lot first", () => {
  const basis = computeCostBasis([
    led({ id: "a1", direction: "in", amount: "10", fiatValue: "100", at: "2026-01-01T00:00:00.000Z" }),
    led({ id: "a2", direction: "in", amount: "10", fiatValue: "200", at: "2026-02-01T00:00:00.000Z" }),
    led({ id: "d1", direction: "out", amount: "10", fiatValue: "250", at: "2026-03-01T00:00:00.000Z" }),
  ]);
  assert.equal(basis.disposals.length, 1);
  assert.equal(basis.disposals[0].costBasisCents, 10000, "the 10-at-100 lot goes first");
  assert.equal(basis.disposals[0].realisedCents, 15000);
  const [pos] = positions(basis);
  assert.equal(pos.quantity, "10");
  assert.equal(pos.costBasisCents, 20000);
});

check("EURe is e-money: no lot opens for it and spending it is no disposal", () => {
  const basis = computeCostBasis([
    led({ id: "e1", asset: "EURe", direction: "in", amount: "100", fiatValue: "100", at: "2026-01-01T00:00:00.000Z" }),
    led({ id: "e2", asset: "EURe", direction: "out", amount: "40", fiatValue: "40", at: "2026-02-01T00:00:00.000Z" }),
  ]);
  assert.equal(basis.lots.length, 0);
  assert.equal(basis.disposals.length, 0);
  assert.equal(basis.shortfalls.length, 0);
});

check("a disposal with no matching acquisition is a shortfall, not free profit", () => {
  const basis = computeCostBasis([
    led({ id: "d1", direction: "out", amount: "5", fiatValue: "100", at: "2026-03-01T00:00:00.000Z" }),
  ]);
  assert.equal(basis.shortfalls.length, 1);
  assert.equal(basis.shortfalls[0].quantity, "5");
  assert.equal(basis.disposals[0].realisedCents, undefined, "not measured, rather than booked as pure profit");
});

check("CSV export neutralises formula injection", () => {
  const csv = toCsv([{ note: "=cmd|'/c calc'!A0", ok: "plain" }]);
  assert.match(csv, /'=cmd/, "a leading = must be escaped so it cannot execute in Excel");
  assert.doesNotMatch(csv.split("\r\n")[1], /^=/);
});

check("CSV export neutralises a formula behind leading whitespace or control characters", () => {
  for (const note of [" =1+1", "\t=1+1", "\r=1+1", "\n+1", "  @SUM(A1)", "\u0001-2", "\u00a0=1", "\uff1d1+1", "\tplain"]) {
    const csv = toCsv([{ note }]);
    const cell = csv.split("\r\n").slice(1).join("\r\n");
    assert.match(cell, /^"?'/, `${JSON.stringify(note)} must be prefixed with '`);
  }
  assert.equal(toCsv([{ note: "a = b" }]).split("\r\n")[1], "a = b", "an = later in the text is left alone");
});

check("CSV quoting survives commas, quotes and newlines", () => {
  const csv = toCsv([{ a: 'x,y', b: 'say "hi"', c: "line1\nline2" }]);
  assert.match(csv, /"x,y"/);
  assert.match(csv, /"say ""hi"""/);
  assert.match(csv, /"line1\nline2"/);
});

check("the monthly balance is exact, in the org's months, and runs to the current month", () => {
  const row = (id: string, direction: "in" | "out", amount: string, at: string, fiatValue?: string) =>
    ({ id, orgId: "o", source: { kind: "account", accountId: "acc" }, direction, asset: "EURe", amount, at, ...(fiatValue ? { fiatValue } : {}) }) as any;
  const rows = monthlyBalances([
    row("a", "in", "0.1", "2026-09-10T10:00:00Z", "0.1"),
    row("b", "in", "0.2", "2026-09-11T10:00:00Z", "0.2"),
    // 1 November in Berlin, 31 October in UTC.
    row("c", "out", "1", "2026-10-31T23:30:00Z"),
  ], { timeZone: "Europe/Berlin", now: "2026-12-05T12:00:00Z" });
  assert.deepEqual(rows.map((r) => r.month), ["2026-09", "2026-10", "2026-11", "2026-12"], "quiet months up to now carry the balance");
  assert.equal(rows[0].closingQuantity, 0.3, "0.1 + 0.2 is 0.3, not 0.30000000000000004");
  assert.equal(rows[0].closingValue, 0.3);
  assert.equal(rows[1].outQuantity, 0, "the late-October UTC row is November in Berlin");
  assert.equal(rows[2].outQuantity, 1);
  assert.equal(rows[3].closingQuantity, -0.7);
  assert.equal(toCsv([{ closingQuantity: -0.7 }]).split("\r\n")[1], "-0.7", "a negative number exports as a number, not text");
});

check("realised gains fall in the org's month, losses counted apart", () => {
  const d = (entryId: string, at: string, realisedCents?: number) => ({ entryId, key: "EURe", asset: "EURe", at, quantity: "1", realisedCents }) as any;
  const months = realisedByMonth([
    d("x", "2026-10-31T23:30:00Z", 500),
    d("y", "2026-11-02T10:00:00Z", -200),
    d("z", "2026-11-03T10:00:00Z"),
  ], "Europe/Berlin");
  assert.equal(months.length, 1, "midnight in Berlin moves the first disposal into November");
  assert.deepEqual({ ...months[0], disposals: undefined }, { month: "2026-11", realisedCents: 300, gainsCents: 500, lossesCents: 200, measured: 2, unmeasured: 1, disposals: undefined });
  assert.deepEqual(realisedByMonth([d("u", "2026-11-03T10:00:00Z")], "UTC")[0].realisedCents, undefined, "an unmeasured month has no gain, not zero");
});

console.log(`\n${passed} checks passed${process.exitCode ? " (with failures above)" : ""}\n`);
