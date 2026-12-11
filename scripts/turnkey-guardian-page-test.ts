/**
 * The /guardian page and the Turnkey browser bundle, offline.
 *
 *  - vendor/turnkey.js is exactly what the pinned sources build (esbuild,
 *    @turnkey/indexed-db-stamper), its SHA-256 is the one recorded in the
 *    plan, it exports the two stampers and the OTP encryption alone and
 *    makes no network call;
 *  - /guardian is served with a stricter CSP than the app (no inline
 *    script), never cached, and kept out of robots; its HTML has no inline
 *    script; /app and /business allow no inline script but their import
 *    map, by hash, and their HTML and scripts carry no inline handler;
 *    every other page, and the site policy itself, allows no inline script,
 *    and no page's HTML or script carries an inline script or handler;
 *  - the login helpers: Google and Apple authorize URLs return an ID token in
 *    the fragment, with the nonce bound to the browser key and a one-time
 *    state that expires; a return with the wrong state, no stored state, an
 *    old state or a provider error is refused;
 *  - the flow, with the browser stubbed: start stores the state and leaves
 *    for the provider; the return strips the token from the address bar
 *    before anything else, sends it with the key it is bound to, drops that
 *    key, and finishes with the passkey-approved op;
 *  - approving a recovery: Turnkey's sign_raw_payload is stamped by the
 *    browser key, sends the digest with its 0x unhashed, and is polled until
 *    complete; the page refuses a login that is not the request's guardian
 *    before anything is signed, and drops the key whatever happens;
 *  - only /guardian's CSP may reach Turnkey's API.
 *
 * What it cannot prove: a real Google or Apple login, IndexedDB, or a
 * passkey. No browser runs here.
 */
import "./_test-env.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUB = path.join(ROOT, "services/api/public");
const { buildTurnkeyBundle, TURNKEY_BUNDLE } = await import("./build-turnkey-bundle.js");
const { createPageRouter } = await import("../services/api/src/routes/pages.js");
const { securityHeadersFor, guardianPageCsp } = await import("../services/api/src/http/policy.js");
const { CONTENT_SECURITY_POLICY } = await import("../services/api/src/site-meta.js");
const signer = await import(pathToFileURL(path.join(PUB, "guardian/turnkey-sign.js")).href);
const oauth = await import(pathToFileURL(path.join(PUB, "guardian/oauth.js")).href);
const approve = await import(pathToFileURL(path.join(PUB, "recovery/approve.js")).href);
const flow = await import(pathToFileURL(path.join(PUB, "recovery/flow.js")).href);
const page = await import(pathToFileURL(path.join(PUB, "guardian/main.js")).href);
const logins = await import(pathToFileURL(path.join(PUB, "guardian/logins.js")).href);
const recoveryPage = await import(pathToFileURL(path.join(PUB, "recovery/main.js")).href);
const foreignAnswer = await import(pathToFileURL(path.join(PUB, "foreign-answer.js")).href);

let failed = 0;
let passed = 0;
const check = async (name: string, fn: () => unknown) => {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${(e as Error).message}`);
  }
};
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// ---------------------------------------------------------------------------
console.log("bundle");

const committed = readFileSync(TURNKEY_BUNDLE, "utf8");

await check("vendor/turnkey.js is exactly what the pinned sources build", async () => {
  assert.equal(sha256(await buildTurnkeyBundle()), sha256(committed));
});

await check("its SHA-256 is the one recorded in docs/recovery-guardians-plan.md", () => {
  const plan = readFileSync(path.join(ROOT, "docs/recovery-guardians-plan.md"), "utf8");
  assert.ok(plan.includes(sha256(committed)), `record ${sha256(committed)} in the plan`);
});

await check("its banner names the versions package-lock pins", () => {
  const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
  const pins = ["@turnkey/indexed-db-stamper", "@turnkey/webauthn-stamper", "@turnkey/crypto"].map((p) => `${p}@${lock.packages[`node_modules/${p}`].version}`);
  assert.ok(committed.startsWith(`/*! Zold vendor bundle: ${pins.join(", ")},`), committed.slice(0, 200));
});

await check("it exports the two stampers and the OTP encryption alone, and makes no network call", () => {
  assert.match(committed.trimEnd(), /export \{\s*IndexedDbStamper,\s*WebauthnStamper,\s*encryptOtpCodeToBundle\s*\};$/);
  assert.doesNotMatch(committed, /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/);
});

// ---------------------------------------------------------------------------
console.log("page");

const app = express();
app.use(securityHeadersFor(false));
app.use(createPageRouter());
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;

try {
  await check("the app's own code revalidates on every load; pinned vendor files keep their cache", async () => {
    for (const p of ["/app.css", "/ui.css", "/app/settings.js", "/recovery/main.js", "/guardian/main.js", "/sw.js"]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get("cache-control"), "no-cache", p);
    }
    const v = await fetch(`${base}/vendor/turnkey.js`);
    assert.equal(v.status, 200);
    assert.notEqual(v.headers.get("cache-control"), "no-cache");
  });

  await check("/guardian is served with no inline script allowed, and is never cached", async () => {
    const r = await fetch(`${base}/guardian`);
    assert.equal(r.status, 200);
    const csp = r.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
    assert.match(csp, /connect-src 'self'(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.match(await r.text(), /<script type="module" src="\/guardian\/main\.js"><\/script>/);
  });

  await check("/guardian.html is not a second door to the page under the app's CSP", async () => {
    const r = await fetch(`${base}/guardian.html#id_token=x`, { redirect: "manual" });
    assert.equal(r.status, 301);
    assert.equal(r.headers.get("location"), "/guardian");
  });

  await check("/recovery is served like /guardian: no inline script, never cached, its own module", async () => {
    for (const p of ["/recovery", "/recovery/"]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, p);
      const csp = r.headers.get("content-security-policy") ?? "";
      assert.match(csp, /script-src 'self'(;|$)/, p);
      assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/, p);
      assert.equal(r.headers.get("cache-control"), "no-store", p);
      assert.match(await r.text(), /<script type="module" src="\/recovery\/main\.js"><\/script>/, p);
    }
    const old = await fetch(`${base}/recovery.html`, { redirect: "manual" });
    assert.equal(old.status, 301);
    assert.equal(old.headers.get("location"), "/recovery");
  });

  await check("/app and /business refuse inline script: the only inline block is the import map, allowed by its hash", async () => {
    for (const p of ["/app", "/app/", "/index.html", "/business", "/business/", "/business.html"]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, p);
      const csp = r.headers.get("content-security-policy") ?? "";
      const scriptSrc = /(?:^|; )script-src ([^;]*)/.exec(csp)?.[1] ?? "";
      assert.doesNotMatch(scriptSrc, /unsafe-inline/, p);
      const html = (await r.text()).replace(/<!--[\s\S]*?-->/g, "");
      for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
        if (/\bsrc=/.test(attrs)) continue;
        assert.match(attrs, /type="importmap"/, `${p}: inline <script${attrs}>`);
        const hash = `'sha256-${createHash("sha256").update(body).digest("base64")}'`;
        assert.ok(scriptSrc.split(" ").includes(hash), `${p}: ${hash} not in script-src ${scriptSrc}`);
      }
      assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${p}: inline event handler`);
    }
  });

  await check("/pay, a payment request and /r refuse inline script, and their HTML has none", async () => {
    for (const p of ["/pay/someone", "/pay/someone/HSC94-E52WR-26M44", "/r/some-slug", "/pay.html", "/pay-request.html", "/receipt.html"]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, p);
      const csp = r.headers.get("content-security-policy") ?? "";
      assert.match(csp, /(?:^|; )script-src 'self'(;|$)/, p);
      const html = (await r.text()).replace(/<!--[\s\S]*?-->/g, "");
      for (const [, attrs] of html.matchAll(/<script\b([^>]*)>/g)) {
        assert.match(attrs, /\bsrc="\/[a-z-]+\.js"/, `${p}: inline <script${attrs}>`);
      }
      assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${p}: inline event handler`);
    }
  });

  await check("the site policy allows no inline script", () => {
    assert.match(CONTENT_SECURITY_POLICY, /(?:^|; )script-src 'self'(;|$)/);
  });

  await check("every other page refuses inline script, and its HTML has none", async () => {
    const files = readdirSync(PUB, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".html") && !f.startsWith(`vendor${path.sep}`) && f !== "index.html" && f !== "business.html");
    const routes = ["/", "/imprint", "/legal", "/privacy", "/partner-terms", "/compare/qonto",
      "/faucet", "/invoice/some-token", "/invoice/own", "/send/some-token", "/v/SOME-CODE"];
    assert.ok(files.includes("invoice.html") && files.includes("faucet.html"), files.join(","));
    for (const p of [...routes, ...files.map((f) => `/${f.split(path.sep).join("/")}`)]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, p);
      const csp = r.headers.get("content-security-policy") ?? "";
      assert.match(csp, /(?:^|; )script-src 'self'(;|$)/, p);
      const html = (await r.text()).replace(/<!--[\s\S]*?-->/g, "");
      for (const [, attrs] of html.matchAll(/<script\b([^>]*)>/g)) {
        assert.match(attrs, /\bsrc="\/[a-z/-]+\.js"/, `${p}: inline <script${attrs}>`);
      }
      assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${p}: inline event handler`);
    }
  });

  // Every script under public/ outside vendor: /app also imports /guardian/*.js
  // at runtime. Any ` onX="`, ` onX=${`, ` onX = "` or `/onX=` + quote counts, wherever it
  // sits in a template (a `>` inside `${…}` before it does not hide it), and
  // so does setAttribute("onX", …). `.onX =` property assignment and a
  // declared variable (`const one = `) are allowed.
  await check("no script the pages load writes an inline event handler into the page", () => {
    const files = readdirSync(PUB, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".js") && !f.startsWith(`vendor${path.sep}`));
    for (const f of ["ui.js", "invoice.js", "send.js", "app/core.js", "business/home.js", "guardian/providers.js"]) {
      assert.ok(files.includes(f.split("/").join(path.sep)), f);
    }
    for (const f of files) {
      const js = readFileSync(path.join(PUB, f), "utf8");
      assert.doesNotMatch(js, /(?<!\b(?:const|let|var))[\s/]on[a-z]+\s*=\s*["'`$]/i, f);
      assert.doesNotMatch(js, /setAttribute\(\s*["'`]on/i, f);
    }
  });

  await check("robots.txt keeps crawlers off /guardian", async () => {
    const robots = await (await fetch(`${base}/robots.txt`)).text();
    assert.match(robots, /^Disallow: \/guardian$/m);
    assert.match(robots, /^Disallow: \/recovery$/m);
  });
} finally {
  server.close();
}

await check("both pages strip a returned token before they await anything", () => {
  for (const f of ["guardian/main.js", "recovery/main.js"]) {
    const src = readFileSync(path.join(PUB, f), "utf8");
    const boot = src.slice(src.indexOf("async function boot()"));
    assert.ok(boot.indexOf("history.replaceState") > -1 && boot.indexOf("history.replaceState") < boot.indexOf("await "), `${f}: replaceState runs before the first await in boot()`);
  }
});

await check("guardian.html and recovery.html have no inline script and say noindex", () => {
  for (const f of ["guardian.html", "recovery.html"]) {
    const html = readFileSync(path.join(PUB, f), "utf8");
    for (const tag of html.match(/<script\b[^>]*>/g) ?? []) assert.match(tag, /\bsrc="/, `${f}: ${tag}`);
    assert.doesNotMatch(html, /\son[a-z]+="/i, `${f}: no inline event handlers`);
    assert.match(html, /<meta name="robots" content="noindex"/, f);
  }
});

// ---------------------------------------------------------------------------
console.log("login helpers");

// Turnkey's example pair (docs.turnkey.com/authentication/social-logins).
const KEY = "0394e549c71fa99dd5cf752fba623090be314949b74e4cdf7ca72031dd638e281a"; // gitleaks:allow (public key from Turnkey's docs)
const NONCE = "1663bba492a323085b13895634a3618792c4ec6896f3c34ef3c26396df22ef82";
const ORIGIN = "https://zoldhq.example";

await check("the nonce is sha256 over the key's hex string, as Turnkey and the API compute it", async () => {
  assert.equal(await oauth.nonceFor(KEY), NONCE);
});

await check("a state is 32 random bytes of hex, new each time", () => {
  const a = oauth.newState();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, oauth.newState());
});

await check("Google: an ID token in the fragment, openid only, our client id, the nonce and the state", () => {
  const u = new URL(oauth.authorizeUrl("google", { clientId: "g.apps.googleusercontent.com", redirectUri: `${ORIGIN}/guardian`, nonce: NONCE, state: "s1" }));
  assert.equal(`${u.origin}${u.pathname}`, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(u.searchParams.get("client_id"), "g.apps.googleusercontent.com");
  assert.equal(u.searchParams.get("redirect_uri"), `${ORIGIN}/guardian`);
  assert.equal(u.searchParams.get("response_type"), "id_token");
  assert.equal(u.searchParams.get("scope"), "openid");
  assert.equal(u.searchParams.get("nonce"), NONCE);
  assert.equal(u.searchParams.get("state"), "s1");
  assert.equal(u.searchParams.get("prompt"), "select_account");
});

await check("Apple: the token in the fragment, no scope (so no name or email is asked for)", () => {
  const u = new URL(oauth.authorizeUrl("apple", { clientId: "com.zoldhq.signin", redirectUri: `${ORIGIN}/guardian`, nonce: NONCE, state: "s2" }));
  assert.equal(`${u.origin}${u.pathname}`, "https://appleid.apple.com/auth/authorize");
  assert.equal(u.searchParams.get("response_type"), "code id_token");
  assert.equal(u.searchParams.get("response_mode"), "fragment");
  assert.equal(u.searchParams.get("scope"), null);
  assert.equal(u.searchParams.get("nonce"), NONCE);
  assert.equal(u.searchParams.get("state"), "s2");
});

await check("an unknown provider is refused", () => {
  assert.throws(() => oauth.authorizeUrl("auth0", { clientId: "x", redirectUri: "x", nonce: "x", state: "x" }));
});

const T0 = 1_800_000_000_000;
const stored = (over: Record<string, unknown> = {}) => JSON.stringify({ state: "s1", provider: "google", at: T0, ...over });
const ret = (h: string, s: string | null, now = T0 + 1000) => oauth.readReturn(h, s, now);

await check("a return with the stored state gives the token and provider", () => {
  assert.deepEqual(ret("#id_token=tok.en.x&state=s1", stored()), { ok: true, provider: "google", idToken: "tok.en.x" });
});

await check("a return is refused: wrong state, none stored, older than ten minutes, a provider error, no token", () => {
  assert.equal(ret("#id_token=t&state=other", stored()).ok, false);
  assert.equal(ret("#id_token=t&state=s1", null).ok, false);
  assert.equal(ret("#id_token=t&state=s1", stored(), T0 + 10 * 60_000 + 1).ok, false);
  const err = ret("#error=access_denied&state=s1", stored());
  assert.equal(err.ok, false);
  assert.match(err.reason, /access_denied|cancel/i);
  assert.equal(ret("#state=s1", stored()).ok, false);
  assert.equal(ret("#id_token=t&state=s1", "{not json").ok, false);
});

await check("no fragment means no return to handle", () => {
  assert.equal(ret("", stored()), null);
  assert.equal(ret("#", stored()), null);
});

// ---------------------------------------------------------------------------
console.log("flow");

const memoryStorage = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k) };
};
const fakeStamper = () => {
  const s = { key: null as string | null, calls: [] as string[] };
  return Object.assign(s, {
    async init() { s.calls.push("init"); },
    async resetKeyPair() { s.calls.push("reset"); s.key = KEY; },
    getPublicKey() { return s.key; },
    async clear() { s.calls.push("clear"); s.key = null; },
  });
};

await check("start: a fresh key, its nonce and a one-time state go to the provider; nothing else leaves", async () => {
  const storage = memoryStorage();
  const stamper = fakeStamper();
  let went = "";
  await oauth.startLogin("google", { stamper, storage, origin: ORIGIN, logins: { google: "g.apps.googleusercontent.com", apple: null }, go: (u: string) => (went = u), now: () => T0 });
  assert.deepEqual(stamper.calls, ["init", "reset"]);
  const u = new URL(went);
  assert.equal(u.searchParams.get("nonce"), NONCE);
  assert.equal(u.searchParams.get("redirect_uri"), `${ORIGIN}/guardian`);
  const s = JSON.parse(storage.getItem(oauth.OAUTH_STATE_KEY)!);
  assert.equal(s.state, u.searchParams.get("state"));
  assert.equal(s.provider, "google");
  assert.equal(s.at, T0);
});

await check("start: a provider without a client id is refused", async () => {
  await assert.rejects(oauth.startLogin("apple", { stamper: fakeStamper(), storage: memoryStorage(), origin: ORIGIN, logins: { google: "g", apple: null }, go: () => {}, now: () => T0 }));
});

const returnEnv = (over: Record<string, any> = {}) => {
  const storage = memoryStorage();
  storage.setItem(oauth.OAUTH_STATE_KEY, stored());
  const stamper = fakeStamper();
  stamper.key = KEY;
  const log: string[] = [];
  const calls: { path: string; body: any }[] = [];
  const answers: Record<string, any> = {
    "/api/recovery/turnkey/users/u1/guardians": { guardian: { turnkeySubOrgId: "sub-1", address: "0x1", status: "created" } },
    "/api/recovery/turnkey/users/u1/guardians/sub-1/add": { requestId: "r1", credentialId: "c1", rpId: "localhost", challenge: "ch", submitTo: "/api/recovery/turnkey/users/u1/ops/r1" },
    "/api/recovery/turnkey/users/u1/ops/r1": { guardian: { turnkeySubOrgId: "sub-1", address: "0x1", status: "active" } },
  };
  return {
    log, calls, storage, stamper,
    env: {
      hash: "#id_token=tok.en.x&state=s1",
      storage, stamper, userId: "u1", now: () => T0 + 1000,
      stripHash: () => log.push("strip"),
      beforePasskey: (g: any) => log.push(`show ${g.address}`),
      api: async (p: string, body: any) => {
        log.push(`api ${p}`);
        calls.push({ path: p, body });
        return answers[p];
      },
      passkeyGet: async (prep: any) => {
        log.push(`passkey ${prep.challenge}`);
        return { authenticatorData: "a", clientDataJSON: "c", signature: "s" };
      },
      ...over,
    },
  };
};

await check("return: strips the token first, sends it with its key, drops the key, then the passkey approves the op", async () => {
  const t = returnEnv();
  const r = await page.finishLogin(t.env);
  assert.equal(r.step, "done", JSON.stringify(r));
  assert.equal(r.guardian.status, "active");
  assert.equal(t.log[0], "strip", "the token leaves the address bar before anything else");
  assert.deepEqual(t.calls[0], { path: "/api/recovery/turnkey/users/u1/guardians", body: { oidcToken: "tok.en.x", publicKey: KEY } });
  assert.ok(t.stamper.calls.includes("clear"), "the key that bound the token is dropped");
  assert.deepEqual(t.log.slice(1), [
    "api /api/recovery/turnkey/users/u1/guardians",
    "api /api/recovery/turnkey/users/u1/guardians/sub-1/add",
    "show 0x1",
    "passkey ch",
    "api /api/recovery/turnkey/users/u1/ops/r1",
  ]);
  assert.deepEqual(t.calls[2].body, { authenticatorData: "a", clientDataJSON: "c", signature: "s" });
  assert.equal(t.storage.getItem(oauth.OAUTH_STATE_KEY), null, "the state is single use");
});

await check("return: a refused state calls no API and keeps no token", async () => {
  const t = returnEnv({ hash: "#id_token=tok.en.x&state=forged" });
  const r = await page.finishLogin(t.env);
  assert.equal(r.step, "error");
  assert.equal(t.calls.length, 0);
  assert.equal(t.log[0], "strip");
  assert.ok(t.stamper.calls.includes("clear"));
});

await check("return: the key is dropped even when the API refuses the token", async () => {
  const t = returnEnv({ api: async () => { throw Object.assign(new Error("login token refused"), { code: "BAD_OIDC_TOKEN" }); } });
  const r = await page.finishLogin(t.env);
  assert.equal(r.step, "error");
  assert.match(r.reason, /refused/);
  assert.ok(t.stamper.calls.includes("clear"));
});

await check("return: a passkey that is dismissed leaves the guardian created, to finish later", async () => {
  const t = returnEnv({ passkeyGet: async () => { throw new Error("The operation either timed out or was not allowed."); } });
  const r = await page.finishLogin(t.env);
  assert.equal(r.step, "created");
  assert.equal(r.guardian.turnkeySubOrgId, "sub-1");
  assert.ok(!t.calls.some((c) => c.path.includes("/ops/")));
});

await check("return: a login the chain already lists needs no passkey", async () => {
  const t = returnEnv();
  const api = t.env.api;
  t.env.api = async (p: string, body: any) => (p.endsWith("/add") ? { guardian: { turnkeySubOrgId: "sub-1", address: "0x1", status: "active" } } : api(p, body));
  const r = await page.finishLogin(t.env);
  assert.equal(r.step, "done");
  assert.ok(!t.log.some((l) => l.startsWith("passkey")));
});

// ---------------------------------------------------------------------------
console.log("approving a recovery");

await check("only /guardian's CSP adds Turnkey's API, and only when given", () => {
  assert.match(guardianPageCsp("https://api.turnkey.com"), /connect-src 'self' https:\/\/api\.turnkey\.com(;|$)/);
  assert.match(guardianPageCsp(), /connect-src 'self'(;|$)/);
  assert.match(CONTENT_SECURITY_POLICY, /connect-src 'self'(;|$)/);
});

const DIGEST = `0x${"ab".repeat(32)}`;
const stampingStamper = () => {
  const stamped: string[] = [];
  return { stamped, stamp: async (body: string) => { stamped.push(body); return { stampHeaderName: "X-Stamp", stampHeaderValue: `stamp-of-${stamped.length}` }; } };
};
const turnkeyFetch = (answers: any[]) => {
  const calls: { url: string; headers: any; body: any }[] = [];
  const fn = async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const a = answers.shift();
    return { ok: a.ok ?? true, status: a.status ?? 200, json: async () => a.body };
  };
  return { calls, fn };
};
const completed = { activity: { id: "act-1", status: "ACTIVITY_STATUS_COMPLETED", result: { signRawPayloadResult: { r: "11".repeat(32), s: "22".repeat(32), v: "01" } } } };

await check("sign_raw_payload: the digest with its 0x, hex encoding, no extra hash, stamped by the browser key", async () => {
  const st = stampingStamper();
  const tf = turnkeyFetch([{ body: completed }]);
  const sig = await signer.signRawPayload({ stamper: st, baseUrl: "https://api.turnkey.com", organizationId: "sub-1", signWith: "0xG", payload: DIGEST, fetchImpl: tf.fn, now: () => 1234 });
  assert.deepEqual(sig, { r: "11".repeat(32), s: "22".repeat(32), v: "01" });
  assert.equal(tf.calls[0].url, "https://api.turnkey.com/public/v1/submit/sign_raw_payload");
  assert.deepEqual(tf.calls[0].body, {
    type: "ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2", timestampMs: "1234", organizationId: "sub-1",
    parameters: { signWith: "0xG", payload: DIGEST, encoding: "PAYLOAD_ENCODING_HEXADECIMAL", hashFunction: "HASH_FUNCTION_NO_OP" },
  });
  assert.equal(tf.calls[0].headers["X-Stamp"], "stamp-of-1");
  assert.equal(st.stamped[0], JSON.stringify(tf.calls[0].body), "the stamp covers exactly the body sent");
});

await check("sign_raw_payload: a pending activity is polled through get_activity until complete", async () => {
  const tf = turnkeyFetch([{ body: { activity: { id: "act-2", status: "ACTIVITY_STATUS_PENDING" } } }, { body: completed }]);
  const sig = await signer.signRawPayload({ stamper: stampingStamper(), baseUrl: "https://t", organizationId: "sub-1", signWith: "0xG", payload: DIGEST, fetchImpl: tf.fn, sleep: async () => {} });
  assert.equal(sig.v, "01");
  assert.equal(tf.calls[1].url, "https://t/public/v1/query/get_activity");
  assert.deepEqual(tf.calls[1].body, { organizationId: "sub-1", activityId: "act-2" });
});

await check("sign_raw_payload: with pollActivity, a pending activity is read through it and stamped once", async () => {
  const st = stampingStamper();
  const tf = turnkeyFetch([{ body: { activity: { id: "act-3", status: "ACTIVITY_STATUS_PENDING" } } }]);
  const polled: string[] = [];
  const sig = await signer.signRawPayload({ stamper: st, baseUrl: "https://t", organizationId: "sub-1", signWith: "0xG", payload: DIGEST, fetchImpl: tf.fn, sleep: async () => {},
    pollActivity: async (id: string) => { polled.push(id); return completed; } });
  assert.equal(sig.v, "01");
  assert.deepEqual(polled, ["act-3"]);
  assert.equal(st.stamped.length, 1, "a passkey stamper prompts once");
});

await check("sign_raw_payload: failed, rejected, refused, endless or malformed answers throw", async () => {
  const run = (answers: any[], payload = DIGEST) =>
    signer.signRawPayload({ stamper: stampingStamper(), baseUrl: "https://t", organizationId: "o", signWith: "0xG", payload, fetchImpl: turnkeyFetch(answers).fn, sleep: async () => {}, poll: { tries: 2, delayMs: 0 } });
  await assert.rejects(run([{ body: { activity: { id: "a", status: "ACTIVITY_STATUS_FAILED" } } }]), /did not sign/);
  await assert.rejects(run([{ body: { activity: { id: "a", status: "ACTIVITY_STATUS_REJECTED" } } }]), /did not sign/);
  await assert.rejects(run([{ ok: false, status: 401, body: { message: "unauthorized" } }]), /refused/);
  const pending = { body: { activity: { id: "a", status: "ACTIVITY_STATUS_PENDING" } } };
  await assert.rejects(run([pending, pending, pending, pending]), /too long/);
  await assert.rejects(run([{ body: { activity: { id: "a", status: "ACTIVITY_STATUS_COMPLETED", result: {} } } }]), /without a signature/);
  await assert.rejects(run([], "0x1234"), /32 bytes/);
});

await check("return: blocked storage, or an answer without a guardian, ends in an error, not a throw", async () => {
  const blocked = returnEnv();
  blocked.env.storage = { getItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); }, setItem() {} };
  const r = await page.finishLogin(blocked.env);
  assert.equal(r?.step, "error");
  const empty = returnEnv();
  const api = empty.env.api;
  empty.env.api = async (p: string, b: any) => (p.endsWith("/guardians") ? {} : api(p, b));
  assert.equal((await page.finishLogin(empty.env)).step, "error");
  assert.equal((await page.finishAdd(undefined, empty.env)).step, "error", "Finish on a row that has gone");
});

// ---- the 1 € bank step and the Zoldenburg op on /guardian -------------------
const enrol = await import(pathToFileURL(path.join(PUB, "guardian/enrolment.js")).href);

await check("bank step: no transfer details before the IBAN is active; then they read as the person's own money", () => {
  const e = { available: true, armed: false, minimumEur: 1 };
  const noIban = enrol.enrolmentHtml(e, { ibanReady: false });
  assert.doesNotMatch(noIban, /data-enrol="new"/);
  assert.match(noIban, /href="\/app#monerium-settings">Get my Zold IBAN/, "the next step is the IBAN, as a button");
  const ready = enrol.enrolmentHtml(e, { ibanReady: true });
  assert.match(ready, /data-enrol="new">Confirm my bank account/);
  assert.match(ready, /nothing is charged/i, "reads as the user's own money, not a fee");
  // The step leads: its line and its button come before the explanation.
  for (const html of [noIban, ready]) {
    assert.ok(html.indexOf("g-step") < html.indexOf("z-btn--primary"), "the step line, then its button");
    assert.ok(html.indexOf("z-btn--primary") < html.indexOf("Why 1 €?"), "the why folds away below the button");
    assert.match(html, /<details class="g-why">/);
  }
  assert.match(enrol.enrolmentHtml({ available: false }), /isn’t open yet/);
  assert.equal(enrol.enrolmentHtml(undefined), "");
});

await check("bank step: the code's details show only for the code this page issued, escaped", () => {
  const e = { available: true, armed: false, minimumEur: 1, codeIssuedAt: "2026-10-11T10:00:00Z", codeExpiresAt: "2026-10-18T10:00:00Z" };
  const issued = { codeIssuedAt: e.codeIssuedAt, memo: "ZOLD <b>X</b>", payTo: { iban: "DE00 TEST", name: "Ada" } };
  const mine = enrol.enrolmentHtml(e, { ibanReady: true, issued });
  assert.match(mine, /ZOLD &lt;b&gt;X&lt;\/b&gt;/);
  assert.match(mine, /I sent it — check now/);
  const stale = enrol.enrolmentHtml(e, { ibanReady: true, issued: { ...issued, codeIssuedAt: "2026-10-01T00:00:00Z" } });
  assert.doesNotMatch(stale, /ZOLD/, "a code replaced since, on another device, is not shown");
  assert.match(stale, /valid until/);
  const armed = enrol.enrolmentHtml({ available: true, armed: true, minimumEur: 1, bankAccountLast4: "1234" });
  assert.match(armed, /ending 1234 is confirmed/);
});

await check("bank step: a new code needs a passkey step-up for exactly that action", async () => {
  const calls: any[] = [];
  const r = await enrol.issueEnrolmentCode({
    userId: "u 1",
    stepUp: async (action: string) => ({ approved: action }),
    api: async (p: string, b: any) => { calls.push([p, b]); return { memo: "M" }; },
  });
  assert.equal(r.memo, "M");
  assert.deepEqual(calls, [["/api/users/u%201/recovery/zoldenburg/enrolment", { stepUp: { approved: "recovery.enrolment" } }]]);
});

await check("bank step: armed, a waiting code, and Monerium's last answer (escaped, only while a code waits)", () => {
  const armed = enrol.enrolmentHtml({ available: true, armed: true, minimumEur: 1, bankAccountLast4: "1234" });
  assert.match(armed, /Changed banks\?/);
  assert.match(armed, /data-enrol="new"/);
  const armedWaiting = enrol.enrolmentHtml({ available: true, armed: true, minimumEur: 1, bankAccountLast4: "1234", codeIssuedAt: "a", codeExpiresAt: "2026-10-18T10:00:00Z", lastCheck: { reason: "<i>x" } });
  assert.doesNotMatch(armedWaiting, /Changed banks/);
  assert.match(armedWaiting, /check now/);
  assert.match(armedWaiting, /role="status">&lt;i&gt;x/);
  assert.doesNotMatch(enrol.enrolmentHtml({ available: true, armed: true, minimumEur: 1, bankAccountLast4: "1", lastCheck: { reason: "STALE-ANSWER" } }), /STALE-ANSWER/, "no answer shown with no code waiting");
});

await check("bank step: a refused step-up issues no code; check asks the check route", async () => {
  const calls: any[] = [];
  const api = async (p: string, b: any) => { calls.push([p, b]); return {}; };
  await assert.rejects(enrol.issueEnrolmentCode({ api, userId: "u1", stepUp: async () => { throw new Error("cancelled"); } }));
  assert.equal(calls.length, 0);
  await enrol.checkEnrolment({ api, userId: "u1" });
  assert.deepEqual(calls, [["/api/users/u1/recovery/zoldenburg/enrolment/check", {}]]);
});

await check("bank step: a check clears the shown code only once confirmed with none waiting", () => {
  const issued = { memo: "M" };
  const done = enrol.afterCheck({ armed: true }, issued);
  assert.equal(done.issued, null);
  assert.match(done.message.text, /confirmed/);
  assert.equal(enrol.afterCheck({ armed: true, codeIssuedAt: "a" }, issued).issued, issued, "re-enrolling: the new code still waits");
  assert.equal(enrol.afterCheck({ armed: false }, issued).issued, issued);
  assert.equal(enrol.afterCheck({ armed: false }, issued).message, null);
});

const fakeButton = (text: string) => ({ textContent: text, attrs: {} as Record<string, string>,
  getAttribute(k: string) { return this.attrs[k] ?? null; }, setAttribute(k: string, v: string) { this.attrs[k] = v; }, removeAttribute(k: string) { delete this.attrs[k]; } });

await check("adding Zoldenburg: after the passkey the button says it is working and is read out; a second click does nothing", async () => {
  const btn = fakeButton("Choose Zoldenburg");
  const announced: string[] = [];
  let during: any = null, submits = 0;
  const api = async (p: string) => {
    if (p.endsWith("/ops/x")) {
      submits++;
      during = { text: btn.textContent, busy: btn.getAttribute("aria-disabled") };
      await second();
      return {};
    }
    return { challenge: "c", credentialId: "k", submitTo: "/api/users/u1/recovery/zoldenburg/ops/x" };
  };
  const click = page.oneAtATime(btn, () => page.zoldenburgOp(true, btn, { api, userId: "u1", passkeyGet: async () => ({}), announce: (m: string) => announced.push(m) }));
  const second = click;
  await click();
  assert.equal(submits, 1, "the click during the operation did nothing");
  assert.match(during.text, /^Adding Zoldenburg to your wallet…/);
  assert.equal(during.busy, "true", "aria-disabled, so it keeps focus");
  assert.ok(announced.some((m) => /^Adding Zoldenburg to your wallet/.test(m)), "read out, not only drawn");
  assert.equal(btn.textContent, "Choose Zoldenburg");
  assert.equal(btn.getAttribute("aria-disabled"), null);
});

await check("one action at a time on the page: a second button's click while the first runs does nothing", async () => {
  const lock = { busy: false };
  const a = fakeButton("Check"), b = fakeButton("New code");
  let runs = 0, release: () => void = () => {};
  const first = page.oneAtATime(a, () => { runs++; return new Promise<void>((r) => { release = r; }); }, lock);
  const second = page.oneAtATime(b, async () => { runs++; }, lock);
  const pending = first();
  await second();
  assert.equal(runs, 1, "the other button waited");
  release();
  await pending;
  await second();
  assert.equal(runs, 2, "free again once the first is done");
});

const approveEnv = (over: Record<string, any> = {}) => {
  const storage = memoryStorage();
  storage.setItem(oauth.OAUTH_STATE_KEY, stored());
  const stamper = fakeStamper();
  stamper.key = KEY;
  const log: string[] = [];
  const calls: { path: string; body: any; headers: any }[] = [];
  const answers: Record<string, any> = {
    "/api/recovery/turnkey/login": { session: "jwt", subOrgId: "sub-1", address: "0xG" },
    "/api/recovery/turnkey/requests/rq1/digest": { digest: DIGEST },
    "/api/recovery/turnkey/requests/rq1/signature": { id: "rq1", status: "GRACE_PERIOD" },
  };
  return {
    log, calls, stamper,
    env: {
      hash: "#id_token=tok.en.x&state=s1", storage, stamper, now: () => T0 + 1000,
      recovery: { requestId: "rq1", secret: "sec" }, turnkeyApi: "https://api.turnkey.com",
      stripHash: () => log.push("strip"),
      api: async (p: string, body: any, headers: any = {}) => {
        log.push(`api ${p}`);
        calls.push({ path: p, body, headers });
        return answers[p];
      },
      sign: async (args: any) => {
        log.push(`sign ${args.organizationId} ${args.signWith} ${args.payload}`);
        return { r: "11", s: "22", v: "01" };
      },
      ...over,
    },
  };
};

await check("approve: strip, Turnkey session with the bound key, digest, sign with that sub-org, relay, drop the key", async () => {
  const t = approveEnv();
  const r = await approve.finishApprove(t.env);
  assert.equal(r.step, "approved", JSON.stringify(r));
  assert.equal(r.request.status, "GRACE_PERIOD");
  assert.deepEqual(t.log, [
    "strip",
    "api /api/recovery/turnkey/login",
    "api /api/recovery/turnkey/requests/rq1/digest",
    `sign sub-1 0xG ${DIGEST}`,
    "api /api/recovery/turnkey/requests/rq1/signature",
  ]);
  assert.deepEqual(t.calls[0].body, { oidcToken: "tok.en.x", publicKey: KEY });
  assert.equal(t.calls[1].headers["x-recovery-secret"], "sec");
  assert.deepEqual(t.calls[2].body, { r: "11", s: "22", v: "01" });
  assert.equal(t.calls[2].headers["x-recovery-secret"], "sec");
  assert.ok(t.stamper.calls.includes("clear"));
});

await check("approve: a login that is not the request's guardian is refused by the API and named in plain words", async () => {
  const t = approveEnv();
  const api = t.env.api;
  t.env.api = async (p: string, b: any, h: any) => {
    if (p.endsWith("/login")) return { session: "jwt", subOrgId: "sub-OTHER", address: "0xO" };
    if (p.endsWith("/signature")) throw Object.assign(new Error("this signature is not from the guardian on the account"), { code: "WRONG_SIGNER" });
    return api(p, b, h);
  };
  const r = await approve.finishApprove(t.env);
  assert.equal(r.step, "error");
  assert.match(r.reason, /different login from your backup login/);
  assert.ok(t.log.includes(`sign sub-OTHER 0xO ${DIGEST}`), "it signs with the login's own key, which the API refuses");
  assert.ok(t.stamper.calls.includes("clear"));
});

await check("approve: blocked storage ends in an error, not a throw", async () => {
  const t = approveEnv();
  t.env.storage = { getItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); }, setItem() {} };
  const r = await approve.finishApprove(t.env);
  assert.equal(r?.step, "error");
  assert.equal(t.calls.length, 0);
});

await check("approve: a refused state or a refused signature ends in an error, key dropped", async () => {
  const forged = approveEnv({ hash: "#id_token=tok.en.x&state=forged" });
  assert.equal((await approve.finishApprove(forged.env)).step, "error");
  assert.equal(forged.calls.length, 0);
  assert.ok(forged.stamper.calls.includes("clear"));
  const refused = approveEnv();
  const api = refused.env.api;
  refused.env.api = async (p: string, b: any, h: any) => {
    if (p.endsWith("/signature")) throw new Error("this signature is not from the guardian on the account");
    return api(p, b, h);
  };
  const r = await approve.finishApprove(refused.env);
  assert.equal(r.step, "error");
  assert.match(r.reason, /not from the guardian/);
  assert.ok(refused.stamper.calls.includes("clear"));
});

// ---------------------------------------------------------------------------
console.log("/recovery flow");

await check("a login started on /recovery comes back to /recovery", async () => {
  let went = "";
  await oauth.startLogin("google", { stamper: fakeStamper(), storage: memoryStorage(), origin: ORIGIN, logins: { google: "g.apps.googleusercontent.com" }, returnPath: "/recovery", go: (u: string) => (went = u), now: () => T0 });
  assert.equal(new URL(went).searchParams.get("redirect_uri"), `${ORIGIN}/recovery`);
});

await check("guardians are tried in order — codes, Zoldenburg, Google/Apple — only those the deployment offers", () => {
  assert.deepEqual(flow.routesFor({ emailSmsRecovery: true, zoldenburgRecovery: true, turnkeyGuardians: true }).map((r: any) => r.mode), ["candide", "zoldenburg", "turnkey"]);
  assert.deepEqual(flow.routesFor({ turnkeyGuardians: true }).map((r: any) => r.path), ["/api/recovery/turnkey/requests"]);
  assert.deepEqual(flow.routesFor({}), []);
});

await check("start falls through on 404 to the next guardian, and stops on any other refusal", async () => {
  const tried: string[] = [];
  const api = async (p: string, body: any) => {
    tried.push(p);
    if (!p.includes("turnkey")) throw Object.assign(new Error("recovery not found"), { status: 404 });
    return { id: "rq1", status: "PASSKEY_PENDING", body };
  };
  const r = await flow.startRecovery("a@b.c", { api, caps: { emailSmsRecovery: true, zoldenburgRecovery: true, turnkeyGuardians: true }, secret: "sec" });
  assert.equal(r.mode, "turnkey");
  assert.deepEqual(tried, ["/api/recovery/candide", "/api/recovery/zoldenburg", "/api/recovery/turnkey/requests"]);
  assert.deepEqual(r.request.body, { email: "a@b.c", recoverySecret: "sec" });
  const busy = async () => { throw Object.assign(new Error("in progress"), { status: 409, code: "RECOVERY_IN_PROGRESS" }); };
  await assert.rejects(flow.startRecovery("a@b.c", { api: busy, caps: { emailSmsRecovery: true, zoldenburgRecovery: true } }), /in progress/);
  await assert.rejects(flow.startRecovery("a@b.c", { api, caps: {} }), /isn’t available/);
});

await check("each state opens its screen; an ended request goes back to the email step", () => {
  const cases: [string, string, string][] = [
    ["candide", "PASSKEY_PENDING", "passkey"], ["candide", "OTP_PENDING", "codes"], ["zoldenburg", "REVIEW_PENDING", "zoldenburg"],
    ["turnkey", "REVIEW_PENDING", "approve"], ["turnkey", "GRACE_PERIOD", "wait"], ["zoldenburg", "FINALIZED", "done"],
    ["turnkey", "CANCELED", "email"], ["candide", "EXPIRED", "email"],
  ];
  for (const [mode, status, screen] of cases) assert.equal(flow.screenFor(mode, { status }), screen, `${mode} ${status}`);
  assert.equal(flow.screenFor("turnkey", null), "email");
  assert.match(flow.endedText({ status: "CANCELED" }), /stopped/);
});

await check("request paths and the waiting period, per guardian", () => {
  assert.equal(flow.requestPath("turnkey", "rq1", "/finalize"), "/api/recovery/turnkey/requests/rq1/finalize");
  assert.equal(flow.requestPath("zoldenburg", "rq1"), "/api/recovery/zoldenburg/rq1");
  assert.equal(flow.finalizeAfter({ turnkey: { finalizeAfter: "2026-10-13T09:00:00Z" } })?.toISOString(), "2026-10-13T09:00:00.000Z");
  assert.equal(flow.finalizeAfter({}), null);
  assert.equal(flow.currentAuth({ candide: { auths: [{ verified: true }, { verified: false }] } }), 1);
});

await check("the secret is kept per email, in the same place /app kept it", () => {
  const st = memoryStorage();
  assert.equal(flow.SECRET_KEY, "zold-recovery-secret");
  flow.saveFor(st, flow.SECRET_KEY, "A@B.c", "sec");
  assert.equal(flow.savedFor(st, flow.SECRET_KEY, "a@b.C"), "sec");
  flow.saveFor(st, flow.SECRET_KEY, "a@b.c", "");
  assert.equal(flow.savedFor(st, flow.SECRET_KEY, "a@b.c"), "");
});

await check("recovery makes a discoverable account passkey: sign-in asks with no allowCredentials", () => {
  const o = recoveryPage.passkeyCreateOptions({ challenge: "AQID", email: "a@b.c", handle: "BAUG", rpId: "zoldhq.com" }).publicKey;
  assert.deepEqual(o.authenticatorSelection, { residentKey: "required", requireResidentKey: true, userVerification: "required" });
  assert.deepEqual(o.pubKeyCredParams, [{ type: "public-key", alg: -7 }], "P-256 only, to own a Safe");
  assert.deepEqual(o.rp, { name: "Zold", id: "zoldhq.com" });
  assert.deepEqual([...o.challenge], [1, 2, 3]);
  assert.deepEqual([...o.user.id], [4, 5, 6], "the handle is the one given");
  assert.equal(o.user.name, "a@b.c");
  assert.deepEqual(o.extensions, { prf: {} });
  assert.equal(o.excludeCredentials, undefined);
  // makePasskey hands these options to create() as they are.
  const src = readFileSync(path.join(PUB, "recovery/main.js"), "utf8");
  const make = src.slice(src.indexOf("const makePasskey"), src.indexOf("const start ="));
  assert.match(make, /create: async \(handle\) => \{\n\s*const options = passkeyCreateOptions\(\{ challenge: s\.request\.registerChallenge, email: s\.email, handle, rpId: location\.hostname \}\);\n\s*const cred = await navigator\.credentials\.create\(options\)/);
  assert.equal(make.match(/navigator\.credentials\.create\(/g)?.length, 1);
});

await check("a retried recovery reuses its passkey handle, so a security key replaces its own passkey", () => {
  const st = memoryStorage();
  let n = 0;
  const random = () => new Uint8Array(16).fill(++n);
  const first = flow.recoveryHandle(st, "A@B.c", random);
  assert.equal(first, Buffer.from(new Uint8Array(16).fill(1)).toString("base64url"));
  assert.equal(flow.recoveryHandle(st, "a@b.C", random), first, "the same recovery, after a failed attempt");
  assert.equal(n, 1, "no new handle drawn");
  assert.notEqual(flow.recoveryHandle(st, "other@b.c", random), first, "another account's recovery has its own");
  flow.saveFor(st, flow.HANDLE_KEY, "a@b.c", "");
  assert.notEqual(flow.recoveryHandle(st, "a@b.c", random), first, "once done, the next recovery starts a new one");
  // Done clears it, beside the secret.
  const src = readFileSync(path.join(PUB, "recovery/main.js"), "utf8");
  assert.match(src, /saveFor\(localStorage, SECRET_KEY, s\.email, ""\);\n\s*saveFor\(localStorage, TICKET_KEY, s\.email, ""\);\n\s*saveFor\(localStorage, HANDLE_KEY, s\.email, ""\);\n\s*saveFor\(localStorage, SUBMIT_KEY, s\.email, ""\);/);
});

await check("a handle is not reused once a request has a registered passkey (the sweep may finalise it unseen)", () => {
  const st = memoryStorage();
  let n = 0;
  const random = () => new Uint8Array(16).fill(++n);
  const first = flow.recoveryHandle(st, "a@b.c", random);
  // A refused submit leaves the request waiting for its passkey: the retry keeps the handle.
  assert.deepEqual(flow.passkeySubmitted(st, "a@b.c", { status: "PASSKEY_PENDING" }), { status: "PASSKEY_PENDING" });
  assert.equal(flow.recoveryHandle(st, "a@b.c", random), first);
  // Accepted: that passkey is the request's owner now, so a later recovery must not replace it.
  for (const status of ["OTP_PENDING", "GRACE_PERIOD", "KYC_PENDING", "REVIEW_PENDING"]) {
    flow.recoveryHandle(st, "a@b.c", random);
    flow.passkeySubmitted(st, "a@b.c", { status });
    assert.equal(flow.savedFor(st, flow.HANDLE_KEY, "a@b.c"), "", status);
  }
  assert.notEqual(flow.recoveryHandle(st, "a@b.c", random), first);
  // submitPasskey runs the submit's answer through it, and a resumed request too.
  const src = readFileSync(path.join(PUB, "recovery/flow.js"), "utf8");
  assert.match(src, /saveFor\(storage, SUBMIT_KEY, email, ""\);\n\s*return passkeySubmitted\(storage, email, answer\);/);
  // The page runs every request it is handed through it: an answer (after), and a
  // request resumed after a reload (boot), which a lost submit answer leaves at OTP_PENDING.
  const main = readFileSync(path.join(PUB, "recovery/main.js"), "utf8");
  const after = main.slice(main.indexOf("const after = (mode, request) => {"), main.indexOf("const makePasskey"));
  assert.match(after, /s\.request = passkeySubmitted\(localStorage, s\.email, request\);/);
  const boot = main.slice(main.indexOf("Back in this tab mid-recovery"));
  assert.match(boot, /s\.request = passkeySubmitted\(localStorage, s\.email, request\);/);
  assert.match(main, /if \(request\.status === "PASSKEY_PENDING"\) request = await makePasskey\(\);\n\s*after\(mode, request\);/);
});

await check("a resumed OTP_PENDING request forgets the accepted passkey's handle; a new request does not reuse an uncertain one", async () => {
  const st = memoryStorage();
  let n = 0;
  const random = () => new Uint8Array(16).fill(++n);
  // The submit's answer was lost; the reload resumes the request at OTP_PENDING.
  const first = flow.recoveryHandle(st, "a@b.c", random);
  flow.saveFor(st, flow.SUBMIT_KEY, "a@b.c", "rc1");
  flow.passkeySubmitted(st, "a@b.c", { id: "rc1", status: "OTP_PENDING" });
  assert.equal(flow.savedFor(st, flow.HANDLE_KEY, "a@b.c"), "");
  assert.equal(flow.savedFor(st, flow.SUBMIT_KEY, "a@b.c"), "");
  // The tab never came back, and a later recovery starts a new request: the
  // old submit may have been accepted, so its handle is not reused.
  const old = flow.recoveryHandle(st, "a@b.c", random);
  flow.saveFor(st, flow.SUBMIT_KEY, "a@b.c", "rq-old");
  const handles: string[] = [];
  const io = {
    create: async (h: string) => { handles.push(h); return { credentialId: "c", attestation: "a", clientDataJSON: "c" }; },
    read: async () => { throw new Error("not this request's submit"); },
    submit: async () => ({ id: "rq-new", status: "REVIEW_PENDING" }),
  };
  await flow.submitPasskey(st, "a@b.c", { id: "rq-new", status: "PASSKEY_PENDING" }, io);
  assert.notEqual(handles[0], old);
  assert.notEqual(handles[0], first);
});

await check("a stale tab's refused passkey submit leaves the accepted OTP ticket in place", async () => {
  const st = memoryStorage();
  // Tab A's submit was accepted with ticket t1 and is on the code step.
  flow.saveFor(st, flow.TICKET_KEY, "a@b.c", "t1");
  // Tab B still shows the passkey screen; the server says the request moved on.
  const io = {
    create: async () => ({ credentialId: "c", attestation: "a", clientDataJSON: "c" }),
    read: async () => ({ id: "rc1", status: "OTP_PENDING" }),
    submit: async () => { throw Object.assign(new Error("recovery is OTP_PENDING"), { status: 409 }); },
  };
  const request = { id: "rc1", mode: "candide", status: "PASSKEY_PENDING", submitTo: "/x" };
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io), /OTP_PENDING/);
  assert.equal(flow.savedFor(st, flow.TICKET_KEY, "a@b.c"), "t1", "the refused submit's ticket was never stored");
  // A lost answer (no status) keeps the new ticket: the server may hold it.
  io.submit = async () => { throw new TypeError("Failed to fetch"); };
  flow.saveFor(st, flow.SUBMIT_KEY, "a@b.c", "");
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io), TypeError);
  assert.notEqual(flow.savedFor(st, flow.TICKET_KEY, "a@b.c"), "t1");
});

await check("a refused submit puts its snapshot back only if the slot still holds its own ticket", async () => {
  const st = memoryStorage();
  // Tabs A and B both run the ceremony before either submit; B's is accepted
  // and B saves its ticket. A's 409 then lands: putting A's snapshot ("") back
  // would delete the ticket B's codes are checked against.
  let tabB = "";
  const io = {
    create: async () => ({ credentialId: "c", attestation: "a", clientDataJSON: "c" }),
    read: async () => ({ id: "rc1", status: "OTP_PENDING" }),
    submit: async () => {
      tabB = "tB";
      flow.saveFor(st, flow.TICKET_KEY, "a@b.c", tabB);
      throw Object.assign(new Error("recovery is OTP_PENDING"), { status: 409 });
    },
  };
  const request = { id: "rc1", mode: "candide", status: "PASSKEY_PENDING", submitTo: "/x" };
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io), /OTP_PENDING/);
  assert.equal(flow.savedFor(st, flow.TICKET_KEY, "a@b.c"), "tB", "the winning tab's ticket was deleted");
});

await check("a passkey submit whose answer was lost is re-read before any retry: no second passkey over the accepted one", async () => {
  // A fake server: the submit is accepted, then its answer is lost on the way back.
  const server = (opts: { lose?: boolean; refuse?: number } = {}) => {
    const s = { status: "PASSKEY_PENDING", creates: [] as string[], reads: 0, submits: 0, readFails: false, ...opts };
    const io = {
      create: async (handle: string) => { s.creates.push(handle); return { credentialId: `cred-${s.creates.length}`, attestation: "a", clientDataJSON: "c" }; },
      read: async () => {
        s.reads++;
        if (s.readFails) throw new TypeError("Failed to fetch");
        return { id: "rq1", status: s.status };
      },
      submit: async () => {
        s.submits++;
        if (s.status !== "PASSKEY_PENDING") throw Object.assign(new Error("recovery is REVIEW_PENDING"), { status: 409 });
        if (s.refuse) { const status = s.refuse; s.refuse = 0; throw Object.assign(new Error("refused"), { status }); }
        s.status = "REVIEW_PENDING";
        if (s.lose) { s.lose = false; throw new TypeError("Failed to fetch"); }
        return { id: "rq1", status: s.status };
      },
    };
    return { s, io };
  };
  const request = { id: "rq1", status: "PASSKEY_PENDING", submitTo: "/x", registerChallenge: "AQID" };

  // Accepted, answer lost, then retried: the retry re-reads and resumes without a ceremony.
  let st = memoryStorage();
  let { s, io } = server({ lose: true });
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io), TypeError);
  assert.equal(flow.savedFor(st, flow.SUBMIT_KEY, "A@b.c"), "rq1", "the uncertain submit is remembered per request");
  const resumed = await flow.submitPasskey(st, "a@b.c", request, io);
  assert.equal(resumed.status, "REVIEW_PENDING");
  assert.equal(s.creates.length, 1, "no second credential made over the accepted one");
  assert.equal(s.submits, 1);
  assert.equal(flow.savedFor(st, flow.HANDLE_KEY, "a@b.c"), "", "the accepted passkey's handle is forgotten");
  assert.equal(flow.savedFor(st, flow.SUBMIT_KEY, "a@b.c"), "");

  // The same after a reload: the marker is in storage, not in the page.
  st = memoryStorage();
  ({ s, io } = server({ lose: true }));
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io));
  const reloaded = memoryStorage();
  for (const k of [flow.HANDLE_KEY, flow.SUBMIT_KEY]) reloaded.setItem(k, st.getItem(k)!);
  assert.equal((await flow.submitPasskey(reloaded, "a@b.c", request, io)).status, "REVIEW_PENDING");
  assert.equal(s.creates.length, 1);

  // The re-read fails too: still unresolved, so no ceremony either.
  st = memoryStorage();
  ({ s, io } = server({ lose: true }));
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io));
  s.readFails = true;
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io), TypeError);
  assert.equal(s.creates.length, 1);
  assert.equal(flow.savedFor(st, flow.SUBMIT_KEY, "a@b.c"), "rq1");

  // Lost before the server saw it (still PASSKEY_PENDING on re-read): one more ceremony, same handle.
  st = memoryStorage();
  ({ s, io } = server());
  io.submit = async () => { s.submits++; throw new TypeError("Failed to fetch"); };
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io));
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io));
  assert.equal(s.reads, 1, "the uncertain submit is re-read before the next ceremony");
  assert.equal(flow.savedFor(st, flow.SUBMIT_KEY, "a@b.c"), "rq1", "and the second is uncertain too");
  assert.equal(s.creates.length, 2);
  assert.equal(s.creates[0], s.creates[1], "the authenticator replaces its own refused passkey");

  // A definite refusal (400, request still waiting): the retry reuses the handle without a re-read.
  st = memoryStorage();
  ({ s, io } = server({ refuse: 400 }));
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io), /refused/);
  assert.equal(flow.savedFor(st, flow.SUBMIT_KEY, "a@b.c"), "");
  assert.equal((await flow.submitPasskey(st, "a@b.c", request, io)).status, "REVIEW_PENDING");
  assert.equal(s.reads, 0);
  assert.equal(s.creates[0], s.creates[1]);

  // A 409 (the request moved on) is not a refusal of this passkey: unresolved, re-read first.
  st = memoryStorage();
  ({ s, io } = server({ refuse: 409 }));
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io));
  assert.equal(flow.savedFor(st, flow.SUBMIT_KEY, "a@b.c"), "rq1");

  // The page submits through it, reading the same request back.
  const src = readFileSync(path.join(PUB, "recovery/main.js"), "utf8");
  const make = src.slice(src.indexOf("const makePasskey"), src.indexOf("const start ="));
  assert.match(make, /submitPasskey\(localStorage, s\.email, s\.request, \{/);
  assert.match(make, /read: \(r\) => api\(requestPath\(s\.mode, r\.id\), undefined, auth\(\)\)/);
});

await check("a Candide passkey submit still waiting on the guardian is not retried; its OTP ticket is kept before it is sent", async () => {
  const st = memoryStorage();
  const sent: any[] = [];
  let creates = 0;
  const state = { status: "PASSKEY_PENDING", passkeySubmitting: true };
  const io = {
    create: async () => { creates++; return { credentialId: `cred-${creates}`, attestation: "a", clientDataJSON: "c" }; },
    read: async () => ({ id: "rc1", mode: "candide", ...state }),
    // The guardian is slow: the answer never comes back to this page.
    submit: async (_r: unknown, body: any) => { sent.push(body); throw new TypeError("Failed to fetch"); },
  };
  const request = { id: "rc1", mode: "candide", status: "PASSKEY_PENDING", submitTo: "/x", registerChallenge: "AQID" };
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io), TypeError);
  assert.match(sent[0].otpTicket, /^[A-Za-z0-9_-]{43}$/, "32 random bytes, made in this browser");
  assert.equal(flow.savedFor(st, flow.TICKET_KEY, "a@b.c"), sent[0].otpTicket, "kept before the answer, which may be lost");
  // Retry while the server still has the first submit in flight: no second ceremony.
  await assert.rejects(flow.submitPasskey(st, "a@b.c", request, io), new RegExp(flow.STILL_CHECKING.slice(0, 20)));
  assert.equal(creates, 1, "no passkey made over the one being recorded");
  assert.equal(flow.savedFor(st, flow.SUBMIT_KEY, "a@b.c"), "rc1", "still unresolved");
  // The first one landed: the page goes on to the codes with the ticket it kept.
  Object.assign(state, { status: "OTP_PENDING", passkeySubmitting: undefined });
  assert.equal((await flow.submitPasskey(st, "a@b.c", request, io)).status, "OTP_PENDING");
  assert.equal(creates, 1);
  assert.equal(flow.savedFor(st, flow.TICKET_KEY, "a@b.c"), sent[0].otpTicket);
  // Other guardians have no ticket.
  const tk = memoryStorage();
  await assert.rejects(flow.submitPasskey(tk, "a@b.c", { ...request, mode: "turnkey" }, io));
  assert.equal(sent[1].otpTicket, undefined);
  assert.equal(flow.savedFor(tk, flow.TICKET_KEY, "a@b.c"), "");
});

await check("a refused recovery passkey says why: a security key that can't save it is named", async () => {
  const words = await import(pathToFileURL(path.join(PUB, "guardian/device-words.js")).href);
  const named = (name: string) => Object.assign(new Error("raw"), { name });
  assert.match(words.passkeyRefusal(named("NotAllowedError"), true), /your security key couldn’t save the passkey/);
  assert.match(words.passkeyRefusal(named("ConstraintError"), true), /it may be full/);
  assert.equal(words.passkeyRefusal(named("NotAllowedError"), false), "The passkey prompt was cancelled, or it timed out. Try again when you’re ready.");
  assert.equal(words.passkeyRefusal(named("TypeError"), true), null, "any other error keeps its own message");
  const src = readFileSync(path.join(PUB, "recovery/main.js"), "utf8");
  assert.match(src, /s\.error = passkeyRefusal\(e, e\?\.passkeyCreate\) \|\| e\?\.message \|\| String\(e\);/);
  assert.match(src, /navigator\.credentials\.create\(options\)\.catch\(\(e\) => \{\n\s*if \(e && typeof e === "object"\) e\.passkeyCreate = true;\n\s*throw e;/);
});

// ---------------------------------------------------------------------------
console.log("/guardian changes");

await check("a guardian change: prepare, passkey, submit; an answer without a challenge needed no op", async () => {
  const calls: string[] = [];
  const api = async (p: string, body: any) => {
    calls.push(`${p} ${JSON.stringify(body)}`);
    return p.endsWith("/ops/r1") ? { ok: true } : { challenge: "ch", credentialId: "c", rpId: "localhost", submitTo: "/api/x/ops/r1" };
  };
  const r = await page.runPasskeyOp("/api/users/u1/recovery/zoldenburg", { acknowledged: true }, { api, passkeyGet: async () => ({ signature: "s" }) });
  assert.deepEqual(r, { ok: true, result: { ok: true } });
  assert.deepEqual(calls, ['/api/users/u1/recovery/zoldenburg {"acknowledged":true}', '/api/x/ops/r1 {"signature":"s"}']);
  const none = await page.runPasskeyOp("/api/x/remove", {}, { api: async () => ({ removed: true }), passkeyGet: async () => { throw new Error("not asked"); } });
  assert.deepEqual(none, { ok: true, result: { removed: true } });
});

await check("a guardian change: a dismissed passkey or a refusal changes nothing and says so", async () => {
  const api = async () => ({ challenge: "ch", submitTo: "/x" });
  const dismissed = await page.runPasskeyOp("/p", {}, { api, passkeyGet: async () => { throw new Error("NotAllowedError"); } });
  assert.equal(dismissed.ok, false);
  assert.match(dismissed.reason, /cancelled/);
  const refused = await page.runPasskeyOp("/p", {}, { api: async () => { throw new Error("remove your backup login first — one guardian at a time"); }, passkeyGet: async () => ({}) });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /one guardian at a time/);
});

await check("a guardian change: an empty answer (a gate's page read as {}) is never a success", async () => {
  const r = await page.runPasskeyOp("/api/users/u1/recovery/zoldenburg", { acknowledged: true }, { api: async () => ({}), passkeyGet: async () => { throw new Error("not asked"); } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /check before you try it again/);
  const btn = { textContent: "Add Zoldenburg" };
  const op = await page.zoldenburgOp(true, btn, { api: async () => ({}), userId: "u1", passkeyGet: async () => ({}) });
  assert.equal(op.ok, false, "never 'Zoldenburg is added.'");
});

// ---------------------------------------------------------------------------
console.log("answers Zold did not write");

const gateFetch = (answer: { status: number; type?: string; contentType?: string | null; body?: unknown }) => {
  const seen: any[] = [];
  const fetchFn = async (p: string, init: any) => {
    seen.push({ p, init });
    const contentType = answer.contentType === undefined ? "application/json" : answer.contentType;
    const text = answer.body === undefined ? "" : typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
    return {
      status: answer.status, ok: answer.status >= 200 && answer.status < 300, type: answer.type ?? "basic",
      headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? contentType : null) },
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };
  return { fetchFn, seen };
};
const GATE_PAGE = { status: 200, contentType: "text/html; charset=utf-8", body: "<html>Sign in</html>" };
/** Lost or unlabelled answers: an empty 200, and a page with no content-type. */
const LOST = [{ status: 200, body: "" }, { status: 200, body: " \n" }, { status: 200, contentType: null }, { status: 200, contentType: null, body: "<html>Sign in</html>" }];

await check("/guardian: a gate's HTML 200, a bare 401 or a redirect rejects; Zold's own answers pass", async () => {
  for (const a of [GATE_PAGE, ...LOST, { status: 401, body: {} }, { status: 0, type: "opaqueredirect" }]) {
    const { fetchFn } = gateFetch(a);
    await assert.rejects(page.apiWith("tok", fetchFn)("/api/session"), (e: any) => e.foreign === true && /try again in a minute/.test(e.message), JSON.stringify(a));
  }
  for (const a of LOST) {
    const { fetchFn } = gateFetch(a);
    await assert.rejects(page.apiWith("tok", fetchFn)("/api/users/u1/recovery/zoldenburg", { acknowledged: true }), (e: any) => e.foreign === true && /check before/.test(e.message), JSON.stringify(a));
  }
  const { fetchFn: write } = gateFetch(GATE_PAGE);
  await assert.rejects(page.apiWith("tok", write)("/api/users/u1/recovery/zoldenburg", { acknowledged: true }), (e: any) => e.foreign === true && /check before/.test(e.message));
  const { fetchFn: refused } = gateFetch({ status: 401, body: { error: "session expired" } });
  await assert.rejects(page.apiWith("tok", refused)("/api/session"), (e: any) => !e.foreign && e.status === 401 && e.message === "session expired");
  const { fetchFn: ok, seen } = gateFetch({ status: 200, body: { id: "u1" } });
  assert.deepEqual(await page.apiWith("tok", ok)("/api/session"), { id: "u1" });
  assert.equal(seen[0].init.redirect, "manual", "a redirect to a login is seen, not followed");
});

await check("/recovery: a gate's HTML 200 rejects, and starting says so instead of 'this recovery can't continue'", async () => {
  const { fetchFn } = gateFetch(GATE_PAGE);
  const api = recoveryPage.apiOver(fetchFn);
  await assert.rejects(api("/api/recovery/zoldenburg/r1", undefined, {}), (e: any) => e.foreign === true && /try again in a minute/.test(e.message));
  await assert.rejects(
    flow.startRecovery("a@b.c", { api, caps: { zoldenburgRecovery: true }, secret: "" }),
    (e: any) => e.foreign === true && /check before/.test(e.message) && !/can.t continue/.test(e.message),
  );
  for (const a of LOST) {
    const lost = recoveryPage.apiOver(gateFetch(a).fetchFn);
    await assert.rejects(lost("/api/recovery/zoldenburg/r1", undefined, {}), (e: any) => e.foreign === true && /try again in a minute/.test(e.message), JSON.stringify(a));
    await assert.rejects(lost("/api/recovery/zoldenburg", { email: "a@b.c" }, {}), (e: any) => e.foreign === true && /check before/.test(e.message), JSON.stringify(a));
  }
  const { fetchFn: unlabelled } = gateFetch({ status: 200, contentType: null, body: { id: "r1" } });
  assert.deepEqual(await recoveryPage.apiOver(unlabelled)("/api/recovery/zoldenburg/r1"), { id: "r1" }, "Zold's JSON passes without a content-type");
  const { fetchFn: zold } = gateFetch({ status: 404, body: { error: "recovery not found" } });
  await assert.rejects(recoveryPage.apiOver(zold)("/api/recovery/zoldenburg/r1"), (e: any) => !e.foreign && e.status === 404);
});

await check("/recovery and /guardian: a health answer with no capabilities is not an answer", async () => {
  for (const a of [{ status: 200, body: {} }, { status: 200, body: "" }, GATE_PAGE, { status: 200, body: { ok: true } }]) {
    assert.equal(await foreignAnswer.readHealth(gateFetch(a).fetchFn), null, JSON.stringify(a));
  }
  const { fetchFn, seen } = gateFetch({ status: 200, body: { capabilities: {} } });
  assert.deepEqual(await foreignAnswer.readHealth(fetchFn), { capabilities: {} }, "Zold's answer with every capability off still reads as off");
  assert.equal(seen[0].p, "/api/health");
});

console.log("email and passkey logins");

await check("the email login signature is Turnkey's own message, signed raw by the token's key", async () => {
  const token = `h.${Buffer.from(JSON.stringify({ id: "tok-1", public_key: "02ab", contact: "m@example.com" })).toString("base64url")}.s`;
  const signed: unknown[] = [];
  const sig = await logins.emailLoginSignature({ sign: async (m: string, f: string) => (signed.push([m, f]), "r||s") }, token);
  const message = '{"login":{"publicKey":"02ab"},"tokenId":"tok-1","type":"USAGE_TYPE_LOGIN"}';
  assert.deepEqual(signed, [[message, "raw"]]);
  assert.deepEqual(sig, { publicKey: "02ab", scheme: "CLIENT_SIGNATURE_SCHEME_API_P256", message, signature: "r||s" });
});

await check("an email code is sealed with a fresh key, and only the sealed bundle reaches our API", async () => {
  const posted: any[] = [];
  const stamper = { init: async () => {}, resetKeyPair: async () => {}, getPublicKey: () => "03cd" };
  const api = async (p: string, body: any) => (posted.push([p, body]), { verificationToken: "tok" });
  await assert.rejects(logins.emailCodeToToken({ api, stamper, encrypt: async () => "x", otp: {}, code: "12a456" }), /6 digits/);
  const tok = await logins.emailCodeToToken({ api, stamper, encrypt: async (code: string, target: string, key: string) => `sealed(${code},${target},${key})`, otp: { otpId: "o1", otpEncryptionTargetBundle: "T" }, code: "123456" });
  assert.equal(tok, "tok");
  assert.deepEqual(posted, [["/api/recovery/turnkey/email/verify", { otpId: "o1", encryptedOtpBundle: "sealed(123456,T,03cd)" }]]);
  assert.ok(!JSON.stringify(posted).includes('"123456"'), "the plain code is never sent");
});

await check("a recovery passkey comes back in Turnkey's attestation shape", async () => {
  const bytes = (n: number) => new Uint8Array(n).fill(7);
  const credentials = { create: async (o: any) => {
    assert.equal(o.publicKey.rp.id, "zoldhq.com");
    assert.deepEqual(o.publicKey.pubKeyCredParams, [{ type: "public-key", alg: -7 }]);
    assert.deepEqual(o.publicKey.authenticatorSelection, { residentKey: "required", userVerification: "required" });
    return { rawId: new Uint8Array([1, 2]).buffer, response: { clientDataJSON: new Uint8Array([3]).buffer, attestationObject: new Uint8Array([4]).buffer, getTransports: () => ["internal", "hybrid", "smoke-signal"] } };
  } };
  const r = await logins.createGuardianPasskey({ credentials, rpId: "zoldhq.com", random: bytes });
  assert.equal(r.challenge, Buffer.from(bytes(32)).toString("base64url"));
  assert.deepEqual(r.attestation, { credentialId: "AQI", clientDataJson: "Aw", attestationObject: "BA", transports: ["AUTHENTICATOR_TRANSPORT_INTERNAL", "AUTHENTICATOR_TRANSPORT_HYBRID"] });
});

await check("a passkey proves itself with a stamped whoami on the parent org", async () => {
  const stamper = { stamp: async (body: string) => ({ stampHeaderName: "X-Stamp-Webauthn", stampHeaderValue: JSON.stringify({ credentialId: "cred-9", body }) }) };
  const r = await logins.passkeyWhoami(stamper, "org-parent");
  assert.equal(r.credentialId, "cred-9");
  assert.equal(r.whoami.body, JSON.stringify({ organizationId: "org-parent" }));
  assert.equal(JSON.parse(r.whoami.stamp).body, r.whoami.body, "the stamp covers exactly the body relayed");
});

await check("approving: a pending signature is polled through the API, under the recovery request", async () => {
  const seen: any[] = [];
  const api = async (p: string, body?: any) => { seen.push([p, body]); return p.endsWith("/digest") ? { digest: `0x${"11".repeat(32)}` } : { status: "GRACE_PERIOD" }; };
  await approve.approveWith({ stamper: {}, api, recovery: { requestId: "r1", secret: "s" }, turnkeyApi: "https://t",
    login: async () => ({ subOrgId: "sub-1", address: "0xabc" }), sign: async (o: any) => { await o.pollActivity("act-1"); return { r: "1", s: "2", v: "0" }; } });
  assert.ok(seen.some(([p]) => p === "/api/recovery/turnkey/requests/r1/activity/act-1"), "under the request, behind its secret");
});

await check("approving with a passkey: its stamper has no key to clear, and that is fine", async () => {
  const api = async (p: string) => (p.endsWith("/digest") ? { digest: `0x${"11".repeat(32)}` } : { status: "GRACE_PERIOD" });
  const r = await approve.approveWith({ stamper: {}, api, recovery: { requestId: "r1", secret: "s" }, turnkeyApi: "https://api.turnkey.com",
    login: async () => ({ subOrgId: "sub-1", address: "0xabc" }), sign: async () => ({ r: "1", s: "2", v: "0" }) });
  assert.deepEqual(r, { step: "approved", request: { status: "GRACE_PERIOD" } });
});

await check("approving before the owner's warning mail went out: the same signature is sent again, no new login", async () => {
  let posts = 0, logins = 0, waits = 0;
  const api = async (p: string) => {
    if (p.endsWith("/digest")) return { digest: `0x${"11".repeat(32)}` };
    if (++posts < 3) throw Object.assign(new Error("not yet"), { code: "OWNER_NOT_ALERTED" });
    return { status: "GRACE_PERIOD" };
  };
  const r = await approve.approveWith({ stamper: {}, api, recovery: { requestId: "r1", secret: "s" }, turnkeyApi: "https://t",
    login: async () => { logins++; return { subOrgId: "sub-1", address: "0xabc" }; }, sign: async () => ({ r: "1", s: "2", v: "0" }),
    onWait: () => { waits++; }, sleep: async () => {} });
  assert.deepEqual(r, { step: "approved", request: { status: "GRACE_PERIOD" } });
  assert.equal(posts, 3);
  assert.equal(waits, 2, "the page is told twice it is waiting");
  assert.equal(logins, 1, "one login, one code");
});

await check("the owner's mail never going out ends in the refusal, after a bounded wait", async () => {
  let posts = 0;
  const api = async (p: string) => {
    if (p.endsWith("/digest")) return { digest: `0x${"11".repeat(32)}` };
    posts++;
    throw Object.assign(new Error("the account's owner has not been emailed"), { code: "OWNER_NOT_ALERTED" });
  };
  const r = await approve.approveWith({ stamper: {}, api, recovery: { requestId: "r1", secret: "s" }, turnkeyApi: "https://t",
    login: async () => ({ subOrgId: "sub-1", address: "0xabc" }), sign: async () => ({ r: "1", s: "2", v: "0" }), sleep: async () => {} });
  assert.equal(r.step, "error");
  assert.equal(posts, approve.OWNER_WAIT.tries);
});

await check("any other refusal of the signature ends the approval at once, no retry", async () => {
  let posts = 0, waits = 0;
  const api = async (p: string) => {
    if (p.endsWith("/digest")) return { digest: `0x${"11".repeat(32)}` };
    posts++;
    throw Object.assign(new Error("recovery is CANCELED"), { code: "NOT_WAITING" });
  };
  const r = await approve.approveWith({ stamper: {}, api, recovery: { requestId: "r1", secret: "s" }, turnkeyApi: "https://t",
    login: async () => ({ subOrgId: "sub-1", address: "0xabc" }), sign: async () => ({ r: "1", s: "2", v: "0" }),
    onWait: () => { waits++; }, sleep: async () => {} });
  assert.deepEqual(r, { step: "error", reason: "recovery is CANCELED" });
  assert.equal(posts, 1);
  assert.equal(waits, 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
