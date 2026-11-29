/**
 * The operator dashboard's read side.
 *
 * Read only and masked: recipient phone numbers and IBANs are masked before
 * they leave. The writes are an operator's decisions — a plan grant and the
 * resolution of a transfer in MANUAL_REVIEW — and neither moves money. KYC
 * review and IBAN issue belong to Monerium.
 *
 * Authentication is the operator bearer token, never a user session, so a user
 * cannot act as the operator on their own account. It fails closed when no
 * token is configured.
 */
import express from "express";
import { wrap } from "./util.js";
import { orchestratorAddress, publicClient } from "../chain.js";
import { relayWallet } from "../recovery/recovered-passkey.js";
import { safeMovedEur } from "../orchestrator.js";
import { publicUser } from "../users/public-user.js";
import {
  REVIEW_EVIDENCE_MAX,
  REVIEW_NOTE_MAX,
  REVIEW_NOTE_MIN,
  REVIEW_RESOLUTION_STATES,
  store,
  type CryptoDeposit,
  type ReviewResolutionState,
  type Transfer,
} from "../store.js";
import { operatorLabel, requireOperator } from "../http/guards.js";
import { recentServerErrors } from "../http/error-log.js";
import { onboardingOf, recoveryEnrolment } from "../admin/onboarding.js";
import { issues, overview } from "../admin/overview.js";
import { companyMoneriumOf, liveMonerium, moneriumOverview, storedMonerium } from "../admin/monerium.js";
import { maskIdentifier } from "../admin/mask.js";
import { attachRedeemOrder, mayAttachRedeemOrder } from "../transfers/attach-redeem-order.js";
import { matchesPayoutEvidence } from "../transfers/review-evidence.js";
import { mapSeq } from "../seq.js";

async function adminUserSummary(userId: string) {
  const u = await store.findUser(userId);
  if (!u) return undefined;
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    country: u.country,
    kycStatus: u.kycStatus,
    kycProvider: u.kyc?.provider,
    funding: u.funding,
    safeAddress: u.address,
    iban: u.iban,
  };
}

function lastHash(txs: { step: string; hash: string }[] = []) {
  return txs.at(-1)?.hash;
}

async function adminTransfer(transfer: Transfer) {
  const quote = await store.findQuote(transfer.quoteId);
  // A modern row records the Stellar hash as anchor.payment.sent too; only a
  // hash no such step carries (a legacy row, or one that differs) adds an entry.
  const payoutHash = transfer.pickup?.anchorPaymentHash;
  const payoutRecorded = transfer.txs.some((tx) => tx.step === "anchor.payment.sent" && tx.hash === payoutHash);
  const route = [
    ...transfer.txs.map((tx) => ({ kind: "chain" as const, ...tx })),
    ...(transfer.liquidity?.txHash
      ? [{ kind: "liquidity" as const, step: `liquidity.${transfer.liquidity.provider}`, hash: transfer.liquidity.txHash }]
      : []),
    ...(payoutHash && !payoutRecorded
      ? [{ kind: "payout" as const, step: "moneygram.anchor.payment", hash: payoutHash }]
      : []),
  ];
  return {
    kind: "transfer" as const,
    id: transfer.id,
    user: await adminUserSummary(transfer.userId),
    quote,
    rail: transfer.rail,
    state: transfer.state,
    statusDetail:
      transfer.error ??
      transfer.sepa?.detail ??
      transfer.pickup?.anchorStatus ??
      transfer.pickup?.status ??
      transfer.sepa?.state,
    sendEur: transfer.sendEur,
    receiveEur: transfer.receiveEur,
    receiveKes: transfer.receiveKes,
    recipientName: transfer.recipientName,
    // Masked in the ops list: the dashboard needs to distinguish payees, not
    // hold their full identifiers on every poll.
    recipientPhone: maskIdentifier(transfer.recipientPhone),
    recipientIban: maskIdentifier(transfer.recipientIban),
    fundingSource: transfer.fundingSource,
    payout:
      transfer.rail === "sepa"
        ? {
            provider: transfer.sepa?.mode === "sandbox" ? "Monerium" : "Mock SEPA",
            orderId: transfer.sepa?.orderId,
            state: transfer.sepa?.state,
            detail: transfer.sepa?.detail,
            redeemSignedAt: transfer.moneriumRedeem?.signedAt,
            memo: transfer.moneriumRedeem?.memo,
          }
        : {
            provider: transfer.pickup?.provider ?? "MoneyGram",
            referenceCode: transfer.pickup?.referenceCode,
            status: transfer.pickup?.status,
            anchorStatus: transfer.pickup?.anchorStatus,
            anchorTransactionId: transfer.pickup?.anchorTransactionId,
            anchorReferenceNumber: transfer.pickup?.anchorReferenceNumber,
            anchorAsset: transfer.pickup?.anchorAsset,
            anchorAmount: transfer.pickup?.anchorAmount,
            anchorAmountIn: transfer.pickup?.anchorAmountIn,
            moreInfoUrl: transfer.pickup?.moreInfoUrl,
          },
    liquidity: transfer.liquidity,
    bridge: route.filter((x) => x.step.startsWith("bridge.")),
    route,
    lastHash: lastHash(transfer.txs),
    refund: transfer.refund,
    reviewResolution: transfer.reviewResolution,
    error: transfer.error,
    createdAt: transfer.createdAt,
    updatedAt: transfer.updatedAt,
  };
}

const NOT_IN_REVIEW = "only a transfer in MANUAL_REVIEW can be resolved, and only once";

async function adminFunding(deposit: CryptoDeposit) {
  return {
    kind: "funding" as const,
    id: deposit.id,
    user: deposit.userId ? await adminUserSummary(deposit.userId) : undefined,
    ...(deposit.accountId ? { accountId: deposit.accountId } : {}),
    chainId: deposit.chainId,
    token: deposit.token,
    holding: deposit.holding,
    settledAt: deposit.settledAt,
    statusDetail: deposit.reason,
    txHash: deposit.txHash,
    logIndex: deposit.logIndex,
    amountEur: deposit.amountEur ?? deposit.creditedEur,
    amountUsdc: deposit.amountUsdc ?? deposit.creditedUsdc,
    settlementAsset: deposit.settlementAsset,
    paymentAddress: deposit.paymentAddress,
    provider: deposit.provider,
    rate: deposit.rate,
    txs: deposit.txs,
    route: [
      { kind: "chain" as const, step: `erc20.${deposit.token}.transfer.in`, hash: deposit.txHash },
      ...deposit.txs.map((tx) => ({ kind: "chain" as const, ...tx })),
    ],
    reason: deposit.reason,
    detectedAt: deposit.detectedAt,
    createdAt: deposit.detectedAt,
    updatedAt: deposit.updatedAt,
  };
}


/**
 * Gas balances of every EOA that sends transactions for the platform. Each is
 * a distinct outage when dry, and the errors do not say which wallet is empty:
 * a dry orchestrator fails swaps and the fee leg; a dry relay fails Safe
 * verifier deployments and recovery relays. Name them, so the dashboard can
 * too.
 */
export function operatorWallets(): { role: string; address: `0x${string}` }[] {
  return [
    { role: "orchestrator (swaps, fees)", address: orchestratorAddress },
    { role: "relay (recovery gas)", address: relayWallet().account.address },
  ];
}

let operatorGasCache: { at: number; value: { role: string; address: string; eth: number }[] } | null = null;
async function operatorGas() {
  if (operatorGasCache && Date.now() - operatorGasCache.at < 60_000) return operatorGasCache.value;
  const value = await Promise.all(
    operatorWallets()
      .filter((w) => /^0x[0-9a-fA-F]{40}$/.test(w.address))
      .map(async (w) => ({
        role: w.role,
        address: w.address,
        eth: Number(await publicClient.getBalance({ address: w.address })) / 1e18,
      })),
  );
  operatorGasCache = { at: Date.now(), value };
  return value;
}

export function createAdminRouter() {
  const router = express.Router();

  router.get(
    "/admin/stats",
    wrap(async (req, res) => {
      if (!requireOperator(req, res)) return;
      const users = await store.list("users");
      const transfers = await store.list("transfers");
      const totalUsers = users.length;
      const kycPending = users.filter((u) => u.kycStatus === "pending" || u.kycStatus === "manual_review").length;
      const kycApproved = users.filter((u) => u.kycStatus === "approved").length;
      const activeSafes = users.filter((u) => u.passkeySafe?.status === "active" || u.wallet?.deployed).length;
      const totalTransfers = transfers.length;
      const totalVolumeEur = transfers.reduce((sum, t) => sum + (t.sendEur || 0), 0);
      res.json({
        totalUsers,
        kycPending,
        kycApproved,
        activeSafes,
        totalTransfers,
        totalVolumeEur,
        operatorGas: await operatorGas().catch(() => null),
      });
    }),
  );

  /**
   * Close a transfer in MANUAL_REVIEW with an operator's decision. Moves no
   * money: the operator has already acted on chain or at the partner, and this
   * records the outcome, who decided it and why (store.resolveTransferReview).
   */
  router.post(
    "/admin/transfers/:id/resolve-review",
    wrap(async (req, res) => {
      if (!requireOperator(req, res)) return;
      const state = String(req.body?.state ?? "");
      if (!(REVIEW_RESOLUTION_STATES as readonly string[]).includes(state)) {
        return res.status(400).json({ error: `state must be one of ${REVIEW_RESOLUTION_STATES.join(", ")}` });
      }
      const note = typeof req.body?.note === "string" ? req.body.note.trim() : "";
      if (note.length < REVIEW_NOTE_MIN || note.length > REVIEW_NOTE_MAX) {
        return res.status(400).json({
          error: `a note of ${REVIEW_NOTE_MIN}-${REVIEW_NOTE_MAX} characters is required: what was checked and what was done`,
        });
      }
      const evidence = typeof req.body?.evidence === "string" ? req.body.evidence.trim() : "";
      if (evidence.length > REVIEW_EVIDENCE_MAX) {
        return res.status(400).json({ error: `evidence must be ${REVIEW_EVIDENCE_MAX} characters or fewer` });
      }
      const transfer = await store.findTransfer(String(req.params.id));
      if (!transfer) return res.status(404).json({ error: "transfer not found" });
      if (transfer.state !== "MANUAL_REVIEW" || transfer.reviewResolution) {
        return res.status(409).json({ error: NOT_IN_REVIEW });
      }
      let refund: { amountEur: number; movedEur: number } | undefined;
      if (state === "REFUNDED") {
        const movedEur = safeMovedEur(transfer);
        const amountEur = req.body?.amountEur;
        if (typeof amountEur !== "number" || !Number.isFinite(amountEur) || amountEur < 0 || amountEur > movedEur) {
          return res.status(400).json({
            error: `REFUNDED needs amountEur: the euros returned, from 0 up to the €${movedEur.toFixed(2)} that left the Safe`,
          });
        }
        if (!evidence) {
          return res.status(400).json({ error: "REFUNDED needs evidence: the refund tx hash or the partner's reference" });
        }
        refund = { amountEur: Math.round(amountEur * 100) / 100, movedEur };
      }
      // A redeem order Monerium holds but the transfer never recorded is
      // re-read from Monerium and attached first; the cited id alone is no
      // evidence (transfers/attach-redeem-order.ts).
      if (state === "PAID" && evidence && !matchesPayoutEvidence(transfer, evidence) && mayAttachRedeemOrder(transfer)) {
        const attached = await attachRedeemOrder(transfer.id, evidence);
        if (!attached.ok && attached.code === "NOT_CONNECTED") {
          return res.status(409).json({
            error: "Zold cannot read this account's Monerium orders: it has no Monerium connection, or Monerium refused it. Nothing was changed; the order can be attached once the user connects Monerium again.",
            code: "MONERIUM_NOT_CONNECTED",
          });
        }
        if (!attached.ok && attached.code === "READ_REFUSED") {
          return res.status(409).json({
            error: "Monerium refused this account's read of that order: the connection may lack access to orders, or the order is another account's. Nothing was changed; check the connection or the order id.",
            code: "MONERIUM_READ_REFUSED",
          });
        }
        if (!attached.ok && attached.code === "UNAVAILABLE") {
          return res.status(503).json({ error: "Monerium could not be read for that order, so nothing was changed. Try again." });
        }
        if (!attached.ok) {
          return res.status(409).json({ error: `that is not this transfer's processed Monerium redeem order: ${attached.reason}` });
        }
      }
      const result = await store.resolveTransferReview(String(req.params.id), {
        state: state as ReviewResolutionState,
        note,
        by: operatorLabel(req),
        ...(evidence ? { evidence } : {}),
        ...(refund ? { refund } : {}),
      });
      if (!result.ok) {
        if (result.code === "NOT_FOUND") return res.status(404).json({ error: "transfer not found" });
        if (result.code === "NO_PAYOUT_EVIDENCE") {
          return res.status(409).json({
            error:
              "PAID needs evidence the payout was carried out: the Monerium order id once Monerium reports it processed, the destination tx hash Bridge reported, or the anchor payment hash this transfer recorded. A placed order or a planned destination proves nothing",
          });
        }
        if (result.code === "EVIDENCE_ON_RECORD") {
          return res.status(409).json({
            error: `that tx hash is already on record (${result.recordedOn}), so it cannot be this refund: cite the refund's own tx hash, or the partner's reference`,
          });
        }
        return res.status(409).json({ error: NOT_IN_REVIEW });
      }
      res.json(await adminTransfer(result.transfer));
    }),
  );

  /** The last server errors by reference (http/error-log.ts), newest first,
   *  so a ref a user quotes leads straight to its stack. */
  router.get("/admin/errors", (req, res) => {
    if (!requireOperator(req, res)) return;
    res.json({ errors: recentServerErrors() });
  });

  /** Counts for the dashboard's first screen, plus the gas wallets. */
  router.get(
    "/admin/overview",
    wrap(async (req, res) => {
      if (!requireOperator(req, res)) return;
      res.json({
        ...(await overview()),
        operatorGas: await operatorGas().catch(() => null),
      });
    }),
  );

  /** Every open problem from every place one is recorded (admin/overview.ts). */
  router.get("/admin/issues", async (req, res) => {
    if (!requireOperator(req, res)) return;
    res.json({ issues: await issues() });
  });

  // The same allowlisted projection the app gets, plus where the account
  // stands. No token, secret or ciphertext is in either.
  const adminUser = async (u: Parameters<typeof publicUser>[0]) => ({
    ...(await publicUser(u)),
    onboarding: onboardingOf(u),
    recoveryEnrolment: recoveryEnrolment(u),
    companyMonerium: await companyMoneriumOf(u),
  });

  router.get(
    "/admin/users",
    wrap(async (req, res) => {
      if (!requireOperator(req, res)) return;
      res.json(await mapSeq(await store.list("users"), adminUser));
    }),
  );

  /** One account and everything that hangs off it. */
  router.get(
    "/admin/users/:id",
    wrap(async (req, res) => {
      if (!requireOperator(req, res)) return;
      const u = await store.findUser(String(req.params.id));
      if (!u) return res.status(404).json({ error: "user not found" });
      res.json({
        user: await adminUser(u),
        transactions: [
          ...(await mapSeq((await store.list("transfers")).filter((t) => t.userId === u.id), adminTransfer)),
          ...(await mapSeq((await store.list("cryptoDeposits")).filter((d) => d.userId === u.id), adminFunding)),
        ].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
        recoveries: (await store.recoveryRequestsForUser(u.id)).map((r) => ({
          id: r.id, mode: r.mode, status: r.status, requestedAt: r.requestedAt,
          reference: r.zoldenburg?.reference, finalizedAt: r.finalizedAt, canceledAt: r.canceledAt,
        })),
        memberships: await mapSeq((await store.list("members"))
          .filter((m) => m.userId === u.id), async (m) => ({ orgId: m.orgId, org: (await store.findOrganisation(m.orgId))?.name, role: m.role, status: m.status })),
        issues: (await issues()).filter((i) => i.userId === u.id),
        audit: await store.auditFor(u.id, 100),
      });
    }),
  );

  /**
   * Monerium for one account. Stored always; `?live=1` also asks Monerium now
   * on the account's own connection (admin/monerium.ts), stores nothing and
   * audits the read.
   */
  router.get(
    "/admin/users/:id/monerium",
    wrap(async (req, res) => {
      if (!requireOperator(req, res)) return;
      const u = await store.findUser(String(req.params.id));
      if (!u) return res.status(404).json({ error: "user not found" });
      res.json({
        stored: await storedMonerium(u),
        ...(req.query.live === "1" ? { live: await liveMonerium(u, operatorLabel(req)) } : {}),
      });
    }),
  );

  /** Monerium across the deployment; `?live=1` also checks the app's own
   *  credentials against Monerium. */
  router.get(
    "/admin/monerium",
    wrap(async (req, res) => {
      if (!requireOperator(req, res)) return;
      res.json(await moneriumOverview(req.query.live === "1"));
    }),
  );

  router.get(
    "/admin/transactions",
    wrap(async (req, res) => {
      if (!requireOperator(req, res)) return;
      // Paginated, newest first: one stolen operator session should not dump the
      // whole ops ledger in a single request.
      const asInt = (v: unknown, fallback: number) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.trunc(n) : fallback;
      };
      const limit = Math.min(500, Math.max(1, asInt(req.query.limit, 200)));
      const offset = Math.max(0, asInt(req.query.offset, 0));
      const entries = [
        ...(await mapSeq(await store.list("transfers"), adminTransfer)),
        ...(await mapSeq(await store.list("cryptoDeposits"), adminFunding)),
      ].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      res.json({
        total: entries.length,
        offset,
        transactions: entries.slice(offset, offset + limit),
      });
    }),
  );

  return router;
}
