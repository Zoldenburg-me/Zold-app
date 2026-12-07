# Backend (services/api/src)

## Middleware chain (server.ts)
json → securityHeaders → originPolicy → /api rate limit → pages → routers → notFound → error log

## Routers (~238 routes) — file: route groups
| Mount | File | Routes |
|---|---|---|
| /api | routes/auth.ts | session, webauthn challenge, passkey register/login, passkey-Safe deployment |
| /api | routes/users.ts | POST /users, /users/:id, display name (locked once Monerium verifies), bic, kyc |
| /api | routes/transfers.ts | POST /quotes, POST /transfers, activity, authorize, refresh-payout |
| /api | routes/monerium.ts (1175 l) | OAuth connect/callback, API keys, link-signature, activate, move-iban |
| /api | routes/monerium-webhook.ts | POST /webhooks/monerium |
| /api | routes/service-checkout.ts | GET /service/checkout/transfers/:id (checkout-service credential), POST /admin/service-credentials/checkout/rotate |
| /api | routes/payment-page.ts | handle, /pay/:handle, QR svg |
| /api | routes/ens.ts | GET /ens/gateway/:sender/:callData.json (CCIP-Read, signed for the L1 OffchainResolver), GET /ens/lookup?name= |
| /api | routes/payment-requests.ts | user payment requests, /pay/:handle/:code (+quote) |
| /api | routes/crypto-deposits.ts | deposits, convert prepare/execute, auto-convert |
| /api | routes/documents.ts | receipt/statement/balance/ownership docs, /v/:code verify |
| /api | routes/receipt-shares.ts | share a transfer receipt, /r/:slug |
| /api | routes/recovery-candide.ts | email/SMS guardian channels, recovery flow; operator: /admin/recoveries/candide (+/:id/reject) |
| /api | routes/recovery-zoldenburg.ts | Zoldenburg guardian + /admin/recoveries; the recovery 1 €: /recovery/zoldenburg/:id/bank-code (+ /bank-check), /admin/recoveries/:id/bank-reset, checked in recovery/zoldenburg-bank-check.ts |
| /api | routes/recovery-zoldenburg-enrolment.ts | the 1 € that arms Zoldenburg: /users/:id/recovery/zoldenburg/enrolment (+ /check) |
| /api | routes/recovery-turnkey.ts | Turnkey guardian sub-orgs: /recovery/turnkey/users/:id/guardians (+ /:subOrgId/add and /remove, /ops/:requestId: the passkey ops that add or remove it on chain), /recovery/turnkey/login (404 until `TURNKEY_GUARDIANS=1`) |
| /api | routes/recovery-turnkey-requests.ts | recovery with that guardian: /recovery/turnkey/requests (+/:id/passkey, /digest, /activity/:activityId, /signature, /finalize; per-request secret), /users/:id/recovery/turnkey/requests (+/:rid/cancel); operator: /admin/recoveries/turnkey (+/:id/reject) |
| /api | routes/safe-signers.ts, safe-import.ts | owners, threshold, spending limits, import |
| /api | routes/shopify.ts | install/callback, payments app hooks, order pay pages |
| /api | routes/merchant-links.ts | POST/GET/DELETE /orgs/:orgId/merchant-links (issue a link code, list, revoke) |
| /api | routes/service-merchant.ts | /service/merchant/links/preview, links/exchange (preview first), links/:id, links/:id/payment-requests[/:id[/cancel]] (checkout-service credential) |
| /api/admin | operators/gate.ts (middleware) | ahead of every admin route: Cloudflare Access, operator passkey session, a fresh approval per change, audit |
| /api | routes/operator-auth.ts | /admin/auth/*: enrolment, login, step-up challenge, add passkey, logout, me |
| /api | routes/email-verification.ts, faucet.ts, admin.ts | codes, testnet faucet, operator stats |
| /api/orgs | routes/orgs.ts (27) | orgs, plans, members, invites, accounts, contacts, wallets and their ownership proof (challenge, prove, re-check) |
| /api/orgs | routes/org-safe-deployment.ts | POST /:orgId/safe/deployment[/:requestId]: a company's own Safe, deployed with an owner's passkey as first owner; sets the EUR account's address, which stays gated |
| /api/orgs | routes/business.ts → business/* | drafts (four-eyes runs), invoices (`GET …/:id/link` reads the link again from its sealed copy; `POST …/:id/pay` drafts a SEPA line to the supplier's IBAN, or EURe/USDC to their wallet; a send link's POST …/:id/paying ties a transfer or crypto send to it), invoicing (§14 UStG; issue-outgoing is the one issue path), income-invoices (payer rules, monthly drafts from wallet receipts, issuing a draft), payment-links, bookkeeping (coa, rules, ledger, holdings, realised gains, revalue), bookkeeping-export (statement, Belege, Lexware, ZIP), integrations (GetMyInvoices), safe-ops (org Safe signature queue: list, view, sign, cancel; off unless `ORG_SAFE_QUEUE_ENABLED=1`), org-safe (`GET …/safe`: a company org's owners, threshold and owner members, read from chain), org-recovery (`GET …/recovery`: the company Safe's recovery module read from chain; `POST …/recovery/guardian`: an owner queues adding Zoldenburg, unarmed), org-monerium (`…/monerium`: a company's own Monerium API keys, owners and admins: checked against Monerium, must open a corporate profile, secret sealed and never returned; `POST …/monerium/check` re-reads the profile; replacing or removing keys needs a passkey step-up), org-monerium-iban (`POST …/monerium/link/start` + `…/monerium/link`: an owner's passkey signs Monerium's declaration as the company Safe at threshold 1, the Safe is linked under the company profile and its IBAN requested; `POST …/monerium/iban/check` moves it on and opens the account once Monerium attributes the IBAN to the Safe; `GET …/monerium/deposits` lists issue orders into the Safe, stored nowhere; moves no money) |
| /api/invoice-links | business/invoice-links.ts | supplier fills an invoice by token; a send link (`sendLink`) takes amount ≤ its hidden limit, reason, IBAN or wallet, name |
| /api/gnosis-pay | routes/gnosis-pay.ts | SIWE, account, transactions |
| — | server.ts | GET /api/health, GET /api/rates |

## Core modules
orchestrator.ts (1079 l) transfer state machine · transfers/build.ts (400) build from quote ·
liquidity.ts + liquidity/{best,lifi,uniswap,cow,rfq,fx-swapper} venues ·
rates.ts independent mid · fx.ts · chain.ts (viem) · sepa.ts · reconcile.ts ·
ens.ts (CCIP-Read encoding, signer) · usd-token.ts (the dollar token: USDC, or zUSD on staging) ·
log-range.ts (eth_getLogs window halves on RPC range refusals) · users/display-name.ts ·
payment-requests.ts (707) · pay.ts · documents.ts · receipt.ts · audit.ts ·
checkout-service.ts (checkout scope, allowlist, hashed credential) · checkout-webhook.ts (signed state-change hint, delivered from the outbox) · outbox.ts (outbox worker: claim, backoff, dead letter) ·
merchant-links.ts (link codes, availability, re-checks, service view) ·
http/standard-webhooks.ts (sign and verify, both directions) ·
wallet/signature-check.ts (the one signed-message verifier: EIP-1271, ECDSA, ERC-6492) ·
wallet-sync/{sync,valuation,token-class,token-lists,ownership (proof checked on the wallet's chain),revalue (price retry)}

## Domain (pure rules)
roles (5 roles → permissions) · plans (capabilities) · drafts (state machine) ·
invoices/invoicing/vat-ids/jurisdictions · income-invoices (drafts from wallet receipts) · coa (chart + default rules) · ledger (FIFO holdings, disposals, gains per month) ·
wallet-ownership (proof challenge and state) ·
safe-books (from when a Safe's movements are an account's books) ·
accounts · ceilings · residency · monerium-profile

## HTTP layer (http/)
sessions · guards · policy · passkey-assertion · error-log · known-errors · async-errors
