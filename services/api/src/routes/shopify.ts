/**
 * /api/shopify/* and /api/orgs/:orgId/shopify — Zold as a Shopify payments app.
 *
 * Shopify's "offsite" payments-app flow: the buyer picks Zold at checkout,
 * Shopify POSTs a payment session to us, we redirect to the pay page for a
 * payment request sized from the session, the buyer pays USDC there, and once
 * the deposit is attributed we call paymentSessionResolve on the store's
 * Payments Apps API. Shopify then marks the order paid and returns the URL the
 * buyer lands on.
 *
 * Two modes (SHOPIFY_MODE, config.ts), one router:
 *  - `payments-app` is the flow above. It needs Shopify's Payments Apps
 *    program approval before any store can install it, and we do not have it.
 *  - `custom-app` (default): the store offers a manual payment method named
 *    Zold, Shopify sends us orders/create, we open a payment request sized
 *    from the order, the buyer pays on the thank-you page (the checkout
 *    extension in shopify-app/ renders the request there) or from the pay
 *    link, and when the deposit is attributed we mark the order paid through
 *    the Admin API (orderMarkAsPaid) and record the details on a
 *    `zold.payment` metafield. The order exists before the money does.
 *
 * Status:
 *  - Both modes' request/response contracts, HMAC verification, request ->
 *    settle, and the refund/capture/void rejections follow Shopify's
 *    documented shapes and are tested against a stub (npm run shopify:test,
 *    npm run shopify:orders:test).
 *  - No real store has installed the app in either mode. The payments-app
 *    approval has not been started; the custom-app path needs one
 *    custom-distribution install on a real store.
 *  - Crypto only. A checkout needs an answer within the session's life and a
 *    SEPA transfer takes longer, so bank payment is not offered on a checkout
 *    request (ordinary links still offer it, and merchant links do with
 *    MERCHANT_LINK_BANK=1).
 *  - Sale only. `kind: authorization` (manual capture) is refused with a
 *    merchant-readable reason; a chain transfer from the buyer's own wallet
 *    cannot be held and captured.
 *  - A shop linked through the checkout service (merchant-links.ts) is the
 *    checkout's: its requests carry `source.linkId`, this file neither marks
 *    them paid nor lists them, and a shop is either linked or connected
 *    here, never both.
 *  - Refunds are manual. A refund session is acknowledged and then rejected
 *    with a merchant message; the merchant pays the buyer back from Zold (the
 *    buyer's address is on the deposit record). Don't auto-refund to the
 *    sending address: it may be an exchange hot wallet, not the customer.
 */
import { wrap } from "./util.js";
import express from "express";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { IS_PRODUCTION, PAYMENT_REQUESTS, PUBLIC_URL, RESOLVE_MAX_ATTEMPTS, SHOPIFY } from "../config.js";
import { cookieValue } from "../http/sessions.js";
import { store, type User } from "../store.js";
import { EncryptionUnavailableError } from "../crypto-at-rest.js";
import { dataEncryptionProblem } from "../config/data-keys.js";
import { SECRETS } from "../stored-secrets.js";
import { MAX_REQUEST_EUR, displayCode, effectiveState, normaliseCode, outstandingEur, type PaymentRequest } from "../payment-requests.js";
import { baseUrlFor, createPaymentRequest, ensureQuote, payerContext } from "./payment-requests.js";
import { publicPaymentRequest } from "../payment-requests.js";
import { requirePermission, resolveOrg, type SessionResolver } from "./org-context.js";
import { roleCan } from "../domain/roles.js";
import { isValidShopDomain, normaliseShop, verifyBodyHmac, verifyQueryHmac } from "../shopify/hmac.js";
import {
  authorizeUrl,
  captureSessionReject,
  exchangeCode,
  orderMarkAsPaid,
  orderSetPaymentMetafield,
  paymentSessionReject,
  paymentSessionResolve,
  paymentsAppConfigure,
  refundSessionReject,
  ShopifyApiError,
  voidSessionReject,
  webhookSubscriptionCreate,
  webhookSubscriptionDelete,
} from "../shopify/admin.js";
import type { ShopifyConnection } from "../shopify/types.js";
import { describeCause, redactedMessage } from "../http/log-cause.js";
import { mapSeq } from "../seq.js";

/**
 * A merchant-supplied URL we will put in an href or a 302, or nothing.
 *
 * Every one of these arrives from Shopify — `cancel_url` out of the session
 * body, `order_status_url` off the order, `redirectUrl` out of
 * paymentSessionResolve — and all three end up either as `href` on the payer's
 * page or as the target of a redirect from our own origin. An HMAC proves the
 * body came from the app's shared secret; it does not make the strings inside
 * it safe, and `javascript:` in an href is script execution on the page a
 * stranger opened to pay someone. index.html already applies this guard
 * (safeUrl) to the app's anchor links; the payer-facing path did not.
 *
 * https only (the same bar as safeUrl), and parseable. Anything
 * else is dropped rather than repaired:
 * the fallbacks at the two call sites (the pay page itself) are correct
 * destinations, so losing a malformed one costs the buyer nothing.
 */
export function externalHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  return u.protocol === "https:" ? u.toString() : undefined;
}

// ── Webhook deliveries ────────────────────────────────────────────────────
//
// Every store's webhooks are signed with the one app secret, and the shop
// header that picks the connection is not covered by the signature. A signed
// body is therefore bound to the first shop it arrived under, by Shopify's
// delivery id: the same id under another shop is refused, and a redelivery of
// one already handled is acknowledged without being processed again. The
// binding is in the store (store.shopifyDelivery), so it holds across a
// restart; Shopify retries for 48 hours and ids are kept 72.

/** Requests being opened right now, by shop and Shopify id: a concurrent
 *  delivery of the same order or session waits for the first one's request
 *  instead of opening a second. */
const opening = new Map<string, Promise<PaymentRequest>>();
export function openOnce(key: string, open: () => Promise<PaymentRequest>): Promise<PaymentRequest> {
  const running = opening.get(key);
  if (running) return running;
  const p = open().finally(() => opening.delete(key));
  opening.set(key, p);
  return p;
}

/** Pending installs: our nonce → who started it. In memory on purpose; an
 *  install that outlives a restart simply starts again. */
/** Pending installs carry the hash of a nonce whose cookie went to the
 *  browser that started the install. Only that browser can finish it: without
 *  this, a member of any org could start an install for a store they do not
 *  own and send the Shopify approval link to its admin, whose approval would
 *  then connect the store to the sender's org. */
type PendingInstall = { orgId: string; shop: string; payeeUserId: string; installerId: string; expiresAt: number; nonceHash: string };
const INSTALL_COOKIE = "zold_shopify_install";
const INSTALL_TTL_MS = 15 * 60_000;
const pendingInstalls = new Map<string, PendingInstall>();

const CONNECTED_ELSEWHERE = "this store is connected to a different organisation";
const LINKED_THROUGH_CHECKOUT = "this store is linked through the Zold checkout — disconnect it there first";

type InstallRefusal = { code: "SHOP_CONNECTED_ELSEWHERE" | "SHOP_LINKED_THROUGH_CHECKOUT" | "INSTALLER_NOT_ALLOWED"; error: string };

/** The reason this install may not write the shop's connection, or
 *  undefined when it may. A connection belongs to one org; only that org's
 *  flows rewrite it. The shop is the lookup key, as everywhere a
 *  merchant-side id is. A missing org refuses like a missing member. */
async function installRefusal(p: PendingInstall): Promise<InstallRefusal | undefined> {
  const existing = await store.findShopifyConnectionByShop(p.shop);
  if (existing && existing.orgId !== p.orgId) return { code: "SHOP_CONNECTED_ELSEWHERE", error: CONNECTED_ELSEWHERE };
  if ((await store.activeMerchantLinkForShop(p.shop))) return { code: "SHOP_LINKED_THROUGH_CHECKOUT", error: LINKED_THROUGH_CHECKOUT };
  const member = (await store.findOrganisation(p.orgId)) ? (await store.memberFor(p.orgId, p.installerId)) : undefined;
  if (!member || member.status !== "active" || !roleCan(member.role, "org.update")) {
    return { code: "INSTALLER_NOT_ALLOWED", error: "whoever started this install can no longer connect stores for the organisation — start again from the dashboard" };
  }
  return undefined;
}

export function shopifyAvailable(): { available: boolean; reason?: string } {
  if (!SHOPIFY.enabled) return { available: false, reason: "SHOPIFY_API_KEY / SHOPIFY_API_SECRET are not set — no Shopify app is registered for this deployment" };
  const keyProblem = dataEncryptionProblem();
  if (keyProblem) return { available: false, reason: `${keyProblem}, so a store's access token cannot be stored` };
  return { available: true };
}

function tokenOf(c: ShopifyConnection): string {
  return SECRETS.shopifyAccessToken.open(c.id, c.accessTokenEnc);
}

// ── Proof of the buyer, for the order routes ─────────────────────────────
//
// Order ids are per-store sequences, so (shop, order id) names an order to
// anyone who can count. Each order route therefore also takes something only
// the buyer holds:
//  - the confirmation email's link carries `b`, the order id signed with a
//    per-shop key that lives in the store's email template (Liquid
//    `hmac_sha256`);
//  - the thank-you page extension sends `t`, the checkout token Shopify gives
//    it, which the orders webhook delivered to us as `checkout_token`.

const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

function sameHex(a: string, b: string): boolean {
  return a.length === b.length && /^[0-9a-f]+$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** The shop's email-link key, created on first use. Throws when no
 *  encryption key is configured; `canSignPayLinks` says so first. */
async function orderLinkSecret(c: ShopifyConnection): Promise<string> {
  if (c.orderLinkSecretEnc) return SECRETS.shopifyOrderLinkSecret.open(c.id, c.orderLinkSecretEnc);
  // Created once: two first uses at once must not mint two keys, or the
  // email template of the one that lost would sign links nobody accepts.
  return store.tx(async () => {
    await store.lockKey(`shopify-connection:${c.id}`);
    const now = await store.findShopifyConnectionByShop(c.shop);
    // The shop reconnected meanwhile (maybe to another org): its key is not
    // this caller's to read.
    if (!now || now.id !== c.id) throw new Error("this Shopify connection was replaced; reload");
    if (now.orderLinkSecretEnc) return SECRETS.shopifyOrderLinkSecret.open(now.id, now.orderLinkSecretEnc);
    const secret = randomBytes(32).toString("hex");
    await store.updateShopifyConnection(c.id, { orderLinkSecretEnc: SECRETS.shopifyOrderLinkSecret.seal(c.id, secret) });
    return secret;
  });
}

/** A shop can be given a signed pay link when its key exists or can be made. */
const canSignPayLinks = (c: ShopifyConnection) => Boolean(c.orderLinkSecretEnc) || dataEncryptionProblem() === null;

/** What Liquid's `{{ id | hmac_sha256: key }}` renders: lower-case hex. */
const orderLinkProof = (secret: string, orderId: string) => createHmac("sha256", secret).update(orderId).digest("hex");

/** One template per connected store: the store's domain is written in, so
 *  the email needs only `{{ id }}` and the `hmac_sha256` filter from Liquid. */
async function payLinkTemplate(base: string, c: ShopifyConnection): Promise<string> {
  return `${base}/api/shopify/orders/${encodeURIComponent(c.shop)}/{{ id }}/pay?b={{ id | hmac_sha256: "${await orderLinkSecret(c)}" }}`;
}

/** Does `b` sign this order id under the shop's key? A shop that never had
 *  a key made has no valid link. */
async function emailLinkValid(c: ShopifyConnection | undefined, orderId: string, b: unknown): Promise<boolean> {
  if (!c?.orderLinkSecretEnc || typeof b !== "string") return false;
  return sameHex(b.toLowerCase(), orderLinkProof(await orderLinkSecret(c), orderId));
}

export async function publicConnection(c: ShopifyConnection) {
  const payee = await store.findUser(c.payeeUserId);
  return {
    id: c.id,
    shop: c.shop,
    payeeUserId: c.payeeUserId,
    payeeHandle: payee?.paymentPage?.handle,
    scope: c.scope,
    mode: c.mode ?? "payments-app",
    installedAt: c.installedAt,
    configuredAt: c.configuredAt,
    configureError: c.configureError,
    lastSessionAt: c.lastSessionAt,
    ready: Boolean(c.configuredAt),
  };
}

/** Whose payment page a store pays into: the org's EUR account's backing
 *  user when there is one, else the installer. Must have a payment page.
 *  The same rule for a merchant link (merchant-links.ts). */
export async function payeeFor(orgId: string, installerId: string): Promise<{ user?: User; reason?: string; missingPageOf?: string }> {
  const eurAccount = (await store.accountsOf(orgId)).find((a) => a.currency === "EUR" && a.backingUserId);
  const user = await store.findUser(eurAccount?.backingUserId ?? installerId);
  if (!user) return { reason: "no account to receive into" };
  if (!user.paymentPage?.handle || !user.paymentPage.depositAddress) {
    return {
      reason: `${user.id === installerId ? "you" : "the account backing this organisation's EUR account"} must claim a payment page first (Get paid → Your page in the app, or Settings → Payment page in Zold Business)`,
      missingPageOf: user.id,
    };
  }
  return { user };
}

/** For the Apps card: why Connect store would 409 now, and whether the page
 *  missing is the caller's own (then the card links to theirs). */
export async function payeeBlock(orgId: string, userId: string): Promise<{ payeeReason?: string; payeePageIsYours?: boolean }> {
  const p = await payeeFor(orgId, userId);
  return p.user ? {} : { payeeReason: p.reason, payeePageIsYours: p.missingPageOf === userId };
}

// One resolve per request at a time: a sweep and a buyer's return visit share
// it, so they cannot both spend the last attempt, and the buyer waits for it.
const resolving = new Map<string, Promise<void>>();

/** Tell Shopify a paid checkout request is paid. Idempotent; records the
 *  outcome on the request so the sweep can retry a failure. */
export async function resolveShopifyRequest(r: PaymentRequest): Promise<void> {
  const inFlight = resolving.get(r.id);
  if (inFlight) return inFlight;
  // Set before anything is awaited, so a second caller finds it.
  const run = (async () => resolveOnce((await store.findPaymentRequest(r.id)) ?? r))().finally(() => resolving.delete(r.id));
  resolving.set(r.id, run);
  return run;
}

async function resolveOnce(r: PaymentRequest): Promise<void> {
  // The checkout service marks a linked shop's order paid, with its own token.
  if (r.source.linkId) return;
  if (r.source.kind !== "shopify" || r.source.resolvedAt || r.state !== "PAID") return;
  if (!r.source.shop || (!r.source.sessionGid && !r.source.orderGid)) return;
  const connection = await store.findShopifyConnectionByShop(r.source.shop);
  if (!connection) {
    // Not an attempt: nothing was sent, and a reconnect should find the budget intact.
    const resolveError = "the store is no longer connected";
    if (r.source.resolveError !== resolveError) await store.updatePaymentRequest(r.id, { source: { ...r.source, resolveError } });
    return;
  }
  const attempts = (r.source.resolveAttempts ?? 0) + 1;
  try {
    if (r.source.orderGid) {
      // custom-app: the merchant's "Mark as paid", then the facts on the order.
      await orderMarkAsPaid(connection.shop, tokenOf(connection), r.source.orderGid);
      await store.updatePaymentRequest(r.id, {
        source: { ...r.source, resolvedAt: new Date().toISOString(), resolveAttempts: attempts, resolveError: undefined },
      });
      console.log(`shopify: marked order ${r.source.orderName ?? r.source.orderGid} paid at ${connection.shop} (${r.id})`);
      const facts = {
        code: displayCode(r.code),
        amountEur: r.amountEur,
        payments: r.payments.map((p) => ({ method: p.method, amountEur: p.amountEur, amountUsdc: p.amountUsdc, txHash: p.txHash, at: p.at })),
        paidAt: r.paidAt,
      };
      orderSetPaymentMetafield(connection.shop, tokenOf(connection), r.source.orderGid, facts).catch((err) =>
        console.error(`shopify: order marked paid but the zold.payment metafield was refused at ${connection.shop}: ${describeCause(err)}`),
      );
      return;
    }
    const result = await paymentSessionResolve(connection.shop, tokenOf(connection), r.source.sessionGid!);
    await store.updatePaymentRequest(r.id, {
      source: { ...r.source, resolvedAt: new Date().toISOString(), resolveAttempts: attempts, resolveError: undefined, ...(externalHttpUrl(result.redirectUrl) ? { returnUrl: externalHttpUrl(result.redirectUrl)! } : {}) },
    });
    console.log(`shopify: resolved session for ${r.id} at ${connection.shop}`);
  } catch (err: any) {
    const resolveError = redactedMessage(err).slice(0, 300);
    await store.updatePaymentRequest(r.id, { source: { ...r.source, resolveAttempts: attempts, resolveError, resolveTriedAt: new Date().toISOString() } });
    // The sweep stops here; the row keeps the error for the dashboard, and this line is the alert.
    if (attempts === RESOLVE_MAX_ATTEMPTS) {
      console.error(`shopify: gave up telling ${connection.shop} that ${r.id} is paid after ${attempts} attempts: ${resolveError}`);
    }
    throw err;
  }
}

/** The org's dashboard row for a Shopify request: core's own and a merchant
 *  link's are listed with the same fields. */
export function shopifyRequestRow(r: PaymentRequest, base: string) {
  return {
    id: r.id,
    code: displayCode(r.code),
    url: `${base}/pay/${encodeURIComponent(r.handle)}/${displayCode(r.code)}`,
    shop: r.source.shop,
    sessionId: r.source.externalId,
    orderName: r.source.orderName,
    orderGid: r.source.orderGid,
    amountEur: r.amountEur,
    state: effectiveState(r),
    test: r.test,
    payments: r.payments,
    resolvedAt: r.source.resolvedAt,
    resolveError: r.source.resolveError,
    createdAt: r.createdAt,
    paidAt: r.paidAt,
  };
}

/** Shopify requests matching `keep`, newest first, at most 100. */
export async function newestShopifyRequests(keep: (r: PaymentRequest) => boolean): Promise<PaymentRequest[]> {
  return (await store.list("paymentRequests"))
    .filter((r) => r.source.kind === "shopify" && keep(r))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 100);
}

export function createShopifyRouter(requireSession: SessionResolver): express.Router {
  const router = express.Router();

  // ── Merchant side: connect a store to an organisation ─────────────────

  router.get(
    "/orgs/:orgId/shopify",
    wrap(async (req, res) => {
      const ctx = await resolveOrg(req, res, requireSession);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "org.read")) return;
      // Carries payment codes, and for a member who may change the org each
      // store's email-link key.
      res.setHeader("cache-control", "no-store");
      const manage = roleCan(ctx.member.role, "org.update");
      const connections = await store.shopifyConnectionsForOrg(ctx.org.id);
      const shops = new Set(connections.map((c) => c.shop));
      const base = baseUrlFor(req);
      // A linked shop's requests are listed by the merchant-links route.
      const requests = (await newestShopifyRequests((r) => !r.source.linkId && Boolean(r.source.shop && shops.has(r.source.shop))))
        .map((r) => shopifyRequestRow(r, base));
      res.json({
        ...shopifyAvailable(),
        mode: SHOPIFY.mode,
        scopes: SHOPIFY.scopes,
        manualGateway: SHOPIFY.manualGateway,
        orderTtlHours: Math.round(SHOPIFY.orderTtlMs / 3_600_000),
        canManage: manage,
        // Why Connect store would 409 now, said before anyone types a shop.
        ...(manage ? (await payeeBlock(ctx.org.id, ctx.userId)) : {}),
        endpoints: SHOPIFY.mode === "payments-app"
          ? {
              payment: `${base}/api/shopify/payment`,
              refund: `${base}/api/shopify/refund`,
              capture: `${base}/api/shopify/capture`,
              void: `${base}/api/shopify/void`,
              redirect: `${base}/api/shopify/callback`,
            }
          : {
              redirect: `${base}/api/shopify/callback`,
              webhook: `${base}/api/shopify/webhooks/orders`,
            },
        // custom-app: each store's Liquid for its order-confirmation email,
        // a link to the order's pay page signed with that store's key.
        connections: await mapSeq(connections, async (c) => store.tx(async () => ({
          ...(await publicConnection(c)),
          ...(manage && c.mode === "custom-app" && canSignPayLinks(c) ? { payLinkTemplate: await payLinkTemplate(base, c) } : {}),
        }))),
        requests,
      });
    }),
  );

  router.post(
    "/orgs/:orgId/shopify/install",
    wrap(async (req, res) => {
      const ctx = await resolveOrg(req, res, requireSession);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "org.update")) return;
      const avail = shopifyAvailable();
      if (!avail.available) return res.status(503).json({ error: avail.reason, unavailable: true });
      const shop = normaliseShop(String(req.body?.shop ?? ""));
      if (!isValidShopDomain(shop)) {
        return res.status(400).json({ error: "shop must be the store's myshopify.com domain, e.g. my-store.myshopify.com" });
      }
      const existing = await store.findShopifyConnectionByShop(shop);
      if (existing && existing.orgId !== ctx.org.id) {
        return res.status(409).json({ error: CONNECTED_ELSEWHERE, code: "SHOP_CONNECTED_ELSEWHERE" });
      }
      if ((await store.activeMerchantLinkForShop(shop))) {
        return res.status(409).json({ error: LINKED_THROUGH_CHECKOUT, code: "SHOP_LINKED_THROUGH_CHECKOUT" });
      }
      const payee = await payeeFor(ctx.org.id, ctx.userId);
      if (!payee.user) return res.status(409).json({ error: payee.reason });
      const state = randomBytes(24).toString("base64url");
      const nonce = randomBytes(24).toString("base64url");
      for (const [k, v] of pendingInstalls) if (v.expiresAt < Date.now()) pendingInstalls.delete(k);
      pendingInstalls.set(state, { orgId: ctx.org.id, shop, payeeUserId: payee.user.id, installerId: ctx.userId, expiresAt: Date.now() + INSTALL_TTL_MS, nonceHash: sha256Hex(nonce) });
      res.setHeader(
        "set-cookie",
        `${INSTALL_COOKIE}=${nonce}; Path=/api/shopify/callback; Max-Age=${INSTALL_TTL_MS / 1000}; HttpOnly; SameSite=Lax` +
          (IS_PRODUCTION || PUBLIC_URL.startsWith("https://") ? "; Secure" : ""),
      );
      const redirectUri = `${baseUrlFor(req)}/api/shopify/callback`;
      res.json({ shop, authorizeUrl: authorizeUrl(shop, redirectUri, state), payeeHandle: payee.user.paymentPage!.handle });
    }),
  );

  router.get(
    "/shopify/callback",
    wrap(async (req, res) => {
      const base = baseUrlFor(req);
      const back = (params: Record<string, string>) => res.redirect(`${base}/business?${new URLSearchParams({ view: "shopify", ...params })}`);
      const q = req.query as Record<string, unknown>;
      if (!SHOPIFY.enabled) return back({ error: "Shopify is not configured on this deployment", code: "NOT_SET_UP" });
      if (!verifyQueryHmac(q, SHOPIFY.apiSecret)) return back({ error: "the install callback did not verify — try connecting again" });
      const shop = normaliseShop(String(q.shop ?? ""));
      const pending = pendingInstalls.get(String(q.state ?? ""));
      if (!pending || pending.expiresAt < Date.now() || pending.shop !== shop || !isValidShopDomain(shop)) {
        return back({ error: "this install was not started from Zold, or it has expired — start again from the dashboard" });
      }
      const nonce = cookieValue(req, INSTALL_COOKIE);
      if (!nonce || !sameHex(sha256Hex(nonce), pending.nonceHash)) {
        // Not the browser that started it. That browser's install stays
        // pending; this one learns nothing about it and connects nothing.
        console.error(`shopify: install callback for ${shop} came back to a browser that did not start it; refused`);
        return back({ error: "finish connecting the store in the browser where you started it, from the Zold dashboard", code: "INSTALL_OTHER_BROWSER" });
      }
      pendingInstalls.delete(String(q.state));
      res.append("set-cookie", `${INSTALL_COOKIE}=; Path=/api/shopify/callback; Max-Age=0; HttpOnly; SameSite=Lax`);
      const refuse = (refusal: InstallRefusal) => {
        console.error(`shopify: install callback for ${shop} refused (${refusal.code}): org ${pending.orgId}, installer ${pending.installerId}`);
        return back({ error: refusal.error, code: refusal.code });
      };
      // The install route's checks held when the install started, up to 15
      // minutes ago. Ask again before fetching a token, and once more after
      // the exchange (another callback may have connected the shop meanwhile)
      // with no await between that check and the write.
      const refusedEarly = await installRefusal(pending);
      if (refusedEarly) return refuse(refusedEarly);
      let token: { accessToken: string; scope: string };
      try {
        token = await exchangeCode(shop, String(q.code ?? ""));
      } catch (err: any) {
        return back({ error: `Shopify refused the install: ${redactedMessage(err).slice(0, 160)}` });
      }
      // The row id is part of the AAD, so it is fixed before sealing. The
      // shop is read, checked again and written in one transaction.
      const written = await store.tx(async () => {
        // The org's row held: the installer's membership and role change only
        // under the same lock, so installRefusal holds until the write.
        await store.lockOrganisation(pending.orgId);
        const existing = await store.findShopifyConnectionByShop(shop);
        const connectionId = existing?.id ?? randomUUID();
        let enc: string;
        try {
          enc = SECRETS.shopifyAccessToken.seal(connectionId, token.accessToken);
        } catch (err) {
          if (err instanceof EncryptionUnavailableError) return { answered: back({ error: err.message, code: "NOT_SET_UP" }) };
          throw err;
        }
        const refusedLate = await installRefusal(pending);
        if (refusedLate) return { answered: refuse(refusedLate) };
        const now = new Date().toISOString();
        return { existing, connection: existing
          ? (await store.updateShopifyConnection(existing.id, { accessTokenEnc: enc, scope: token.scope, mode: SHOPIFY.mode, payeeUserId: pending.payeeUserId, installedByUserId: pending.installerId, installedAt: now, configuredAt: undefined, configureError: undefined }))
          : (await store.addShopifyConnection({
              id: connectionId,
              orgId: pending.orgId,
              shop,
              payeeUserId: pending.payeeUserId,
              accessTokenEnc: enc,
              scope: token.scope,
              mode: SHOPIFY.mode,
              installedByUserId: pending.installerId,
              installedAt: now,
              updatedAt: now,
            })) };
      });
      if ("answered" in written) return written.answered;
      const { existing, connection } = written;
      const payee = await store.findUser(pending.payeeUserId);
      try {
        if (SHOPIFY.mode === "payments-app") {
          await paymentsAppConfigure(shop, token.accessToken, payee?.paymentPage?.handle ?? pending.orgId, true);
          await store.updateShopifyConnection(connection.id, { configuredAt: new Date().toISOString(), configureError: undefined });
        } else {
          // custom-app: the store must tell us about new orders. Subscribing
          // here keeps the API self-contained; the app TOML can declare the
          // same subscription and a duplicate delivery is harmless (the order
          // gid is the idempotency key).
          const created = await webhookSubscriptionCreate(shop, token.accessToken, "ORDERS_CREATE", `${base}/api/shopify/webhooks/orders`);
          await webhookSubscriptionCreate(shop, token.accessToken, "ORDERS_CANCELLED", `${base}/api/shopify/webhooks/orders`).catch((err) =>
            console.error(`shopify: orders/cancelled subscription refused at ${shop}: ${describeCause(err)}`),
          );
          // "already been taken" returns no id; the one we stored last time
          // is still the live subscription, so keep it.
          await store.updateShopifyConnection(connection.id, { configuredAt: new Date().toISOString(), configureError: undefined, webhookSubscriptionId: created.id ?? existing?.webhookSubscriptionId });
        }
      } catch (err: any) {
        await store.updateShopifyConnection(connection.id, { configureError: redactedMessage(err).slice(0, 300) });
      }
      back({ shop });
    }),
  );

  router.delete(
    "/orgs/:orgId/shopify/:id",
    wrap(async (req, res) => {
      const ctx = await resolveOrg(req, res, requireSession);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "org.update")) return;
      const c = (await store.shopifyConnectionsForOrg(ctx.org.id)).find((x) => x.id === req.params.id);
      if (!c) return res.status(404).json({ error: "no such connection" });
      // Best effort: tell the store the method is gone. A failure here does
      // not keep the connection — the merchant asked to disconnect.
      try {
        if ((c.mode ?? "payments-app") === "payments-app") {
          await paymentsAppConfigure(c.shop, tokenOf(c), undefined, false);
        } else if (c.webhookSubscriptionId) {
          await webhookSubscriptionDelete(c.shop, tokenOf(c), c.webhookSubscriptionId);
        }
      } catch (err) {
        // The token may already be revoked; disconnecting is still right. A
        // token we could not decrypt is logged, since Shopify was not told.
        console.warn(`shopify: disconnect of ${c.shop} could not reach the store: ${describeCause(err)}`);
      }
      await store.removeShopifyConnection(c.id);
      res.json({ ok: true });
    }),
  );

  // ── Shopify side: session webhooks, HMAC-signed ────────────────────────

  /** Authenticate a request from Shopify and find the store it is about. */
  const fromShopify = async (req: express.Request, res: express.Response): Promise<ShopifyConnection | undefined> => {
    if (!SHOPIFY.enabled) {
      res.status(503).json({ error: "Shopify is not configured on this deployment" });
      return undefined;
    }
    if (!verifyBodyHmac((req as any).rawBody, req.header("shopify-hmac-sha256"), SHOPIFY.apiSecret)) {
      res.status(401).json({ error: "signature did not verify" });
      return undefined;
    }
    const shop = normaliseShop(req.header("shopify-shop-domain") ?? "");
    const c = shop ? (await store.findShopifyConnectionByShop(shop)) : undefined;
    if (!c) {
      res.status(404).json({ error: "this store is not connected to Zold" });
      return undefined;
    }
    return c;
  };

  router.post(
    "/shopify/payment",
    wrap(async (req, res) => {
      const c = await fromShopify(req, res);
      if (!c) return;
      const b = req.body ?? {};
      const sessionId = String(b.id ?? "");
      const gid = String(b.gid ?? "");
      if (!sessionId || !gid) return res.status(400).json({ error: "id and gid are required" });
      const base = baseUrlFor(req);
      const pageUrl = (r: PaymentRequest) => `${base}/pay/${encodeURIComponent(r.handle)}/${displayCode(r.code)}`;
      // Shopify retries; the same session must get the same page.
      const existing = await store.findPaymentRequestBySource("shopify", sessionId, c.shop);
      if (existing) return res.status(201).json({ redirect_url: pageUrl(existing) });
      const inFlight = opening.get(`${c.shop}|${sessionId}`);
      if (inFlight) return res.status(201).json({ redirect_url: pageUrl(await inFlight) });
      if (String(b.currency ?? "").toUpperCase() !== "EUR") {
        return res.status(422).json({ error: `Zold settles in EUR; this store presented ${b.currency}. Restrict the payment method to EUR in the store's payment settings.` });
      }
      const amount = Number(b.amount);
      if (!(amount > 0) || amount > MAX_REQUEST_EUR) return res.status(400).json({ error: "amount must be positive and at most €1,000,000" });
      if (String(b.kind ?? "sale") !== "sale") {
        // Manual capture asks for a hold we cannot place on a wallet transfer.
        // Tell the merchant in their admin, then decline the session.
        paymentSessionReject(c.shop, tokenOf(c), gid, "PROCESSING_ERROR",
          "Zold takes immediate payment only. Switch this payment method to automatic capture.").catch(() => {});
        return res.status(422).json({ error: "only kind=sale is supported" });
      }
      const payee = await store.findUser(c.payeeUserId);
      if (!payee?.paymentPage?.handle) return res.status(409).json({ error: "the receiving account has no payment page" });
      const r = await openOnce(`${c.shop}|${sessionId}`, () => createPaymentRequest(
        payee,
        {
          amountEur: Math.round(amount * 100) / 100,
          description: `Order at ${c.shop}`,
          methods: ["crypto"],
          expiresAt: new Date(Date.now() + PAYMENT_REQUESTS.checkoutTtlMs).toISOString(),
          ...(b.test === true ? { test: true } : {}),
        },
        {
          kind: "shopify",
          externalId: sessionId,
          shop: c.shop,
          sessionGid: gid,
          sessionKind: String(b.kind ?? "sale"),
          ...(externalHttpUrl(b.payment_method?.data?.cancel_url) ? { cancelUrl: externalHttpUrl(b.payment_method?.data?.cancel_url)! } : {}),
        },
        c.orgId,
      ));
      await store.updateShopifyConnection(c.id, { lastSessionAt: new Date().toISOString() });
      res.status(201).json({ redirect_url: pageUrl(r) });
    }),
  );

  const ackThenReject = (
    reject: (shop: string, token: string, gid: string, msg: string) => Promise<void>,
    message: string,
  ) =>
    wrap(async (req, res) => {
      const c = await fromShopify(req, res);
      if (!c) return;
      const gid = String(req.body?.gid ?? "");
      if (!gid) return res.status(400).json({ error: "gid is required" });
      // Shopify wants a 201 first and the verdict by mutation afterwards.
      res.status(201).json({});
      reject(c.shop, tokenOf(c), gid, message).catch((err) =>
        console.error(`shopify: could not reject session ${gid} at ${c.shop}: ${describeCause(err)}`),
      );
    });

  router.post("/shopify/refund", ackThenReject(refundSessionReject,
    "Zold does not refund automatically: crypto payments come from an address that may not be the buyer's own wallet. Refund the buyer from your Zold account and record it on the order."));
  router.post("/shopify/capture", ackThenReject(captureSessionReject,
    "Zold takes immediate payment only; there is nothing to capture. Switch this payment method to automatic capture."));
  router.post("/shopify/void", ackThenReject(voidSessionReject,
    "Zold takes immediate payment only; there is no authorization to void."));

  // ── Shopify side, custom-app mode: order webhooks ─────────────────────

  /**
   * orders/create and orders/cancelled. A webhook must be answered 200 fast
   * and always — Shopify retries a failure for two days and then drops the
   * subscription, so an order we do not want is acknowledged and ignored,
   * never refused. Only a PENDING order paid by the Zold manual method
   * becomes a request; the order gid is the idempotency key.
   */
  router.post(
    "/shopify/webhooks/orders",
    wrap(async (req, res) => {
      const c = await fromShopify(req, res);
      if (!c) return;
      const deliveryId = String(req.header("x-shopify-webhook-id") ?? "").trim();
      if (!deliveryId || deliveryId.length > 200) return res.status(400).json({ error: "X-Shopify-Webhook-Id is required" });
      // The stored row: this delivery, or the one recorded first under its id.
      const seen = await store.recordShopifyDelivery({ id: deliveryId, shop: c.shop, at: new Date().toISOString(), handled: false });
      if (seen.shop !== c.shop) {
        return res.status(401).json({ error: "this delivery was signed for another store" });
      }
      if (seen.handled) return res.status(200).json({ ok: true, duplicate: true });
      // Handled once it has been answered without a server error; a failed one
      // is processed again on Shopify's retry.
      res.once("finish", () => {
        if (res.statusCode >= 500) return;
        // Not marked is processed again on Shopify's retry; an unhandled rejection would exit the API.
        store.markShopifyDeliveryHandled(deliveryId).catch((e) => console.error(`shopify: delivery ${deliveryId} not marked handled: ${describeCause(e)}`));
      });
      const topic = String(req.header("x-shopify-topic") ?? "");
      const o = req.body ?? {};
      const orderGid = String(o.admin_graphql_api_id ?? (o.id ? `gid://shopify/Order/${o.id}` : ""));
      if (!orderGid) return res.status(400).json({ error: "the order has no id" });
      const existing = await store.findPaymentRequestBySource("shopify", orderGid, c.shop);
      if (topic === "orders/cancelled") {
        // Open, unexpired and unpaid on the stored row (rules.ts cancelUnpaidOnRow).
        if (existing) await store.cancelUnpaidPaymentRequest(existing.id);
        return res.status(200).json({ ok: true, cancelled: Boolean(existing) });
      }
      if (topic !== "orders/create") return res.status(200).json({ ok: true, ignored: topic });
      if (existing) return res.status(200).json({ ok: true, code: displayCode(existing.code) });
      const inFlight = opening.get(`${c.shop}|${orderGid}`);
      if (inFlight) return res.status(200).json({ ok: true, code: displayCode((await inFlight).code) });
      const gateways: string[] = Array.isArray(o.payment_gateway_names) ? o.payment_gateway_names.map((g: unknown) => String(g).toLowerCase()) : [];
      const ours = gateways.some((g) => g.includes(SHOPIFY.manualGateway));
      if (!ours) return res.status(200).json({ ok: true, ignored: "not a Zold order" });
      if (String(o.financial_status ?? "") !== "pending") return res.status(200).json({ ok: true, ignored: `financial_status ${o.financial_status}` });
      if (String(o.currency ?? "").toUpperCase() !== "EUR") {
        console.error(`shopify: order ${o.name} at ${c.shop} is in ${o.currency}; Zold settles EUR only, nothing opened`);
        return res.status(200).json({ ok: true, ignored: `currency ${o.currency}` });
      }
      const amount = Number(o.total_price);
      if (!(amount > 0) || amount > MAX_REQUEST_EUR) return res.status(200).json({ ok: true, ignored: "amount" });
      const payee = await store.findUser(c.payeeUserId);
      if (!payee?.paymentPage?.handle) {
        console.error(`shopify: order ${o.name} at ${c.shop}: the receiving account has no payment page`);
        return res.status(200).json({ ok: true, ignored: "no payment page" });
      }
      const orderName = typeof o.name === "string" ? o.name : undefined;
      const r = await openOnce(`${c.shop}|${orderGid}`, () => createPaymentRequest(
        payee,
        {
          amountEur: Math.round(amount * 100) / 100,
          description: `Order ${orderName ?? ""} at ${c.shop}`.replace(/\s+/g, " "),
          methods: ["crypto"],
          expiresAt: new Date(Date.now() + SHOPIFY.orderTtlMs).toISOString(),
          ...(o.test === true ? { test: true } : {}),
        },
        {
          kind: "shopify",
          externalId: orderGid,
          shop: c.shop,
          orderGid,
          ...(orderName ? { orderName } : {}),
          ...(typeof o.checkout_token === "string" && o.checkout_token ? { checkoutTokenHash: sha256Hex(o.checkout_token) } : {}),
          ...(externalHttpUrl(o.order_status_url) ? { orderStatusUrl: externalHttpUrl(o.order_status_url)!, returnUrl: externalHttpUrl(o.order_status_url)! } : {}),
        },
        c.orgId,
      ));
      await store.updateShopifyConnection(c.id, { lastSessionAt: new Date().toISOString() });
      res.status(200).json({ ok: true, code: displayCode(r.code) });
    }),
  );

  // ── Buyer side, custom-app mode: the order's request by order id ──────

  const orderGidOf = (raw: string) => {
    const s = String(raw ?? "").trim();
    if (/^\d+$/.test(s)) return `gid://shopify/Order/${s}`;
    if (/^gid:\/\/shopify\/Order\/\d+$/.test(s)) return s;
    return undefined;
  };

  /** The order's request, its shop and its numeric id, or nothing. */
  const orderRef = async (shopRaw: string, orderRaw: string) => {
    const shop = normaliseShop(shopRaw);
    const gid = orderGidOf(orderRaw);
    if (!isValidShopDomain(shop) || !gid) return undefined;
    // The shop in the URL is part of the key: order ids are per-store
    // sequences, so the same number names a different order at every store.
    // A linked shop's orders are read through the checkout service, not here.
    const found = await store.findPaymentRequestBySource("shopify", gid, shop);
    return { shop, orderId: gid.split("/").pop()!, request: found && !found.source.linkId ? found : undefined };
  };

  /**
   * What the thank-you page extension polls, with `?t=<checkout token>`. It
   * runs in Shopify's checkout sandbox, so the answer is CORS-open; it is the
   * allowlisted public projection the pay page renders (no IBAN, no name, no
   * email on a crypto-only request, no transaction hash) plus the pay page's
   * URL.
   *
   * Without the order's checkout token the answer is the same 404 `pending`
   * whether the order exists or not, so counting order ids learns nothing.
   * With it, a 404 `pending` is the normal first seconds before the webhook.
   */
  router.get(
    "/shopify/orders/:shop/:orderId",
    wrap(async (req, res) => {
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-robots-tag", "noindex, nofollow");
      const r = (await orderRef(String(req.params.shop), String(req.params.orderId)))?.request;
      const user = r ? (await store.findUser(r.userId)) : undefined;
      const t = typeof req.query.t === "string" ? req.query.t : "";
      const proven = Boolean(r?.source.checkoutTokenHash && t && sameHex(sha256Hex(t), r.source.checkoutTokenHash));
      if (!r || !user || !proven) return res.status(404).json({ error: "no payment request for this order yet", pending: true });
      const { request, quote } = await ensureQuote(r, outstandingEur(r));
      const { code: _code, returnUrl: _ret, cancelUrl: _cancel, payments, ...payer } =
        publicPaymentRequest(request, user, await payerContext(req, request, user, quote));
      res.json({
        ...payer,
        // The extension shows the state, not the payer's transaction: a tx
        // hash ties the buyer's wallet to this order for anyone polling it.
        payments: payments.map(({ txHash: _tx, ...p }) => p),
        pageUrl: `${baseUrlFor(req)}/pay/${encodeURIComponent(r.handle)}/${displayCode(r.code)}`,
        ...(r.source.orderName ? { orderName: r.source.orderName } : {}),
      });
    }),
  );

  /**
   * The order-confirmation email's link, `?b=` signed by the store's
   * template. Without a valid signature the page is the same whether the
   * order exists or not, and names nothing about it.
   */
  router.get(
    "/shopify/orders/:shop/:orderId/pay",
    wrap(async (req, res) => {
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-robots-tag", "noindex, nofollow");
      const ref = await orderRef(String(req.params.shop), String(req.params.orderId));
      if (!ref || !(await emailLinkValid(await store.findShopifyConnectionByShop(ref.shop), ref.orderId, req.query.b))) {
        return res.status(403).type("text/plain").send("This link does not open a payment. Use the link in your order confirmation email, or the payment block on the store's thank-you page.");
      }
      if (!ref.request) return res.status(404).type("text/plain").send("The payment for this order is not ready yet. Try again in a minute.");
      res.redirect(`${baseUrlFor(req)}/pay/${encodeURIComponent(ref.request.handle)}/${displayCode(ref.request.code)}`);
    }),
  );

  // ── Buyer side: back to the store ──────────────────────────────────────

  const requestFromCode = async (raw: string) => {
    const code = normaliseCode(raw);
    const r = await store.findPaymentRequestByCode(code);
    return r?.source.kind === "shopify" ? r : undefined;
  };

  router.get(
    "/shopify/return/:code",
    wrap(async (req, res) => {
      const r = await requestFromCode(String(req.params.code ?? ""));
      const base = baseUrlFor(req);
      if (!r) return res.status(404).send("no such checkout");
      const page = `${base}/pay/${encodeURIComponent(r.handle)}/${displayCode(r.code)}`;
      if (r.state !== "PAID") return res.redirect(page);
      // A linked shop: the checkout marks the order paid; the buyer goes to
      // the order's status page.
      if (r.source.linkId) return res.redirect(externalHttpUrl(r.source.orderStatusUrl) ?? page);
      let fresh = (await store.findPaymentRequest(r.id))!;
      if (!fresh.source.resolvedAt) {
        try {
          await resolveShopifyRequest(fresh);
        } catch {
          /* recorded on the request; the page explains */
        }
        fresh = (await store.findPaymentRequest(r.id))!;
      }
      res.redirect(externalHttpUrl(fresh.source.returnUrl) ?? `${page}?notice=store-pending`);
    }),
  );

  router.get(
    "/shopify/cancel/:code",
    wrap(async (req, res) => {
      const r = await requestFromCode(String(req.params.code ?? ""));
      const base = baseUrlFor(req);
      if (!r) return res.status(404).send("no such checkout");
      // A GET that anyone holding the code can follow — and the code travels
      // in the pay-page URL the order lookup hands out — must not change
      // state. The request stays OPEN until its checkout window runs out;
      // Shopify's own cancel is what abandons the session.
      res.redirect(externalHttpUrl(r.source.cancelUrl) ?? `${base}/pay/${encodeURIComponent(r.handle)}/${displayCode(r.code)}`);
    }),
  );

  return router;
}

export { ShopifyApiError };
