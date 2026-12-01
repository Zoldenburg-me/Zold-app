/**
 * The store's collections and their row types: what `store.list` returns
 * and what store/pg/backend.ts maps onto its tables (TABLE).
 */
import type {
  Account,
  AccountRule,
  ChartAccount,
  Contact,
  DraftPayment,
  ImportedWallet,
  Invoice,
  LedgerEntry,
  Member,
  Organisation,
} from "../domain/types.js";
import type {
  ConversionSweep,
  MerchantLink,
  Operator,
  OperatorSession,
  CryptoDeposit,
  CryptoSend,
  MoneriumIssueRecord,
  PaymentRequest,
  Quote,
  ReceiptShare,
  PendingSafeOp,
  RecoveryRequest,
  ServiceCredential,
  Session,
  ShopifyConnection,
  ShopifyDelivery,
  StoredDocument,
  Transfer,
  OutboxRow,
  User,
} from "./types.js";

export interface Db {
  users: User[];
  quotes: Quote[];
  transfers: Transfer[];
  sessions: Session[];
  /** Admin dashboard operators and their sessions (operators/). */
  operators: Operator[];
  operatorSessions: OperatorSession[];
  /** Hashed bearer credentials of our own services (checkout-service.ts). */
  serviceCredentials: ServiceCredential[];
  /** Public shareable receipts, keyed by an unguessable slug. */
  receiptShares: ReceiptShare[];
  /** Account documents (receipts, statements, balance and ownership letters):
   *  frozen snapshots under a verification code. See documents.ts. */
  documents: StoredDocument[];
  /** Payment requests (pay links): an amount somebody asked to be paid, the
   *  ways it can be paid, and what arrived against it. See payment-requests.ts. */
  paymentRequests: PaymentRequest[];
  /** Shopify stores connected to an organisation as a payments app. The access
   *  token is encrypted at rest and never leaves this process. */
  shopifyConnections: ShopifyConnection[];
  /** Shopify webhook delivery ids and the shop each is bound to, for 72 hours. */
  shopifyDeliveries: ShopifyDelivery[];
  /** An org's consent that the checkout service opens requests for one
   *  Shopify shop (merchant-links.ts). Revoked, never deleted. */
  merchantLinks: MerchantLink[];
  /** Monerium issue-order ids already reflected in local receipt state. */
  processedMoneriumOrders: string[];
  /** Monerium webhook delivery ids already accepted. */
  processedMoneriumWebhooks: string[];
  /** The bank facts of each processed issue order, for the statement line. */
  moneriumIssueOrders: MoneriumIssueRecord[];
  /** Monthly leftover sweeps (bookkeeping/statement.ts). */
  conversionSweeps: ConversionSweep[];
  /** Inbound crypto seen at a user's account, and what became of it. */
  cryptoDeposits: CryptoDeposit[];
  cryptoSends: CryptoSend[];
  /** Append-only audit trail: segment decisions, consents, partner events. */
  audit: import("../audit.js").AuditEntry[];
  /** Managed KYC guardian recovery requests. */
  recoveryRequests: RecoveryRequest[];
  /** Org Safe operations waiting for their owners' signatures. */
  safeOps: PendingSafeOp[];
  /**
   * Last block scanned for inbound crypto, per chain id.
   *
   * A string, as bigint has no JSON form. Per chain because
   * deployments.json is too: a testnet cursor must not be read as a local one
   * and skip every block on a fresh chain.
   */
  cryptoDepositCursor: Record<string, string>;

  // ── The organisation domain (docs/business-accounts.md) ───────────────────
  //
  // A User is only a login identity; the tenant that holds money is an
  // Organisation, and a user reaches one through a Member row.
  organisations: Organisation[];
  members: Member[];
  accounts: Account[];
  importedWallets: ImportedWallet[];
  contacts: Contact[];
  drafts: DraftPayment[];
  invoices: Invoice[];
  chartAccounts: ChartAccount[];
  accountRules: AccountRule[];
  ledger: LedgerEntry[];
  /** Notifications written with the change that caused them (outbox.ts). */
  outbox: OutboxRow[];
}
