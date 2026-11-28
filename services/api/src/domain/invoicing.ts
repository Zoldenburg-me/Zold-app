/**
 * Invoice compliance, per jurisdiction.
 *
 * Not tax advice, and the app says so wherever this surfaces. This module
 * encodes the content rules for an invoice, so the software cannot issue a
 * document that is missing a mandatory field or shows tax it does not owe.
 * Whether a transaction is exempt is the user's call with their accountant.
 *
 * Which rules apply comes from jurisdictions.ts, by the issuing entity's
 * country: Germany gets encoded paragraphs, other EU states the VAT Directive
 * baseline plus their own national rules, and everywhere else structural checks
 * and a statement that no tax law was applied. Every report carries the
 * verification level, so "ok" never claims more coverage than we have.
 *
 * §14c UStG drives the design: a VAT amount shown but not owed is owed anyway
 * (unrichtiger Steuerausweis), and the recipient cannot deduct it. So
 * VatTreatment is a discriminated union whose exempt arm has no rate and no tax
 * field; the type makes "exempt" and "a VAT amount" impossible to combine.
 *
 * A missing mandatory field costs the recipient their input-tax deduction until
 * the issuer sends a corrected invoice, so it is validated before issue.
 *
 * Sources: §14 Abs. 4 UStG (ten mandatory details), §33 UStDV
 * (Kleinbetragsrechnung, €250 gross), §34a UStDV (Kleinunternehmer invoice
 * contents, new 2025), §19 UStG (thresholds raised 2025 to €25,000 prior year /
 * €100,000 current), §13b UStG and Art. 196 MwStSystRL (reverse charge),
 * §4 Nr. 1a/1b i.V.m. §§ 6, 6a UStG (export and intra-community supply).
 */

import { euVatIdLooksValid, vatIdShape } from "./vat-ids.js";
import {
  jurisdictionFor,
  type CustomExemptionReason,
  type JurisdictionProfile,
  type RuleSetId,
  type VerificationLevel,
} from "./jurisdictions.js";

// ── VAT treatment ───────────────────────────────────────────────────────────

/**
 * A VAT percentage. Deliberately a plain number rather than a German 19|7
 * union: Poland charges 23, Sweden 25, and shipping a rate table for 27 member
 * states would mean asserting 27 numbers we have not checked and that change by
 * statute. An org sets the rates it charges; Germany is the one place we
 * enforce the permitted values, because we have checked them.
 */
export type VatRate = number;

/** The only rates a German invoice may carry. */
export const DE_RATES = [19, 7] as const;

export type ExemptionReasonId =
  | "kleinunternehmer"
  | "reverse_charge_eu"
  | "reverse_charge_domestic"
  | "intra_community_supply"
  | "export_third_country"
  | "not_taxable_place_of_supply"
  /** Every member state has a small-business scheme; the threshold and the
   *  required wording differ, so the issuer supplies the note. Germany's is
   *  encoded separately as `kleinunternehmer`. */
  | "small_business_national"
  /** Outside the EU: the issuer is not registered for VAT/GST and charges
   *  none. We have no country's wording for it, so the issuer writes the note. */
  | "not_registered"
  | "other";

export interface ExemptionReason {
  id: ExemptionReasonId;
  /** What the user picks in the UI. */
  label: string;
  labelEn: string;
  /** The German statute, shown next to the choice under the DE rule set. */
  legalBasis: string;
  /** The Directive article, shown to every other member state. Quoting a German
   *  paragraph at a Polish entity is the leak this whole split exists to close. */
  legalBasisEu?: string;
  /**
   * The note that MUST appear on the invoice. For reverse charge the wording is
   * not decorative: since 30.6.2013 the invoice must carry
   * "Steuerschuldnerschaft des Leistungsempfängers" (or the equivalent term in
   * another official EU language, per Art. 226 Nr. 11a MwStSystRL).
   */
  invoiceNote: string;
  invoiceNoteEn: string;
  /** Reverse charge and intra-community supply need both parties identified. */
  requiresIssuerVatId: boolean;
  requiresRecipientVatId: boolean;
  /** `other` makes the user write the basis themselves. */
  requiresFreeText?: boolean;
  /** One line explaining when this applies, for the picker. */
  hint: string;
}

export const EXEMPTION_REASONS: Record<ExemptionReasonId, ExemptionReason> = {
  kleinunternehmer: {
    id: "kleinunternehmer",
    label: "Kleinunternehmerregelung",
    labelEn: "Small business scheme",
    legalBasis: "§ 19 UStG",
    invoiceNote: "Gemäß § 19 UStG wird keine Umsatzsteuer berechnet.",
    invoiceNoteEn:
      "No VAT charged under the small business scheme (§ 19 German VAT Act).",
    requiresIssuerVatId: false,
    requiresRecipientVatId: false,
    hint: "Your turnover stayed under €25,000 last year and is expected under €100,000 this year.",
  },
  reverse_charge_eu: {
    id: "reverse_charge_eu",
    label: "Reverse Charge (EU-Ausland)",
    labelEn: "Reverse charge (EU)",
    legalBasis: "§ 3a Abs. 2 UStG, Art. 196 MwStSystRL",
    legalBasisEu: "Art. 196 VAT Directive 2006/112/EC",
    invoiceNote: "Steuerschuldnerschaft des Leistungsempfängers",
    invoiceNoteEn: "Reverse charge — VAT to be accounted for by the recipient",
    requiresIssuerVatId: true,
    requiresRecipientVatId: true,
    hint: "Service to a business in another EU country. Both VAT IDs must appear on the invoice.",
  },
  reverse_charge_domestic: {
    id: "reverse_charge_domestic",
    label: "Reverse Charge (Inland)",
    labelEn: "Reverse charge (domestic)",
    legalBasis: "§ 13b UStG",
    invoiceNote: "Steuerschuldnerschaft des Leistungsempfängers (§ 13b UStG)",
    invoiceNoteEn:
      "Reverse charge — VAT to be accounted for by the recipient (§ 13b German VAT Act)",
    requiresIssuerVatId: false,
    requiresRecipientVatId: false,
    hint: "Domestic cases under § 13b, such as construction services between businesses.",
  },
  intra_community_supply: {
    id: "intra_community_supply",
    label: "Innergemeinschaftliche Lieferung",
    labelEn: "Intra-community supply",
    legalBasis: "§ 4 Nr. 1b i. V. m. § 6a UStG",
    legalBasisEu: "Art. 138 VAT Directive 2006/112/EC",
    invoiceNote: "Steuerfreie innergemeinschaftliche Lieferung",
    invoiceNoteEn: "VAT-exempt intra-community supply",
    requiresIssuerVatId: true,
    requiresRecipientVatId: true,
    hint: "Goods shipped to a business in another EU country. Both VAT IDs must appear.",
  },
  export_third_country: {
    id: "export_third_country",
    label: "Ausfuhrlieferung (Drittland)",
    labelEn: "Export (non-EU)",
    legalBasis: "§ 4 Nr. 1a i. V. m. § 6 UStG",
    legalBasisEu: "Art. 146 VAT Directive 2006/112/EC",
    invoiceNote: "Steuerfreie Ausfuhrlieferung",
    invoiceNoteEn: "VAT-exempt export supply",
    requiresIssuerVatId: false,
    requiresRecipientVatId: false,
    hint: "Goods shipped outside the EU.",
  },
  not_taxable_place_of_supply: {
    id: "not_taxable_place_of_supply",
    label: "Nicht steuerbar (Leistungsort im Ausland)",
    labelEn: "Not taxable here (place of supply is abroad)",
    legalBasis: "§ 3a Abs. 2 UStG",
    legalBasisEu: "Art. 44 VAT Directive 2006/112/EC",
    invoiceNote: "Nicht steuerbare sonstige Leistung, Leistungsort im Ausland",
    invoiceNoteEn: "Not subject to VAT here — place of supply is abroad",
    requiresIssuerVatId: false,
    requiresRecipientVatId: false,
    hint: "Service to a business outside the EU, where the place of supply is not Germany.",
  },
  small_business_national: {
    id: "small_business_national",
    label: "Small business scheme (national)",
    labelEn: "Small business scheme (national)",
    legalBasis: "EU VAT Directive Art. 282–292, as implemented nationally",
    // The required note differs per member state; the user writes it.
    invoiceNote: "",
    invoiceNoteEn: "",
    requiresIssuerVatId: false,
    requiresRecipientVatId: false,
    requiresFreeText: true,
    hint: "Your country's small-business exemption. Write the note and citation your own rules require.",
  },
  not_registered: {
    id: "not_registered",
    label: "Not registered for VAT or GST",
    labelEn: "Not registered for VAT or GST",
    legalBasis: "—",
    invoiceNote: "",
    invoiceNoteEn: "",
    requiresIssuerVatId: false,
    requiresRecipientVatId: false,
    requiresFreeText: true,
    hint: "You are not registered for VAT, GST or sales tax, so you charge none. Write the note your country requires; Zold has no wording for it.",
  },
  other: {
    id: "other",
    label: "Anderer Grund",
    labelEn: "Other reason",
    legalBasis: "—",
    invoiceNote: "",
    invoiceNoteEn: "",
    requiresIssuerVatId: false,
    requiresRecipientVatId: false,
    requiresFreeText: true,
    hint: "Write the exemption and its legal basis yourself. It must appear on the invoice.",
  },
};

/**
 * Charge VAT, or do not and say why.
 *
 * A discriminated union rather than `{ rate, exempt, reason }`, precisely so
 * that "exempt with a tax amount" cannot be represented at all. §14c makes that
 * combination expensive, and the cheapest place to make it impossible is here.
 */
export type VatTreatment =
  | { kind: "standard"; rate: Exclude<VatRate, 0> }
  | {
      kind: "exempt";
      /** A built-in ExemptionReasonId, or the id of an org-defined custom rule. */
      reason: ExemptionReasonId | string;
      /** Required when the reason is `other`; otherwise the canonical note. */
      note?: string;
    };

/**
 * The label and citation to SHOW for a reason, given the rule set in force.
 * Under EU the English label and the Directive article; under DE the German
 * ones. A Polish entity must never be shown "§ 3a Abs. 2 UStG".
 */
export function reasonForRuleSet(r: ExemptionReason, ruleSet: RuleSetId) {
  if (ruleSet === "DE") return { ...r, label: r.label, legalBasis: r.legalBasis };
  return {
    ...r,
    label: r.labelEn,
    // No invented citation for a free-text reason: the issuer supplies both the
    // wording and the basis, and implying otherwise would be a small lie.
    legalBasis: r.requiresFreeText ? "" : (r.legalBasisEu ?? ""),
    invoiceNote: r.invoiceNoteEn || r.invoiceNote,
  };
}

export function vatNoteFor(
  t: VatTreatment,
  lang: InvoiceLanguage = "de",
  /** Reasons the org defined for a country we do not encode. */
  customReasons: CustomExemptionReason[] = [],
): string {
  if (t.kind === "standard") return "";
  const custom = customReasons.find((c) => c.id === t.reason);
  if (custom) return custom.invoiceNote;
  const r = EXEMPTION_REASONS[t.reason as ExemptionReasonId];
  // `other` and the national small-business scheme both have wording the issuer
  // supplies — inventing one would be the most confident kind of wrong.
  if (!r || r.requiresFreeText) return t.note?.trim() ?? "";
  return lang === "de" ? r.invoiceNote : r.invoiceNoteEn;
}

// ── Money ───────────────────────────────────────────────────────────────────

/**
 * Cents in, cents out. Invoice arithmetic is done in integer minor units
 * because a VAT total that has been through a float is a total that will not
 * reconcile against the tax return.
 */
export function toCents(amount: string | number): number {
  const n = typeof amount === "number" ? amount : Number(amount);
  if (!Number.isFinite(n)) throw new InvoiceComplianceError(`"${amount}" is not an amount.`);
  return Math.round(n * 100);
}

export function fromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

export class InvoiceComplianceError extends Error {}

export interface InvoiceLineInput {
  description: string;
  quantity: string;
  unitPriceNet: string;
  /** Per-line rate, so one invoice can mix 19% and 7%. Ignored when exempt. */
  vatRate?: VatRate;
}

export interface ComputedLine extends InvoiceLineInput {
  netCents: number;
  vatCents: number;
  appliedRate: VatRate;
}

export interface VatBucket {
  rate: VatRate;
  netCents: number;
  vatCents: number;
}

export interface InvoiceTotals {
  lines: ComputedLine[];
  /** §14 Abs. 4 Nr. 8: the consideration must be broken down BY TAX RATE. */
  buckets: VatBucket[];
  netCents: number;
  vatCents: number;
  grossCents: number;
}

/**
 * A line's net amount in cents. Round once, after multiplying: a sub-cent unit
 * price (10000 × €0.004) must not be rounded to whole cents first.
 * toPrecision(15) drops float noise (1 × 1.005 is 100.49999… cents raw).
 * Shared by computeTotals, validateLines (invoice-link submit) and, mirrored
 * line for line, public/invoice-totals.js (the supplier form).
 */
export const lineNetCents = (quantity: number, unitPrice: number) =>
  Math.round(Number((unitPrice * quantity * 100).toPrecision(15)));

/**
 * Compute a line-by-line total with the per-rate breakdown §14 Abs. 4 Nr. 8
 * requires. VAT is rounded once per rate bucket, not per line — rounding each
 * line and summing drifts against what the tax office recomputes.
 */
export function computeTotals(
  lines: InvoiceLineInput[],
  treatment: VatTreatment,
): InvoiceTotals {
  if (!lines.length) throw new InvoiceComplianceError("An invoice needs at least one line.");

  const computed: ComputedLine[] = [];
  const byRate = new Map<VatRate, number>();

  for (const [i, line] of lines.entries()) {
    const qty = Number(line.quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new InvoiceComplianceError(`Line ${i + 1} has an unusable quantity.`);
    }
    const unitPrice = Number(line.unitPriceNet);
    if (!Number.isFinite(unitPrice)) throw new InvoiceComplianceError(`"${line.unitPriceNet}" is not an amount.`);
    if (unitPrice < 0) {
      throw new InvoiceComplianceError(`Line ${i + 1} has a negative unit price.`);
    }
    const netCents = lineNetCents(qty, unitPrice);
    // When exempt, every line is 0% whatever the line says. The treatment
    // belongs to the invoice; a stray line rate would be a §14c error.
    const appliedRate: VatRate = treatment.kind === "exempt" ? 0 : (line.vatRate ?? treatment.rate);
    // Plausibility only. WHICH rates are permitted is a question about the
    // issuer's country, answered in checkCompliance — Germany allows 19 and 7,
    // Poland 23/8/5, Sweden 25/12/6, and we do not ship that table.
    if (
      treatment.kind === "standard" &&
      (!Number.isFinite(appliedRate) || appliedRate < 0 || appliedRate > 100)
    ) {
      throw new InvoiceComplianceError(
        `Line ${i + 1} uses a ${appliedRate}% rate, which is not a percentage.`,
      );
    }
    byRate.set(appliedRate, (byRate.get(appliedRate) ?? 0) + netCents);
    computed.push({ ...line, netCents, vatCents: 0, appliedRate });
  }

  const buckets: VatBucket[] = [...byRate.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([rate, netCents]) => ({
      rate,
      netCents,
      vatCents: Math.round((netCents * rate) / 100),
    }));

  // Attribute each bucket's rounded VAT back onto its lines, largest remainder
  // first, so the line column adds up to the bucket exactly.
  for (const bucket of buckets) {
    const lines = computed.filter((l) => l.appliedRate === bucket.rate);
    let assigned = 0;
    lines.forEach((l, idx) => {
      if (idx === lines.length - 1) l.vatCents = bucket.vatCents - assigned;
      else {
        const share = bucket.netCents
          ? Math.round((bucket.vatCents * l.netCents) / bucket.netCents)
          : 0;
        l.vatCents = share;
        assigned += share;
      }
    });
  }

  const netCents = buckets.reduce((s, b) => s + b.netCents, 0);
  const vatCents = buckets.reduce((s, b) => s + b.vatCents, 0);
  return { lines: computed, buckets, netCents, vatCents, grossCents: netCents + vatCents };
}

// ── Identifiers ─────────────────────────────────────────────────────────────

/* VAT ID shapes live in vat-ids.ts, one pattern per country. */
export { normaliseVatId } from "./vat-ids.js";

/** An EU VAT ID (a member state's, or XI), by its country's own shape: the
 *  identifier reverse charge and intra-community supply require. */
export function vatIdLooksValid(v: string): boolean {
  return euVatIdLooksValid(v);
}

/** German Steuernummer: 10–13 digits, commonly written with / and spaces. */
export function taxNumberLooksValid(v: string): boolean {
  return /^\d{10,13}$/.test(v.replace(/[\s./-]/g, ""));
}

/** The longest issuer tax identifier, room for a note such as "Steuernummer beantragt. …". */
export const ISSUER_TAX_ID_MAX = 200;

/**
 * The tax identifiers an invoice prints for its issuer. The business profile's
 * when it names one; until then the tax id typed at signup stands in, sorted by
 * shape (country letters first: a VAT ID) and only if it passes the same check
 * the profile does, so an unchecked number never prints.
 */
export function issuerTaxIds(org: {
  taxId?: string;
  address?: { country?: string };
  invoicing?: { vatId?: string; taxNumber?: string };
}): { vatId?: string; taxNumber?: string } {
  const inv = org.invoicing;
  if (inv?.vatId || inv?.taxNumber) return { vatId: inv.vatId, taxNumber: inv.taxNumber };
  const signup = org.taxId?.trim();
  if (!signup) return {};
  const field = /^[A-Za-z]{2}\s*[0-9A-Za-z]/.test(signup) ? "vatId" : "taxNumber";
  const value = field === "vatId" ? signup.replace(/\s+/g, "").toUpperCase() : signup;
  const country = org.address?.country;
  if (issuerTaxIdProblem(field, value, jurisdictionFor(country).ruleSet, country, true)) return {};
  return { [field]: value };
}

/**
 * Why the issuer's own VAT ID or tax number cannot be saved, or undefined when
 * it can. Both fields are optional free text (a note such as "Steuernummer
 * beantragt" is allowed): only one line and a length cap are enforced, plus a
 * well-formed EU VAT ID from another country than the issuer's. `strict` (the
 * unchecked signup tax id) also requires a shape Zold knows: an EU VAT ID under
 * DE and EU, a Steuernummer under DE.
 */
export function issuerTaxIdProblem(
  field: "vatId" | "taxNumber",
  value: string,
  ruleSet: RuleSetId,
  country?: string,
  strict = false,
): string | undefined {
  const v = value.trim();
  if (!v) return undefined;
  if (v.length > ISSUER_TAX_ID_MAX || /[\u0000-\u001f\u007f]/.test(v)) {
    return `${field === "vatId" ? "A VAT ID" : "A tax number"} is at most ${ISSUER_TAX_ID_MAX} characters on one line.`;
  }
  if (field === "vatId" && ruleSet !== "GENERIC") {
    const shape = vatIdShape(v);
    if (shape.ok && shape.vies) {
      // A German VAT ID on a French entity is someone else's number. Greece's prefix is EL.
      const c = country?.toUpperCase();
      const expected = c === "GR" ? "EL" : c;
      if (expected && shape.prefix !== expected) {
        return `${v} is a VAT ID from another country. An entity in ${c} invoices with a VAT ID starting ${expected}.`;
      }
      return undefined;
    }
    if (strict) return shape.ok ? `${v} is not an EU VAT ID.` : shape.reason;
  }
  if (strict && field === "taxNumber" && ruleSet === "DE" && !taxNumberLooksValid(v)) {
    return `${v} does not look like a Steuernummer (10 to 13 digits).`;
  }
  return undefined;
}

const EU_COUNTRIES = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU",
  "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
]);

export const isEuCountry = (code?: string) => Boolean(code && EU_COUNTRIES.has(code.toUpperCase()));

// ── Compliance check ────────────────────────────────────────────────────────

export interface Party {
  name?: string;
  addressLine?: string;
  postalCode?: string;
  city?: string;
  country?: string;
  vatId?: string;
  taxNumber?: string;
}

/**
 * Invoices denominated in a currency other than the settlement currency.
 *
 * The invoice may be written in the customer's currency, but the money arrives
 * in euro (or as USDC quoted from euro), the only rail that exists. So a
 * foreign-currency invoice carries its own face amounts and the euro
 * restatement, at a rate frozen at issue.
 *
 * § 16 Abs. 6 UStG: a German invoice may state amounts in a foreign currency,
 * but the tax amount must also be given in euro, or the recipient loses the
 * input-tax deduction. So the conversion is printed, and a currency we cannot
 * price is refused.
 */

/**
 * Currencies whose minor unit is not 1/100.
 *
 * Everything here computes in integer minor units at two decimals, which is
 * wrong by a factor of 100 for a currency with none (JPY) or 10 for one with
 * three (KWD). Refused by name. The list need not be exhaustive: unknown codes
 * are still checked against the rate feed.
 */
export const NON_CENTESIMAL_CURRENCIES: Record<string, number> = {
  JPY: 0, KRW: 0, VND: 0, CLP: 0, ISK: 0, HUF: 0, TWD: 0, PYG: 0, RWF: 0,
  UGX: 0, XAF: 0, XOF: 0, XPF: 0, DJF: 0, GNF: 0, KMF: 0, VUV: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

const CURRENCY_RE = /^[A-Z]{3}$/;

/** The currency an invoice is settled and taxed in. Everything converts to it. */
export const SETTLEMENT_CURRENCY = "EUR";

/**
 * Normalise the currency code and refuse what we cannot represent. An
 * unpriceable or non-centesimal currency would put wrong numbers on a tax
 * document.
 */
export function normaliseInvoiceCurrency(raw: unknown): string {
  const code = String(raw ?? "").trim().toUpperCase();
  if (!code) return SETTLEMENT_CURRENCY;
  if (!CURRENCY_RE.test(code)) {
    throw new InvoiceComplianceError(`"${code}" is not a three-letter currency code.`);
  }
  const minor = NON_CENTESIMAL_CURRENCIES[code];
  if (minor !== undefined) {
    throw new InvoiceComplianceError(
      `${code} is written with ${minor} decimal places and this invoice builder works in ` +
        `hundredths. Issuing in ${code} would put wrong figures on a tax document, so it is ` +
        `refused rather than approximated.`,
    );
  }
  return code;
}

export interface InvoiceConversion {
  /** The invoice's own currency. */
  from: string;
  /** Always the settlement currency; named so the document can say it. */
  to: string;
  /** Units of `from` per 1 `to` — the shape the rate feed publishes. */
  rate: number;
  rateProvider: string;
  rateAsOf: string;
  /** The same totals in `to`, minor units. */
  netCents: number;
  vatCents: number;
  grossCents: number;
  buckets: VatBucket[];
}

/**
 * Restate totals in the settlement currency.
 *
 * Converted PER RATE BUCKET and summed, never by converting the totals — the
 * same discipline `computeTotals` applies to VAT rounding, and for the same
 * reason: net plus tax has to equal gross in both currencies, and two
 * independently rounded totals do not reliably agree.
 */
export function convertTotals(
  totals: InvoiceTotals,
  from: string,
  rate: number,
  rateProvider: string,
  rateAsOf: string,
): InvoiceConversion {
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new InvoiceComplianceError(`The ${from} rate is not a positive number.`);
  }
  const conv = (minor: number) => Math.round(minor / rate);
  const buckets = totals.buckets.map((b) => ({
    rate: b.rate,
    netCents: conv(b.netCents),
    vatCents: conv(b.vatCents),
  }));
  const netCents = buckets.reduce((s, b) => s + b.netCents, 0);
  const vatCents = buckets.reduce((s, b) => s + b.vatCents, 0);
  return {
    from,
    to: SETTLEMENT_CURRENCY,
    rate,
    rateProvider,
    rateAsOf,
    netCents,
    vatCents,
    grossCents: netCents + vatCents,
    buckets,
  };
}

export interface InvoiceDraft {
  number?: string;
  issueDate?: string;
  /** §14 Abs. 4 Nr. 6: the time of supply, or the period. */
  supplyDate?: string;
  supplyPeriod?: { from: string; to: string };
  issuer: Party;
  recipient: Party;
  lines: InvoiceLineInput[];
  treatment: VatTreatment;
  /** Set for a self-billed invoice; the word "Gutschrift" then becomes mandatory. */
  selfBilled?: boolean;
  /** ISO 4217. Defaults to the settlement currency. */
  currency?: string;
  /** The settlement-currency restatement, resolved before the check runs. Its
   *  ABSENCE on a foreign-currency invoice is itself a compliance error. */
  conversion?: InvoiceConversion;
  /** Whether the customer is a business; undefined from a client that does
   *  not ask. Decides which treatment is suggested, and reverse charge to a
   *  customer marked private is refused. */
  recipientIsBusiness?: boolean;
  /** What is invoiced; the place of supply differs for goods and services. */
  supplyKind?: "services" | "goods";
  /** VIES's answer for the customer's VAT ID, looked up by the server (never
   *  taken from the request) and frozen on the issued invoice as proof. */
  recipientVatCheck?: VatCheck;
  /** A sole trader with no legal name set: `issuer.name` is then only the
   *  trading name, while the invoice must name the person who trades. */
  issuerNameIsTradingName?: boolean;
}

/** One VIES lookup, as kept on an invoice. */
export interface VatCheck {
  vatId: string;
  /** `unavailable`: VIES or the member state's service did not answer;
   *  `not_checkable`: not an EU number (Swiss, UK), shape-checked only. */
  status: "valid" | "invalid" | "unavailable" | "not_checkable";
  name?: string;
  address?: string;
  checkedAt: string;
  /** VIES's consultation number, given when our own VAT ID was sent with
   *  the request: the reference a tax office asks for. */
  requestIdentifier?: string;
}

/**
 * The treatment Zold would pick from where the customer is, whether they are
 * a business, their VAT ID, and goods or services. A suggestion the user
 * confirms, never applied on its own; `null` reason means "charge your VAT".
 * Only under the German and EU rule sets; elsewhere Zold applies no tax law
 * and suggests nothing.
 */
export interface TreatmentSuggestion {
  reason: ExemptionReasonId | null;
  why: string;
  /** False when it rests on something unconfirmed (no VIES answer yet). */
  confident: boolean;
}

export function suggestTreatment(
  draft: Pick<InvoiceDraft, "recipient" | "recipientIsBusiness" | "supplyKind" | "recipientVatCheck" | "treatment">,
  jur: JurisdictionProfile,
): TreatmentSuggestion | undefined {
  if (jur.ruleSet === "GENERIC") return undefined;
  // A small business charges no VAT whoever the customer is; which note its
  // cross-border invoices need is a question for its accountant.
  const t = draft.treatment;
  if (t.kind === "exempt" && (t.reason === "kleinunternehmer" || t.reason === "small_business_national")) return undefined;
  const to = draft.recipient.country?.toUpperCase();
  const business = draft.recipientIsBusiness;
  if (!to || business === undefined) return undefined;
  const goods = draft.supplyKind === "goods";
  const offered = (r: ExemptionReasonId) => (jur.reasons.includes(r) ? r : null);

  if (to === jur.country) {
    return { reason: null, why: `Your customer is in ${jur.countryName} too, so you charge your VAT.`, confident: true };
  }
  if (isEuCountry(to)) {
    if (!business) {
      return {
        reason: null,
        why: "A private customer in another EU country pays your VAT. Past €10,000 a year of such sales EU-wide, the customer's country's VAT applies instead (OSS), which Zold does not work out.",
        confident: false,
      };
    }
    const check = draft.recipientVatCheck;
    const shapeOk = Boolean(draft.recipient.vatId && euVatIdLooksValid(draft.recipient.vatId));
    if (!shapeOk || check?.status === "invalid") {
      return {
        reason: null,
        why: check?.status === "invalid"
          ? "VIES says this VAT ID is not valid, so the customer is treated as private: you charge your VAT."
          : "Without the customer's EU VAT ID, a business in another EU country is treated as private: you charge your VAT.",
        confident: true,
      };
    }
    const reason = offered(goods ? "intra_community_supply" : "reverse_charge_eu");
    return {
      reason,
      why: goods
        ? "Goods to a business in another EU country with a valid VAT ID: a tax-free intra-community supply. Keep proof the goods left your country."
        : "Services to a business in another EU country with a valid VAT ID: the customer accounts for the VAT (reverse charge).",
      confident: check?.status === "valid",
    };
  }
  if (goods) {
    return {
      reason: offered("export_third_country"),
      why: "Goods leaving the EU are a tax-free export. Keep the customs export proof.",
      confident: true,
    };
  }
  if (business) {
    return {
      reason: offered("not_taxable_place_of_supply"),
      why: "Services to a business outside the EU are taxed where the customer is, so not in your country.",
      confident: true,
    };
  }
  return {
    reason: null,
    why: "Services to a private customer outside the EU are usually taxed where you are. Some (consulting, digital services and others) are not: check with your accountant.",
    confident: false,
  };
}

export type IssueSeverity = "error" | "warning";

export interface ComplianceIssue {
  severity: IssueSeverity;
  /** Which input to point at. */
  field: string;
  message: string;
  /** The statute, so the user can look it up rather than trust us. */
  legalBasis?: string;
}

export interface ComplianceReport {
  /** The treatment Zold would pick (suggestTreatment), when it can tell. */
  suggestion?: TreatmentSuggestion;
  /** Which content regime applies to this invoice. */
  regime: "standard" | "kleinbetrag" | "kleinunternehmer";
  /** Which jurisdiction's rules ran, and how deep they go. Reported so that
   *  `ok: true` never reads as more coverage than we actually have. */
  jurisdiction: {
    country: string;
    countryName: string;
    ruleSet: RuleSetId;
    verification: VerificationLevel;
    basis: string;
    /** Named gaps, rendered verbatim next to the result. */
    notVerified: string[];
  };
  issues: ComplianceIssue[];
  errors: ComplianceIssue[];
  warnings: ComplianceIssue[];
  ok: boolean;
  totals: InvoiceTotals;
}

/** §33 UStDV: simplified content up to €250 GROSS. */
export const KLEINBETRAG_LIMIT_CENTS = 250_00;

const has = (v?: unknown) => typeof v === "string" && v.trim() !== "";

/** A calendar day, YYYY-MM-DD. Round-tripped: Date reads 2026-02-30 as 2 March
 *  rather than refusing it. */
export function isDay(v: string): boolean {
  const d = new Date(`${v}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Check a draft against the content rules and report every problem at once.
 *
 * Errors block issuing; warnings are legal but likely wrong. Both carry the
 * statute so the user can check the rule being applied.
 */
export function checkCompliance(
  draft: InvoiceDraft,
  /** Resolved from the ISSUER's country. A caller that passes nothing gets the
   *  jurisdiction of the issuer the draft names — never Germany by default;
   *  an issuer with no country gets GENERIC's structural checks. */
  jur: JurisdictionProfile = jurisdictionFor(draft.issuer.country),
  /** Rules the org added for a country we do not encode. */
  customReasons: CustomExemptionReason[] = [],
): ComplianceReport {
  const totals = computeTotals(draft.lines, draft.treatment);
  const issues: ComplianceIssue[] = [];
  /** The jurisdiction's own named gaps, plus any this invoice adds. */
  const notVerified = [...jur.notVerified];
  const add = (
    severity: IssueSeverity,
    field: string,
    message: string,
    legalBasis?: string,
  ) => issues.push({ severity, field, message, legalBasis });

  /**
   * Pick the citation for the rule set in force: a German paragraph under DE,
   * the Directive article under EU, and nothing under GENERIC, where no tax
   * law is applied.
   */
  const basis = (de: string, eu?: string) =>
    jur.ruleSet === "DE" ? de : jur.ruleSet === "EU" ? eu : undefined;

  const smallBusiness =
    draft.treatment.kind === "exempt" && draft.treatment.reason === "kleinunternehmer";
  // The simplified-invoice shortcut only applies where we have actually checked
  // the threshold — Germany's § 33 UStDV. Member states may set their own and we
  // have not verified 26 of them, so elsewhere the full content is required.
  // § 33 UStDV's €250 is in euro: a foreign-currency invoice is judged on its
  // euro restatement (one without it is refused below anyway).
  const grossEur = draft.conversion?.grossCents ?? totals.grossCents;
  // § 33 S. 3 UStDV: intra-community supplies (§ 6a) and § 13b reverse charge
  // never get the simplified content, however small.
  const excludedFromSimplified =
    draft.treatment.kind === "exempt" &&
    (draft.treatment.reason === "intra_community_supply" || draft.treatment.reason === "reverse_charge_domestic");
  const kleinbetrag =
    jur.simplifiedLimitCents !== undefined &&
    grossEur <= jur.simplifiedLimitCents &&
    !excludedFromSimplified &&
    !smallBusiness &&
    !draft.selfBilled;
  const regime: ComplianceReport["regime"] = smallBusiness
    ? "kleinunternehmer"
    : kleinbetrag
      ? "kleinbetrag"
      : "standard";

  /**
   * The only checks that run in every jurisdiction: the issuing profile and
   * the unique number. § 33 UStDV exempts Germany's small invoices from the
   * number; anywhere else nothing more is checked, because no other country's
   * rules are encoded — `ok` then means "the document names its issuer and a
   * number", and the report says the jurisdiction is unsupported.
   */
  if (!has(draft.issuer.name)) {
    add("error", "issuer.name", "Your full business name is required.", basis("§ 14 Abs. 4 Nr. 1 UStG", "Art. 226(5) VAT Directive"));
  }
  if (!has(draft.issuer.addressLine) || !has(draft.issuer.city)) {
    add("error", "issuer.address", "Your full address is required.", basis("§ 14 Abs. 4 Nr. 1 UStG", "Art. 226(5) VAT Directive"));
  }
  if (!has(draft.number) && (jur.ruleSet !== "DE" || regime !== "kleinbetrag")) {
    add(
      "error",
      "number",
      "A sequential invoice number is required, and it must be unique.",
      basis("§ 14 Abs. 4 Nr. 4 UStG", "Art. 226(2) VAT Directive"),
    );
  }

  // Any invoice that prints a service date or period prints a real one, in
  // every rule set.
  if (has(draft.supplyDate) && !isDay(draft.supplyDate!)) {
    add("error", "supplyDate", `The date of supply must be a date (YYYY-MM-DD), not ${draft.supplyDate}.`, basis("§ 14 Abs. 4 Nr. 6 UStG", "Art. 226(7) VAT Directive"));
  }
  if (draft.supplyPeriod) {
    const { from, to } = draft.supplyPeriod;
    if (!isDay(from) || !isDay(to) || from > to) {
      add("error", "supplyPeriod", `The period of supply must be two dates, the first not after the second (${from} – ${to}).`, basis("§ 14 Abs. 4 Nr. 6 UStG", "Art. 226(7) VAT Directive"));
    }
  }

  /**
   * Settled in euro, in every jurisdiction: a foreign-currency invoice needs
   * its euro restatement before it goes out, or the Pay button would charge
   * the face amount as euros. The conversion is computed before this runs;
   * an unavailable rate feed refuses the invoice rather than collecting
   * wrong.
   */
  const currency = draft.currency ?? SETTLEMENT_CURRENCY;
  if (currency !== SETTLEMENT_CURRENCY) {
    if (!draft.conversion) {
      add(
        "error",
        "currency",
        `This invoice is written in ${currency}, so the tax amount must also be shown in ` +
          `${SETTLEMENT_CURRENCY} — and no rate was available to work it out.`,
        basis("§ 16 Abs. 6 UStG", "Art. 230 VAT Directive"),
      );
    } else if (draft.conversion.from !== currency) {
      add("error", "currency", `The ${SETTLEMENT_CURRENCY} restatement was computed from ${draft.conversion.from}, not ${currency}.`);
    }
  }

  /**
   * What is printed is checked everywhere, unsupported jurisdiction or not:
   * an exempt invoice must name a reason that belongs to this jurisdiction's
   * rule set — a Polish issuer cannot cite a German paragraph — must print a
   * reason note rather than a blank line, and must honour a custom rule's own
   * declared requirements, since a custom rule is exactly how an unsupported
   * country supplies its rules.
   */
  if (draft.treatment.kind === "exempt") {
    const exempt = draft.treatment;
    const custom = customReasons.find((c) => c.id === exempt.reason);
    const builtIn = EXEMPTION_REASONS[exempt.reason as ExemptionReasonId];
    if (!custom && !builtIn) {
      add("error", "treatment", `"${exempt.reason}" is not a known exemption reason.`);
    } else if (!custom && !jur.reasons.includes(exempt.reason)) {
      add(
        "error",
        "treatment",
        `${reasonForRuleSet(builtIn, jur.ruleSet).label} is not part of the ${jur.countryName} rule set. ` +
          `Available here: ${jur.reasons.join(", ")}. Add your own rule if your country needs something else.`,
      );
    }
    if (!has(vatNoteFor(exempt, "de", customReasons))) {
      add(
        "error",
        "treatment.note",
        "An exempt invoice must state the reason on the document. Write it out.",
        basis("§ 14 Abs. 4 Nr. 8 UStG", "Art. 226(11) VAT Directive"),
      );
    }
    if (custom?.requiresRecipientVatId === true && !(draft.recipient.vatId ?? "").trim()) {
      add(
        "error",
        "recipient.vatId",
        `${custom.label} requires the customer's tax identifier on the invoice.`,
        custom.legalBasis,
      );
    }
  }
  // A named gap, not a check: the euro restatement is computed, but the
  // member state's own conversion rule is not encoded.
  if ((draft.currency ?? SETTLEMENT_CURRENCY) !== SETTLEMENT_CURRENCY && jur.ruleSet === "EU") {
    notVerified.push(
      `conversion into a non-euro member state's own currency — only the ${SETTLEMENT_CURRENCY} ` +
        "restatement is computed, and national conversion rules are not encoded",
    );
  }

  // The content Art. 226 of the VAT Directive requires runs for every member
  // state, Germany included, citing the Directive outside DE. Germany's own
  // paragraphs (rates, § 33 UStDV, Steuernummer) run only under DE. GENERIC
  // stops at the issuing profile and the number, flagged "not supported".
  if (jur.ruleSet !== "GENERIC") {
    checkDirectiveContent(draft, jur, { totals, regime, add });
  }
  if (jur.ruleSet === "DE") {
    checkGermanContent(draft, { totals, regime, smallBusiness, add });
  }


  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  const suggestion = suggestTreatment(draft, jur);
  return {
    ...(suggestion ? { suggestion } : {}),
    regime,
    // Carried on every result so the caller can say how far the check went.
    // `ok: true` under GENERIC means "the document is coherent", not "this is
    // a valid invoice in your country" — and only this block distinguishes them.
    jurisdiction: {
      country: jur.country,
      countryName: jur.countryName,
      ruleSet: jur.ruleSet,
      verification: jur.verification,
      basis: jur.basis,
      notVerified,
    },
    issues,
    errors,
    warnings,
    ok: errors.length === 0,
    totals,
  };
}

type AddIssue = (severity: IssueSeverity, field: string, message: string, legalBasis?: string) => void;

/**
 * The invoice content the VAT Directive requires (Art. 226), for every member
 * state. Cites the German paragraph under DE and the Directive article
 * elsewhere. The member state's national additions are not encoded.
 */
function checkDirectiveContent(
  draft: InvoiceDraft,
  jur: JurisdictionProfile,
  ctx: { totals: InvoiceTotals; regime: ComplianceReport["regime"]; add: AddIssue },
): void {
  const { totals, regime, add } = ctx;
  const de = jur.ruleSet === "DE";
  const basis = (deBasis: string, eu: string) => (de ? deBasis : eu);
  const vatIdName = de ? "USt-IdNr." : "VAT ID";
  let issuerVatIdFlagged = false;
  if (draft.issuerNameIsTradingName) {
    add(
      "error",
      "issuer.legalName",
      "As a sole trader you invoice under your own full name. Add it as the legal name in your business profile; your trading name can follow it.",
      basis("§ 14 Abs. 4 Nr. 1 UStG", "Art. 226(5) VAT Directive"),
    );
  }
  if (!has(draft.issueDate)) {
    add("error", "issueDate", "The issue date is required.", basis("§ 14 Abs. 4 Nr. 3 UStG", "Art. 226(1) VAT Directive"));
  }
  if (!draft.lines.length || draft.lines.some((l) => !has(l.description))) {
    add(
      "error",
      "lines",
      "Every line needs the quantity and the customary description of what was supplied.",
      basis("§ 14 Abs. 4 Nr. 5 UStG", "Art. 226(6) VAT Directive"),
    );
  }

  // ── Full content, unless § 33 UStDV applies (Germany only) ────────────────
  if (regime !== "kleinbetrag") {
    if (!has(draft.recipient.name)) {
      add("error", "recipient.name", "The customer's full name is required.", basis("§ 14 Abs. 4 Nr. 1 UStG", "Art. 226(5) VAT Directive"));
    }
    if (!has(draft.recipient.addressLine) || !has(draft.recipient.city)) {
      add("error", "recipient.address", "The customer's full address is required.", basis("§ 14 Abs. 4 Nr. 1 UStG", "Art. 226(5) VAT Directive"));
    }
    if (!has(draft.supplyDate) && !draft.supplyPeriod) {
      add(
        "error",
        "supplyDate",
        "The date or period of supply is required — even when it is the same day as the invoice date.",
        basis("§ 14 Abs. 4 Nr. 6 UStG", "Art. 226(7) VAT Directive"),
      );
    }
  }

  if (draft.treatment.kind === "exempt") {
    const t = draft.treatment;
    // Built-in reasons only: a custom rule's own requirement is checked for
    // every jurisdiction in checkCompliance.
    const builtIn = EXEMPTION_REASONS[t.reason as ExemptionReasonId];
    const shown = builtIn ? reasonForRuleSet(builtIn, jur.ruleSet) : undefined;
    const issuerVatId = (draft.issuer.vatId ?? "").trim();
    if (shown?.requiresIssuerVatId && !vatIdLooksValid(issuerVatId)) {
      // A note in the field ("USt-IdNr. beantragt") is the issuer saying the
      // number is applied for and a corrected invoice follows (§31 Abs. 5 UStDV):
      // a reverse-charge service issues after a confirmed warning. An empty
      // field, a mistyped number (country letters then a digit) and an
      // intra-community supply of goods, whose exemption rests on the VAT IDs,
      // still refuse.
      const looksLikeANumber = /^[A-Za-z]{2}\s*\d/.test(issuerVatId);
      // German only: the correction rule is § 31 Abs. 5 UStDV's.
      if (de && issuerVatId && !looksLikeANumber && t.reason === "reverse_charge_eu") {
        add(
          "warning",
          "issuer.vatId",
          `${shown.label} needs your ${vatIdName} on the invoice. "${issuerVatId}" prints in its place; issue a corrected invoice once you have the number.`,
          shown.legalBasis,
        );
      } else {
        add(
          "error",
          "issuer.vatId",
          looksLikeANumber
            ? `${issuerVatId} is not a valid ${vatIdName}${de ? "" : "."} ${shown.label} requires yours on the invoice.`
            : `${shown.label} requires your ${vatIdName} on the invoice.`,
          shown.legalBasis,
        );
      }
      issuerVatIdFlagged = true;
    }
    if (shown?.requiresRecipientVatId && !vatIdLooksValid((draft.recipient.vatId ?? "").trim())) {
      add("error", "recipient.vatId", `${shown.label} requires the customer's VAT ID on the invoice.`, shown.legalBasis);
    }
    // Belt and braces: the type already prevents this, but a hand-built draft
    // could still arrive with lines carrying a rate.
    if (totals.vatCents !== 0) {
      add(
        "error",
        "treatment",
        "An exempt invoice must not show a VAT amount. Showing tax you do not owe makes you liable for it.",
        basis("§ 14c UStG", "Art. 203 VAT Directive"),
      );
    }

    // ── Plausibility ─────────────────────────────────────────────────────────
    const recipientCountry = draft.recipient.country?.toUpperCase();
    if (
      (t.reason === "reverse_charge_eu" || t.reason === "intra_community_supply") &&
      recipientCountry &&
      (!isEuCountry(recipientCountry) || recipientCountry === jur.country)
    ) {
      add(
        "warning",
        "recipient.country",
        `${shown?.label ?? t.reason} applies to another EU country, but the customer is in ${recipientCountry}.`,
        shown?.legalBasis,
      );
    }
    if (t.reason === "export_third_country" && isEuCountry(recipientCountry)) {
      add("warning", "recipient.country", `Export applies outside the EU, but the customer is in ${recipientCountry}.`, shown?.legalBasis);
    }
  }

  // Art. 226(3): a taxed invoice carries the issuer's VAT ID. Germany also
  // accepts the Steuernummer (§ 14 Abs. 4 Nr. 2), checked in checkGermanContent.
  // A note in the field ("applied for") is no VAT ID here: only Germany has
  // the § 31 Abs. 5 UStDV correction route.
  if (!de && draft.treatment.kind === "standard" && !vatIdLooksValid((draft.issuer.vatId ?? "").trim())) {
    add(
      "error",
      "issuer.vatId",
      has(draft.issuer.vatId)
        ? `${draft.issuer.vatId} is not a VAT ID. An invoice that charges VAT needs yours.`
        : "Your VAT ID is required on an invoice that charges VAT.",
      "Art. 226(3) VAT Directive",
    );
    issuerVatIdFlagged = true;
  }
  if (!issuerVatIdFlagged && has(draft.issuer.vatId) && !vatIdLooksValid(draft.issuer.vatId!)) {
    add("warning", "issuer.vatId", `${draft.issuer.vatId} does not look like a VAT ID.`);
  }
  if (has(draft.recipient.vatId)) {
    // By its own country's shape. A number from a country Zold has no format
    // for (an Indian GSTIN, say) is not second-guessed.
    const shape = vatIdShape(draft.recipient.vatId!);
    const recipientCountry = draft.recipient.country?.toUpperCase();
    if (!shape.ok && (shape.example || isEuCountry(recipientCountry) || ["CH", "GB"].includes(recipientCountry ?? ""))) {
      add("warning", "recipient.vatId", shape.reason);
    } else if (shape.ok && recipientCountry && shape.country !== recipientCountry) {
      add("warning", "recipient.vatId", `This VAT ID is from ${shape.country}, but the customer's address is in ${recipientCountry}.`);
    }
    const check = draft.recipientVatCheck;
    const needsId = draft.treatment.kind === "exempt" &&
      (draft.treatment.reason === "reverse_charge_eu" || draft.treatment.reason === "intra_community_supply");
    if (check?.status === "invalid") {
      add(needsId ? "error" : "warning", "recipient.vatId",
        `VIES says ${check.vatId} is not a valid VAT ID${needsId ? ", so this invoice cannot go out without VAT" : ""}.`,
        needsId ? basis("§ 4 Nr. 1b, § 6a UStG", "Art. 138, 196 VAT Directive") : undefined);
    } else if (check?.status === "unavailable" && needsId) {
      add("warning", "recipient.vatId",
        "VIES did not answer, so the customer's VAT ID is not confirmed. Check it again before you rely on it, and keep the confirmation.");
    }
  }
  if (draft.recipientIsBusiness === false && draft.treatment.kind === "exempt" &&
      (draft.treatment.reason === "reverse_charge_eu" || draft.treatment.reason === "intra_community_supply" || draft.treatment.reason === "not_taxable_place_of_supply")) {
    add("error", "recipient.isBusiness",
      "This treatment is for business customers only, and the customer is marked as private. Charge VAT, or mark them as a business.");
  }
  if (draft.selfBilled) {
    add(
      "warning",
      "selfBilled",
      de ? 'A self-billed invoice must carry the word "Gutschrift".' : 'A self-billed invoice must carry the words "Self-billing" (or the equivalent in your language).',
      basis("§ 14 Abs. 4 Nr. 10 UStG", "Art. 226(10a) VAT Directive"),
    );
  }
}

/**
 * Germany's own paragraphs on top of the Directive: the permitted rates, the
 * issuer's tax number and the zero-tax rule. Runs only for a German issuer.
 */
function checkGermanContent(
  draft: InvoiceDraft,
  ctx: { totals: InvoiceTotals; regime: ComplianceReport["regime"]; smallBusiness: boolean; add: AddIssue },
): void {
  const { totals, regime, smallBusiness, add } = ctx;
  // §34a UStDV gives Kleinunternehmer their own reduced content rules, but a
  // supplier identifier is still how the customer's accountant books it.
  if (regime !== "kleinbetrag" && !has(draft.issuer.vatId) && !has(draft.issuer.taxNumber)) {
    add(
      smallBusiness ? "warning" : "error",
      "issuer.taxId",
      smallBusiness
        ? "No Steuernummer or USt-IdNr. shown. § 34a UStDV relaxes this for Kleinunternehmer, but most customers expect one."
        : "Your tax number or VAT ID is required.",
      smallBusiness ? "§ 34a UStDV" : "§ 14 Abs. 4 Nr. 2 UStG",
    );
  }
  if (draft.treatment.kind === "standard") {
    // Every line's rate, not only the invoice's default: a line may carry its
    // own, and a 0% line on a taxed invoice is a zero-tax line with no reason.
    // The invoice's own rate too: it is stored on the document even when every
    // line overrides it.
    const rates = new Set([draft.treatment.rate, ...totals.buckets.map((b) => b.rate)]);
    const offRate = [...rates].filter((r) => !DE_RATES.includes(r as never));
    if (offRate.length) {
      add(
        "error",
        "treatment",
        `German VAT is ${DE_RATES.join("% or ")}%. ${offRate.join("%, ")}% is not a German rate. ` +
          "A line that carries no VAT belongs on an exempt invoice with its reason.",
        "§ 12 UStG",
      );
    }
    if (totals.vatCents <= 0) {
      add(
        "error",
        "treatment",
        "This invoice charges VAT but the tax amount is zero. Pick an exemption reason instead of showing 0%.",
        "§ 14c UStG",
      );
    }
  }
}

// ── Invoice numbering ───────────────────────────────────────────────────────

export interface NumberSeries {
  /** e.g. "RE-{YYYY}-" */
  prefix: string;
  next: number;
  padding: number;
}

export const DEFAULT_SERIES: NumberSeries = { prefix: "INV-{YYYY}-", next: 1, padding: 4 };

/** Where an invoice is a "Rechnung" and is written in German by default. */
const GERMAN_SPEAKING = new Set(["DE", "AT", "CH", "LI"]);

/** The series an org starts with, from the issuer's country. Saved on the
 *  first issue, so a later change of default never renumbers anyone. */
export function defaultSeriesFor(country?: string): NumberSeries {
  return GERMAN_SPEAKING.has(String(country ?? "").toUpperCase())
    ? { ...DEFAULT_SERIES, prefix: "RE-{YYYY}-" }
    : DEFAULT_SERIES;
}

/** The language an org's invoices are written in until it picks one:
 *  German-speaking countries invoice in German, France in French, Spain in
 *  Spanish; everywhere else defaults to English — the languages Zold typesets. */
export function defaultInvoiceLanguage(country?: string): InvoiceLanguage {
  const c = String(country ?? "").toUpperCase();
  if (GERMAN_SPEAKING.has(c)) return "de";
  if (c === "FR") return "fr";
  if (c === "ES") return "es";
  return "en";
}

/**
 * Render the next number. §14 Abs. 4 Nr. 4 requires a number that is unique
 * and assigned once. It does not require a gapless run, and per-year series
 * ({YYYY}) are allowed. `when` is the issue date at UTC midnight, so the year
 * and month are read in UTC whatever the server's own zone.
 */
export function formatInvoiceNumber(series: NumberSeries, when: Date): string {
  const prefix = series.prefix
    .replace(/\{YYYY\}/g, String(when.getUTCFullYear()))
    .replace(/\{YY\}/g, String(when.getUTCFullYear()).slice(-2))
    .replace(/\{MM\}/g, String(when.getUTCMonth() + 1).padStart(2, "0"));
  return `${prefix}${String(series.next).padStart(series.padding, "0")}`;
}

/**
 * The first number from the series' counter that is not already issued, and
 * the counter it sits at. A number typed by hand earlier is stepped over
 * rather than issued twice; the gap it leaves is that hand-typed number.
 */
export function nextFreeNumber(
  series: NumberSeries,
  when: Date,
  taken: ReadonlySet<string>,
): { number: string; at: number } {
  let at = series.next;
  while (taken.has(formatInvoiceNumber({ ...series, next: at }, when))) at++;
  return { number: formatInvoiceNumber({ ...series, next: at }, when), at };
}

// ── Per-invoice language and due date ──────────────────────────────────────

/**
 * The languages an invoice can be written in; the selects offer nothing else.
 * Each needs its own label table (the invoice page's and the editor's), so the
 * set is small on purpose.
 */
export const INVOICE_LANGUAGES = ["de", "en", "fr", "es"] as const;
export type InvoiceLanguage = (typeof INVOICE_LANGUAGES)[number];

/**
 * The language one invoice is written in: the one chosen for it, else the
 * profile's. A language Zold cannot typeset falls back to English rather than
 * refusing — the document can always be rendered.
 */
export function invoiceLanguage(chosen: unknown, profile: InvoiceLanguage | undefined): InvoiceLanguage {
  if (chosen === undefined || chosen === null || chosen === "") return profile ?? "en";
  const s = String(chosen) as InvoiceLanguage;
  return (INVOICE_LANGUAGES as readonly string[]).includes(s) ? s : "en";
}

/**
 * The due date one invoice carries: the one typed for it, else `fromTerms`
 * (the profile's payment terms counted from the issue date). A typed date must
 * be a real calendar date and not before the issue date, or the invoice would
 * read as overdue from the day it was issued.
 */
export function invoiceDueDate(
  typed: unknown,
  issueDate: string,
  fromTerms: string | undefined,
): string | undefined {
  if (typed === undefined || typed === null || typed === "") return fromTerms;
  const s = String(typed);
  const d = new Date(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw new InvoiceComplianceError(`"${s}" is not a due date. Use YYYY-MM-DD.`);
  }
  if (s < issueDate) {
    throw new InvoiceComplianceError(`The due date ${s} is before the invoice date ${issueDate}.`);
  }
  return s;
}

// ── Which optional blocks the issuer wants on the document ──────────────────

/**
 * Fields the user may switch on and off: optional ones only. Everything §14
 * requires is always rendered, so no setting can produce an invalid invoice
 * (which would cost the customer their input-tax deduction).
 */
export interface InvoiceDisplayOptions {
  logo: boolean;
  issuerTaxNumber: boolean;
  issuerVatId: boolean;
  recipientVatId: boolean;
  supplyPeriod: boolean;
  paymentTerms: boolean;
  bankDetails: boolean;
  purchaseOrder: boolean;
  notes: boolean;
  footer: boolean;
  /** Renders each label in German and English. */
  bilingual: boolean;
}

export const DEFAULT_DISPLAY: InvoiceDisplayOptions = {
  logo: true,
  issuerTaxNumber: true,
  issuerVatId: true,
  recipientVatId: true,
  supplyPeriod: true,
  paymentTerms: true,
  bankDetails: true,
  purchaseOrder: false,
  notes: true,
  footer: true,
  bilingual: false,
};
