/**
 * Builds zoldhq.com as a static site for Cloudflare Pages: the website pages
 * (landing, comparisons, legal, imprint, privacy, partner terms, 404) and the
 * files they load. The app runs on app.zoldhq.com only, so every link into it
 * points there, and _redirects sends old app links on.
 *
 * It fills the same markers from the same services/api/site/ files as
 * routes/pages.ts, and the share tags, sitemap, security.txt and CSP from
 * the API's own site-meta.ts. It does not import the server, which needs a
 * chain config and compiled contracts.
 *
 *   npm run build:landing        # writes dist/zoldhq.com
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { absTags, CONTENT_SECURITY_POLICY, SECURITY_TXT_EXPIRES, securityTxt, sitemapXml } from "../services/api/src/site-meta.js";

const SITE = "https://zoldhq.com";
const APP = "https://app.zoldhq.com";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pub = path.join(root, "services/api/public");
const siteDir = path.join(root, "services/api/site");
const out = path.join(root, "dist/zoldhq.com");
const tmp = `${out}.tmp`;

/** Source file → canonical path (undefined: not indexed). Pages serves x.html at /x. */
const PAGES: Record<string, string | undefined> = {
  "landing.html": "/",
  "imprint.html": "/imprint",
  "legal.html": "/legal",
  "partner-terms.html": "/partner-terms",
  "privacy.html": "/privacy",
  "compare/qonto.html": "/compare/qonto",
  "compare/revolut-business.html": "/compare/revolut-business",
  "compare/holyheld.html": "/compare/holyheld",
  "404.html": undefined,
};

/** Paths the app serves; on zoldhq.com each goes to the same path on the app's host.
 *  /pay is not here: see _redirects. */
const APP_PATHS = ["/app", "/business", "/admin", "/guardian", "/recovery", "/faucet", "/r", "/v", "/invoice", "/send"];
/** An href into the app: /app or /business, then the end of the path segment. */
const APP_LINK = /(href=["']?)\/(app|business)(?=[/#?"'\s>])/g;

const nav = fs.readFileSync(path.join(siteDir, "nav.html"), "utf8");
const footer = fs.readFileSync(path.join(siteDir, "footer.html"), "utf8");

fs.rmSync(tmp, { recursive: true, force: true });

/** Asset path → the file that first referenced it, for the error message. */
const assets = new Map<string, string>([["/og-image.png", "absTags"], ["/icons/icon-192.png", "_redirects"]]);
const addAsset = (ref: string, from: string) => {
  const p = ref.replace(/[?#].*$/, "");
  if (p.startsWith("//") || assets.has(p)) return;
  assets.set(p, from);
};

for (const [file, canonical] of Object.entries(PAGES)) {
  const html = fs
    .readFileSync(path.join(pub, file), "utf8")
    .replace("<!--zold:abs-->", () => absTags(SITE, canonical))
    .replace("<!--zold:site-nav-->", () => nav)
    .replace("<!--zold:site-footer-->", () => footer)
    // Log in and sign up happen on the app's own host.
    .replace(APP_LINK, `$1${APP}/$2`)
    // app.zoldhq.com runs on real money. There /api/health removes this line;
    // a static host has no /api/health.
    .replace(/[ \t]*<p data-test-mode>[^<]*<\/p>\n?/g, "");
  if (html.includes("<!--zold:")) throw new Error(`${file}: a <!--zold:…--> marker is left unfilled`);
  if (new RegExp(APP_LINK.source).test(html)) throw new Error(`${file}: a relative app link is left`);
  if (html.includes("data-test-mode")) throw new Error(`${file}: a test-mode line is left`);
  for (const m of html.matchAll(/(?:href|src|poster)=["'](\/[^"']+)["']/gi)) {
    if (/\.[a-z0-9]+(?:[?#]|$)/i.test(m[1])) addAsset(m[1], file);
  }
  for (const m of html.matchAll(/srcset=["']([^"']+)["']/gi)) {
    for (const part of m[1].split(",")) if (part.trim().startsWith("/")) addAsset(part.trim().split(/\s+/)[0], file);
  }
  write(file === "landing.html" ? "index.html" : file, html);
}

// The fonts and images the stylesheets load.
for (const [a] of assets) {
  if (!a.endsWith(".css")) continue;
  for (const m of fs.readFileSync(source(a, assets.get(a)!), "utf8").matchAll(/url\(["']?(\/[^)"']+)["']?\)/g)) addAsset(m[1], a);
}
for (const [a, from] of assets) {
  const src = source(a, from);
  fs.mkdirSync(path.dirname(path.join(tmp, a)), { recursive: true });
  fs.copyFileSync(src, path.join(tmp, a));
}

// robots, sitemap and security.txt as routes/pages.ts serves them.
if (!(Date.parse(SECURITY_TXT_EXPIRES) > Date.now())) throw new Error(`SECURITY_TXT_EXPIRES (${SECURITY_TXT_EXPIRES}) is past: renew it in site-meta.ts`);
write("robots.txt", ["User-agent: *", "Allow: /", "", `Sitemap: ${SITE}/sitemap.xml`].join("\n") + "\n");
write("sitemap.xml", sitemapXml(SITE, Object.values(PAGES).filter((p): p is string => !!p)));
write(".well-known/security.txt", securityTxt(`${SITE}/.well-known/security.txt`));

// The headers http/policy.ts puts on every response. no-referrer matters most
// here: an old /pay/<code> or /r/<slug> link must not leak its path onward.
write("_headers", [
  "/*",
  "  Referrer-Policy: no-referrer",
  "  X-Content-Type-Options: nosniff",
  "  X-Frame-Options: DENY",
  "  Cross-Origin-Opener-Policy: same-origin",
  "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()",
  `  Content-Security-Policy: ${CONTENT_SECURITY_POLICY}`,
  "/sw.js",
  "  Cache-Control: no-cache",
].join("\n") + "\n");

// Anyone who used the testnet app here has its service worker. A changed
// /sw.js replaces it; this one deletes the cached app and unregisters itself.
write("sw.js", `// zoldhq.com no longer runs the app (it is on ${APP}): remove the old worker and its caches.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) await caches.delete(k);
  await self.registration.unregister();
  for (const c of await self.clients.matchAll({ type: "window" })) c.navigate(c.url).catch(() => {});
})()));
`);

// App paths, including links already shared from zoldhq.com, go to the app's
// host with their path and query (302: the layout may still change). Codes,
// slugs and tokens are random, so a testnet one finds nothing on mainnet.
// A bare /pay/<handle> is NOT forwarded: handles are chosen by users and
// unique per database, so a testnet handle can belong to a different real
// merchant on mainnet. It gets the static 404; a request code under it
// (/pay/<handle>/<code>) still goes on, where a wrong pair is a 404.
write("_redirects", [
  "/landing.html / 301",
  "/compare /compare/qonto 302",
  "/favicon.ico /icons/icon-192.png 301",
  `/guardian.html ${APP}/guardian 302`,
  `/recovery.html ${APP}/recovery 302`,
  `/pay/:handle/:code ${APP}/pay/:handle/:code 302`,
  ...APP_PATHS.flatMap((p) => [`${p} ${APP}${p} 302`, `${p}/* ${APP}${p}/:splat 302`]),
].join("\n") + "\n");

fs.rmSync(out, { recursive: true, force: true });
fs.renameSync(tmp, out);
console.log(`wrote ${path.relative(root, out)}: ${Object.keys(PAGES).length} pages, ${assets.size} assets`);

/** The file in public/ an asset path names; refuses one outside it or missing. */
function source(a: string, from: string) {
  const src = path.resolve(pub, "." + a);
  if (!src.startsWith(pub + path.sep)) throw new Error(`${from}: ${a} is outside public/`);
  if (!fs.existsSync(src)) throw new Error(`${from}: missing asset ${a}`);
  return src;
}
function write(file: string, body: string) {
  fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
  fs.writeFileSync(path.join(tmp, file), body);
}
