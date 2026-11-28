# Data

One backend behind `store.ts`, one collection per table: store/pg/ over
`DATABASE_URL`, Postgres 17 (app.zoldhq.com) or PGlite (`pglite:memory`,
`pglite:<dir>`; local and the suites). Numbered SQL migrations in
services/api/migrations/ are applied by the deploy (`npm run db:migrate`),
never by the API on Postgres; PGlite is migrated on open
(docs/postgres-store-design.md). Collection shapes: store/collections.ts
(`Db`), rows: store/types.ts. `npm run dev` starts on `pglite:memory`, empty.

## Collections
Personal side
- users (passkey, passkeySafe, iban/ibanBic + ibanSince, monerium, paymentPage) · sessions
- quotes → transfers (orchestrator states, custody, marginBps)
- paymentRequests (source: app | shopify; `source.linkId` when the checkout opened it) · receiptShares · documents
- cryptoDeposits (arrivedAt = block time) · conversionSweeps · moneriumIssueOrders
- processedMoneriumOrders / processedMoneriumWebhooks (idempotency)
- recoveryRequests · safeOps (org Safe ops awaiting owner signatures; ended, never deleted) · shopifyConnections · shopifyDeliveries (webhook delivery id → shop, 72 h) · merchantLinks (revoked, never deleted; secret sealed) · audit

Organisations (`entity` company | sole_trader; a company's own Safe is `safe`,
addressed, written only by setOrgSafePlan, never in users.passkeySafe)
```
organisations ─┬─ members (role, status, invite)
               ├─ accounts (currency, backingUserId → users, backedSince, gate, profile)
               ├─ importedWallets (sync cursor; ownership proof and pending challenge on the row)
               ├─ contacts (bankAccounts, fingerprint)
               ├─ drafts (payment runs: DRAFT→PENDING_REVIEW→REVIEWED→EXECUTING→EXECUTED; CANCELLED before execution)
               ├─ invoices (incoming via link; outgoing issued snapshot; DRAFT from wallet receipts, settled by ledger rows)
               ├─ chartAccounts + accountRules (default rules on org create)
               └─ ledger (entries; `statement` = the euro account's lines, Belege)
```

## Rules baked into the data
- Nothing in store.ts deletes an org, account, invoice or ledger row.
- Gating is read-time (plans/capabilities), never a write-time delete.
- Ledger accountCode: set by a rule (`accountCodeAuto`) or a person (PATCH).
- Ledger `valuation`: set once when an unvalued wallet row is valued by a price retry, with its source.
- Invoice link tokens are looked up by hash (linkTokenHash) and kept sealed (linkTokenEnc, stored-secrets.ts) so the maker can read the link again; sessions by tokenHash.
- A send link is an Invoice with `sendLink {maxTotal, note}`; its payment is `payment.transferId` or `payment.cryptoSendId`, tied by /paying.
