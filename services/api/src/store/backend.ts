/**
 * The store's interface (docs/postgres-store-design.md §3): every method
 * returns a Promise, plus `list`, `tx` and `close`; and the transaction scope
 * the Postgres backend (store/pg/backend.ts) runs its calls in.
 *
 * Rows are copies: what goes in is cloned and what comes out is cloned, so a
 * caller that changes a row it read changes nothing stored. State-change
 * listeners run inside the write and return outbox rows (outbox.ts); the
 * outbox's listeners run after the commit.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { describeCause } from "../http/log-cause.js";
import type { AuditEntry } from "../audit.js";
import type { DeleteUserRefusal } from "./rules.js";
import type { StoredDocument } from "../documents.js";
import type { PaymentRequest, PaymentRequestState } from "../payment-requests.js";
import type { Segment } from "../domain/segments.js";
import type { ShopifyConnection, ShopifyDelivery } from "../shopify/types.js";
import type {
  Account,
  AccountRule,
  ChartAccount,
  Contact,
  DraftActivity,
  DraftPayment,
  DraftState,
  ImportedWallet,
  Invoice,
  InvoiceState,
  LedgerEntry,
  Member,
  Organisation,
  OrgSafePlan,
} from "../domain/types.js";
import type { Db } from "./collections.js";
import type { DraftCondition, MoneriumTokens, ReviewResolution, ReviewResult, StateListener } from "./rules.js";
import type {
  ConversionSweep,
  CryptoDeposit,
  CryptoSend,
  MerchantLink,
  MoneriumIssueRecord,
  Operator,
  OperatorCredential,
  OperatorSession,
  OutboxDraft,
  OutboxOutcome,
  OutboxRow,
  PendingExecution,
  PendingExecutionKind,
  PendingSafeOp,
  Quote,
  ReceiptShare,
  RecoveryRequest,
  RecoveryRequestStatus,
  SafeOpSignature,
  ServiceCredential,
  Session,
  Transfer,
  User,
} from "./types.js";

export type Collection = keyof Db;

type HoldResult = { ok: true; holdId: string } | { ok: false; usedEur: number; capEur: number };
/** Called inside the write that moved a row's state, on a copy of the row:
 *  what it returns goes into the outbox in the same write (outbox.ts). */
export type TransferStateListener = StateListener<Transfer>;
export type PaymentRequestStateListener = StateListener<PaymentRequest>;

export interface StoreMethods {
  serviceCredentials(service: "checkout"): Promise<readonly ServiceCredential[]>;
  audit(entry: AuditEntry): Promise<void>;
  cryptoDepositCursor(chainId: string | number): Promise<bigint | undefined>;
  addUser(u: User): Promise<void>;
  lockUser(id: string): Promise<User | undefined>;
  lockKey(_key: string): Promise<void>;
  updateUser(id: string, patch: Partial<User>): Promise<User>;
  /**
   * Erase a user for a GDPR request (routes/admin-users.ts): the users row,
   * its sessions, payment handle, personal payment requests and recovery
   * requests go, the personal org's contacts and imported wallets go, and its
   * org member rows lose name and email. Bookkeeping stays: transfers, ledger,
   * crypto deposits, documents and audit keep the bare userId. Refused as
   * deleteUserRefusal says; the authorize and crypto-send claims lock the
   * user row first, so none lands between the check and the delete.
   */
  deleteUser(userId: string, at?: string): Promise<{ ok: true } | DeleteUserRefusal>;
  recordPasskeyUse(id: string, credentialId: string, signCount: number): Promise<User | undefined>;
  storeMoneriumTokens(id: string, expectedRefreshEnc: string, next: MoneriumTokens): Promise<User | undefined>;
  countEmailCodeAttempt(id: string, max: number, now?: number): Promise<User | undefined>;
  rotateServiceCredential(next: ServiceCredential, overlapMs: number, by: string, revoked?: boolean): Promise<string>;
  auditFor(userId?: string, limit?: number): Promise<AuditEntry[]>;
  setSegment(id: string, segment: { value: Segment; reasonCode: string; decidedAt: string; decidedBy: "system" | "admin"; gate?: { reason: string; needs: string; }; }, by?: "system" | "admin"): Promise<User>;
  addConsent(id: string, consent: { kind: "zold_terms" | "partner_share"; partner?: string; version: string; at: string; ip?: string; }): Promise<User>;
  addUsAnswers(id: string, answers: { usPerson?: boolean; usCitizen?: boolean; usGreenCard?: boolean; usTaxResident?: boolean; companyUsNexus?: boolean | null; answeredAt: string; version: string; }): Promise<User>;
  addRecoveryRequest(r: RecoveryRequest): Promise<void>;
  updateRecoveryRequest(id: string, patch: Partial<RecoveryRequest>): Promise<RecoveryRequest>;
  updateRecoveryRequestFrom(id: string, from: readonly RecoveryRequestStatus[], patch: Partial<RecoveryRequest>): Promise<RecoveryRequest | null>;
  updateRecoveryRelay(id: string, token: string, patch: Partial<RecoveryRequest>): Promise<RecoveryRequest | null>;
  countRecoveryOtpAttempt(id: string, max: number): Promise<{ request: RecoveryRequest; attempts: number; over: boolean; } | null>;
  findRecoveryRequest(id: string): Promise<RecoveryRequest | undefined>;
  recoveryRequestsForUser(userId: string): Promise<RecoveryRequest[]>;
  addSafeOp(op: PendingSafeOp): Promise<PendingSafeOp>;
  findSafeOp(id: string): Promise<PendingSafeOp | undefined>;
  safeOpsOf(orgId: string): Promise<PendingSafeOp[]>;
  endPendingSafeOp(id: string, patch: { state: "EXPIRED" | "INVALIDATED" | "CANCELLED"; reason: string; }): Promise<PendingSafeOp | null>;
  dropSafeOpSignatures(id: string, ownerAddresses: string[], reason: string, at?: string): Promise<PendingSafeOp | null>;
  addSafeOpSignature(id: string, sig: SafeOpSignature): Promise<PendingSafeOp | null>;
  claimSafeOpRelay(id: string): Promise<PendingSafeOp | null>;
  finishSafeOp(id: string, patch: Pick<PendingSafeOp, "state"> & Partial<Pick<PendingSafeOp, "reason" | "userOpHash" | "txHash">>): Promise<PendingSafeOp>;
  findUserByAddress(address: string): Promise<User | undefined>;
  /** The user whose payment page shows this deposit address. */
  findUserByDepositAddress(address: string): Promise<User | undefined>;
  findUserByCredential(credentialId: string): Promise<User | undefined>;
  usersByEmail(email: string): Promise<User[]>;
  findUserByEmail(email: string): Promise<User>;
  findUserBySafeAddress(address: string): Promise<User | undefined>;
  mirroredOrderIds(): Promise<string[]>;
  isOrderProcessed(orderId: string): Promise<boolean>;
  markOrderProcessed(orderId: string): Promise<boolean>;
  isWebhookProcessed(webhookId: string): Promise<boolean>;
  markWebhookProcessed(webhookId: string): Promise<boolean>;
  addQuote(q: Quote): Promise<void>;
  consumeQuote(id: string, now?: number): Promise<boolean>;
  expireQuote(id: string): Promise<boolean>;
  addTransfer(t: Transfer): Promise<void>;
  heldEurToday(userId: string, day?: string): Promise<number>;
  addTransferUnderHold(t: Transfer, holdId: string): Promise<void>;
  releaseCapHold(holdId: string): Promise<void>;
  putPendingExecution(kind: PendingExecutionKind, id: string, entry: PendingExecution): Promise<void>;
  findPendingExecution(kind: PendingExecutionKind, id: string): Promise<PendingExecution | undefined>;
  dropPendingExecution(kind: PendingExecutionKind, id: string): Promise<void>;
  claimAuthorization(id: string): Promise<boolean>;
  updateTransfer(id: string, patch: Partial<Transfer>): Promise<Transfer>;
  appendTransferStep(id: string, step: { step: string; hash: string; outputLogIndexes?: number[]; }, patch?: Partial<Transfer>): Promise<Transfer>;
  resolveTransferReview(id: string, r: ReviewResolution): Promise<ReviewResult>;
  findReceiptShareByTransfer(transferId: string): Promise<ReceiptShare | undefined>;
  findReceiptShareBySlug(slug: string): Promise<ReceiptShare | undefined>;
  addDocument(d: StoredDocument): Promise<StoredDocument>;
  updateDocument(id: string, patch: Partial<StoredDocument>): Promise<StoredDocument>;
  findDocumentByCode(code: string): Promise<StoredDocument | undefined>;
  documentsForUser(userId: string): Promise<StoredDocument[]>;
  addPaymentRequest(r: PaymentRequest): Promise<PaymentRequest>;
  updatePaymentRequest(id: string, patch: Partial<PaymentRequest>): Promise<PaymentRequest>;
  updatePaymentRequestFrom(id: string, from: readonly PaymentRequestState[], patch: Partial<PaymentRequest>): Promise<PaymentRequest | null>;
  cancelUnpaidPaymentRequest(id: string, now?: Date, evenIfExpired?: boolean): Promise<PaymentRequest | null>;
  recordPaymentRequestPayment(id: string, apply: (r: PaymentRequest) => Partial<PaymentRequest> | null): Promise<{ request: PaymentRequest; from: PaymentRequestState; written: boolean; }>;
  enqueueOutbox(draft: OutboxDraft): Promise<OutboxRow>;
  claimOutbox(limit: number, leaseMs: number, kinds: readonly string[]): Promise<OutboxRow[]>;
  settleOutbox(id: string, attempt: number, outcome: OutboxOutcome): Promise<boolean>;
  pruneOutbox(before: string): Promise<number>;
  outboxCounts(): Promise<{ pending: number; dead: number; }>;
  findOutboxRow(id: string): Promise<OutboxRow | undefined>;
  findPaymentRequest(id: string): Promise<PaymentRequest | undefined>;
  findPaymentRequestByCode(code: string): Promise<PaymentRequest | undefined>;
  paymentRequestsForUser(userId: string): Promise<PaymentRequest[]>;
  findPaymentRequestBySource(kind: string, externalId: string, shop: string): Promise<PaymentRequest | undefined>;
  addShopifyConnection(c: ShopifyConnection): Promise<ShopifyConnection>;
  updateShopifyConnection(id: string, patch: Partial<ShopifyConnection>): Promise<ShopifyConnection>;
  removeShopifyConnection(id: string): Promise<void>;
  findShopifyConnectionByShop(shop: string): Promise<ShopifyConnection | undefined>;
  shopifyConnectionsForOrg(orgId: string): Promise<ShopifyConnection[]>;
  shopifyDelivery(id: string): Promise<ShopifyDelivery | undefined>;
  recordShopifyDelivery(d: ShopifyDelivery): Promise<ShopifyDelivery>;
  markShopifyDeliveryHandled(id: string): Promise<void>;
  addMerchantLink(l: MerchantLink): Promise<MerchantLink>;
  updateMerchantLink(id: string, patch: Partial<MerchantLink>): Promise<MerchantLink>;
  findMerchantLink(id: string): Promise<MerchantLink | undefined>;
  activeMerchantLinkForShop(shop: string): Promise<MerchantLink | undefined>;
  merchantLinksForOrg(orgId: string): Promise<readonly MerchantLink[]>;
  addReceiptShare(s: ReceiptShare): Promise<void>;
  revokeReceiptShare(id: string): Promise<ReceiptShare>;
  addSession(s: Session): Promise<boolean>;
  revokeOtherSessions(userId: string, keepId?: string): Promise<number>;
  pruneSessions(): Promise<void>;
  findSessionByTokenHash(tokenHash: string): Promise<Session | undefined>;
  revokeSession(id: string): Promise<Session>;
  touchSession(id: string): Promise<Session>;
  findOperator(id: string): Promise<Operator | undefined>;
  findOperatorByEmail(email: string): Promise<Operator | undefined>;
  findOperatorCredential(credentialId: string): Promise<{ operator: Operator; credential: OperatorCredential; } | undefined>;
  addOperator(o: Operator): Promise<Operator>;
  addOperatorCredential(operatorId: string, credential: OperatorCredential): Promise<Operator>;
  /** Takes one passkey off an operator; the caller decides whether it may. */
  removeOperatorCredential(operatorId: string, credentialId: string): Promise<Operator>;
  recordOperatorCredentialUse(operatorId: string, credentialId: string, signCount: number): Promise<void>;
  disableOperator(id: string): Promise<Operator>;
  addOperatorSession(s: OperatorSession): Promise<void>;
  findOperatorSessionByTokenHash(tokenHash: string): Promise<OperatorSession | undefined>;
  revokeOperatorSession(id: string): Promise<OperatorSession>;
  touchOperatorSession(id: string): Promise<OperatorSession>;
  findUserByHandle(handle: string): Promise<User | undefined>;
  findUser(id: string): Promise<User | undefined>;
  findOrgByHandle(handle: string): Promise<Organisation | undefined>;
  findQuote(id: string): Promise<Quote | undefined>;
  findTransfer(id: string): Promise<Transfer | undefined>;
  findCryptoSend(id: string): Promise<CryptoSend | undefined>;
  addCryptoSendUnderHold(s: CryptoSend, holdId: string): Promise<void>;
  /** Claim the one submission of a send: two requests carrying the same signature cannot both pass it. */
  claimCryptoSend(id: string, userOpHash?: string): Promise<boolean>;
  updateCryptoSendFrom(id: string, from: readonly ("CREATED" | "SUBMITTED" | "SENT" | "FAILED")[], patch: Partial<Pick<CryptoSend, "state" | "userOpHash" | "txHash" | "error">>): Promise<CryptoSend | null>;
  updateCryptoSend(id: string, patch: Partial<Pick<CryptoSend, "state" | "userOpHash" | "txHash" | "error">>): Promise<CryptoSend>;
  findCryptoDeposit(chainId: number, txHash: string, logIndex: number): Promise<CryptoDeposit | undefined>;
  addCryptoDeposit(d: CryptoDeposit): Promise<CryptoDeposit>;
  updateCryptoDeposit(id: string, patch: Partial<CryptoDeposit>): Promise<CryptoDeposit>;
  patchCryptoDeposit(id: string, make: (d: CryptoDeposit) => Partial<CryptoDeposit> | null): Promise<CryptoDeposit | null>;
  settleCryptoDeposit(id: string, decide: (d: CryptoDeposit) => Partial<CryptoDeposit>): Promise<CryptoDeposit | null>;
  setCryptoDepositCursor(chainId: string | number, block: bigint): Promise<void>;
  addOrganisation(org: Organisation, seedCoa?: boolean): Promise<Organisation>;
  findOrganisation(id: string): Promise<Organisation | undefined>;
  updateOrganisationIf(id: string, ok: (o: Organisation) => boolean, patch: (o: Organisation) => Partial<Organisation>): Promise<Organisation | null>;
  lockOrganisation(id: string): Promise<Organisation | undefined>;
  updateOrganisation(id: string, patch: Partial<Organisation>): Promise<Organisation>;
  setOrgSafePlan(orgId: string, plan: OrgSafePlan): Promise<Organisation>;
  replaceUndeployedOrgSafePlan(orgId: string, oldAddress: string, plan: OrgSafePlan): Promise<Organisation>;
  organisationsForUser(userId: string): Promise<{ member: Member; org: Organisation; }[]>;
  addMember(m: Member): Promise<Member>;
  findMember(id: string): Promise<Member | undefined>;
  memberFor(orgId: string, userId: string): Promise<Member>;
  findMemberByInviteHash(tokenHash: string): Promise<Member | undefined>;
  membersOf(orgId: string): Promise<Member[]>;
  updateMember(id: string, patch: Partial<Member>): Promise<Member>;
  updateMemberChecked(id: string, patch: Partial<Member>, allowed: (members: Member[], member: Member) => boolean): Promise<Member | null>;
  acceptInvite(id: string, tokenHash: string, userId: string, at?: string): Promise<Member | null>;
  addAccount(a: Account): Promise<Account | null>;
  findAccount(id: string): Promise<Account | undefined>;
  accountsOf(orgId: string): Promise<Account[]>;
  accountsAtAddress(address: string): Promise<Account[]>;
  updateAccount(id: string, patch: Partial<Account>): Promise<Account>;
  addContact(c: Contact): Promise<Contact>;
  findContact(id: string): Promise<Contact | undefined>;
  contactsOf(orgId: string): Promise<Contact[]>;
  updateContact(id: string, patch: Partial<Contact>): Promise<Contact>;
  removeContact(id: string): Promise<boolean>;
  addDraft(d: DraftPayment): Promise<DraftPayment>;
  findDraft(id: string): Promise<DraftPayment | undefined>;
  draftsOf(orgId: string): Promise<DraftPayment[]>;
  updateDraft(id: string, patch: Partial<DraftPayment>): Promise<DraftPayment>;
  appendDraftActivity(id: string, entry: DraftActivity, patch?: Partial<DraftPayment>): Promise<DraftPayment>;
  updateDraftFrom(id: string, patch: Partial<DraftPayment>, c: DraftCondition): Promise<DraftPayment | null>;
  claimDraftExecution(id: string, from?: DraftState[], expectedUpdatedAt?: string): Promise<DraftPayment | null>;
  addInvoice(i: Invoice): Promise<Invoice>;
  findInvoice(id: string): Promise<Invoice | undefined>;
  findInvoiceByLinkHash(hash: string): Promise<Invoice | undefined>;
  invoicesOf(orgId: string): Promise<Invoice[]>;
  updateInvoice(id: string, patch: Partial<Invoice>): Promise<Invoice>;
  updateInvoiceFrom(id: string, from: readonly InvoiceState[], patch: Partial<Invoice>): Promise<Invoice | null>;
  settleInvoice(id: string, ref: string, update: (i: Invoice) => Partial<Invoice>, replace?: boolean): Promise<Invoice | null>;
  /** `payAs` is written over any earlier one: a new run re-prices. */
  startInvoicePayment(invoiceId: string, from: readonly InvoiceState[], draft: DraftPayment, payAs?: NonNullable<Invoice["payment"]>["payAs"]): Promise<{ invoice: Invoice; draft: DraftPayment; } | null>;
  addImportedWallet(w: ImportedWallet): Promise<ImportedWallet>;
  findImportedWallet(id: string): Promise<ImportedWallet | undefined>;
  importedWalletsOf(orgId: string): Promise<ImportedWallet[]>;
  updateImportedWallet(id: string, patch: Partial<ImportedWallet>): Promise<ImportedWallet>;
  removeImportedWallet(id: string): Promise<boolean>;
  chartOf(orgId: string): Promise<ChartAccount[]>;
  addChartAccount(c: ChartAccount): Promise<ChartAccount>;
  rulesOf(orgId: string): Promise<AccountRule[]>;
  addAccountRule(r: AccountRule): Promise<AccountRule>;
  removeAccountRule(id: string): Promise<boolean>;
  seedChartOfAccounts(orgId: string): Promise<void>;
  ledgerOf(orgId: string): Promise<LedgerEntry[]>;
  addLedgerEntries(entries: LedgerEntry[]): Promise<LedgerEntry[]>;
  updateLedgerEntry(id: string, patch: Partial<LedgerEntry>): Promise<LedgerEntry>;
  replaceLedgerEntries(entries: LedgerEntry[]): Promise<void>;
  recordMoneriumIssue(r: MoneriumIssueRecord): Promise<MoneriumIssueRecord>;
  addConversionSweep(s: ConversionSweep): Promise<ConversionSweep>;
  documentsForOrg(orgId: string): Promise<StoredDocument[]>;
  onTransferStateChange(listener: TransferStateListener): void;
  onPaymentRequestStateChange(listener: PaymentRequestStateListener): void;
  onOutboxWritten(listener: () => void): void;
  list<K extends Collection>(name: K): Promise<Db[K]>;
  /**
   * Hold part of a daily cap. `used` is recomputed inside the same
   * transaction as the hold, so it may read the store.
   */
  holdDailyCap(capKey: string, eur: number, capEur: number, used: () => number | Promise<number>): Promise<HoldResult>;
  /** Change one sub-object from its stored value (§2 rule 2): `fn` gets the
   *  value on the row and returns the new one; `patch` goes in the same write. */
  patchUserSub<K extends "passkeySafe" | "monerium">(id: string, key: K, fn: (current: User[K]) => User[K], patch?: Partial<User>): Promise<User>;
  patchOrgSub<K extends "invoicing" | "integrations">(id: string, key: K, fn: (current: Organisation[K]) => Organisation[K], patch?: Partial<Organisation>): Promise<Organisation>;
  patchTransferSub<K extends keyof Transfer>(id: string, key: K, fn: (current: Transfer[K]) => Transfer[K], patch?: Partial<Transfer>): Promise<Transfer>;
}

export type StoreBackend = StoreMethods & {
  /**
   * Run `fn` as one transaction. Awaits inside are allowed; partner and
   * chain calls are not (scripts/check.ts refuses them). Nested calls join
   * the transaction they run in.
   */
  tx<T>(fn: (t: StoreMethods) => Promise<T> | T): Promise<T>;
  close(): Promise<void>;
};

/** A FIFO mutex: one holder at a time, in the order they asked. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    return prev.then(fn).finally(release);
  }
}

/** The transaction a call is made in, while it lasts, and whose it is, and
 *  what runs once it has committed or once it has been dropped. */
type Scope = { open: boolean; owner: object; t: StoreMethods; hooks: TxHooks; children: Mutex };
/** What a transaction runs when it ends: `committed` after the commit and
 *  `dropped` when it was rolled back. */
export type TxHooks = { committed: (() => void)[]; dropped: (() => void)[] };
export const newTxHooks = (): TxHooks => ({ committed: [], dropped: [] });
const scope = new AsyncLocalStorage<Scope>();

/** The open transaction of the backend `owner` this call runs in, if any. */
export function currentTx(owner: object): StoreMethods | undefined {
  const s = scope.getStore();
  return s?.open && s.owner === owner ? s.t : undefined;
}

/** The open transaction this call runs in, of any backend: an identity only. */
export function openTxToken(): object | undefined {
  const s = scope.getStore();
  return s?.open ? s : undefined;
}

/**
 * Refuse partner and chain I/O inside a `store.tx` (§3): a transaction does
 * not span I/O we do not own: its row locks would hold every other store call
 * behind a partner's latency. `fetch`
 * (which the adapters and viem's HTTP transport use) is guarded below, and
 * `writeAndWait` (chain.ts) calls this itself.
 */
export function refuseInTx(what: string): void {
  if (scope.getStore()?.open) throw new Error(`${what} inside a store.tx: a transaction does not span I/O we do not own`);
}

/** `fetch` refuses inside a transaction. Installed once, when the store loads. */
const FETCH_GUARD = Symbol.for("zold.store.fetch-guard");
function guardFetch() {
  const g = globalThis as typeof globalThis & { [FETCH_GUARD]?: true };
  if (g[FETCH_GUARD] || typeof g.fetch !== "function") return;
  const fetch = g.fetch.bind(g);
  g.fetch = ((...args: Parameters<typeof fetch>) => {
    refuseInTx("fetch");
    return fetch(...args);
  }) as typeof fetch;
  g[FETCH_GUARD] = true;
}
guardFetch();

/**
 * Inside an open transaction, hold `fn` until it has committed, and run
 * `dropped` instead if the transaction fails; true when held. A response sent
 * from a `store.tx` callback goes out after the write is on disk
 * (http/send-after-commit.ts).
 */
export function deferToCommit(fn: () => void, dropped?: () => void): boolean {
  const s = scope.getStore();
  if (!s?.open) return false;
  s.hooks.committed.push(fn);
  if (dropped) s.hooks.dropped.push(dropped);
  return true;
}

/** Inside an open transaction, run `fn` if it fails; true when registered.
 *  Dropped hooks run last first: each undoes what came after the one before. */
export function onTxDropped(fn: () => void): boolean {
  const s = scope.getStore();
  if (!s?.open) return false;
  s.hooks.dropped.push(fn);
  return true;
}

/** Run each of `queue` in order (`reverse`: last first, as undo runs). One
 *  that throws is logged and the rest still run: the transaction has ended
 *  either way, and its caller must not see a failure for a commit that
 *  happened. */
function runEach(queue: (() => void)[], what: string, reverse = false): void {
  const fns = queue.splice(0);
  if (reverse) fns.reverse();
  for (const fn of fns) {
    try {
      fn();
    } catch (err) {
      console.error(`store: ${what} hook failed: ${describeCause(err)}`);
    }
  }
}

/** Settle a transaction's hooks on its outcome, and pass the outcome on. */
export function endTx<T>(p: Promise<T>, hooks: TxHooks): Promise<T> {
  return p.then(
    (out) => {
      hooks.dropped.length = 0;
      runEach(hooks.committed, "after-commit");
      return out;
    },
    (err) => {
      hooks.committed.length = 0;
      runEach(hooks.dropped, "dropped-transaction", true);
      throw err;
    },
  );
}

/** Run `fn` as `owner`'s transaction `t`: calls made from it join `t`. */
export async function inScope<T>(owner: object, t: StoreMethods, fn: (t: StoreMethods) => Promise<T> | T, hooks: TxHooks = newTxHooks()): Promise<T> {
  const s: Scope = { open: true, owner, t, hooks, children: new Mutex() };
  try {
    return await scope.run(s, () => fn(t));
  } finally {
    s.open = false;
  }
}

/**
 * A `store.tx` called inside `owner`'s open transaction, or undefined when
 * there is none. It joins the transaction, as one unit of it: the nested
 * transactions of one parent run one after another, each inside `savepoint`
 * (a SAVEPOINT, so a failure the caller catches undoes only the nested part
 * and the transaction goes on).
 * What it held for the commit goes on to the parent's commit if it succeeds,
 * and is dropped if it fails.
 */
export function nestedTx<T>(
  owner: object,
  fn: (t: StoreMethods) => Promise<T> | T,
  savepoint: <R>(fn: () => Promise<R>) => Promise<R> = (f) => f(),
): Promise<T> | undefined {
  const parent = scope.getStore();
  if (!parent?.open || parent.owner !== owner) return undefined;
  return parent.children.run(async () => {
    // Queued behind a sibling: the parent may have ended meanwhile (a nested
    // transaction it did not await), and then there is nothing to join.
    if (!parent.open) throw new Error("a nested store.tx outlived the transaction it was started in");
    const hooks = newTxHooks();
    const child: Scope = { open: true, owner, t: parent.t, hooks, children: new Mutex() };
    try {
      const out = await savepoint(() => scope.run(child, async () => await fn(parent.t)));
      parent.hooks.committed.push(...hooks.committed);
      parent.hooks.dropped.push(...hooks.dropped);
      return out;
    } catch (err) {
      hooks.committed.length = 0;
      runEach(hooks.dropped, "dropped-transaction", true);
      throw err;
    } finally {
      child.open = false;
    }
  });
}

/** The lock methods (lockUser, lockOrganisation, lockKey): a lock is held until
 *  its transaction ends, so outside one it would hold nothing. */
export const isLock = (name: string) => /^lock[A-Z]/.test(name);
export const lockOutsideTx = (name: string) => new Error(`${name} outside a store.tx holds nothing`);
