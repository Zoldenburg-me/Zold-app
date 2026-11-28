/**
 * /api/orgs — organisations, members, plans, accounts, contacts, wallets.
 *
 * A router factory rather than a module that imports the app, so server.ts
 * keeps ownership of authentication and this file cannot quietly acquire a
 * second way to decide who is calling.
 */

import { safeBooksStart } from "../domain/safe-books.js";
import { walletConnectable } from "../domain/wallet-tier.js";
import express from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { store } from "../store.js";
import {
  publicMember,
  publicOrg,
  requireCapability,
  requirePermission,
  requireWithinLimit,
  resolveOrg,
  type OrgContext,
  type SessionResolver,
} from "./org-context.js";
import {
  CURRENCY_REGISTRY,
  currencyAvailability,
  defaultLabel,
  initialStatusFor,
  isCurrencyCode,
  suggestedCurrency,
} from "../domain/accounts.js";
import { LIMITS } from "../domain/plans.js";
import { ROLES, type Account, type OrgType, type Organisation, type Role } from "../domain/types.js";
import { ADDRESS_RE, ContactError, validateBankAccount, validateWallet } from "../domain/contacts.js";
import { hashToken } from "../domain/invoices.js";
import { emailIsProven, roleCan, wouldOrphanOrg } from "../domain/roles.js";
import { CHAIN_ID, KYC } from "../config.js";
import { wrap } from "./util.js";
import { hashMessage } from "viem";
import { auditEntry } from "../audit.js";
import { newChallenge, parseSignature, publicWallet } from "../domain/wallet-ownership.js";
import { verifyOwnership } from "../wallet-sync/ownership.js";
import { walletEntryId } from "../domain/wallet-transfers.js";
import { accountProfileStanding } from "../domain/monerium-profile.js";
import { cleanName, cleanPersonName, sameName } from "../users/display-name.js";
import { adoptionHint, auditProfileCheck, checkBackingProfile, profileWait } from "../adapters/monerium-profile.js";
import { emailLooksValid } from "../domain/email.js";
import { CEILINGS, ceilingRefusal } from "../domain/ceilings.js";
import { paymentReviewRequired } from "../domain/payment-review.js";
import { verifyPasskeyStepUp } from "./auth.js";
import { clearsSignupTaxId, issuerIdentityFrom } from "./business/shared.js";
import { entityLocked, isOrgEntity, orgEntity } from "../domain/org-entity.js";
import { orgSafeDeployOffer } from "./org-safe-deployment.js";
import { mapSeq } from "../seq.js";

const INVITE_TTL_MS = 3 * 24 * 60 * 60 * 1000; // Gnosis expired invites at 3 days

/** The reporting time zone must be one Intl can format in — a bad name
 *  surfaces months later, inside the month math, so it is refused at the door. */
function timeZoneLooksValid(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz.trim() || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
/** An organisation's name and legal name, in characters. */
const ORG_NAME_MAX = 120;
/** A contact's (payee's) name, in characters. */
const CONTACT_NAME_MAX = 200;

/** Why an EUR account with no IBAN behind it cannot send, and what connects
 *  one, in the words the Accounts screen shows: no API field names. */
function noIbanGate(type: OrgType): NonNullable<Account["gate"]> {
  return type === "business"
    ? {
        reason: "No IBAN is connected to this account yet, so nothing can be sent from it.",
        needs: "the company’s IBAN from its company profile at Monerium. Once Monerium has issued it, connect it here.",
      }
    : {
        reason: "No IBAN is connected to this account yet, so nothing can be sent from it.",
        needs: "your own IBAN from Monerium. Once it is issued, fund this account from it.",
      };
}

/** A company's EUR account before its own Safe exists (deployed by an owner,
 *  POST .../safe/deployment). */
const ORG_SAFE_GATE: NonNullable<Account["gate"]> = {
  reason: "The company’s Safe is not set up yet, so nothing can be paid into or sent from this account.",
  needs: "an owner to set up the company’s Safe with their passkey, then the company’s IBAN on it (Settings → Monerium).",
};
/** A company's EUR account once its Safe exists, until Monerium attributes
 *  the company's IBAN to it (routes/business/org-monerium-iban.ts opens the
 *  account then). Only bank transfers wait for it: a crypto send is queued on
 *  the Safe for its owners (wallet/org-debit.ts orgDebitSource). */
const ORG_IBAN_GATE: NonNullable<Account["gate"]> = {
  reason: "The company’s Safe is set up, but the company’s IBAN is not issued onto it yet, so no bank transfer can go into or out of this account. A payment to a crypto wallet is queued for the owners to sign.",
  needs: "the company’s Monerium keys and an owner’s passkey to issue the company’s IBAN onto its Safe (Settings → Monerium).",
};

const OWNER_ONLY_FUNDING = "Only an owner can connect their account or wallet to this organisation.";
/** A company is never funded from a member's own account or wallet. */
const COMPANY_OWN_SAFE = "A company’s account is its own Safe, not a member’s account or wallet, so nothing can be connected to it.";
/** A business account backed by a wallet-tier Safe: paid into, never sent from by bank. */
const WALLET_GATE: NonNullable<Account["gate"]> = {
  reason: "No IBAN is connected, so nothing can be sent from this account by bank. Payment links pay into the connected wallet.",
  needs: "an IBAN, which isn’t available for this account.",
};

/**
 * The gate an account shows, from what it lacks when it is read. A row's
 * stored `gate` keeps the wording it was opened with, so it is only the
 * fallback.
 */
function gateOf(org: Pick<Organisation, "type" | "entity">, a: Account): Account["gate"] {
  if (a.status !== "gated") return undefined;
  if (a.currency === "EUR" && orgEntity(org) === "company") return a.address ? ORG_IBAN_GATE : ORG_SAFE_GATE;
  if (a.currency === "EUR" && !a.backingUserId) return noIbanGate(org.type);
  return initialStatusFor(a.currency).gate ?? a.gate;
}

/** An account as the API returns it: read-time gate and profile standing. */
async function accountView(org: Organisation, a: Account) {
  // Who backs it, by the name members already see on Members: Home says
  // "Spends from Jonas's account" instead of a bare user id.
  const backer = a.backingUserId
    ? (await store.membersOf(org.id)).find((m) => m.userId === a.backingUserId && m.status === "active")
    : undefined;
  // Bank payouts carry recipients' IBANs and references: they are read only
  // through GET .../monerium/payouts, under its own permission.
  const { moneriumPayouts: _payouts, ...rest } = a;
  return {
    ...rest, gate: gateOf(org, a), profile: accountProfileStanding(org, a),
    // As Members shows them: the name, else the email.
    ...(backer?.name || backer?.email ? { backingMemberName: backer.name || backer.email } : {}),
  };
}

/**
 * A Safe belongs to one organisation: the company whose active account it
 * backs, or whose own Safe it is (a company account's `address`, matched so an
 * org Safe a member imported as their own can never back another org). The
 * person's own (personal) space does not count, since connecting the Safe to a
 * company is how it moves there. Returns that company, if it is not `orgId`.
 */
export async function safeTakenBy(user: { id: string; address?: string }, orgId: string): Promise<{ id: string; name: string } | undefined> {
  const safe = user.address?.toLowerCase();
  for (const a of (await store.list("accounts"))) {
    // `gated` with a backer and no IBAN: a wallet-tier Safe connected (POST .../fund).
    const wallet = a.status === "gated" && !a.identifier?.iban;
    const mine = a.backingUserId === user.id || (!!safe && a.address?.toLowerCase() === safe);
    if (!mine || a.orgId === orgId || (a.status !== "active" && !wallet)) continue;
    const other = await store.findOrganisation(a.orgId);
    if (other?.type === "business") return { id: other.id, name: other.name };
  }
  return undefined;
}

const safeTakenError = (o: { name: string }) =>
  `Your account is connected to ${o.name}, and an account belongs to one organisation. It can't be connected here as well.`;

export function createOrgRouter(requireSession: SessionResolver): express.Router {
  const r = express.Router();
  const ctxOf = async (req: express.Request, res: express.Response) =>
    await resolveOrg(req, res, requireSession);

  // ── Reference data (no org needed) ────────────────────────────────────────

  /** Which currencies exist and which are actually open. The client renders
   *  the gated ones with their `needs` line rather than hiding them. */
  r.get("/currencies", (_req, res) => {
    res.json({ currencies: currencyAvailability() });
  });

  // ── Organisations ─────────────────────────────────────────────────────────

  /** Every org this session can reach. The app's org switcher reads this. */
  r.get("/", async (req, res) => {
    const session = await requireSession(req, res);
    if (!session) return;
    res.json({
      organisations: await mapSeq((await store
        .organisationsForUser(session.userId)), async ({ org, member }) => await publicOrg(org, member)),
    });
  });

  r.post("/", async (req, res) => {
    return store.tx(async () => {
      const session = await requireSession(req, res);
      if (!session) return;
      // One personal space and the ceiling on companies are counts over the
      // user's orgs: the user's row held, two creates are taken in turn.
      await store.lockUser(session.userId);

      // An organisation opens accounts, pages and partner keys of its own, none
      // of which ask the member's segment: so not before that is decided.
      if ((await store.findUser(session.userId))?.segment?.value === "UNDECIDED") {
        return res.status(403).json({ code: "RESIDENCE_NEEDED", error: "Say where you live first. It is the first step on your Home." });
      }
      const { name, type, country, legalName, taxId, email, timeZone, entity } = req.body ?? {};
      const orgType: OrgType = type === "business" ? "business" : "personal";
      // Company or sole trader decides who will own the org's money, so a
      // business org states it; a personal one is its person and has none.
      if (orgType === "business" && !isOrgEntity(entity)) {
        return res.status(400).json({ code: "ENTITY_REQUIRED", error: "Say whether the business is a company or a sole trader.", field: "entity" });
      }
      if (orgType === "personal" && entity !== undefined) {
        return res.status(400).json({ code: "ENTITY_PERSONAL", error: "A personal space is not a company or a sole trader.", field: "entity" });
      }
      // Printed on invoices and documents: the same rule as a person's name.
      const orgName = cleanName(name, { min: 2, max: ORG_NAME_MAX });
      if (orgName === null) {
        return res.status(400).json({ code: "NAME_INVALID", error: `An organisation needs a name of 2 to ${ORG_NAME_MAX} characters, without hidden or control characters.` });
      }
      const orgLegalName = typeof legalName === "string" && legalName.trim() ? cleanName(legalName, { min: 2, max: ORG_NAME_MAX }) : undefined;
      if (orgLegalName === null) {
        return res.status(400).json({ code: "NAME_INVALID", error: `The legal name needs 2 to ${ORG_NAME_MAX} characters, without hidden or control characters.` });
      }
      if (typeof country !== "string" || !/^[A-Za-z]{2}$/.test(country)) {
        return res
          .status(400)
          .json({ error: "Country must be an ISO 3166-1 alpha-2 code, e.g. DE." });
      }
      if (timeZone !== undefined && !timeZoneLooksValid(timeZone)) {
        return res
          .status(400)
          .json({ error: `"${String(timeZone)}" is not a time zone. Use an IANA name like Europe/Berlin.`, field: "timeZone" });
      }
      // Printed as the issuer's contact on invoices.
      if (typeof email === "string" && email.trim() && !emailLooksValid(email.trim())) {
        return res.status(400).json({ error: "Enter an email address for your invoices, or leave it empty.", field: "email" });
      }

      /**
       * A personal org is the person's own books, so there is one per person,
       * and none for a company login: its Safe and IBAN are the company's.
       */
      if (orgType === "personal") {
        if ((await store.findUser(session.userId))?.accountType === "company") {
          return res.status(409).json({
            code: "PERSONAL_ORG_COMPANY_LOGIN",
            error: "This is a company login, so it has no personal space. For your own money, sign up for Zold as a person with your own email.",
          });
        }
        if ((await store.organisationsForUser(session.userId)).some(({ org: o }) => o.type === "personal")) {
          return res.status(409).json({ code: "PERSONAL_ORG_EXISTS", error: "You already have a personal space." });
        }
      }

      if (orgType === "business") {
        const owned = (await store
          .organisationsForUser(session.userId))
          .filter(({ org: o, member: m }) => o.type === "business" && m.role === "owner").length;
        if (owned >= CEILINGS.businessOrgsPerUser) {
          return res.status(409).json(ceilingRefusal("business organisations you own", CEILINGS.businessOrgsPerUser));
        }
      }

      const now = new Date().toISOString();
      const org: Organisation = {
        id: `org_${randomUUID()}`,
        type: orgType,
        ...(orgType === "business" ? { entity } : {}),
        name: orgName,
        legalName: orgLegalName,
        taxId: typeof taxId === "string" ? taxId.trim() : undefined,
        email: typeof email === "string" ? email.trim() : undefined,
        address: { country: country.toUpperCase() },
        reporting: {
          // Reporting currency follows the local currency where we know it, so a
          // German business does not start out reporting in something else. The
          // time zone comes from the caller's browser — a zone named wrong fails
          // inside the month math, so it is checked now, and an absent one keeps
          // the old default.
          currency: suggestedCurrency({ address: { country: country.toUpperCase() } }),
          timeZone: (timeZone as string) ?? "Europe/Berlin",
          costBasisMethod: "FIFO",
        },
        verifications: {},
        createdAt: now,
        updatedAt: now,
      };
      await store.addOrganisation(org);

      const member = await store.addMember({
        id: `mem_${randomUUID()}`,
        orgId: org.id,
        userId: session.userId,
        email: org.email ?? "",
        role: "owner",
        status: "active",
        invitedAt: now,
        acceptedAt: now,
      });

      /**
       * A company signup's first business org is the company that login was
       * made for, so it gets its EUR account now and the Accounts screen is not
       * empty. Without an IBAN behind it: the owner connects the company's IBAN
       * (POST .../fund) once Monerium has issued it, and that call is the live
       * profile check. Any further business org opens its accounts by hand.
       */
      const caller = await store.findUser(session.userId);
      const firstCompanyOrg =
        orgType === "business" &&
        caller?.accountType === "company" &&
        !(await store.organisationsForUser(session.userId)).some(({ org: o }) => o.id !== org.id && o.type === "business");
      if (firstCompanyOrg) {
        await store.addAccount({
          id: `acc_${randomUUID()}`,
          orgId: org.id,
          currency: "EUR",
          label: defaultLabel("EUR"),
          status: "gated",
          provider: CURRENCY_REGISTRY.EUR.provider,
          identifier: {},
          // A company's account has no address until its own Safe is deployed.
          gate: orgEntity(org) === "company" ? ORG_SAFE_GATE : noIbanGate("business"),
          createdAt: now,
          updatedAt: now,
        });
      }

      res.status(201).json({ organisation: await publicOrg(org, member) });
    });
  });

  r.get("/:orgId", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    res.json({ organisation: await publicOrg(ctx.org, ctx.member) });
  });

  r.patch("/:orgId", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "org.update")) return;

      const patch: Partial<Organisation> = {};
      const b = req.body ?? {};
      // Settings sends every field on save: a name it did not change is left as
      // stored, so one an older rule let in does not block the rest of the save.
      if (typeof b.name === "string" && !sameName(b.name, ctx.org.name)) {
        const n = cleanName(b.name, { min: 2, max: ORG_NAME_MAX });
        if (n === null) return res.status(400).json({ code: "NAME_INVALID", error: `The name needs 2 to ${ORG_NAME_MAX} characters, without hidden or control characters.` });
        patch.name = n;
      }
      // A personal space is named after its person: one name, changed in the app.
      if (ctx.org.type === "personal" && patch.name !== undefined) {
        return res.status(409).json({
          code: "PERSONAL_ORG_NAME",
          error: "Your personal space is named after you. Change your name in the Zold app, under Profile.",
        });
      }
      // Only an owner changes it, and only until an EUR account has somewhere
      // for money to land (domain/org-entity.ts). The same value is let through,
      // as Settings sends every field.
      if (b.entity !== undefined && b.entity !== orgEntity(ctx.org)) {
        if (ctx.org.type !== "business") {
          return res.status(400).json({ code: "ENTITY_PERSONAL", error: "A personal space is not a company or a sole trader.", field: "entity" });
        }
        if (!isOrgEntity(b.entity)) {
          return res.status(400).json({ code: "ENTITY_INVALID", error: "The business is a company or a sole trader.", field: "entity" });
        }
        if (ctx.member.role !== "owner") {
          return res.status(403).json({ code: "OWNER_ONLY", error: "Only an owner can change whether the business is a company or a sole trader." });
        }
        if (entityLocked(ctx.org, await store.accountsOf(ctx.org.id))) {
          return res.status(409).json({
            code: "ENTITY_LOCKED",
            error: "The euro account is already set up, so whether the business is a company or a sole trader can no longer change.",
            field: "entity",
          });
        }
        // A company's own Monerium keys belong to the company: they are removed
        // in Settings → Monerium first, not stranded on a sole trader, where
        // that section no longer reaches them (routes/business/org-monerium.ts).
        if (ctx.org.monerium) {
          return res.status(409).json({
            code: "MONERIUM_KEYS_CONNECTED",
            error: "The company's Monerium keys are still connected. Remove them in Settings → Monerium first, then change whether the business is a company or a sole trader.",
            field: "entity",
          });
        }
        patch.entity = b.entity;
      }
      if (typeof b.legalName === "string" && !sameName(b.legalName, ctx.org.legalName ?? "")) {
        // Empty clears it; anything else follows the name rule.
        const n = b.legalName.trim() ? cleanName(b.legalName, { min: 2, max: ORG_NAME_MAX }) : "";
        if (n === null) return res.status(400).json({ code: "NAME_INVALID", error: `The legal name needs 2 to ${ORG_NAME_MAX} characters, without hidden or control characters.` });
        patch.legalName = n;
      }
      if (typeof b.taxId === "string") patch.taxId = b.taxId.trim();
      if (typeof b.email === "string") {
        // The issuer's contact on invoices; empty clears it. An unchanged one is
        // let through, so an older unchecked value never blocks the other fields.
        if (b.email.trim() && b.email.trim() !== (ctx.org.email ?? "") && !emailLooksValid(b.email.trim())) {
          return res.status(400).json({ error: "Enter an email address for your invoices, or leave it empty.", field: "email" });
        }
        patch.email = b.email.trim();
      }
      if (typeof b.notificationEmail === "string") {
        patch.notificationEmail = b.notificationEmail.trim();
      }
      if (b.address && typeof b.address === "object") {
        const country = String(b.address.country ?? ctx.org.address?.country ?? "");
        if (!/^[A-Za-z]{2}$/.test(country)) {
          return res.status(400).json({ error: "Country must be an alpha-2 code." });
        }
        // Only the known fields, as strings — the body is untrusted and the
        // address is printed verbatim on issued invoices.
        const next = { ...ctx.org.address, country: country.toUpperCase() };
        for (const k of ["line1", "line2", "city", "postalCode", "stateOrProvince"] as const) {
          if (typeof b.address[k] === "string") {
            const v = b.address[k].trim();
            if (v) next[k] = v; else delete next[k];
          }
        }
        patch.address = next;
      }
      // The business profile is where the issuer's tax and registration details
      // are kept; invoices read them from here. They are company facts, so they
      // take org.update like the name and address, not the invoices plan (the
      // signup tax id they replace never did). Checked by the country this same
      // save leaves the organisation in.
      const nextCountry = patch.address?.country ?? ctx.org.address?.country;
      const identity = issuerIdentityFrom(b, nextCountry);
      if (!identity.ok) return res.status(400).json({ error: identity.error, field: identity.field });
      // A country change re-checks the numbers already stored that this save
      // does not replace: a German VAT ID kept on a French entity would print.
      if (patch.address && patch.address.country !== ctx.org.address?.country) {
        for (const field of ["vatId", "taxNumber"] as const) {
          const stored = ctx.org.invoicing?.[field];
          if (field in identity.patch || typeof stored !== "string" || !stored) continue;
          const again = issuerIdentityFrom({ [field]: stored }, nextCountry);
          if (!again.ok) {
            return res.status(400).json({
              error: `${again.error} The stored number does not fit the new country: correct or clear it in the same save.`,
              field,
            });
          }
        }
      }
      const invoicing = Object.keys(identity.patch).length ? identity.patch : undefined;
      if (invoicing) {
        // The signup tax id stands in until these are saved, and the form shows
        // it in their place: saving them, even empty, replaces it. A cleared
        // field must not print the old number again.
        if (clearsSignupTaxId(identity.patch) && typeof b.taxId !== "string") patch.taxId = undefined;
      }
      if (b.reporting && typeof b.reporting === "object") {
        const next = { ...ctx.org.reporting };
        if (b.reporting.timeZone !== undefined) {
          if (!timeZoneLooksValid(b.reporting.timeZone)) {
            return res.status(400).json({ error: `"${String(b.reporting.timeZone)}" is not a time zone. Use an IANA name like Europe/Berlin.`, field: "timeZone" });
          }
          next.timeZone = b.reporting.timeZone;
        }
        // Reporting currency is a paid feature — Gnosis reserved it for Business.
        if (
          typeof b.reporting.currency === "string" &&
          b.reporting.currency !== ctx.org.reporting.currency
        ) {
          if (!requireCapability(ctx, res, "settings.reportingCurrency")) return;
          next.currency = b.reporting.currency.toUpperCase();
        }
        patch.reporting = next;
      }

      const saved = invoicing
        ? await store.patchOrgSub(ctx.org.id, "invoicing", (cur) => ({ ...cur, ...invoicing }), patch)
        : await store.updateOrganisation(ctx.org.id, patch);
      res.json({ organisation: await publicOrg(saved, ctx.member) });
    });
  });

  // ── Payment review policy ─────────────────────────────────────────────────

  /**
   * Turn payment review on or off for this organisation.
   *
   * Off removes a financial control, so it takes an owner and a fresh passkey
   * approval. Drafts already waiting for review keep waiting either way.
   */
  r.post("/:orgId/payment-review", wrap(async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "payments.policy")) return;
    if (ctx.org.type !== "business") {
      return res.status(400).json({ error: "Payment review is part of the business product." });
    }
    if (typeof req.body?.required !== "boolean") {
      return res.status(400).json({ error: "Say whether review is required: { required: true | false }." });
    }
    const required: boolean = req.body.required;
    const was = paymentReviewRequired(ctx.org);
    if (!required && was) {
      const user = await store.findUser(ctx.userId);
      if (!user) return res.status(401).json({ error: "no such user" });
      if (!(await verifyPasskeyStepUp(user, req.body, res, "org.payment-review.off"))) return;
    }
    const org = await store.updateOrganisation(ctx.org.id, {
      paymentReview: { required, changedAt: new Date().toISOString(), source: "owner", changedByMemberId: ctx.member.id },
    });
    if (required !== was) {
      await store.audit(auditEntry("org.payment_review_changed", { orgId: org.id, required, memberId: ctx.member.id }, ctx.userId));
    }
    res.json({ organisation: await publicOrg(org, ctx.member) });
  }));

  // ── Members ───────────────────────────────────────────────────────────────

  r.get("/:orgId/members", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "members.read")) return;
    res.json({ members: (await store.membersOf(ctx.org.id)).map(publicMember) });
  });

  r.post("/:orgId/members", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requireCapability(ctx, res, "members.manage")) return;
      if (!requirePermission(ctx, res, "members.invite")) return;

      const email = String(req.body?.email ?? "").trim().toLowerCase();
      const role = String(req.body?.role ?? "viewer") as Role;
      if (!emailLooksValid(email)) {
        return res.status(400).json({ error: "A member needs a valid email address." });
      }
      if (!ROLES.includes(role)) {
        return res.status(400).json({ error: `Role must be one of ${ROLES.join(", ")}.` });
      }
      // Optional, and shown on Members until they accept: the person name rule.
      const rawName = req.body?.name;
      const checkedInvite = typeof rawName === "string" && rawName.trim() ? cleanPersonName(rawName, { min: 1, max: 120 }) : undefined;
      if (checkedInvite && "code" in checkedInvite) return res.status(400).json(checkedInvite);
      const inviteName = checkedInvite?.name;
      // Only an owner may mint another owner; otherwise an admin could promote
      // themselves past the person who pays the bill.
      if (role === "owner" && ctx.member.role !== "owner") {
        return res.status(403).json({ error: "Only an owner can invite another owner." });
      }
      const existing = (await store
        .membersOf(ctx.org.id))
        .find((m) => m.email.toLowerCase() === email && m.status !== "deactivated");
      if (existing) {
        return res.status(409).json({ error: `${email} is already on this organisation.` });
      }
      const active = (await store.membersOf(ctx.org.id)).filter((m) => m.status !== "deactivated");
      if (!requireWithinLimit(ctx, res, "members", active.length, "member")) return;

      // The plaintext token is returned exactly once and is not recoverable.
      const token = randomBytes(24).toString("base64url");
      const member = await store.addMember({
        id: `mem_${randomUUID()}`,
        orgId: ctx.org.id,
        email,
        name: inviteName,
        role,
        status: "invited",
        invite: {
          tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + INVITE_TTL_MS).toISOString(),
          invitedBy: ctx.member.id,
          message: typeof req.body?.message === "string" ? req.body.message : undefined,
        },
        invitedAt: new Date().toISOString(),
      });

      res.status(201).json({
        member: publicMember(member),
        // The caller sends this on; we have no mail transport, and pretending to
        // have sent an email nobody receives is worse than saying so.
        inviteToken: token,
        note: "Send this link yourself — this deployment has no mail transport, so no invitation email was sent.",
      });
    });
  });

  r.patch("/:orgId/members/:memberId", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requireCapability(ctx, res, "members.manage")) return;
      if (!requirePermission(ctx, res, "members.update")) return;

      const member = await store.findMember(String(req.params.memberId));
      if (!member || member.orgId !== ctx.org.id) {
        return res.status(404).json({ error: "no such member" });
      }
      // Checked before either field: an admin deactivating an owner is the
      // same escalation as demoting one, reached through the other field.
      if (member.role === "owner" && ctx.member.role !== "owner") {
        return res.status(403).json({ error: "Only an owner can change an owner." });
      }
      const next: { role?: Role; status?: string } = {};
      if (req.body?.role !== undefined) {
        const role = String(req.body.role) as Role;
        if (!ROLES.includes(role)) {
          return res.status(400).json({ error: `Role must be one of ${ROLES.join(", ")}.` });
        }
        if (role === "owner" && ctx.member.role !== "owner") {
          return res.status(403).json({ error: "Only an owner can make another owner." });
        }
        next.role = role;
      }
      if (req.body?.status !== undefined) {
        const status = String(req.body.status);
        if (!["active", "deactivated"].includes(status)) {
          return res.status(400).json({ error: "Status must be active or deactivated." });
        }
        // An invited row has no login behind it; activating it by hand would
        // make a member nobody can be, and strand the invitee's own accept.
        if (status === "active" && !member.userId) {
          return res.status(409).json({ error: "That person has not accepted their invitation yet." });
        }
        next.status = status;
      }

      const patch: Record<string, unknown> = { ...next };
      if (next.status === "deactivated") patch.deactivatedAt = new Date().toISOString();
      if (next.status === "active") patch.deactivatedAt = undefined;
      // An org must never lose its last owner — by role change or deactivation,
      // which are the same hole reached two ways. Counted on the stored
      // members, in the same write.
      const updated = await store.updateMemberChecked(member.id, patch, (members) => !wouldOrphanOrg(members, member.id, next));
      if (!updated) {
        return res.status(409).json({
          error:
            "That would leave the organisation with no active owner. Make someone else an owner first.",
        });
      }
      res.json({ member: publicMember(updated) });
    });
  });

  /** Accept an invitation. The invitation was addressed to an email, so the
   *  accepting session must belong to an account that has PROVEN it controls
   *  that email — the token alone is a link anyone could have been forwarded,
   *  and the account's email field is whatever was typed at signup. */
  r.post("/invites/accept", async (req, res) => {
    return store.tx(async () => {
      const session = await requireSession(req, res);
      if (!session) return;
      const token = String(req.body?.token ?? "");
      if (!token) return res.status(400).json({ error: "An invitation token is required." });

      const member = await store.findMemberByInviteHash(hashToken(token));
      if (!member || member.status !== "invited") {
        return res.status(404).json({ error: "That invitation is not valid." });
      }
      if (Date.now() > Date.parse(member.invite!.expiresAt)) {
        return res.status(410).json({
          error: "That invitation has expired. Invitations last 3 days — ask for a new one.",
        });
      }
      const user = await store.findUser(session.userId);
      if (!user?.email || user.email.trim().toLowerCase() !== member.email.toLowerCase()) {
        return res.status(403).json({ error: "This invitation was sent to a different email address." });
      }
      // Typing the address at signup proves nothing; a code sent to it does
      // (domain/roles.ts emailIsProven).
      // KYC.autoApprove is the harness seam (hardhat 31337 only, refused in
      // production) that approves test identities up front.
      if (!emailIsProven(user, member.email) && !KYC.autoApprove) {
        return res.status(403).json({
          error:
            "Confirm you own this email first: on Home, open \"Confirm your email\", enter the code it receives, then open the invitation again.",
          code: "EMAIL_UNVERIFIED",
        });
      }
      const existing = await store.memberFor(member.orgId, session.userId);
      if (existing && existing.status !== "deactivated") {
        return res.status(409).json({ error: "You are already on this organisation." });
      }
      // Spends the token on the stored row: a second accept of the same
      // invitation, or one the org replaced meanwhile, finds nothing to spend.
      const accepted = await store.acceptInvite(member.id, member.invite!.tokenHash, session.userId);
      if (!accepted) return res.status(409).json({ error: "That invitation was already used." });
      const org = (await store.findOrganisation(member.orgId))!;
      res.json({ organisation: await publicOrg(org, accepted), member: publicMember(accepted) });
    });
  });

  // ── Accounts ──────────────────────────────────────────────────────────────

  r.get("/:orgId/accounts", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "accounts.read")) return;
    const accounts = await store.accountsOf(ctx.org.id);
    const caller = await store.findUser(ctx.userId);
    const company = orgEntity(ctx.org) === "company";
    const adoption = company
      ? { allowed: false, reason: COMPANY_OWN_SAFE, code: "COMPANY_OWN_SAFE" }
      : !roleCan(ctx.member.role, "accounts.open")
      ? { allowed: false, reason: `Your role (${ctx.member.role}) cannot open or fund accounts.` }
      : ctx.org.type === "business" && ctx.member.role !== "owner"
        ? { allowed: false, reason: OWNER_ONLY_FUNDING }
        : ctx.org.type === "business" && walletConnectable(caller, ctx.org)
          ? { allowed: true, wallet: true }
          : adoptionHint(ctx.org, caller);
    res.json({
      // `gate` and `profile` are derived here, at read time: no row is
      // rewritten when the wording or the Monerium check changes.
      accounts: await mapSeq(accounts, async (a) => await accountView(ctx.org, a)),
      // Whether "fund from my account" would pass, from stored facts only, so
      // the UI offers it only where the API would accept it.
      adoption,
      // Monerium has not approved the caller's profile yet (as last seen), so
      // connecting would be refused until it does.
      ...(adoption.allowed ? { profileWait: profileWait(caller) } : {}),
      // A company's own Safe, while its EUR account has none: whether this
      // member may set it up (POST .../safe/deployment would accept them).
      ...(company ? { orgSafeDeploy: await orgSafeDeployOffer(ctx, caller ?? undefined, accounts) } : {}),
      mayManageAccounts: roleCan(ctx.member.role, "accounts.open"),
      currencies: currencyAvailability(),
      // What a second account would cost, so the UI can show the ceiling
      // before the user hits it rather than after.
      canOpenMore: accounts.length < LIMITS.accounts,
    });
  });

  r.post("/:orgId/accounts", wrap(async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "accounts.open")) return;

    const currency = String(req.body?.currency ?? "").toUpperCase();
    if (!isCurrencyCode(currency)) {
      return res.status(400).json({
        error: `Unknown currency ${currency}.`,
        currencies: currencyAvailability(),
      });
    }
    const existing = await store.accountsOf(ctx.org.id);
    const company = orgEntity(ctx.org) === "company";
    // One Safe per company, so one EUR account: a second would have no Safe to point at.
    if (company && currency === "EUR" && existing.some((a) => a.currency === "EUR")) {
      return res.status(409).json({
        code: "COMPANY_ONE_EUR_ACCOUNT",
        error: "A company has one euro account, on its own Safe. It is listed on Accounts even while it is not open.",
      });
    }
    if (company && req.body?.useMyAccount === true) {
      return res.status(409).json({ error: COMPANY_OWN_SAFE, code: "COMPANY_OWN_SAFE" });
    }
    if (existing.some((a) => a.currency === currency)) {
      return res
        .status(409)
        .json({ error: `This organisation already has a ${currency} account, listed on Accounts even while it is not open. Connect it there instead of opening another.` });
    }
    // A second currency is the paid feature; the first one is not.
    if (existing.length >= 1 && !requireCapability(ctx, res, "accounts.multiCurrency")) return;
    if (!requireWithinLimit(ctx, res, "accounts", existing.length, "account")) return;

    const initial = initialStatusFor(currency);
    const now = new Date().toISOString();

    /**
     * Where the money comes from.
     *
     * Per-organisation provisioning (a Safe and a Monerium profile per org) is
     * not built. Until it is, the only spendable account is one backed by a
     * person's funded account, so an org either adopts the caller's or has no
     * funding identity and says so.
     *
     * A personal org adopts automatically, since it is that person. A business
     * org must opt in (`useMyAccount: true`), because funding the company from
     * someone's own wallet should be an explicit choice. `backingUserId`
     * records whose device key can sign; spending authority does not follow a
     * membership change.
     *
     * The caller's Monerium profile must match the org: `corporate` for a
     * business, `personal` for a personal org (domain/monerium-profile.ts).
     * A member's personal IBAN cannot back a company.
     */
    const caller = await store.findUser(ctx.userId);
    const callerFunded =
      caller && caller.iban && caller.funding?.status === "active" ? caller : undefined;
    const wantsAdoption =
      !company &&
      currency === "EUR" &&
      Boolean(callerFunded) &&
      (ctx.org.type === "personal" || req.body?.useMyAccount === true);
    if (wantsAdoption && ctx.org.type === "business" && ctx.member.role !== "owner") {
      return res.status(403).json({ error: OWNER_ONLY_FUNDING, code: "OWNER_ONLY" });
    }

    /**
     * An account nobody can fund is `gated`, with a reason. `provisioning`
     * would imply work in progress; with no per-organisation provisioning the
     * account would stay there forever and look like a stuck job.
     */
    // Whose IBAN is it? Monerium's answer, on the caller's own credentials,
    // before anything is written. A refusal (or Monerium not answering)
    // refuses the whole request: nothing is opened half-adopted.
    let profileRecord: NonNullable<Account["moneriumProfile"]> | undefined;
    let profileWarning: string | undefined;
    const takenBy = wantsAdoption ? (await safeTakenBy(callerFunded!, ctx.org.id)) : undefined;
    if (takenBy) return res.status(409).json({ error: safeTakenError(takenBy), code: "SAFE_IN_OTHER_ORG" });
    if (wantsAdoption) {
      const checked = await checkBackingProfile(ctx.org, callerFunded!);
      await auditProfileCheck("adopt", { orgId: ctx.org.id }, callerFunded!.id, checked, ctx.userId);
      if (!checked.ok) {
        return res.status(checked.status).json({ error: checked.error, code: checked.code });
      }
      profileRecord = checked.record;
      profileWarning = checked.warning;
    }

    const status = wantsAdoption ? "active" : "gated";
    const gate = wantsAdoption
      ? undefined
      : (initial.gate ?? (company ? ORG_SAFE_GATE : noIbanGate(ctx.org.type)));

    // The checks above ran before awaits (the Monerium read among them): they
    // are made again where the account is written, holding the org's row and
    // the Safe, so two parallel opens in one org, or of one Safe in two orgs,
    // cannot both pass them (§2, one Safe two accounts).
    const opened = await store.tx(async () => {
      await store.lockOrganisation(ctx.org.id);
      if (wantsAdoption) await store.lockKey(`safe:${callerFunded!.address.toLowerCase()}`);
      if ((await store.accountsOf(ctx.org.id)).some((a) => a.currency === currency)) {
        return { refused: { status: 409, body: { error: `This organisation already has a ${currency} account.` } } };
      }
      const lateTaken = wantsAdoption ? await safeTakenBy(callerFunded!, ctx.org.id) : undefined;
      if (lateTaken) return { refused: { status: 409, body: { error: safeTakenError(lateTaken), code: "SAFE_IN_OTHER_ORG" } } };
      return {
        account: await store.addAccount({
          id: `acc_${randomUUID()}`,
          orgId: ctx.org.id,
          currency,
          label: String(req.body?.label ?? "").trim() || defaultLabel(currency),
          status,
          provider: CURRENCY_REGISTRY[currency].provider,
          identifier: wantsAdoption ? { iban: callerFunded!.iban } : {},
          address: wantsAdoption ? callerFunded!.address : undefined,
          backingUserId: wantsAdoption ? callerFunded!.id : undefined,
          ...(wantsAdoption ? { backedSince: safeBooksStart(callerFunded!) } : {}),
          ...(profileRecord ? { moneriumProfile: profileRecord } : {}),
          gate,
          createdAt: now,
          updatedAt: now,
        }),
      };
    });
    if (opened.refused) return res.status(opened.refused.status).json(opened.refused.body);
    const account = opened.account;
    // The database's key: a company Safe is one account (migrations/0003).
    if (!account) return res.status(409).json({ error: "This Safe already backs another account.", code: "SAFE_IN_OTHER_ORG" });

    let note: string | undefined;
    if (account.status === "gated") {
      note = currency === "EUR"
        ? `Opened. ${account.gate?.reason} It needs ${account.gate?.needs}`
        : `Recorded, but ${CURRENCY_REGISTRY[currency].name} accounts cannot be opened yet: ${account.gate?.needs}`;
    } else if (wantsAdoption && ctx.org.type === "business") {
      note = `This organisation is now funded from the Monerium company profile${profileRecord?.name ? ` "${profileRecord.name}"` : ""} connected to your login. Only your device key can authorise its payments.`;
    }

    res.status(201).json({
      account: await accountView(ctx.org, account),
      note,
      ...(profileWarning ? { warning: profileWarning } : {}),
    });
  }));

  /**
   * Give an existing account a funding identity, from the caller's own account.
   * Refused while the caller's Safe is connected to another company
   * (safeTakenBy).
   *
   * A separate endpoint because this is when a person's own balance starts
   * paying an organisation's bills: it gets its own call, permission check and
   * plain-language response.
   */
  r.post("/:orgId/accounts/:accountId/fund", wrap(async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "accounts.open")) return;

    const account = await store.findAccount(String(req.params.accountId));
    if (!account || account.orgId !== ctx.org.id) {
      return res.status(404).json({ error: "no such account" });
    }
    if (orgEntity(ctx.org) === "company") {
      return res.status(409).json({ error: COMPANY_OWN_SAFE, code: "COMPANY_OWN_SAFE" });
    }
    if (account.backingUserId) {
      return res.status(409).json({
        error:
          account.backingUserId === ctx.userId
            ? "This account is already funded by your account."
            : "This account is already funded by another member's account. Only they can authorise its payments.",
      });
    }
    if (account.currency !== "EUR") {
      // A row can carry a currency the registry no longer lists.
      const def = CURRENCY_REGISTRY[account.currency];
      return res.status(409).json({
        error: `${def?.name ?? account.currency} cannot be funded this way: ${def?.needs ?? "no rail"}`,
      });
    }
    // Only an owner backs a business: the backer becomes the company's payee
    // and the only key that authorises its payments, and no route unbinds it,
    // so an admin backing it would lock the owner out.
    if (ctx.org.type === "business" && ctx.member.role !== "owner") {
      return res.status(403).json({ error: OWNER_ONLY_FUNDING, code: "OWNER_ONLY" });
    }
    // A wallet-tier owner (no IBAN, none on offer) connects their Safe as
    // where the business is paid. The row stays `gated`: there is no IBAN, so
    // nothing is sent from it by bank, and no Monerium profile to check.
    const walletCaller = await store.findUser(ctx.userId);
    if (ctx.org.type === "business" && walletConnectable(walletCaller, ctx.org)) {
      // Checked and written under the org row and the Safe's key, as below.
      const wallet = await store.tx(async () => {
        await store.lockOrganisation(ctx.org.id);
        await store.lockKey(`safe:${walletCaller.address.toLowerCase()}`);
        if ((await store.findAccount(account.id))?.backingUserId) return { refused: { error: "This account was connected by another request." } };
        const taken = await safeTakenBy(walletCaller, ctx.org.id);
        if (taken) return { refused: { error: safeTakenError(taken), code: "SAFE_IN_OTHER_ORG" } };
        return {
          connected: await store.updateAccount(account.id, {
            address: walletCaller.address,
            backingUserId: walletCaller.id,
            backedSince: safeBooksStart(walletCaller),
            gate: WALLET_GATE,
          }),
        };
      });
      if (wallet.refused) return res.status(409).json(wallet.refused);
      const connected = wallet.connected!;
      return res.json({
        account: await accountView(ctx.org, connected),
        note: `Payments to ${ctx.org.name} now arrive in your wallet. It has no IBAN, so nothing is sent from it by bank.`,
      });
    }
    // `active` is set exactly when Monerium attributed an IBAN to the Safe
    // (activation), so the status alone is the funded test; the hardhat
    // harness marks its auto-approved accounts active with no IBAN.
    const caller = await store.findUser(ctx.userId);
    if (caller?.funding?.status !== "active") {
      return res.status(409).json({
        error:
          "Your own account is not funded yet, so it cannot fund this organisation. Add money to your account first.",
      });
    }

    const takenBy = await safeTakenBy(caller, ctx.org.id);
    if (takenBy) return res.status(409).json({ error: safeTakenError(takenBy), code: "SAFE_IN_OTHER_ORG" });

    // The account stays gated on any refusal, including Monerium not
    // answering: fail closed, write nothing.
    const checked = await checkBackingProfile(ctx.org, caller);
    await auditProfileCheck("fund", { orgId: ctx.org.id, accountId: account.id }, caller.id, checked, ctx.userId);
    if (!checked.ok) {
      return res.status(checked.status).json({ error: checked.error, code: checked.code });
    }
    // The Monerium read is an await: another adoption may have landed in it.
    // Checked again and written in one transaction holding the org's row and
    // the Safe, the key POST .../accounts takes too, so one Safe cannot back
    // two businesses by the two routes in parallel (§2, one Safe two accounts).
    const done = await store.tx(async () => {
      await store.lockOrganisation(ctx.org.id);
      await store.lockKey(`safe:${caller.address.toLowerCase()}`);
      if ((await store.findAccount(account.id))?.backingUserId) {
        return { refused: { status: 409, body: { error: "This account was funded by another request while we checked with Monerium." } } };
      }
      const lateTaken = await safeTakenBy(caller, ctx.org.id);
      if (lateTaken) return { refused: { status: 409, body: { error: safeTakenError(lateTaken), code: "SAFE_IN_OTHER_ORG" } } };
      return {
        funded: await store.updateAccount(account.id, {
          status: "active",
          identifier: { iban: caller.iban },
          address: caller.address,
          backingUserId: caller.id,
          backedSince: safeBooksStart(caller),
          moneriumProfile: checked.record,
          gate: undefined,
        }),
      };
    });
    if (done.refused) return res.status(done.refused.status).json(done.refused.body);
    const funded = done.funded!;
    res.json({
      account: await accountView(ctx.org, funded),
      note:
        ctx.org.type === "business"
          ? `This organisation is now funded from the Monerium company profile${checked.record.name ? ` "${checked.record.name}"` : ""} connected to your login. Only your device key can authorise its payments.`
          : "Funded from your account.",
      ...(checked.warning ? { warning: checked.warning } : {}),
    });
  }));

  /**
   * Check an adopted account's Monerium profile again, on the backing user's
   * own credentials. How an account adopted before the check existed (or
   * whose profile Monerium has since approved) becomes sendable. Records the
   * result only when it passes; a refusal changes nothing.
   */
  r.post("/:orgId/accounts/:accountId/profile-check", wrap(async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "accounts.open")) return;

    const account = await store.findAccount(String(req.params.accountId));
    if (!account || account.orgId !== ctx.org.id) {
      return res.status(404).json({ error: "no such account" });
    }
    const backer = account.backingUserId ? (await store.findUser(account.backingUserId)) : undefined;
    if (!backer) {
      return res.status(409).json({ error: "This account has no funding identity, so there is no Monerium profile to check." });
    }
    if (account.status === "gated") {
      return res.status(409).json({ error: "This account is a connected wallet with no IBAN, so there is no Monerium profile to check." });
    }
    const checked = await checkBackingProfile(ctx.org, backer);
    await auditProfileCheck("recheck", { orgId: ctx.org.id, accountId: account.id }, backer.id, checked, ctx.userId);
    if (!checked.ok) {
      return res.status(checked.status).json({ error: checked.error, code: checked.code });
    }
    const updated = await store.updateAccount(account.id, { moneriumProfile: checked.record });
    res.json({
      account: await accountView(ctx.org, updated),
      ...(checked.warning ? { warning: checked.warning } : {}),
    });
  }));

  // ── Contacts (the address book) ───────────────────────────────────────────

  r.get("/:orgId/contacts", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "contacts.read")) return;
    res.json({ contacts: await store.contactsOf(ctx.org.id) });
  });

  r.post("/:orgId/contacts", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "contacts.manage")) return;

      // A payee: printed on payment runs and documents, so the name rule applies.
      const name = cleanName(req.body?.name, { min: 2, max: CONTACT_NAME_MAX });
      if (name === null) return res.status(400).json({ code: "NAME_INVALID", error: `A contact needs a name of 2 to ${CONTACT_NAME_MAX} characters, without hidden or control characters.` });
      if ((await store.contactsOf(ctx.org.id)).length >= CEILINGS.contactsPerOrg) {
        return res.status(409).json(ceilingRefusal("contacts in this organisation", CEILINGS.contactsPerOrg));
      }

      try {
        const now = new Date().toISOString();
        const contact = await store.addContact({
          id: `con_${randomUUID()}`,
          orgId: ctx.org.id,
          name,
          email: typeof req.body?.email === "string" ? req.body.email.trim() : undefined,
          wallets: (Array.isArray(req.body?.wallets) ? req.body.wallets : []).map((w: unknown) => ({
            id: `cw_${randomUUID()}`,
            ...validateWallet(w),
          })),
          bankAccounts: (Array.isArray(req.body?.bankAccounts) ? req.body.bankAccounts : []).map((b: unknown) => ({
            id: `cb_${randomUUID()}`,
            ...validateBankAccount(b),
          })),
          notes: typeof req.body?.notes === "string" ? req.body.notes : undefined,
          createdAt: now,
          updatedAt: now,
        });
        res.status(201).json({ contact });
      } catch (err) {
        if (err instanceof ContactError) return res.status(400).json({ error: err.message });
        throw err;
      }
    });
  });

  r.patch("/:orgId/contacts/:contactId", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "contacts.manage")) return;

      const contact = await store.findContact(String(req.params.contactId));
      if (!contact || contact.orgId !== ctx.org.id) {
        return res.status(404).json({ error: "no such contact" });
      }
      try {
        const patch: Record<string, unknown> = {};
        // The edit form sends the name on every save: unchanged is left as stored.
        if (typeof req.body?.name === "string" && !sameName(req.body.name, contact.name)) {
          const n = cleanName(req.body.name, { min: 2, max: CONTACT_NAME_MAX });
          if (n === null) return res.status(400).json({ code: "NAME_INVALID", error: `A contact needs a name of 2 to ${CONTACT_NAME_MAX} characters, without hidden or control characters.` });
          patch.name = n;
        }
        if (typeof req.body?.email === "string") patch.email = req.body.email.trim();
        if (typeof req.body?.notes === "string") patch.notes = req.body.notes;
        if (Array.isArray(req.body?.wallets)) {
          patch.wallets = req.body.wallets.map((w: Record<string, unknown>) => ({
            id: typeof w?.id === "string" ? w.id : `cw_${randomUUID()}`,
            ...validateWallet(w),
          }));
        }
        if (Array.isArray(req.body?.bankAccounts)) {
          // Ids are preserved where supplied so a draft referencing a bank
          // account keeps pointing at it — and so an edit shows up as DRIFT on
          // that draft rather than silently re-targeting the payment.
          patch.bankAccounts = req.body.bankAccounts.map((b: Record<string, unknown>) => ({
            id: typeof b?.id === "string" ? b.id : `cb_${randomUUID()}`,
            ...validateBankAccount(b),
          }));
        }
        const saved = await store.updateContact(contact.id, patch);
        res.json({ contact: saved });
      } catch (err) {
        if (err instanceof ContactError) return res.status(400).json({ error: err.message });
        throw err;
      }
    });
  });

  r.delete("/:orgId/contacts/:contactId", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "contacts.manage")) return;
      const contact = await store.findContact(String(req.params.contactId));
      if (!contact || contact.orgId !== ctx.org.id) {
        return res.status(404).json({ error: "no such contact" });
      }
      await store.removeContact(contact.id);
      res.json({ deleted: true });
    });
  });

  // ── Imported wallets (read-only treasury view) ────────────────────────────

  r.get("/:orgId/wallets", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "wallets.read")) return;
    res.json({ wallets: (await store.importedWalletsOf(ctx.org.id)).map(publicWallet) });
  });

  /**
   * Import a wallet to watch. We never hold a key for one of these: the row is
   * stamped `custody: "external"` and the signing paths assert on it. A payment
   * from an imported wallet is built here and signed by its owner.
   */
  r.post("/:orgId/wallets", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "wallets.manage")) return;

      const address = String(req.body?.address ?? "").trim();
      if (!ADDRESS_RE.test(address)) {
        return res.status(400).json({ error: `${address || "(empty)"} is not an EVM address.` });
      }
      const chainId = Number(req.body?.chainId);
      if (!Number.isInteger(chainId) || chainId <= 0) {
        return res.status(400).json({ error: "A wallet needs the chain id it lives on." });
      }
      const kind = ["eoa", "safe", "mpc"].includes(String(req.body?.kind))
        ? (String(req.body.kind) as "eoa" | "safe" | "mpc")
        : "eoa";

      const existing = await store.importedWalletsOf(ctx.org.id);
      if (
        existing.some(
          (w) => w.address.toLowerCase() === address.toLowerCase() && w.chainId === chainId,
        )
      ) {
        return res.status(409).json({ error: "That wallet is already imported." });
      }
      if (!requireWithinLimit(ctx, res, "importedWallets", existing.length, "imported wallet")) {
        return;
      }
      // The org's own Zold account is already in the books (statement lines);
      // watching it too would book every movement twice.
      if (
        chainId === CHAIN_ID &&
        (await store.list("accounts")).some((a) => a.orgId === ctx.org.id && a.address?.toLowerCase() === address.toLowerCase())
      ) {
        return res.status(409).json({ error: "That is this organisation's own Zold account. It is already in the books." });
      }
      // Books from a past day: the sync starts at that day's first block.
      // Without it, the wallet is booked from now on.
      const syncFrom = req.body?.syncFrom ? String(req.body.syncFrom).trim() : undefined;
      if (syncFrom !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(syncFrom) || !Number.isFinite(Date.parse(`${syncFrom}T00:00:00Z`))) {
          return res.status(400).json({ error: "Start day must be a date, YYYY-MM-DD." });
        }
        if (Date.parse(`${syncFrom}T00:00:00Z`) > Date.now()) {
          return res.status(400).json({ error: "Start day is in the future." });
        }
        // No ERC-20 exists before Ethereum's first block; an earlier day only
        // costs the binary search over block times.
        if (syncFrom < "2015-07-30") {
          return res.status(400).json({ error: "Start day is before any chain existed; the earliest is 2015-07-30." });
        }
        if (!requireCapability(ctx, res, "ledger.historicalSync")) return;
      }

      const wallet = await store.tx(async () => {
        const added = await store.addImportedWallet({
        id: `iw_${randomUUID()}`,
        orgId: ctx.org.id,
        address: address.toLowerCase() as `0x${string}`,
        chainId,
        label: String(req.body?.label ?? "").trim() || `${kind.toUpperCase()} ${address.slice(0, 8)}`,
        kind,
        custody: "external",
        sync: { status: "pending", ...(syncFrom ? { from: syncFrom } : {}) },
        createdAt: new Date().toISOString(),
        });
        // Rows booked for this address while it was imported before (removing a
        // wallet keeps its rows) point at the removed wallet. They are this
        // address's rows exactly when their id is this address's row id, and
        // they follow the new wallet, its sync and its proof.
        const live = new Set((await store.importedWalletsOf(ctx.org.id)).map((w) => w.id));
        // Every ledger writer of the org takes this lock before it reads the rows it changes.
        await store.lockKey(`ledger:${ctx.org.id}`);
        const orphans = (await store.ledgerOf(ctx.org.id)).flatMap((e) =>
          e.source.kind === "wallet" && !live.has(e.source.walletId) && e.chainId === chainId && e.txHash && e.logIndex !== undefined &&
          e.id === walletEntryId(ctx.org.id, added.address, chainId, e.txHash, e.logIndex)
            ? [{ ...e, source: { kind: "wallet" as const, walletId: added.id } }]
            : [],
        );
        if (orphans.length) await store.replaceLedgerEntries(orphans);
        return added;
      });
      res.status(201).json({
        wallet,
        note: "Imported read-only. We never hold a key for this wallet — payments from it are built here and signed by you. Token transfers in and out are booked from " + (syncFrom ? syncFrom : "now") + " on, once an RPC is configured for its chain.",
      });
    });
  });

  // ── Proving an imported wallet is this organisation's ───────────────────
  //
  // The person signs a challenge in their own wallet; the wallet's chain is
  // asked whether the signature is valid. Zold holds no key and proposes no
  // transaction. See domain/wallet-ownership.ts.

  const walletOf = async (ctx: OrgContext, req: express.Request) => {
    const wallet = await store.findImportedWallet(String(req.params.walletId));
    return wallet && wallet.orgId === ctx.org.id ? wallet : undefined;
  };
  const mayProve = (ctx: OrgContext, res: express.Response) =>
    requirePermission(ctx, res, "wallets.manage") && requireCapability(ctx, res, "wallets.manage");

  /** A new challenge for the wallet, replacing any that is waiting. */
  r.post("/:orgId/wallets/:walletId/ownership/challenge", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!mayProve(ctx, res)) return;
      const wallet = await walletOf(ctx, req);
      if (!wallet) return res.status(404).json({ error: "no such wallet" });
      const challenge = newChallenge(ctx.org, wallet, randomBytes(16).toString("hex"), new Date());
      await store.updateImportedWallet(wallet.id, { ownershipChallenge: challenge });
      res.status(201).json({
        challenge: { ...challenge, messageHash: hashMessage(challenge.message) },
        howToSign:
          "Sign this exact text in the wallet itself. An ordinary wallet: sign it as a message and send back the signature. " +
          "A Safe: sign it as a message in Safe{Wallet}; send back the signature it shows once enough owners have signed, " +
          "or nothing if the Safe signed the message on chain. Zold then asks the wallet's own chain.",
      });
    });
  });

  /** Prove the wallet with its current challenge. Only the chain's answer
   *  writes anything; a challenge is spent by the proof it produces. */
  r.post("/:orgId/wallets/:walletId/ownership", wrap(async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!mayProve(ctx, res)) return;
    const wallet = await walletOf(ctx, req);
    if (!wallet) return res.status(404).json({ error: "no such wallet" });
    const challengeId = String(req.body?.challengeId ?? "");
    const pending = wallet.ownershipChallenge;
    if (!pending || pending.id !== challengeId) {
      return res.status(409).json({ error: "That is not this wallet's current challenge. Ask for a new one and sign that." });
    }
    if (Date.parse(pending.expiresAt) <= Date.now()) {
      await store.updateImportedWallet(wallet.id, { ownershipChallenge: undefined });
      return res.status(410).json({ error: "The challenge has expired. Ask for a new one and sign that." });
    }
    const signature = parseSignature(req.body?.signature);
    if (!signature) return res.status(400).json({ error: "The signature is hex, starting 0x." });

    const result = await verifyOwnership(wallet, pending.message, signature);
    const audit = async (outcome: string, reason?: string) =>
      await store.audit(auditEntry("wallet.ownership_checked", {
        orgId: ctx.org.id, walletId: wallet.id, chainId: wallet.chainId, address: wallet.address,
        check: "prove", outcome, ...(reason ? { reason } : {}),
      }, ctx.userId));
    if (result.verdict === "unverified") {
      await audit("unverified", result.reason);
      return res.status(503).json({ proven: false, error: `Not verified: ${result.reason}. Nothing was recorded; try again with the same challenge.` });
    }
    if (result.verdict === "rejected") {
      await audit("rejected", result.reason);
      return res.status(422).json({ proven: false, error: `The chain does not accept this as the wallet's signature of the challenge: ${result.reason}.` });
    }
    const answer = await store.tx(async () => {
      // Another request may have spent or replaced the challenge meanwhile.
      // The org's row is the lock every writer of its wallets takes.
      await store.lockOrganisation(ctx.org.id);
      const current = await store.findImportedWallet(wallet.id);
      if (!current || current.orgId !== ctx.org.id || current.ownershipChallenge?.id !== pending.id) return undefined;
      const at = new Date().toISOString();
      await audit("proven");
      return await store.updateImportedWallet(wallet.id, {
        ownershipChallenge: undefined,
        ownership: {
          status: "proven", method: result.method, message: pending.message, signature,
          provenAt: at, checkedAt: at, provenByMemberId: ctx.member.id,
        },
      });
    });
    if (!answer) return res.status(409).json({ error: "This challenge was used or replaced while it was being checked. Nothing was recorded." });
    res.json({ proven: true, wallet: publicWallet(answer) });
  }));

  /** Ask the chain again about the stored proof. A refusal lapses it; a
   *  chain that cannot be asked changes nothing. */
  r.post("/:orgId/wallets/:walletId/ownership/recheck", wrap(async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!mayProve(ctx, res)) return;
    const wallet = await walletOf(ctx, req);
    if (!wallet) return res.status(404).json({ error: "no such wallet" });
    const proof = wallet.ownership;
    if (!proof) return res.status(409).json({ error: "This wallet has no proof to check. Prove it first." });

    const result = await verifyOwnership(wallet, proof.message, proof.signature, proof.method);
    await store.audit(auditEntry("wallet.ownership_checked", {
      orgId: ctx.org.id, walletId: wallet.id, chainId: wallet.chainId, address: wallet.address,
      check: "recheck", outcome: result.verdict, ...(result.verdict !== "valid" ? { reason: result.reason } : {}),
    }, ctx.userId));
    if (result.verdict === "unverified") {
      return res.status(503).json({ error: `Not checked: ${result.reason}. The proof stays as it was.`, wallet: publicWallet(wallet) });
    }
    const updated = await store.tx(async () => {
      await store.lockOrganisation(ctx.org.id);
      const current = await store.findImportedWallet(wallet.id);
      // Proven again meanwhile with another signature: this answer is about the old one.
      if (!current?.ownership || current.ownership.signature !== proof.signature || current.ownership.message !== proof.message) return undefined;
      const at = new Date().toISOString();
      return await store.updateImportedWallet(wallet.id, {
        ownership:
          result.verdict === "valid"
            ? { ...current.ownership, status: "proven", checkedAt: at, lapsedAt: undefined, lapseReason: undefined }
            : { ...current.ownership, status: "lapsed", checkedAt: at, lapsedAt: current.ownership.lapsedAt ?? at, lapseReason: result.reason },
      });
    });
    if (!updated) return res.status(409).json({ error: "The proof changed while it was being checked. Check again." });
    res.json({ wallet: publicWallet(updated) });
  }));

  r.delete("/:orgId/wallets/:walletId", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "wallets.manage")) return;
      const wallet = await store.findImportedWallet(String(req.params.walletId));
      if (!wallet || wallet.orgId !== ctx.org.id) {
        return res.status(404).json({ error: "no such wallet" });
      }
      await store.removeImportedWallet(wallet.id);
      res.json({ deleted: true });
    });
  });

  return r;
}
