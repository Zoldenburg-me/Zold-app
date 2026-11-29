/**
 * The HTML the browser is handed, and the static assets beside it.
 *
 * These are declared BEFORE express.static, which would otherwise answer / with
 * index.html and never reach them. The app's own assets are absolute
 * (/device.js, /vendor/...), so it serves correctly from any path — but the
 * import map depends on that, so do not make them relative.
 *
 * Every page whose URL carries a credential — a receipt slug, a payment-request
 * code — is served for ANY shape of that credential, because the client fetches
 * the data and draws its own expired / revoked / not-found state. A dead link
 * still gets a real page rather than a bare 404.
 *
 * /landing.html still resolves, because links to it exist in the wild.
 *
 * A share preview needs ABSOLUTE urls (og:image, og:url, canonical), and only
 * TRANSF_PUBLIC_URL says what they are — never the Host header, which the
 * caller writes. A page marks the spot with <!--zold:abs-->; without a public
 * url, og:image falls back to a relative path and canonical is left out.
 *
 * The website pages (landing, comparisons, imprint, legal notes, partner terms, cookies, 404) share one nav and one
 * footer, kept in ../../site/ and filled in at <!--zold:site-nav--> and
 * <!--zold:site-footer--> so they are not six copies that drift apart.
 */
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OPERATOR, PUBLIC_URL, WEBSITE_URL } from "../config.js";
import { APP_CONTENT_SECURITY_POLICY, guardianPageCsp } from "../http/policy.js";
import { TURNKEY } from "../config/turnkey.js";
import { displayCode, isRequestCode, normaliseCode } from "../payment-requests.js";
import { absTags, securityTxt, sitemapXml } from "../site-meta.js";

const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../public");
const site = path.join(pub, "../site");
const base = PUBLIC_URL.replace(/\/+$/, "");
/** The website lives on its own host (TRANSF_WEBSITE_URL): this one serves the app only. */
const websiteElsewhere = WEBSITE_URL !== "" && WEBSITE_URL !== (URL.canParse(base) ? new URL(base).origin : "");
/** Every path of the website, with or without .html, any case, trailing slash or not. */
const WEBSITE_PAGE = /^\/(?:landing\.html|(?:imprint|legal|partner-terms|privacy)(?:\.html)?|compare(?:\/[^/]+)?)\/?$/i;

/** Side-by-side pages, one per provider, served from public/compare/. */
const COMPARISONS = ["qonto", "revolut-business", "holyheld"];

/** The pages search engines are invited to: the landing, the comparisons and
 *  the legal pages. Everything else is an app screen or a credential-bearing link. */
const INDEXABLE = ["/", ...COMPARISONS.map((c) => `/compare/${c}`), "/imprint", "/legal", "/partner-terms", "/privacy"];

/** The shared nav and footer. With the website elsewhere, its links (not the
 *  app's) point there, so the 404 page on the app host leads back to it. */
function siteChrome(file: string): string {
  const html = fs.readFileSync(path.join(site, file), "utf8");
  return websiteElsewhere ? html.replace(/href="\/(?!(?:app|business)[/#?"])/g, `href="${WEBSITE_URL}/`) : html;
}

/** Read once, fill the marker, serve from memory. */
function page(file: string, canonicalPath?: string): express.RequestHandler {
  let html: string | undefined;
  return (_req, res) => {
    html ??= fs
      .readFileSync(path.join(pub, file), "utf8")
      .replace("<!--zold:abs-->", () => absTags(base, canonicalPath))
      .replace("<!--zold:site-nav-->", () => siteChrome("nav.html"))
      .replace("<!--zold:site-footer-->", () => siteChrome("footer.html"))
      // The page's own "homepage" links; this host's / is the app.
      .replace(/href="\/"/g, () => (websiteElsewhere ? `href="${WEBSITE_URL}/"` : `href="/"`));
    res.type("html").send(html);
  };
}

/**
 * A shared link with the message glued on ("…/HSC94-E52WR-26M44 €400.00: you
 * can pay me here:"), as some share targets paste it, goes to the clean link.
 * Only a complete, well-formed code followed by whitespace and more text is
 * trimmed; anything shorter or different is served as it came and draws its
 * own not-found, so nothing here widens what a code matches.
 */
const tidyRequestCode: express.RequestHandler = (req, res, next) => {
  const m = /^([0-9A-Za-z]{5}-?[0-9A-Za-z]{5}-?[0-9A-Za-z]{5})\s+\S/.exec(String(req.params.code ?? ""));
  const code = m ? normaliseCode(m[1]) : "";
  if (!isRequestCode(code)) return next();
  res.redirect(302, `/pay/${encodeURIComponent(String(req.params.handle))}/${displayCode(code)}`);
};

/** Served after every router: an unknown path gets the site's own page, not
 *  express's "Cannot GET", and an unknown API path gets JSON. */
export function notFound(): express.RequestHandler {
  const html = page("404.html");
  return (req, res, next) => {
    res.status(404);
    if (req.path.startsWith("/api/") || req.path === "/api") return res.json({ error: "not found" });
    if (req.method !== "GET" && req.method !== "HEAD") return res.type("text").send("Not found");
    return html(req, res, next);
  };
}

export function createPageRouter() {
  const router = express.Router();

  if (websiteElsewhere) {
    // One copy of each website page, on the website's host. This host's root is the app.
    router.get("/", (_req, res) => res.redirect(302, "/app"));
    // Tested on the decoded path: express.static decodes /%70rivacy.html and would serve the copy.
    router.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      let decoded: string;
      try {
        decoded = decodeURIComponent(req.path);
      } catch {
        return next();
      }
      if (!WEBSITE_PAGE.test(decoded)) return next();
      const p = decoded.toLowerCase().replace(/\/$/, "").replace(/\.html$/, "");
      const query = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
      // /compare picks a comparison, as on the website: temporary.
      if (p === "/compare") return res.redirect(302, `${WEBSITE_URL}/compare/qonto${query}`);
      res.redirect(301, WEBSITE_URL + (p === "/landing" ? "/" : p) + query);
    });
  }
  router.get(["/", "/landing.html"], page("landing.html", "/"));
  router.get("/imprint", page("imprint.html", "/imprint"));
  router.get("/legal", page("legal.html", "/legal"));
  router.get("/partner-terms", page("partner-terms.html", "/partner-terms"));
  router.get("/privacy", page("privacy.html", "/privacy"));
  for (const c of COMPARISONS) router.get(`/compare/${c}`, page(`compare/${c}.html`, `/compare/${c}`));
  router.get(["/compare", "/compare/"], (_req, res) => res.redirect(302, `/compare/${COMPARISONS[0]}`));

  router.get("/robots.txt", (_req, res) => {
    const lines = [
      "User-agent: *",
      "Allow: /$",
      // App screens and links that carry a credential. Each page also says
      // noindex itself; this keeps well-behaved crawlers from fetching them.
      "Disallow: /app",
      "Disallow: /admin",
      "Disallow: /business",
      "Disallow: /api/",
      "Disallow: /pay/",
      "Disallow: /r/",
      "Disallow: /v/",
      "Disallow: /invoice/",
      "Disallow: /send/",
      "Disallow: /guardian",
      "Disallow: /recovery",
    ];
    if (base && !websiteElsewhere) lines.push("", `Sitemap: ${base}/sitemap.xml`);
    res.type("text/plain").send(lines.join("\n") + "\n");
  });

  // RFC 9116. Renew Expires before it passes; security-txt:test fails once it has.
  router.get("/.well-known/security.txt", (_req, res) => {
    res.type("text/plain").send(securityTxt());
  });

  router.get("/sitemap.xml", (_req, res, next) => {
    // A sitemap of relative urls is invalid, and the Host header is the
    // caller's to write — no public url, no sitemap.
    if (!base || websiteElsewhere) return next();
    res.type("application/xml").send(sitemapXml(base, INDEXABLE));
  });

  router.get("/favicon.ico", (_req, res) => res.redirect(301, "/icons/icon-192.png"));
  /** The app and the org dashboard run no inline script but their import
   *  map; the same file reached by its own name (or a ../ path the static
   *  handler resolves to it) gets the same policy, below. */
  const appPage = (file: string): express.RequestHandler => (_req, res) => {
    res.setHeader("content-security-policy", APP_CONTENT_SECURITY_POLICY);
    res.sendFile(path.join(pub, file));
  };
  router.get(["/app", "/app/"], appPage("index.html"));
  /** The operator dashboard; each section has its own path (the page reads
   *  it), and its scripts are under /admin/*.js. With ADMIN_ORIGIN set it is
   *  served there only: an operator passkey works on that origin alone. */
  router.get(
    ["/admin", "/admin/", "/admin/:view(overview|users|monerium|transactions|recoveries|errors|operator)"],
    (req, res) => {
      if (OPERATOR.adminOriginExplicit && req.get("host") !== new URL(OPERATOR.adminOrigin).host) {
        return res.redirect(302, `${OPERATOR.adminOrigin}${req.path}`);
      }
      res.sendFile(path.join(pub, "admin.html"));
    },
  );
  /** The org dashboard — business and personal accounts. */
  router.get(["/business", "/business/"], appPage("business.html"));
  /** The supplier's invoice view, reached with a one-time link and no account. */
  router.get("/invoice/:token", (_req, res) => res.sendFile(path.join(pub, "invoice.html")));
  router.get("/send/:token", (_req, res) => res.sendFile(path.join(pub, "send.html")));
  /** An account document, re-verified on every visit. */
  router.get("/v/:code", (_req, res) => res.sendFile(path.join(pub, "document.html")));
  /** A payment page, and a payment request against it. */
  // The testnet faucet page; it draws "no faucet" itself where there is none.
  router.get("/faucet", page("faucet.html"));
  /** Choosing a guardian (Zoldenburg, or your own Google/Apple login) and
   *  getting your account back on a new phone: ES-module pages whose CSP alone
   *  reaches Turnkey's API, never cached (a login comes back to each). */
  const ownPage = (file: string): express.RequestHandler => (_req, res) => {
    res.setHeader("content-security-policy", guardianPageCsp(TURNKEY.enabled ? new URL(TURNKEY.baseUrl).origin : undefined));
    res.setHeader("cache-control", "no-store");
    res.sendFile(path.join(pub, file));
  };
  router.get("/guardian.html", (_req, res) => res.redirect(301, "/guardian"));
  router.get(["/guardian", "/guardian/"], ownPage("guardian.html"));
  router.get("/recovery.html", (_req, res) => res.redirect(301, "/recovery"));
  router.get(["/recovery", "/recovery/"], ownPage("recovery.html"));
  router.get("/pay/:handle", page("pay.html"));
  router.get("/pay/:handle/:code", tidyRequestCode, page("pay-request.html"));
  /** A shared receipt. */
  router.get("/r/:slug", page("receipt.html"));

  // The app's own code revalidates on every load (a 304 when unchanged). The
  // pages that load it are never cached, so a longer browser cache, such as
  // the 4 h Cloudflare gives a response that names none, pairs a new page
  // with old scripts and styles until it runs out. Pinned vendor files,
  // fonts and images keep the default.
  router.use(express.static(pub, {
    setHeaders(res, file) {
      if (file === path.join(pub, "index.html") || file === path.join(pub, "business.html")) {
        res.setHeader("content-security-policy", APP_CONTENT_SECURITY_POLICY);
      }
      if (/\.(?:m?js|css|html|webmanifest)$/.test(file) && !file.includes(`${path.sep}vendor${path.sep}`)) {
        res.setHeader("cache-control", "no-cache");
      }
    },
  }));

  return router;
}
