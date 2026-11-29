/**
 * What a role may do.
 *
 * Kept apart from plans.ts: a plan says what the organisation bought, a role
 * says what this person may do with it, and both must pass. Merged, a viewer
 * on a Business plan could send money because the feature "is included".
 */

import type { OrgEntity, Role } from "./types.js";

export type Permission =
  | "org.read"
  | "org.update"
  | "org.delete"
  /** Turning payment review off removes a financial control: owners only. */
  | "payments.policy"
  | "members.read"
  | "members.invite"
  | "members.update"
  | "accounts.read"
  | "accounts.open"
  | "wallets.read"
  | "wallets.manage"
  | "contacts.read"
  | "contacts.manage"
  | "drafts.read"
  | "drafts.create"
  | "drafts.review"
  | "transfers.read"
  /** Start a reviewed draft and put its operation in the queue. */
  | "transfers.queue"
  /** Sign the operation with your passkey. On a company org this is the role
   *  half only: the passkey must also be an owner on the Safe
   *  (signerRefusal, domain/safe-op-queue.ts). */
  | "transfers.sign"
  | "invoices.read"
  | "invoices.manage"
  | "ledger.read"
  | "ledger.categorise"
  | "coa.read"
  | "coa.manage"
  | "reports.run";

const VIEWER: Permission[] = [
  "org.read",
  "members.read",
  "accounts.read",
  "wallets.read",
  "contacts.read",
  "drafts.read",
  "transfers.read",
  "invoices.read",
  "ledger.read",
  "coa.read",
];

/** Books, not money. The whole point of the role. */
const ACCOUNTANT: Permission[] = [
  ...VIEWER,
  "contacts.manage",
  "drafts.create",
  "ledger.categorise",
  "coa.manage",
  "reports.run",
];

/** Money, not books, and explicitly not approval of their own work. */
const PAYER: Permission[] = [
  ...VIEWER,
  "contacts.manage",
  "drafts.create",
  "transfers.queue",
  "transfers.sign",
  "invoices.manage",
];

const ADMIN: Permission[] = [
  ...new Set([
    ...ACCOUNTANT,
    ...PAYER,
    "org.update",
    "members.invite",
    "members.update",
    "accounts.open",
    "wallets.manage",
    "drafts.review",
  ] as Permission[]),
];

const OWNER: Permission[] = [
  ...new Set([...ADMIN, "org.delete", "payments.policy"] as Permission[]),
];

export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  viewer: VIEWER,
  accountant: ACCOUNTANT,
  payer: PAYER,
  admin: ADMIN,
  owner: OWNER,
};

/**
 * A company's Safe is signed by its owners only (design note §2.2, Q1):
 * payers and admins draft and queue, and an AI agent is a payer, so it never
 * signs. Everything else is the table above. Personal and sole_trader orgs
 * keep that table: there the payer's own Safe pays, so queue and sign are one
 * step.
 */
export const COMPANY_ROLE_PERMISSIONS: Record<Role, Permission[]> = Object.fromEntries(
  Object.entries(ROLE_PERMISSIONS).map(([role, ps]) => [role, role === "owner" ? ps : ps.filter((p) => p !== "transfers.sign")]),
) as Record<Role, Permission[]>;

/** `entity` is orgEntity(org): only "company" chooses the company table. */
export function roleCan(role: Role, permission: Permission, entity?: OrgEntity): boolean {
  const table = entity === "company" ? COMPANY_ROLE_PERMISSIONS : ROLE_PERMISSIONS;
  return table[role]?.includes(permission) ?? false;
}

/**
 * Four-eyes: the person who submitted a draft may not review it, whatever
 * their role. An admin who drafts a payment still needs a second admin.
 */
export function canReviewDraft(
  role: Role,
  reviewerMemberId: string,
  draftCreatedByMemberId: string,
): { allowed: boolean; reason?: string } {
  if (!roleCan(role, "drafts.review")) {
    return { allowed: false, reason: `A ${role} cannot approve payments.` };
  }
  if (reviewerMemberId === draftCreatedByMemberId) {
    return {
      allowed: false,
      reason:
        "A payment must be reviewed by someone other than the person who drafted it.",
    };
  }
  return { allowed: true };
}

/**
 * An org must never lose its last owner — not by role change and not by
 * deactivation, which is the same hole reached two ways.
 */
export function wouldOrphanOrg(
  members: { id: string; role: Role; status: string }[],
  changingMemberId: string,
  next: { role?: Role; status?: string },
): boolean {
  const remaining = members.filter((m) => {
    const role = m.id === changingMemberId ? (next.role ?? m.role) : m.role;
    const status = m.id === changingMemberId ? (next.status ?? m.status) : m.status;
    return role === "owner" && status === "active";
  });
  return remaining.length === 0;
}

/** The part of an account that can prove it controls an email address. */
export interface EmailProofSource {
  email?: string;
  emailVerifiedAt?: string;
  passkeySafe?: {
    candideRecovery?: { channels: { channel: string; target: string; verifiedAt?: string }[] };
  };
}

/**
 * Whether this account has PROVEN it controls `email`, as opposed to having
 * typed it. `user.email` alone is a claim. Two proofs count: Zold's own email
 * code (`emailVerifiedAt`, routes/email-verification.ts, and only while
 * `user.email` still equals the invited address; any route that changes the
 * email must clear it) or an email recovery
 * channel Candide verified with a code to that address. An invitation is a seat
 * (up to owner, with payment approval), so it is accepted on the proof, never
 * on the claim — otherwise whoever registers the invited address first, or
 * is forwarded the link, takes the seat.
 */
export function emailIsProven(user: EmailProofSource, email: string): boolean {
  const needle = email.trim().toLowerCase();
  if (!needle) return false;
  if (user.emailVerifiedAt && (user.email ?? "").trim().toLowerCase() === needle) return true;
  return (user.passkeySafe?.candideRecovery?.channels ?? []).some(
    (c) => c.channel === "email" && !!c.verifiedAt && c.target.trim().toLowerCase() === needle,
  );
}
