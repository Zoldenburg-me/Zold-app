/**
 * The invoice editor: the form on the
 * left, the invoice as paper on the right, drawn from the API's own check
 * (POST /invoicing/check) as you type. The paper is in the invoice's
 * language, never the app's.
 *
 * Two rules from the tax code shape it:
 *  - Everything § 14 UStG requires is always asked for and always printed.
 *  - Charging VAT or not is an either/or with a reason attached, never a rate
 *    box that can be zeroed (§ 14c UStG).
 *
 * "Save draft" keeps the draft in this browser only; nothing is sent until
 * "Create and share". There is no repeat-monthly invoice in the API, so the
 * editor offers none. Zold sends no emails: the link is shared by you, and it
 * opens the invoice with its Pay button.
 */
import { $, Z, api, countrySelect, esc, org, zipMode } from "./core.js";
import { INVOICE_LANGUAGE_OPTIONS, META, RENDER, jurisdictionBanner } from "./views.js";

export let invoiceDraft = null;
export const setInvoiceDraft = (v) => { invoiceDraft = v; };
let profile = null;          // GET /invoicing/profile, for the paper
let checkSeq = 0;

const draftKey = () => `zold-web-invoice-draft:${org.id}`;
function storedDraft() {
  try { return JSON.parse(localStorage.getItem(draftKey()) || "null"); } catch { return null; }
}
export function storeDraft() {
  readInvoiceEditor();
  try {
    localStorage.setItem(draftKey(), JSON.stringify(invoiceBody()));
    return true;
  } catch { return false; }
}
export function forgetDraft() { try { localStorage.removeItem(draftKey()); } catch { /* nothing kept */ } }

/* Today where the org keeps its books, as the server dates an invoice: at
   23:30 UTC on 31 December a Berlin org is already in the new year. */
const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: org.reporting?.timeZone });

/* VAT IDs: the shape per country comes from the profile (domain/vat-ids.ts),
   so the field says what it expects while the number is typed. */
const vatFormatFor = (d, country) =>
  Object.values(d?.reference?.vatIdFormats || {}).find((x) => x.country === String(country || "").toUpperCase() && x.prefix !== "XI");
const vatExample = (d, country) => vatFormatFor(d, country)?.example || "Their tax ID…";
function vatShape(d, raw) {
  const s = String(raw || "").toUpperCase().replace(/[\s.\-/]/g, "");
  if (!s) return null;
  const f = (d?.reference?.vatIdFormats || {})[s.slice(0, 2)];
  if (!f) return { ok: false, text: "Starts with no country prefix Zold knows (DE, FR, ATU…, CHE, GB…)." };
  if (!new RegExp(`^(?:${f.body})$`).test(s.slice(2))) return { ok: false, text: `Doesn’t look like a VAT ID from ${f.country}. It’s written like ${f.example}.` };
  return { ok: true, vies: f.vies, id: s };
}
/** The last VIES answer for the number in the field, kept with the draft. */
const VIES_WORDS = {
  valid: (c) => `${Z.tag("Valid", "mint")} Registered in VIES${c.name ? `: ${esc(c.name)}${c.address ? `, ${esc(c.address)}` : ""}` : ""}.${c.requestIdentifier ? ` Reference ${esc(c.requestIdentifier)}.` : ""}`,
  invalid: () => `${Z.tag("Not valid", "amber")} VIES says this number is not registered.`,
  unavailable: () => `${Z.tag("Not confirmed", "amber")} VIES didn’t answer just now. Zold asks again when you issue.`,
  not_checkable: () => "Swiss and UK numbers aren’t in VIES; only the format is checked.",
};
function drawVatStatus() {
  const el = $("#inv-vat-status");
  if (!el || !invoiceDraft) return;
  const raw = $("#inv-r-vat")?.value || "";
  const shape = vatShape(profile, raw);
  const known = invoiceDraft._vies && shape?.ok && invoiceDraft._vies.vatId === shape.id ? invoiceDraft._vies : null;
  el.innerHTML = !shape ? "For reverse charge or a tax-free supply, their VAT ID has to be on the invoice."
    : !shape.ok ? esc(shape.text)
    : known ? VIES_WORDS[known.status](known)
    : shape.vies ? "Format looks right. Checking it in VIES when you leave the field…"
    : VIES_WORDS.not_checkable();
}

/** Look the number up in VIES (on leaving the field), then check again. */
export async function checkCustomerVatId() {
  const raw = $("#inv-r-vat")?.value || "";
  const shape = vatShape(profile, raw);
  if (!shape?.ok || !shape.vies || invoiceDraft?._vies?.vatId === shape.id) return drawVatStatus();
  try {
    const r = await api(`/api/orgs/${org.id}/invoicing/vat-check`, { method: "POST", body: { vatId: raw } });
    if (r.check && invoiceDraft) invoiceDraft._vies = r.check;
  } catch {
    if (invoiceDraft) invoiceDraft._vies = { vatId: shape.id, status: "unavailable" };
  }
  drawVatStatus();
  refreshInvoiceCheck();
}

/** The treatment the API suggests, with a button to use it. */
function drawSuggestion(sug) {
  const el = $("#inv-suggest");
  if (!el || !invoiceDraft) return;
  invoiceDraft._suggestion = sug || null;
  if (!sug) { el.innerHTML = ""; return; }
  const v = invoiceDraft.vat;
  const label = sug.reason ? (profile.reference.exemptionReasons.find((x) => x.id === sug.reason)?.label || sug.reason) : "Charge your VAT";
  const applied = sug.reason ? v.kind === "exempt" && v.reason === sug.reason : v.kind === "standard";
  el.innerHTML = `<div class="zb-note${applied ? "" : " zb-note--a"}" style="margin-bottom:10px">${Z.icon(applied ? "check_circle" : "info")}<span>
    <b>${applied ? "Matches" : "Suggested"}: ${esc(label)}.</b> ${esc(sug.why)}${sug.confident ? "" : " Check this one before you issue."}
    ${applied ? "" : ` <button type="button" class="z-link-btn" data-act="inv-apply-suggestion">Use this</button>`}</span></div>`;
}
const plusDays = (ymdStr, n) => { const d = new Date(`${ymdStr}T12:00:00`); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

META["invoice-new"] = () => ({
  title: invoiceDraft?._correcting ? `Correct invoice ${invoiceDraft._correcting.number}` : "New invoice",
  sub: "The preview follows the invoice’s language, not the app’s.",
  actions: "",
});

/** The editor's draft for a correction of `i` (ownerInvoiceView): what it
 *  printed, to edit. The VAT treatment, currency and total stay the
 *  original's (POST …/correct), so the editor does not offer them. */
export function correctionDraft(i) {
  const d = i.issued;
  return {
    _correcting: { id: i.id, number: d.number, recipient: { name: d.recipient?.name, email: d.recipient?.email, vatId: d.recipient?.vatId }, conversion: d.conversion,
      // What POST …/correct prints: the original's due date, none once it has passed.
      dueDate: i.dueDate && i.dueDate.slice(0, 10) >= today() ? i.dueDate.slice(0, 10) : undefined },
    issueDate: today(),
    recipient: { ...d.recipient, isBusiness: d.recipientIsBusiness ?? !!d.recipient?.vatId },
    // vatRate kept: without it a mixed-rate invoice re-taxes every line at one rate.
    lines: i.lines.map((l) => ({ description: l.description, quantity: String(l.quantity), unitPriceNet: String(l.unitPrice), ...(l.vatRate !== undefined ? { vatRate: l.vatRate } : {}) })),
    language: d.language || "en",
    supplyKind: d.supplyKind,
    supplyDate: d.supplyDate || "",
    ...(d.supplyPeriod ? { supplyPeriod: { ...d.supplyPeriod } } : {}),
    purchaseOrder: d.purchaseOrder || "",
    currency: d.currency || "EUR",
    vat: d.vatTreatment.kind === "standard" ? { kind: "standard", rate: d.vatTreatment.rate } : { kind: "exempt", reason: d.vatTreatment.reason, note: d.vatTreatment.note },
  };
}

RENDER["invoice-new"] = async () => {
  const [d, { contacts }] = await Promise.all([
    api(`/api/orgs/${org.id}/invoicing/profile`),
    api(`/api/orgs/${org.id}/contacts`),
  ]);
  profile = d;
  const p = d.profile;
  invoiceDraft ??= storedDraft() || {
    lines: [{ description: "", quantity: "1", unitPriceNet: "" }],
    // The profile's language, which defaults from the issuer's country.
    language: p.language || "en",
    issueDate: today(),
    supplyDate: today(),
    dueDate: plusDays(today(), Number.isFinite(p.paymentTermsDays) ? p.paymentTermsDays : 14),
    // A business account mostly invoices businesses; untick for a private one.
    recipient: { country: d.jurisdiction.country, isBusiness: org.type === "business" },
    supplyKind: "services",
    // The issuer's home currency where Zold knows it; collected in euros.
    currency: d.jurisdiction.currency || "EUR",
    vat: p.smallBusiness
      ? { kind: "exempt", reason: d.jurisdiction.ruleSet === "DE" ? "kleinunternehmer" : "small_business_national" }
      : { kind: "standard", rate: p.defaultVatRate ?? (d.jurisdiction.ruleSet === "DE" ? 19 : "") },
  };
  const v = invoiceDraft.vat;
  // The issue action reads this to gate the "rules not supported" disclaimer.
  invoiceDraft._jur = d.jurisdiction;
  invoiceDraft._reasons = d.reference.exemptionReasons.map((r) => r.id);
  invoiceDraft._defaultRate = p.defaultVatRate ?? (d.jurisdiction.ruleSet === "DE" ? 19 : "");
  const reasons = [
    ...d.reference.exemptionReasons,
    ...(d.reference.customReasons ?? []).map((c) => ({
      id: c.id, label: `${c.label} (your rule)`, legalBasis: c.legalBasis ?? "your own rule",
      invoiceNote: c.invoiceNote, hint: "You set this rule. Zold prints your note and doesn’t check it.",
    })),
  ];
  // A reason not offered here (an older draft, or the small-business default
  // outside the EU) is dropped, never swapped: the issuer picks the tax claim,
  // and an exempt invoice without a reason is refused. A correction keeps the
  // original's reason whatever is offered now (issue-outgoing.ts).
  if (v.kind === "exempt" && !invoiceDraft._correcting && !reasons.some((x) => x.id === v.reason)) v.reason = "";
  const r = invoiceDraft.recipient || {};
  const missing = [
    !(d.issuer.addressLine && d.issuer.city && d.issuer.country) ? "your address" : "",
    !(d.issuer.taxNumber || d.issuer.vatId) ? "a tax number" : "",
  ].filter(Boolean);
  const de = d.jurisdiction.ruleSet === "DE";
  const currency = invoiceDraft.currency || "EUR";
  const picked = reasons.find((x) => x.id === v.reason);
  const fixing = invoiceDraft._correcting;
  const f = (id, label, value, extra = "") => `<div><label for="${id}">${label}</label><input id="${id}" name="${id}" autocomplete="off" value="${esc(value ?? "")}" ${extra} /></div>`;

  const html = `<div class="zb-editor">
    <form class="zb-editor__form" id="inv-form" novalidate data-z-nosubmit>
      ${fixing ? `<div class="zb-note" style="margin-bottom:6px">${Z.icon("info")}<span>Change what was wrong: the customer’s name, address or VAT ID, the descriptions, the service date. It gets the next number and today’s date, says it replaces ${esc(fixing.number)}, and carries your business details as they are now. The total and the VAT stay as they were; to change those, issue a new invoice.</span></div>` : ""}
      ${missing.length ? `<div class="zb-note zb-note--a" style="margin-bottom:6px">${Z.icon("badge")}<span>Your business profile is missing ${esc(missing.join(" and "))}. Add it once and it goes on every invoice. <a href="?view=organisation" data-view-link="organisation">Business profile</a></span></div>` : ""}
      <div class="zb-row zb-row--2">
        <div><label for="inv-r-name">Customer</label><input id="inv-r-name" name="customer" autocomplete="off" value="${esc(r.name || "")}" placeholder="Customer or company name…" list="inv-contacts" /></div>
        <div><label for="inv-lang">Language</label><select id="inv-lang" name="language">${INVOICE_LANGUAGE_OPTIONS.map(([v, l]) => `<option value="${v}"${invoiceDraft.language === v ? " selected" : ""}>${l}</option>`).join("")}</select></div>
      </div>
      ${contacts.length ? `<datalist id="inv-contacts">${contacts.map((c) => `<option value="${esc(c.name)}"></option>`).join("")}</datalist>` : ""}
      <label class="zb-check" style="margin:10px 0 4px"><input type="checkbox" id="inv-r-biz" data-act="inv-biz" ${r.isBusiness ? "checked" : ""} />
        <span><b>The customer is a business</b>Then their VAT ID can go on the invoice, and VAT may be theirs to pay, not yours.</span></label>
      <div class="zb-row zb-row--2">
        <div><label for="inv-r-country">Country</label>${countrySelect("inv-r-country", r.country || org.address?.country)}</div>
        ${r.isBusiness ? `<div><label for="inv-r-vat">Customer’s VAT ID</label><input id="inv-r-vat" name="inv-r-vat" autocomplete="off" value="${esc(r.vatId ?? "")}" placeholder="${esc(vatExample(d, r.country || org.address?.country))}" spellcheck="false" aria-describedby="inv-vat-status" />
          <p class="zb-hint" id="inv-vat-status" aria-live="polite" style="margin-top:6px"></p></div>` : ""}
      </div>
      <div class="zb-row zb-row--3">
        ${f("inv-r-addr", "Street and number", r.addressLine)}
        ${f("inv-r-zip", "Postcode", r.postalCode, `spellcheck="false" inputmode="${zipMode(r.country || org.address?.country)}"`)}
        ${f("inv-r-city", "City", r.city)}
      </div>
      <div class="zb-row zb-row--3">
        ${fixing ? "" : f("inv-issue", "Invoice date", invoiceDraft.issueDate || today(), 'type="date"')}
        ${invoiceDraft.supplyPeriod
          // An invoice made from a month's receipts prints a period, not a date.
          ? f("inv-period-from", "Service from", invoiceDraft.supplyPeriod.from, 'type="date"') + f("inv-period-to", "Service to", invoiceDraft.supplyPeriod.to, 'type="date"')
          : f("inv-supply", "Service date", invoiceDraft.supplyDate || today(), 'type="date"')}
        ${fixing ? "" : f("inv-due", "Due", invoiceDraft.dueDate || "", 'type="date"')}
      </div>
      <fieldset><legend>Lines</legend>
        <div id="inv-lines">${invoiceDraft.lines.map((l, i) => `<div class="zb-row zb-row--line">
          <div><label for="inv-l${i}-d" class="${i ? "z-sr" : ""}">Description</label><input id="inv-l${i}-d" name="line${i}-description" data-li="${i}" data-lf="description" autocomplete="off" value="${esc(l.description)}" placeholder="What you delivered…" /></div>
          <div><label for="inv-l${i}-q" class="${i ? "z-sr" : ""}">Qty</label><input id="inv-l${i}-q" name="line${i}-quantity" data-li="${i}" data-lf="quantity" inputmode="decimal" autocomplete="off" value="${esc(l.quantity)}" /></div>
          <div><label for="inv-l${i}-p" class="${i ? "z-sr" : ""}">Net price</label><input id="inv-l${i}-p" name="line${i}-price" data-li="${i}" data-lf="unitPriceNet" inputmode="decimal" autocomplete="off" value="${esc(l.unitPriceNet)}" placeholder="0.00…" /></div>
          <div>${invoiceDraft.lines.length > 1 ? `<button type="button" class="z-iconbtn" data-act="inv-del-line" data-i="${i}" aria-label="Remove line ${i + 1}">${Z.icon("close")}</button>` : ""}</div>
        </div>`).join("")}</div>
        <button type="button" class="z-link-btn" data-act="inv-add-line" style="margin-top:10px">${Z.icon("add")}Add line</button>
      </fieldset>
      ${fixing ? "" : `<fieldset><legend>VAT</legend>
        <div class="zb-seg" role="group" aria-label="What you are invoicing" style="margin-bottom:10px">
          <button type="button" class="zb-pill" data-act="inv-supply" data-kind="services" aria-current="${invoiceDraft.supplyKind !== "goods"}">Services</button>
          <button type="button" class="zb-pill" data-act="inv-supply" data-kind="goods" aria-current="${invoiceDraft.supplyKind === "goods"}">Goods</button>
        </div>
        <div id="inv-suggest" aria-live="polite"></div>
        <div class="zb-seg" role="group" aria-label="VAT">
          <button type="button" class="zb-pill" data-act="inv-vat-mode" data-mode="standard" aria-current="${v.kind === "standard"}"${p.smallBusiness ? ` aria-disabled="true" title="${de ? "Kleinunternehmer" : "Small business scheme"}: turn it off in the invoicing profile first"` : ""}>Charge VAT</button>
          <button type="button" class="zb-pill" data-act="inv-vat-mode" data-mode="exempt" aria-current="${v.kind === "exempt"}">Don’t charge VAT</button>
        </div>
        ${v.kind === "standard"
          ? (d.reference.vatRates
            ? `<label for="inv-rate">Rate</label><select id="inv-rate" name="rate" style="max-width:160px">${d.reference.vatRates.map((x) => `<option value="${x}" ${Number(v.rate) === x ? "selected" : ""}>${x} %</option>`).join("")}</select>`
            : `<label for="inv-rate">Rate (%)</label><input id="inv-rate" name="rate" type="number" min="0" max="100" step="0.1" value="${esc(v.rate ?? "")}" style="max-width:160px" />`)
          : `<label for="inv-reason">Why not</label>
             <select id="inv-reason" name="reason">${picked ? "" : `<option value="" selected disabled>Choose a reason…</option>`}${reasons.map((x) => `<option value="${esc(x.id)}" ${v.reason === x.id ? "selected" : ""}>${esc(x.label)}${x.legalBasis ? `: ${esc(x.legalBasis)}` : ""}</option>`).join("")}</select>
             <p class="zb-hint" style="margin-top:6px">${esc(picked?.hint || "")}</p>
             ${picked?.requiresFreeText ? `<label for="inv-note">Note printed on the invoice</label><input id="inv-note" name="note" autocomplete="off" value="${esc(v.note || "")}" placeholder="${de ? "Steuerfrei nach § 4 Nr. … UStG" : "Why no tax is charged, and the law it rests on"}…" />` : ""}`}
      </fieldset>`}
      <details class="zb-more" style="margin-top:16px"${currency === "EUR" ? "" : " open"}><summary style="cursor:pointer;font-weight:600">More: currency, order number</summary>
        <div class="zb-row zb-row--2">
          ${f("inv-po", "Order number", invoiceDraft.purchaseOrder)}
        </div>
        ${fixing ? "" : `${f("inv-currency", "Currency", currency, 'maxlength="3" style="max-width:120px;text-transform:uppercase"')}
        <p class="zb-hint" style="margin-top:6px">Any currency with a published exchange rate. The Pay link and bank details ask for the euro amount, at the rate on the day it’s issued; the rate is printed on the invoice.</p>`}
      </details>
      <div id="inv-check" class="zb-issues" aria-live="polite"></div>
      <div class="zb-actions">
        ${fixing ? "" : `<button type="button" class="z-btn z-btn--secondary" data-act="inv-save">Save draft</button>`}
        <button type="button" class="z-btn z-btn--primary" data-act="inv-issue">${Z.icon("ios_share")}<span>${fixing ? "Issue corrected invoice" : "Create and share"}</span></button>
        <button type="button" class="z-link-btn" data-act="inv-cancel">Cancel</button>
      </div>
      <p class="zb-hint" style="margin-top:12px">You get one link to send: it opens the invoice, with a Pay button when your account can take payments. Zold doesn’t send emails.${fixing ? "" : " A saved draft stays in this browser."}</p>
      ${jurisdictionBanner(d.jurisdiction, d.disclaimer, d.notVerified)}
    </form>
    <div class="zb-editor__paper" id="inv-paper" aria-live="polite"><div class="zb-paper"><p>Add a customer and a line to see the invoice.</p></div></div>
  </div>`;
  return html;
};

/** Read the editor's inputs back into the draft. */
export function readInvoiceEditor() {
  if (!invoiceDraft || !$("#inv-form")) return;
  const val = (id) => $("#" + id)?.value?.trim() ?? "";
  const before = invoiceDraft.recipient || {};
  const isBusiness = before.isBusiness === true;
  const name = val("inv-r-name");
  const orig = invoiceDraft._correcting?.recipient;
  invoiceDraft.recipient = {
    // The email the editor does not show stays only with the same customer
    // (same name, or a name fixed under the same VAT ID): a replaced one must
    // not receive (or read) the old one's address.
    ...(orig?.email && (name === orig.name || (orig.vatId && isBusiness && val("inv-r-vat") === orig.vatId)) ? { email: orig.email } : {}),
    name, addressLine: val("inv-r-addr"), postalCode: val("inv-r-zip"),
    city: val("inv-r-city"), country: val("inv-r-country").toUpperCase(),
    // A private customer's VAT ID is not asked for and not sent.
    vatId: isBusiness ? ($("#inv-r-vat") ? val("inv-r-vat") : before.vatId || "") : "",
    isBusiness,
  };
  invoiceDraft.language = val("inv-lang") || "en";
  invoiceDraft.issueDate = val("inv-issue") || invoiceDraft.issueDate;
  if ($("#inv-period-from")) invoiceDraft.supplyPeriod = { from: val("inv-period-from"), to: val("inv-period-to") };
  else invoiceDraft.supplyDate = val("inv-supply");
  invoiceDraft.dueDate = val("inv-due") || undefined;
  invoiceDraft.purchaseOrder = val("inv-po");
  if ($("#inv-currency")) invoiceDraft.currency = val("inv-currency").toUpperCase() || "EUR";
  $("#inv-lines")?.querySelectorAll("input").forEach((el) => {
    // A decimal comma ("980,00") in a number; the description keeps its own.
    invoiceDraft.lines[Number(el.dataset.li)][el.dataset.lf] = el.dataset.lf === "description" ? el.value : el.value.trim().replace(",", ".");
  });
  // A correction keeps the original's treatment, and the editor shows no VAT field.
  if (invoiceDraft._correcting) return;
  if (invoiceDraft.vat.kind === "standard") {
    // No silent default: a missing rate is refused by the check, never
    // quietly read as Germany's 19.
    const rate = $("#inv-rate")?.value;
    invoiceDraft.vat.rate = rate === undefined || rate === "" ? undefined : Number(rate);
  } else {
    const reason = $("#inv-reason")?.value ?? invoiceDraft.vat.reason;
    // A note belongs to its reason: a new reason starts with an empty one.
    invoiceDraft.vat.note = reason === invoiceDraft.vat.reason ? ($("#inv-note")?.value ?? invoiceDraft.vat.note) : "";
    invoiceDraft.vat.reason = reason;
  }
}

/* What the API needs: the draft without the editor's own keys. */
export const invoiceBody = () => Object.fromEntries(Object.entries(invoiceDraft).filter(([k]) => !k.startsWith("_")));

/* ── The paper ─────────────────────────────────────────────────────────── */

const PAPER = {
  de: { invoice: "Rechnung", date: "Rechnungsdatum", supply: "Leistung", due: "Fällig", item: "Position", qty: "Menge", unit: "Einzelpreis", amount: "Betrag", net: "Netto", vat: "USt.", total: "Gesamt", taxNo: "St.-Nr.", vatId: "USt-IdNr.", pay: "Bitte überweisen an IBAN", ref: "Verwendungszweck", missing: "[fehlt]" },
  en: { invoice: "Invoice", date: "Invoice date", supply: "Service", due: "Due", item: "Item", qty: "Qty", unit: "Unit price", amount: "Amount", net: "Net", vat: "VAT", total: "Total", taxNo: "Tax no.", vatId: "VAT ID", pay: "Please transfer to IBAN", ref: "Reference", missing: "[missing]" },
  fr: { invoice: "Facture", date: "Date de facture", supply: "Prestation", due: "Échéance", item: "Désignation", qty: "Qté", unit: "Prix unitaire", amount: "Montant", net: "Net HT", vat: "TVA", total: "Total TTC", taxNo: "N° fiscal", vatId: "N° TVA", pay: "Veuillez virer à l’IBAN", ref: "Référence", missing: "[manquant]" },
  es: { invoice: "Factura", date: "Fecha de factura", supply: "Servicio", due: "Vencimiento", item: "Concepto", qty: "Cant.", unit: "Precio unitario", amount: "Importe", net: "Base", vat: "IVA", total: "Total", taxNo: "NIF", vatId: "NIF-IVA", pay: "Por favor, transfiera al IBAN", ref: "Referencia", missing: "[falta]" },
};
const PAPER_LOCALES = { de: "de-DE", en: "en-GB", fr: "fr-FR", es: "es-ES" };
const pMoney = (cents, cur, lang) => new Intl.NumberFormat(PAPER_LOCALES[lang] || "en-GB", { style: "currency", currency: cur || "EUR" }).format(cents / 100);
const pDate = (s, lang) => {
  const d = new Date(`${String(s || "").slice(0, 10)}T12:00:00`);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(PAPER_LOCALES[lang] || "en-GB", { day: "numeric", month: lang === "de" ? "2-digit" : "short", year: "numeric" }).format(d);
};
const addr = (x) => [x?.addressLine, [x?.postalCode, x?.city].filter(Boolean).join(" ")].filter(Boolean).join(", ");

function paper(check) {
  const pv = check.preview || {};
  const due = invoiceDraft._correcting ? invoiceDraft._correcting.dueDate : pv.dueDate;
  const lang = PAPER[pv.language] ? pv.language : "en";
  const t = PAPER[lang];
  const cur = pv.currency || "EUR";
  const money = (c) => pMoney(c, cur, lang);
  // The unit price is not rounded to cents; the server rounds only the line net.
  const unitMoney = (p) => new Intl.NumberFormat(PAPER_LOCALES[lang] || "en-GB", { style: "currency", currency: cur || "EUR", maximumFractionDigits: 6 }).format(Number(p || 0));
  const iss = profile.issuer || {};
  const rec = invoiceDraft.recipient || {};
  const totals = check.totals || pv.totals;
  const reason = invoiceDraft.vat.kind === "exempt"
    ? [...(profile.reference.exemptionReasons || []), ...(profile.reference.customReasons || [])].find((x) => x.id === invoiceDraft.vat.reason) : null;
  // The VAT ID itself where the invoice needs it, as issueOutgoing prints it:
  // a taxed invoice outside Germany (Art. 226(3)) or a reason that requires it.
  const needsVatId = (invoiceDraft._jur?.ruleSet === "EU" && invoiceDraft.vat.kind === "standard") || !!reason?.requiresIssuerVatId;
  // Mirrors the display issueOutgoing freezes: each identifier its setting
  // shows, the VAT ID forced on where required, and at least one shown.
  const show = profile.profile?.display || {};
  let showVat = needsVatId || (show.issuerVatId !== false && !!iss.vatId);
  let showTax = show.issuerTaxNumber !== false && !!iss.taxNumber;
  if (!showVat && !showTax) {
    if (iss.vatId || !iss.taxNumber) showVat = true;
    else showTax = true;
  }
  const taxIds = [
    showVat ? [t.vatId, iss.vatId || null] : null,
    showTax ? [t.taxNo, iss.taxNumber] : null,
  ].filter(Boolean);
  // Matches vatNoteFor: German text under de, English under every other
  // language; an org's own rule has the one note it was written with.
  const vatNote = !reason ? ""
    : reason.requiresFreeText ? (invoiceDraft.vat.note || "")
    : lang === "de" ? reason.invoiceNote : (reason.invoiceNoteEn ?? reason.invoiceNote);
  const bank = profile.invoiceBank;
  const lines = invoiceDraft.lines;
  const qty = (q) => String(q || "").replace(".", lang === "en" ? "." : ",");
  // translate="no": a browser translating the document would change what the
  // customer is billed for.
  return `<article class="zb-paper" lang="${lang}" translate="no" aria-label="${esc(`${t.invoice} ${pv.number || ""}`)}">
    <header class="zb-paper__head">
      <div><p class="zb-paper__who">${esc(iss.name || "")}</p><p>${esc(addr(iss)) || `<span class="zb-paper__missing">${t.missing}</span>`}</p></div>
      <p class="zb-paper__tax">${profile?.profile?.logo ? `<img class="zb-paper__logo" src="${esc(profile.profile.logo)}" alt="">` : ""}${taxIds.map(([label, value]) => `${esc(label)} ${value ? esc(value) : `<span class="zb-paper__missing">${t.missing}</span>`}`).join("<br>")}</p>
    </header>
    <p class="zb-paper__to">${esc(rec.name || "")}<br>${esc(addr(rec))}</p>
    <h2 class="zb-paper__title">${esc(t.invoice)} ${esc(pv.number || "")}</h2>
    <div class="zb-paper__meta">
      <p><span>${esc(t.date)}</span>${esc(pDate(invoiceDraft.issueDate, lang))}</p>
      <p><span>${esc(t.supply)}</span>${esc(invoiceDraft.supplyPeriod ? `${pDate(invoiceDraft.supplyPeriod.from, lang)} – ${pDate(invoiceDraft.supplyPeriod.to, lang)}` : pDate(invoiceDraft.supplyDate, lang))}</p>
      ${due ? `<p><span>${esc(t.due)}</span>${esc(pDate(due, lang))}</p>` : ""}
    </div>
    <table><thead><tr><th scope="col">${esc(t.item)}</th><th scope="col">${esc(t.qty)}</th><th scope="col">${esc(t.unit)}</th><th scope="col">${esc(t.amount)}</th></tr></thead>
      <tbody>${(totals?.lines || []).map((l, i) => `<tr><td>${esc(l.description || lines[i]?.description || "")}</td><td>${esc(qty(lines[i]?.quantity ?? l.quantity))}</td><td>${esc(unitMoney(lines[i]?.unitPriceNet))}</td><td>${esc(money(l.netCents))}</td></tr>`).join("")}</tbody></table>
    <div class="zb-paper__sum">
      ${totals?.vatCents ? `<div><span>${esc(t.net)}</span><span>${esc(money(totals.netCents))}</span></div>${(totals.buckets || []).filter((b) => b.rate > 0).map((b) => `<div><span>${esc(t.vat)} ${b.rate} %</span><span>${esc(money(b.vatCents))}</span></div>`).join("")}` : ""}
      <div class="is-total"><span>${esc(t.total)}</span><span>${esc(money(totals?.grossCents || 0))}</span></div>
    </div>
    ${vatNote ? `<p class="zb-paper__foot">${esc(vatNote)}</p>` : ""}
    ${bank?.iban ? `<p class="zb-paper__foot">${esc(t.pay)} ${esc(Z.groupIban(bank.iban))}${bank.bic ? `, BIC ${esc(bank.bic)}` : ""}<br>${esc(t.ref)} ${esc(pv.number || "")}</p>` : ""}
  </article>`;
}

/** Ask the API, then draw what is missing and the paper. */
export async function refreshInvoiceCheck() {
  const box = $("#inv-check");
  if (!box || !invoiceDraft || !profile) return;
  readInvoiceEditor();
  const mine = ++checkSeq;
  try {
    const r = await api(`/api/orgs/${org.id}/invoicing/check`, { method: "POST", body: invoiceBody() });
    if (mine !== checkSeq) return;
    // A correction is collected at the original's rate (issue-outgoing.ts), not today's.
    const conv = invoiceDraft._correcting?.conversion ?? r.preview?.conversion;
    const issues = [
      ...r.errors.map((i) => `<div class="zb-note zb-note--a">${Z.icon("error")}<span>${esc(i.message)}${i.legalBasis ? ` <span class="desc">(${esc(i.legalBasis)})</span>` : ""}</span></div>`),
      ...r.warnings.map((i) => `<div class="zb-note">${Z.icon("info")}<span>${esc(i.message)}</span></div>`),
    ];
    box.innerHTML = `${r.ok ? `<p class="zb-hint">${Z.tag("Done")} Every required field is there.</p>` : `<p class="zb-hint" style="margin-top:6px"><b style="color:var(--z-text)">${r.errors.length} thing${r.errors.length === 1 ? "" : "s"} still needed</b></p>`}${issues.join("")}
      ${conv ? `<p class="zb-hint">Collected as ${esc(pMoney(conv.grossCents, conv.to, "en"))} · 1 ${esc(conv.to)} = ${esc(String(conv.rate))} ${esc(conv.from)}</p>` : ""}`;
    $("#inv-paper").innerHTML = paper(r);
    drawSuggestion(r.suggestion);
    const vatInput = $("#inv-r-vat");
    if (vatInput) vatInput.placeholder = vatExample(profile, invoiceDraft.recipient?.country);
    drawVatStatus();
  } catch (e) {
    if (mine !== checkSeq) return;
    box.innerHTML = `<div class="zb-note zb-note--a">${Z.icon("error")}<span>${esc(e.message)}</span></div>`;
    // The last preview no longer matches the form; it could print a VAT note
    // the invoice will not carry.
    const paperEl = $("#inv-paper");
    if (paperEl) paperEl.innerHTML = `<div class="zb-paper"><p>Fix what’s needed on the left to see the invoice.</p></div>`;
  }
}
