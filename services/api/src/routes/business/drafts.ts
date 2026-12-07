/**
 * Draft payments: compose, edit, submit, review, execute.
 *
 * Four eyes: the reviewer may not be the drafter, whatever their role.
 * Any edit, with or without new lines, makes the editor the drafter.
 *
 * All-or-nothing at execution: every line is planned before anything is
 * created (wallet destinations, gated currencies, sub-fee and over-cap amounts
 * all refuse up front), and the balance is checked as a total, because N lines
 * that each fit can still overdraw together.
 *
 * INVALID_DATA: a draft whose payee changed after it was saved is held, not
 * retargeted. The fingerprint is recomputed at review and again at execution,
 * because an address-book edit can land between approval and execution.
 */
import express from "express";
import { bankLineProblem, rateDriftBps, walletLineProblem } from "../../domain/invoices.js";
import { midRates } from "../../rates.js";
import { randomUUID } from "node:crypto";
import { store } from "../../store.js";
import { FX, HARNESS, railFeeEur } from "../../config.js";
import { sharedNonceRunProblem } from "../../wallet/passkey-safe-plan.js";
import { createQuote, roundEur } from "../../fx.js";
import { MONERIUM_NOT_CONNECTED, moneriumLiveFor } from "../../adapters/monerium-connection.js";
import { accountBalances } from "../../chain.js";
import { CURRENCY_REGISTRY, accountIsSpendable } from "../../domain/accounts.js";
import { canReviewDraft, roleCan } from "../../domain/roles.js";
import { auditProfileCheck, checkBackingProfile } from "../../adapters/monerium-profile.js";
import {
  CSV_MAX_BYTES,
  activity,
  assertOneLinePerInvoice,
  assertTransition,
  currentFingerprint,
  importCsv,
  isCancellable,
  isEditable,
  totalsByAsset,
  validateLine,
} from "../../domain/drafts.js";
import { paymentReference } from "../../domain/invoices.js";
import type { DraftPayment, DraftState } from "../../domain/types.js";
import { requireCapability, requirePermission, type OrgContext } from "../org-context.js";
import { paymentReviewRequired } from "../../domain/payment-review.js";
import { LIMITS } from "../../domain/plans.js";
import {
  badRequest, type TransferFactory,
} from "./shared.js";
import {
  contactsById, reconcileDrift, releaseInvoicesOf, withExecutionState,
} from "./state.js";
import { CEILINGS, ceilingRefusal } from "../../domain/ceilings.js";
import { knownError } from "../../http/known-errors.js";
import { redactedMessage } from "../../http/log-cause.js";
import { wrap } from "../util.js";
import { requireCapability as requireUserCapability } from "../../http/guards.js";
import { createCompanyCryptoSendPreparer, createCryptoSendPreparer, type CryptoSendInput } from "../crypto-sends.js";
import { CHAIN_ID, cryptoSendEnabled, orgPayoutsEnabled } from "../../config.js";
import type { User } from "../../store.js";
import type { Account } from "../../domain/types.js";
import { orgEntity } from "../../domain/org-entity.js";
import { publicSafeOp } from "./safe-ops.js";
import { mapSeq } from "../../seq.js";
import { sliceChars } from "../../store/text.js";

/** A conditional draft write found the draft moved on since it was read. */
const DRAFT_CHANGED = { error: "This draft changed while this request was being handled. Nothing was written; look at it again." };

export type CryptoSendPreparer = ReturnType<typeof createCryptoSendPreparer>;
export type CompanyCryptoSendPreparer = ReturnType<typeof createCompanyCryptoSendPreparer>;

/** Resolving the org and the caller's role for a request — injected so this
 *  module cannot acquire its own way of deciding who is calling. */
export interface OrgRoutes {
  ctxOf: (req: express.Request, res: express.Response) => Promise<OrgContext | undefined>;
}

/** Reads an account's EUR balance. The chain read in production; a suite
 *  that mounts this router without a chain passes its own. */
export type BalanceReader = (address: `0x${string}`) => Promise<{ safeBalanceEur: number }>;

/**
 * Why a run with a wallet line can never be sent, or undefined. Checked at
 * submit and at execution, so a run is not approved only to be refused.
 */
/** A line's invoiceId arrived in a request body: only this org's invoice counts. */
const invoiceOf = async (orgId: string, invoiceId: string) => {
  const found = await store.findInvoice(invoiceId);
  return found?.orgId === orgId ? found : undefined;
};

/**
 * A line names an invoice only when this run is that invoice's payment: Pay
 * on the invoice (invoices.ts startInvoicePayment) set it PAYING for this
 * draft. Otherwise the invoice's number would ride a payment the invoice never
 * learns of, and it could be paid a second time. A new draft pays none yet.
 * An id the stored draft already names passes, so a draft saved before this
 * rule can still be edited; execute and the bank-run reference ignore it.
 */
async function strayInvoiceLine(orgId: string, draftId: string | undefined, lines: { invoiceId?: string }[], named: ReadonlySet<string> = new Set()): Promise<boolean> {
  for (const l of lines) {
    if (!l.invoiceId || named.has(l.invoiceId)) continue;
    const inv = await invoiceOf(orgId, l.invoiceId);
    if (!draftId || inv?.state !== "PAYING" || inv.payment?.draftId !== draftId) return true;
  }
  return false;
}
const STRAY_INVOICE = { error: "A line can only pay an invoice from Pay on that invoice, under Invoices. Nothing was saved.", code: "INVOICE_NOT_THIS_RUN" };

export async function walletRunProblem(draft: DraftPayment): Promise<string | undefined> {
  if (!draft.lines.some((l) => l.destination.kind === "wallet")) return undefined;
  const [line] = draft.lines;
  const d = line.destination;
  const contact = line.contactId ? (await store.findContact(line.contactId)) : undefined;
  return draft.lines.length !== 1 ? "A run that pays a wallet has exactly one line: two payments from one Safe cannot be signed at once."
    : d.kind !== "wallet" || !d.address || !contact || contact.orgId !== draft.orgId ? "A wallet payment goes to a saved contact's wallet address."
      : d.chainId !== CHAIN_ID ? `That wallet is on network ${d.chainId}; this account pays on network ${CHAIN_ID}.`
        : !["EURE", "USDC"].includes(line.asset.toUpperCase()) ? "A wallet payment sends EURe or USDC."
          : line.invoiceId ? walletLineProblem(await invoiceOf(draft.orgId, line.invoiceId), draft.id, line)
            : undefined;
}

/**
 * Why a bank run from this account can never be sent as one run, or
 * undefined: sharedNonceRunProblem for the member whose account pays.
 * Checked at save and at submit, so a run is not approved only to be refused
 * (execution asks again with the signer it has read). The harness chain
 * prepares no Safe operation (transfers/build.ts), so nothing is refused there.
 */
async function bankRunProblem(source: DraftPayment["source"], lines: number): Promise<string | undefined> {
  if (HARNESS.enabled || source.kind !== "account") return undefined;
  const backer = (await store.findAccount(source.accountId))?.backingUserId;
  const user = backer ? await store.findUser(backer) : undefined;
  return (user && sharedNonceRunProblem(user, lines, railFeeEur("sepa"))) || undefined;
}

export function createDraftRoutes(
  deps: OrgRoutes,
  buildTransferFromQuote: TransferFactory,
  readBalances: BalanceReader = accountBalances,
  prepareCryptoSend: CryptoSendPreparer = createCryptoSendPreparer({}),
  prepareCompanySend: CompanyCryptoSendPreparer = createCompanyCryptoSendPreparer({}),
): express.Router {
  const { ctxOf } = deps;
  const r = express.Router();

  r.get("/:orgId/drafts", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "drafts.read")) return;
    const drafts = await store.draftsOf(ctx.org.id);
    res.json({
      drafts: await mapSeq(drafts, async (d) => ({ ...(await withExecutionState(d)), totals: totalsByAsset(d) })),
    });
  });

  r.post("/:orgId/drafts", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "drafts.create")) return;
      // Counted by the state reads show (withExecutionState, which writes
      // nothing), though the row still says EXECUTING: a run is EXECUTED once
      // every line is PAID, and FAILED once any line is FAILED, REFUNDED,
      // MANUAL_REVIEW or past its signing deadline, even while its other lines
      // are still live. This is a resource cap, not a money guard.
      const open = (await mapSeq(await store.draftsOf(ctx.org.id), withExecutionState)).filter((d) => !["EXECUTED", "FAILED", "REJECTED", "CANCELLED"].includes(d.state)).length;
      if (open >= CEILINGS.openDraftsPerOrg) {
        return res.status(409).json(ceilingRefusal("payment runs not yet executed", CEILINGS.openDraftsPerOrg));
      }
      if (!Array.isArray(req.body?.lines) || req.body.lines.length > CEILINGS.linesPerDraft) {
        return res.status(400).json({ error: `A draft needs a list of lines, at most ${CEILINGS.linesPerDraft}.` });
      }

      // The funding source is resolved INSIDE this org and stored as an id only:
      // an account or wallet id from another org must not be accepted, and the
      // body must not be spread into the row.
      const raw = req.body?.source;
      const source: DraftPayment["source"] | undefined =
        raw?.kind === "account" && (await store.accountsOf(ctx.org.id)).some((a) => a.id === String(raw.accountId))
          ? { kind: "account", accountId: String(raw.accountId) }
          : raw?.kind === "wallet" && (await store.importedWalletsOf(ctx.org.id)).some((w) => w.id === String(raw.walletId))
            ? { kind: "wallet", walletId: String(raw.walletId) }
            : undefined;
      if (!source) {
        return res
          .status(400)
          .json({ error: "A draft needs a funding source: an account or an imported wallet of this organisation." });
      }

      try {
        const contacts = await contactsById(ctx.org.id);
        const lines = (req.body?.lines ?? []).map((l: Record<string, unknown>) => ({
          id: `dl_${randomUUID()}`,
          ...validateLine(l, typeof l?.contactId === "string" ? contacts.get(l.contactId) : undefined),
        }));
        if (!lines.length) return res.status(400).json({ error: "A draft needs at least one line." });
        assertOneLinePerInvoice(lines);
        if (await strayInvoiceLine(ctx.org.id, undefined, lines)) return res.status(422).json(STRAY_INVOICE);
        const runProblem = await bankRunProblem(source, lines.length);
        if (runProblem) return res.status(422).json({ error: `${runProblem} Nothing was saved.`, code: "ONE_PAYEE_PER_RUN" });

        const now = new Date().toISOString();
        const draft = await store.addDraft({
          id: `dft_${randomUUID()}`,
          orgId: ctx.org.id,
          source,
          state: "DRAFT",
          lines,
          createdByMemberId: ctx.member.id,
          activity: [activity(ctx.member.id, "created")],
          createdAt: now,
          updatedAt: now,
        });
        res.status(201).json({ draft, totals: totalsByAsset(draft) });
      } catch (err) {
        if (badRequest(res, err)) return;
        throw err;
      }
    });
  });

  r.patch("/:orgId/drafts/:draftId", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "drafts.create")) return;
      const draft = await store.findDraft(String(req.params.draftId));
      if (!draft || draft.orgId !== ctx.org.id) {
        return res.status(404).json({ error: "no such draft" });
      }
      if (!isEditable(draft.state)) {
        return res.status(409).json({
          error: {
            EXECUTING: "This payment run is being sent, so it can no longer be edited.",
            EXECUTED: "This payment run was sent, so it can no longer be edited.",
            FAILED: "This payment run failed while it was being sent. Start a new payment run instead of editing it.",
            CANCELLED: "This payment run was cancelled. Start a new payment run instead.",
          }[draft.state as "EXECUTING" | "EXECUTED" | "FAILED" | "CANCELLED"] ?? `A draft in ${draft.state} cannot be edited.`,
        });
      }
      try {
        const contacts = await contactsById(ctx.org.id);
        const replaced = Array.isArray(req.body?.lines);
        if (replaced && req.body.lines.length > CEILINGS.linesPerDraft) {
          return res.status(400).json({ error: `A draft is limited to ${CEILINGS.linesPerDraft} lines.` });
        }
        const lines = (replaced ? req.body.lines : draft.lines).map((l: Record<string, unknown>) => ({
          id: typeof l?.id === "string" ? l.id : `dl_${randomUUID()}`,
          ...validateLine(l, typeof l?.contactId === "string" ? contacts.get(l.contactId) : undefined),
        }));
        assertOneLinePerInvoice(lines);
        const named = new Set(draft.lines.flatMap((l) => (l.invoiceId ? [l.invoiceId] : [])));
        if (await strayInvoiceLine(ctx.org.id, draft.id, lines, named)) return res.status(422).json(STRAY_INVOICE);
        // Written only over the row this edit read: an execute claim, a cancel
        // or another edit landing meanwhile refuses it.
        const updated = await store.updateDraftFrom(draft.id, {
          lines,
          // Re-pointing the lines is exactly how INVALID_DATA is resolved.
          state: "DRAFT",
          invalidLineIds: undefined,
          // Whoever edits authored what is now in it, so they become the drafter
          // four-eyes measures against. That holds without `lines` too: every
          // line is re-read from the address book above, so an empty edit is how
          // a changed IBAN gets stamped into the draft. Without this, B could
          // point A's payee at B's own IBAN, edit, and then review it.
          createdByMemberId: ctx.member.id,
          reviewedByMemberId: undefined,
          reviewedAt: undefined,
          rejectedReason: undefined,
        }, {
          from: [draft.state],
          expectedUpdatedAt: draft.updatedAt,
          activity: activity(ctx.member.id, "edited", ["PENDING_REVIEW", "REVIEWED"].includes(draft.state) ? `was ${draft.state}; review starts again` : undefined),
        });
        if (!updated) return res.status(409).json(DRAFT_CHANGED);
        // An invoice this run no longer names waits for payment again.
        await releaseInvoicesOf(draft.id, new Set(lines.flatMap((l: { invoiceId?: string }) => (l.invoiceId ? [l.invoiceId] : []))));
        res.json({ draft: updated, totals: totalsByAsset(updated) });
      } catch (err) {
        if (badRequest(res, err)) return;
        throw err;
      }
    });
  });

  /** Submit for review. Drift is checked here and again at execution. */
  r.post("/:orgId/drafts/:draftId/submit", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      if (!requirePermission(ctx, res, "drafts.create")) return;
      // Submitting is possible wherever review is: a business org, or one whose
      // policy requires it.
      if (!paymentReviewRequired(ctx.org) && !requireCapability(ctx, res, "transfers.approvals")) return;

      const draft = await store.findDraft(String(req.params.draftId));
      if (!draft || draft.orgId !== ctx.org.id) {
        return res.status(404).json({ error: "no such draft" });
      }
      const checked = await reconcileDrift(draft);
      if (checked.state === "INVALID_DATA") {
        return res.status(409).json({
          error:
            "Some recipients changed since this draft was saved. Re-point those lines before submitting.",
          draft: checked,
        });
      }
      const walletProblem = await walletRunProblem(checked);
      if (walletProblem) {
        return res.status(422).json({ error: `${walletProblem} Fix the line, then submit.`, problems: [{ lineId: checked.lines[0].id, reason: walletProblem }] });
      }
      const runProblem = await bankRunProblem(checked.source, checked.lines.length);
      if (runProblem) return res.status(422).json({ error: runProblem, code: "ONE_PAYEE_PER_RUN" });
      try {
        assertTransition(checked.state, "PENDING_REVIEW");
        const submitted = await store.updateDraftFrom(draft.id, { state: "PENDING_REVIEW" }, {
          from: [checked.state],
          expectedUpdatedAt: checked.updatedAt,
          activity: activity(ctx.member.id, "submitted_for_review"),
        });
        if (!submitted) return res.status(409).json(DRAFT_CHANGED);
        res.json({ draft: submitted });
      } catch (err) {
        if (badRequest(res, err)) return;
        throw err;
      }
    });
  });

  /**
   * Review. Four eyes: the reviewer may not be the drafter, whatever the role —
   * otherwise review is a button the same person presses twice.
   */
  r.post("/:orgId/drafts/:draftId/review", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      // No capability check: a draft waiting for review was put there when review
      // applied, and it stays reviewable after review is turned off. The state
      // machine only lets PENDING_REVIEW be reviewed.

      const draft = await store.findDraft(String(req.params.draftId));
      if (!draft || draft.orgId !== ctx.org.id) {
        return res.status(404).json({ error: "no such draft" });
      }
      // Compared as people, not member rows: someone deactivated and re-invited
      // holds a new row. A drafter that resolves to no user counts as the reviewer.
      const drafterUserId = (await store.findMember(draft.createdByMemberId))?.userId ?? ctx.userId;
      const verdict = canReviewDraft(ctx.member.role, ctx.userId, drafterUserId);
      if (!verdict.allowed) return res.status(403).json({ error: verdict.reason });

      const approve = req.body?.approve !== false;
      try {
        if (!approve) {
          assertTransition(draft.state, "REJECTED");
          // Four eyes on the row as written: an edit that made this reviewer
          // the drafter, or any write since the check, refuses the review.
          const rejected = await store.updateDraftFrom(draft.id, {
            state: "REJECTED",
            rejectedReason: String(req.body?.reason ?? "").trim() || undefined,
            reviewedByMemberId: ctx.member.id,
            reviewedAt: new Date().toISOString(),
          }, { from: [draft.state], expectedUpdatedAt: draft.updatedAt, drafter: draft.createdByMemberId, activity: activity(ctx.member.id, "rejected", req.body?.reason) });
          if (!rejected) return res.status(409).json(DRAFT_CHANGED);
          return res.json({ draft: rejected });
        }
        const checked = await reconcileDrift(draft);
        if (checked.state === "INVALID_DATA") {
          return res.status(409).json({
            error: "Some recipients changed since this draft was submitted.",
            draft: checked,
          });
        }
        assertTransition(checked.state, "REVIEWED");
        const reviewed = await store.updateDraftFrom(draft.id, {
          state: "REVIEWED",
          reviewedByMemberId: ctx.member.id,
          reviewedAt: new Date().toISOString(),
        }, { from: [checked.state], expectedUpdatedAt: checked.updatedAt, drafter: draft.createdByMemberId, activity: activity(ctx.member.id, "reviewed") });
        if (!reviewed) return res.status(409).json(DRAFT_CHANGED);
        res.json({ draft: reviewed });
      } catch (err) {
        if (badRequest(res, err)) return;
        throw err;
      }
    });
  });

  /**
   * Cancel a draft that has not started sending. A draft is a proposal, so
   * whoever may propose payments, or review them, may withdraw one; the row
   * is kept as CANCELLED, never deleted, and any invoice it was paying goes
   * back to waiting for payment. Once execution starts, transfers may exist
   * and nothing here can withdraw them.
   */
  r.post("/:orgId/drafts/:draftId/cancel", async (req, res) => {
    return store.tx(async () => {
      const ctx = await ctxOf(req, res);
      if (!ctx) return;
      const draft = await store.findDraft(String(req.params.draftId));
      if (!draft || draft.orgId !== ctx.org.id) {
        return res.status(404).json({ error: "no such draft" });
      }
      if (!roleCan(ctx.member.role, "drafts.create") && !roleCan(ctx.member.role, "drafts.review")) {
        return res.status(403).json({ error: "Your role cannot propose or review payments, so it cannot cancel one." });
      }
      if (!isCancellable(draft.state)) {
        return res.status(409).json({
          error: draft.state === "CANCELLED"
            ? "This draft is already cancelled."
            : `A draft in ${draft.state} cannot be cancelled: sending has started.`,
        });
      }
      const reason = String(req.body?.reason ?? "").trim().slice(0, 300) || undefined;
      // Never over a claim to execute that landed after the check above.
      const cancelled = await store.updateDraftFrom(draft.id, { state: "CANCELLED" }, {
        from: [draft.state],
        expectedUpdatedAt: draft.updatedAt,
        activity: activity(ctx.member.id, "cancelled", reason),
      });
      if (!cancelled) return res.status(409).json(DRAFT_CHANGED);
      await releaseInvoicesOf(draft.id);
      res.json({ draft: cancelled });
    });
  });

  /**
   * A run that pays a wallet is one crypto send: EURe or USDC from the Safe
   * behind the account, to the contact's saved address, through the same
   * checks as a personal crypto send (createCryptoSendPreparer). One line,
   * because two operations prepared from one Safe share a nonce, so only the
   * first could land. The member whose Safe it is signs it at
   * /crypto-sends/:id/authorize, which re-checks the payee once more.
   *
   * A company's run leaves from its org Safe instead: the caller queues one
   * op (createCompanyCryptoSendPreparer) and signs nothing; the owners sign it
   * at /orgs/:orgId/safe-ops, which re-checks the payee before each signature.
   */
  async function walletRun(ctx: OrgContext, res: express.Response, draft: DraftPayment, payer: { user: User } | { account: Account }) {
    if (!cryptoSendEnabled()) {
      return res.status(503).json({ error: "Sending to a crypto wallet is not open on this deployment.", code: "CRYPTO_SEND_OFF" });
    }
    if (!requireCapability(ctx, res, "transfers.drafts")) return;
    if ("user" in payer && !(await requireUserCapability(payer.user, "onchain_balance", res))) return;
    const [line] = draft.lines;
    const d = line.destination;
    const problem = await walletRunProblem(draft);
    if (problem || !d.address) {
      return res.status(422).json({ error: `${problem} Nothing was created.`, problems: [{ lineId: line.id, reason: problem }] });
    }
    // A USDC amount fixed at Pay binds only while the mid stays near it: a
    // run that waited in review is re-priced by cancelling and paying again.
    const payAs = line.invoiceId ? (await store.findInvoice(line.invoiceId))?.payment?.payAs : undefined;
    if (payAs) {
      const live = await midRates().then((r) => r.eur.USD).catch((err) => {
        console.error(`draft execute: no EUR/USD rate for ${draft.id}: ${(err as Error)?.message ?? "error"}`);
        return undefined;
      });
      if (!live) return res.status(503).json({ error: "No live EUR/USD rate to check this run's USDC amount against. Nothing was created; try again shortly.", code: "NO_RATE" });
      const drift = rateDriftBps(live, payAs.usdPerEur);
      if (drift > FX.QUOTE_BINDING_BPS) {
        return res.status(409).json({ code: "INVOICE_RATE_MOVED", error: `The EUR/USD rate has moved ${drift} bps since Pay fixed ${payAs.amount} USDC (the limit is ${FX.QUOTE_BINDING_BPS}). Cancel this run and press Pay on the invoice again. Nothing was created.` });
      }
    }
    const reviewRequired = paymentReviewRequired(ctx.org);
    const claimable: DraftState[] = reviewRequired ? ["REVIEWED"] : ["DRAFT", "REVIEWED"];
    if (!claimable.includes(draft.state)) {
      return res.status(409).json({ error: reviewRequired
        ? `This draft is ${draft.state}. This organisation requires a second person to review a payment before it can be sent.`
        : `This draft is ${draft.state} and cannot be sent from that state.` });
    }
    const plannedAt = draft.updatedAt;
    const input: CryptoSendInput = { token: line.asset, amount: line.amount, to: d.address, confirmedAddress: d.address, draftId: draft.id };
    const prepared = "user" in payer
      ? await prepareCryptoSend(payer.user, input)
      : await prepareCompanySend({ org: ctx.org, member: ctx.member, userId: ctx.userId, account: payer.account, input });
    if (!prepared.ok) return res.status(prepared.status).json(prepared.body);
    const { send } = prepared;
    const op = "op" in prepared ? prepared.op : undefined;
    // A company send fails with its op (liveCryptoSend); nobody signs it after.
    const drop = async (why: string) => {
      return store.tx(async () => {
        if (op) await store.endPendingSafeOp(op.id, { state: "INVALIDATED", reason: why });
        else {
          await store.updateCryptoSendFrom(send.id, ["CREATED"], { state: "FAILED", error: why });
          await store.dropPendingExecution("cryptoSend", send.id);
        }
      });
    };
    // The checks above awaited the chain: an address-book edit may have landed.
    const now = await reconcileDrift((await store.findDraft(draft.id)) ?? draft);
    if (now.state === "INVALID_DATA") {
      await drop("the payee changed before the send");
      return res.status(409).json({ error: "Some recipients changed since this draft was approved. It has been held.", draft: now });
    }
    const claimed = await store.claimDraftExecution(draft.id, claimable, plannedAt);
    if (!claimed) {
      await drop("the payment run changed before the send");
      return res.status(409).json({ error: "This draft changed while it was being prepared. Nothing was sent; check it and send again." });
    }
    const found = line.invoiceId ? (await store.findInvoice(line.invoiceId)) : undefined;
    if (found && found.orgId === ctx.org.id && found.state === "PAYING" && found.payment?.draftId === claimed.id) {
      await store.updateInvoice(found.id, { payment: { ...found.payment, cryptoSendId: send.id } });
    }
    const updated = await store.appendDraftActivity(claimed.id, activity(ctx.member.id, "executing", op
      ? "1 crypto send queued, waiting for the owners to sign."
      : "1 crypto send created, awaiting a passkey signature."), { cryptoSendIds: [send.id] });
    if (op) {
      return res.status(201).json({
        draft: updated,
        cryptoSends: [{
          lineId: line.id,
          cryptoSendId: send.id,
          recipient: d.displayName,
          to: send.to,
          token: send.token,
          amount: send.amount,
          deadline: send.deadline,
          state: "CREATED",
          safeOpId: op.id,
        }],
        safeOp: await publicSafeOp(op),
        note: "1 crypto send queued. It is waiting for the owners to sign it in the company's queue. Nothing has moved yet.",
      });
    }
    res.status(201).json({
      draft: updated,
      cryptoSends: [{
        lineId: line.id,
        cryptoSendId: send.id,
        recipient: d.displayName,
        to: send.to,
        token: send.token,
        amount: send.amount,
        deadline: send.deadline,
        safeExecution: "safeExecution" in prepared ? prepared.safeExecution : undefined,
        submitTo: `/api/crypto-sends/${send.id}/authorize`,
      }],
      note: "1 crypto send created. It needs a passkey signature — sign it and POST the assertion to submitTo. Nothing has moved yet.",
    });
  }

  /**
   * Execute a reviewed draft: one transfer per line, each needing its own
   * device signature.
   *
   * No money moves here. This endpoint creates transfers and returns the
   * authorizations the device must sign; an unsigned transfer cannot debit
   * anything, which is what makes the partial-failure path below safe.
   *
   * The claim is synchronous, like the transfer authorization claim, so two
   * parallel submissions of one draft cannot both pass the state check. Drift
   * is re-checked just before, since an address-book edit can land between
   * approval and execution.
   */
  r.post("/:orgId/drafts/:draftId/execute", wrap(async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    // Queue, not sign: on a company org a payer starts the run and an owner
    // signs it. Elsewhere the payer's own Safe pays and the table gives both.
    if (!requirePermission(ctx, res, "transfers.queue")) return;

    const draft = await store.findDraft(String(req.params.draftId));
    if (!draft || draft.orgId !== ctx.org.id) {
      return res.status(404).json({ error: "no such draft" });
    }
    // A run that is sending is answered as it reads, never re-planned.
    if (draft.state === "EXECUTING") {
      const shown = await withExecutionState(draft);
      return res.status(409).json({
        error: shown.state === "FAILED"
          ? "This payment run failed. Nothing more can be sent from it: create a new payment."
          : shown.state === "EXECUTED" ? "This payment run was sent." : "This payment run is being sent.",
      });
    }
    let checked = await reconcileDrift(draft);
    const heldForDrift = () =>
      res.status(409).json({
        error: "Some recipients changed since this draft was approved. It has been held.",
        draft: checked,
      });
    if (checked.state === "INVALID_DATA") return heldForDrift();

    // An imported wallet is read-only: we build the transactions and its
    // owner signs them. The response says so explicitly.
    if (checked.source.kind === "wallet") {
      const walletId = checked.source.walletId;
      const wallet = (await store.importedWalletsOf(ctx.org.id)).find((w) => w.id === walletId);
      return res.status(200).json({
        unsigned: true,
        wallet: wallet
          ? { address: wallet.address, chainId: wallet.chainId, kind: wallet.kind }
          : null,
        lines: checked.lines,
        note:
          "This wallet was imported read-only — we hold no key for it. Sign these transactions in your own wallet; nothing has been submitted.",
      });
    }

    // ── Funding identity ──────────────────────────────────────────────────
    const account = await store.findAccount(checked.source.accountId);
    if (!account || account.orgId !== ctx.org.id) {
      return res.status(404).json({ error: "This draft's funding account no longer exists." });
    }
    // A company's wallet run pays from its org Safe: it needs the Safe, not a
    // backer, an IBAN or a Monerium profile (createCompanyCryptoSendPreparer
    // refuses an org Safe that is not set up). A company's bank run is
    // signed line by line by an owner (org-monerium-bank-runs.ts).
    if (orgEntity(ctx.org) === "company" && checked.lines.some((l) => l.destination.kind === "wallet")) {
      return walletRun(ctx, res, checked, { account });
    }
    const spendable = accountIsSpendable(account, ctx.org);
    if (!spendable.ok) return res.status(409).json({ error: spendable.reason });
    // A company's IBAN is on its own Safe, which only its owners sign: a bank
    // run is one Monerium redeem per line, each signed by an owner's passkey
    // (org-monerium-bank-runs.ts). Nothing is created here; the answer says
    // where the owner starts it.
    if (orgEntity(ctx.org) === "company") {
      // Said before any dialog opens: with payouts off there is nothing to sign.
      if (!orgPayoutsEnabled()) {
        return res.status(409).json({ code: "ORG_PAYOUTS_OFF", error: "Bank payments from a company’s IBAN are switched off on this deployment. Nothing was sent." });
      }
      return res.status(409).json({
        code: "COMPANY_BANK_RUN_SIGN",
        error: "A company’s bank payments are signed by an owner with their passkey, one signature per line. Nothing was sent.",
        startTo: `/api/orgs/${ctx.org.id}/drafts/${checked.id}/bank-run/start`,
      });
    }
    if (!account.backingUserId) {
      return res.status(409).json({
        error:
          "No IBAN is connected to this account yet, so nothing can be sent from it. Connect one on the Accounts screen first.",
      });
    }
    // Spending authority is a device key in one person's browser. A `payer` on
    // the org cannot sign for somebody else's key, and there is no server-side
    // authority to fall back on, so say that rather than failing later at
    // /authorize with something that reads like a bug.
    if (ctx.userId !== account.backingUserId) {
      return res.status(403).json({
        error:
          "Only the person holding this account's device key can authorise its payments. Your role permits sending, but the signature has to come from that device.",
      });
    }
    const user = await store.findUser(account.backingUserId);
    if (!user) {
      return res.status(409).json({ error: "This account's funding identity is missing." });
    }

    // ── Whose IBAN, re-read now ───────────────────────────────────────────
    // Before any quote or fee: the profile recorded at adoption must still be
    // the one connected, still the kind this org needs, and still approved.
    // Monerium not answering refuses (503) — nothing is created.
    if (ctx.org.type === "business" || account.moneriumProfile) {
      if (!account.moneriumProfile) {
        return res.status(409).json({
          code: "MONERIUM_PROFILE_UNVERIFIED",
          error:
            "We have not yet confirmed that this account's IBAN belongs to a company profile at Monerium. Check the account again on the Accounts screen, then send.",
        });
      }
      const profile = await checkBackingProfile(ctx.org, user, account.moneriumProfile.id);
      await auditProfileCheck("execute", { orgId: ctx.org.id, accountId: account.id }, user.id, profile, ctx.userId);
      if (!profile.ok) {
        return res.status(profile.status).json({ code: profile.code, error: profile.error });
      }
    }

    // ── A run that pays a wallet: one crypto send from the backing Safe ───
    if (checked.lines.some((l) => l.destination.kind === "wallet")) {
      return walletRun(ctx, res, checked, { user });
    }

    // ── Plan every line BEFORE creating anything ──────────────────────────
    // A half-created batch consumes quotes and leaves transfers nobody asked
    // for, so every line is checked first and the whole draft is refused if any
    // one of them cannot be paid.
    //
    // The address book is checked here, and each bank account read below is
    // checked again against the line's fingerprint: an edit that lands between
    // the two (every await is a gap on Postgres) must not plan an IBAN nobody
    // approved. Later awaits use the copies planned here.
    checked = await reconcileDrift((await store.findDraft(checked.id)) ?? checked);
    if (checked.state === "INVALID_DATA") return heldForDrift();
    // The row is live and written in place, so this is copied now: the claim
    // below compares against the draft as it was when it was planned.
    const plannedAt = checked.updatedAt;
    const plans: { lineId: string; iban: string; name: string; sendEur: number; invoiceId?: string }[] = [];
    const problems: { lineId: string; reason: string }[] = [];
    // Create and edit refuse a second line on one invoice
    // (assertOneLinePerInvoice); a row stored before that check is refused
    // here, or its lines would overwrite each other's invoice payment.
    const invoiced = new Set<string>();

    for (const line of checked.lines) {
      const d = line.destination;
      if (d.kind === "wallet") continue; // a wallet run returned above
      if (line.invoiceId) {
        if (invoiced.has(line.invoiceId)) {
          problems.push({ lineId: line.id, reason: "This line pays the same invoice as an earlier line. Pay an invoice in one line." });
          continue;
        }
        invoiced.add(line.invoiceId);
      }
      const contact = line.contactId ? (await store.findContact(line.contactId)) : undefined;
      const bank = contact?.bankAccounts.find((b) => b.id === d.bankAccountId);
      if (!bank) {
        problems.push({ lineId: line.id, reason: "The saved bank account is gone." });
        continue;
      }
      if (d.fingerprint && currentFingerprint(line, contact!) !== d.fingerprint) {
        problems.push({ lineId: line.id, reason: "This recipient changed after the draft was approved." });
        continue;
      }
      if (bank.currency !== "EUR" || !bank.iban) {
        const def = CURRENCY_REGISTRY[bank.currency];
        problems.push({
          lineId: line.id,
          reason: `${def?.name ?? bank.currency} payouts are not open: ${def?.needs ?? "no rail"}`,
        });
        continue;
      }
      // A linked invoice follows this transfer to PAID, and a sent-back run
      // is editable: an edited amount or account must not close it.
      const linked = line.invoiceId ? (await invoiceOf(checked.orgId, line.invoiceId)) : undefined;
      const invoiceProblem = linked?.state === "PAYING" && linked.payment?.draftId === checked.id ? bankLineProblem(linked, line, bank.iban) : undefined;
      if (invoiceProblem) {
        problems.push({ lineId: line.id, reason: invoiceProblem });
        continue;
      }
      const sendEur = roundEur(Number(line.amount));
      // createQuote refuses these too, but refusing here keeps the whole batch
      // atomic instead of failing halfway through.
      const sepaFee = railFeeEur("sepa");
      if (!(sendEur > sepaFee)) {
        problems.push({
          lineId: line.id,
          reason: sepaFee > 0
            ? `€${sendEur.toFixed(2)} does not exceed the €${sepaFee} fee, so nothing would arrive.`
            : `€${sendEur.toFixed(2)} is not a positive amount.`,
        });
        continue;
      }
      if (sendEur > FX.DAILY_CAP_EUR) {
        problems.push({
          lineId: line.id,
          reason: `€${line.amount} is over the €${FX.DAILY_CAP_EUR} daily cap.`,
        });
        continue;
      }
      plans.push({ lineId: line.id, iban: bank.iban, name: bank.holderName, sendEur, invoiceId: line.invoiceId });
    }

    if (problems.length) {
      return res.status(422).json({
        // The screen shows only this text: one refusal is said in its own words.
        error: problems.length === 1 ? `${problems[0].reason} Nothing was created.`
          : `${problems.length} of ${checked.lines.length} line(s) cannot be paid. Nothing was created.`,
        problems,
      });
    }

    // Several lines with a fee would each be a Safe operation at the same
    // nonce: refused whole, before the draft is claimed or a transfer built.
    // The harness chain prepares no Safe operation (transfers/build.ts).
    const nonceProblem = HARNESS.enabled ? null : sharedNonceRunProblem(user, plans.length, railFeeEur("sepa"));
    if (nonceProblem) return res.status(422).json({ error: `${nonceProblem} Nothing was created.`, code: "ONE_PAYEE_PER_RUN" });

    // Each line is its own transfer and therefore its own fixed fee. Checked
    // against the balance as a TOTAL: the per-transfer check inside
    // buildTransferFromQuote sees the full balance every time, so N lines that
    // each fit individually can still overdraw together.
    const totalEur = plans.reduce((s, p) => s + p.sendEur, 0);
    try {
      const balances = await readBalances(user.address);
      if (balances.safeBalanceEur < totalEur) {
        return res.status(400).json({
          error: `This draft sends €${totalEur.toFixed(2)} in total but the account holds €${balances.safeBalanceEur.toFixed(2)}.`,
          totalEur,
          availableEur: balances.safeBalanceEur,
        });
      }
    } catch (err) {
      return res.status(502).json({
        error: `Could not read the account balance, so the batch was not started: ${redactedMessage(err)}`,
      });
    }

    // ── Claim, then create ────────────────────────────────────────────────
    // Which states may be sent from is the org's review policy: an org that
    // requires review sends only REVIEWED drafts. One without review has no
    // review step, so it sends from DRAFT. A draft waiting for review is never sent until it is
    // reviewed, even if review has since been turned off.
    const reviewRequired = paymentReviewRequired(ctx.org);
    const claimable: DraftState[] = reviewRequired ? ["REVIEWED"] : ["DRAFT", "REVIEWED"];
    const notClaimable = (state: DraftState) => ({
      error: reviewRequired
        ? `This draft is ${state}. This organisation requires a second person to review a payment before it can be sent.`
        : state === "PENDING_REVIEW"
          ? "This draft is waiting for review. It was submitted while review applied, so it is sent once someone reviews it."
          : `This draft is ${state} and cannot be sent from that state — it may already be executing.`,
    });
    if (!claimable.includes(checked.state)) {
      return res.status(409).json(notClaimable(checked.state));
    }

    // Every line is a Monerium redeem. Without a connection each one would be
    // refused at execution, after the passkey ceremonies — the same reason
    // POST /api/quotes refuses here. Account-wide, so the draft keeps its
    // state and can be sent once the account is connected.
    if (!moneriumLiveFor(user)) {
      return res.status(409).json(MONERIUM_NOT_CONNECTED);
    }

    // Refused if anyone wrote the draft since the plans above were made from
    // it (an edit, a cancel, a review): what is sent is what was checked.
    const claimed = await store.claimDraftExecution(checked.id, claimable, plannedAt);
    if (!claimed) {
      const now = await store.findDraft(checked.id);
      return res.status(409).json(
        now && now.updatedAt !== plannedAt && claimable.includes(now.state)
          ? { error: "This draft changed while it was being prepared. Nothing was sent; check it and send again." }
          : notClaimable(now?.state ?? checked.state),
      );
    }

    const authorizations: {
      lineId: string;
      transferId: string;
      recipient: string;
      sendEur: number;
      authorization: unknown;
    }[] = [];

    for (const plan of plans) {
      // A line that pays an invoice carries the supplier's invoice number as
      // the remittance text — the one string their bookkeeping matches on.
      // A line's invoiceId arrived in a request body, so it is only honoured
      // for an invoice of THIS org that this run is paying — otherwise a
      // member could stamp another invoice's number on a transfer, or
      // overwrite its payment link.
      const found = plan.invoiceId ? (await store.findInvoice(plan.invoiceId)) : undefined;
      const invoice = found && found.orgId === ctx.org.id && found.state === "PAYING" && found.payment?.draftId === claimed.id ? found : undefined;
      let built;
      try {
        const quote = await createQuote(user.id, { rail: "sepa", sendEur: plan.sendEur });
        built = await buildTransferFromQuote(quote, {
          recipientName: plan.name,
          recipientIban: plan.iban,
          reference: invoice
            ? paymentReference(invoice, ctx.org.name)
            : sliceChars(`${ctx.org.name} ${claimed.id.slice(0, 8)}`, 140),
        });
      } catch (err) {
        // A quote or build that threw is a partner or rate failure (a refusal
        // comes back as built.ok === false): 503 with what failed, and the
        // known kinds (rates down, Monerium refused) in their own words.
        const known = knownError(err);
        built = known
          ? { ok: false as const, status: known.status, body: known.body }
          : { ok: false as const, status: 503, body: { error: `Line ${plan.name}: the payment could not be prepared (${redactedMessage(err)}).` } };
      }

      if (!built.ok) {
        // Partial batch. The transfers already created sit in CREATED with no
        // signature, so no money can move through them — they simply expire.
        // The draft goes to FAILED rather than back to REVIEWED so that a retry
        // is a deliberate re-draft instead of a second batch on top of the
        // first.
        // Invoices this draft was paying go back to SUBMITTED so they can be
        // paid again by a fresh draft; the failed one is not their payment.
        await releaseInvoicesOf(claimed.id);
        await store.appendDraftActivity(claimed.id, activity(
          ctx.member.id,
          "execution_failed",
          `${authorizations.length} transfer(s) were created and left unsigned; they expire without moving anything.`,
        ), {
          state: "FAILED",
          transferIds: authorizations.map((a) => a.transferId),
          failureReason: `Line ${plan.lineId} could not be prepared: ${built.body?.error ?? "unknown"}`,
        });
        return res.status(built.status).json({
          error: `Line ${plan.lineId} could not be prepared, so the batch was stopped.`,
          detail: built.body?.error,
          createdButUnsigned: authorizations.map((a) => a.transferId),
          note: "Nothing moved. Transfers created before the failure carry no signature and expire unused.",
        });
      }

      if (invoice && invoice.state === "PAYING" && invoice.payment?.draftId === claimed.id) {
        await store.updateInvoice(invoice.id, {
          payment: { ...invoice.payment, transferId: built.transfer.id },
        });
      }
      authorizations.push({
        lineId: plan.lineId,
        transferId: built.transfer.id,
        recipient: plan.name,
        sendEur: plan.sendEur,
        authorization: built.authorization,
      });
    }

    const updated = await store.appendDraftActivity(claimed.id, activity(
      ctx.member.id,
      "executing",
      `${authorizations.length} transfer(s) created, awaiting a device signature for each.`,
    ), { transferIds: authorizations.map((a) => a.transferId) });

    res.status(201).json({
      draft: updated,
      authorizations,
      totalEur,
      // Said plainly: the draft is not sent until every line is signed.
      note: `${authorizations.length} transfer(s) created. Each needs its own device signature — sign them and POST to each authorization's submitTo. Nothing has moved yet.`,
    });
  }));

  /**
   * One draft, with its execution state derived from its transfers.
   *
   * Derived, not stored, because the transfers are the source of truth: a
   * stored EXECUTED could disagree with a transfer sitting in MANUAL_REVIEW.
   */
  r.get("/:orgId/drafts/:draftId", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "drafts.read")) return;
    const draft = await store.findDraft(String(req.params.draftId));
    if (!draft || draft.orgId !== ctx.org.id) {
      return res.status(404).json({ error: "no such draft" });
    }
    res.json({ draft: await withExecutionState(draft), totals: totalsByAsset(draft) });
  });

  /** Bulk import lines from a CSV. */
  r.post("/:orgId/drafts/import-csv", express.text({ type: "*/*", limit: CSV_MAX_BYTES }), async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requirePermission(ctx, res, "drafts.create")) return;
    if (!requireCapability(ctx, res, "transfers.bulkCsv")) return;

    const mapping = {
      recipientAddress: String(req.query.recipientAddress ?? "Recipient Address"),
      token: String(req.query.token ?? "Token"),
      amount: String(req.query.amount ?? "Amount"),
      recipientName: req.query.recipientName ? String(req.query.recipientName) : "Recipient Name",
      account: req.query.account ? String(req.query.account) : "Account",
      notes: req.query.notes ? String(req.query.notes) : "Notes",
      tags: req.query.tags ? String(req.query.tags) : "Tags",
    };
    if (typeof req.body !== "string") {
      return res.status(415).json({ error: "Send the CSV as text (content-type text/csv), not JSON." });
    }
    try {
      const knownTags = new Set(
        (await store.ledgerOf(ctx.org.id)).flatMap((e) => e.tags),
      );
      const result = importCsv(req.body, mapping, {
        maxRows: LIMITS.bulkCsvRows,
        knownTags,
      });
      res.json({
        lines: result.lines,
        rejected: result.rejected,
        newTags: result.newTags,
        // Rejected rows are always reported. A bulk file that loses rows
        // without saying so pays fewer people than the operator expects.
        summary: `${result.lines.length} row(s) ready, ${result.rejected.length} rejected.`,
      });
    } catch (err) {
      if (badRequest(res, err)) return;
      throw err;
    }
  });

  // ── Invoices ──────────────────────────────────────────────────────────────

  return r;
}
