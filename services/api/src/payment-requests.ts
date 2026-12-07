/**
 * Payment requests: "pay me €40 for the invoice" as a link.
 *
 * A payment page (pay.ts) is a standing address: a handle, a QR code, no
 * amount. A payment request is one ask against that page (an amount, a
 * description, a code the payer carries) plus a record of what arrived. The
 * link is `/pay/<handle>/<code>`; the code is the credential (75 bits,
 * Crockford alphabet, look-alikes folded) and the handle shows who is asking.
 *
 * Three ways to pay, and how each is attributed to the request:
 *
 *   crypto  USDC on the app chain to the payee's page address. The page has one
 *           address for every request, so attribution is by amount: each open
 *           request quotes a USDC amount unique among the payee's open quotes
 *           (nudged by a micro-unit on collision), and a deposit is matched to
 *           the closest quote. Limits are in `matchDepositToRequests`.
 *   bank    a SEPA transfer to the payee's IBAN with the code as remittance
 *           reference, attributed from the memo on Monerium's issue order.
 *   zold    another Zold account paying from its balance. Today that is a SEPA
 *           payout to the payee's IBAN with the code as reference, the same
 *           rail as `bank`, prefilled in the app. There is no on-chain
 *           Zold-to-Zold rail yet.
 *
 * No money moves in this file. Matching records that a payment arrived;
 * converting a USDC deposit to EURe is the user-signed path in
 * adapters/crypto-deposits.ts. The request is PAID when the deposit arrives
 * (the funds are at the payee's own address); the payment row says which
 * asset is held and its euro value (`settledAsset`, `settledEur`), and is
 * rewritten in place if the USDC is later converted.
 */
import { randomBytes } from "node:crypto";
import { MONERIUM, PAYMENT_REQUESTS } from "./config.js";
import type { CryptoDeposit, Transfer, User } from "./store.js";
import { shownDisplayName } from "./pay.js";
import { reportedBic } from "./sepa.js";
import { sliceChars } from "./store/text.js";
import { coversDue } from "./domain/invoices.js";

export type PaymentMethod = "crypto" | "bank";
export type PaymentRequestState = "OPEN" | "PAID" | "EXPIRED" | "CANCELLED";

export class PaymentRequestError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

/** One quoted USDC amount. Every quote ever issued for a request remains a
 *  valid match: a payer who opened the page ten minutes ago pays what they saw. */
export interface CryptoQuote {
  amountEur: number;
  /** Exactly what the payer is asked to send, 6dp. */
  amountUsdc: number;
  /** USD per 1 EUR — the live mid the amount was derived from. */
  rate: number;
  rateProvider: string;
  rateAsOf: string;
  allowanceBps: number;
  quotedAt: string;
  validUntil: string;
}

export interface RequestPayment {
  id: string;
  method: PaymentMethod;
  /** Idempotency key: the deposit id, Monerium order id or transfer id. */
  ref: string;
  /** Euro value attributed. For crypto this is the quoted euro amount the
   *  deposit matched; `settledEur` is what the payee holds from it. */
  amountEur: number;
  amountUsdc?: number;
  txHash?: string;
  depositId?: string;
  orderId?: string;
  transferId?: string;
  /** Who paid, when the rail tells us (a bank transfer's counterparty). */
  payerName?: string;
  /** full: covers a quote within tolerance. partial: a real but short payment.
   *  over: more than asked. */
  kind: "full" | "partial" | "over";
  /** What the payee holds, in EUR: held USDC at its value on arrival, or the
   *  EURe it was converted to. Absent until the deposit has settled, or when
   *  USDC arrived on a day with no reference rate. */
  settledEur?: number;
  settledAsset?: "EURE" | "USDC";
  at: string;
}

export interface PaymentRequestSource {
  kind: "app" | "api" | "shopify";
  /** Merchant-side id (Shopify payment session id, or the order gid in
   *  custom-app mode). Unique per kind. */
  externalId?: string;
  shop?: string;
  /** payments-app mode: the checkout session we answer with paymentSessionResolve. */
  sessionGid?: string;
  sessionKind?: string;
  /** custom-app mode: the ORDER we mark paid through the Admin API. Exactly
   *  one of sessionGid / orderGid is set on a Shopify request. */
  orderGid?: string;
  /** The order's display name ("#3107"), for the buyer and the merchant. */
  orderName?: string;
  /** Shopify's order status page — where the buyer lands afterwards. */
  orderStatusUrl?: string;
  /** custom-app: SHA-256 of the order's `checkout_token`. The thank-you
   *  page extension holds the token and presents it to read the order. */
  checkoutTokenHash?: string;
  cancelUrl?: string;
  /** Where the payer goes once the merchant has been told. Set when the
   *  merchant's system answers the settlement call. */
  returnUrl?: string;
  resolvedAt?: string;
  resolveError?: string;
  resolveAttempts?: number;
  /** When the last failed try ran: the sweep backs off from it. */
  resolveTriedAt?: string;
  /** Opened by the checkout service through this merchant link
   *  (merchant-links.ts). The checkout marks the order paid, not us. */
  linkId?: string;
}

export interface PaymentRequest {
  id: string;
  /** Normalised: 15 Crockford characters, upper-case, no separators. */
  code: string;
  userId: string;
  orgId?: string;
  /** The payee's handle when the link was minted. The link keeps working by
   *  code if the handle later changes. */
  handle: string;
  /** Fixed amount. Absent means the payer chooses. */
  amountEur?: number;
  currency: "EUR";
  description?: string;
  methods: PaymentMethod[];
  state: PaymentRequestState;
  /** A merchant test-mode session. Carried and shown; never settled by fiat. */
  test?: boolean;
  /**
   * The outgoing invoice this request collects, when it was raised for one.
   *
   * It rides through to the deposit on attribution so the settlement lands on
   * the invoice without anyone linking it by hand. That record is the only
   * place the two events of a crypto-settled euro invoice are held together —
   * the asset acquired at its euro value on receipt, and its later disposal —
   * so hanging it on someone remembering was the wrong thread to use.
   */
  invoiceId?: string;
  /**
   * The invoice this link collects when the invoice lives in the accountant's
   * software (Lexware) rather than here. Free text as printed on it; it
   * becomes the payment reference on the statement line and the document
   * number on the Beleg, so the accountant matches on it directly.
   */
  externalInvoiceNumber?: string;
  /** The member who made the link, when that was not the payee: an admin or
   *  payer making a link into the account another member's Safe backs. */
  createdBy?: string;
  /** A company link: the company's own EUR account (on its own Safe, no
   *  backing user) it pays into. `userId` is then the member who made it,
   *  never the payee: no personal IBAN, page or Safe is ever this link's. */
  accountId?: string;
  cryptoQuotes: CryptoQuote[];
  payments: RequestPayment[];
  source: PaymentRequestSource;
  expiresAt: string;
  paidAt?: string;
  cancelledAt?: string;
  createdAt: string;
  updatedAt: string;
}

// ── Codes ────────────────────────────────────────────────────────────────────

/** Crockford base32: no I, L, O or U, so a code read aloud or typed has one
 *  spelling. 32 divides 256, so indexing a random byte is unbiased. */
export const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 15;
const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);

export function newRequestCode(random: (n: number) => Uint8Array = (n) => randomBytes(n)): string {
  return Array.from(random(CODE_LENGTH), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

/** Upper-case, separators dropped, look-alikes folded onto the character they
 *  are mistaken for. Anything else is left in place and fails `isRequestCode`. */
export function normaliseCode(raw: string): string {
  return String(raw ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/U/g, "V");
}

export function isRequestCode(code: string): boolean {
  return CODE_RE.test(code);
}

/** The shape a human copies: XXXXX-XXXXX-XXXXX. */
export function displayCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5, 10)}-${code.slice(10, 15)}`;
}

/** Does this free text (a bank memo, a transfer reference) carry the code? */
export function textCarriesCode(text: string | undefined, code: string): boolean {
  if (!text) return false;
  return normaliseCode(text).includes(code);
}

// ── Creation ─────────────────────────────────────────────────────────────────

export interface CreateInput {
  amountEur?: number;
  description?: string;
  methods: PaymentMethod[];
  expiresAt: string;
  test?: boolean;
  /** An outgoing invoice this request collects. Shape only — existence and
   *  ownership are checked where the store is available. */
  invoiceId?: string;
  externalInvoiceNumber?: string;
}

/** Which methods this payee can actually offer, with the reason for each gap.
 *  Rendered to the owner so a missing option says what would add it. */
export function availableMethods(user: Pick<User, "iban" | "paymentPage">): { method: PaymentMethod; available: boolean; needs?: string }[] {
  return [
    {
      method: "crypto",
      available: Boolean(user.paymentPage?.handle && user.paymentPage.depositAddress),
      ...(user.paymentPage?.handle ? {} : { needs: "claim a payment page (Get paid → Your page in the app, or Settings → Payment page in Zold Business)" }),
    },
    {
      method: "bank",
      available: Boolean(user.iban),
      ...(user.iban ? {} : { needs: "activate your IBAN with Monerium" }),
    },
  ];
}

/** At most two decimals, read past binary rounding: 19.99 * 100 is 1998.9999999999998. */
export function wholeCents(n: number): boolean {
  return Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
}

export function validateCreate(body: any, user: Pick<User, "iban" | "paymentPage">, now = new Date()): CreateInput {
  const b = body ?? {};
  let amountEur: number | undefined;
  if (b.amountEur !== undefined && b.amountEur !== null && b.amountEur !== "") {
    const n = Number(b.amountEur);
    if (!Number.isFinite(n) || n <= 0) throw new PaymentRequestError("amountEur must be a positive number");
    if (!wholeCents(n)) throw new PaymentRequestError("amountEur has at most two decimals");
    if (n > MAX_REQUEST_EUR) throw new PaymentRequestError("amountEur is above the €1,000,000 ceiling");
    amountEur = n;
  }
  let description: string | undefined;
  if (b.description !== undefined && b.description !== null && b.description !== "") {
    if (typeof b.description !== "string") throw new PaymentRequestError("description must be a string");
    description = sliceChars(b.description.trim().replace(/\s+/g, " "), 140) || undefined;
  }
  const requested: unknown[] = Array.isArray(b.methods) ? b.methods : ["crypto", "bank"];
  const methods: PaymentMethod[] = [];
  for (const m of requested) {
    if (m !== "crypto" && m !== "bank") throw new PaymentRequestError(`unknown payment method ${String(m)}`);
    if (!methods.includes(m)) methods.push(m);
  }
  if (!methods.length) throw new PaymentRequestError("at least one payment method is required");
  const avail = availableMethods(user);
  for (const m of methods) {
    const a = avail.find((x) => x.method === m)!;
    if (!a.available) {
      throw new PaymentRequestError(`${m} payments are not available on this account yet — ${a.needs}`, 409);
    }
  }
  let expiresAt: string;
  if (b.expiresAt !== undefined && b.expiresAt !== null && b.expiresAt !== "") {
    const t = Date.parse(String(b.expiresAt));
    if (!Number.isFinite(t)) throw new PaymentRequestError("expiresAt must be an ISO date");
    if (t <= now.getTime() + 60_000) throw new PaymentRequestError("expiresAt must be at least a minute away");
    if (t > now.getTime() + 365 * 24 * 60 * 60_000) throw new PaymentRequestError("expiresAt is more than a year away");
    expiresAt = new Date(t).toISOString();
  } else {
    expiresAt = new Date(now.getTime() + PAYMENT_REQUESTS.defaultTtlMs).toISOString();
  }
  let invoiceId: string | undefined;
  if (b.invoiceId !== undefined && b.invoiceId !== null && b.invoiceId !== "") {
    if (typeof b.invoiceId !== "string") throw new PaymentRequestError("invoiceId must be a string");
    invoiceId = b.invoiceId.trim();
    if (!invoiceId) throw new PaymentRequestError("invoiceId must not be blank");
  }
  let externalInvoiceNumber: string | undefined;
  if (b.externalInvoiceNumber !== undefined && b.externalInvoiceNumber !== null && b.externalInvoiceNumber !== "") {
    if (typeof b.externalInvoiceNumber !== "string") throw new PaymentRequestError("externalInvoiceNumber must be a string");
    externalInvoiceNumber = sliceChars(b.externalInvoiceNumber.trim().replace(/\s+/g, " "), 60) || undefined;
    if (externalInvoiceNumber && invoiceId) {
      throw new PaymentRequestError("a link collects either a Zold invoice or an external invoice number, not both");
    }
  }
  return {
    amountEur,
    description,
    methods,
    expiresAt,
    ...(b.test === true ? { test: true } : {}),
    ...(invoiceId ? { invoiceId } : {}),
    ...(externalInvoiceNumber ? { externalInvoiceNumber } : {}),
  };
}

// ── Crypto quotes ────────────────────────────────────────────────────────────

const USDC_UNITS = 1_000_000;
/** The largest amount one payment request may ask for. */
export const MAX_REQUEST_EUR = 1_000_000;

export function usdcToUnits(amount: number): bigint {
  return BigInt(Math.round(amount * USDC_UNITS));
}

/**
 * Quote the USDC amount for a euro amount.
 *
 * Rounded UP to the micro-unit, then nudged up by one micro-unit per collision
 * with another amount the same payee has open, so the amounts on that payee's
 * page are distinct and a deposit can be attributed by amount alone. The
 * allowance covers venue spread on the later swap; it is recorded on the quote
 * and printed on the page rather than hidden in the number.
 */
export function quoteCrypto(
  amountEur: number,
  mid: { usdPerEur: number; provider: string; asOf: string },
  takenUsdcAmounts: Iterable<number>,
  now = new Date(),
  allowanceBps = PAYMENT_REQUESTS.cryptoAllowanceBps,
): CryptoQuote {
  if (!(mid.usdPerEur > 0)) throw new PaymentRequestError("no live EUR/USD rate to quote from", 503);
  // Every caller's amount passes here, including an open-amount page's and
  // Shopify's: past the ceiling the USDC figure overflows to Infinity, which
  // BigInt refuses with a RangeError.
  if (!(amountEur > 0) || amountEur > MAX_REQUEST_EUR) {
    throw new PaymentRequestError("the amount must be above €0 and at most €1,000,000");
  }
  const cents = Math.round(amountEur * 100);
  let units = BigInt(Math.ceil(cents * mid.usdPerEur * (1 + allowanceBps / 10_000) * 10_000));
  const taken = new Set(Array.from(takenUsdcAmounts, (a) => usdcToUnits(a).toString()));
  while (taken.has(units.toString())) units += 1n;
  return {
    amountEur,
    amountUsdc: Number(units) / USDC_UNITS,
    rate: mid.usdPerEur,
    rateProvider: mid.provider,
    rateAsOf: mid.asOf,
    allowanceBps,
    quotedAt: now.toISOString(),
    validUntil: new Date(now.getTime() + PAYMENT_REQUESTS.quoteTtlMs).toISOString(),
  };
}

/** The quote the page should show now: the newest still-valid one for this
 *  euro amount, or nothing (then the caller re-quotes). */
export function currentQuote(r: PaymentRequest, amountEur: number | undefined, now = new Date()): CryptoQuote | undefined {
  const target = amountEur ?? r.amountEur;
  if (target === undefined) return undefined;
  return [...r.cryptoQuotes]
    .reverse()
    .find((q) => q.amountEur === target && Date.parse(q.validUntil) > now.getTime());
}

/** Append a quote, keeping the list bounded. Dropping the OLDEST quote means a
 *  payer who kept a page open for hours may pay an amount we no longer hold;
 *  the deposit still lands and is recorded as an ordinary deposit, so nothing
 *  is lost — it just has to be matched by hand. */
export function withQuote(r: PaymentRequest, q: CryptoQuote): CryptoQuote[] {
  const list = [...r.cryptoQuotes, q];
  return list.length > PAYMENT_REQUESTS.maxQuotes ? list.slice(list.length - PAYMENT_REQUESTS.maxQuotes) : list;
}

/** EIP-681 with the amount in base units. Kept out of the QR (see pay.ts). */
export function requestPaymentUri(
  token: { address: `0x${string}`; decimals: number },
  chainId: number,
  to: `0x${string}`,
  amountUsdc?: number,
): string {
  const base = `ethereum:${token.address}@${chainId}/transfer?address=${to}`;
  if (amountUsdc === undefined || !(amountUsdc > 0)) return base;
  return `${base}&uint256=${BigInt(Math.round(amountUsdc * 10 ** token.decimals))}`;
}

// ── Attribution ──────────────────────────────────────────────────────────────

export interface DepositMatch {
  request: PaymentRequest;
  quote: CryptoQuote;
  kind: RequestPayment["kind"];
}

/**
 * Which open request, if any, a USDC deposit at the payee's page address pays.
 *
 * Only quotes issued before the money arrived are candidates, since a later
 * quote cannot be what the payer saw. Exact unit match wins; then the closest
 * quoted amount, if the deposit is at least the partial floor. Within the
 * underpay tolerance it is a full payment; above the quote, an over-payment
 * (recorded as such); below tolerance but above the floor, partial, and the
 * request stays open for the rest.
 *
 * Limitation: when a payer types a rounded amount between two requests' nudged
 * quotes, closest wins and ties go to the older request. The owner sees which
 * request a deposit was booked to and can move it.
 */
export function matchDepositToRequests(
  deposit: Pick<CryptoDeposit, "amountUsdc" | "detectedAt" | "receipt" | "token" | "arrivedAt">,
  requests: PaymentRequest[],
): DepositMatch | undefined {
  if (deposit.token !== "USDC" || !(deposit.amountUsdc && deposit.amountUsdc > 0)) return undefined;
  // When the money landed: the block's time. A deposit with no reference rate
  // has no receipt, and the time the poller saw it can be hours later.
  const arrivedAt = Date.parse(deposit.receipt?.blockTimestamp ?? deposit.arrivedAt ?? deposit.detectedAt);
  const units = usdcToUnits(deposit.amountUsdc);
  const tol = BigInt(PAYMENT_REQUESTS.underpayToleranceBps);
  const floor = BigInt(PAYMENT_REQUESTS.partialFloorBps);
  const overCap = BigInt(PAYMENT_REQUESTS.overpayCapBps);
  // Full payments beat partial ones beat over-payments: a deposit that sits
  // between two quotes is far more likely the short payment of a larger
  // request than a generous over-payment of a smaller one. Within a tier the
  // closest quote wins; ties go to the older request.
  const TIER: Record<RequestPayment["kind"], number> = { full: 0, partial: 1, over: 2 };
  let best: (DepositMatch & { distance: bigint; createdAt: number }) | undefined;
  for (const r of [...requests].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
    if (r.state !== "OPEN" || !r.methods.includes("crypto")) continue;
    for (const q of r.cryptoQuotes) {
      if (Date.parse(q.quotedAt) > arrivedAt + 5 * 60_000) continue; // quoted after the money arrived
      const quoted = usdcToUnits(q.amountUsdc);
      if (units * 10_000n < quoted * floor) continue; // too small to be this payment
      if (units > quoted && (units - quoted) * 10_000n > quoted * overCap) continue; // too large to be this payment
      const distance = units > quoted ? units - quoted : quoted - units;
      const kind: RequestPayment["kind"] =
        units >= quoted ? (units === quoted ? "full" : "over")
          : (quoted - units) * 10_000n <= quoted * tol ? "full"
            : "partial";
      const candidate = { request: r, quote: q, kind, distance, createdAt: Date.parse(r.createdAt) };
      const better =
        !best ||
        TIER[kind] < TIER[best.kind] ||
        (TIER[kind] === TIER[best.kind] && (distance < best.distance || (distance === best.distance && candidate.createdAt < best.createdAt)));
      if (better) best = candidate;
    }
  }
  return best ? { request: best.request, quote: best.quote, kind: best.kind } : undefined;
}

/** A Monerium issue order settles a request when it is processed, landed on
 *  the payee's account and its memo carries the code. Amount comes from the
 *  order, never from the request: the payer may have sent a different sum. */
export function matchMoneriumOrder(
  order: { id: string; kind: string; amount: string; address: string; chain?: string; currency?: string; memo?: string; meta?: { state?: string; processedAt?: string }; counterpart?: any; state?: string },
  request: PaymentRequest,
  payeeAddress: string,
): Omit<RequestPayment, "id"> | undefined {
  if (order.kind !== "issue") return undefined;
  // A GBPe issue on another chain is not a euro paid to this link. Absent
  // fields (pure fixtures) pass; a real order always carries both.
  if (order.chain && order.chain !== MONERIUM.chain) return undefined;
  if (order.currency && order.currency.toLowerCase() !== "eur") return undefined;
  const state = order.meta?.state ?? order.state;
  if (state !== "processed") return undefined;
  if (String(order.address).toLowerCase() !== payeeAddress.toLowerCase()) return undefined;
  if (!request.methods.includes("bank")) return undefined;
  if (!textCarriesCode(order.memo, request.code)) return undefined;
  const amountEur = Number(order.amount);
  if (!(amountEur > 0)) return undefined;
  const details = order.counterpart?.details ?? {};
  const payerName: string | undefined =
    details.name ?? ([details.firstName, details.lastName].filter(Boolean).join(" ") || undefined);
  return {
    method: "bank",
    ref: `monerium:${order.id}`,
    orderId: order.id,
    amountEur,
    settledEur: amountEur,
    settledAsset: "EURE",
    payerName,
    kind: paymentKind(request, amountEur),
    at: order.meta?.processedAt ?? new Date().toISOString(),
  };
}

/** One of OUR transfers paying this request: a PAID SEPA payout into the
 *  payee's IBAN whose reference carries the code. */
export function matchTransfer(
  transfer: Transfer,
  request: PaymentRequest,
  payeeIban: string,
): Omit<RequestPayment, "id"> | undefined {
  if (transfer.rail !== "sepa" || transfer.state !== "PAID") return undefined;
  if (!request.methods.includes("bank")) return undefined;
  const norm = (s?: string) => (s ?? "").replace(/\s/g, "").toUpperCase();
  if (!payeeIban || norm(transfer.recipientIban) !== norm(payeeIban)) return undefined;
  if (!textCarriesCode(transfer.reference, request.code)) return undefined;
  const amountEur = transfer.receiveEur ?? transfer.sendEur;
  if (!(amountEur > 0)) return undefined;
  return {
    method: "bank",
    ref: `transfer:${transfer.id}`,
    transferId: transfer.id,
    amountEur,
    settledEur: amountEur,
    settledAsset: "EURE",
    kind: paymentKind(request, amountEur),
    at: transfer.updatedAt,
  };
}

function paymentKind(r: PaymentRequest, amountEur: number): RequestPayment["kind"] {
  if (r.amountEur === undefined) return "full";
  const outstanding = Math.max(0, r.amountEur - paidEur(r));
  if (amountEur > outstanding + 0.005) return "over";
  if (coversDue(amountEur, outstanding)) return "full";
  return "partial";
}

export function paidEur(r: PaymentRequest): number {
  return Math.round(r.payments.reduce((s, p) => s + p.amountEur, 0) * 100) / 100;
}

/** What a fixed-amount request still asks for: what its crypto quote and bank
 *  QR show after a partial payment. Undefined for an open amount. */
export function outstandingEur(r: PaymentRequest): number | undefined {
  return r.amountEur === undefined ? undefined : Math.max(0, Math.round((r.amountEur - paidEur(r)) * 100) / 100);
}

/**
 * Record a payment. Idempotent on `ref`. The same money seen through two
 * lenses — our own PAID transfer and the Monerium issue order it produced at
 * the payee — is merged when the amounts agree within a cent inside a day,
 * as documents.ts does for statements.
 */
export function applyPayment(
  r: PaymentRequest,
  payment: Omit<RequestPayment, "id">,
  now = new Date(),
): { request: PaymentRequest; added: boolean; merged?: boolean } {
  // A merged row keeps only its first ref, so the poller re-seeing the other
  // lens is recognised by its order or transfer id.
  const seen = r.payments.some(
    (p) =>
      p.ref === payment.ref ||
      (payment.orderId !== undefined && p.orderId === payment.orderId) ||
      (payment.transferId !== undefined && p.transferId === payment.transferId),
  );
  if (seen) return { request: r, added: false };
  const twin = r.payments.find(
    (p) =>
      p.method === "bank" && payment.method === "bank" &&
      Math.abs(p.amountEur - payment.amountEur) < 0.011 &&
      Math.abs(Date.parse(p.at) - Date.parse(payment.at)) < 24 * 60 * 60_000 &&
      // Twins come from the two lenses, one each: a second order (or a second
      // transfer) of the same amount is a second payment.
      (payment.orderId ? !p.orderId : !p.transferId),
  );
  if (twin) {
    // Enrich rather than duplicate: the order carries the payer's name; our
    // transfer carries the id. Keep both on one row.
    Object.assign(twin, {
      ...(payment.orderId && !twin.orderId ? { orderId: payment.orderId } : {}),
      ...(payment.transferId && !twin.transferId ? { transferId: payment.transferId } : {}),
      ...(payment.payerName && !twin.payerName ? { payerName: payment.payerName } : {}),
    });
    return { request: r, added: false, merged: true };
  }
  const payments = [...r.payments, { id: randomBytes(8).toString("hex"), ...payment }];
  const next: PaymentRequest = { ...r, payments };
  const total = paidEur(next);
  const covered = r.amountEur !== undefined && coversDue(total, r.amountEur);
  if (covered && r.state === "OPEN") {
    next.state = "PAID";
    next.paidAt = now.toISOString();
  }
  return { request: next, added: true };
}

/** Derived lifecycle: an OPEN request past its expiry is EXPIRED. Stored
 *  states never go backwards. */
export function effectiveState(r: PaymentRequest, now = new Date()): PaymentRequestState {
  if (r.state === "OPEN" && Date.parse(r.expiresAt) <= now.getTime()) return "EXPIRED";
  return r.state;
}

// ── Projections ──────────────────────────────────────────────────────────────

export interface PublicPaymentRequest {
  code: string;
  handle: string;
  displayName?: string;
  state: PaymentRequestState;
  amountEur?: number;
  paidEur: number;
  outstandingEur?: number;
  /** Open with nothing left to pay: payments it holds are still settling. No
   *  way to pay is offered, so nobody pays twice. */
  settling?: boolean;
  currency: "EUR";
  description?: string;
  test?: boolean;
  methods: {
    crypto?: {
      chainId: number;
      token: { symbol: string; address: `0x${string}`; decimals: number };
      address: `0x${string}`;
      /** Absent on an open-amount request until the payer names an amount. */
      amountUsdc?: number;
      rate?: number;
      allowanceBps?: number;
      validUntil?: string;
      uri: string;
      qrUrl: string;
    };
    bank?: {
      iban: string;
      bic?: string;
      /** The account holder, because a SEPA transfer needs a beneficiary name
       *  and Verification of Payee compares it. Present only when the payee
       *  offers bank payment on this request. */
      holder: string;
      reference: string;
      appUrl: string;
    };
  };
  payments: { method: PaymentMethod; amountEur: number; amountUsdc?: number; kind: RequestPayment["kind"]; at: string; txHash?: string }[];
  expiresAt: string;
  paidAt?: string;
  /** Set for a merchant checkout: where the payer goes when done. */
  returnUrl?: string;
  cancelUrl?: string;
  merchantNote?: string;
}

/**
 * What an unauthenticated visitor may see. An allowlist, as in pay.ts. The
 * payee's IBAN and legal name go out only on a request that offers bank
 * payment (SEPA needs them), never on a crypto-only link.
 */
export function publicPaymentRequest(
  r: PaymentRequest,
  user: User,
  ctx: {
    chainId: number;
    token: { symbol: string; address: `0x${string}`; decimals: number };
    baseUrl: string;
    now?: Date;
    quote?: CryptoQuote;
    /** A company's name, for a link booked under it: the holder of the IBAN. */
    payeeName?: string;
    /** A company link's bank details: its account's IBAN under the company's
     *  name. Without it a company link shows no bank details at all. */
    companyBank?: { iban: string; bic?: string; holder: string };
    /** Whether the page's deposit address may be shown (livePaymentPage).
     *  Required, and only true shows it: a caller that did not ask gets no
     *  address, rather than a lapsed forwarder's. */
    cryptoLive: boolean;
    /** The handle the payer opened it under, when the one it was minted
     *  under now belongs to someone else: that one is never shown. */
    handle?: string;
  },
): PublicPaymentRequest {
  const now = ctx.now ?? new Date();
  const handle = ctx.handle ?? r.handle;
  const state = effectiveState(r, now);
  const paid = paidEur(r);
  // A company link shows nothing of the member who made it.
  const page = r.accountId ? undefined : user.paymentPage;
  const methods: PublicPaymentRequest["methods"] = {};
  const settling = state === "OPEN" && outstandingEur(r) === 0;
  if (!settling && r.methods.includes("crypto") && page?.depositAddress && ctx.cryptoLive === true) {
    const q = ctx.quote;
    methods.crypto = {
      chainId: ctx.chainId,
      token: ctx.token,
      address: page.depositAddress,
      ...(q ? { amountUsdc: q.amountUsdc, rate: q.rate, allowanceBps: q.allowanceBps, validUntil: q.validUntil } : {}),
      uri: requestPaymentUri(ctx.token, ctx.chainId, page.depositAddress, q?.amountUsdc),
      // Under the payee's own page, the page's QR, which needs no code (the
      // Shopify order lookup must never hand the code out). A company link
      // gets its own, so it does not name the member's personal page.
      qrUrl: handle === page.handle
        ? `${ctx.baseUrl}/api/pay/${encodeURIComponent(page.handle)}/qr.svg`
        : `${ctx.baseUrl}/api/pay/${encodeURIComponent(handle)}/${displayCode(r.code)}/qr.svg`,
    };
  }
  const bic = reportedBic(user);
  const bank = r.accountId ? ctx.companyBank : user.iban ? { iban: user.iban, ...(bic ? { bic } : {}), holder: ctx.payeeName ?? user.name } : undefined;
  if (!settling && r.methods.includes("bank") && bank) {
    methods.bank = {
      iban: bank.iban,
      ...(bank.bic ? { bic: bank.bic } : {}),
      holder: bank.holder,
      reference: displayCode(r.code),
      appUrl: `${ctx.baseUrl}/app?pay=${encodeURIComponent(handle)}/${displayCode(r.code)}`,
    };
  }
  const shownName = shownDisplayName(page?.displayName);
  return {
    code: displayCode(r.code),
    handle,
    ...(ctx.payeeName ? { displayName: ctx.payeeName } : shownName ? { displayName: shownName } : {}),
    state,
    ...(r.amountEur !== undefined ? { amountEur: r.amountEur, outstandingEur: outstandingEur(r) } : {}),
    ...(settling ? { settling: true } : {}),
    paidEur: paid,
    currency: "EUR",
    ...(r.description ? { description: r.description } : {}),
    ...(r.test ? { test: true } : {}),
    methods,
    payments: r.payments.map((p) => ({
      method: p.method, amountEur: p.amountEur, kind: p.kind, at: p.at,
      ...(p.amountUsdc !== undefined ? { amountUsdc: p.amountUsdc } : {}),
      ...(p.txHash ? { txHash: p.txHash } : {}),
    })),
    expiresAt: r.expiresAt,
    ...(r.paidAt ? { paidAt: r.paidAt } : {}),
    ...(r.source.kind === "shopify"
      ? {
          returnUrl: `${ctx.baseUrl}/api/shopify/return/${displayCode(r.code)}`,
          ...(r.source.cancelUrl ? { cancelUrl: `${ctx.baseUrl}/api/shopify/cancel/${displayCode(r.code)}` } : {}),
          ...(r.source.orderName ? { orderName: r.source.orderName } : {}),
          merchantNote: r.source.orderGid
            ? `Order ${r.source.orderName ?? ""} at ${r.source.shop ?? "a Shopify store"}. The order is marked paid the moment your payment is seen.`.replace(/\s+/g, " ")
            : `Checkout at ${r.source.shop ?? "a Shopify store"}. The store is told the moment your payment is seen.`,
        }
      : {}),
  };
}

/** The owner's view: everything public plus the record. */
export function ownerPaymentRequest(r: PaymentRequest, baseUrl: string) {
  return {
    id: r.id,
    code: displayCode(r.code),
    url: `${baseUrl}/pay/${encodeURIComponent(r.handle)}/${displayCode(r.code)}`,
    handle: r.handle,
    orgId: r.orgId,
    amountEur: r.amountEur,
    paidEur: paidEur(r),
    settledEur: Math.round(r.payments.reduce((s, p) => s + (p.settledEur ?? 0), 0) * 100) / 100,
    currency: r.currency,
    description: r.description,
    methods: r.methods,
    state: effectiveState(r),
    test: r.test,
    /** Owner's view only. The public projection is an allowlist and an invoice
     *  id has no business on a payer's page. */
    invoiceId: r.invoiceId,
    externalInvoiceNumber: r.externalInvoiceNumber,
    payments: r.payments,
    source: r.source,
    latestQuote: r.cryptoQuotes[r.cryptoQuotes.length - 1],
    expiresAt: r.expiresAt,
    paidAt: r.paidAt,
    cancelledAt: r.cancelledAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}
