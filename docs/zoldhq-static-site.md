# zoldhq.com as a static site

app.zoldhq.com (Base mainnet, Oracle host) is the only deployment of the app.
zoldhq.com is the website alone: landing, comparisons, legal pages and 404,
served from Cloudflare Pages. There is no testnet: the Sepolia lease closed on
2026-11-29 with every testnet account.

## The website build

```bash
npm run build:landing        # writes dist/zoldhq.com (gitignored)
```

`scripts/build-landing.ts` fills the same markers from the same
`services/api/site/` nav and footer as `routes/pages.ts`, takes the share
tags, sitemap, security.txt and CSP from the API's `site-meta.ts`, and:

- points every `/app` and `/business` link at `https://app.zoldhq.com`:
  "Log in" opens `/app`, "Open an account" `/app#account-type`, the hero
  buttons `/app#b-about` and `/app#p-about`;
- removes the comparison pages' test-mode line (on the API, `/api/health`
  saying `realMoney` removes it; a static host has no `/api/health`, so
  `site.js` keeps its fail-closed defaults: network "Base", cash pickup not open);
- writes `robots.txt`, `sitemap.xml`, `.well-known/security.txt`;
- writes `_headers` with the API's headers: `Referrer-Policy: no-referrer`, the
  CSP, `X-Frame-Options: DENY`, nosniff;
- writes a `sw.js` that deletes the testnet app's service worker caches and
  unregisters it, for browsers that used the app on zoldhq.com;
- writes `_redirects`: `/app`, `/business`, `/admin`, `/guardian`, `/recovery`,
  `/faucet`, `/r`, `/v`, `/invoice`, `/send` and everything under them,
  `/pay/<handle>/<code>`, `/guardian.html` and `/recovery.html` go to the same
  path on app.zoldhq.com (302). Their codes, slugs and tokens are random, so a
  testnet one finds nothing there. A bare `/pay/<handle>` stays on the static
  404: handles are chosen by users, so a testnet handle can name a different
  real merchant on mainnet.

It fails on an unfilled marker, a relative app link, a test-mode line, or an
asset that is missing or outside `public/`. `npm run check` runs it.

## The app host keeps no copy of the website

With `TRANSF_WEBSITE_URL=https://zoldhq.com` the API answers `/` with a 302 to
`/app`, sends `/imprint`, `/legal`, `/privacy`, `/partner-terms`, `/compare/*`
(with or without `.html`, in any case) and `/landing.html` to the same path on
zoldhq.com with the query (301; bare `/compare` to `/compare/qonto`, 302), serves no sitemap, and points the 404 page's nav and footer
at zoldhq.com (`scripts/website-host-test.ts`). Unset, the API serves the
website itself, as on a laptop.

## How it is set up

All in the Cloudflare account that holds the zoldhq.com zone; `cf` needs
`CLOUDFLARE_ACCOUNT_ID` set to it, since the login sees two accounts.

| What | Where |
|---|---|
| The site | Pages project `zoldhq` (`zoldhq.pages.dev`), custom domain `zoldhq.com`, apex CNAME to `zoldhq.pages.dev` (proxied) |
| www.zoldhq.com | 301 to `https://zoldhq.com/<path>?<query>` |
| admin.zoldhq.com | 301 to `https://ops.zoldhq.com/` |
| ops.zoldhq.com | mainnet's operator dashboard behind Access (`ADMIN_ORIGIN`, the RP ID of operator passkeys); admin.app.zoldhq.com and app.zoldhq.com/admin redirect there |
| test.zoldhq.com | the zone's own redirect rule to `https://zoldhq.com/app`, then on to the app |
| app.zoldhq.com | the Oracle host, `/etc/zold/mainnet.env` has `TRANSF_WEBSITE_URL="https://zoldhq.com"` |

www and admin are AAAA `100::` proxied records, and their redirects are the
account bulk redirect list `zoldhq_hosts`, applied by the account ruleset
`zoldhq-hosts` (phase `http_request_redirect`). The list also holds
test.zoldhq.com → app.zoldhq.com/app, but the zone rule runs first; `cf` has
no command for zone redirect rules, so deleting it is a dashboard step
(Rules → Redirect Rules).

## Changing the website

Merging to main does not deploy zoldhq.com. After a website page or
`services/api/site/` changes on main, build and upload from that commit:

```bash
npm run build:landing
CLOUDFLARE_ACCOUNT_ID=<zone account> npx wrangler pages deploy dist/zoldhq.com --project-name zoldhq --branch main --commit-hash "$(git rev-parse HEAD)"
```

`cf pages deploy` cannot upload to a Pages project, so the upload is
wrangler's (its stored login is enough). Then check `https://zoldhq.com/`,
`/app/x?y=1` (302 to the app with the query) and `/pay/alice` (404).
