/**
 * Invoices: the "Invoice-Me" one-time link.
 *
 * The payor generates a link and sends it to a supplier, who fills the invoice
 * in through it with no account and no wallet connection. Vendor onboarding is
 * what usually stalls payment, so the link skips it.
 *
 * That makes the link a bearer credential, so:
 *  - it is looked up by its hash and kept only sealed (stored-secrets.ts), so
 *    a leaked database does not hand over open invoices;
 *  - the supplier-facing view is filtered to what a supplier may see;
 *  - an optional password adds a second factor for a link sent over email.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  BankInvoiceSettlement,
  CryptoInvoiceSettlement,
  Invoice,
  InvoiceLine,
  InvoiceSettlement,
  InvoiceState,
} from "./types.js";
import type { CryptoDeposit } from "../store.js";
import { chainName, normaliseIban } from "./contacts.js";
import { lineNetCents } from "./invoicing.js";
import { sliceChars } from "../store/text.js";
import { PAYMENT_REQUESTS } from "../config/payments.js";

export class InvoiceError extends Error {
  constructor(message: string, readonly code?: "OVER_LIMIT") { super(message); }
}

/** Locked on submit, per Gnosis: "once submitted, invoices are timestamped and
 *  locked". Deletion is only legal while nobody has been paid. SUBMITTED ->
 *  PAID is an outgoing invoice whose attributed payments cover it
 *  (`settlementUpdate`); an incoming one goes through PAYING. */
const TRANSITIONS: Record<InvoiceState, InvoiceState[]> = {
  DRAFT: ["SUBMITTED", "DELETED"],
  LINK_CREATED: ["SUBMITTED", "DELETED"],
  SUBMITTED: ["PAYING", "PAID", "RECONCILED", "REPLACED", "DELETED"],
  PAYING: ["PAID", "SUBMITTED"],
  PAID: ["RECONCILED", "REPLACED"],
  RECONCILED: [],
  REPLACED: [],
  DELETED: [],
};

export function assertTransition(from: InvoiceState, to: InvoiceState) {
  if (!TRANSITIONS[from]?.includes(to)) {
    throw new InvoiceError(
      `An invoice cannot go from ${from} to ${to}. Allowed: ${
        TRANSITIONS[from]?.join(", ") || "nothing — this is a final state"
      }.`,
    );
  }
}

/**
 * The remittance text for paying an incoming invoice: the supplier's own
 * invoice number first, because that is what their bookkeeping matches on,
 * then who paid. Falls back to the payer's name alone when the invoice has
 * no number. SEPA folding and the 140-char limit are applied downstream.
 */
export function paymentReference(invoice: Pick<Invoice, "supplier">, payerName: string): string {
  const number = invoice.supplier?.invoiceNumber?.trim();
  return sliceChars((number ? `Invoice ${number} ${payerName}` : payerName).trim(), 140);
}

/** What an invoice may be written in, and what pays each: euro by SEPA or as
 *  EURe to a wallet, dollars as USDC to a wallet. */
export const INVOICE_CURRENCIES = ["EUR", "USD"] as const;
const WALLET_ASSET: Record<string, "EURE" | "USDC"> = { EUR: "EURE", USD: "USDC" };

/** Basis points between a rate and the one it is checked against. */
export const rateDriftBps = (rate: number, against: number) => Math.round((Math.abs(rate - against) / against) * 10_000);

/** How far the live mid may sit from the day's ECB reference before a USDC
 *  amount is priced off it: EUR/USD rarely moves 3% in a day, a broken feed does. */
export const USDC_MID_MAX_ECB_DEVIATION_BPS = 300;

/** What the run paying this invoice must send: USDC fixed at Pay for a euro
 *  invoice paid in dollars (`payment.payAs`), otherwise the invoice's own
 *  token for exactly its total. */
export function walletPayment(invoice: Invoice): { asset: "EURE" | "USDC" | undefined; amount: string } {
  const p = invoice.payment?.payAs;
  return p ? { asset: p.asset, amount: p.amount } : { asset: WALLET_ASSET[invoice.currency], amount: invoice.total };
}

/** USDC worth `totalEur` (whole cents) at `usdPerEur`, to the cent, half up.
 *  Computed in integer micro-units so 0.1-style float error never reaches the amount. */
export function usdcForEur(totalEur: string, usdPerEur: number): string {
  if (!/^\d+(\.\d{1,2})?$/.test(totalEur) || !Number.isFinite(usdPerEur) || usdPerEur <= 0) throw new InvoiceError("No amount in whole cents, or no rate, to convert.");
  const [whole, frac = ""] = totalEur.split(".");
  const cents = BigInt(whole) * 100n + BigInt((frac + "00").slice(0, 2));
  const rateMicro = BigInt(Math.round(usdPerEur * 1_000_000));
  // cents × rate(micro) = USD cents × 10^6; round half up to whole USD cents.
  const usdCents = (cents * rateMicro + 500_000n) / 1_000_000n;
  return `${usdCents / 100n}.${String(usdCents % 100n).padStart(2, "0")}`;
}

const DUE_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/** A due date that is given and is not YYYY-MM-DD. */
export const badDueDate = (v: unknown): boolean =>
  v !== undefined && v !== null && v !== "" && !(typeof v === "string" && DUE_DATE.test(v));

/** Why this destination cannot take this currency, or undefined. Asked at
 *  submit, so a supplier is not locked into an invoice nobody can pay, and
 *  again at pay. */
export function payToProblem(currency: string, payTo: Invoice["payTo"]): string | undefined {
  if (!WALLET_ASSET[currency]) return `An invoice is paid in ${INVOICE_CURRENCIES.join(" or ")}; this one is in ${currency}.`;
  if (payTo?.kind === "bank" && payTo.bank?.iban) {
    return currency === "EUR" ? undefined : "A dollar invoice is paid in USDC to a wallet address, not to a bank account.";
  }
  if (payTo?.kind === "wallet" && payTo.address && payTo.chainId) return undefined;
  return currency === "EUR" ? "Say where to pay: an IBAN or a wallet address." : "Say where to pay: a wallet address.";
}

const decimal = (s: string) => s.trim().replace(/^0+(?=\d)/, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");

/**
 * Why a wallet line no longer pays its invoice, or undefined. A run is
 * editable after Pay made it, and a sent-back run is released from its
 * invoice (syncInvoicePayment): the invoice follows the send to PAID, so the
 * send must still be this invoice's payment, for exactly what it bills, to
 * the wallet the supplier gave. Compared as decimals, never rounded.
 */
export function walletLineProblem(
  invoice: Invoice | undefined,
  draftId: string,
  line: { asset: string; amount: string; destination: { address?: string } },
): string | undefined {
  if (!invoice || invoice.state !== "PAYING" || invoice.payment?.draftId !== draftId) {
    return "This run no longer pays its invoice. Cancel it and pay the invoice again from Invoices.";
  }
  const p = invoice.payTo;
  const { asset, amount } = walletPayment(invoice);
  const exact = p?.kind === "wallet" && !!p.address && p.address.toLowerCase() === String(line.destination.address ?? "").toLowerCase()
    && line.asset.toUpperCase() === asset && decimal(line.amount) === decimal(amount);
  return exact ? undefined : `A run that pays an invoice sends exactly what it bills, ${amount} ${asset ?? invoice.currency}, to the wallet the supplier gave. Cancel it and pay the invoice again from Invoices.`;
}

/** Why a bank line no longer pays the invoice it is linked to, or undefined:
 *  the invoice follows the transfer to PAID, so the transfer is for exactly
 *  what it bills, to the account the supplier gave. */
export function bankLineProblem(invoice: Invoice, line: { amount: string }, iban: string): string | undefined {
  const p = invoice.payTo;
  const exact = invoice.currency === "EUR" && p?.kind === "bank" && !!p.bank?.iban
    && normaliseIban(p.bank.iban) === normaliseIban(iban) && decimal(line.amount) === decimal(invoice.total);
  return exact ? undefined : `A run that pays an invoice sends exactly what it bills, €${invoice.total}, to the account the supplier gave. Cancel it and pay the invoice again from Invoices.`;
}

export type InvoicePayee =
  | { kind: "bank"; iban: string; holderName: string; bic?: string }
  | { kind: "wallet"; address: `0x${string}`; chainId: number; asset: "EURE" | "USDC" };

/** The draft that pays an invoice may be created only from SUBMITTED, to the
 *  destination the supplier gave: a bank account by SEPA, or a wallet in the
 *  token of the invoice's currency, or in USDC where the supplier asked for it. */
export function assertPayable(invoice: Invoice): InvoicePayee {
  if (invoice.direction === "outgoing") throw new InvoiceError("This invoice was issued by you; there is nothing to pay.");
  if (invoice.state === "PAYING") throw new InvoiceError("A payment for this invoice is already under way.");
  if (invoice.state === "PAID" || invoice.state === "RECONCILED") throw new InvoiceError("This invoice is already paid.");
  if (invoice.state !== "SUBMITTED") throw new InvoiceError(`An invoice in ${invoice.state} cannot be paid — the supplier has not submitted it.`);
  const problem = payToProblem(invoice.currency, invoice.payTo);
  if (problem) throw new InvoiceError(`${problem} Ask the supplier, then reconcile this invoice or request a new one.`);
  const p = invoice.payTo!;
  return p.kind === "wallet"
    ? { kind: "wallet", address: p.address!, chainId: p.chainId!, asset: p.asset ?? WALLET_ASSET[invoice.currency] }
    : { kind: "bank", iban: p.bank!.iban!, holderName: p.bank!.holderName, bic: p.bank!.bic };
}

export function newLinkToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The invoice as its own org sees it. Neither hash leaves the server, nor the
 * sealed token: the link token hash is a lookup key, and a password hash —
 * even a salted one — is something to brute-force offline.
 */
export function ownerInvoiceView<T extends Invoice>(i: T): Omit<T, "linkTokenHash" | "linkTokenEnc" | "linkPasswordHash"> {
  const { linkTokenHash: _t, linkTokenEnc: enc, linkPasswordHash: _p, ...kept } = i;
  // Whether the link can be read again (GET .../link), never the copy itself.
  const rest = { ...kept, linkKept: !!enc };
  // The supplier picked a chain by name; the org reads it by the same name.
  return rest.payTo?.kind === "wallet" && rest.payTo.chainId
    ? { ...rest, payTo: { ...rest.payTo, chainName: chainName(rest.payTo.chainId) } }
    : rest;
}

/** Constant-time compare, so a token cannot be recovered a byte at a time. */
export function tokenMatches(token: string, hash: string): boolean {
  const a = Buffer.from(hashToken(token), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** public/invoice-totals.js tests the form's fields with the same pattern. */
export const AMOUNT_RE = /^\d+(\.\d{1,8})?$/;

/** The highest limit a send link may carry. The daily cap still applies when
 *  it is paid; this only keeps a typo from printing a five-figure link. */
export const SEND_LINK_MAX_EUR = 10_000;
const EURO_RE = /^\d{1,7}(\.\d{1,2})?$/;
const euroCents = (raw: unknown): number | null => {
  const s = String(raw ?? "").trim().replace(/[€\s]/g, "").replace(",", ".");
  return EURO_RE.test(s) ? Math.round(Number(s) * 100) : null;
};
export const centsOf = (decimal: string) => Math.round(Number(decimal) * 100);

const maskedPayTo = (p: Invoice["payTo"]): Invoice["payTo"] =>
  !p ? p
    : p.kind === "wallet"
      ? { kind: "wallet", chainId: p.chainId, ...(p.address ? { address: `${p.address.slice(0, 6)}…${p.address.slice(-4)}` as `0x${string}` } : {}) }
      : { kind: "bank", ...(p.bank ? { bank: { holderName: p.bank.holderName, iban: `${(p.bank.iban ?? "").slice(0, 4)}••••${(p.bank.iban ?? "").slice(-4)}` } as NonNullable<Invoice["payTo"]>["bank"] } : {}) };

export function validateSendLinkCreate(input: unknown): NonNullable<Invoice["sendLink"]> {
  const r = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const cents = euroCents(r.maxTotal);
  if (cents === null || cents <= 0) throw new InvoiceError("The limit must be an amount in euro, like 13 or 13.50.");
  if (cents > SEND_LINK_MAX_EUR * 100) throw new InvoiceError(`The limit can be at most €${SEND_LINK_MAX_EUR}.`);
  const note = r.note == null ? "" : String(r.note).trim();
  if (note.length > 80) throw new InvoiceError("The note is limited to 80 characters.");
  return { maxTotal: (cents / 100).toFixed(2), ...(note ? { note } : {}) };
}

/** What the payee sends back through a send link: an amount, what it was for
 *  (the line), and their name. Where to pay is parsePayTo's; the limit is
 *  assertSendLinkLimit's, checked after everything else. */
export function validateSendLinkSubmit(input: unknown) {
  const r = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const cents = euroCents(r.amount);
  if (cents === null || cents <= 0) throw new InvoiceError("Type an amount like 11.45.");
  const forWhat = String(r.forWhat ?? "").trim();
  if (!forWhat) throw new InvoiceError("Say in a few words what it was for.");
  if (forWhat.length > 80) throw new InvoiceError("What it was for is limited to 80 characters.");
  const name = String(r.name ?? "").trim();
  if (name.length < 2 || name.length > 70) throw new InvoiceError("Type your name, 2 to 70 characters.");
  const amount = (cents / 100).toFixed(2);
  return { lines: [{ description: forWhat, quantity: "1", unitPrice: amount, amount }], total: amount, name };
}

/** Last of a send link's checks: any refusal before it is the same for every
 *  amount, so only an over-limit answer (counted) says anything about the limit. */
export function assertSendLinkLimit(link: NonNullable<Invoice["sendLink"]>, total: string) {
  if (centsOf(total) > centsOf(link.maxTotal)) throw new InvoiceError("That is more than this link allows. Check the amount with the person who sent it.", "OVER_LIMIT");
}

export function validateLines(input: unknown): { lines: InvoiceLine[]; total: string } {
  if (!Array.isArray(input) || !input.length) {
    throw new InvoiceError("An invoice needs at least one line.");
  }
  if (input.length > 200) {
    throw new InvoiceError("An invoice is limited to 200 lines.");
  }
  let totalCents = 0;
  const lines: InvoiceLine[] = input.map((raw, i) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InvoiceError(`Line ${i + 1} is not an invoice line.`);
    const r = raw as Record<string, unknown>;
    const description = String(r.description ?? "").trim();
    if (!description) throw new InvoiceError(`Line ${i + 1} needs a description.`);
    if (description.length > 500) throw new InvoiceError(`Line ${i + 1}'s description is limited to 500 characters.`);
    const quantity = String(r.quantity ?? "1").trim();
    const unitPrice = String(r.unitPrice ?? "").trim();
    if (!AMOUNT_RE.test(quantity) || Number(quantity) <= 0) {
      throw new InvoiceError(`Line ${i + 1} has an unusable quantity.`);
    }
    if (!AMOUNT_RE.test(unitPrice)) {
      throw new InvoiceError(`Line ${i + 1} has an unusable unit price.`);
    }
    // Integer cents, rounded once per line: summing floats drifts against
    // what the supplier's own software computed. The same rounding as
    // computeTotals and the form (public/invoice-totals.js).
    const cents = lineNetCents(Number(quantity), Number(unitPrice));
    totalCents += cents;
    return { description, quantity, unitPrice, amount: (cents / 100).toFixed(2) };
  });
  if (totalCents <= 0) throw new InvoiceError("An invoice needs a total above zero.");
  return { lines, total: (totalCents / 100).toFixed(2) };
}

/**
 * What the customer's copy of an issued invoice carries: an allowlist, so a
 * field added to `issued` stays the issuer's until it is named here. Left out
 * on purpose: acceptedWarnings (the issuer's compliance and receipt-sync
 * warnings, which can name the org's other wallets), recipientVatCheck (the
 * issuer's VIES proof), and the jurisdiction's check details. invoice.html
 * draws everything that is kept.
 */
function printedIssued(d: NonNullable<Invoice["issued"]>) {
  return {
    number: d.number,
    issueDate: d.issueDate,
    supplyDate: d.supplyDate,
    supplyPeriod: d.supplyPeriod,
    issuer: d.issuer,
    recipient: d.recipient,
    vatTreatment: d.vatTreatment,
    vatNote: d.vatNote,
    netCents: d.netCents,
    vatCents: d.vatCents,
    grossCents: d.grossCents,
    buckets: d.buckets,
    currency: d.currency,
    conversion: d.conversion,
    purchaseOrder: d.purchaseOrder,
    paymentTerms: d.paymentTerms,
    notes: d.notes,
    display: d.display,
    customFields: d.customFields,
    language: d.language,
    ...(d.corrects ? { corrects: { number: d.corrects.number, issueDate: d.corrects.issueDate } } : {}),
    recipientIsBusiness: d.recipientIsBusiness,
    supplyKind: d.supplyKind,
    jurisdiction: d.jurisdiction && {
      country: d.jurisdiction.country,
      countryName: d.jurisdiction.countryName,
      ruleSet: d.jurisdiction.ruleSet,
    },
  };
}

/**
 * What the supplier sees through the link.
 *
 * An allowlist, not a delete-list: a field added to Invoice later must be
 * chosen into this view rather than leaking by default. The payor's org id,
 * member ids, internal notes and the link hashes never cross it.
 */
export function supplierView(
  invoice: Invoice,
  payorName: string,
  /** Issuer extras that belong on a printed invoice: where to pay, the
   *  registration footer, and the open payment link the Pay button opens.
   *  Passed in rather than read here so this module stays free of the store. */
  issuerExtras?: {
    bank?: { holder?: string; iban?: string; bic?: string; bankName?: string };
    footerNote?: string;
    logo?: string;
    payPath?: string;
    payLinkLapsed?: boolean;
  },
) {
  return {
    id: invoice.id,
    direction: invoice.direction ?? "incoming",
    state: invoice.state,
    payor: { name: payorName },
    /** The issued document, for an outgoing invoice: the printed fields only. */
    issued: invoice.issued && printedIssued(invoice.issued),
    ...(invoice.issued && issuerExtras
      ? {
          bank: issuerExtras.bank,
          footerNote: issuerExtras.footerNote,
          ...(issuerExtras.logo ? { logo: issuerExtras.logo } : {}),
          ...(issuerExtras.payPath ? { payPath: issuerExtras.payPath } : {}),
          ...(issuerExtras.payLinkLapsed ? { payLinkLapsed: true } : {}),
        }
      : {}),
    // The customer holding the old link is told which invoice replaced it.
    ...(invoice.replacedBy ? { replacedBy: { number: invoice.replacedBy.number, issueDate: invoice.replacedBy.issueDate } } : {}),
    supplier: invoice.supplier,
    // The printed columns only: a line's `receipt` names a ledger row and is
    // the organisation's own record.
    lines: invoice.lines.map(({ description, quantity, unitPrice, amount, vatRate }) => ({
      description, quantity, unitPrice, amount, ...(vatRate !== undefined ? { vatRate } : {}),
    })),
    currency: invoice.currency,
    total: invoice.total,
    dueDate: invoice.dueDate,
    // A filled-in link answers anyone holding its URL: the destination goes out masked.
    payTo: invoice.state !== "LINK_CREATED" ? maskedPayTo(invoice.payTo) : invoice.payTo,
    // The payee never sees the limit: it would read as the amount to ask for.
    ...(invoice.sendLink ? { sendLink: { note: invoice.sendLink.note } } : {}),
    submittedAt: invoice.submittedAt,
    paidAt: invoice.payment?.paidAt,
    txHash: invoice.payment?.txHash,
    createdAt: invoice.createdAt,
    /** Editable only before submission — the supplier's own copy of the lock. */
    editable: invoice.state === "LINK_CREATED",
  };
}

export function isOverdue(invoice: Invoice, now = new Date()): boolean {
  if (!invoice.dueDate) return false;
  if (invoice.state === "PAID" || invoice.state === "RECONCILED" || invoice.state === "REPLACED") return false;
  return new Date(invoice.dueDate).getTime() < now.getTime();
}

/** Deletion is legal only while nobody has been paid, and never after submit
 *  once a payment is in flight. */
/**
 * What this invoice is payable as, in the settlement currency.
 *
 * An invoice written in dollars is still collected in euro, or in USDC quoted
 * from euro, since that is the only rail. The euro figure is the one frozen at
 * issue. Don't recompute it from today's rate: the customer agreed to the
 * amount on the document, and a new rate would change the amount due between
 * reading and paying.
 *
 * Returns undefined for an invoice not issued through the outgoing path, which
 * has no frozen figures.
 */
export function payableEur(invoice: Invoice): number | undefined {
  const issued = invoice.issued;
  if (!issued) return undefined;
  const cents = issued.conversion ? issued.conversion.grossCents : issued.grossCents;
  if (!Number.isFinite(cents)) return undefined;
  return Math.round(cents) / 100;
}

/**
 * Build the settlement record for a crypto payment.
 *
 * Every value comes from the deposit record. Nothing is recomputed from a rate
 * feed at read time: a rate read later is not the one that applied.
 *
 * Written on arrival, and rewritten under the same ref when the asset is
 * later converted. `amountEur` is what the payment was worth when it arrived
 * (the receivable it discharged) and does not change on conversion; the
 * conversion block and the realised gain are added beside it. Only when the
 * receipt could not be valued does the measured conversion stand in.
 *
 * The conversion block appears only once the asset has been converted. Without
 * it the invoice reads as "paid, asset still held", which is a real balance
 * sheet position.
 */
export function buildCryptoSettlement(deposit: CryptoDeposit): CryptoInvoiceSettlement {
  const received = deposit.token === "USDC" ? deposit.amountUsdc ?? 0 : deposit.amountEur ?? 0;
  const converted = deposit.token === "USDC" && deposit.holding === "converted";
  /**
   * The venue's spread against the independent mid, in euro: the only fee
   * figure we can state. Needs both rates and is absent otherwise. Don't infer
   * it from the receipt-to-credit difference, which also contains market
   * movement.
   */
  // The swap that converted it: the chain's record, else the executed step.
  // Never a reverted or unconfirmed attempt, whose steps also say usdc->eure.
  const conversionTx = deposit.conversion?.txHash ?? deposit.txs.filter((t) => t.step === "safe.swap(usdc->eure)").at(-1)?.hash;
  const spreadEur =
    converted && deposit.rate && deposit.midRate && deposit.amountUsdc
      ? Math.round((deposit.amountUsdc / deposit.midRate - deposit.amountUsdc / deposit.rate) * 100) / 100
      : undefined;
  return {
    method: "crypto",
    ref: `deposit:${deposit.id}`,
    depositId: deposit.id,
    amountEur: deposit.receipt?.amountEur ?? deposit.creditedEur ?? 0,
    receivedAsset: deposit.token,
    receivedAmount: received,
    receiptTxHash: deposit.txHash,
    ...(deposit.receipt?.blockTimestamp ? { receiptAt: deposit.receipt.blockTimestamp } : {}),
    ...(deposit.receipt
      ? {
          receiptAmountEur: deposit.receipt.amountEur,
          receiptRate: deposit.receipt.rate,
          receiptRateProvider: deposit.receipt.rateProvider,
          receiptRateAsOf: deposit.receipt.rateAsOf,
        }
      : {}),
    ...(converted
      ? {
          conversion: {
            ...(conversionTx ? { txHash: conversionTx } : {}),
            ...(deposit.provider ? { venue: deposit.provider } : {}),
            ...(deposit.rate ? { rate: deposit.rate } : {}),
            ...(deposit.midRate ? { midRate: deposit.midRate } : {}),
            ...(spreadEur === undefined ? {} : { spreadEur }),
            ...(deposit.creditedEur === undefined ? {} : { creditedEur: deposit.creditedEur }),
          },
        }
      : {}),
    ...(deposit.realisedGainEur === undefined ? {} : { realisedGainEur: deposit.realisedGainEur }),
    // When it landed on chain, not when the scanner saw it.
    at: deposit.receipt?.blockTimestamp ?? deposit.arrivedAt ?? deposit.detectedAt,
  };
}

/** Build the settlement record for a SEPA credit. */
export function buildBankSettlement(
  order: MoneriumOrderLike,
  matchedOn: BankInvoiceSettlement["matchedOn"],
): BankInvoiceSettlement {
  const d = order.counterpart?.details ?? {};
  const name = d.name ?? ([d.firstName, d.lastName].filter(Boolean).join(" ") || undefined);
  return {
    method: "bank",
    ref: `monerium:${order.id}`,
    orderId: order.id,
    amountEur: Number(order.amount),
    ...(name ? { counterpartyName: name } : {}),
    ...(order.counterpart?.identifier?.iban ? { counterpartyIban: order.counterpart.identifier.iban } : {}),
    ...(order.memo ? { memo: order.memo } : {}),
    matchedOn,
    at: order.meta?.processedAt ?? new Date().toISOString(),
  };
}

/** The subset of a Monerium order these builders read. */
export interface MoneriumOrderLike {
  id: string;
  kind?: string;
  amount: string;
  address?: string;
  chain?: string;
  currency?: string;
  memo?: string;
  meta?: { state?: string; processedAt?: string };
  state?: string;
  counterpart?: {
    details?: { name?: string; firstName?: string; lastName?: string };
    identifier?: { iban?: string };
  };
}

/**
 * Does this SEPA credit name an invoice by its number?
 *
 * The common case: bank details on the invoice, its number in the reference.
 * Matched on the normalised number appearing in the normalised memo.
 *
 * Numbers under six characters are not matched at all, since a short number
 * like "14" also appears in dates, addresses and other invoice numbers; the
 * payer's pay-link code is the reliable route. A missed match leaves the credit
 * for manual reconciliation. A wrong match books someone else's money against
 * an invoice and closes it, which is worse.
 */
export const MIN_MATCHABLE_INVOICE_NUMBER = 6;

/**
 * The number must stand on its own in the memo, not merely appear inside it.
 *
 * A plain substring test booked a payment for INV-1000 against INV-100, and one
 * for RE-2026-10000 against RE-2026-1000 — the number of one invoice is a prefix
 * of a later one whenever the series outgrows its padding (and padding can be
 * set as low as 1). So the number's letters and digits must appear in order,
 * with any punctuation or spacing between them ("re 2026 0042" still names
 * RE-2026-0042), and with no letter or digit directly before or after.
 */
export function orderNamesInvoice(order: MoneriumOrderLike, invoice: Invoice): boolean {
  const number = invoice.issued?.number;
  if (!number) return false;
  const chars = number.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (chars.length < MIN_MATCHABLE_INVOICE_NUMBER) return false;
  const pattern = new RegExp(`(?<![A-Z0-9])${chars.split("").join("[^A-Z0-9]*")}(?![A-Z0-9])`);
  return pattern.test((order.memo ?? "").toUpperCase());
}

/** Append a settlement, replacing any earlier row with the same ref. One
 *  invoice can legitimately be settled by several payments; one payment must
 *  never appear twice. */
export function withSettlement(existing: InvoiceSettlement[] | undefined, s: InvoiceSettlement): InvoiceSettlement[] {
  return [...(existing ?? []).filter((x) => settlementRef(x) !== settlementRef(s)), s];
}

/**
 * Put a payment on an invoice, and close an outgoing invoice once its payments
 * cover what it is payable as (within coversDue's tolerance). Short of
 * that it stays SUBMITTED, collectable for the rest.
 *
 * Every path that attributes a payment to an invoice goes through here, so a
 * settled invoice cannot be collected a second time.
 */
export function settlementUpdate(
  invoice: Invoice,
  s: InvoiceSettlement,
): Pick<Invoice, "settlements"> & Partial<Pick<Invoice, "state" | "payment">> {
  const settlements = withSettlement(invoice.settlements, s);
  const due = payableEur(invoice);
  if (invoice.direction !== "outgoing" || due === undefined) return { settlements };
  const at = coveredAt(settlements, due);
  if (invoice.state === "SUBMITTED") {
    return at ? { settlements, state: "PAID", payment: { ...invoice.payment, paidAt: at } } : { settlements };
  }
  // A payment it already holds, rewritten (a USDC receipt valued late), can
  // move when the payments first covered a PAID invoice; nothing else changes.
  const rewritten = (invoice.settlements ?? []).some((x) => settlementRef(x) === settlementRef(s));
  if (invoice.state === "PAID" && rewritten && at && invoice.payment?.paidAt && at !== invoice.payment.paidAt) {
    return { settlements, payment: { ...invoice.payment, paidAt: at } };
  }
  return { settlements };
}

/** Paid in full: the same short-payment tolerance as the invoice's pay link
 *  (applyPayment), so a link never reads PAID while its invoice stays open. */
export function coversDue(paid: number, due: number): boolean {
  return paid + Math.max(0.005, due * (PAYMENT_REQUESTS.underpayToleranceBps / 10_000)) >= due;
}

/** When the payments, in the order they arrived, first covered `due`: a
 *  payment valued or recorded late must not move that moment. */
function coveredAt(settlements: InvoiceSettlement[], due: number): string | undefined {
  let paid = 0;
  for (const x of [...settlements].sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""))) {
    paid += Number.isFinite(x.amountEur) ? x.amountEur : 0;
    if (coversDue(paid, due)) return x.at;
  }
  return undefined;
}

/** What an outgoing invoice still asks for, in euro: payable less every
 *  payment it holds, whichever way it came. Undefined with no issued amount. */
export function invoiceOutstandingEur(invoice: Invoice): number | undefined {
  const due = payableEur(invoice);
  if (due === undefined) return undefined;
  const paid = (invoice.settlements ?? []).reduce((sum, x) => sum + (Number.isFinite(x.amountEur) ? x.amountEur : 0), 0);
  return Math.max(0, Math.round((due - paid) * 100) / 100);
}

/** Rows written before `ref` existed are keyed by their deposit id. */
export function settlementRef(s: InvoiceSettlement): string {
  if (s.ref) return s.ref;
  if (s.method === "bank") return `monerium:${s.orderId}`;
  if (s.method === "wallet-receipt") return `ledger:${s.ledgerEntryId}`;
  return `deposit:${s.depositId}`;
}

/**
 * The invoice that stands for `invoice` now: itself, or the correction that
 * replaced it, followed to the last one. Money naming a replaced invoice (its
 * old pay link, its number on a transfer) belongs to the correction, which
 * carries its payments; books and settlements read through this so the pair
 * counts once.
 */
export function liveInvoice<T extends Pick<Invoice, "id" | "replacedBy">>(invoices: readonly T[], invoice: T | undefined): T | undefined {
  let cur = invoice;
  // Bounded: corrections of corrections are rare, and a cycle is not followed.
  for (let hops = 0; cur?.replacedBy && hops < 50; hops++) {
    const next = invoices.find((i) => i.id === cur!.replacedBy!.invoiceId);
    if (!next) break;
    cur = next;
  }
  return cur;
}

/** liveInvoice by id, from the store's rows one at a time. */
export async function liveInvoiceId(id: string, find: (id: string) => Promise<Invoice | undefined>): Promise<string> {
  let cur = await find(id);
  for (let hops = 0; cur?.replacedBy && hops < 50; hops++) {
    const next = await find(cur.replacedBy.invoiceId);
    if (!next) break;
    cur = next;
  }
  return cur?.id ?? id;
}

export function assertDeletable(invoice: Invoice) {
  // A draft made from receipts carries their settlements from the start, and
  // nobody has been sent it: discarding it frees its rows for the next run.
  if (invoice.state === "DRAFT") return;
  // An invoice you issued is numbered and sent: deleting it would leave a gap
  // in the series, open or paid. It stays in the records.
  if (invoice.direction === "outgoing") {
    throw new InvoiceError("An invoice you issued stays in your records and cannot be deleted.");
  }
  if (invoice.payment?.transferId || invoice.payment?.cryptoSendId || invoice.payment?.paidAt || invoice.settlements?.length) {
    throw new InvoiceError(
      "This invoice has a payment against it and cannot be deleted. Reconcile it instead.",
    );
  }
  assertTransition(invoice.state, "DELETED");
}
