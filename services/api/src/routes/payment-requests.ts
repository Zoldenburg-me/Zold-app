/**
 * /api/users/:id/payment-requests (owner) and /api/pay/:handle/:code (payer).
 *
 * A router factory taking the session check, like the org routers, so
 * server.ts stays the single owner of authentication. The attribution hooks at
 * the bottom are what the crypto poller and the Monerium order poller call
 * when money shows up; they hold no network of their own.
 */
import { registerOutboxKind } from "../outbox.js";
import { wrap } from "./util.js";
import { usdToken } from "../usd-token.js";
import express from "express";
import { randomUUID } from "node:crypto";
import { CHAIN_ID, IS_PRODUCTION, MONERIUM, PAYMENT_REQUESTS, PUBLIC_URL, RESOLVE_MAX_ATTEMPTS, RESOLVE_RETRY_BASE_MS } from "../config.js";
import { store, type CryptoDeposit, type OutboxRow, type User } from "../store.js";
import {
  buildBankSettlement,
  liveInvoice,
  liveInvoiceId,
  orderNamesInvoice,
  invoiceOutstandingEur,
  payableEur,
  settlementRef,
  settlementUpdate,
  type MoneriumOrderLike,
} from "../domain/invoices.js";
import { addrs } from "../chain.js";
import { livePaymentPage } from "./payment-page.js";
import { qrSvg } from "../qr.js";
import { EpcQrError, epcQrPayload } from "../epc-qr.js";
import { midRates } from "../rates.js";
import {
  applyPayment,
  availableMethods,
  currentQuote,
  displayCode,
  effectiveState,
  isRequestCode,
  matchDepositToRequests,
  MAX_REQUEST_EUR,
  matchMoneriumOrder,
  matchTransfer,
  newRequestCode,
  normaliseCode,
  ownerPaymentRequest,
  PaymentRequestError,
  outstandingEur,
  paidEur,
  publicPaymentRequest,
  quoteCrypto,
  validateCreate,
  wholeCents,
  withQuote,
  type CryptoQuote,
  type PaymentRequest,
  type PaymentRequestSource,
} from "../payment-requests.js";
import { CEILINGS, ceilingRefusal } from "../domain/ceilings.js";
import { describeCause } from "../http/log-cause.js";
import { moneyInHolder } from "../bookkeeping/money-in.js";
import { orgPageAccount } from "./business/org-payment-page.js";
import { orgEntity } from "../domain/org-entity.js";
import type { Account, Invoice, Organisation } from "../domain/types.js";

type SessionCheck = (req: express.Request, res: express.Response, userId: string) => Promise<unknown>;


/**
 * The origin absolute links are built on. In production only TRANSF_PUBLIC_URL
 * says what it is (startup refuses to run without it): the Host header is
 * written by the caller, and a link built from it can point a payer anywhere.
 * Locally the Host header stands in, so a dev server needs no setting.
 */
export function baseUrlFrom(publicUrl: string, production: boolean, req: express.Request): string {
  if (publicUrl) return publicUrl;
  if (production) throw new Error("TRANSF_PUBLIC_URL is not set; absolute links are not built from the Host header in production");
  return `${req.protocol}://${req.get("host")}`;
}

export function baseUrlFor(req: express.Request): string {
  return baseUrlFrom(PUBLIC_URL, IS_PRODUCTION, req);
}

function payToken() {
  return { symbol: usdToken().symbol, address: addrs().usdc, decimals: 6 };
}

/**
 * Everything the payer-facing projection needs beyond the request: this
 * deployment's chain and token, whether the page's deposit address may be
 * shown (a lapsed forwarder's may not), and the company name a link booked
 * under a company carries. Every public route that renders a request builds
 * its context here, so none can forget a part: the pay page, its quote, and
 * the Shopify order lookup.
 */
export async function payerContext(req: express.Request, r: PaymentRequest, user: User, quote?: CryptoQuote) {
  return {
    chainId: CHAIN_ID,
    token: payToken(),
    baseUrl: baseUrlFor(req),
    quote,
    payeeName: await payeeNameFor(r),
    companyBank: await companyLinkBank(r),
    cryptoLive: !r.accountId && await livePaymentPage(user),
  };
}


/** Amounts this payee has quoted on requests still open — the set a new quote
 *  must not collide with. */
async function openQuotedAmounts(userId: string, exceptRequestId?: string): Promise<number[]> {
  return (await store
    .paymentRequestsForUser(userId))
    .filter((r) => r.id !== exceptRequestId && effectiveState(r) === "OPEN")
    .flatMap((r) => r.cryptoQuotes.map((q) => q.amountUsdc));
}

async function liveMid() {
  const r = await midRates();
  return { usdPerEur: r.eur.USD, provider: r.provider, asOf: r.asOf };
}

/**
 * Make sure a fixed-amount request offering crypto has a fresh quote. Rates
 * unavailable is not fatal here: the request is still created and the page
 * says crypto cannot be quoted right now, which is the truth.
 */
export async function ensureQuote(r: PaymentRequest, amountEur: number | undefined): Promise<{ request: PaymentRequest; quote?: CryptoQuote }> {
  if (!r.methods.includes("crypto") || !(amountEur && amountEur > 0) || effectiveState(r) !== "OPEN") return { request: r };
  const existing = currentQuote(r, amountEur);
  if (existing) return { request: r, quote: existing };
  let mid;
  try {
    mid = await liveMid();
  } catch {
    return { request: r };
  }
  // The amounts taken and the new one are read and written in one
  // transaction that holds the payee: two quotes picked from the same reading
  // could share an amount, and a deposit is attributed by amount alone.
  return await store.tx(async () => {
    await store.lockUser(r.userId);
    const now = (await store.findPaymentRequest(r.id)) ?? r;
    const again = currentQuote(now, amountEur);
    if (again) return { request: now, quote: again };
    const quote = quoteCrypto(amountEur, mid, [...(await openQuotedAmounts(now.userId, now.id)), ...now.cryptoQuotes.map((q) => q.amountUsdc)]);
    const updated = await store.updatePaymentRequest(now.id, { cryptoQuotes: withQuote(now, quote) });
    return { request: updated, quote };
  });
}

/**
 * Create a request on behalf of a payee. Shared by the owner route and the
 * merchant integrations (Shopify), which is why it is exported: one code path
 * decides what a request looks like.
 */
/**
 * May this request collect for this invoice?
 *
 * Only an invoice the payee's own organisation issued. Another org's invoice
 * would attach a stranger's payment to their books, and an incoming invoice
 * is a bill to pay via a draft, not a payment link.
 *
 * A settled invoice is refused: two live ways to pay one invoice lets it be
 * paid twice.
 */
async function assertInvoiceCollectable(invoiceId: string, orgId: string | undefined, payee: User, account?: Account) {
  const invoice = await store.findInvoice(invoiceId);
  if (!invoice) throw new PaymentRequestError("no such invoice", 404);
  if (!orgId || invoice.orgId !== orgId) {
    throw new PaymentRequestError("that invoice belongs to another organisation", 403);
  }
  // The link pays into the PAYEE's Safe, so that Safe must be the one behind
  // the organisation's account — otherwise any member could raise a link that
  // routes a customer's payment for the company's invoice into their own
  // account and still close the invoice.
  // A company link pays into the invoice's own company account.
  if (account ? account.orgId !== invoice.orgId : !(await orgsBackedBy(payee.id)).has(invoice.orgId)) {
    throw new PaymentRequestError(
      "that invoice's organisation is not paid into your account — only the person whose account backs it can collect it",
      403,
    );
  }
  if (invoice.direction !== "outgoing") {
    throw new PaymentRequestError(
      "that is an invoice from a supplier, not one you issued — pay it from a draft instead",
      409,
    );
  }
  if (invoice.state === "DELETED") throw new PaymentRequestError("that invoice was deleted", 409);
  // A draft made from receipts bills money that has already arrived; nothing
  // is collected against it, before or after it is issued.
  if (invoice.state === "DRAFT") throw new PaymentRequestError("that invoice is a draft and has not been issued", 409);
  if (invoice.state === "PAID" || invoice.state === "RECONCILED") {
    throw new PaymentRequestError("that invoice is already settled", 409);
  }
  if (invoice.state === "REPLACED") {
    throw new PaymentRequestError(`that invoice was replaced by ${invoice.replacedBy?.number ?? "a correction"}; collect that one`, 409);
  }
  return invoice;
}

/**
 * The organisations whose account is this user's own Safe.
 *
 * Membership is not enough to tie money to an organisation's books: a viewer or
 * a payer on a business org holds their own Safe, and money reaching it is
 * theirs, not the company's. `Account.backingUserId` records whose Safe an
 * account actually is.
 *
 * A personal space is its one person's own books, so their Safe backs it with
 * or without an IBAN account opened there: a wallet-tier account (no KYC, no
 * Monerium) never has one, and still invoices and collects into its Safe. A
 * bank credit into that Safe quoting a personal-space invoice settles it too.
 */
export async function orgsBackedBy(userId: string): Promise<Set<string>> {
  const backed = new Set((await store.list("accounts")).filter((a) => a.backingUserId === userId).map((a) => a.orgId));
  for (const { org, member } of (await store.organisationsForUser(userId))) {
    // Its only active member: a second one would collect into their own Safe.
    const alone = (await store.membersOf(org.id)).filter((m) => m.status === "active").length === 1;
    if (org.type === "personal" && member.role === "owner" && alone) backed.add(org.id);
  }
  return backed;
}

/**
 * The company page a link opens under: the business's own /pay/:handle, when
 * it has claimed one and the payee's Safe backs it, or, for a company link
 * (`accountId`), while that account is still the one the page shows. Anyone
 * else's link, and a Shopify checkout, keeps the payee's own handle.
 */
export async function companyPageHandle(userId: string, orgId: string | undefined, accountId?: string): Promise<string | undefined> {
  const org = orgId ? (await store.findOrganisation(orgId)) : undefined;
  if (org?.type !== "business" || !org.paymentPage) return undefined;
  if (accountId) return (await companyLinkAccount(org))?.id === accountId ? org.paymentPage.handle : undefined;
  if (!(await orgsBackedBy(userId)).has(org.id)) return undefined;
  return org.paymentPage.handle;
}

/**
 * The account a company's own link pays into: a company's EUR account on its
 * own Safe (no backing user), only while its company page could show it
 * (orgPageAccount: active, an IBAN, the company's verified profile). Judged
 * on every read, so a link closes with the page.
 */
export async function companyLinkAccount(org: Organisation): Promise<Account | undefined> {
  if (orgEntity(org) !== "company") return undefined;
  const page = await orgPageAccount(org);
  return "account" in page && !page.account.backingUserId ? page.account : undefined;
}

/** A company link's bank details, or none once its account no longer qualifies. */
async function companyLinkBank(r: PaymentRequest): Promise<{ iban: string; bic?: string; holder: string } | undefined> {
  const org = r.accountId && r.orgId ? (await store.findOrganisation(r.orgId)) : undefined;
  if (!org || (await companyLinkAccount(org))?.id !== r.accountId) return undefined;
  const page = await orgPageAccount(org);
  if (!("account" in page)) return undefined;
  const { iban, bic } = page.account.identifier;
  return { iban: iban!, ...(bic ? { bic } : {}), holder: page.holder };
}

export async function createPaymentRequest(
  user: User,
  input: {
    amountEur?: number;
    description?: string;
    methods: ("crypto" | "bank")[];
    expiresAt: string;
    test?: boolean;
    invoiceId?: string;
    externalInvoiceNumber?: string;
  },
  source: PaymentRequestSource,
  orgId?: string,
  createdBy?: string,
  /** A company link: `user` is the member making it, and this account is paid. */
  account?: Account,
): Promise<PaymentRequest> {
  // Made by another member: only under the company's page, never the payee's personal one.
  const onBehalf = (!!createdBy && createdBy !== user.id) || !!account;
  const handle = (source.kind === "app" ? (await companyPageHandle(user.id, orgId, account?.id)) : undefined) ?? (onBehalf ? undefined : user.paymentPage?.handle);
  if (!handle) throw new PaymentRequestError("set up a payment page before creating a payment link (Get paid → Your page in the app, or Get paid → Set up the page in Zold Business)", 409);
  // Not for Shopify: its checkouts open requests at the shop's volume, signed
  // by Shopify, and each expires with its checkout.
  // Counted against whoever made the link, so one member cannot fill the payee's quota.
  const by = createdBy ?? user.id;
  const open = source.kind === "shopify" ? 0 : (await store.list("paymentRequests")).filter((r) => (r.createdBy ?? r.userId) === by && effectiveState(r) === "OPEN").length;
  if (open >= CEILINGS.openPaymentRequestsPerUser) {
    throw new PaymentRequestError(ceilingRefusal("open payment links", CEILINGS.openPaymentRequestsPerUser).error, 409);
  }
  /**
   * A link for an invoice collects THAT invoice's amount.
   *
   * Derived from the document rather than retyped, and a different figure is
   * refused: a €10 link against a €1,000 invoice would mark it paid in full for
   * a hundredth of the money. An invoice written in another currency is
   * collected as the euro amount frozen on it at issue — a short payment is
   * still recorded as partial by the ordinary matching, so nothing here
   * prevents paying in instalments.
   */
  let amountEur = input.amountEur;
  if (input.invoiceId) {
    const invoice = await assertInvoiceCollectable(input.invoiceId, orgId, user, account);
    // One open link per invoice, whichever route asks: no await lies between
    // this check and the insert below, so two calls cannot both pass it.
    const alreadyOpen = !input.test && (await store.list("paymentRequests")).some(
      (p) => p.invoiceId === invoice.id && p.orgId === invoice.orgId && !p.test && effectiveState(p) === "OPEN",
    );
    if (alreadyOpen) throw new PaymentRequestError("that invoice already has an open payment link", 409);
    // Paid through its link before the bank credit settles the invoice itself
    // (a Zold transfer is matched first): a second link would collect it twice.
    const paidByLink = !input.test && (await store.list("paymentRequests")).some(
      (p) => p.invoiceId === invoice.id && p.orgId === invoice.orgId && !p.test && p.state === "PAID",
    );
    if (paidByLink) throw new PaymentRequestError("that invoice has already been paid through its payment link", 409);
    // What it still owes: a bank credit or a deposit already on it is not asked for again.
    const due = invoiceOutstandingEur(invoice);
    if (due === undefined) {
      throw new PaymentRequestError("that invoice has no issued amount to collect", 409);
    }
    if (due === 0) throw new PaymentRequestError("that invoice has nothing left to collect", 409);
    if (amountEur !== undefined && Math.round(amountEur * 100) !== Math.round(due * 100)) {
      const face = invoice.issued?.currency ?? "EUR";
      const partPaid = due !== payableEur(invoice);
      throw new PaymentRequestError(
        `that invoice ${partPaid ? "still owes" : "is for"} €${due.toFixed(2)}` +
          (face === "EUR" || partPaid ? "" : ` (${face} ${(invoice.issued!.grossCents / 100).toFixed(2)} at the rate frozen when it was issued)`) +
          `, not €${amountEur.toFixed(2)}`,
        409,
      );
    }
    amountEur = due;
  }
  const now = new Date().toISOString();
  let code = newRequestCode();
  while ((await store.findPaymentRequestByCode(code))) code = newRequestCode();
  const r = await store.addPaymentRequest({
    id: randomUUID(),
    code,
    userId: user.id,
    ...(orgId ? { orgId } : {}),
    handle,
    ...(amountEur !== undefined ? { amountEur } : {}),
    currency: "EUR",
    ...(input.description ? { description: input.description } : {}),
    methods: input.methods,
    state: "OPEN",
    ...(input.test ? { test: true } : {}),
    ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}),
    ...(input.externalInvoiceNumber ? { externalInvoiceNumber: input.externalInvoiceNumber } : {}),
    ...(createdBy && createdBy !== user.id ? { createdBy } : {}),
    ...(account ? { accountId: account.id } : {}),
    cryptoQuotes: [],
    payments: [],
    source,
    expiresAt: input.expiresAt,
    createdAt: now,
    updatedAt: now,
  });
  return (await ensureQuote(r, r.amountEur)).request;
}

function fail(res: express.Response, err: unknown) {
  if (err instanceof PaymentRequestError) return res.status(err.status).json({ error: err.message });
  throw err;
}

/**
 * The org a link from the app is booked under: the user's company when they
 * signed up as one and their Safe backs its account, else their personal org,
 * else none. A company the Safe does not back would book money the member
 * received into the company's books.
 */
async function defaultOrgId(user: User): Promise<string | undefined> {
  const orgs = await store.organisationsForUser(user.id);
  if (user.accountType === "company") {
    const backed = await orgsBackedBy(user.id);
    const company = orgs.find((o) => o.org.type === "business" && backed.has(o.org.id));
    if (company) return company.org.id;
  }
  return orgs.find((o) => o.org.type === "personal")?.org.id;
}

/** The name a payer sees for a link booked under a company: the company's,
 *  only when the payee's Safe backs that company's account, so the IBAN it
 *  pays into is the company's. */
async function payeeNameFor(r: PaymentRequest): Promise<string | undefined> {
  if (r.accountId) return (await companyLinkBank(r))?.holder;
  const org = r.orgId ? (await store.findOrganisation(r.orgId)) : undefined;
  if (org?.type !== "business" || !(await orgsBackedBy(r.userId)).has(org.id)) return undefined;
  return org.legalName?.trim() || org.name;
}

export function createPaymentRequestRouter(requireUserSession: SessionCheck): express.Router {
  const router = express.Router();

  router.get(
    "/users/:id/payment-requests/methods",
    wrap(async (req, res) => {
      const user = await store.findUser(req.params.id);
      if (!user) return res.status(404).json({ error: "user not found" });
      if (!(await requireUserSession(req, res, user.id))) return;
      res.json({ methods: availableMethods(user), handle: user.paymentPage?.handle });
    }),
  );

  router.post(
    "/users/:id/payment-requests",
    wrap(async (req, res) => {
      const user = await store.findUser(req.params.id);
      if (!user) return res.status(404).json({ error: "user not found" });
      if (!(await requireUserSession(req, res, user.id))) return;
      try {
        const input = validateCreate(req.body, user);
        const r = await createPaymentRequest(user, input, { kind: "app" }, await defaultOrgId(user));
        res.status(201).json(ownerPaymentRequest(r, baseUrlFor(req)));
      } catch (err) {
        fail(res, err);
      }
    }),
  );

  router.get(
    "/users/:id/payment-requests",
    wrap(async (req, res) => {
      const user = await store.findUser(req.params.id);
      if (!user) return res.status(404).json({ error: "user not found" });
      if (!(await requireUserSession(req, res, user.id))) return;
      const base = baseUrlFor(req);
      const list = (await store
        .paymentRequestsForUser(user.id))
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .map((r) => ownerPaymentRequest(r, base));
      res.json({ requests: list, methods: availableMethods(user) });
    }),
  );

  router.get(
    "/users/:id/payment-requests/:reqId",
    wrap(async (req, res) => {
      const user = await store.findUser(req.params.id);
      if (!user) return res.status(404).json({ error: "user not found" });
      if (!(await requireUserSession(req, res, user.id))) return;
      const r = await store.findPaymentRequest(req.params.reqId);
      if (!r || r.userId !== user.id || r.accountId) return res.status(404).json({ error: "payment request not found" });
      res.json(ownerPaymentRequest(r, baseUrlFor(req)));
    }),
  );

  /** Cancel. A request with money against it stays as it is: the payments are
   *  facts, and cancelling would hide them from the payer's page. */
  router.post(
    "/users/:id/payment-requests/:reqId/cancel",
    wrap(async (req, res) => {
      const user = await store.findUser(req.params.id);
      if (!user) return res.status(404).json({ error: "user not found" });
      if (!(await requireUserSession(req, res, user.id))) return;
      const r = await store.findPaymentRequest(req.params.reqId);
      if (!r || r.userId !== user.id || r.accountId) return res.status(404).json({ error: "payment request not found" });
      if (r.state !== "OPEN") return res.status(409).json({ error: `this request is ${effectiveState(r).toLowerCase()}` });
      if (r.payments.length) {
        return res.status(409).json({ error: "a payment has already been recorded against this request — it cannot be cancelled" });
      }
      // Checked again on the stored row: a payment recorded since the read keeps it.
      const cancelled = await store.cancelUnpaidPaymentRequest(r.id, new Date(), true);
      if (!cancelled) return res.status(409).json({ error: "a payment has already been recorded against this request — it cannot be cancelled" });
      res.json(ownerPaymentRequest(cancelled, baseUrlFor(req)));
    }),
  );

  // ── Payer side, no session ──────────────────────────────────────────────

  /**
   * Whether a handle now belongs to someone other than this link's payee. A
   * company's address opens only that company's links, and only while their
   * payee still backs it; an old handle another user has claimed is theirs.
   */
  const heldByOther = async (handle: string, r: PaymentRequest) => {
    const holder = await store.findUserByHandle(handle);
    // A company link's userId is its creator, never a payee: no person's handle opens it.
    return (!!holder && (!!r.accountId || holder.id !== r.userId))
      || (!!(await store.findOrgByHandle(handle)) && (await companyPageHandle(r.userId, r.orgId, r.accountId)) !== handle);
  };

  const resolvePublic = async (req: express.Request, res: express.Response) => {
    const code = normaliseCode(String(req.params.code ?? ""));
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-robots-tag", "noindex, nofollow");
    if (!isRequestCode(code)) {
      res.status(404).json({ error: "no such payment request" });
      return undefined;
    }
    const r = await store.findPaymentRequestByCode(code);
    const user = r ? (await store.findUser(r.userId)) : undefined;
    // The code resolves; the handle is for the reader. A link minted under an
    // old handle keeps working, and so does the payee's own handle or the
    // company page their Safe backs, but a code under anyone else's handle is
    // a 404, so a page cannot impersonate another payee.
    // A link another member made for the company never opens under the payee's personal page.
    const handles = r && user ? [r.handle, ...(r.createdBy || r.accountId ? [] : [user.paymentPage?.handle]), await companyPageHandle(r.userId, r.orgId, r.accountId)] : [];
    if (!r || !user || !handles.includes(req.params.handle) || (await heldByOther(req.params.handle, r))) {
      res.status(404).json({ error: "no such payment request" });
      return undefined;
    }
    // Opened under the payee's current address, a link minted under a handle
    // someone else has since claimed shows the address it was opened under.
    return { r, user, handle: (await heldByOther(r.handle, r)) ? req.params.handle : undefined };
  };

  router.get(
    "/pay/:handle/:code",
    // /pay/:handle/qr.svg belongs to the payment-page router, mounted after
    // this one; without this it read as an unknown code and every QR 404'd.
    (req, _res, next) => (req.params.code === "qr.svg" ? next("route") : next()),
    wrap(async (req, res) => {
      const hit = await resolvePublic(req, res);
      if (!hit) return;
      // After a partial payment the page quotes what is still owed, not the
      // whole amount again, or a payer who pays what it shows overpays.
      const { request, quote } = await ensureQuote(hit.r, outstandingEur(hit.r));
      const ctx = await payerContext(req, request, hit.user, quote);
      const user = (await store.findUser(hit.user.id)) ?? hit.user;
      res.json(publicPaymentRequest(request, user, { ...ctx, handle: hit.handle }));
    }),
  );

  /**
   * The deposit address as a QR, under the link's own handle and code: a
   * company link must not point the payer at the member's personal page.
   */
  router.get(
    "/pay/:handle/:code/qr.svg",
    wrap(async (req, res) => {
      const hit = await resolvePublic(req, res);
      if (!hit) return;
      const address = hit.user.paymentPage?.depositAddress;
      if (hit.r.accountId || !hit.r.methods.includes("crypto") || !address) return res.status(404).json({ error: "this request does not take crypto" });
      if (!(await livePaymentPage(hit.user))) return res.status(503).json({ error: "crypto payment is unavailable on this link just now" });
      res.type("image/svg+xml");
      res.send(qrSvg(address));
    }),
  );

  /**
   * The bank transfer as an EPC QR ("GiroCode"), which a banking app scans to
   * prefill beneficiary, IBAN, amount and reference. The reference is the
   * code, which matchMoneriumOrder looks for in the order memo. Built from the
   * same allowlisted fields the page already shows; an open amount is left
   * for the payer to type.
   */
  router.get(
    "/pay/:handle/:code/sepa-qr.svg",
    wrap(async (req, res) => {
      const hit = await resolvePublic(req, res);
      if (!hit) return;
      const bank = publicPaymentRequest(hit.r, (await store.findUser(hit.user.id)) ?? hit.user, {
        chainId: CHAIN_ID, token: payToken(), baseUrl: baseUrlFor(req), payeeName: await payeeNameFor(hit.r), companyBank: await companyLinkBank(hit.r), cryptoLive: false, handle: hit.handle,
      }).methods.bank;
      if (!bank) return res.status(404).json({ error: "this request does not take bank transfer" });
      const due = outstandingEur(hit.r);
      let payload: string;
      try {
        payload = epcQrPayload({ name: bank.holder, iban: bank.iban, bic: bank.bic, amountEur: due && due > 0 ? due : undefined, remittance: bank.reference });
      } catch (e) {
        // The page then hides the QR and the typed fields stand alone.
        if (e instanceof EpcQrError) return res.status(404).json({ error: "no bank QR for this request" });
        throw e;
      }
      res.type("image/svg+xml");
      res.send(qrSvg(payload));
    }),
  );

  /**
   * An open-amount request: the payer names the amount, and the page needs a
   * USDC figure for it. The quote is recorded on the request so the deposit
   * can be attributed by amount like any other.
   */
  router.post(
    "/pay/:handle/:code/quote",
    wrap(async (req, res) => {
      const hit = await resolvePublic(req, res);
      if (!hit) return;
      if (effectiveState(hit.r) !== "OPEN") return res.status(409).json({ error: `this request is ${effectiveState(hit.r).toLowerCase()}` });
      if (!hit.r.methods.includes("crypto")) return res.status(409).json({ error: "this request does not take crypto" });
      // No address to send to, so no amount to quote for it.
      if (!(await livePaymentPage(hit.user))) {
        return res.status(503).json({ error: "crypto payment is unavailable on this link just now — try bank transfer, or try again in a few minutes" });
      }
      const n = Number(req.body?.amountEur);
      if (!Number.isFinite(n) || n <= 0 || n > MAX_REQUEST_EUR || !wholeCents(n)) {
        return res.status(400).json({ error: "amountEur must be a positive amount up to €1,000,000 with at most two decimals" });
      }
      if (hit.r.amountEur !== undefined && n !== hit.r.amountEur) {
        return res.status(409).json({ error: `this request is for €${hit.r.amountEur.toFixed(2)}` });
      }
      if (hit.r.amountEur === undefined && hit.r.cryptoQuotes.filter((q) => Date.parse(q.validUntil) > Date.now()).length >= PAYMENT_REQUESTS.maxQuotes) {
        return res.status(429).json({ error: "too many amounts quoted on this link — try again in a few minutes" });
      }
      try {
        const { request, quote } = await ensureQuote(hit.r, n);
        if (!quote) return res.status(503).json({ error: "no live EUR/USD rate right now — try bank transfer, or try again shortly" });
        res.json(publicPaymentRequest(request, hit.user, { ...(await payerContext(req, request, hit.user, quote)), handle: hit.handle }));
      } catch (err) {
        fail(res, err);
      }
    }),
  );

  return router;
}

// ── Attribution hooks ─────────────────────────────────────────────────────────

type PaidHook = (request: PaymentRequest) => Promise<void> | void;
const paidHooks: PaidHook[] = [];

export const PAYMENT_REQUEST_PAID = "payment-request.paid";

/**
 * Called with a request once it has become PAID. Merchant integrations
 * register here; errors are theirs to record and the sweep retries.
 *
 * The first call goes out from the outbox (outbox.ts): the write that makes
 * a request PAID writes the row in the same transaction, so a hook calls the
 * merchant's shop only once the payment is stored, never for a transaction
 * that was dropped, and still after a restart. A hook that fails has recorded
 * its error, and the sweep below retries it within its own limit
 * (RESOLVE_MAX_ATTEMPTS), so the row is delivered once the hooks have run.
 */
export function onPaymentRequestPaid(hook: PaidHook) {
  paidHooks.push(hook);
  if (paidHooks.length > 1) return;
  registerOutboxKind(PAYMENT_REQUEST_PAID, { deliver: deliverPaid, maxAttempts: 6, retryBaseMs: 30_000 });
  store.onPaymentRequestStateChange((r, from) =>
    r.state === "PAID" && from !== "PAID" ? { kind: PAYMENT_REQUEST_PAID, payload: { paymentRequestId: r.id }, key: `paid:${r.id}` } : undefined,
  );
}

/** Run every PAID hook on the request as stored now. A store read that fails
 *  fails the attempt; a hook's own failure is logged, and the sweep's. */
async function deliverPaid(row: OutboxRow): Promise<void> {
  const r = await store.findPaymentRequest(String(row.payload.paymentRequestId));
  if (!r || r.state !== "PAID") return;
  for (const hook of paidHooks) {
    try {
      await hook(r);
    } catch (e) {
      console.error(`pay-request: paid hook failed for ${r.id}: ${describeCause(e)}`);
    }
  }
}

async function record(r: PaymentRequest, payment: Parameters<typeof applyPayment>[1]): Promise<PaymentRequest> {
  // applyPayment runs on the request as stored, not on `r`, which was read
  // before the caller's awaits.
  let added = false;
  const { request: saved } = await store.recordPaymentRequestPayment(r.id, (row) => {
    const applied = applyPayment(row, payment);
    added = applied.added;
    if (!applied.added) {
      // A twin was enriched in place and needs writing; a payment already on the
      // row writes nothing, or every poll rewrites the db.
      return applied.merged ? { payments: row.payments } : null;
    }
    return {
      payments: applied.request.payments,
      ...(applied.request.state !== row.state ? { state: applied.request.state, paidAt: applied.request.paidAt } : {}),
    };
  });
  if (!added) return saved;
  console.log(
    `pay-request: ${saved.id} received €${payment.amountEur} by ${payment.method} (${payment.kind})` +
      (saved.state === "PAID" ? " — PAID" : ""),
  );
  return saved;
}

/**
 * A USDC deposit landed at a page address: does it pay one of that payee's
 * open requests? Called by the crypto poller for every fresh deposit. Writes
 * `paymentRequestId` on the deposit so the two records point at each other.
 */
export async function attributeDepositToRequest(given: CryptoDeposit): Promise<PaymentRequest | undefined> {
  return store.tx(async () => {
    // The stored row, not the caller's copy: a link or an attribution made
    // since it was read decides what this one may write.
    // The owner's row is the lock every writer of a deposit's money takes.
    // A company Safe's deposit pays no person's pay link.
    if (!given.userId) return undefined;
    const user = await store.lockUser(given.userId);
    const deposit = (await store.list("cryptoDeposits")).find((d) => d.id === given.id) ?? given;
    if (deposit.paymentRequestId) return await store.findPaymentRequest(deposit.paymentRequestId);
    const page = user?.paymentPage;
    if (!user || !page?.depositAddress) return undefined;
    if ((deposit.paymentAddress ?? "").toLowerCase() !== page.depositAddress.toLowerCase()) return undefined;
    const match = matchDepositToRequests(deposit, await store.paymentRequestsForUser(user.id));
    if (!match) return undefined;
    const settled = !!deposit.settledAt;
    const saved = await record(match.request, {
      method: "crypto",
      ref: `deposit:${deposit.id}`,
      depositId: deposit.id,
      amountEur: match.kind === "partial" && deposit.amountUsdc
        ? Math.round((match.quote.amountEur * deposit.amountUsdc / match.quote.amountUsdc) * 100) / 100
        : match.quote.amountEur,
      amountUsdc: deposit.amountUsdc,
      txHash: deposit.txHash,
      kind: match.kind,
      ...(settled ? heldAs(deposit) : {}),
      at: deposit.receipt?.blockTimestamp ?? deposit.detectedAt,
    });
    /**
     * Carry the invoice onto the deposit, so the settlement record is written by
     * the conversion itself rather than waiting for someone to link it by hand.
     * Never overwrite one the deposit already carries: a manual link is a
     * deliberate act and this attribution is a guess by amount.
     */
    await store.updateCryptoDeposit(deposit.id, {
      paymentRequestId: saved.id,
      ...(saved.invoiceId && !deposit.invoiceId ? { invoiceId: saved.invoiceId } : {}),
    });
    return saved;
  });
}

/** What the payee holds from a settled deposit: USDC at its receipt value,
 *  or the EURe it was converted to. */
function heldAs(deposit: CryptoDeposit): { settledEur?: number; settledAsset: "USDC" | "EURE" } {
  return deposit.settlementAsset === "USDC"
    ? { settledEur: deposit.receipt?.amountEur, settledAsset: "USDC" }
    : { settledEur: deposit.creditedEur, settledAsset: "EURE" };
}

/** A matched deposit settled on arrival, or was later converted: write what
 *  the payee holds now onto its payment row, in place. */
export async function noteDepositSettled(deposit: CryptoDeposit): Promise<void> {
  return store.tx(async () => {
    if (!deposit.paymentRequestId || !deposit.settledAt) return;
    if (!(await store.findPaymentRequest(deposit.paymentRequestId))) return;
    await store.recordPaymentRequestPayment(deposit.paymentRequestId, (row) => ({
      payments: row.payments.map((p) => (p.depositId === deposit.id ? { ...p, ...heldAs(deposit) } : p)),
    }));
  });
}

/**
 * settleInvoice on the invoice that stands for `id` now (liveInvoiceId). A
 * correction committed between the lookup and the row lock leaves the
 * replaced row untouched (settlementOnRow), so look again and settle the
 * correction. Returns the id it settled.
 */
export async function settleLiveInvoice(id: string, ref: string, update: (i: Invoice) => Partial<Invoice>, replace = false): Promise<string> {
  for (let tries = 0; ; tries++) {
    const liveId = await liveInvoiceId(id, (x) => store.findInvoice(x));
    // Synced on a payment already booked too: a crash between the two writes
    // is repaired the next time the payment is seen.
    const settled = await store.settleInvoice(liveId, ref, update, replace);
    const replaced = !settled && (await store.findInvoice(liveId))?.state === "REPLACED";
    if (!replaced) {
      await syncInvoiceLinks(liveId);
      return liveId;
    }
    if (tries >= 3) return liveId;
  }
}

/**
 * Keep an invoice's open pay links asking for what the invoice still owes,
 * whichever way its money came (link, invoice number, deposit, by hand). Paid
 * or reconciled: the link stops asking. Part paid elsewhere: the link asks
 * only for the rest. A link payment not yet on the invoice (a deposit not yet
 * settled, a transfer before its credit) is owed less, not counted twice; if
 * those cover the rest the link asks for nothing more, and their settlement closes it.
 * Idempotent, so a re-seen payment rewrites nothing.
 */
export async function syncInvoiceLinks(invoiceId: string, now = new Date()): Promise<void> {
  const invoice = await store.findInvoice(invoiceId);
  if (!invoice) return;
  const closed = invoice.state === "PAID" || invoice.state === "RECONCILED";
  const left = invoiceOutstandingEur(invoice);
  for (const r of (await store.list("paymentRequests"))) {
    if (r.invoiceId !== invoiceId || r.state !== "OPEN") continue;
    if (closed) {
      await store.updatePaymentRequestFrom(r.id, ["OPEN"], { state: "PAID", paidAt: invoice.payment?.paidAt ?? invoice.payment?.manual?.at ?? now.toISOString() });
    } else if (left !== undefined) {
      // On the stored row: a payment landing meanwhile counts.
      const onInvoice = new Set((invoice.settlements ?? []).map(settlementRef));
      await store.recordPaymentRequestPayment(r.id, (row) => {
        const pending = row.payments
          .filter((p) => !(p.orderId && onInvoice.has(`monerium:${p.orderId}`)) && !(p.depositId && onInvoice.has(`deposit:${p.depositId}`)))
          .reduce((sum, p) => sum + p.amountEur, 0);
        const rest = Math.max(0, Math.round((left - pending) * 100) / 100);
        const amountEur = Math.round((paidEur(row) + rest) * 100) / 100;
        return row.state === "OPEN" && amountEur !== row.amountEur ? { amountEur } : null;
      });
    }
  }
}

/** A processed Monerium issue order was seen for an account: does its memo
 *  name one of that account's open requests? Called by the Monerium poller. */
/**
 * Put a SEPA credit onto an invoice.
 *
 * Idempotent on the order id, so re-seeing an order in a later poll records
 * nothing twice — the poller walks the same list repeatedly by design.
 */
async function recordBankSettlement(
  invoiceId: string,
  order: MoneriumOrderLike,
  matchedOn: "payment-link" | "invoice-number",
): Promise<void> {
  if (!(await store.findInvoice(invoiceId))) return;
  const s = buildBankSettlement(order, matchedOn);
  // Already booked: the poll re-sees it every pass and must not rewrite the
  // db. Checked on the stored row, in the same write. A replaced invoice's
  // money is its correction's.
  // settleLiveInvoice also brings the invoice's open links in line.
  await settleLiveInvoice(invoiceId, settlementRef(s), (row) => settlementUpdate(row, s));
}

/**
 * A SEPA credit whose reference names one of this account's own invoices.
 *
 * The everyday way an invoice gets paid: the bank details are printed on the
 * sheet and the payer writes the invoice number. Nothing else ties that money
 * to the document, so without this a direct transfer leaves the invoice looking
 * unpaid while the euro sits in the account.
 *
 * Only OUTGOING invoices of an org whose account is the credited Safe, only
 * ones not already settled, and only when exactly one invoice is named. See `orderNamesInvoice` for why a short number is
 * deliberately not matched at all.
 */
export async function attributeMoneriumOrderToInvoice(order: MoneriumOrderLike): Promise<void> {
  return store.tx(async () => {
    if ((order.kind ?? "issue") !== "issue") return;
    // A GBPe issue, or EURe minted on another chain, is not a euro paid into
    // this account. Absent fields (pure fixtures) pass; a real order carries both.
    if (order.chain && order.chain !== MONERIUM.chain) return;
    if (order.currency && order.currency.toLowerCase() !== "eur") return;
    if ((order.meta?.state ?? order.state) !== "processed") return;
    const address = String(order.address ?? "").toLowerCase();
    if (!address) return;
    // Only organisations whose account IS the credited Safe: a person's Safe
    // backs theirs, a company's own Safe is its one account. A member's
    // personal Safe receiving a payment that quotes the company's invoice
    // number is the member's money, and must not close the company's invoice.
    const holder = await moneyInHolder(address);
    const orgIds = holder.kind === "user" ? await orgsBackedBy(holder.user.id) : holder.kind === "account" ? new Set([holder.org.id]) : undefined;
    if (!orgIds) return;
    const invoices = await store.list("invoices");
    // One bank order pays one invoice: once it is on any invoice (by number or
    // a pay link), a re-seen order settles no other, whatever state that one is in.
    const ref = `monerium:${order.id}`;
    if (invoices.some((invoice) => (invoice.settlements ?? []).some((s) => settlementRef(s) === ref))) return;
    // Nor once it paid a pay link: a link without an invoice leaves no
    // settlement, and the invoice number beside its code is context.
    if (order.id && (await store.list("paymentRequests")).some((r) => r.payments.some((p) => p.orderId === order.id))) return;
    // Ambiguity is judged over every issued number, settled ones too: "INV-1"
    // and "INV/1" read alike, and a paid one must not hand its credit on.
    // A transfer quoting a replaced invoice's number pays its correction: the
    // customer may still have the first one. Each counted once.
    const named = [...new Map(invoices
      .filter((invoice) => invoice.direction === "outgoing" && orgIds.has(invoice.orgId) && invoice.state !== "DELETED" && orderNamesInvoice(order, invoice))
      .map((invoice) => liveInvoice(invoices, invoice)!)
      .map((invoice) => [invoice.id, invoice])).values()];
    if (named.length === 1) {
      if (named[0].state !== "PAID" && named[0].state !== "RECONCILED") await recordBankSettlement(named[0].id, order, "invoice-number");
    } else if (named.length > 1) {
      // One credit quoting several numbers cannot be split by guessing; leave it
      // for a person rather than book all of it against whichever came first.
      console.warn(
        `invoice attribution: Monerium order ${order.id} names ${named.length} invoices — left unattributed`,
      );
    }
  });
}

export async function attributeMoneriumOrder(order: any): Promise<PaymentRequest | undefined> {
  return store.tx(async () => {
    if (order?.kind !== "issue") return undefined;
    const address = String(order.address ?? "");
    const user = address ? await store.findUserByAddress(address) : undefined;
    // No person at the address: a company's own Safe collects for its links,
    // which carry its account (accountId; userId is only who made the link).
    const holder = user ? undefined : await moneyInHolder(address);
    const company = holder?.kind === "account" ? holder.account : undefined;
    const payee = user?.address ?? company?.address;
    if (!payee) return undefined;
    const requests = user ? await store.paymentRequestsForUser(user.id) : (await store.list("paymentRequests")).filter((r) => r.accountId === company!.id);
    for (const r of requests) {
      if (r.state !== "OPEN" && r.state !== "PAID") continue;
      // The poller re-sees every order: one already on this request writes
      // nothing, bar an invoice settlement a crash left unwritten.
      if (order.id && r.payments.some((p) => p.orderId === order.id)) {
        if (r.invoiceId) await recordBankSettlement(r.invoiceId, order, "payment-link");
        return r;
      }
      const payment = matchMoneriumOrder(order, r, payee);
      if (payment) {
        const saved = await record(r, payment);
        // A link raised for an invoice puts its bank credit on the invoice too,
        // the same way an attributed crypto deposit does.
        if (saved.invoiceId) await recordBankSettlement(saved.invoiceId, order, "payment-link");
        return saved;
      }
    }
    return undefined;
  });
}

/**
 * Housekeeping: expire what is past its date, book our own PAID SEPA
 * transfers that reference a code, and retry merchant notifications.
 */
export async function sweepPaymentRequests(now = new Date()): Promise<{ expired: number; matched: number }> {
  let expired = 0;
  let matched = 0;
  const open = (await store.list("paymentRequests")).filter((r) => r.state === "OPEN");
  for (const r of open) {
    if (Date.parse(r.expiresAt) <= now.getTime()) {
      // Only from OPEN: a payment recorded while this loop awaited keeps it PAID.
      if (await store.updatePaymentRequestFrom(r.id, ["OPEN"], { state: "EXPIRED" })) expired++;
      continue;
    }
    if (!r.methods.includes("bank")) continue;
    // A company link is paid into its account's IBAN, never its creator's.
    const iban = r.accountId ? (await companyLinkBank(r))?.iban : (await store.findUser(r.userId))?.iban;
    if (!iban) continue;
    for (const t of (await store.list("transfers"))) {
      if (!t.reference || t.state !== "PAID") continue;
      const payment = matchTransfer(t, r, iban);
      if (payment && !r.payments.some((p) => p.ref === payment.ref)) {
        await record((await store.findPaymentRequest(r.id))!, payment);
        matched++;
      }
    }
  }
  for (const r of (await store.list("paymentRequests"))) {
    // A merchant link's request is the checkout service's to settle.
    if (r.state === "PAID" && r.source.kind !== "app" && r.source.kind !== "api" && !r.source.resolvedAt && !r.source.linkId) {
      if ((r.source.resolveAttempts ?? 0) >= RESOLVE_MAX_ATTEMPTS) continue;
      // Back off after a failure: 1, 2, 4 … minutes from the last try.
      const tried = r.source.resolveTriedAt ? Date.parse(r.source.resolveTriedAt) : 0;
      if (now.getTime() < tried + RESOLVE_RETRY_BASE_MS * 2 ** Math.max(0, (r.source.resolveAttempts ?? 1) - 1)) continue;
      for (const hook of paidHooks) {
        try {
          await hook(r);
        } catch (e: any) {
          console.error(`pay-request: paid hook retry failed for ${r.id}: ${describeCause(e)}`);
        }
      }
    }
  }
  return { expired, matched };
}
