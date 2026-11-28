/**
 * Shopify CUSTOM-APP mode — the path that needs no Payments Apps approval:
 * install subscribes the orders webhook, an orders/create for a pending
 * order paid by the Zold manual method opens a payment request, the buyer's
 * thank-you page extension polls the order lookup, and the attributed deposit
 * presses "Mark as paid" on the order through the Admin API. Stub Shopify,
 * no chain, no network.
 *
 * WHAT THIS EXISTS TO CATCH: a webhook must be acknowledged even when we
 * ignore the order (Shopify drops a subscription that keeps failing); only
 * OUR pending EUR orders may open a request; a redelivery must open nothing;
 * the lookup must be CORS-open, carry no PII, and answer only the holder of
 * the order's checkout token; the email link must redirect only with the
 * store's signature, since order ids are sequential; the mark-as-paid must reach
 * the store exactly once, with a retry when the store refused; and a shop
 * name in the URL must not be able to show another store's order.
 *
 * Run: npm run shopify:orders:test
 */
import "./_test-env.js";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rmSync } from "node:fs";
import express from "express";

process.env.TRANSF_CHAIN_ID = "31337";
process.env.TRANSF_DB_PATH = path.join(os.tmpdir(), `zold-shopify-orders-test-${process.pid}.json`);
process.env.TRANSF_RATES_FIXED = JSON.stringify({ USD: 1.1379, INR: 109.87, KES: 147.53 });
process.env.SHOPIFY_API_KEY = "zold-app-key";
process.env.SHOPIFY_API_SECRET = "shpss_test_secret";
process.env.SHOPIFY_MODE = "custom-app";
process.env.MONERIUM_TOKEN_ENCRYPTION_KEY = "test-encryption-key";
process.env.TRANSF_PUBLIC_URL = "";

const SHOP = "keycard-demo.myshopify.com";
const TOKEN = "shpat_test_offline_token";
const calls: { op: string; vars: any; shop: string; endpoint: string }[] = [];
let failNextMarkPaid = false;
let releaseExchange = () => {};
let heldExchange = Promise.resolve();
/** Shops whose OAuth code was exchanged for a token, in order. */
const exchanges: string[] = [];

const stub: Server = createServer((req, res) => {
  const [, shop, ...rest] = (req.url ?? "").split("?")[0].split("/");
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const send = (code: number, payload: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
    const p = rest.join("/");
    if (p === "admin/oauth/access_token") {
      const b = JSON.parse(body || "{}");
      if (b.client_id !== "zold-app-key" || b.client_secret !== "shpss_test_secret" || !["good-code", "held-code"].includes(b.code)) return send(400, { error: "invalid_request" });
      exchanges.push(shop);
      // `held-code` answers only once the test releases it, to interleave callbacks.
      if (b.code === "held-code") return void heldExchange.then(() => send(200, { access_token: TOKEN, scope: "read_orders,write_orders" }));
      return send(200, { access_token: TOKEN, scope: "read_orders,write_orders" });
    }
    if (p.startsWith("admin/api/") && p.endsWith("graphql.json")) {
      if (req.headers["x-shopify-access-token"] !== TOKEN) return send(401, { errors: "[API] Invalid API key or access token" });
      const b = JSON.parse(body || "{}");
      const op = /mutation \w+\(.*?\)\s*\{\s*(\w+)/s.exec(b.query)?.[1] ?? "?";
      calls.push({ op, vars: b.variables, shop, endpoint: "admin" });
      if (op === "webhookSubscriptionCreate") {
        const dup = calls.filter((c) => c.op === op && c.shop === shop && c.vars.topic === b.variables.topic).length > 1;
        if (dup) return send(200, { data: { webhookSubscriptionCreate: { webhookSubscription: null, userErrors: [{ field: ["webhookSubscription", "callbackUrl"], message: "Address for this topic has already been taken" }] } } });
        return send(200, { data: { webhookSubscriptionCreate: { webhookSubscription: { id: `gid://shopify/WebhookSubscription/${b.variables.topic}` }, userErrors: [] } } });
      }
      if (op === "webhookSubscriptionDelete") return send(200, { data: { webhookSubscriptionDelete: { deletedWebhookSubscriptionId: b.variables.id, userErrors: [] } } });
      if (op === "orderMarkAsPaid") {
        if (failNextMarkPaid) { failNextMarkPaid = false; return send(200, { data: { orderMarkAsPaid: { order: null, userErrors: [{ field: ["input", "id"], message: "Order cannot be marked as paid" } ] } } }); }
        return send(200, { data: { orderMarkAsPaid: { order: { id: b.variables.input.id, displayFinancialStatus: "PAID" }, userErrors: [] } } });
      }
      if (op === "metafieldsSet") return send(200, { data: { metafieldsSet: { metafields: [{ id: "gid://shopify/Metafield/1" }], userErrors: [] } } });
      return send(200, { data: {}, errors: [{ message: `stub: unknown op ${op}` }] });
    }
    if (p.startsWith("payments_apps/")) {
      calls.push({ op: "PAYMENTS_APPS_ENDPOINT", vars: {}, shop, endpoint: "payments_apps" });
      return send(404, { errors: "Not Found" });
    }
    send(404, { error: `stub: ${req.method} ${req.url}` });
  });
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", () => r()));
process.env.SHOPIFY_SHOP_BASE_URL = `http://127.0.0.1:${(stub.address() as any).port}`;

const { initStore, store } = await import("../services/api/src/store.js");
const { createShopifyRouter } = await import("../services/api/src/routes/shopify.js");
const { attributeDepositToRequest, onPaymentRequestPaid, sweepPaymentRequests } = await import("../services/api/src/routes/payment-requests.js");
const { resolveShopifyRequest } = await import("../services/api/src/routes/shopify.js");
const { signBody, signQuery } = await import("../services/api/src/shopify/hmac.js");
await initStore();
onPaymentRequestPaid(resolveShopifyRequest);

const now = new Date().toISOString();
const owner = `0x${"ab".repeat(20)}` as `0x${string}`;
const merchant: any = {
  id: randomUUID(), name: "Keycard Demo GmbH", email: "shop@example.com", country: "DE", address: owner, iban: "EE123456789012345678", kycStatus: "approved", createdAt: now,
  paymentPage: { handle: "keycard", displayName: "Keycard", depositAddress: owner, recipientAddress: owner, forwarder: { chainId: 31337, address: owner, activatedAt: now }, supportedTokens: [{ chainId: 31337, symbol: "USDC", address: `0x${"11".repeat(20)}`, decimals: 6 }], settlementAsset: "EURE", autoConvert: true, activatedAt: now, updatedAt: now },
};
await store.addUser(merchant);
const org: any = { id: randomUUID(), type: "business", name: "Keycard Demo GmbH", plan: "business", reporting: { currency: "EUR", timeZone: "Europe/Berlin", costBasisMethod: "FIFO" }, verifications: {}, createdAt: now, updatedAt: now };
await store.addOrganisation(org, false);
await store.addMember({ id: randomUUID(), orgId: org.id, userId: merchant.id, email: "shop@example.com", role: "owner", status: "active", invitedAt: now, acceptedAt: now } as any);

const { sendAfterCommit } = await import("../services/api/src/http/send-after-commit.js");
const app = express().use(sendAfterCommit);
app.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
app.use("/api", createShopifyRouter(async (req, res) => {
  const u = req.header("x-user");
  if (u) return { userId: u };
  res.status(401).json({ error: "authorization required" });
  return undefined;
}));
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((r) => server.once("listening", () => r()));
const API = `http://127.0.0.1:${(server.address() as any).port}`;

/** The install cookie each started install set, by its state: the browser
 *  that started an install sends it back on that install's callback. A test
 *  that passes its own `cookie` header (even empty) plays another browser. */
const installCookies = new Map<string, string>();
const installCookieFor = (p: string, headers: Record<string, string> = {}): Record<string, string> => {
  if (!p.startsWith("/api/shopify/callback?") || "cookie" in headers) return {};
  const c = installCookies.get(new URLSearchParams(p.split("?")[1]).get("state") ?? "");
  return c ? { cookie: c } : {};
};
const keepInstallCookie = (res: Response, body: any) => {
  const m = /zold_shopify_install=([^;]+)/.exec(res.headers.get("set-cookie") ?? "");
  if (m && typeof body?.authorizeUrl === "string") installCookies.set(new URL(body.authorizeUrl).searchParams.get("state") ?? "", `zold_shopify_install=${m[1]}`);
};
const call = async (method: string, p: string, opts: { body?: unknown; raw?: string; headers?: Record<string, string>; user?: string } = {}) => {
  const res = await fetch(`${API}${p}`, {
    method, redirect: "manual",
    headers: { ...(opts.body !== undefined || opts.raw !== undefined ? { "content-type": "application/json" } : {}), ...(opts.user ? { "x-user": opts.user } : {}), ...installCookieFor(p, opts.headers), ...(opts.headers ?? {}) },
    body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  });
  const text = await res.text();
  let body: any = {};
  try { body = JSON.parse(text); } catch { body = { text }; }
  keepInstallCookie(res, body);
  return { status: res.status, body, location: res.headers.get("location") ?? "", headers: res.headers };
};
const webhook = (topic: string, payload: unknown, shop = SHOP, secret = "shpss_test_secret", deliveryId: string = randomUUID()) => {
  const raw = JSON.stringify(payload);
  return call("POST", "/api/shopify/webhooks/orders", { raw, headers: { "shopify-hmac-sha256": signBody(raw, secret), "shopify-shop-domain": shop, "x-shopify-topic": topic, "x-shopify-webhook-id": deliveryId } });
};
const until = async (fn: () => boolean | Promise<boolean>, ms = 3000) => { const t0 = Date.now(); while (!(await fn()) && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25)); return await fn(); };

let n = 0;
const failures: string[] = [];
const check = async (label: string, fn: () => unknown | Promise<unknown>) => {
  n++;
  try { await fn(); console.log(`${n}. ${label}`); }
  catch (e: any) { failures.push(`${n}. ${label}: ${e?.stack ?? e}`); console.log(`${n}. FAIL ${label}\n   ${e?.message ?? e}`); }
};

console.log("Install (custom-app mode)");
let state = "";
await check("an owner starts an install; the OAuth page asks for ORDER scopes, not payment ones", async () => {
  const r = await call("POST", `/api/orgs/${org.id}/shopify/install`, { body: { shop: SHOP }, user: merchant.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const u = new URL(r.body.authorizeUrl);
  assert.equal(u.searchParams.get("scope"), "read_orders,write_orders");
  state = u.searchParams.get("state")!;
});
const oauthQuery = (st: string, code = "good-code", shop = SHOP) => {
  const q: Record<string, string> = { code, shop, state: st, timestamp: String(Math.floor(Date.now() / 1000)), host: "abc" };
  return new URLSearchParams({ ...q, hmac: signQuery(q, "shpss_test_secret") }).toString();
};
await check("the callback stores the connection in custom-app mode and subscribes orders/create + orders/cancelled — never touching the Payments Apps endpoint", async () => {
  const r = await call("GET", `/api/shopify/callback?${oauthQuery(state)}`);
  assert.equal(r.status, 302, JSON.stringify(r.body));
  const c = (await store.findShopifyConnectionByShop(SHOP))!;
  assert.ok(c, "no connection stored");
  assert.equal(c.mode, "custom-app");
  assert.ok(c.configuredAt, `webhook subscription did not run: ${c.configureError}`);
  assert.equal(c.webhookSubscriptionId, "gid://shopify/WebhookSubscription/ORDERS_CREATE");
  const subs = calls.filter((x) => x.op === "webhookSubscriptionCreate");
  assert.deepEqual(subs.map((x) => x.vars.topic).sort(), ["ORDERS_CANCELLED", "ORDERS_CREATE"]);
  assert.ok(subs.every((x) => x.vars.sub.includeFields?.includes("total_price") && x.vars.sub.includeFields.includes("payment_gateway_names")), "only the fields the route reads, so a big order fits the body limit");
  assert.ok(subs.every((x) => x.vars.sub.callbackUrl === `${API}/api/shopify/webhooks/orders`), JSON.stringify(subs));
  assert.ok(!calls.some((x) => x.endpoint === "payments_apps"), "payments-app configure ran in custom-app mode");
});
await check("a reinstall whose subscription already exists is not a failure", async () => {
  const r0 = await call("POST", `/api/orgs/${org.id}/shopify/install`, { body: { shop: SHOP }, user: merchant.id });
  const st = new URL(r0.body.authorizeUrl).searchParams.get("state")!;
  await call("GET", `/api/shopify/callback?${oauthQuery(st)}`);
  const c = (await store.findShopifyConnectionByShop(SHOP))!;
  assert.ok(c.configuredAt, `reinstall failed: ${c.configureError}`);
  assert.equal(c.webhookSubscriptionId, "gid://shopify/WebhookSubscription/ORDERS_CREATE", "the live subscription id was lost on reinstall");
});

console.log("\nOrders webhook");
let orderNo = 3100;
const order = (over: Record<string, unknown> = {}) => {
  const id = 5_000_000_000 + ++orderNo;
  return {
    id, admin_graphql_api_id: `gid://shopify/Order/${id}`, name: `#${orderNo}`, currency: "EUR", total_price: "129.00",
    financial_status: "pending", payment_gateway_names: ["Zold — pay with crypto"], test: false,
    order_status_url: `https://${SHOP}/12345/orders/${randomUUID().replace(/-/g, "")}/authenticate?key=k`,
    checkout_token: randomUUID().replace(/-/g, ""),
    customer: { email: "buyer@example.com", first_name: "Bea" }, shipping_address: { address1: "Somewhere 1" },
    ...over,
  };
};
const o1 = order();
await check("orders/create for a pending EUR order on the Zold method opens a crypto-only request sized from the order, with the order's name, status URL and a day-long window", async () => {
  const r = await webhook("orders/create", o1);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const req = (await store.findPaymentRequestBySource("shopify", o1.admin_graphql_api_id, SHOP))!;
  assert.ok(req, "no request opened");
  assert.equal(req.amountEur, 129);
  assert.deepEqual(req.methods, ["crypto"]);
  assert.equal(req.source.orderGid, o1.admin_graphql_api_id);
  assert.equal(req.source.orderName, "#3101");
  assert.equal(req.source.orderStatusUrl, o1.order_status_url);
  assert.equal(req.source.returnUrl, o1.order_status_url);
  assert.equal(req.orgId, org.id);
  const ttl = Date.parse(req.expiresAt) - Date.parse(req.createdAt);
  assert.ok(ttl > 23.9 * 3_600_000 && ttl <= 24 * 3_600_000, `ttl ${ttl}`);
  assert.ok(req.cryptoQuotes.length === 1 && req.cryptoQuotes[0].amountUsdc > 146, "quoted from the pinned mid");
  const text = JSON.stringify(req);
  assert.ok(!text.includes("buyer@example.com") && !text.includes("Bea") && !text.includes("Somewhere"), "the buyer's details are not ours to keep");
});
await check("Shopify's redelivery of the same order opens nothing new", async () => {
  const before = (await store.list("paymentRequests")).length;
  const r = await webhook("orders/create", o1);
  assert.equal(r.status, 200);
  assert.equal((await store.list("paymentRequests")).length, before);
});
await check("concurrent deliveries of one order open one request and answer the same code", async () => {
  const o = order();
  const before = (await store.list("paymentRequests")).length;
  const answers = await Promise.all([1, 2, 3, 4].map(() => webhook("orders/create", o)));
  assert.equal((await store.list("paymentRequests")).length, before + 1);
  assert.ok(answers.every((a) => a.status === 200 && a.body.code === answers[0].body.code), JSON.stringify(answers.map((a) => a.body)));
});
await check("a delivery id already handled is acknowledged and not processed again", async () => {
  const o = order();
  const id = randomUUID();
  assert.equal((await webhook("orders/create", o, SHOP, undefined, id)).status, 200);
  const req = (await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP))!;
  const again = await webhook("orders/cancelled", o, SHOP, undefined, id);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal((await store.findPaymentRequest(req.id))!.state, "OPEN", "a replayed delivery id was processed as a new event");
});
await check("a webhook without a delivery id is refused", async () => {
  const raw = JSON.stringify(order());
  const r = await call("POST", "/api/shopify/webhooks/orders", { raw, headers: { "shopify-hmac-sha256": signBody(raw, "shpss_test_secret"), "shopify-shop-domain": SHOP, "x-shopify-topic": "orders/create" } });
  assert.equal(r.status, 400);
});
await check("an order paid another way is acknowledged and ignored", async () => {
  const o = order({ payment_gateway_names: ["shopify_payments"], financial_status: "paid" });
  const r = await webhook("orders/create", o);
  assert.equal(r.status, 200);
  assert.equal(r.body.ignored, "not a Zold order");
  assert.equal(await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP), undefined);
});
await check("a Zold order that is not pending (already marked paid by hand) is ignored", async () => {
  const o = order({ financial_status: "paid" });
  assert.equal((await webhook("orders/create", o)).status, 200);
  assert.equal(await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP), undefined);
});
await check("a non-EUR order is acknowledged (so the subscription survives) but opens nothing", async () => {
  const o = order({ currency: "USD" });
  const r = await webhook("orders/create", o);
  assert.equal(r.status, 200);
  assert.match(String(r.body.ignored), /currency USD/);
  assert.equal(await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP), undefined);
});
await check("a mis-signed webhook is a 401 and a stranger store a 404", async () => {
  assert.equal((await webhook("orders/create", order(), SHOP, "wrong-secret")).status, 401);
  assert.equal((await webhook("orders/create", order(), "stranger.myshopify.com")).status, 404);
});
await check("a test order carries the test flag", async () => {
  const o = order({ test: true });
  await webhook("orders/create", o);
  assert.equal((await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP))!.test, true);
});

console.log("\nThank-you page lookup");
const lookup = (o: { id: number; checkout_token?: string }, shop = SHOP) => call("GET", `/api/shopify/orders/${shop}/${o.id}?t=${o.checkout_token ?? ""}`);
await check("the order lookup answers the checkout token's holder CORS-open with the pay-page projection, the order name and the pay page, and nothing about the buyer or the merchant's bank", async () => {
  const r = await lookup(o1);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  assert.equal(r.body.orderName, "#3101");
  assert.equal(r.body.amountEur, 129);
  assert.equal(r.body.state, "OPEN");
  assert.ok(r.body.methods.crypto?.address, "no deposit address");
  assert.ok(r.body.methods.crypto?.amountUsdc > 146, "no USDC figure");
  const code = (await store.findPaymentRequestBySource("shopify", o1.admin_graphql_api_id, SHOP))!.code;
  assert.equal(r.body.pageUrl, `${API}/pay/keycard/${code.slice(0, 5)}-${code.slice(5, 10)}-${code.slice(10)}`);
  const text = JSON.stringify(r.body);
  for (const secret of ["EE123456789012345678", "shop@example.com", merchant.id, "buyer@example.com", TOKEN, o1.checkout_token]) assert.ok(!text.includes(secret), `leaked ${secret}`);
  assert.ok(!JSON.stringify(await store.findPaymentRequestBySource("shopify", o1.admin_graphql_api_id, SHOP)).includes(o1.checkout_token), "the checkout token was stored in the clear");
});
await check("without the order's checkout token the lookup is the same 404 `pending` as for an order that does not exist — counting order ids learns nothing", async () => {
  const unknown = await call("GET", `/api/shopify/orders/${SHOP}/999?t=${o1.checkout_token}`);
  assert.equal(unknown.status, 404);
  for (const r of [
    await call("GET", `/api/shopify/orders/${SHOP}/${o1.id}`),
    await lookup({ id: o1.id, checkout_token: "0".repeat(32) }),
    await lookup({ id: o1.id, checkout_token: order().checkout_token }),
  ]) {
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, unknown.body);
  }
});
await check("a request opened from a webhook without a checkout token cannot be read through the lookup at all", async () => {
  const o = order({ checkout_token: undefined });
  await webhook("orders/create", o);
  assert.ok(await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP));
  assert.equal((await call("GET", `/api/shopify/orders/${SHOP}/${o.id}?t=`)).status, 404);
  assert.equal((await call("GET", `/api/shopify/orders/${SHOP}/${o.id}?t=undefined`)).status, 404);
});
await check("a lapsed forwarder's address is not handed out by the order lookup either", async () => {
  // A Candide page past its activation, whose renewal cannot give back the
  // address it shows: the pay page shows no address, and neither may this.
  const page = (await store.findUser(merchant.id))!.paymentPage!;
  const forwarded = `0x${"33".repeat(20)}` as `0x${string}`;
  await store.updateUser(merchant.id, { paymentPage: { ...page, depositAddress: forwarded, routesReadAt: now,
    forwarder: { provider: "candide", recipient: owner, destinationChainId: 31337, sourceChainIds: [31337], custodialWithdrawer: owner, active: true, expiresAt: new Date(Date.now() - 60_000).toISOString(), activatedAt: now } } });
  try {
    const r = await lookup(o1);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.methods.crypto, undefined, JSON.stringify(r.body.methods));
    assert.ok(!JSON.stringify(r.body).includes(forwarded), "the lapsed address went out");
  } finally {
    await store.updateUser(merchant.id, { paymentPage: page });
  }
});
await check("the lookup accepts the gid form too, and an order we do not know is a 404 marked pending", async () => {
  assert.equal((await call("GET", `/api/shopify/orders/${SHOP}/${encodeURIComponent(o1.admin_graphql_api_id)}?t=${o1.checkout_token}`)).status, 200);
  const r = await lookup({ id: 999, checkout_token: o1.checkout_token });
  assert.equal(r.status, 404);
  assert.equal(r.body.pending, true);
});
await check("an order id under another shop's name is a 404 — a page cannot be made to show one store's order as another's", async () => {
  assert.equal((await lookup(o1, "other-store.myshopify.com")).status, 404);
  assert.equal((await lookup(o1, "not-a-shop")).status, 404);
});

console.log("\nConfirmation-email pay link");
const linkKey = async () => {
  const r = await call("GET", `/api/orgs/${org.id}/shopify`, { user: merchant.id });
  const m = /hmac_sha256: "([0-9a-f]{64})"/.exec(r.body.connections[0].payLinkTemplate ?? "");
  assert.ok(m, `no signed template: ${r.body.connections[0].payLinkTemplate}`);
  return m![1];
};
const sign = (key: string, id: number | string) => createHmac("sha256", key).update(String(id)).digest("hex");
await check("before the store has a link key, no email link opens anything", async () => {
  assert.equal((await store.findShopifyConnectionByShop(SHOP))!.orderLinkSecretEnc, undefined);
  assert.equal((await call("GET", `/api/shopify/orders/${SHOP}/${o1.id}/pay?b=${"0".repeat(64)}`)).status, 403);
});
await check("with no data encryption key the store's settings still load, without a link to sign and with the reason", async () => {
  const ring = process.env.DATA_ENCRYPTION_KEYS;
  process.env.DATA_ENCRYPTION_KEYS = "";
  try {
    const r = await call("GET", `/api/orgs/${org.id}/shopify`, { user: merchant.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.connections[0].payLinkTemplate, undefined);
    assert.equal(r.body.available, false);
    assert.match(r.body.reason, /DATA_ENCRYPTION_KEYS/);
    assert.equal((await store.findShopifyConnectionByShop(SHOP))!.orderLinkSecretEnc, undefined, "no key was made");
  } finally {
    process.env.DATA_ENCRYPTION_KEYS = ring;
  }
});
await check("a viewer sees the stores but no pay-link template and no link key; an admin still gets it", async () => {
  const key = await linkKey();
  const as = async (role: string) => {
    const u: any = { id: randomUUID(), name: `A ${role}`, country: "DE", address: `0x${"ce".repeat(20)}`, iban: "", kycStatus: "approved", createdAt: now };
    await store.addUser(u);
    await store.addMember({ id: randomUUID(), orgId: org.id, userId: u.id, email: `${role}@example.com`, role, status: "active", invitedAt: now, acceptedAt: now } as any);
    return call("GET", `/api/orgs/${org.id}/shopify`, { user: u.id });
  };
  const v = await as("viewer");
  assert.equal(v.status, 200);
  assert.equal(v.body.connections[0].shop, SHOP);
  assert.equal(v.body.canManage, false);
  assert.equal(v.body.connections[0].payLinkTemplate, undefined);
  assert.ok(!JSON.stringify(v.body).includes(key), "the link key reached a viewer");
  const a = await as("admin");
  assert.equal(a.body.canManage, true);
  assert.ok(a.body.connections[0].payLinkTemplate?.includes(key), "an admin lost the template");
});
await check("the Apps card hears why Connect store would 409 before a shop is typed, and only an owner or admin hears it", async () => {
  const as = async (role: string) => {
    const u: any = { id: randomUUID(), name: `B ${role}`, country: "DE", address: `0x${"cf".repeat(20)}`, iban: "", kycStatus: "approved", createdAt: now };
    await store.addUser(u);
    await store.addMember({ id: randomUUID(), orgId: org.id, userId: u.id, email: `b-${role}@example.com`, role, status: "active", invitedAt: now, acceptedAt: now } as any);
    return call("GET", `/api/orgs/${org.id}/shopify`, { user: u.id });
  };
  const own = await call("GET", `/api/orgs/${org.id}/shopify`, { user: merchant.id });
  assert.equal(own.body.payeeReason, undefined, "a merchant with a page is not held up");
  const admin = await as("admin");
  assert.match(admin.body.payeeReason, /you must claim a payment page/);
  assert.equal(admin.body.payeePageIsYours, true, "the store would pay into the admin's own page, so the card links to it");
  const viewer = await as("viewer");
  assert.equal(viewer.body.payeeReason, undefined);
  assert.equal(viewer.body.payeePageIsYours, undefined);
});
await check("the email link redirects to the order's pay page only with the order id signed by the store's key", async () => {
  const key = await linkKey();
  const r = await call("GET", `/api/shopify/orders/${SHOP}/${o1.id}/pay?b=${sign(key, o1.id)}`);
  assert.equal(r.status, 302);
  const req = (await store.findPaymentRequestBySource("shopify", o1.admin_graphql_api_id, SHOP))!;
  assert.ok(r.location.endsWith(`/pay/keycard/${req.code.slice(0, 5)}-${req.code.slice(5, 10)}-${req.code.slice(10)}`), r.location);
  assert.ok(!(await store.findShopifyConnectionByShop(SHOP))!.orderLinkSecretEnc!.includes(key), "the link key is stored in the clear");
  assert.equal(await linkKey(), key, "the key changed between two views");
});
/** The pay-link template as Shopify's notification Liquid would render it
 *  for one order: only `{{ id }}` and `{{ id | hmac_sha256: "k" }}` are
 *  known, so any other variable is left in and fails the check. */
const renderPayLink = (template: string, id: number) =>
  template
    .replace(/\{\{ id \| hmac_sha256: "([^"]*)" \}\}/g, (_m, key) => sign(key, id))
    .replace(/\{\{ id \}\}/g, String(id));
await check("the email template, rendered as Shopify would for an order, is a link that opens that order's pay page (BUG: path and signature, or the shop, could disagree)", async () => {
  const view = await call("GET", `/api/orgs/${org.id}/shopify`, { user: merchant.id });
  const rendered = renderPayLink(view.body.connections[0].payLinkTemplate, o1.id);
  assert.ok(!rendered.includes("{{"), `the template needs Liquid Shopify does not document for notifications: ${rendered}`);
  const u = new URL(rendered);
  const r = await call("GET", `${u.pathname}${u.search}`);
  assert.equal(r.status, 302, `${u.pathname}${u.search} -> ${r.status} ${r.body.text ?? ""}`);
  const req = (await store.findPaymentRequestBySource("shopify", o1.admin_graphql_api_id, SHOP))!;
  assert.ok(r.location.endsWith(`/pay/keycard/${req.code.slice(0, 5)}-${req.code.slice(5, 10)}-${req.code.slice(10)}`), r.location);
  const other = renderPayLink(view.body.connections[0].payLinkTemplate, o1.id + 1);
  assert.equal((await call("GET", new URL(other).pathname + `?b=${new URL(rendered).searchParams.get("b")}`)).status, 403, "one order's signature opened another order");
});
await check("without a valid signature the email link is the same 403 whether the order exists or not, and never names the code", async () => {
  const key = await linkKey();
  const other = order();
  const refusals = [
    await call("GET", `/api/shopify/orders/${SHOP}/${o1.id}/pay`),
    await call("GET", `/api/shopify/orders/${SHOP}/${o1.id}/pay?b=${sign(key, other.id)}`),
    await call("GET", `/api/shopify/orders/${SHOP}/${o1.id}/pay?b=${sign("not-the-key", o1.id)}`),
    await call("GET", `/api/shopify/orders/${SHOP}/${o1.id}/pay?b=zz`),
    await call("GET", `/api/shopify/orders/${SHOP}/999/pay`),
    await call("GET", `/api/shopify/orders/other-store.myshopify.com/${o1.id}/pay?b=${sign(key, o1.id)}`),
  ];
  const code = (await store.findPaymentRequestBySource("shopify", o1.admin_graphql_api_id, SHOP))!.code;
  for (const r of refusals) {
    assert.equal(r.status, 403);
    assert.equal(r.body.text, refusals[0].body.text);
    assert.equal(r.location, "");
    assert.ok(!r.body.text.includes(code.slice(0, 5)));
  }
});
await check("a correctly signed link for an order whose webhook has not arrived says to try again", async () => {
  const r = await call("GET", `/api/shopify/orders/${SHOP}/999/pay?b=${sign(await linkKey(), 999)}`);
  assert.equal(r.status, 404);
  assert.match(r.body.text, /not ready yet/);
});

console.log("\nSettlement");
const payRequest = async (req: any) => {
  const q = req.cryptoQuotes[req.cryptoQuotes.length - 1];
  const d = await store.addCryptoDeposit({
    id: randomUUID(), userId: merchant.id, chainId: 31337, token: "USDC", txHash: `0x${randomUUID().replace(/-/g, "").padEnd(64, "0")}`, logIndex: 0,
    amountUnits: String(Math.round(q.amountUsdc * 1e6)), amountUsdc: q.amountUsdc, settlementAsset: "USDC", paymentAddress: owner,
    holding: "awaiting_approval", txs: [], detectedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  return await attributeDepositToRequest(d);
};
await check("the buyer's USDC deposit marks the request PAID, the order is marked paid through the Admin API exactly once, and the facts land on a zold.payment metafield", async () => {
  const req = (await store.findPaymentRequestBySource("shopify", o1.admin_graphql_api_id, SHOP))!;
  const paid = (await payRequest(req))!;
  assert.equal(paid.state, "PAID");
  assert.ok(await until(async () => Boolean((await store.findPaymentRequest(req.id))!.source.resolvedAt)), `not resolved: ${(await store.findPaymentRequest(req.id))!.source.resolveError}`);
  const marks = calls.filter((c) => c.op === "orderMarkAsPaid" && c.vars.input.id === o1.admin_graphql_api_id);
  assert.equal(marks.length, 1);
  assert.ok(await until(() => calls.some((c) => c.op === "metafieldsSet" && c.vars.metafields[0].ownerId === o1.admin_graphql_api_id)), "no metafield written");
  const mf = calls.find((c) => c.op === "metafieldsSet" && c.vars.metafields[0].ownerId === o1.admin_graphql_api_id)!.vars.metafields[0];
  assert.deepEqual({ ns: mf.namespace, key: mf.key, type: mf.type }, { ns: "zold", key: "payment", type: "json" });
  const facts = JSON.parse(mf.value);
  assert.equal(facts.amountEur, 129);
  assert.ok(facts.payments[0].txHash?.startsWith("0x"));
});
await check("the lookup now reports PAID and the return link sends the buyer to Shopify's order status page", async () => {
  const r = await lookup(o1);
  assert.equal(r.body.state, "PAID");
  assert.equal(r.body.payments.length, 1);
  assert.equal(r.body.payments[0].txHash, undefined, "the payer's transaction hash is in the public order lookup");
  const paidTx = (await store.findPaymentRequestBySource("shopify", o1.admin_graphql_api_id, SHOP))!.payments[0].txHash!;
  assert.ok(!JSON.stringify(r.body).includes(paidTx));
  const req = (await store.findPaymentRequestBySource("shopify", o1.admin_graphql_api_id, SHOP))!;
  const back = await call("GET", `/api/shopify/return/${req.code}`);
  assert.equal(back.status, 302);
  assert.equal(back.location, o1.order_status_url);
});
await check("a mark-as-paid the store refused is recorded and retried by the sweep", async () => {
  const o = order();
  await webhook("orders/create", o);
  const req = (await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP))!;
  failNextMarkPaid = true;
  await payRequest(req);
  assert.ok(await until(async () => Boolean((await store.findPaymentRequest(req.id))!.source.resolveError)), "no error recorded");
  assert.match((await store.findPaymentRequest(req.id))!.source.resolveError!, /cannot be marked as paid/);
  assert.equal((await store.findPaymentRequest(req.id))!.source.resolvedAt, undefined);
  await sweepPaymentRequests(new Date(Date.now() + 61_000));
  const after = (await store.findPaymentRequest(req.id))!;
  assert.ok(after.source.resolvedAt, `still unresolved: ${after.source.resolveError}`);
  assert.equal(calls.filter((c) => c.op === "orderMarkAsPaid" && c.vars.input.id === o.admin_graphql_api_id).length, 2);
});
await check("orders/cancelled closes an unpaid request but leaves a paid one alone", async () => {
  const o = order();
  await webhook("orders/create", o);
  const open = (await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP))!;
  assert.equal((await webhook("orders/cancelled", o)).status, 200);
  assert.equal((await store.findPaymentRequest(open.id))!.state, "CANCELLED");
  assert.equal((await webhook("orders/cancelled", o1)).status, 200);
  assert.equal((await store.findPaymentRequest((await store.findPaymentRequestBySource("shopify", o1.admin_graphql_api_id, SHOP))!.id))!.state, "PAID");
});

console.log("\nTwo stores, one order number");
const SHOP_B = "other-merchant.myshopify.com";
await check("a second store's orders/cancelled and orders/create for the SAME order id neither cancel nor swallow the first store's open request", async () => {
  const first = (await store.findShopifyConnectionByShop(SHOP))!;
  await store.addShopifyConnection({ ...first, id: randomUUID(), shop: SHOP_B });
  const o = order();
  await webhook("orders/create", o);
  const victim = (await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP))!;
  assert.equal(victim.state, "OPEN");
  // Shopify order ids are per-store sequences: store B can deliver the same one.
  const cancelled = await webhook("orders/cancelled", o, SHOP_B);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.cancelled, false, "store B's webhook found store A's request");
  assert.equal((await store.findPaymentRequest(victim.id))!.state, "OPEN", "store B cancelled store A's request");
  const created = await webhook("orders/create", o, SHOP_B);
  assert.equal(created.status, 200);
  assert.notEqual(created.body.code, undefined, "store B's order was deduped against store A's");
  assert.notEqual(created.body.code.replace(/-/g, ""), victim.code, "store B was handed store A's payment code");
  const own = (await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP_B))!;
  assert.notEqual(own.id, victim.id);
  assert.equal(own.source.shop, SHOP_B);
  await store.removeShopifyConnection((await store.findShopifyConnectionByShop(SHOP_B))!.id);
});
await check("a delivery signed for one store and replayed under another store's name is refused", async () => {
  const first = (await store.findShopifyConnectionByShop(SHOP))!;
  await store.addShopifyConnection({ ...first, id: randomUUID(), shop: SHOP_B });
  try {
    const o = order();
    const id = randomUUID();
    assert.equal((await webhook("orders/create", o, SHOP, undefined, id)).status, 200);
    const replay = await webhook("orders/create", o, SHOP_B, undefined, id);
    assert.equal(replay.status, 401, JSON.stringify(replay.body));
    assert.equal(await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP_B), undefined);
  } finally {
    await store.removeShopifyConnection((await store.findShopifyConnectionByShop(SHOP_B))!.id);
  }
});
await check("after a restart, a delivery replayed under another store's name is still refused; the same store's replay is a duplicate; a new delivery opens", async () => {
  const first = (await store.findShopifyConnectionByShop(SHOP))!;
  await store.addShopifyConnection({ ...first, id: randomUUID(), shop: SHOP_B });
  const o = order();
  const id = randomUUID();
  assert.equal((await webhook("orders/create", o, SHOP, undefined, id)).status, 200);
  // A restart: the store reloads from its file, the router module starts fresh.
  await initStore();
  const fresh: typeof import("../services/api/src/routes/shopify.js") = await import(`../services/api/src/routes/shopify.js?restart=${randomUUID()}` as string);
  const app2 = express().use(sendAfterCommit);
  app2.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
  app2.use("/api", fresh.createShopifyRouter(async () => undefined));
  const server2 = app2.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server2.once("listening", () => r()));
  const API2 = `http://127.0.0.1:${(server2.address() as any).port}`;
  const hook2 = async (payload: unknown, shop: string, deliveryId: string, topic = "orders/create") => {
    const raw = JSON.stringify(payload);
    const res = await fetch(`${API2}/api/shopify/webhooks/orders`, { method: "POST", headers: { "content-type": "application/json", "shopify-hmac-sha256": signBody(raw, "shpss_test_secret"), "shopify-shop-domain": shop, "x-shopify-topic": topic, "x-shopify-webhook-id": deliveryId }, body: raw });
    return { status: res.status, body: await res.json() as any };
  };
  try {
    const before = (await store.list("paymentRequests")).length;
    const replay = await hook2(o, SHOP_B, id);
    assert.equal(replay.status, 401, JSON.stringify(replay.body));
    assert.equal(await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP_B), undefined, "the replay opened a request at the other store");
    assert.equal((await store.list("paymentRequests")).length, before);
    const same = await hook2(o, SHOP, id, "orders/cancelled");
    assert.equal(same.status, 200);
    assert.equal(same.body.duplicate, true, JSON.stringify(same.body));
    assert.equal((await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, SHOP))!.state, "OPEN");
    const o2 = order();
    const created = await hook2(o2, SHOP_B, randomUUID());
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.ok(await store.findPaymentRequestBySource("shopify", o2.admin_graphql_api_id, SHOP_B), "a new delivery opened nothing");
  } finally {
    server2.close();
    await store.removeShopifyConnection((await store.findShopifyConnectionByShop(SHOP_B))!.id);
  }
});
await check("delivery ids are kept 72 hours, then dropped", async () => {
  const old = new Date(Date.now() - 73 * 3_600_000).toISOString();
  await store.recordShopifyDelivery({ id: "stale-delivery", shop: SHOP, at: old, handled: true });
  assert.ok(await store.shopifyDelivery("stale-delivery"));
  await store.recordShopifyDelivery({ id: randomUUID(), shop: SHOP, at: new Date().toISOString(), handled: false });
  assert.equal(await store.shopifyDelivery("stale-delivery"), undefined);
});

console.log("\nDashboard");
await check("the org view says custom-app mode, lists the webhook endpoint, each store's signed email link, the orders with their names, and never the token", async () => {
  const r = await call("GET", `/api/orgs/${org.id}/shopify`, { user: merchant.id });
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, "custom-app");
  assert.equal(r.body.manualGateway, "zold");
  assert.equal(r.body.orderTtlHours, 24);
  assert.equal(r.body.endpoints.webhook, `${API}/api/shopify/webhooks/orders`);
  assert.equal(r.headers.get("cache-control"), "no-store", "the view with the link key may be cached");
  assert.equal(r.body.endpoints.payLinkTemplate, undefined, "an unsigned org-wide link is still offered");
  assert.match(r.body.connections[0].payLinkTemplate, /^http.*\/api\/shopify\/orders\/keycard-demo\.myshopify\.com\/\{\{ id \}\}\/pay\?b=\{\{ id \| hmac_sha256: "[0-9a-f]{64}" \}\}$/);
  assert.equal(r.body.endpoints.payment, undefined, "payments-app endpoints shown in custom-app mode");
  assert.equal(r.body.connections[0].mode, "custom-app");
  assert.equal(r.body.connections[0].ready, true);
  assert.ok(r.body.requests.some((x: any) => x.orderName === "#3101" && x.state === "PAID" && x.resolvedAt));
  const text = JSON.stringify(r.body);
  assert.ok(!text.includes(TOKEN) && !text.includes("accessTokenEnc"), "the store token crossed the API");
});
await check("disconnecting removes the webhook subscription and the connection, and a later webhook is a 404", async () => {
  const c = (await store.findShopifyConnectionByShop(SHOP))!;
  const r = await call("DELETE", `/api/orgs/${org.id}/shopify/${c.id}`, { user: merchant.id });
  assert.equal(r.status, 200);
  assert.ok(calls.some((x) => x.op === "webhookSubscriptionDelete" && x.vars.id === "gid://shopify/WebhookSubscription/ORDERS_CREATE"));
  assert.equal(await store.findShopifyConnectionByShop(SHOP), undefined);
  assert.equal((await webhook("orders/create", order())).status, 404);
});

console.log("\nOne store, two organisations");
const CONTESTED = "contested-store.myshopify.com";
/** An organisation whose owner has a claimed payment page. */
const orgWithPayee = async (label: string) => {
  const addr = `0x${randomUUID().replace(/-/g, "").padEnd(40, "0").slice(0, 40)}` as `0x${string}`;
  const user: any = {
    ...merchant, id: randomUUID(), name: `${label} owner`, email: `${label}@example.com`, address: addr,
    paymentPage: { ...merchant.paymentPage, handle: label, displayName: label, depositAddress: addr, recipientAddress: addr },
  };
  await store.addUser(user);
  const o: any = { ...org, id: randomUUID(), name: `${label} GmbH` };
  await store.addOrganisation(o, false);
  const member: any = { id: randomUUID(), orgId: o.id, userId: user.id, email: user.email, role: "owner", status: "active", invitedAt: now, acceptedAt: now };
  await store.addMember(member);
  return { user, org: o, member };
};
const startInstall = async (who: { user: any; org: any }, shop = CONTESTED) => {
  const r = await call("POST", `/api/orgs/${who.org.id}/shopify/install`, { body: { shop }, user: who.user.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return new URL(r.body.authorizeUrl).searchParams.get("state")!;
};
const A = await orgWithPayee("alpha");
const B = await orgWithPayee("bravo");
await check("a callback holding org A's install state cannot rewrite the payee or installer of a store org B has since connected (BUG: B's buyers paid A)", async () => {
  const stateA = await startInstall(A);
  const stateB = await startInstall(B);
  assert.equal((await call("GET", `/api/shopify/callback?${oauthQuery(stateB, "good-code", CONTESTED)}`)).status, 302);
  const before = { ...(await store.findShopifyConnectionByShop(CONTESTED))! };
  assert.equal(before.orgId, B.org.id);
  assert.equal(before.payeeUserId, B.user.id);
  const exchangesBefore = exchanges.length;

  const r = await call("GET", `/api/shopify/callback?${oauthQuery(stateA, "good-code", CONTESTED)}`);
  assert.equal(r.status, 302);
  const view = await call("GET", `/api/orgs/${B.org.id}/shopify`, { user: B.user.id });
  const after = (await store.findShopifyConnectionByShop(CONTESTED))!;
  const o = order();
  await webhook("orders/create", o, CONTESTED);
  const opened = await store.findPaymentRequestBySource("shopify", o.admin_graphql_api_id, CONTESTED);
  assert.deepEqual(
    {
      redirectCode: new URL(r.location).searchParams.get("code"),
      redirectError: new URL(r.location).searchParams.get("error"),
      orgId: after.orgId,
      payeeShownToB: view.body.connections[0]?.payeeUserId,
      installer: after.installedByUserId,
      installedAt: after.installedAt,
      token: after.accessTokenEnc,
      tokenFetched: exchanges.length > exchangesBefore,
      orderPaysHandle: opened?.handle,
    },
    {
      redirectCode: "SHOP_CONNECTED_ELSEWHERE",
      redirectError: "this store is connected to a different organisation",
      orgId: B.org.id,
      payeeShownToB: B.user.id,
      installer: B.user.id,
      installedAt: before.installedAt,
      token: before.accessTokenEnc,
      tokenFetched: false,
      orderPaysHandle: "bravo",
    },
  );
});
await check("a reinstall from the org that owns the store still rewrites its payee, within that org", async () => {
  const st = await startInstall(B);
  const treasurer = await orgWithPayee("bravo-treasury");
  await store.addMember({ ...treasurer.member, id: randomUUID(), orgId: B.org.id });
  const st2 = await startInstall({ user: treasurer.user, org: B.org });
  assert.equal((await call("GET", `/api/shopify/callback?${oauthQuery(st, "good-code", CONTESTED)}`)).status, 302);
  const r = await call("GET", `/api/shopify/callback?${oauthQuery(st2, "good-code", CONTESTED)}`);
  assert.equal(new URL(r.location).searchParams.get("error"), null, r.location);
  const c = (await store.findShopifyConnectionByShop(CONTESTED))!;
  assert.deepEqual({ orgId: c.orgId, payee: c.payeeUserId, installer: c.installedByUserId }, { orgId: B.org.id, payee: treasurer.user.id, installer: treasurer.user.id });
  assert.equal((await store.shopifyConnectionsForOrg(B.org.id)).filter((x) => x.shop === CONTESTED).length, 1, "a reinstall added a second connection");
});
await check("an installer deactivated between starting the install and Shopify's callback cannot complete it", async () => {
  const SHOP_C = "fresh-store.myshopify.com";
  const C = await orgWithPayee("charlie");
  const st = await startInstall(C, SHOP_C);
  await store.updateMember(C.member.id, { status: "deactivated" });
  const exchangesBefore = exchanges.length;
  const r = await call("GET", `/api/shopify/callback?${oauthQuery(st, "good-code", SHOP_C)}`);
  assert.equal(new URL(r.location).searchParams.get("code"), "INSTALLER_NOT_ALLOWED", r.location);
  assert.equal(await store.findShopifyConnectionByShop(SHOP_C), undefined, "the deactivated member connected the store");
  assert.equal(exchanges.length, exchangesBefore, "a token was fetched for a refused install");
});
await check("an installer whose role no longer allows org.update cannot complete the install", async () => {
  const SHOP_V = "demoted-store.myshopify.com";
  const V = await orgWithPayee("victor");
  const co = await orgWithPayee("victor-co");
  await store.addMember({ ...co.member, id: randomUUID(), orgId: V.org.id });
  const st = await startInstall(V, SHOP_V);
  await store.updateMember(V.member.id, { role: "viewer" });
  const exchangesBefore = exchanges.length;
  const r = await call("GET", `/api/shopify/callback?${oauthQuery(st, "good-code", SHOP_V)}`);
  assert.equal(new URL(r.location).searchParams.get("code"), "INSTALLER_NOT_ALLOWED", r.location);
  assert.equal(await store.findShopifyConnectionByShop(SHOP_V), undefined, "a viewer connected the store");
  assert.equal(exchanges.length, exchangesBefore, "a token was fetched for a refused install");
});
await check("two orgs' callbacks for one unconnected store, interleaved around the code exchange: the first to connect keeps it", async () => {
  const SHOP_D = "raced-store.myshopify.com";
  const D = await orgWithPayee("delta");
  const E = await orgWithPayee("echo");
  const stD = await startInstall(D, SHOP_D);
  const stE = await startInstall(E, SHOP_D);
  heldExchange = new Promise<void>((r) => (releaseExchange = r));
  // D passes the first check while the shop is free, then waits on Shopify.
  const slow = call("GET", `/api/shopify/callback?${oauthQuery(stD, "held-code", SHOP_D)}`);
  let won: any;
  try {
    assert.ok(await until(() => exchanges.filter((s) => s === SHOP_D).length === 1), "D's exchange never started");
    const fast = await call("GET", `/api/shopify/callback?${oauthQuery(stE, "good-code", SHOP_D)}`);
    assert.equal(new URL(fast.location).searchParams.get("error"), null, fast.location);
    won = { ...(await store.findShopifyConnectionByShop(SHOP_D))! };
  } finally {
    releaseExchange();
  }
  const late = await slow;
  assert.equal(new URL(late.location).searchParams.get("code"), "SHOP_CONNECTED_ELSEWHERE", late.location);
  const c = (await store.findShopifyConnectionByShop(SHOP_D))!;
  assert.deepEqual(
    { orgId: c.orgId, payee: c.payeeUserId, installer: c.installedByUserId, token: c.accessTokenEnc, installedAt: c.installedAt },
    { orgId: E.org.id, payee: E.user.id, installer: E.user.id, token: won.accessTokenEnc, installedAt: won.installedAt },
  );
  assert.equal((await store.shopifyConnectionsForOrg(D.org.id)).length, 0);
});

server.close();
stub.close();
rmSync(process.env.TRANSF_DB_PATH, { force: true });
if (failures.length) {
  console.error(`\n${failures.length} FAILED:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log(`\nSHOPIFY ORDERS TEST PASSED — ${n} checks`);
