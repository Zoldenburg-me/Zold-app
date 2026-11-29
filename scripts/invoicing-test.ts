/**
 * German invoice compliance, tested offline.
 *
 * A missing mandatory field costs the customer their input-tax deduction
 * (§ 14 Abs. 4 UStG), and a VAT amount on an exempt invoice makes the issuer
 * liable for tax never collected (§ 14c UStG). Neither produces an error at
 * issue time; the damage shows up months later.
 *
 *   npm run invoicing:test
 */

import assert from "node:assert/strict";
import {
  EU_MEMBER_STATES,
  jurisdictionFor,
  validateCustomReason,
} from "../services/api/src/domain/jurisdictions.js";
import {
  DEFAULT_SERIES,
  EXEMPTION_REASONS,
  InvoiceComplianceError,
  SETTLEMENT_CURRENCY,
  checkCompliance,
  computeTotals,
  convertTotals,
  formatInvoiceNumber,
  fromCents,
  invoiceDueDate,
  ISSUER_TAX_ID_MAX,
  invoiceLanguage,
  isEuCountry,
  reasonForRuleSet,
  issuerTaxIdProblem,
  normaliseInvoiceCurrency,
  normaliseVatId,
  taxNumberLooksValid,
  toCents,
  vatIdLooksValid,
  vatNoteFor,
  type InvoiceDraft,
  type VatTreatment,
} from "../services/api/src/domain/invoicing.js";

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

const issuer = {
  name: "Acme GmbH",
  addressLine: "Hauptstraße 1",
  postalCode: "34117",
  city: "Kassel",
  country: "DE",
  vatId: "DE123456789",
  taxNumber: "1234567890",
};
const recipient = {
  name: "Kunde AG",
  addressLine: "Musterweg 9",
  postalCode: "10115",
  city: "Berlin",
  country: "DE",
};

const draft = (over: Partial<InvoiceDraft> = {}): InvoiceDraft => ({
  number: "RE-2026-0001",
  issueDate: "2026-08-30",
  supplyDate: "2026-08-28",
  issuer,
  recipient,
  lines: [{ description: "Beratung", quantity: "10", unitPriceNet: "100.00" }],
  treatment: { kind: "standard", rate: 19 },
  ...over,
});

console.log("\nArithmetic");

check("VAT is computed in integer cents", () => {
  assert.equal(toCents("100.00"), 10000);
  assert.equal(toCents("0.01"), 1);
  assert.equal(fromCents(11900), "119.00");
});

check("a sub-cent unit price is rounded once, after the quantity", () => {
  for (const [quantity, unitPriceNet, net, vat, gross] of [
    ["10000", "0.004", 4000, 760, 4760],
    ["10000", "0.006", 6000, 1140, 7140],
    ["41.5", "1.789", 7424, 1411, 8835],
  ] as const) {
    const t = computeTotals([{ description: "x", quantity, unitPriceNet }], { kind: "standard", rate: 19 });
    assert.equal(t.lines[0].netCents, net, `${quantity} × ${unitPriceNet}`);
    assert.equal(t.vatCents, vat, `${quantity} × ${unitPriceNet} VAT`);
    assert.equal(t.grossCents, gross, `${quantity} × ${unitPriceNet} gross`);
  }
});

check("19% on 1000.00 is exactly 190.00", () => {
  const t = computeTotals(
    [{ description: "x", quantity: "10", unitPriceNet: "100.00" }],
    { kind: "standard", rate: 19 },
  );
  assert.equal(t.netCents, 100000);
  assert.equal(t.vatCents, 19000);
  assert.equal(t.grossCents, 119000);
});

check("mixed 19% and 7% produce a per-rate breakdown (§ 14 Abs. 4 Nr. 8)", () => {
  const t = computeTotals(
    [
      { description: "Beratung", quantity: "1", unitPriceNet: "100.00", vatRate: 19 },
      { description: "Buch", quantity: "2", unitPriceNet: "10.00", vatRate: 7 },
    ],
    { kind: "standard", rate: 19 },
  );
  assert.equal(t.buckets.length, 2, "one bucket per rate");
  const b19 = t.buckets.find((b) => b.rate === 19)!;
  const b7 = t.buckets.find((b) => b.rate === 7)!;
  assert.equal(b19.netCents, 10000);
  assert.equal(b19.vatCents, 1900);
  assert.equal(b7.netCents, 2000);
  assert.equal(b7.vatCents, 140);
  assert.equal(t.vatCents, 2040);
});

check("line VAT sums exactly to the bucket — no rounding drift", () => {
  const t = computeTotals(
    [
      { description: "a", quantity: "1", unitPriceNet: "0.03" },
      { description: "b", quantity: "1", unitPriceNet: "0.03" },
      { description: "c", quantity: "1", unitPriceNet: "0.03" },
    ],
    { kind: "standard", rate: 19 },
  );
  const summed = t.lines.reduce((s, l) => s + l.vatCents, 0);
  assert.equal(summed, t.vatCents, "per-line VAT must add up to the total");
  assert.equal(t.vatCents, t.buckets[0].vatCents);
});

check("an exempt invoice forces every line to 0%, even one carrying a rate", () => {
  const t = computeTotals(
    [{ description: "x", quantity: "1", unitPriceNet: "100.00", vatRate: 19 }],
    { kind: "exempt", reason: "kleinunternehmer" },
  );
  assert.equal(t.vatCents, 0, "a stray line rate must not create tax");
  assert.equal(t.grossCents, t.netCents);
});

check("arithmetic accepts any plausible rate — WHICH rates are legal is a jurisdiction question", () => {
  // 23% is wrong in Germany and right in Poland, so computeTotals must not
  // decide it; checkCompliance does, per rule set (see the jurisdiction tests).
  const pl = computeTotals(
    [{ description: "x", quantity: "1", unitPriceNet: "100.00", vatRate: 23 }],
    { kind: "standard", rate: 23 },
  );
  assert.equal(pl.vatCents, 2300);
  // A non-percentage is still nonsense everywhere.
  for (const bad of [-5, 101]) {
    assert.throws(
      () =>
        computeTotals(
          [{ description: "x", quantity: "1", unitPriceNet: "10.00", vatRate: bad }],
          { kind: "standard", rate: bad },
        ),
      InvoiceComplianceError,
      `${bad}% should be refused`,
    );
  }
});

console.log("\n§ 14 Abs. 4 UStG — mandatory content");

check("a complete invoice passes", () => {
  const r = checkCompliance(draft());
  assert.equal(r.ok, true, r.errors.map((e) => e.message).join("; "));
  assert.equal(r.regime, "standard");
});

check("each missing mandatory field is reported with its statute", () => {
  const cases: [Partial<InvoiceDraft>, string, RegExp][] = [
    [{ number: undefined }, "number", /Nr\. 4/],
    [{ issueDate: undefined }, "issueDate", /Nr\. 3/],
    [{ supplyDate: undefined, supplyPeriod: undefined }, "supplyDate", /Nr\. 6/],
    [{ recipient: { ...recipient, name: undefined } }, "recipient.name", /Nr\. 1/],
    [{ issuer: { ...issuer, city: undefined } }, "issuer.address", /Nr\. 1/],
    [{ issuer: { ...issuer, vatId: undefined, taxNumber: undefined } }, "issuer.taxId", /Nr\. 2/],
  ];
  for (const [over, field, basis] of cases) {
    const r = checkCompliance(draft(over));
    const hit = r.errors.find((e) => e.field === field);
    assert.ok(hit, `${field} should be reported missing`);
    assert.match(hit!.legalBasis ?? "", basis, `${field} should cite the statute`);
  }
});

check("the supply date is required even when it equals the invoice date", () => {
  const r = checkCompliance(draft({ supplyDate: undefined }));
  assert.ok(r.errors.some((e) => e.field === "supplyDate"));
  assert.equal(checkCompliance(draft({ supplyDate: "2026-08-30" })).ok, true);
});

check("a supply PERIOD satisfies the same requirement", () => {
  const r = checkCompliance(
    draft({ supplyDate: undefined, supplyPeriod: { from: "2026-08-01", to: "2026-08-31" } }),
  );
  assert.equal(r.ok, true);
});

console.log("\n§ 33 UStDV — Kleinbetragsrechnung");

check("at or under €250 gross, recipient / number / supply date are not required", () => {
  const r = checkCompliance(
    draft({
      lines: [{ description: "Kleinteil", quantity: "1", unitPriceNet: "100.00" }],
      number: undefined,
      supplyDate: undefined,
      recipient: {},
    }),
  );
  assert.equal(r.regime, "kleinbetrag");
  assert.equal(r.ok, true, r.errors.map((e) => e.message).join("; "));
  // §33 UStDV: simplified content up to €250 gross, the limit the regime reads.
  assert.ok(r.totals.grossCents <= jurisdictionFor("DE").simplifiedLimitCents!);
});

check("one cent over the limit and the full §14 content applies again", () => {
  // 210.09 net at 19% = 250.01 gross.
  const r = checkCompliance(
    draft({
      lines: [{ description: "x", quantity: "1", unitPriceNet: "210.10" }],
      number: undefined,
      recipient: {},
    }),
  );
  assert.equal(r.regime, "standard");
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.field === "number"));
});

console.log("\n§ 14c UStG — never show tax that is not owed");

check("an exempt invoice can never carry a VAT amount", () => {
  for (const [reason, def] of Object.entries(EXEMPTION_REASONS)) {
    if (def.requiresFreeText) continue;
    const t: VatTreatment = { kind: "exempt", reason: reason as never };
    const totals = computeTotals(
      [{ description: "x", quantity: "1", unitPriceNet: "500.00", vatRate: 19 }],
      t,
    );
    assert.equal(totals.vatCents, 0, `${reason} must produce no tax`);
  }
});

check("charging VAT with a zero total is refused rather than printed as 0%", () => {
  const r = checkCompliance(
    draft({ lines: [{ description: "gratis", quantity: "1", unitPriceNet: "0.00" }] }),
  );
  assert.ok(r.errors.some((e) => e.legalBasis === "§ 14c UStG"));
});

console.log("\nExemptions");

check("Kleinunternehmer prints the § 19 note and needs no VAT ID", () => {
  const t: VatTreatment = { kind: "exempt", reason: "kleinunternehmer" };
  const r = checkCompliance(
    draft({ treatment: t, issuer: { ...issuer, vatId: undefined } }),
  );
  assert.equal(r.regime, "kleinunternehmer");
  assert.equal(r.ok, true, r.errors.map((e) => e.message).join("; "));
  assert.match(vatNoteFor(t), /§ 19 UStG/);
  assert.equal(r.totals.vatCents, 0);
});

check("Kleinunternehmer with no tax id is a warning, not an error (§ 34a UStDV)", () => {
  const r = checkCompliance(
    draft({
      treatment: { kind: "exempt", reason: "kleinunternehmer" },
      issuer: { ...issuer, vatId: undefined, taxNumber: undefined },
    }),
  );
  assert.equal(r.ok, true);
  const w = r.warnings.find((x) => x.field === "issuer.taxId");
  assert.ok(w);
  assert.equal(w!.legalBasis, "§ 34a UStDV");
});

check("EU reverse charge prints the exact statutory phrase", () => {
  assert.equal(
    vatNoteFor({ kind: "exempt", reason: "reverse_charge_eu" }),
    "Steuerschuldnerschaft des Leistungsempfängers",
    "the wording is prescribed, not decorative",
  );
  assert.match(
    vatNoteFor({ kind: "exempt", reason: "reverse_charge_eu" }, "en"),
    /Reverse charge/,
  );
});

check("EU reverse charge demands BOTH VAT IDs", () => {
  const t: VatTreatment = { kind: "exempt", reason: "reverse_charge_eu" };
  const missing = checkCompliance(
    draft({ treatment: t, recipient: { ...recipient, country: "FR" } }),
  );
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => e.field === "recipient.vatId"));

  const complete = checkCompliance(
    draft({ treatment: t, recipient: { ...recipient, country: "FR", vatId: "FR12345678901" } }),
  );
  assert.equal(complete.ok, true, complete.errors.map((e) => e.message).join("; "));

  const noIssuerId = checkCompliance(
    draft({
      treatment: t,
      issuer: { ...issuer, vatId: undefined },
      recipient: { ...recipient, country: "FR", vatId: "FR12345678901" },
    }),
  );
  assert.ok(noIssuerId.errors.some((e) => e.field === "issuer.vatId"));

  // A note in place of the USt-IdNr. issues after a confirmed warning; a
  // corrected invoice follows once the number is granted.
  const pending = checkCompliance(
    draft({
      treatment: t,
      issuer: { ...issuer, vatId: "USt-IdNr. beantragt" },
      recipient: { ...recipient, country: "SE", vatId: "SE556677889901" },
    }),
  );
  assert.equal(pending.ok, true, pending.errors.map((e) => e.message).join("; "));
  const noted = pending.warnings.filter((w) => w.field === "issuer.vatId");
  assert.equal(noted.length, 1, "one warning for the note, not a second 'not a VAT ID' one");
  assert.match(noted[0].message, /corrected invoice/);

  // A mistyped number is not a note: it still refuses, naming the value.
  const typo = checkCompliance(
    draft({
      treatment: t,
      issuer: { ...issuer, vatId: "DE12345678" },
      recipient: { ...recipient, country: "SE", vatId: "SE556677889901" },
    }),
  );
  assert.equal(typo.ok, false);
  assert.match(typo.errors.find((e) => e.field === "issuer.vatId")!.message, /DE12345678 is not a valid USt-IdNr/);
  assert.equal(typo.warnings.filter((w) => w.field === "issuer.vatId").length, 0);
});

check("an intra-community supply of goods still refuses a note in place of the USt-IdNr.", () => {
  const r = checkCompliance(
    draft({
      treatment: { kind: "exempt", reason: "intra_community_supply" },
      issuer: { ...issuer, vatId: "USt-IdNr. beantragt" },
      recipient: { ...recipient, country: "SE", vatId: "SE556677889901" },
    }),
  );
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.field === "issuer.vatId"));
});

check("reverse charge to a German customer is flagged as probably wrong", () => {
  const r = checkCompliance(
    draft({
      treatment: { kind: "exempt", reason: "reverse_charge_eu" },
      recipient: { ...recipient, country: "DE", vatId: "DE987654321" },
    }),
  );
  assert.ok(r.warnings.some((w) => w.field === "recipient.country"));
});

check("export is flagged when the customer is inside the EU", () => {
  const r = checkCompliance(
    draft({
      treatment: { kind: "exempt", reason: "export_third_country" },
      recipient: { ...recipient, country: "IT" },
    }),
  );
  assert.ok(r.warnings.some((w) => w.field === "recipient.country"));
  assert.equal(
    checkCompliance(
      draft({
        treatment: { kind: "exempt", reason: "export_third_country" },
        recipient: { ...recipient, country: "US" },
      }),
    ).warnings.filter((w) => w.field === "recipient.country").length,
    0,
  );
});

check('"other" forces the issuer to write the basis themselves', () => {
  const blank = checkCompliance(draft({ treatment: { kind: "exempt", reason: "other" } }));
  assert.equal(blank.ok, false);
  assert.ok(blank.errors.some((e) => e.field === "treatment.note"));

  const written = checkCompliance(
    draft({ treatment: { kind: "exempt", reason: "other", note: "Steuerfrei nach § 4 Nr. 21 UStG" } }),
  );
  assert.equal(written.ok, true);
});

check("a reason either ships its wording, or demands the issuer supply it", () => {
  for (const r of Object.values(EXEMPTION_REASONS)) {
    if (r.requiresFreeText) {
      // Free-text reasons are deliberately blank: the note that satisfies the
      // law differs per country, and inventing one would be confidently wrong.
      assert.equal(r.invoiceNote, "", `${r.id} must not ship invented wording`);
      continue;
    }
    assert.ok(r.legalBasis && r.legalBasis !== "—", `${r.id} needs a legal basis`);
    assert.ok(r.invoiceNote.length > 5, `${r.id} needs a German note`);
    assert.ok(r.invoiceNoteEn.length > 5, `${r.id} needs an English note`);
  }
  // And the free-text ones are refused until the issuer writes something.
  const blank = checkCompliance(
    draft({
      issuer: { ...issuer, country: "SE" },
      treatment: { kind: "exempt", reason: "small_business_national" },
    }),
    jurisdictionFor("SE"),
  );
  assert.equal(blank.ok, false);
  assert.ok(blank.errors.some((e) => e.field === "treatment.note"));
});

console.log("\nIdentifiers and numbering");

check("German VAT IDs are DE + 9 digits; others are shape-checked", () => {
  assert.equal(vatIdLooksValid("DE123456789"), true);
  assert.equal(vatIdLooksValid("DE12345678"), false, "eight digits is not enough");
  assert.equal(vatIdLooksValid("DE1234567890"), false, "ten is too many");
  assert.equal(vatIdLooksValid("FR12345678901"), true);
  assert.equal(vatIdLooksValid("nonsense"), false);
  assert.equal(normaliseVatId(" de 123.456-789 "), "DE123456789");
});

check("a Steuernummer is 10 to 13 digits, punctuation ignored", () => {
  assert.equal(taxNumberLooksValid("123/456/78901"), true);
  assert.equal(taxNumberLooksValid("12345"), false);
});

check("the issuer's own tax IDs are free text; only a foreign EU VAT ID is refused", () => {
  const note = "Steuernummer beantragt. Eine korrigierte Rechnung wird nach Erhalt der Steuernummer nachgereicht.";
  assert.equal(issuerTaxIdProblem("taxNumber", note, "DE"), undefined, "a note in place of a Steuernummer");
  assert.equal(issuerTaxIdProblem("vatId", note, "DE"), undefined, "a note in place of a USt-IdNr.");
  assert.equal(issuerTaxIdProblem("taxNumber", "12345", "DE"), undefined);
  assert.equal(issuerTaxIdProblem("vatId", "DE12345", "DE"), undefined);
  assert.equal(issuerTaxIdProblem("vatId", "DE123456789", "DE", "DE"), undefined);
  assert.match(issuerTaxIdProblem("vatId", "FR40303265045", "DE", "DE")!, /another country/);
  assert.equal(issuerTaxIdProblem("vatId", "202301234567 A", "GENERIC"), undefined);
  assert.match(issuerTaxIdProblem("vatId", "x".repeat(ISSUER_TAX_ID_MAX + 1), "GENERIC")!, /at most/);
  assert.match(issuerTaxIdProblem("taxNumber", "123\n456", "DE")!, /one line/);
  assert.equal(issuerTaxIdProblem("vatId", "  ", "DE"), undefined, "empty clears the field");
  // strict: the unchecked signup tax id prints only in a shape Zold knows.
  assert.match(issuerTaxIdProblem("vatId", "DE12345", "DE", undefined, true)!, /DE123456789/);
  assert.match(issuerTaxIdProblem("vatId", "GB123456789", "DE", undefined, true)!, /not an EU VAT ID/);
  assert.match(issuerTaxIdProblem("taxNumber", "12345", "DE", undefined, true)!, /Steuernummer/);
  assert.equal(issuerTaxIdProblem("taxNumber", "123456789", "EU", undefined, true), undefined, "an Austrian Steuernummer is 9 digits");
});

check("a Gabonese issuer's tax ID draws no 'not a VAT ID' warning", () => {
  const ga = checkCompliance(
    draft({ issuer: { ...issuer, country: "GA", vatId: "202301234567 A" } }),
    jurisdictionFor("GA"),
  );
  assert.equal(ga.warnings.find((w) => w.field === "issuer.vatId"), undefined);
  const de = checkCompliance(draft({ issuer: { ...issuer, vatId: "DE12345" } }), jurisdictionFor("DE"));
  assert.ok(de.warnings.some((w) => w.field === "issuer.vatId"), "a German issuer's typo is still caught");
});

check("EU membership drives the reverse-charge warnings", () => {
  assert.equal(isEuCountry("FR"), true);
  assert.equal(isEuCountry("DE"), true);
  assert.equal(isEuCountry("GB"), false, "post-Brexit");
  assert.equal(isEuCountry("CH"), false);
  assert.equal(isEuCountry(undefined), false);
});

check("invoice numbers template the year, and pad", () => {
  const n = formatInvoiceNumber(DEFAULT_SERIES, new Date("2026-08-30T00:00:00Z"));
  assert.equal(n, "INV-2026-0001");
  assert.equal(
    formatInvoiceNumber({ prefix: "{YY}{MM}-", next: 42, padding: 3 }, new Date("2026-03-05T00:00:00Z")),
    "2603-042",
  );
});


console.log("\nJurisdiction — which rules even apply");

check("Germany gets statutory rules, and its own paragraphs", () => {
  const j = jurisdictionFor("DE");
  assert.equal(j.ruleSet, "DE");
  assert.equal(j.verification, "statutory");
  assert.ok(j.reasons.includes("kleinunternehmer"));
  assert.ok(j.reasons.includes("reverse_charge_domestic"));
  assert.equal(j.simplifiedLimitCents, 25000, "§ 33 UStDV, checked");
});

check("another EU state gets the Directive baseline, NOT German paragraphs", () => {
  for (const code of ["PL", "SE", "FR"]) {
    const j = jurisdictionFor(code);
    assert.equal(j.ruleSet, "EU", `${code} should be EU`);
    assert.equal(j.verification, "directive");
    assert.equal(j.inEu, true);
    assert.ok(!j.reasons.includes("kleinunternehmer"), `${code} must not be offered § 19 UStG`);
    assert.ok(!j.reasons.includes("reverse_charge_domestic"), `${code} must not be offered § 13b`);
    assert.ok(j.reasons.includes("reverse_charge_eu"));
    assert.ok(j.reasons.includes("small_business_national"), "its own scheme, its own wording");
    assert.equal(j.simplifiedLimitCents, undefined, "we have not checked its threshold");
    assert.match(j.disclaimer, new RegExp(EU_MEMBER_STATES[code]));
  }
});

check("outside the EU nothing is claimed — structural checks only", () => {
  const j = jurisdictionFor("IN");
  assert.equal(j.ruleSet, "GENERIC");
  assert.equal(j.verification, "structural");
  assert.equal(j.inEu, false);
  assert.deepEqual([...j.reasons].sort(), ["not_registered", "other"]);
  assert.match(j.notVerified.join(" "), /GSTIN/, "India's actual requirements are named");
  assert.match(j.disclaimer, /does not support/);
});

check("a non-EU issuer gets no EU reason or note, and starts in its own currency", () => {
  for (const code of ["IN", "NG", "US"]) {
    const j = jurisdictionFor(code);
    for (const id of j.reasons) {
      const r = reasonForRuleSet(EXEMPTION_REASONS[id as keyof typeof EXEMPTION_REASONS], j.ruleSet);
      assert.equal(r.requiresFreeText, true, `${code}/${id}: the issuer writes the note`);
      assert.equal(r.legalBasis, "", `${code}/${id}: no citation is invented`);
      assert.doesNotMatch(`${r.label} ${r.hint} ${r.invoiceNote}`, /\bEU\b|Directive|UStG|Anderer/, `${code}/${id}`);
      assert.equal(vatNoteFor({ kind: "exempt", reason: id, note: "Not registered for GST" }, "en"), "Not registered for GST");
    }
  }
  assert.equal(jurisdictionFor("IN").currency, "INR");
  assert.equal(jurisdictionFor("NG").currency, "NGN");
  assert.equal(jurisdictionFor("DE").currency, "EUR");
  assert.equal(jurisdictionFor("PL").currency, "EUR", "settles in euros even outside the eurozone");
  assert.equal(jurisdictionFor("BR").currency, "EUR", "an unlisted country starts in the settlement currency");
});

check("an unknown country still resolves, and promises nothing", () => {
  const j = jurisdictionFor(undefined);
  assert.equal(j.ruleSet, "GENERIC");
  assert.ok(j.notVerified.length);
});

check("every jurisdiction names what it does NOT check", () => {
  for (const code of ["DE", "PL", "IN", "US"]) {
    const j = jurisdictionFor(code);
    assert.ok(j.notVerified.length >= 2, `${code} should name its gaps`);
    assert.ok(j.basis.length > 5);
  }
});

console.log("\nRules follow the issuer's country");

const plIssuer = { ...issuer, country: "PL", vatId: "PL1234567890" };

check("a German exemption is REFUSED for a Polish entity", () => {
  const r = checkCompliance(
    draft({
      issuer: plIssuer,
      treatment: { kind: "exempt", reason: "kleinunternehmer" },
    }),
    jurisdictionFor("PL"),
  );
  assert.equal(r.ok, false);
  const hit = r.errors.find((e) => e.field === "treatment");
  assert.ok(hit, "picking § 19 UStG in Poland must be refused");
  assert.match(hit!.message, /not part of the Poland rule set/);
});

check("the EU-wide reasons still work for a Polish entity", () => {
  const r = checkCompliance(
    draft({
      issuer: plIssuer,
      recipient: { ...recipient, country: "FR", vatId: "FR12345678901" },
      treatment: { kind: "exempt", reason: "reverse_charge_eu" },
    }),
    jurisdictionFor("PL"),
  );
  assert.equal(r.ok, true, r.errors.map((e) => e.message).join("; "));
  assert.equal(r.jurisdiction.ruleSet, "EU");
});

check("citations follow the rule set — no German paragraphs outside Germany", () => {
  const de = checkCompliance(draft({ number: undefined }), jurisdictionFor("DE"));
  assert.match(de.errors.find((e) => e.field === "number")!.legalBasis!, /UStG/);

  const pl = checkCompliance(
    draft({ issuer: plIssuer, number: undefined }),
    jurisdictionFor("PL"),
  );
  const plHit = pl.errors.find((e) => e.field === "number")!;
  assert.match(plHit.legalBasis!, /VAT Directive/, "cite the Directive, not the UStG");
  assert.doesNotMatch(plHit.legalBasis!, /UStG/);

  const inn = checkCompliance(
    draft({ issuer: { ...issuer, country: "IN" }, number: undefined }),
    jurisdictionFor("IN"),
  );
  assert.equal(
    inn.errors.find((e) => e.field === "number")!.legalBasis,
    undefined,
    "no law is being applied, so none is cited",
  );
});

check("the €250 simplified shortcut is German-only", () => {
  const small = { lines: [{ description: "Kleinteil", quantity: "1", unitPriceNet: "100.00" }], number: undefined, supplyDate: undefined, recipient: {} };
  assert.equal(checkCompliance(draft(small), jurisdictionFor("DE")).regime, "kleinbetrag");
  const pl = checkCompliance(draft({ ...small, issuer: plIssuer }), jurisdictionFor("PL"));
  assert.equal(pl.regime, "standard", "we have not checked Poland's threshold");
  assert.equal(pl.ok, false);
});

check("German rates are enforced in Germany and not asserted elsewhere", () => {
  const deBad = checkCompliance(
    draft({ treatment: { kind: "standard", rate: 23 } }),
    jurisdictionFor("DE"),
  );
  assert.equal(deBad.ok, false);
  assert.match(deBad.errors.find((e) => e.field === "treatment")!.message, /not a German rate/);

  const plOk = checkCompliance(
    draft({ issuer: plIssuer, treatment: { kind: "standard", rate: 23 } }),
    jurisdictionFor("PL"),
  );
  assert.equal(plOk.ok, true, plOk.errors.map((e) => e.message).join("; "));
  assert.equal(plOk.totals.vatCents, 23000, "23% of 1000.00");
});

check("every result reports how far it checked", () => {
  assert.equal(checkCompliance(draft(), jurisdictionFor("DE")).jurisdiction.verification, "statutory");
  assert.equal(
    checkCompliance(draft({ issuer: plIssuer }), jurisdictionFor("PL")).jurisdiction.verification,
    "directive",
  );
  const generic = checkCompliance(
    draft({ issuer: { ...issuer, country: "IN" }, treatment: { kind: "exempt", reason: "other", note: "GST reverse charge" } }),
    jurisdictionFor("IN"),
  );
  assert.equal(generic.jurisdiction.verification, "structural");
  assert.equal(generic.ok, true, "coherent — which is all we claim");
  assert.ok(generic.jurisdiction.notVerified.length, "and it says what it did not check");
});

console.log("\nCustom rules for countries we do not encode");

check("a custom rule needs an id, a label and the note it prints", () => {
  assert.throws(() => validateCustomReason({ id: "X", label: "a", invoiceNote: "n" }), /id of 2 to 40/);
  assert.throws(() => validateCustomReason({ id: "gst_rcm", label: "Reverse charge", invoiceNote: "" }), /note to print/);
  const ok = validateCustomReason({
    id: "gst_rcm",
    label: "GST reverse charge",
    legalBasis: "Section 9(3) CGST Act",
    invoiceNote: "Tax payable under reverse charge mechanism",
  });
  assert.equal(ok.id, "gst_rcm");
});

check("a custom rule is accepted where a built-in one would not be", () => {
  const custom = [
    validateCustomReason({
      id: "gst_rcm",
      label: "GST reverse charge",
      legalBasis: "Section 9(3) CGST Act",
      invoiceNote: "Tax payable under reverse charge mechanism",
      requiresRecipientVatId: true,
    }),
  ];
  const inIssuer = { ...issuer, country: "IN" };

  const missingId = checkCompliance(
    draft({ issuer: inIssuer, treatment: { kind: "exempt", reason: "gst_rcm" } }),
    jurisdictionFor("IN"),
    custom,
  );
  assert.equal(missingId.ok, false, "the custom rule's own requirement is enforced");
  assert.ok(missingId.errors.some((e) => e.field === "recipient.vatId"));

  const good = checkCompliance(
    draft({
      issuer: inIssuer,
      recipient: { ...recipient, country: "IN", vatId: "IN1234567890" },
      treatment: { kind: "exempt", reason: "gst_rcm" },
    }),
    jurisdictionFor("IN"),
    custom,
  );
  assert.equal(good.ok, true, good.errors.map((e) => e.message).join("; "));
  assert.equal(
    vatNoteFor({ kind: "exempt", reason: "gst_rcm" }, "en", custom),
    "Tax payable under reverse charge mechanism",
    "the user's wording is what prints",
  );
});

check("an unknown reason is refused rather than printed blank", () => {
  const r = checkCompliance(
    draft({ treatment: { kind: "exempt", reason: "made_up" } }),
    jurisdictionFor("DE"),
  );
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /not a known exemption reason/.test(e.message)));
});

// ── Foreign currency ────────────────────────────────────────────────────────

check("a currency code is normalised, and a blank one means the settlement currency", () => {
  assert.equal(normaliseInvoiceCurrency(" usd "), "USD");
  assert.equal(normaliseInvoiceCurrency(""), SETTLEMENT_CURRENCY);
  assert.equal(normaliseInvoiceCurrency(undefined), SETTLEMENT_CURRENCY);
});

check("a currency with no cents is refused, not approximated — it would be wrong by a factor of a hundred", () => {
  assert.throws(() => normaliseInvoiceCurrency("JPY"), /decimal places/);
  assert.throws(() => normaliseInvoiceCurrency("KWD"), /decimal places/);
  assert.throws(() => normaliseInvoiceCurrency("EURO"), /three-letter/);
});

check("the euro restatement is converted per rate bucket, so net plus tax equals gross in BOTH currencies", () => {
  const totals = computeTotals(
    [
      { description: "Design", quantity: "1", unitPriceNet: "1000.00", vatRate: 19 },
      { description: "Print", quantity: "3", unitPriceNet: "33.33", vatRate: 7 },
    ],
    { kind: "standard", rate: 19 },
  );
  const conv = convertTotals(totals, "USD", 1.1379, "test", "2026-09-10");
  assert.equal(totals.netCents + totals.vatCents, totals.grossCents);
  assert.equal(conv.netCents + conv.vatCents, conv.grossCents, "the converted column has to add up too");
  assert.equal(conv.buckets.reduce((s, b) => s + b.vatCents, 0), conv.vatCents);
  assert.equal(conv.to, SETTLEMENT_CURRENCY);
  assert.equal(conv.from, "USD");
  // 1000 USD net at 1.1379 is 878.81 EUR, not 1000.
  assert.equal(conv.buckets.find((b) => b.rate === 19)!.netCents, Math.round(100_000 / 1.1379));
});

check("a rate that is not a positive number is refused rather than producing a nonsense column", () => {
  const totals = computeTotals([{ description: "x", quantity: "1", unitPriceNet: "10.00", vatRate: 19 }], { kind: "standard", rate: 19 });
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => convertTotals(totals, "USD", bad, "t", "d"), InvoiceComplianceError);
  }
});

check("a German invoice in a foreign currency with NO euro restatement is refused — § 16 Abs. 6 wants the tax amount in euro", () => {
  const r = checkCompliance(draft({ currency: "USD" }), jurisdictionFor("DE"));
  assert.equal(r.ok, false);
  const e = r.errors.find((x) => x.field === "currency");
  assert.ok(e, JSON.stringify(r.errors));
  assert.match(e!.message, /must also be shown in EUR/);
  assert.equal(e!.legalBasis, "§ 16 Abs. 6 UStG");
});

check("with the restatement attached it passes, and a euro invoice never needed one", () => {
  const totals = computeTotals(draft().lines, draft().treatment);
  const conversion = convertTotals(totals, "USD", 1.1379, "test", "2026-09-10");
  const withConv = checkCompliance(draft({ currency: "USD", conversion }), jurisdictionFor("DE"));
  assert.equal(withConv.ok, true, withConv.errors.map((e) => e.message).join("; "));
  assert.equal(checkCompliance(draft(), jurisdictionFor("DE")).ok, true);
});

check("a restatement computed from a different currency than the invoice is refused", () => {
  const totals = computeTotals(draft().lines, draft().treatment);
  const wrong = convertTotals(totals, "GBP", 0.84, "test", "2026-09-10");
  const r = checkCompliance(draft({ currency: "USD", conversion: wrong }), jurisdictionFor("DE"));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /computed from GBP, not USD/.test(e.message)));
});

check("an EU issuer is told the euro figure is not its own national conversion — we encoded Germany, not 26 others", () => {
  const totals = computeTotals(draft({ issuer: { ...draft().issuer, country: "PL" } }).lines, draft().treatment);
  const conversion = convertTotals(totals, "USD", 1.1379, "test", "2026-09-10");
  const pl = checkCompliance(
    draft({ issuer: { ...draft().issuer, country: "PL" }, currency: "USD", conversion }),
    jurisdictionFor("PL"),
  );
  assert.ok(
    pl.jurisdiction.notVerified.some((n) => /non-euro member state's own currency/.test(n)),
    JSON.stringify(pl.jurisdiction.notVerified),
  );
  assert.ok(!pl.errors.some((e) => /§ 16 Abs. 6/.test(e.legalBasis ?? "")), "no German paragraph at a Polish entity");
});

check("an invoice's language is its own choice, falling back to the profile, then English", () => {
  assert.equal(invoiceLanguage("en", "de"), "en");
  assert.equal(invoiceLanguage("fr", "de"), "fr");
  assert.equal(invoiceLanguage("es", "en"), "es");
  assert.equal(invoiceLanguage(undefined, "en"), "en");
  assert.equal(invoiceLanguage("", "de"), "de");
  assert.equal(invoiceLanguage("", undefined), "en");
  // Anything outside the four written languages resolves to English.
  assert.equal(invoiceLanguage("it", "de"), "en");
});

check("a typed due date wins over payment terms, and cannot precede the invoice or be no date at all", () => {
  assert.equal(invoiceDueDate("2026-10-13", "2026-09-29", "2026-10-06"), "2026-10-13");
  assert.equal(invoiceDueDate(undefined, "2026-09-29", "2026-10-06"), "2026-10-06");
  assert.equal(invoiceDueDate("", "2026-09-29", undefined), undefined);
  assert.equal(invoiceDueDate("2026-09-29", "2026-09-29", undefined), "2026-09-29");
  assert.throws(() => invoiceDueDate("2026-09-28", "2026-09-29", undefined), /before the invoice date/);
  assert.throws(() => invoiceDueDate("2026-02-30", "2026-01-01", undefined), /not a due date/);
  assert.throws(() => invoiceDueDate("13.10.2026", "2026-09-29", undefined), /not a due date/);
});

console.log("\nAudit fixes: Directive content, euro limit, line rates, sole traders");

const frIssuer = { name: "Atelier SARL", addressLine: "1 rue X", postalCode: "75001", city: "Paris", country: "FR", vatId: "FR40303265045" };
const frDraft = (over: Partial<InvoiceDraft> = {}) =>
  draft({ issuer: frIssuer, recipient: { ...recipient, vatId: "DE123456789" }, recipientIsBusiness: true, treatment: { kind: "exempt", reason: "reverse_charge_eu" }, ...over });

check("an EU issuer gets the Directive's content checks, citing the Directive", () => {
  assert.ok(checkCompliance(frDraft(), jurisdictionFor("FR")).ok, "a complete French reverse-charge invoice passes");
  const bare = checkCompliance(
    frDraft({ issuer: { ...frIssuer, vatId: undefined }, recipient: { name: "B", country: "DE" }, supplyDate: undefined, lines: [{ description: "", quantity: "1", unitPriceNet: "1000" }] }),
    jurisdictionFor("FR"),
  );
  const fields = bare.errors.map((e) => e.field);
  for (const f of ["issuer.vatId", "recipient.vatId", "recipient.address", "supplyDate", "lines"]) assert.ok(fields.includes(f), f);
  assert.ok(bare.errors.every((e) => !/UStG/.test(e.legalBasis ?? "")), "no German paragraph at a French issuer");
  const priv = checkCompliance(frDraft({ recipientIsBusiness: false }), jurisdictionFor("FR"));
  assert.ok(priv.errors.some((e) => e.field === "recipient.isBusiness"));
  const invalid = checkCompliance(frDraft({ recipientVatCheck: { vatId: "DE123456789", status: "invalid", checkedAt: "2026-11-27" } }), jurisdictionFor("FR"));
  assert.ok(invalid.errors.some((e) => e.field === "recipient.vatId"));
});

check("German-only rules stay German: an EU issuer may charge 23% and needs no Steuernummer", () => {
  const pl = checkCompliance(
    draft({ issuer: { ...frIssuer, country: "PL", vatId: "PL5260250995", taxNumber: undefined }, treatment: { kind: "standard", rate: 23 } }),
    jurisdictionFor("PL"),
  );
  assert.ok(pl.ok, pl.errors.map((e) => e.message).join("; "));
});

check("an EU issuer charging VAT must show its VAT ID (Art. 226(3)); a note never stands in outside Germany", () => {
  const taxed = checkCompliance(draft({ issuer: { ...frIssuer, vatId: undefined } }), jurisdictionFor("FR"));
  assert.ok(taxed.errors.some((e) => e.field === "issuer.vatId" && /226\(3\)/.test(e.legalBasis ?? "")));
  const taxedNote = checkCompliance(draft({ issuer: { ...frIssuer, vatId: "applied for" } }), jurisdictionFor("FR"));
  assert.ok(taxedNote.errors.some((e) => e.field === "issuer.vatId"), "a note is no VAT ID on a taxed EU invoice");
  const noted = checkCompliance(frDraft({ issuer: { ...frIssuer, vatId: "applied for" } }), jurisdictionFor("FR"));
  assert.ok(noted.errors.some((e) => e.field === "issuer.vatId"), "the § 31 Abs. 5 UStDV warning is German only");
});

check("§ 33 UStDV's €250 is judged in euro on a foreign-currency invoice", () => {
  const lines = [{ description: "x", quantity: "1", unitPriceNet: "200", vatRate: 19 }];
  const totals = computeTotals(lines, { kind: "standard", rate: 19 });
  const conversion = convertTotals(totals, "GBP", 0.84, "ecb", "2026-11-27");
  const r = checkCompliance(draft({ lines, recipient: {}, currency: "GBP", conversion }), jurisdictionFor("DE"));
  assert.notEqual(r.regime, "kleinbetrag", "£238 is about €283");
  assert.ok(r.errors.some((e) => e.field === "recipient.name"));
});

check("every German line's rate is checked, not only the invoice default", () => {
  const off = checkCompliance(draft({ lines: [{ description: "x", quantity: "1", unitPriceNet: "100", vatRate: 16 }] }), jurisdictionFor("DE"));
  assert.ok(off.errors.some((e) => /16% is not a German rate/.test(e.message)));
  const zero = checkCompliance(draft({ lines: [
    { description: "x", quantity: "1", unitPriceNet: "100", vatRate: 19 },
    { description: "y", quantity: "1", unitPriceNet: "100", vatRate: 0 },
  ] }), jurisdictionFor("DE"));
  assert.ok(zero.errors.some((e) => /0% is not a German rate/.test(e.message)));
  const mixed = checkCompliance(draft({ lines: [
    { description: "x", quantity: "1", unitPriceNet: "100", vatRate: 19 },
    { description: "y", quantity: "1", unitPriceNet: "100", vatRate: 7 },
  ] }), jurisdictionFor("DE"));
  assert.ok(mixed.ok);
});

check("a sole trader with only a trading name is asked for their own name; GENERIC is not", () => {
  const de = checkCompliance(draft({ issuerNameIsTradingName: true }), jurisdictionFor("DE"));
  assert.ok(de.errors.some((e) => e.field === "issuer.legalName" && /§ 14 Abs. 4 Nr. 1/.test(e.legalBasis ?? "")));
  const fr = checkCompliance(frDraft({ issuerNameIsTradingName: true }), jurisdictionFor("FR"));
  assert.ok(fr.errors.some((e) => e.field === "issuer.legalName" && /Art. 226/.test(e.legalBasis ?? "")));
  const inIssuer = checkCompliance(draft({ issuer: { ...issuer, country: "IN" }, issuerNameIsTradingName: true }), jurisdictionFor("IN"));
  assert.ok(!inIssuer.errors.some((e) => e.field === "issuer.legalName"));
});

check("§ 33 UStDV never simplifies an intra-community supply or § 13b reverse charge", () => {
  const small = [{ description: "x", quantity: "1", unitPriceNet: "100" }];
  for (const reason of ["intra_community_supply", "reverse_charge_domestic"] as const) {
    const r = checkCompliance(draft({ lines: small, recipient: {}, treatment: { kind: "exempt", reason } }), jurisdictionFor("DE"));
    assert.equal(r.regime, "standard", reason);
    assert.ok(r.errors.some((e) => e.field === "recipient.address"), reason);
  }
  assert.equal(checkCompliance(draft({ lines: small, recipient: {} }), jurisdictionFor("DE")).regime, "kleinbetrag");
});

check("a German invoice's default rate is checked even when every line overrides it", () => {
  const r = checkCompliance(
    draft({ treatment: { kind: "standard", rate: 16 }, lines: [{ description: "x", quantity: "1", unitPriceNet: "300", vatRate: 19 }] }),
    jurisdictionFor("DE"),
  );
  assert.ok(r.errors.some((e) => /16% is not a German rate/.test(e.message)));
});

console.log(`\n${passed} checks passed${process.exitCode ? " (with failures above)" : ""}\n`);
console.log("NOT COVERED: XRechnung / ZUGFeRD (EN 16931) e-invoicing. German B2B must already");
console.log("be able to RECEIVE e-invoices; the obligation to ISSUE them phases in from 2027.\n");
