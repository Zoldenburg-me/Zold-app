/**
 * Everything Zold knows from Monerium, for the operator.
 *
 * STORED is what Zold kept: the connect snapshot (profiles, IBANs, addresses),
 * minimised to this account's Safe (adapters/monerium-minimise.ts),
 * IBAN moves, refusals, the bank facts of issue
 * orders, the redeem orders behind SEPA payouts and the partner audit trail.
 * Never a token or a secret, nor their ciphertext.
 *
 * LIVE is a read made on the operator's request with the account's OWN
 * Monerium connection (OAuth or API keys), returned and not stored. It is
 * refused for an account without one: the app's credentials would answer with
 * every app-provisioned account's orders, not this person's. Each live read is
 * audited, because it is the operator looking into someone's bank data, and
 * passes the same filter: the login's other wallets and IBANs never reach the
 * dashboard.
 */
import { CHAIN_ID, MONERIUM, SECURITY, moneriumOAuthEnabled, moneriumSandboxEnabled } from "../config.js";
import { store, type User } from "../store.js";
import { dataEncryptionProblem } from "../config/data-keys.js";
import { auditEntry } from "../audit.js";
import {
  connectionMethod,
  moneriumClientFor,
  moneriumEnvironment,
  publicApiKeys,
} from "../adapters/monerium-connection.js";
import { MoneriumApiError } from "../adapters/monerium-client.js";
import { checkConnection } from "../adapters/monerium-sandbox.js";
import { moneriumProfileState } from "./onboarding.js";
import { maskIdentifier } from "./mask.js";
import { redactedMessage } from "../http/log-cause.js";
import { mapSeq } from "../seq.js";
import { orgEntity } from "../domain/org-entity.js";
import { companyEurAccount, companyIbanIssued, companyIbanState } from "../domain/org-monerium-iban.js";
import { keptAddresses, keptIbans, keptOrders, keptProfiles, keptSnapshot, ownerOf, safeAddressRecord } from "../adapters/monerium-minimise.js";

/** The Monerium-facing facts of the deployment itself. */
export function moneriumDeployment() {
  return {
    environment: moneriumEnvironment(),
    baseUrl: MONERIUM.baseUrl,
    chain: MONERIUM.chain,
    chainId: CHAIN_ID,
    appCredentials: moneriumSandboxEnabled(),
    oauth: moneriumOAuthEnabled(),
    redirectUri: MONERIUM.redirectUri,
    webhookSecret: Boolean(SECURITY.moneriumWebhookSecret),
    pollMs: MONERIUM.pollMs,
    tokenEncryption: dataEncryptionProblem() === null,
  };
}

/** One account's Monerium row for the overview table. */
export function moneriumAccountRow(u: User) {
  const m = u.monerium;
  return {
    userId: u.id,
    name: u.name,
    email: u.email,
    kycStatus: u.kycStatus,
    method: connectionMethod(u),
    connectedAt: m?.connectedAt,
    profileId: m?.profileId ?? u.funding?.moneriumProfileId,
    profileState: moneriumProfileState(u),
    iban: u.iban || undefined,
    bic: u.ibanBic?.bic,
    fundingStatus: u.funding?.status,
    fundingDetail: u.funding?.detail,
    addressUnlinkable: u.funding?.addressUnlinkable,
    ibans: keptIbans(ownerOf(u), m?.ibans).length,
    addresses: keptAddresses(ownerOf(u), m?.addresses).length,
    refusal: u.moneriumRefusal,
  };
}

/**
 * A company owner's bank link is the company's: the org's own Monerium keys
 * and the IBAN Monerium issued onto its Safe. The person's row never holds
 * either, so reading it alone shows a connected company as "not connected".
 */
export async function companyMoneriumOf(u: User) {
  if (u.accountType !== "company") return undefined;
  // shortcut: one members scan per company user, fine at today's few users; add a per-user member index when the admin list grows.
  const mine = (await store.list("members")).filter((m) => m.userId === u.id && m.status === "active");
  // An owner's company first: a member of several companies is shown the one they own.
  mine.sort((a, b) => Number(b.role === "owner") - Number(a.role === "owner"));
  for (const m of mine) {
    const org = await store.findOrganisation(m.orgId);
    if (!org || orgEntity(org) !== "company") continue;
    const account = companyEurAccount(await store.accountsOf(org.id));
    // Keys Monerium refused, or that no longer open the profile, are not a connection.
    const keys = org.monerium && !org.monerium.rejectedAt && !org.monerium.profileMissingAt ? org.monerium : undefined;
    return {
      orgId: org.id,
      org: org.legalName || org.name,
      connectedAt: keys?.connectedAt,
      profileState: keys?.profile.state,
      ibanState: companyIbanState(org, account),
      iban: companyIbanIssued(account) ? account!.identifier!.iban : undefined,
    };
  }
  return undefined;
}

/** Every SEPA payout's redeem order, as Zold recorded it. */
async function redeemOrdersOf(userId?: string) {
  return (await store.list("transfers"))
    .filter((t) => t.rail === "sepa" && (!userId || t.userId === userId))
    .map((t) => ({
      transferId: t.id,
      userId: t.userId,
      orderId: t.sepa?.orderId,
      state: t.sepa?.state,
      detail: t.sepa?.detail,
      transferState: t.state,
      amountEur: t.sendEur,
      receiveEur: t.receiveEur,
      recipientName: t.recipientName,
      recipientIban: maskIdentifier(t.recipientIban),
      memo: t.moneriumRedeem?.memo,
      signedAt: t.moneriumRedeem?.signedAt,
      error: t.error,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    }))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

async function moneriumAudit(userId?: string, limit = 200) {
  return (await store
    .auditFor(userId, 2000))
    .filter((e) => e.kind.startsWith("partner.") || e.kind.startsWith("account.monerium") || e.kind.startsWith("operator.monerium"))
    .filter((e) => !e.data?.partner || e.data.partner === "monerium")
    .slice(0, limit);
}

/** What Zold stored for one account. */
export async function storedMonerium(u: User) {
  const m = u.monerium;
  return {
    row: moneriumAccountRow(u),
    connection: m
      ? {
          method: connectionMethod(u),
          connectedAt: m.connectedAt,
          profileId: m.profileId,
          tokenExpiresAt: m.expiresAt,
          ...(m.apiKeys ? { apiKeys: publicApiKeys(m.apiKeys) } : {}),
        }
      : null,
    // Filtered again on read: a row stored before the filter existed shows
    // only what the filter keeps.
    ...keptSnapshot(ownerOf(u), m ?? {}),
    funding: u.funding,
    ibanBic: u.ibanBic,
    ibanMoves: u.moneriumIbanMoves ?? [],
    refusal: u.moneriumRefusal,
    issueOrders: (await store.list("moneriumIssueOrders"))
      .filter((r) => r.userId === u.id)
      .map((r) => ({ ...r, counterpartyIban: maskIdentifier(r.counterpartyIban) }))
      .sort((a, b) => Date.parse(b.processedAt) - Date.parse(a.processedAt)),
    redeemOrders: await redeemOrdersOf(u.id),
    audit: await moneriumAudit(u.id),
  };
}

type Part = { ok: true; data: unknown } | { ok: false; status?: number; error: string };
async function part(p: () => Promise<unknown>): Promise<Part> {
  try {
    return { ok: true, data: await p() };
  } catch (err) {
    return {
      ok: false,
      status: err instanceof MoneriumApiError ? err.status : undefined,
      error: redactedMessage(err).slice(0, 400),
    };
  }
}

/** Ask Monerium now, on the account's own connection. Nothing is stored. */
export async function liveMonerium(u: User, operator: string) {
  // The stored secret itself, not `method`: moneriumClientFor falls back to
  // the app client when neither is there, and a row can name a method whose
  // token is gone.
  if (!u.monerium?.apiKeys && !u.monerium?.accessTokenEnc) {
    return { available: false as const, reason: "This account has no Monerium connection of its own (OAuth token or API keys), so there is nothing to read as this person." };
  }
  const client = moneriumClientFor(u);
  const profileId = u.monerium?.profileId ?? u.funding?.moneriumProfileId;
  const owner = ownerOf(u);
  const [context, profiles, profile, ibans, addresses, orders] = await Promise.all([
    part(async () => ({ email: (await client.authContext())?.email })),
    part(async () => keptProfiles(owner, await client.profiles())),
    profileId ? part(async () => keptProfiles(owner, [await client.profile(profileId)])[0]) : Promise.resolve<Part>({ ok: false, error: "no connected profile id" }),
    part(async () => keptIbans(owner, await client.ibans())),
    part(async () => (/^0x[0-9a-fA-F]{40}$/.test(owner.address) ? keptAddresses(owner, await safeAddressRecord(() => client.address(owner.address))) : [])),
    part(async () => keptOrders(owner, await client.orders(profileId))),
  ]);
  await store.audit(auditEntry("operator.monerium_read", { partner: "monerium", operator, profileId }, u.id));
  return { available: true as const, readAt: new Date().toISOString(), context, profiles, profile, ibans, addresses, orders };
}

/** Deployment-wide Monerium picture: config, accounts, orders, audit. */
export async function moneriumOverview(live: boolean) {
  const accounts = (await store.list("users")).filter((u) => u.monerium || u.funding?.moneriumProfileId || u.moneriumRefusal).map(moneriumAccountRow);
  const orgAccounts = await mapSeq((await store.list("accounts"))
    .filter((a) => a.moneriumProfile || a.provider === "monerium"), async (a) => ({
      accountId: a.id,
      orgId: a.orgId,
      org: (await store.findOrganisation(a.orgId))?.name,
      label: a.label,
      status: a.status,
      backingUserId: a.backingUserId,
      profile: a.moneriumProfile,
      detail: a.detail,
    }));
  const names = new Map((await store.list("users")).map((u) => [u.id, u.name]));
  return {
    deployment: moneriumDeployment(),
    app: live ? await part(() => checkConnection()) : undefined,
    accounts,
    orgAccounts,
    issueOrders: (await store.list("moneriumIssueOrders"))
      .slice()
      .sort((a, b) => Date.parse(b.processedAt) - Date.parse(a.processedAt))
      .slice(0, 300)
      .map((r) => ({ ...r, counterpartyIban: maskIdentifier(r.counterpartyIban), userName: r.userId ? names.get(r.userId) : undefined })),
    redeemOrders: (await redeemOrdersOf()).slice(0, 300).map((r) => ({ ...r, userName: names.get(r.userId) })),
    audit: (await moneriumAudit(undefined, 300)).map((e) => ({ ...e, userName: e.userId ? names.get(e.userId) : undefined })),
  };
}
