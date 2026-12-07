/**
 * The organisation-centric domain.
 *
 * A user is NOT an account: a business has several people and several
 * accounts, and a person may have several currencies. So the
 * tenant is an Organisation, money hangs off Accounts, and a User is only a
 * login identity that may belong to many orgs.
 *
 * See docs/business-accounts.md for the mapping from Gnosis Business.
 */

import type { InvoiceLanguage } from "./invoicing.js";

export type OrgType = "personal" | "business";

/** A business org is a legal person (company) or a person trading under
 *  their own name (sole_trader). See domain/org-entity.ts. */
export type OrgEntity = "company" | "sole_trader";

/**
 * A company org's own Safe (design note §2.2). Addressed, never derived: the
 * owner set changes with membership, so the address stops matching any owner
 * set it could be computed from. `owners` are the passkeys Zold added; the
 * chain's owner set and threshold are the truth and are read from the Safe on
 * every use, so neither is stored here. `owners` is not the member mapping:
 * which member an owner address belongs to is domain/org-signers.ts.
 * `planned` until the deployment is confirmed on chain; a plan stored
 * `planned` is one whose deployment may have landed, so a retry re-reads the
 * chain. Written only through store.setOrgSafePlan; personal and sole_trader
 * orgs have none.
 */
export interface OrgSafePlan {
  kind: "org";
  status: "planned" | "active";
  address: `0x${string}`;
  owners: { x: string; y: string }[];
  createdAt: string;
}

/** Monerium's profile kinds (GET /profiles `kind`). */
export type MoneriumProfileKind = "personal" | "corporate";

/** Stored on some orgs and never written. Read only by
 *  domain/payment-review.ts, for an org's default review policy; it grants no
 *  feature, since every feature is free (domain/plans.ts). */
export type PlanId = "starter" | "premium" | "business";

export type CostBasisMethod = "FIFO";

/**
 * A capability that some regulated partner must verify before it can be used.
 * Keyed per capability on purpose: Gnosis Business ran KYB twice (Triple-A for
 * payouts, Blockpass for cards) because each partner owns its own identity
 * relationship and neither accepts the other's. Collapsing these into one
 * `org.verified` boolean would claim an approval we were never given.
 */
export type VerifiableCapability =
  | "fiat_payout" // send to a bank account
  | "account_issuance" // be issued a local account / IBAN
  | "cards"; // not built; modelled so the UI can say why

export type VerificationStatus =
  | "unverified"
  | "requested"
  | "in_review"
  | "approved"
  | "rejected";

export interface Verification {
  capability: VerifiableCapability;
  status: VerificationStatus;
  /** Who actually holds the identity record. `null` while unverified.
   *  "sumsub" survives only for rows written before that path was removed. */
  provider: "monerium" | "sumsub" | "manual" | null;
  /** The provider's own id for this applicant, so a support question is
   *  answerable without re-deriving it. */
  applicantId?: string;
  requestedAt?: string;
  decidedAt?: string;
  /** Plain words a support person can act on; shown to the org. */
  reason?: string;
}

export interface Organisation {
  id: string;
  type: OrgType;
  /** Business orgs only, chosen at creation; read it through orgEntity(). */
  entity?: OrgEntity;
  /** Company orgs only; read it through orgSafePlan() (domain/org-safe-plan.ts). */
  safe?: OrgSafePlan;
  /** Company orgs only: Zoldenburg added as the org Safe's recovery guardian
   *  by an executed queue op (wallet/org-recovery.ts). A label for the UI;
   *  the recovery module on chain is the truth. */
  recovery?: { guardianAddress: `0x${string}`; addedAt: string };
  /** Display name. For a business this is the trading name; `legalName` is
   *  what appears on an invoice. */
  name: string;
  legalName?: string;
  taxId?: string;
  email?: string;
  address?: {
    line1?: string;
    line2?: string;
    city?: string;
    postalCode?: string;
    stateOrProvince?: string;
    /** ISO 3166-1 alpha-2. Some partners want alpha-3 — convert at the edge
     *  (stellar/sep9.ts), never store the converted form. */
    country: string;
  };
  /** Never written; see PlanId. */
  plan?: PlanId;
  /** The organisation's public page at /pay/:handle: bank transfer details of
   *  its euro account, under its own name. Handles share one namespace with
   *  users' pages, so a link never resolves to the wrong payee. */
  paymentPage?: { handle: string; displayName?: string; createdAt: string; updatedAt: string };
  /** Never written; see PlanId. */
  trial?: {
    grantsPlan: PlanId;
    startedAt: string;
    endsAt: string;
    endedAt?: string;
  };
  reporting: {
    currency: string; // ISO 4217, e.g. "EUR"
    timeZone: string; // IANA, e.g. "Europe/Berlin"
    costBasisMethod: CostBasisMethod;
  };
  verifications: Partial<Record<VerifiableCapability, Verification>>;
  /** Email that receives invoice and payment notifications. Falls back to the
   *  owner's address when unset. */
  notificationEmail?: string;
  /**
   * Everything needed to issue a compliant invoice without retyping it.
   *
   * This is the org's own identity as it must appear on a document it issues:
   * §14 Abs. 4 UStG wants the issuer's full name, address and Steuernummer or
   * USt-IdNr. on every invoice, so they live here once and prefill every time.
   * `display` covers only OPTIONAL blocks — see InvoiceDisplayOptions.
   */
  invoicing?: {
    /** USt-IdNr. (DE + 9 digits for Germany). */
    vatId?: string;
    /** Steuernummer, the alternative §14 Abs. 4 Nr. 2 accepts. */
    taxNumber?: string;
    /**
     * Kleinunternehmer under § 19 UStG. When set, new invoices default to the
     * §19 exemption and never to a VAT rate — getting that backwards is the
     * §14c mistake, and the default is where it would happen.
     */
    smallBusiness?: boolean;
    /** The rate this org normally charges. A number, not a German 19|7 union —
     *  see VatRate. Only consulted when not a small business. */
    defaultVatRate?: number;
    /** Rules the org added because its country needs something we do not
     *  encode. Always presented as user-supplied, never as validated. */
    customReasons?: {
      id: string;
      label: string;
      legalBasis?: string;
      invoiceNote: string;
      requiresRecipientVatId?: boolean;
    }[];
    /** Registration details German invoices commonly carry in the footer. */
    registerCourt?: string; // Amtsgericht
    registerNumber?: string; // HRB …
    managingDirector?: string; // Geschäftsführer
    /** Where the money should go. Rendered when display.bankDetails is on. */
    bank?: { holder?: string; iban?: string; bic?: string; bankName?: string };
    paymentTermsDays?: number;
    paymentTermsNote?: string;
    footerNote?: string;
    /** The logo printed on new invoices: a key of `logos`. */
    logoId?: string;
    /** Every logo ever set, by content hash, as a data URL (invoice-logo.ts).
     *  Never removed: an issued invoice prints the one it was issued with. */
    logos?: Record<string, string>;
    /** Per-year series, e.g. prefix "RE-{YYYY}-". */
    numberSeries?: { prefix: string; next: number; padding: number };
    /** Which optional blocks appear. Mandatory ones are not listed. */
    display?: Partial<Record<string, boolean>>;
    /** Extra label/value rows the issuer wants on every invoice. */
    customFields?: { label: string; value: string }[];
    language?: InvoiceLanguage;
  };
  /**
   * Accounting connectors. The credential is encrypted at rest and never
   * returned; `integrations.accounting` stays unavailable until one exists.
   */
  integrations?: {
    getmyinvoices?: {
      apiKeyEnc: string;
      /** Which account the key opened, as GetMyInvoices reported it. */
      accountName?: string;
      accountEmail?: string;
      accountId?: string;
      connectedAt: string;
      connectedByMemberId: string;
      /** Uploads land under this company; absent means the account's own. */
      companyId?: number;
      /** The manual bank account statement lines are added to, as picked at
       *  the last send. */
      bankAccountUid?: number;
    };
  };
  /**
   * Company orgs only: the company's own Monerium API keys (an app in the
   * company's Monerium developer section), proven against Monerium before
   * they are stored. The secret is encrypted at rest (stored-secrets.ts) and
   * never returned, in any form. `profile` is the corporate profile the keys
   * opened, as Monerium reported it at the last check. `safe` is the company
   * Safe's link to that profile and its IBAN request, as far as Zold has
   * taken them (routes/business/org-monerium-iban.ts); the IBAN itself is on
   * the EUR account once Monerium attributes it to the Safe. Nothing here
   * moves money.
   */
  monerium?: {
    clientId: string;
    clientSecretEnc: string;
    profile: { id: string; name?: string; state: string };
    connectedAt: string;
    checkedAt: string;
    /** Set when Monerium refused the stored keys at a later check. */
    rejectedAt?: string;
    /** Set when, at a later check, the keys no longer opened `profile`. */
    profileMissingAt?: string;
    connectedByMemberId: string;
    safe?: {
      address: `0x${string}`;
      /** The owner member whose passkey signed the ownership declaration. */
      signedByMemberId: string;
      /** When Monerium took the signed declaration (it may link later). */
      linkSubmittedAt: string;
      /** When Monerium showed the Safe linked under `profile`. */
      linkedAt?: string;
      ibanRequestedAt?: string;
      /** When Monerium listed the issued IBAN on another address or chain. */
      movedAwayAt?: string;
    };
  };
  /**
   * Whether a payment run needs a second person's approval before it is sent.
   * Absent, domain/payment-review.ts decides. Once set it is the org's own
   * policy, and only an owner changes it.
   */
  paymentReview?: {
    required: boolean;
    changedAt: string;
    /** "plan_change": recorded when the plan that required review was left. */
    source: "owner" | "plan_change";
    changedByMemberId?: string;
  };
  createdAt: string;
  updatedAt: string;
}

/**
 * Roles, narrowest to widest. `accountant` is separate from `payer` because the
 * person who categorises transactions is usually not the person allowed to send
 * money; collapsing them turns a bookkeeping login into a spending login.
 */
export type Role = "viewer" | "accountant" | "payer" | "admin" | "owner";

export const ROLES: Role[] = ["viewer", "accountant", "payer", "admin", "owner"];

export type MemberStatus = "invited" | "active" | "deactivated";

export interface Member {
  id: string;
  orgId: string;
  /** Unset until an invitation is accepted — the invitee may not have a login
   *  yet, and we must not create one on their behalf. */
  userId?: string;
  email: string;
  name?: string;
  role: Role;
  status: MemberStatus;
  invite?: {
    /** Hash of the token, never the token. The plaintext is returned once,
     *  at creation, and is not recoverable afterwards. */
    tokenHash: string;
    /** Gnosis expired invites after 3 days for security; we keep that. */
    expiresAt: string;
    invitedBy: string;
    message?: string;
  };
  invitedAt: string;
  acceptedAt?: string;
  deactivatedAt?: string;
  /** Company orgs: the Safe owner address Zold last added for this member's
   *  passkey. A label, never a grant: whether an address signs is the chain's
   *  answer (safeOwners), and whether this member may sign is signerRefusal's
   *  over the passkey they log in with. Kept so an old owner still on chain
   *  after a passkey change is named (domain/org-signers.ts). */
  signerAddress?: `0x${string}`;
}

// ── Accounts ────────────────────────────────────────────────────────────────

/** Currencies the account model knows about. Being listed here is NOT a claim
 *  that the rail works — see `AccountStatus.gated` and accounts.ts. */
export type CurrencyCode = "EUR" | "USD" | "GBP" | "CHF" | "KES" | "NGN";

export type AccountProvider =
  | "monerium"
  | "iron"
  | "triplea"
  | "yellowcard"
  /**
   * No candidate identified yet. Keep this separate from a named partner we
   * have not contracted with, or a currency with no provider at all looks one
   * email away from working.
   */
  | "none";

/**
 * `gated` is a normal resting state: the currency is real and the partner is
 * named, but we cannot open it yet. The UI shows "not available yet, needs X"
 * for it. Only EUR reaches `active` today.
 */
export type AccountStatus =
  | "gated"
  | "provisioning"
  | "active"
  | "suspended"
  | "error";

export interface AccountIdentifier {
  /** EUR/SEPA. */
  iban?: string;
  bic?: string;
  /** GB Faster Payments. */
  accountNumber?: string;
  sortCode?: string;
  /** US ACH. */
  routingNumber?: string;
  /** Mobile-money rails (KES/M-Pesa). */
  mobile?: string;
  /** NGN: a Nigerian bank account is a 10-digit NUBAN plus its bank code. */
  nuban?: string;
  bankCode?: string;
}

/** A bank payout from a company's own IBAN: one Monerium redeem order, signed
 *  by an owner's passkey (routes/business/org-monerium-payouts.ts). `pending`
 *  means Monerium holds the order; only `sent` means it processed it. */
export type CompanyPayoutState = "pending" | "sent" | "failed" | "unknown";

export interface CompanyBankPayout {
  id: string;
  amountEur: number;
  recipientName: string;
  recipientIban: string;
  reference?: string;
  /** The remittance line sent to Monerium. */
  memo: string;
  /** The exact redeem message the owner's passkey signed. */
  message: string;
  issuedAt: string;
  safeAddress: `0x${string}`;
  profileId: string;
  /** The owner member whose passkey signed it. */
  signedByMemberId: string;
  state: CompanyPayoutState;
  orderId?: string;
  /** Monerium's own order state, as last read. */
  providerState?: string;
  /** When Monerium processed it (its `meta.processedAt`), once `sent`: the
   *  statement's value date, not the day Zold first read it. */
  processedAt?: string;
  /** A fixed explanation for `failed` or `unknown`; never Monerium's body. */
  error?: string;
  /** The payment run and line this payout pays, when it is one line of a
   *  company bank run (routes/business/org-monerium-bank-runs.ts). */
  draftId?: string;
  lineId?: string;
  /** The invoice that run line pays, if any: the statement line links it. */
  invoiceId?: string;
  /** Monerium answered the order with a 2xx but no usable id: it holds an
   *  order Zold cannot follow, so the row is never cleared by hand. */
  acceptedWithoutId?: true;
  /** The owner member who cleared an `unknown` row after checking Monerium. */
  clearedByMemberId?: string;
  clearedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** One line of a company bank run. `signed`: the owner's passkey signed its
 *  redeem message and no order was asked for yet. `sending`: its order is
 *  being asked for and Monerium has not answered. `not_sent`: no order was
 *  asked for and none ever will be (the run stopped first, or its approval
 *  expired). The rest are the payout's own state (CompanyPayoutState). */
export type BankRunLineState = "signed" | "sending" | "not_sent" | CompanyPayoutState;

/**
 * A company bank run: a draft paid from the company's own IBAN, one Monerium
 * redeem order per line, each signed by the same owner's passkey. The lines
 * are sent one at a time in this order, and the run stops at the first line
 * Monerium does not accept.
 */
export interface CompanyBankRun {
  accountId: string;
  safeAddress: `0x${string}`;
  signedByMemberId: string;
  /** When the redeem messages were issued: a `signed` line past Monerium's
   *  window can never be sent. */
  issuedAt: string;
  lines: {
    lineId: string;
    /** The CompanyBankPayout row's id, once one is written. */
    payoutId: string;
    amountEur: number;
    recipientName: string;
    recipientIban: string;
    state: BankRunLineState;
    orderId?: string;
    /** Monerium's processing time, once `sent`. */
    processedAt?: string;
    /** A fixed explanation; never Monerium's body. */
    error?: string;
  }[];
}

export interface Account {
  id: string;
  orgId: string;
  currency: CurrencyCode;
  /** Human label, e.g. "Operating EUR". Defaults to "<currency> account". */
  label: string;
  status: AccountStatus;
  provider: AccountProvider | null;
  identifier: AccountIdentifier;
  /**
   * The smart account this currency settles to on-chain, where the currency is
   * tokenised (EUR -> EURe). Null for a rail with no token leg.
   */
  address?: `0x${string}`;
  /**
   * The User whose Safe funds this account and whose device key authorises
   * its debits.
   *
   * Spending authority lives with a device key held in one person's browser, so
   * an account is only spendable by that person — a `payer` on the org cannot
   * sign for someone else's key, and there is no server-side authority to fall
   * back on. Stored explicitly rather than inferred from the owner membership,
   * because membership changes and the key does not follow it.
   *
   * Unset on an account opened for a new organisation: provisioning a Safe and
   * a Monerium profile per org is not built, and execution refuses by name
   * rather than guessing at someone's wallet.
   */
  backingUserId?: string;
  /**
   * From when the backing Safe's movements are this account's, fixed when the
   * Safe was connected (domain/safe-books.ts). Absent on accounts connected
   * before it was recorded; the books then work it out from the Safe.
   */
  backedSince?: string;
  /**
   * The Monerium profile that owns the IBAN, as Monerium reported it when the
   * backing user's account was adopted or last re-checked: the legal entity a
   * bookkeeper or auditor needs to see. Read on the backing user's own
   * credentials, never taken from a request body. A business account may only
   * be backed by a `corporate` profile, a personal one by a `personal`
   * profile (Monerium Personal Terms §16). Unset on accounts adopted before
   * the check existed; a business account without it cannot send until it is
   * checked again. Execution re-reads the profile live in any case.
   */
  moneriumProfile?: {
    id: string;
    kind: MoneriumProfileKind;
    /** Monerium's name for the profile: the company for a corporate one.
     *  Absent when Monerium did not return one. */
    name?: string;
    checkedAt: string;
  };
  /** Why it is not open, and what would open it. Required when `gated`. */
  gate?: {
    reason: string;
    /** Named partner + missing piece, e.g. "Iron sandbox credentials". */
    needs: string;
  };
  /** Provider-side provisioning detail, for support. */
  detail?: string;
  /**
   * A company's own IBAN, as Monerium last reported it for this account. On
   * the account rather than the Monerium key record: removing and
   * reconnecting keys must not lose the fact that Monerium moved the IBAN
   * elsewhere (routes/business/org-monerium-iban.ts). `movedAwayAt` is read
   * only while the current profile and Safe still match, and cleared when
   * Monerium attributes the IBAN to the Safe again.
   */
  moneriumIban?: {
    safeAddress: `0x${string}`;
    profileId: string;
    movedAwayAt?: string;
  };
  /** Bank payouts sent from this account's IBAN, newest first (the last 50
   *  are kept). Empty on every other account. */
  moneriumPayouts?: CompanyBankPayout[];
  createdAt: string;
  updatedAt: string;
}

// ── Imported wallets (read-only; the Gnosis half) ───────────────────────────

export type WalletKind = "eoa" | "safe" | "mpc";

export interface ImportedWallet {
  id: string;
  orgId: string;
  address: `0x${string}`;
  chainId: number;
  label: string;
  kind: WalletKind;
  /**
   * Always "external". Stored so a signing path can assert on the row: we
   * hold no key for an imported wallet, and a future issued-wallet row must
   * not inherit signing rights by default.
   */
  custody: "external";
  sync: {
    status: "pending" | "syncing" | "synced" | "error";
    lastSyncedAt?: string;
    /** Last block scanned, as a string — JSON has no bigint. */
    cursor?: string;
    /** That block's hash when it was scanned: another hash there later means
     *  a booked block was replaced (wallet-sync/sync.ts). */
    cursorHash?: `0x${string}`;
    error?: string;
    /** First day to book, YYYY-MM-DD. Absent: book from the import onwards.
     *  Earlier history is the `ledger.historicalSync` capability. */
    from?: string;
    /** Transfers seen but not booked (a token whose decimals could not be
     *  read), and the last reason. Counted rather than dropped silently. */
    skipped?: number;
    lastSkipReason?: string;
  };
  /** The proof that the wallet is this organisation's (wallet-sync/ownership.ts).
   *  Absent: unproven. Kept when a later check fails, as `lapsed`. */
  ownership?: WalletOwnership;
  /** The one challenge waiting to be signed. Spent by the proof it produces. */
  ownershipChallenge?: WalletOwnershipChallenge;
  createdAt: string;
}

export interface WalletOwnershipChallenge {
  id: string;
  message: string;
  issuedAt: string;
  expiresAt: string;
}

export interface WalletOwnership {
  /** `proven`: the chain accepted the signature at `checkedAt`. `lapsed`: a
   *  later check was refused by the chain (owner signatures of a Safe whose
   *  owners changed; a message the Safe signed on chain stays valid). */
  status: "proven" | "lapsed";
  /** EIP-1271 when the address holds code, ECDSA when it does not. */
  method: "eip1271" | "ecdsa";
  /** The challenge text that was signed, and the signature: "0x" for a Safe
   *  that signed the message on chain. Re-checks use exactly these. */
  message: string;
  signature: `0x${string}`;
  provenAt: string;
  checkedAt: string;
  lapsedAt?: string;
  /** What the chain answered when the proof lapsed. */
  lapseReason?: string;
  provenByMemberId?: string;
}

// ── Address book ────────────────────────────────────────────────────────────

export interface ContactWallet {
  id: string;
  chainId: number;
  address: `0x${string}`;
  label?: string;
}

/**
 * A payee's bank details. Which fields are required depends on the destination
 * country, which is why this is a bag rather than a union — the validator in
 * contacts.ts decides per corridor and refuses rather than guessing.
 */
export interface ContactBankAccount {
  id: string;
  currency: CurrencyCode;
  country: string; // ISO 3166-1 alpha-2
  holderName: string;
  iban?: string;
  bic?: string;
  accountNumber?: string;
  sortCode?: string;
  routingNumber?: string;
  mobile?: string;
  label?: string;
}

export interface Contact {
  id: string;
  orgId: string;
  name: string;
  email?: string;
  wallets: ContactWallet[];
  bankAccounts: ContactBankAccount[];
  notes?: string;
  /** How this contact's wallet receipts are invoiced. Absent: they are not. */
  payerRule?: PayerRule;
  createdAt: string;
  updatedAt: string;
}

/**
 * A contact that pays for a service in amounts it decides itself (a DAO
 * paying a delegate): each month's wallet receipts from it become one draft
 * invoice. The rule holds what the receipts cannot say: what was supplied, to
 * whom the invoice is addressed, and the tax line. The organisation chooses
 * that line; Zold supplies no default for it.
 */
export interface PayerRule {
  serviceDescription: string;
  vat: { kind: "standard"; rate: number } | { kind: "exempt"; reason: string; note?: string };
  recipient: InvoiceParty;
  recipientIsBusiness?: boolean;
  supplyKind?: "services" | "goods";
  language?: InvoiceLanguage;
  notes?: string;
  updatedAt: string;
  updatedByMemberId: string;
}

// ── Draft payments (create -> review -> execute) ────────────────────────────

/**
 * `INVALID_DATA` (from Gnosis): the saved recipient changed after the draft
 * was made, so the draft stops until it is re-pointed at the current address.
 * It is not a failure state.
 */
export type DraftState =
  | "DRAFT"
  | "PENDING_REVIEW"
  | "REVIEWED"
  | "REJECTED"
  | "INVALID_DATA"
  | "EXECUTING"
  | "EXECUTED"
  | "FAILED"
  /** Withdrawn before anything was sent. Kept, never deleted. */
  | "CANCELLED";

export interface DraftLine {
  id: string;
  contactId?: string;
  /** Set when the line pays an incoming invoice: the invoice number becomes
   *  the SEPA reference and the invoice follows the transfer's state. */
  invoiceId?: string;
  /** Resolved at save time. Kept alongside contactId so a later change to the
   *  contact is *detectable* (-> INVALID_DATA) rather than invisible. */
  destination: {
    kind: "wallet" | "bank";
    chainId?: number;
    address?: `0x${string}`;
    bankAccountId?: string;
    /** Snapshot of the payee identity at save time. On the bank rails the name
     *  is part of the payout identity, so it is signed over, not decorative. */
    displayName: string;
    /**
     * Fingerprint of the resolved destination as it stood when the line was
     * saved. Compared — never displayed — against a fingerprint recomputed
     * from the contact at review and again at execution. A bank account can be
     * edited in place (same id, new IBAN), so identity alone does not detect
     * drift; this is what does.
     */
    fingerprint?: string;
  };
  asset: string; // token symbol or currency code
  amount: string; // decimal string; never a float
  accountCode?: string;
  note?: string;
  tags: string[];
}

export interface DraftActivity {
  at: string;
  actorMemberId: string;
  action: string;
  detail?: string;
}

export interface DraftPayment {
  id: string;
  orgId: string;
  /** Which account or imported wallet funds it. An imported wallet means the
   *  execution step builds an unsigned transaction instead of submitting. */
  source: { kind: "account"; accountId: string } | { kind: "wallet"; walletId: string };
  state: DraftState;
  lines: DraftLine[];
  createdByMemberId: string;
  reviewedByMemberId?: string;
  reviewedAt?: string;
  rejectedReason?: string;
  /** Set when a line's contact drifted; names the lines to re-point. */
  invalidLineIds?: string[];
  /** Transfers created when executed, in line order. */
  transferIds?: string[];
  /** Crypto sends created when executed: a run that pays a wallet. */
  cryptoSendIds?: string[];
  /** A company's bank run from its own IBAN, once its owner signed it. */
  bankRun?: CompanyBankRun;
  failureReason?: string;
  activity: DraftActivity[];
  createdAt: string;
  updatedAt: string;
}

// ── Invoices (the "Invoice-Me" one-time link) ───────────────────────────────

/**
 * Locked on submit, per Gnosis's rule: "once submitted, invoices are timestamped
 * and locked". Deleting is only allowed while unpaid.
 */
export type InvoiceState =
  /** An outgoing invoice collected from wallet receipts and not yet issued:
   *  no number, no issue date, nothing a customer has seen. */
  | "DRAFT"
  | "LINK_CREATED"
  | "SUBMITTED"
  | "PAYING"
  | "PAID"
  | "RECONCILED"
  /** An issued outgoing invoice a correction took the place of
   *  (`replacedBy`): kept in the records, never collected again. */
  | "REPLACED"
  | "DELETED";

export interface InvoiceLine {
  description: string;
  quantity: string;
  unitPrice: string;
  amount: string;
  /** The VAT rate this line was taxed at, on an issued invoice that charges VAT. */
  vatRate?: number;
  /** The wallet receipt this line invoices, on an invoice made from receipts. */
  receipt?: InvoiceLineReceipt;
}

/** What arrived, as the ledger row recorded it when the line was written. */
export interface InvoiceLineReceipt {
  ledgerEntryId: string;
  /** Block time. */
  at: string;
  chainId?: number;
  asset: string;
  token?: `0x${string}`;
  /** Decimal string in asset units. */
  amount: string;
  txHash: string;
  /** EUR value at receipt, in cents: what the row's `fiatValue` said. */
  eurCents: number;
}

/** A wallet row of the payer's that is on no invoice line, and why. */
export interface ExcludedReceipt {
  ledgerEntryId: string;
  at: string;
  asset: string;
  amount: string;
  txHash?: string;
  reason: string;
}

/**
 * Which way an invoice points.
 *
 * `incoming` is the original Invoice-Me flow: we generate a link, a supplier
 * fills it in, we pay it. `outgoing` is one WE issue to a customer, and it is
 * the one that has to satisfy §14 UStG — so it carries a frozen snapshot of
 * both parties and the VAT treatment, rather than reading them live. An issued
 * invoice must keep saying what it said on the day it was issued, even after
 * the org changes its address.
 */
export type InvoiceDirection = "incoming" | "outgoing";

export interface InvoiceParty {
  name?: string;
  addressLine?: string;
  postalCode?: string;
  city?: string;
  country?: string;
  vatId?: string;
  taxNumber?: string;
  email?: string;
}

/**
 * An on-chain payment that settled an invoice.
 *
 * Written when the payment is converted. It records what arrived, in what, on
 * which transaction; its EUR value then and whose rate gave it; the converting
 * transaction; and what landed. An auditor can see how the invoice was paid
 * without matching amounts to timestamps.
 *
 * `creditedEur` is what arrived, measured as a balance delta, not a quoted
 * amount. `realisedGainEur` is that minus the receipt value. It is absent when
 * the receipt could not be valued: an unknown basis gives an unknown gain.
 */
export interface InvoiceSettlementCommon {
  /** Idempotency key: the deposit id, or the Monerium order id. */
  ref: string;
  /** What this payment put against the invoice, in euro. */
  amountEur: number;
  at: string;
}

/**
 * A crypto payment of an invoice, with what both events need.
 *
 * The receipt block is the acquisition: what arrived, on which transaction,
 * its euro value at that moment and whose published rate gave it. The
 * conversion block is the disposal; it is absent while the asset is still held.
 *
 * `spreadEur` is the fee figure: the venue's rate against the independent mid
 * at the same instant, in euro. Don't compute it as
 * `receiptAmountEur - creditedEur`: that also includes market movement between
 * receipt and conversion. Network gas is not deducted from the payee, so it is
 * not a fee and does not appear here.
 */
export interface CryptoInvoiceSettlement extends InvoiceSettlementCommon {
  /** Absent on rows written before invoices could be paid by bank. */
  method?: "crypto";
  depositId: string;
  receivedAsset: "USDC" | "EURE";
  receivedAmount: number;
  /** The wallet transaction that delivered it. */
  receiptTxHash: string;
  /** When the chain says it arrived, which is not when we noticed. */
  receiptAt?: string;
  /** EUR value at receipt, and the published rate it came from. */
  receiptAmountEur?: number;
  receiptRate?: number;
  receiptRateProvider?: string;
  receiptRateAsOf?: string;
  /** The user-signed conversion, once it has happened. */
  conversion?: {
    txHash?: string;
    /** Which venue filled it. */
    venue?: string;
    /** The rate it actually filled at. */
    rate?: number;
    /** The independent mid at that moment, so the spread is checkable. */
    midRate?: number;
    /**
     * The venue's spread against that mid, in euro, signed as a COST: positive
     * means the venue's price was worse than the mid and that much euro did not
     * arrive. Negative means it beat the mid, which happens and is not hidden.
     */
    spreadEur?: number;
    creditedEur?: number;
  };
  /** Credited minus the receipt value. Absent, never zero, when the basis is
   *  unknown — an unknown basis gives an unknown gain and zero is a claim. */
  realisedGainEur?: number;
}

/** A SEPA credit that paid an invoice: the bank facts, and no conversion,
 *  because euro arriving as euro is not an exchange. */
export interface BankInvoiceSettlement extends InvoiceSettlementCommon {
  method: "bank";
  /** The Monerium issue order behind the credit. */
  orderId: string;
  counterpartyName?: string;
  counterpartyIban?: string;
  /** The payment reference the payer wrote — how it was matched. */
  memo?: string;
  /** How this credit was tied to the invoice: the payer quoted a pay-link code,
   *  or wrote the invoice number on the transfer. */
  matchedOn: "payment-link" | "invoice-number";
}

/**
 * How an invoice was paid. Discriminated so that impossible records cannot be
 * written: a bank credit with a conversion rate, or a crypto receipt with a
 * counterparty IBAN, are not merely discouraged, they do not typecheck.
 */
/**
 * A transfer into an imported wallet that an invoice was written for after
 * the fact. The invoice line and this record name the same ledger row, and
 * `amountEur` is that row's value at receipt, so the invoice is paid by
 * exactly what it bills.
 */
export interface WalletReceiptSettlement extends InvoiceSettlementCommon {
  method: "wallet-receipt";
  ledgerEntryId: string;
  chainId?: number;
  txHash: string;
  asset: string;
  /** Decimal string in asset units. */
  receivedAmount: string;
}

export type InvoiceSettlement = CryptoInvoiceSettlement | BankInvoiceSettlement | WalletReceiptSettlement;


export interface Invoice {
  id: string;
  /** Defaults to "incoming" for rows written before outgoing existed. */
  direction?: InvoiceDirection;
  /** The organisation this row belongs to: payor when incoming, issuer when
   *  outgoing. */
  orgId: string;
  /** Hash of the link token: the lookup key. */
  linkTokenHash: string;
  /** The token itself, sealed (stored-secrets.ts), so the link can be read
   *  again by its maker. A leaked database alone does not open it. */
  linkTokenEnc?: string;
  /** Optional password gate on the link, hashed the same way. */
  linkPasswordHash?: string;
  state: InvoiceState;
  /** Filled in by the supplier through the link — no account, no wallet. */
  supplier?: {
    orgName: string;
    email: string;
    address?: string;
    taxId?: string;
    invoiceNumber: string;
  };
  lines: InvoiceLine[];
  currency: string;
  total: string;
  dueDate?: string;
  /** How the supplier wants to be paid. */
  payTo?: {
    kind: "wallet" | "bank";
    chainId?: number;
    /** Read-time only (ownerInvoiceView), never stored. */
    chainName?: string;
    address?: `0x${string}`;
    /** A euro invoice the supplier wants paid to their wallet in USDC, not EURe. */
    asset?: "USDC";
    bank?: Omit<ContactBankAccount, "id">;
  };
  /**
   * A send link: the payer set a limit, and the payee fills in the amount,
   * what it was for and where to be paid, in euro, as one line. Paid from the
   * app's own send screens, then tied to the link (POST .../paying).
   */
  sendLink?: {
    /** Decimal euro, two places. */
    maxTotal: string;
    /** The payer's own words for the payee, shown on the link. */
    note?: string;
  };
  payment?: {
    /** The draft that pays this invoice, from "Pay" on the invoice. */
    draftId?: string;
    transferId?: string;
    /** The wallet send that pays a send link. */
    cryptoSendId?: string;
    txHash?: string;
    paidAt?: string;
    /**
     * A euro invoice paid in USDC: the amount fixed at Pay from the live mid,
     * and that rate. The run sends exactly `amount`, and only while the mid
     * stays within FX.QUOTE_BINDING_BPS of `usdPerEur`. The books value the
     * send at the mid when it is sent, not at this rate.
     */
    payAs?: { asset: "USDC"; amount: string; usdPerEur: number; rateAsOf: string; rateProvider: string; fixedAt: string };
    /** Set when someone marks it paid outside the platform. */
    manual?: { byMemberId: string; at: string; note?: string };
  };
  submittedAt?: string;
  createdByMemberId: string;
  createdAt: string;
  updatedAt: string;

  // ── Outgoing invoices (§14 UStG) ─────────────────────────────────────────
  /**
   * Frozen at issue. Both parties, the VAT treatment and the display choices
   * are snapshotted so the document is reproducible. Re-rendering from today's
   * org profile would change an issued invoice the tax office may ask about.
   */
  issued?: {
    number: string;
    issueDate: string;
    supplyDate?: string;
    supplyPeriod?: { from: string; to: string };
    issuer: InvoiceParty;
    recipient: InvoiceParty;
    /** See domain/invoicing.ts — exempt arms carry no rate by construction.
     *  The rate is a plain number: it is 19 in Germany, 23 in Poland, 25 in
     *  Sweden, and we do not ship a rate table. */
    vatTreatment:
      | { kind: "standard"; rate: number }
      | { kind: "exempt"; reason: string; note?: string };
    /** The statutory note actually printed, resolved at issue time. */
    vatNote?: string;
    netCents: number;
    vatCents: number;
    grossCents: number;
    /** Per-rate breakdown — §14 Abs. 4 Nr. 8 wants the split, not just a total. */
    buckets: { rate: number; netCents: number; vatCents: number }[];
    /**
     * What the amounts above are denominated in. Absent on rows issued before
     * invoices could be written in anything but euro, and read as EUR.
     */
    currency?: string;
    /**
     * The euro restatement of a foreign-currency invoice, at the rate that was
     * live when it was issued.
     *
     * Frozen with the rest of the document rather than recomputed, and present
     * for a reason beyond convenience: § 16 Abs. 6 UStG requires the TAX amount
     * on a German invoice to be given in euro even when the consideration is
     * written in another currency. Its absence is why an invoice in a currency
     * we cannot price is refused instead of issued.
     */
    conversion?: {
      from: string;
      to: string;
      /** Units of `from` per 1 `to`. */
      rate: number;
      rateProvider: string;
      rateAsOf: string;
      netCents: number;
      vatCents: number;
      grossCents: number;
      buckets: { rate: number; netCents: number; vatCents: number }[];
    };
    purchaseOrder?: string;
    paymentTerms?: string;
    notes?: string;
    display?: Record<string, boolean>;
    customFields?: { label: string; value: string }[];
    language?: InvoiceLanguage;
    /** Compliance warnings accepted at issue, kept for the audit trail. */
    acceptedWarnings?: string[];
    /** Set on a correction (§ 31 Abs. 5 UStDV): the invoice it replaces, by
     *  the number and date printed on it. */
    corrects?: { invoiceId: string; number: string; issueDate: string };
    /** The issuer's logo at issue: a key of the org's `invoicing.logos`. */
    logoId?: string;
    /** Business or private customer, and goods or services, as declared. */
    recipientIsBusiness?: boolean;
    supplyKind?: "services" | "goods";
    /** VIES's answer for the customer's VAT ID at issue: the proof that
     *  reverse charge or an intra-community supply rests on. */
    recipientVatCheck?: {
      vatId: string;
      status: "valid" | "invalid" | "unavailable" | "not_checkable";
      name?: string;
      address?: string;
      checkedAt: string;
      requestIdentifier?: string;
    };
    /**
     * Which rules were applied and how deep the check went. Frozen with the
     * document: the entity may later move country, and a 2026 invoice must keep
     * saying which rule set it was issued under.
     */
    jurisdiction?: {
      country: string;
      countryName: string;
      ruleSet: "DE" | "EU" | "GENERIC";
      verification: "statutory" | "directive" | "structural";
      basis: string;
      notVerified: string[];
    };
  };
  /** Set with REPLACED: the correction that took this invoice's place. */
  replacedBy?: { invoiceId: string; number: string; issueDate: string; at: string; byMemberId: string };
  /** On-chain payments that settled this invoice. Appended, never replaced —
   *  an invoice can legitimately be paid more than once. */
  settlements?: InvoiceSettlement[];
  /**
   * Set on an invoice collected from a payer's wallet receipts: whose, for
   * which calendar month in which time zone, and the rows of that payer and
   * month that were left out. `mismatchCents` is set when the rule charges a
   * VAT rate and no net amount plus its VAT equals what was received; such a
   * draft is not issuable.
   */
  fromReceipts?: {
    contactId: string;
    /** The contact's name, and the rule's recipient and tax line, when the
     *  draft was last collected: what the person issuing it is shown. Issuing
     *  refuses if the rule has been saved since (`ruleUpdatedAt`). */
    payerName?: string;
    recipientName?: string;
    vat?: PayerRule["vat"];
    ruleUpdatedAt?: string;
    /** What the wallets' sync state left uncertain about the month when the
     *  draft was last collected: a wallet behind, or transfers it could not
     *  read. Empty or absent: nothing known to be missing. */
    syncWarnings?: string[];
    /** YYYY-MM in `timeZone`. */
    month: string;
    timeZone: string;
    excluded: ExcludedReceipt[];
    mismatchCents?: number;
    runAt: string;
  };
}

// ── Chart of accounts + bookkeeping ─────────────────────────────────────────

export type ChartAccountType =
  | "revenue"
  | "expense"
  | "asset"
  | "liability"
  | "equity";

export interface ChartAccount {
  id: string;
  orgId: string;
  code: string;
  name: string;
  type: ChartAccountType;
  archived: boolean;
  createdAt: string;
}

/**
 * Automation for mapping transactions to accounts, in Gnosis's three scopes.
 * Evaluated most-specific-first: contact, then wallet+asset, then wallet, then
 * the transaction-type default.
 */
export type AccountRuleScope = "default" | "wallet" | "asset" | "contact";

export interface AccountRule {
  id: string;
  orgId: string;
  scope: AccountRuleScope;
  /** transaction type for `default`; wallet id / asset symbol / contact id
   *  otherwise. `asset` rules may additionally pin a wallet. */
  match: { txType?: string; walletId?: string; asset?: string; contactId?: string };
  /** Which side this applies to; contacts commonly map in and out differently. */
  direction: "in" | "out" | "both";
  accountCode: string;
  createdAt: string;
}

export interface LedgerEntry {
  id: string;
  orgId: string;
  /** Where the row came from. `account` rows are ours; `wallet` rows are from
   *  an imported wallet we only watch. */
  source: { kind: "account"; accountId: string } | { kind: "wallet"; walletId: string };
  chainId?: number;
  txHash?: string;
  logIndex?: number;
  direction: "in" | "out";
  asset: string;
  /** The token contract, on rows synced from an imported wallet. The symbol
   *  in `asset` is whatever the contract says, so this is the identity. */
  token?: `0x${string}`;
  /** Decimal string in asset units. */
  amount: string;
  /** Value in the org's reporting currency at `at`, and the rate used. Both
   *  stored, because a rate that cannot be re-derived is not auditable. */
  fiatValue?: string;
  fiatCurrency?: string;
  fiatRate?: string;
  counterparty?: { contactId?: string; address?: string; name?: string };
  accountCode?: string;
  /** True when a rule set the code, false when a human did. A later rule change
   *  may re-map the former and must never overwrite the latter. */
  accountCodeAuto?: boolean;
  tags: string[];
  note?: string;
  txType?: string;
  at: string;
  createdAt: string;
  /** Set when a row booked without a value was valued later by the same
   *  price lookup sync uses, for its block time (wallet-sync/revalue.ts). */
  valuation?: {
    source: string;
    /** The day the EUR rate was fixed. */
    asOf: string;
    revaluedAt: string;
    revaluedByMemberId?: string;
    /** The asset as booked unvalued (SYMBOL@chain:address). */
    previousAsset: string;
  };
  /**
   * Set on rows the statement-line writer projects from the account's real
   * activity (bookkeeping/statement.ts): one EUR line per economic event, the
   * way PayPal or Stripe appear in German books. `key` is the event's stable
   * identity, so re-running the writer is a no-op; the links name every
   * record and transaction behind the line, and `documentCode` the Beleg.
   */
  statement?: StatementFacts;
}

export type StatementEvent =
  | "sepa_in"
  | "sepa_out"
  | "sepa_out_reversal"
  /** USDC converted when its receipt could not be valued: the payment at
   *  the measured proceeds. */
  | "crypto_converted"
  /** USDC received: the payment at its ECB value on arrival. */
  | "crypto_held"
  /** Held USDC converted to EURe: the realised gain or loss against the
   *  receipt value. */
  | "crypto_disposal"
  | "eure_in"
  | "sweep"
  /** EURe or USDC sent from the Safe to a wallet (routes/crypto-sends.ts). */
  | "crypto_out";

export interface StatementFacts {
  key: string;
  event: StatementEvent;
  /** When the event was booked (the day the record was made) and when the
   *  money moved. The chain's block time where there is one. */
  bookingDate: string;
  valueDate: string;
  /** Signed euro cents: positive in, negative out. */
  amountCents: number;
  counterparty: { name?: string; iban?: string; address?: string };
  /** What the accountant matches on: the external invoice number when known,
   *  else the memo, else the record id. */
  reference: string;
  links: {
    transferId?: string;
    depositId?: string;
    orderId?: string;
    paymentRequestId?: string;
    invoiceId?: string;
    invoiceNumber?: string;
    txHashes: string[];
    userOpHash?: string;
  };
  /** The Beleg issued for this line, once one exists. */
  documentCode?: string;
  /** Rule 2: the figure comes from a path that has never moved real money. */
  unexecuted?: boolean;
}
