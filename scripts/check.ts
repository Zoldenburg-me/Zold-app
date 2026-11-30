/**
 * Full verification runner.
 *
 * Some integration tests spin up a local API, Hardhat node, and stub provider.
 * Use free ports by default so `npm run check` does not fail just because a
 * developer has the demo API running on :3000.
 *
 * `npm run check` is OFFLINE: everything here runs against local hardhat and
 * stubs. The suites that reach Stellar testnet and a real anchor run under
 * `npm run check:live` (CHECK_LIVE=1), so a clean machine without egress can
 * still get a green check that means what it says.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { freePort } from "./_free-port.js";
import { urlForLog } from "../services/api/src/http/log-safe.js";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const scripts = [
  "typecheck",
  "compile",
  "test:contracts",
  "webauthn:selftest",
  "authorize:test",
  "redeem-window:test",
  "sepa-memo:test",
  "eur-proof-core:test",
  "country:policy:test",
  "env:number:test",
  "log-pii:test",
  "recovery:test",
  "recovery:remove:test",
  "recovery:candide:test",
  "candide-sweep-race:test",
  "turnkey:test",
  "turnkey-page:test",
  "security-txt:test",
  "website-host:test",
  "build:landing",
  "turnkey-recovery:test",
  "documents:test",
  "paylinks:test",
  "shopify:test",
  "shopify:orders:test",
  "agent-pay:test",
  "monerium:oauth:test",
  "monerium:apikeys:test",
  "monerium:iban-binding:test",
  "monerium:money-in:test",
  "log-names:test",
  "log-codes:test",
  "monerium:profile:test",
  "monerium:ratelimit:test",
  "monerium:minimise:test",
  "display-name:test",
  "activity:test",
  "sepa:test",
  "receipt:test",
  "receipt:route:test",
  "convert:test",
  "convert:race:test",
  "convert:crash:test",
  "persist-failure:test",
  "store-backend:test",
  "pg-import:test",
  "oracle-host:test",
  "store-gates:test",
  "send-after-commit:test",
  "single-flight:test",
  "send-record-crash:test",
  "bridge:harness:test",
  "safe-op-uncertain:test",
  "candide:matrix:test",
  "verifier-sweep:test",
  "device-key:test",
  "authorizer-bind:test",
  "passkey-safe:test",
  "safe-signers:test",
  "safe-op-queue:test",
  "org-safe-plan:test",
  "org-safe-deploy:test",
  "org-signers:test",
  "org-monerium:test",
  "org-monerium-iban:test",
  "org-monerium-payouts:test",
  "org-monerium-bank-runs:test",
  "role-table:test",
  "safe-import:test",
  "safe-import:ui:test",
  "signup-chat:test",
  "passkey-prompt:test",
  "offline-bar:test",
  "access-expiry:test",
  "iban-moved:ui:test",
  "app-copy:ui:test",
  "monerium-screen:ui:test",
  "paylink-form:ui:test",
  "share-link:ui:test",
  "unread-balance:ui:test",
  "signout:test",
  "money-in:ui:test",
  "execution:test",
  "gas:test",
  "faucet:test",
  "quote-binding:test",
  "fx:test",
  "jit:test",
  "dex:test",
  "lifi:test",
  "venue-receipt:test",
  "forwarder:test",
  "wallet-register:test",
  "email:test",
  "recovery-alerts:test",
  "enrolment:test",
  "recovery-bank:test",
  "best:test",
  "venue-boot:test",
  "liquidity-provider:test",
  "webhook:test",
  "checkout-service:test",
  "merchant-links:test",
  "reconcile:test",
  "anchor:config:test",
  "anchor:safety",
  "anchor:sweep:test",
  "refund:guard:test",
  "relay-key:test",
  "safe-funded:test",
  "final-state:test",
  "business:test",
  "business:access:test",
  "business:home:test",
  "business:signout-send:test",
  "business:payment:test",
  "business:send-model:test",
  "phone:home-cards:test",
  "desktop:handle:test",
  "desktop:send:test",
  "recovery-alert:ui:test",
  "draft:test",
  "draft:failure:test",
  "payment-review:test",
  "deposit-invoice-link:test",
  "security:test",
  "crypto:test",
  "preflight:stub:test",
  "crypto-deposit:test",
  "crypto-in-getlogs:test",
  "org-migration:test",
  "production-branch:test",
  "identity:test",
  "free-features:test",
  "admin:test",
  "operator:test",
  "admin:ui:test",
  "review-resolution:test",
  "invoicing:test",
  "invoice-correction:test",
  "invoice-logo:test",
  "invoice-form:test",
  "invoicing-profile:test",
  "send-link:test",
  "send-link-ui:test",
  "async-errors:test",
  "input-errors:test",
  "vat:test",
  "org-accounts:test",
  "bounds:test",
  "custody:test",
  "segments:test",
  "gnosispay:test",
  "onboarding:test",
  "pay:test",
  "ens:test",
  "safe-address-ui:test",
  "crypto-send:test",
  "business:crypto-send:test",
  "crypto-send-ui:test",
  "tx:audit:test",
  "statement:test",
  "own-transfer:test",
  "wallet-sync:test",
  "income-invoices:test",
  "wallet-proof:test",
  "outbox:test",
  "identity-race:test",
  "holdings:test",
  "org-ceiling:test",
  "beleg:test",
  "lexware:csv:test",
  "exact-output:test",
  "gmi:test",
  "beleg-reissue:test",
  "org-crypto-in:test",
];
// The company-owned Safe's suites (M2), named once here and in package.json:
// org-owner-changes (step 4), org-draft-queue (6), org-crypto-send (7),
// org-iban (8), org-documents (9), org-recovery (10). Each runs once its file
// exists, so the step that writes one edits neither file; one not written yet
// is named in the output, never passed over in silence.
const plannedSuites = ["org-owner-changes", "org-draft-queue", "org-crypto-send", "org-iban", "org-documents", "org-recovery"];
for (const name of plannedSuites) {
  if (scripts.includes(`${name}:test`)) continue;
  if (existsSync(new URL(`./${name}-test.ts`, import.meta.url))) scripts.push(`${name}:test`);
  else console.log(`check: ${name}:test is not written yet`);
}
const liveScripts = ["anchor:test", "travelrule:test", "trustline:test", "recovery:fork:test"];
if (process.env.CHECK_LIVE === "1") scripts.push(...liveScripts);

// Stub ports are not shared: each suite picks its own right before it listens.
// shortcut: the API and RPC ports are picked once and held free for the whole run,
// so a parallel run could take one in between; give those suites hardhatNode and
// their own API port if that ever bites.
const apiPort = process.env.TRANSF_API_PORT ?? String(await freePort());
const rpcPort = process.env.TRANSF_RPC_URL ? "" : String(await freePort());
const env = {
  ...process.env,
  // Offline FX: a pinned swapper seed for deploy.ts, and both rate feeds on a
  // closed port, so a suite gets "no rate" (fail closed), never the network.
  DEPLOY_EURUSD_RATE: process.env.DEPLOY_EURUSD_RATE || "1137900",
  TRANSF_RATES_URL: "http://127.0.0.1:9/latest/EUR",
  TRANSF_ECB_RATES_URL: "http://127.0.0.1:9/v1",
  TRANSF_API_PORT: apiPort,
  TRANSF_RPC_URL: process.env.TRANSF_RPC_URL ?? `http://127.0.0.1:${rpcPort}`,
};

console.log(`check ports: api=${env.TRANSF_API_PORT} rpc=${urlForLog(env.TRANSF_RPC_URL)}`);

for (const script of scripts) {
  const r = spawnSync(npm, ["run", script], { stdio: "inherit", env });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
