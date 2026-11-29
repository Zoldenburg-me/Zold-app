/**
 * Issuing invoices: the org's issuer profile, the compliance check, and the
 * document itself.
 *
 * Not tax advice; the app says so on every screen that touches this. The code
 * guarantees only that a document has every mandatory field and shows no tax
 * the issuer does not owe.
 *
 * The rule set comes from the issuer's country. German paragraphs are quoted
 * only under DE, the VAT Directive article under EU, and nothing under GENERIC
 * ("§ 14 Abs. 4 UStG" is wrong for an Indian entity). Every report carries its
 * verification level so `ok` claims no more coverage than we have.
 */
import express from "express";
import { store } from "../../store.js";
import {
  DEFAULT_DISPLAY,
  EXEMPTION_REASONS,
  INVOICE_LANGUAGES,
  InvoiceComplianceError,
  SETTLEMENT_CURRENCY,
  checkCompliance,
  invoiceDueDate,
  invoiceLanguage,
  reasonForRuleSet,
  } from "../../domain/invoicing.js";
import { EU_MEMBER_STATES, validateCustomReason, type CustomExemptionReason } from "../../domain/jurisdictions.js";
import { VAT_ID_FORMATS, vatIdShape } from "../../domain/vat-ids.js";
import { cachedVatCheck, checkVatId } from "../../adapters/vies.js";
import { ibanChecksumValid, normaliseIban } from "../../domain/contacts.js";
import type { Organisation } from "../../domain/types.js";
import { correctable, correctionBody, issueOutgoing } from "./issue-outgoing.js";
import { LOGO_MAX_KEPT, logoFrom } from "../../domain/invoice-logo.js";
import { openLinkFor, payLinkForInvoice } from "./invoice-pay-link.js";
import { baseUrlFor } from "../payment-requests.js";
import { requireCapability, requirePermission, type OrgContext } from "../org-context.js";
import { verifyPasskeyStepUp } from "../auth.js";
import { wrap } from "../util.js";
import { auditEntry } from "../../audit.js";
import {
  accountBankOf, clearsSignupTaxId, customReasonsOf, draftDueDate, draftFrom, invoiceBankOf, issuerIdentityFrom, issuerParty,
  issuerSuggestions, jurisdictionOf, languageOf, seriesOf, withConversion, } from "./shared.js";
import { redactedMessage } from "../../http/log-cause.js";

/** Resolving the org and the caller's role for a request — injected so this
 *  module cannot acquire its own way of deciding who is calling. */
export interface OrgRoutes {
  ctxOf: (req: express.Request, res: express.Response) => Promise<OrgContext | undefined>;
}

class LogoCapReached extends Error {}

/** The profile as the settings screen reads it: the current logo as an
 *  image, not every logo the org has kept for its issued invoices. */
function printedLogo(inv: NonNullable<Organisation["invoicing"]>) {
  const { logos, ...rest } = inv;
  return { ...rest, ...(inv.logoId && logos?.[inv.logoId] ? { logo: logos[inv.logoId] } : {}) };
}

export function createInvoicingRoutes(deps: OrgRoutes): express.Router {
  const { ctxOf } = deps;
  const r = express.Router();

  /** Every logo the org keeps, for choosing one again: re-uploading it would
   *  be re-encoded by the browser into a new id. org.update, who may set one. */
  r.get("/:orgId/invoicing/logos", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requireCapability(ctx, res, "invoices")) return;
    if (!requirePermission(ctx, res, "org.update")) return;
    const inv = ctx.org.invoicing ?? {};
    res.json({ current: inv.logoId ?? null, logos: Object.entries(inv.logos ?? {}).map(([id, logo]) => ({ id, logo })) });
  });

  r.get("/:orgId/invoicing/profile", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requireCapability(ctx, res, "invoices")) return;
    if (!requirePermission(ctx, res, "invoices.read")) return;

    const inv = ctx.org.invoicing ?? {};
    const jur = jurisdictionOf(ctx.org);
    const custom = customReasonsOf(ctx.org);
    res.json({
      profile: {
        ...printedLogo(inv),
        display: { ...DEFAULT_DISPLAY, ...(inv.display ?? {}) },
        numberSeries: seriesOf(ctx.org),
        language: languageOf(ctx.org),
        customReasons: custom,
      },
      // Prefill: who the issuer is, straight off the organisation, and what
      // else Zold knows that the form can offer.
      issuer: issuerParty(ctx.org),
      suggested: await issuerSuggestions(ctx.org, ctx.userId),
      // What invoices print (`profile.bank` when it names an IBAN, else the
      // account's), and the account's own, which is the one payments match on.
      invoiceBank: await invoiceBankOf(ctx.org),
      accountBank: await accountBankOf(ctx.org),
      jurisdiction: jur,
      reference: {
        // Only the reasons this jurisdiction actually offers. A Swedish entity
        // must not be shown "§ 19 UStG Kleinunternehmerregelung".
        exemptionReasons: jur.reasons
          .map((id) => EXEMPTION_REASONS[id as keyof typeof EXEMPTION_REASONS])
          .filter(Boolean)
          // Labels and citations follow the rule set, not the author's country.
          .map((r) => reasonForRuleSet(r, jur.ruleSet)),
        customReasons: custom,
        // Germany is the only place we assert which rates are legal.
        vatRates: jur.ruleSet === "DE" ? [19, 7] : null,
        displayOptions: Object.keys(DEFAULT_DISPLAY),
        simplifiedLimitCents: jur.simplifiedLimitCents ?? null,
        euMemberStates: EU_MEMBER_STATES,
        // Per-country VAT ID shapes, so the form checks a number as it is typed.
        vatIdFormats: VAT_ID_FORMATS,
      },
      disclaimer: jur.disclaimer,
      notVerified: jur.notVerified,
    });
  });

  /**
   * Everything an invoice prints. The payout IBAN is where customers send the
   * money, so changing it takes an owner or admin and a fresh passkey
   * approval, and is audited with the old and new last four characters. Who
   * the issuer is (VAT ID, tax and register numbers, director) takes
   * org.update, as on the business profile, and so does a change to the
   * footer or custom fields. The rest needs only invoices.manage.
   */
  r.patch("/:orgId/invoicing/profile", wrap(async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requireCapability(ctx, res, "invoices")) return;
    if (!requirePermission(ctx, res, "invoices.manage")) return;

    const b = req.body ?? {};
    // Only the fields this request sets. They are merged onto the profile as it
    // stands at the write, after the passkey step-up has awaited: a copy taken
    // here would write back the number counter an issue advanced meanwhile.
    const next = {} as NonNullable<Organisation["invoicing"]>;
    let ibanChange: { oldLast4: string | null; newLast4: string | null } | undefined;

    // The business profile's fields, checked by the issuer's country (a German
    // Steuernummer is no shape for a Gabonese NIF) by the same code the
    // business profile saves through.
    const identity = issuerIdentityFrom(b, ctx.org.address?.country);
    if (!identity.ok) return res.status(400).json({ error: identity.error, field: identity.field });
    if (Object.keys(identity.patch).length && !requirePermission(ctx, res, "org.update")) return;
    Object.assign(next, identity.patch);
    if (typeof b.smallBusiness === "boolean") next.smallBusiness = b.smallBusiness;
    if (b.defaultVatRate !== undefined) {
      // Any plausible percentage: 19 is German, 23 Polish, 25 Swedish. WHICH
      // rates are legal is checked per jurisdiction at issue, not here.
      const rate = Number(b.defaultVatRate);
      if (b.defaultVatRate === null || b.defaultVatRate === "") next.defaultVatRate = undefined;
      else if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        return res
          .status(400)
          .json({ error: `${b.defaultVatRate} is not a VAT percentage.`, field: "defaultVatRate" });
      } else next.defaultVatRate = rate;
    }
    for (const k of ["paymentTermsNote", "footerNote"] as const) {
      if (typeof b[k] === "string") next[k] = b[k].trim() || undefined;
    }
    if (Array.isArray(b.customFields)) {
      next.customFields = b.customFields
        .slice(0, 12)
        .map((f: Record<string, unknown>) => ({
          label: String(f.label ?? "").trim().slice(0, 60),
          value: String(f.value ?? "").trim().slice(0, 200),
        }))
        .filter((f: { label: string }) => f.label);
    }
    // Free text printed on every invoice can pass for an identity line, so a
    // change to it takes org.update like the identity itself. Settings sends
    // the footer on every save: an unchanged one is let through.
    const stored = ctx.org.invoicing;
    const printsChanged =
      ("footerNote" in next && next.footerNote !== (stored?.footerNote ?? undefined)) ||
      ("customFields" in next && JSON.stringify(next.customFields) !== JSON.stringify(stored?.customFields ?? []));
    if (printsChanged && !requirePermission(ctx, res, "org.update")) return;
    // The logo is printed beside who issues the invoice: org.update, like the
    // footer. null takes it off new invoices; issued ones keep theirs.
    // Who may is asked first: a member without it learns nothing from a 400.
    if ((b.logo !== undefined || (b.logoId !== undefined && b.logoId !== stored?.logoId)) && !requirePermission(ctx, res, "org.update")) return;
    let logo: { id: string; dataUrl: string } | undefined;
    if (b.logo !== undefined && b.logoId !== undefined) return res.status(400).json({ error: "Send either a logo or the logoId of one kept, not both.", field: "logo" });
    if (b.logo === null) next.logoId = undefined;
    else if (b.logoId !== undefined) {
      // One the org already keeps, chosen again.
      if (typeof b.logoId !== "string" || !stored?.logos || !Object.hasOwn(stored.logos, b.logoId)) return res.status(400).json({ error: "That logo is not one this organisation keeps.", field: "logoId" });
      next.logoId = b.logoId;
    } else if (b.logo !== undefined) {
      const checked = logoFrom(b.logo);
      if (!checked.ok) return res.status(400).json({ error: checked.error, field: "logo" });
      logo = checked;
      next.logoId = checked.id;
    }
    // No logo is ever deleted: an issued invoice prints its logo from this
    // map, and deciding "no invoice uses it" races an issue in flight. The
    // count is bounded instead (checked again on the locked row below); one
    // already kept can always be chosen again.
    const overCap = (logos: Record<string, string> | undefined) =>
      !!logo && !logos?.[logo.id] && Object.keys(logos ?? {}).length >= LOGO_MAX_KEPT;
    const capRefusal = () => res.status(409).json({ error: `Zold keeps every logo you upload, so issued invoices never lose theirs, and this organisation has ${LOGO_MAX_KEPT}. Choose one of those under Logos used before, or contact support to raise the limit.`, field: "logo" });
    if (overCap(stored?.logos)) return capRefusal();
    if (typeof b.paymentTermsDays === "number" && b.paymentTermsDays >= 0) {
      next.paymentTermsDays = Math.round(b.paymentTermsDays);
    }
    if (typeof b.language === "string" && (INVOICE_LANGUAGES as readonly string[]).includes(b.language)) {
      next.language = b.language as (typeof INVOICE_LANGUAGES)[number];
    }
    if (b.bank && typeof b.bank === "object") {
      const iban = typeof b.bank.iban === "string" ? normaliseIban(b.bank.iban) : undefined;
      if (iban && !ibanChecksumValid(iban)) {
        return res.status(400).json({ error: `${iban} is not a valid IBAN.`, field: "bank.iban" });
      }
      // The name, BIC and bank printed beside the IBAN say who is paid, so a
      // change to them takes org.update too. One not sent keeps its value:
      // Settings never sends bankName and would otherwise clear it on save.
      const storedBank = ctx.org.invoicing?.bank;
      const text = (k: "holder" | "bic" | "bankName", clean = (v: string) => v) =>
        typeof b.bank[k] === "string" ? clean(b.bank[k].trim()) || undefined : storedBank?.[k] ?? undefined;
      const shown = {
        holder: text("holder"),
        bic: text("bic", (v) => v.toUpperCase().replace(/\s+/g, "")),
        bankName: text("bankName"),
      };
      if ((["holder", "bic", "bankName"] as const).some((k) => shown[k] !== (storedBank?.[k] ?? undefined)) &&
        !requirePermission(ctx, res, "org.update")) return;
      const was = ctx.org.invoicing?.bank?.iban;
      if ((iban || undefined) !== was) {
        if (!requirePermission(ctx, res, "org.update")) return;
        const user = await store.findUser(ctx.userId);
        if (!user) return res.status(401).json({ error: "no such user" });
        if (!(await verifyPasskeyStepUp(user, b, res, "org.invoice-iban.change"))) return;
        ibanChange = { oldLast4: was ? was.slice(-4) : null, newLast4: iban ? iban.slice(-4) : null };
      }
      next.bank = { holder: shown.holder, iban: iban || undefined, bic: shown.bic, bankName: shown.bankName };
    }
    if (b.numberSeries && typeof b.numberSeries === "object") {
      const fallback = seriesOf(ctx.org);
      const prefix = String(b.numberSeries.prefix ?? fallback.prefix);
      const nextNo = Number(b.numberSeries.next ?? fallback.next);
      if (!Number.isInteger(nextNo) || nextNo < 1) {
        return res.status(400).json({ error: "The next invoice number must be a positive integer." });
      }
      next.numberSeries = {
        prefix,
        next: nextNo,
        padding: Math.min(10, Math.max(1, Number(b.numberSeries.padding ?? fallback.padding))),
      };
    }
    if (b.display && typeof b.display === "object") {
      const display: Record<string, boolean> = { ...(ctx.org.invoicing?.display as Record<string, boolean> | undefined) };
      for (const key of Object.keys(DEFAULT_DISPLAY)) {
        if (typeof b.display[key] === "boolean") display[key] = b.display[key];
      }
      next.display = display;
    }
    if (Array.isArray(b.customReasons)) {
      try {
        const reasons: CustomExemptionReason[] = b.customReasons.slice(0, 20).map(validateCustomReason);
        next.customReasons = reasons;
        const clash = reasons.find((c) => c.id in EXEMPTION_REASONS);
        if (clash) {
          return res.status(400).json({ error: `"${clash.id}" is a built-in reason. Give your own rule another id.`, field: "customReasons" });
        }
      } catch (err) {
        return res.status(400).json({ error: redactedMessage(err), field: "customReasons" });
      }
    }

    let org: Organisation;
    try {
      org = await store.patchOrgSub(ctx.org.id, "invoicing", (cur) => {
        if (overCap(cur?.logos)) throw new LogoCapReached();
        return {
          ...(cur ?? {}),
          ...next,
          ...(logo ? { logos: { ...(cur?.logos ?? {}), [logo.id]: logo.dataUrl } } : {}),
        };
      }, {
        ...(clearsSignupTaxId(identity.patch) ? { taxId: undefined } : {}),
      });
    } catch (e) {
      // Another upload filled the last place since `stored` was read.
      if (e instanceof LogoCapReached) return capRefusal();
      throw e;
    }
    if (ibanChange) {
      await store.audit(auditEntry("org.invoice_iban_changed", { orgId: org.id, memberId: ctx.member.id, ...ibanChange }, ctx.userId));
    }
    res.json({ profile: printedLogo(org.invoicing ?? {}), issuer: issuerParty(org) });
  }));

  /**
   * Dry-run the compliance check without issuing anything.
   *
   * The editor calls this as the user types, so the missing-field list appears
   * while it can still be fixed rather than at the moment of issuing.
   */
  r.post("/:orgId/invoicing/check", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requireCapability(ctx, res, "invoices")) return;
    if (!requirePermission(ctx, res, "invoices.read")) return;
    try {
      // Converted here too, or the live panel would show a missing-euro-amount
      // error against every foreign-currency draft while it is being typed.
      const draft = await withConversion(await draftFrom(ctx.org, req.body ?? {}));
      // What VIES already said about this number; this route runs on every
      // keystroke and never asks VIES itself (POST …/vat-check does).
      const known = draft.recipient.vatId ? cachedVatCheck(draft.recipient.vatId) : undefined;
      if (known) draft.recipientVatCheck = known;
      const language = invoiceLanguage(req.body?.language, languageOf(ctx.org));
      const dueDate = invoiceDueDate(req.body?.dueDate, draft.issueDate!, draftDueDate(ctx.org, draft.issueDate!));
      const report = checkCompliance(draft, jurisdictionOf(ctx.org), customReasonsOf(ctx.org));
      res.json({
        ...report,
        preview: {
          number: draft.number,
          language,
          ...(dueDate ? { dueDate } : {}),
          totals: report.totals,
          currency: draft.currency ?? SETTLEMENT_CURRENCY,
          ...(draft.conversion ? { conversion: draft.conversion } : {}),
        },
      });
    } catch (err) {
      if (err instanceof InvoiceComplianceError) {
        return res.status(400).json({ error: err.message });
      }
      throw err;
    }
  });

  /**
   * Look a customer's VAT ID up in VIES. Called when the field is left, not
   * per keystroke; the answer is kept a day (adapters/vies.ts), so the live
   * check and the issue reuse it. The org's own VAT ID goes along as the
   * requester, which makes VIES return a consultation number.
   */
  r.post("/:orgId/invoicing/vat-check", async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requireCapability(ctx, res, "invoices")) return;
    if (!requirePermission(ctx, res, "invoices.read")) return;
    const raw = typeof req.body?.vatId === "string" ? req.body.vatId.slice(0, 40) : "";
    if (!raw.trim()) return res.status(400).json({ error: "vatId is required." });
    const shape = vatIdShape(raw);
    if (!shape.ok) return res.status(200).json({ shape, check: null });
    const check = await checkVatId(raw, ctx.org.invoicing?.vatId);
    res.json({ shape, check });
  });

  /**
   * Issue an outgoing invoice (issue-outgoing.ts), then make the payment link
   * its Pay button opens (invoice-pay-link.ts). The invoice link is the one
   * thing the customer is sent; `payment` says whether it can be paid from
   * there or shows bank details only, and why.
   */
  r.post("/:orgId/invoicing/issue", wrap(async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requireCapability(ctx, res, "invoices")) return;
    if (!requirePermission(ctx, res, "invoices.manage")) return;

    const answer = await issueOutgoing(ctx, req.body ?? {});
    const issuedId = answer.status === 201 ? (answer.body.invoice as { id?: string } | undefined)?.id : undefined;
    const issued = issuedId ? (await store.findInvoice(issuedId)) : undefined;
    if (!issued) return res.status(answer.status).json(answer.body);
    const payment = await payLinkForInvoice(ctx, issued, baseUrlFor(req));
    res.status(201).json({ ...answer.body, payment });
  }));

  /**
   * Issue a correction of an issued invoice (§ 31 Abs. 5 UStDV): a new number
   * printing "corrects invoice N of date", in place of the original. The body
   * may change the customer's details, the lines' wording and split, the
   * service date, order number, terms and notes (correctionBody); the issuer's
   * details are the profile's now. The original is kept as REPLACED, never
   * deleted; its payments and open link move to the correction. The amount
   * and VAT treatment cannot change here.
   */
  r.post("/:orgId/invoices/:invoiceId/correct", wrap(async (req, res) => {
    const ctx = await ctxOf(req, res);
    if (!ctx) return;
    if (!requireCapability(ctx, res, "invoices")) return;
    if (!requirePermission(ctx, res, "invoices.manage")) return;
    const original = await store.findInvoice(String(req.params.invoiceId));
    if (!original || original.orgId !== ctx.org.id || original.direction !== "outgoing" || !original.issued) {
      return res.status(404).json({ error: "no such invoice" });
    }
    if (!correctable(original)) {
      return res.status(409).json({
        error: original.replacedBy
          ? `This invoice was already replaced by ${original.replacedBy.number}. Correct that one instead.`
          : "Only an open or paid invoice you issued can be corrected here.",
      });
    }
    const answer = await issueOutgoing(ctx, correctionBody(original, req.body && typeof req.body === "object" ? req.body : {}), undefined, undefined, original);
    const issuedId = answer.status === 201 ? (answer.body.invoice as { id?: string } | undefined)?.id : undefined;
    const issued = issuedId ? (await store.findInvoice(issuedId)) : undefined;
    if (!issued) return res.status(answer.status).json(answer.body);
    await store.audit(auditEntry("org.invoice_corrected", { orgId: ctx.org.id, memberId: ctx.member.id, invoiceId: original.id, correctionId: issued.id }, ctx.userId));
    // A paid original's money is the correction's: nothing is left to collect.
    // A part-paid one keeps the link it had (handed over, reused here); a new
    // link would ask for the full amount again, so none is made for it.
    const handedOver = await openLinkFor(issued);
    const payment = issued.state === "PAID" || (!handedOver && issued.settlements?.length)
      ? undefined
      : await payLinkForInvoice(ctx, issued, baseUrlFor(req));
    res.status(201).json({ ...answer.body, ...(payment ? { payment } : {}) });
  }));

  // ── Chart of accounts ─────────────────────────────────────────────────────

  return r;
}
