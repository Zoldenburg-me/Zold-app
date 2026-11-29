# zoldhq.com as a static site

app.zoldhq.com (Base mainnet, Oracle host) is the only deployment of the app.
zoldhq.com is the website alone: landing, comparisons, legal pages and 404,
served from Cloudflare Pages. Mainnet's operator dashboard stays on
op.zoldhq.com; admin.zoldhq.com (Sepolia's) redirects there. The Sepolia lease
behind zoldhq.com closes.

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

## Cutover (owner steps, in order)

`cf` acts on the account and zone it is logged in to (`cf auth`). IDs come from
the list commands; nothing below needs a secret on the command line.

1. **Pages project and upload.** `cf pages deploy` does not upload a folder,
   so the upload is wrangler's:
   ```bash
   cf pages create --name zoldhq --production-branch main
   npm run build:landing
   npx wrangler pages deploy dist/zoldhq.com --project-name zoldhq --branch main
   ```
   Check `https://zoldhq.pages.dev`: pages render, "Log in" opens
   app.zoldhq.com/app, `/app/x?y=1` lands on `https://app.zoldhq.com/app/x?y=1`,
   `/pay/alice` is the 404, and `curl -sI https://zoldhq.pages.dev/` shows
   `referrer-policy: no-referrer`.
2. **Mainnet env** on the Oracle host, `/etc/zold/mainnet.env`
   (`docs/oracle-host.md`): add `TRANSF_WEBSITE_URL=https://zoldhq.com` and
   restart. `ADMIN_ORIGIN` stays `https://op.zoldhq.com`.
3. **zoldhq.com to Pages.** Find the apex and admin records and the old tunnel:
   ```bash
   cf dns records list --zone zoldhq.com
   cf tunnels list
   cf tunnels config get <old-tunnel-id>
   ```
   Then, back to back (the apex is dark between the two):
   ```bash
   cf dns records delete <apex-record-id> --zone zoldhq.com
   cf pages domains create zoldhq --name zoldhq.com
   ```
4. **admin.zoldhq.com off the testnet.** Delete its Sepolia Access app
   (`cf zero-trust access applications list` / `… delete <app-id>`) and its
   record pointing at the old tunnel (`cf dns records delete <id> --zone
   zoldhq.com`). Step 5 sends it to op.zoldhq.com.
5. **www, test and admin.** One account-level bulk redirect (the `cf` CLI has
   no zone redirect rules). A redirect list (`cf rules lists create --body
   '{"name":"zoldhq_hosts","kind":"redirect"}'`), with these items
   (`cf rules lists items create <list-id> --body '[…]'`), all 301:

   | source_url | target_url | subpath_matching | preserve_path_suffix | preserve_query_string |
   |---|---|---|---|---|
   | `www.zoldhq.com/` | `https://zoldhq.com/` | true | true | true |
   | `test.zoldhq.com/` | `https://app.zoldhq.com/app` | true | false | false |
   | `admin.zoldhq.com/` | `https://op.zoldhq.com/` | true | false | false |

   Then a ruleset that applies it: `cf rulesets account-rulesets create
   --name zoldhq-hosts --kind root --phase http_request_redirect --rules
   '[{"action":"redirect","expression":"http.request.full_uri in $zoldhq_hosts","action_parameters":{"from_list":{"name":"zoldhq_hosts","key":"http.request.full_uri"}}}]'`.
   Delete the old test.zoldhq.com zone rule. Each host needs a proxied DNS
   record or no rule runs; for one that has none, `cf dns records create
   --zone zoldhq.com --body '{"type":"AAAA","name":"www","content":"100::","proxied":true}'`
   (same for `admin`).
6. **Close the Sepolia lease**:
   `scripts/secrets.sh run -- node .private/akash/console.mjs close`.
   **This deletes every testnet account and its data, with no copy** (no
   unencrypted copy of a database is allowed).
7. **Clean up.** Delete the old tunnel (`cf tunnels delete <old-tunnel-id>`,
   after the lease is closed and it has no connections) and every DNS record
   still pointing at `*.cfargotunnel.com` of that tunnel (`cf dns records
   list --zone zoldhq.com`). Remove the testnet's settings: Monerium sandbox
   redirect URI, the faucet wallet's `FAUCET_KEY`, `CLOUDFLARE_TUNNEL_TOKEN`.

## Repo changes after the cutover

Rewrite what says zoldhq.com runs Sepolia or names admin.zoldhq.com as an
admin host: `AGENTS.md` "What this deployment is",
`docs/running-locally.md` "Lease changes", `docs/test-round.md`,
`docs/status.md`, `docs/oracle-host.md`, and the `production` workflow's
comment about the lease. Merging to main then no longer deploys zoldhq.com;
rerun the build and upload when the website pages change.
