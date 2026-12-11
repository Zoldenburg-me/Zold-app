/**
 * The desktop screens: Approvals, Contacts, Members, Invoices and Books. The older views are
 * in views.js; the invoice editor in invoice.js. Each registers into RENDER
 * (the body) and META (title, subtitle, header actions).
 *
 * Rules for what this file shows:
 * - There is no company balance. A company account spends from one member's
 *   own account; only that member sees a figure, labelled as theirs.
 * - A payment run is sent per run, with Face ID or fingerprint (exec-draft,
 *   unchanged). There is no batch send.
 * - Status words follow the record's own state; a run is Sent only when
 *   executed, an invoice Paid only when the API says so.
 */
import {
  $, Z, api, cap, day, esc, eur, gateHtml, maskIban, me, org, plain, reviewOn, roleCan, ROLE_WORD, toast, view, when, ymd, usdSymbol,
} from "./core.js";
import { META, RENDER, invoiceActions, linkBtn, primary, secondary, settlementRows, shortTx, staleBeleg, table } from "./views.js";
import { runLink } from "./payment.js";
import { lineWho } from "./home-model.js";
import { ownerSendsWithoutReview } from "./payment-model.js";

const note = (text, icon = "info", tone = "") => `<div class="zb-note${tone ? ` zb-note--${tone}` : ""}">${Z.icon(icon)}<span>${text}</span></div>`;
const empty = (text) => `<div class="z-card"><p class="empty">${text}</p></div>`;

/* ── Members and payment runs, shared by several screens ─────────────────── */

let members = null;          // this org's, read once per render that needs them
/** This org's members, or [] when the read fails; `{ rethrow: true }` lets the
 *  Members screen show the failure instead of an empty list. */
export async function loadMembers({ rethrow = false } = {}) {
  if (!cap("members.manage").allowed && org.type === "personal") return [];
  try { members = (await api(`/api/orgs/${org.id}/members`)).members; } catch (e) {
    members = [];
    if (rethrow) throw e;
  }
  return members;
}
export function memberName(id) {
  if (id && id === org.memberId) return "you";
  const m = (members || []).find((x) => x.id === id);
  return m ? (m.name || m.email || "a member") : "a member";
}
const memberLabel = (id) => {
  if (id === org.memberId) return me?.name || "You";
  const m = (members || []).find((x) => x.id === id);
  return m?.name || m?.email || "?";
};

export const draftTitle = (d) => (d.lines.length === 1 ? d.lines[0].destination?.displayName || "1 payment" : `${d.lines.length} payments`);
export function draftTotal(d) {
  const parts = Object.entries(d.totals || {}).map(([asset, v]) => (asset === "EUR" ? eur(v) : `${Number(v).toLocaleString("en-GB", { maximumFractionDigits: 6 })} ${asset === "USDC" ? usdSymbol : /^EURe$/i.test(asset) ? "EURe" : asset}`));
  return parts.join(" + ");
}
export function draftTag(d) {
  return {
    DRAFT: Z.tag("Draft"), PENDING_REVIEW: Z.tag("Waiting for review"), INVALID_DATA: Z.tag("Needs fixing"),
    REJECTED: Z.tag("Sent back", "amber"), REVIEWED: Z.tag("Approved"), EXECUTING: Z.tag("Sending", "pink"),
    // The API marks a run executed only once every transfer in it is paid (routes/business/state.ts).
    EXECUTED: Z.tag("Paid"), FAILED: Z.tag("Failed"), CANCELLED: Z.tag("Cancelled"),
  }[d.state] || "";
}
/** Four eyes, as the API's canReviewDraft says it. */
export function mayReview(d) {
  if (!roleCan(org.role, "approve")) return { allowed: false, reason: `As ${(ROLE_WORD[org.role] || "a member").toLowerCase()} you can’t approve payments. An owner or admin can.` };
  if (d.createdByMemberId === org.memberId) return { allowed: false, reason: "You drafted this, so someone else has to approve it." };
  return { allowed: true };
}

/* ==========================================================================
   Approvals (the payments view)
   ========================================================================== */

const AP_TABS = [
  ["waiting", "Waiting", (d) => d.state === "PENDING_REVIEW"],
  ["approved", "Approved", (d) => ["REVIEWED", "EXECUTING"].includes(d.state)],
  ["fixing", "Needs fixing", (d) => ["INVALID_DATA", "REJECTED"].includes(d.state)],
  ["drafts", "Drafts", (d) => d.state === "DRAFT"],
  ["sent", "Sent", (d) => ["EXECUTED", "FAILED"].includes(d.state)],
  ["cancelled", "Cancelled", (d) => d.state === "CANCELLED"],
];
export const ap = { tab: "waiting", drafts: [] };

META.payments = () => ({
  title: reviewOn() ? "Approvals" : "Payments",
  sub: reviewOn()
    ? "Whoever drafts a payment can’t approve it. Bank details are checked again before sending."
    : `Draft a payment, then send it with your ${Z.passkeyName()}.`,
  actions: roleCan(org.role, "propose") ? linkBtn("New payment", "send", "arrow_outward", "primary") : "",
});

function apRow(d) {
  const may = mayReview(d);
  const lines = `${d.lines.length} line${d.lines.length === 1 ? "" : "s"} · drafted by ${memberName(d.createdByMemberId)}`;
  const reviewer = d.reviewedByMemberId ? memberName(d.reviewedByMemberId)
    : d.state === "PENDING_REVIEW" ? (may.allowed ? "you" : "an owner or admin") : "";
  let act = "";
  if (d.state === "PENDING_REVIEW" && may.allowed) act = `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="draft-detail" data-id="${esc(d.id)}">Review<span class="z-sr">: ${esc(draftTitle(d))}</span></button>`;
  if (d.state === "REVIEWED" && roleCan(org.role, "sign")) act = `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="exec-draft" data-id="${esc(d.id)}">Send<span class="z-sr">: ${esc(draftTitle(d))}</span></button>`;
  if (d.state === "DRAFT" && roleCan(org.role, "propose")) {
    act = reviewOn()
      ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="submit-draft" data-id="${esc(d.id)}">Submit<span class="z-sr">: ${esc(draftTitle(d))}</span></button>`
      : roleCan(org.role, "sign") ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="exec-draft" data-id="${esc(d.id)}">Send<span class="z-sr">: ${esc(draftTitle(d))}</span></button>` : "";
  }
  // A company's bank run: the owner's signature is the approval (Q8).
  if (ownerSendsWithoutReview(org?.entity, d)) {
    act = roleCan(org.role, "sign") ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="exec-draft" data-id="${esc(d.id)}">Send<span class="z-sr">: ${esc(draftTitle(d))}</span></button>` : "";
  }
  const cap1 = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  return `<tr>
    <td><span class="z-tbl__who">${Z.avatar({ name: memberLabel(d.createdByMemberId) })}<span><button type="button" class="z-tbl__link" data-act="draft-detail" data-id="${esc(d.id)}">${esc(draftTitle(d))}</button><span class="zb-sub2">${esc(lines)} · ${runLink(d.id, `Details<span class="z-sr">: ${esc(draftTitle(d))}</span>`)}</span></span></span></td>
    <td>${reviewer ? esc(cap1(reviewer)) : '<span class="z-dim">None yet</span>'}</td>
    <td>${draftTag(d)}</td>
    <td class="z-tbl__num"><span class="z-amount">−${esc(draftTotal(d))}</span></td>
    <td><div class="zb-cellact">${act}</div></td></tr>`;
}

RENDER.payments = async () => {
  const [{ drafts }] = await Promise.all([api(`/api/orgs/${org.id}/drafts`), loadMembers()]);
  ap.drafts = drafts;
  const approvals = reviewOn();
  // Drafts only when there are some; without approvals, no review tabs.
  const tabs = AP_TABS.filter(([k, , f]) => (k === "drafts" || k === "cancelled" ? drafts.some(f) : approvals || k === "sent" || drafts.some(f)));
  if (!tabs.some(([k]) => k === ap.tab)) ap.tab = tabs[0][0];
  const [, , inTab] = AP_TABS.find(([k]) => k === ap.tab);
  const list = drafts.filter(inTab).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const pills = `<div class="zb-pills" role="group" aria-label="Show">${tabs.map(([k, label, f]) => `<button type="button" class="zb-pill" data-act="ap-tab" data-tab="${k}" aria-current="${k === ap.tab}">${esc(label)} <b>${drafts.filter(f).length}</b></button>`).join("")}</div>`;
  const notes = [
    ...drafts.filter((d) => d.state === "INVALID_DATA").map((d) => {
      const bad = new Set(d.invalidLineIds || []);
      const names = d.lines.filter((l) => bad.has(l.id)).map((l) => l.destination?.displayName).filter(Boolean);
      const who = names.join(", ") || "A payee";
      return note(`${who === draftTitle(d) ? "" : `${esc(draftTitle(d))}: `}${esc(who)}’s bank details changed after this was drafted. Check them before it can be approved.`, "warning", "a");
    }),
    ...drafts.filter((d) => d.state === "REJECTED").map((d) => note(`${esc(draftTitle(d))}: sent back by ${esc(memberName(d.reviewedByMemberId))}${d.rejectedReason ? `: “${esc(plain(d.rejectedReason))}”` : "."}`, "undo", "a")),
    ...drafts.filter((d) => d.state === "PENDING_REVIEW" && d.createdByMemberId === org.memberId).map((d) => note(`${esc(draftTitle(d))}: you drafted it, so someone else has to approve it.`, "lock")),
  ];
  return `${approvals || cap("transfers.approvals").allowed ? "" : gateHtml("transfers.approvals")}
    <div class="zb-bar">${pills}</div>
    ${list.length
      ? table([["Payment"], ["Reviewer"], ["Status"], ["Total", "z-tbl__num"], [""]], list.map(apRow))
      : empty(ap.tab === "waiting" ? "Nothing waiting for review." : "No payment runs here.")}
    ${notes.length ? `<div class="zb-notes">${notes.join("")}</div>` : ""}`;
};

/* ==========================================================================
   Contacts
   ========================================================================== */

META.contacts = () => ({
  title: "Contacts",
  sub: "People and companies you pay. Payments read their bank details from here.",
  actions: roleCan(org.role, "contacts") ? primary("Add contact", 'data-act="new-contact"', "person_add") : "",
});

export const ct = { contacts: [], drafts: [] };

/** A contact's payments: the lines of sent runs that paid them. */
export function contactPayments(c) {
  return ct.drafts.filter((d) => d.state === "EXECUTED")
    .flatMap((d) => d.lines.filter((l) => l.contactId === c.id).map((l) => ({ at: d.updatedAt, amount: l.amount, asset: l.asset })))
    .sort((a, b) => b.at.localeCompare(a.at));
}

RENDER.contacts = async () => {
  const [{ contacts }, dr] = await Promise.all([
    api(`/api/orgs/${org.id}/contacts`),
    cap("transfers.drafts").allowed ? api(`/api/orgs/${org.id}/drafts`).catch(() => ({ drafts: [] })) : Promise.resolve({ drafts: [] }),
  ]);
  ct.contacts = contacts;
  ct.drafts = dr.drafts;
  if (!contacts.length) return empty("No contacts yet. Add the people and companies you pay.");
  const rows = [...contacts].sort((a, b) => a.name.localeCompare(b.name)).map((c) => {
    const b = c.bankAccounts[0];
    const n = contactPayments(c).length;
    return `<tr><td><span class="z-tbl__who">${Z.avatar({ name: c.name })}<button type="button" class="z-tbl__link" data-act="contact-detail" data-id="${esc(c.id)}">${esc(c.name)}</button></span></td>
      <td class="z-mono" translate="no">${b?.iban ? esc(maskIban(b.iban)) : b ? esc(b.accountNumber || b.mobile || "") : c.wallets[0] ? esc(`${c.wallets[0].address.slice(0, 8)}…${c.wallets[0].address.slice(-4)}`) : '<span class="z-dim">No details</span>'}</td>
      <td class="z-dim">${n ? `${n} payment${n === 1 ? "" : "s"}` : "No payments yet"}</td></tr>`;
  });
  return table([["Name"], ["IBAN"], ["History"]], rows);
};

/* ==========================================================================
   Members
   ========================================================================== */

META.members = () => ({
  title: "Members",
  sub: `${reviewOn() ? "Whoever proposes a payment can’t approve it. " : ""}The company always keeps at least one owner.`,
  actions: roleCan(org.role, "members") ? primary("Invite member", 'data-act="invite"', "person_add") : "",
});

/* A company's owners sign its payments; elsewhere the payer sends them. */
const CHIPS = () => [["propose", "Propose"], ["approve", "Approve"], ["sign", org.entity === "company" ? "Sign" : "Send"]];
RENDER.members = async () => {
  if (!cap("members.manage").allowed) return gateHtml("members.manage");
  const list = await loadMembers({ rethrow: true });
  const iAmOwner = org.role === "owner";
  const mayManage = roleCan(org.role, "members");
  const rows = list.map((m) => {
    const you = m.id === org.memberId;
    const name = m.name || m.email || "Member";
    const roles = Object.keys(ROLE_WORD).filter((r) => r !== "owner" || iAmOwner || m.role === "owner");
    const role = !you && m.status !== "deactivated"
      ? `<label class="z-sr" for="role-${esc(m.id)}">Role of ${esc(name)}</label><select class="zb-inline" id="role-${esc(m.id)}" data-role-of="${esc(m.id)}" data-was="${esc(m.role)}"${(m.role === "owner" && !iAmOwner) || !mayManage ? " disabled" : ""}>${roles.map((r) => `<option value="${r}"${r === m.role ? " selected" : ""}>${ROLE_WORD[r]}</option>`).join("")}</select>`
      : esc(ROLE_WORD[m.role] || m.role);
    const chips = CHIPS().map(([k, w]) => `<span class="zb-chip${roleCan(m.role, k) ? "" : " zb-chip--off"}">${w}<span class="z-sr">${roleCan(m.role, k) ? "" : ": no"}</span></span>`).join("");
    const status = m.status === "active" ? Z.tag("Active") : m.status === "invited" ? Z.tag("Waiting") : Z.tag("Off");
    const act = you || !mayManage ? "" : m.status === "active"
      ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="deactivate" data-id="${esc(m.id)}">Remove<span class="z-sr">: ${esc(name)}</span></button>`
      : m.status === "deactivated" ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="reactivate" data-id="${esc(m.id)}">Add back<span class="z-sr">: ${esc(name)}</span></button>` : "";
    const sub = you ? "you" : m.status === "invited" && m.inviteExpiresAt ? [m.name ? m.email : "", `invite ends ${day(m.inviteExpiresAt)}`].filter(Boolean).join(" · ") : m.email || "";
    return `<tr><td><span class="z-tbl__who">${Z.avatar({ name, tone: you ? "p" : "n" })}<span>${esc(name)}<span class="zb-sub2">${esc(sub)}</span></span></span></td>
      <td>${role}</td><td><div class="zb-chips">${chips}</div></td><td>${status}</td><td><div class="zb-cellact">${act}</div></td></tr>`;
  });
  return {
    html: table([["Member"], ["Role"], ["Can"], ["Status"], [""]], rows),
    bind(box) {
      box.querySelectorAll("[data-role-of]").forEach((sel) => {
        sel.onchange = async () => {
          sel.disabled = true;
          try {
            await api(`/api/orgs/${org.id}/members/${sel.dataset.roleOf}`, { method: "PATCH", body: { role: sel.value } });
            sel.dataset.was = sel.value;
            Z.announce(`Role changed to ${ROLE_WORD[sel.value]}.`);
            const chips = sel.closest("tr").querySelector(".zb-chips");
            chips.querySelectorAll(".zb-chip").forEach((c, i) => c.classList.toggle("zb-chip--off", !roleCan(sel.value, CHIPS()[i][0])));
          } catch (e) {
            sel.value = sel.dataset.was;
            toast(plain(e.message), true);
          } finally { sel.disabled = false; }
        };
      });
    },
  };
};

/* ==========================================================================
   Invoices
   ========================================================================== */

const INV_FILTERS = [["open", "Open"], ["paid", "Paid"], ["overdue", "Overdue"], ["replaced", "Replaced"]];
export const iv = { filter: "open", side: "issued", invoices: [] };

/* Who an invoice is to or from. A draft made from receipts has no recipient
   yet: it is named after the contact whose payments it collects. */
export const invWho = (i) => {
  if (i.direction !== "outgoing") return i.supplier?.orgName || "Waiting for your supplier";
  return i.issued?.recipient?.name || i.fromReceipts?.payerName || "Customer";
};
const monthWord = (m) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric" });

export function invWord(i) {
  if (i.state === "DRAFT") return "DRAFT";
  if (["PAID", "RECONCILED"].includes(i.state)) return "PAID";
  if (i.state === "REPLACED") return "REPLACED";
  if (i.state === "PAYING") return "IN FLIGHT";
  if (i.state === "LINK_CREATED") return "WAITING";
  return i.overdue ? "OVERDUE" : "OPEN";
}
export const invAmount = (i) => (i.issued && Number.isFinite(i.issued.grossCents)
  ? { value: i.issued.grossCents / 100, currency: i.issued.currency || "EUR" }
  : { value: Number(i.total) || 0, currency: i.currency || "EUR" });
const invIn = (f, i) => {
  const w = invWord(i);
  return f === "paid" ? w === "PAID" : f === "overdue" ? w === "OVERDUE" : f === "replaced" ? w === "REPLACED" : w !== "PAID" && w !== "REPLACED";
};

META.invoices = () => ({
  title: "Invoices",
  sub: "",
  actions: cap("invoices").allowed && roleCan(org.role, "invoices")
    ? `${secondary("Collect receipts", 'data-act="collect-receipts"', "account_balance_wallet")}${secondary("Request an invoice", 'data-act="new-invoice"', "move_to_inbox")}${primary("Issue invoice", 'data-act="issue-invoice"', "add")}`
    : "",
});

RENDER.invoices = async () => {
  if (!cap("invoices").allowed) return gateHtml("invoices");
  const { invoices, payLink } = await api(`/api/orgs/${org.id}/invoices`);
  iv.invoices = invoices;
  iv.payLink = payLink;
  const bySide = invoices.filter((i) => (iv.side === "issued" ? i.direction === "outgoing" : i.direction !== "outgoing"));
  const list = bySide.filter((i) => invIn(iv.filter, i));
  const pills = `<div class="zb-pills" role="group" aria-label="Show">${INV_FILTERS.map(([k, w]) => `<button type="button" class="zb-pill" data-act="inv-filter" data-f="${k}" aria-current="${k === iv.filter}">${w} <b>${bySide.filter((i) => invIn(k, i)).length}</b></button>`).join("")}</div>`;
  const sides = `<div class="zb-pills" role="group" aria-label="Whose">${[["issued", "Issued by you"], ["suppliers", "From suppliers"]].map(([k, w]) => `<button type="button" class="zb-pill" data-act="inv-side" data-s="${k}" aria-current="${k === iv.side}">${w}</button>`).join("")}</div>`;
  const withActs = list.some((i) => invoiceActions(i, iv.payLink));
  const rows = list.map((i) => {
    const out = i.direction === "outgoing";
    const w = invWord(i);
    const who = invWho(i);
    const num = (out ? i.issued?.number : i.supplier?.invoiceNumber) || "";
    const a = invAmount(i);
    const fig = w === "WAITING" ? '<span class="z-dim">Not filled in</span>'
      : w === "PAID" ? Z.amount({ value: a.value, currency: a.currency, direction: out ? "in" : "out" })
        : `<span class="z-amount">${esc(Z.formatMoney(a.value, a.currency))}</span>`;
    // The whole row opens the invoice; the number is its one keyboard stop.
    const label = esc(num) || (w === "DRAFT" ? "Not issued" : "Open");
    return `<tr data-act="invoice-detail" data-id="${esc(i.id)}"><td class="z-mono"><button type="button" class="z-tbl__link" data-act="invoice-detail" data-id="${esc(i.id)}">${label}<span class="z-sr">, ${esc(who)}</span></button></td>
      <td><span class="z-tbl__who">${Z.avatar({ name: who })}<span>${esc(who)}</span></span></td>
      <td class="${w === "OVERDUE" ? "zb-due--late" : "z-dim"}">${i.dueDate ? esc(day(ymd(i.dueDate))) : "None"}</td>
      <td>${Z.tag(w)}</td>
      <td class="z-tbl__num">${fig}</td>
      ${withActs ? `<td><div class="zb-cellact">${invoiceActions(i, iv.payLink)}</div></td>` : ""}</tr>`;
  });
  return `<div class="zb-bar">${pills}${sides}</div>
    ${list.length ? table([["Number"], [iv.side === "issued" ? "Customer" : "Supplier"], ["Due"], ["Status"], ["Amount", "z-tbl__num"], ...(withActs ? [[""]] : [])], rows)
      : empty(bySide.length ? "No invoices match that filter." : iv.side === "issued" ? "No invoices issued yet." : "No supplier invoices yet. Request one with a link.")}
    <div class="zb-notes">${iv.side === "issued" && payLink?.reason ? note(esc(plain(payLink.reason))) : ""}${note(`An invoice marks itself paid when a bank transfer with its number arrives. Your details on every invoice come from the <a href="?view=invoicing-settings" data-view-link="invoicing-settings">invoicing profile</a>.`, "auto_awesome")}</div>`;
};

/* A draft made from wallet receipts: each receipt it bills, then the payer's
   rows of that month it leaves out, each with the reason. */
function receiptDraftSections(i) {
  // An unpriced token is booked as SYMBOL@chain:address; the symbol is enough here.
  const tokenWord = (asset) => String(asset).split("@")[0];
  const fr = i.fromReceipts;
  const lines = i.lines.filter((l) => l.receipt);
  const billed = lines.length
    ? `<dl class="z-kv z-card">${lines.map((l) => `<div><dt>${esc(day(l.receipt.at))} · ${esc(l.receipt.amount)} ${esc(l.receipt.asset)} · ${shortTx(l.receipt.txHash)}</dt><dd class="z-fig">${esc(eur(l.receipt.eurCents / 100))}</dd></div>`).join("")}</dl>`
    : '<p class="zb-hint">No receipt of this month can be invoiced.</p>';
  const left = fr.excluded.length
    ? `<section><h3 class="z-eyebrow" style="margin-bottom:8px">Not included</h3>
        <ul class="z-list z-card">${fr.excluded.map((x) => `<li class="zb-left"><div>${esc(day(x.at))} · ${esc(x.amount)} ${esc(tokenWord(x.asset))}${x.txHash ? ` · ${shortTx(x.txHash)}` : ""}</div><p class="desc">${esc(x.reason)}</p></li>`).join("")}</ul></section>`
    : "";
  const gap = fr.mismatchCents
    ? note(`At this payer’s VAT rate no net amount plus VAT adds up to ${esc(eur(Number(i.total)))}, so the invoice would differ from the money by ${esc(eur(Math.abs(fr.mismatchCents) / 100))}. It can’t be issued from here.`, "warning", "a")
    : "";
  const behind = (fr.syncWarnings || []).length
    ? note(`This month may be incomplete: ${fr.syncWarnings.map(esc).join(" ")} Collect the month again once the wallets have caught up.`, "warning", "a")
    : "";
  return `${behind}<section><h3 class="z-eyebrow" style="margin-bottom:8px">Receipts, at their value on arrival</h3>${billed}</section>${left}${gap}
    ${note("Issuing gives it the next invoice number and today’s date, and marks it paid by these receipts. Collected " + esc(when(fr.runAt)) + ".", "info")}`;
}

/* Where the supplier asked to be paid, each value in full with Copy: one
   wrong character sends the money elsewhere. */
const copyRow = (label, value, shown = value) => `<div><dt>${esc(label)}</dt><dd><div class="zb-safe-addr">
    <span class="z-mono" translate="no">${esc(shown)}</span>
    <button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="copy-text" data-text="${esc(value)}" data-said="${esc(label)} copied">${Z.icon("content_copy")}<span>Copy</span></button></div></dd></div>`;
function payToHtml(p) {
  const rows = p.kind === "wallet"
    ? [copyRow("Wallet address", p.address || ""), `<div><dt>Network</dt><dd>${esc(p.chainName || `Chain ${p.chainId}`)}</dd></div>`,
      ...(p.asset === "USDC" ? [`<div><dt>Paid in</dt><dd>USDC</dd></div>`] : [])]
    : [copyRow("Account holder", p.bank?.holderName || ""),
      copyRow("IBAN", p.bank?.iban || "", Z.groupIban(p.bank?.iban || "")),
      ...(p.bank?.bic ? [copyRow("BIC", p.bank.bic)] : [])];
  return `<section><h3 class="z-eyebrow" style="margin-bottom:8px">How the supplier wants to be paid</h3><dl class="z-kv z-card">${rows.join("")}</dl></section>`;
}

// The More menu opens rightwards from its button, or leftwards where that
// would run past the drawer (the actions row wraps, so either can happen).
// toggle does not bubble: listened for in the capture phase.
document.addEventListener("toggle", (e) => {
  const d = e.target;
  if (!d.classList?.contains("zb-more-menu") || !d.open) return;
  const list = d.querySelector(".zb-more-menu__list");
  list.classList.remove("zb-more-menu__list--end");
  const edge = (d.closest(".z-sheet, .z-dialog") ?? document.documentElement).getBoundingClientRect().right;
  if (list.getBoundingClientRect().right > edge) list.classList.add("zb-more-menu__list--end");
}, true);

/** The drawer's rarer actions, behind "More": a correction replaces an open
 *  or paid invoice (POST …/correct), the states the API accepts, for a member
 *  who may issue. Not in the list's rows: it is not what a row is opened for. */
function moreMenu(i) {
  const correct = i.direction === "outgoing" && i.issued && !i.replacedBy && ["SUBMITTED", "PAID"].includes(i.state) && roleCan(org.role, "invoices");
  if (!correct) return "";
  return `<details class="zb-more-menu"><summary class="z-btn z-btn--secondary z-btn--sm">${Z.icon("more_horiz")}<span class="z-sr">More actions</span></summary>
    <div class="zb-more-menu__list"><button type="button" class="zb-more-menu__item" data-act="correct-invoice" data-id="${esc(i.id)}">${Z.icon("edit")}<span>Issue corrected invoice</span></button></div></details>`;
}

/** One invoice in a drawer: its parties, what it is for, how it was paid. */
export function invoiceDrawer(i, trigger) {
  const out = i.direction === "outgoing";
  const a = invAmount(i);
  const isDraft = i.state === "DRAFT";
  const who = out ? invWho(i) : i.supplier?.orgName || "Not filled in yet";
  const num = (out ? i.issued?.number : i.supplier?.invoiceNumber) || "";
  const rows = isDraft ? [
    ["Payer", who],
    ["Addressed to", i.fromReceipts.recipientName || "Set in the payer rule"],
    ["Tax line", i.fromReceipts.vat ? (i.fromReceipts.vat.kind === "standard" ? `${i.fromReceipts.vat.rate}% VAT, contained in what was received` : `No VAT (${i.fromReceipts.vat.reason.replace(/_/g, " ")})`) : "Set in the payer rule"],
    ["Receipts of", monthWord(i.fromReceipts.month)],
    ["Total received", Z.formatMoney(a.value, a.currency)],
    ["Number and date", "Given when you issue it"],
  ] : [
    ["Number", num || "None"],
    [out ? "Customer" : "Supplier", who],
    ["Amount", Z.formatMoney(a.value, a.currency)],
    // What a euro invoice paid in USDC sends, and the rate fixed at Pay, for the books.
    ...(i.payment?.payAs ? [[i.state === "PAYING" ? "Paying in USDC" : "Paid in USDC", `${i.payment.payAs.amount} USDC at ${i.payment.payAs.usdPerEur} USD per EUR, ${i.payment.payAs.rateProvider} rate of ${day(ymd(i.payment.payAs.fixedAt))}`]] : []),
    ["Due", i.dueDate ? day(ymd(i.dueDate)) : "None"],
    ...(i.issued?.corrects ? [["Corrects", `${i.issued.corrects.number} of ${day(ymd(i.issued.corrects.issueDate))}`]] : []),
    ...(i.replacedBy ? [["Replaced by", `${i.replacedBy.number} of ${day(ymd(i.replacedBy.issueDate))}`]] : []),
  ];
  document.getElementById("inv-drawer")?.remove();
  document.body.insertAdjacentHTML("beforeend", Z.overlay({
    id: "inv-drawer", title: isDraft ? `Draft for ${monthWord(i.fromReceipts.month)}` : num ? `Invoice ${num}` : "Invoice",
    body: `<div class="z-sheet__body"><div>${Z.tag(invWord(i))}</div>
      <dl class="z-kv z-card">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
      ${!out && i.payTo ? payToHtml(i.payTo) : ""}
      ${isDraft ? receiptDraftSections(i) : i.settlements?.length ? settlementRows(i.settlements) : ""}
      <div class="zb-actions" style="margin-top:0">${out && i.issued ? `<a class="z-btn z-btn--secondary z-btn--sm" href="/invoice/own?org=${encodeURIComponent(org.id)}&amp;id=${encodeURIComponent(i.id)}" target="_blank" rel="noopener">${Z.icon("print")}<span>View, print or save as PDF</span><span class="z-sr"> (opens in a new tab)</span></a>` : ""}${i.linkKept && roleCan(org.role, "invoices") ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="invoice-link" data-id="${esc(i.id)}">${Z.icon("link")}<span>Copy link</span></button>` : ""}${invoiceActions(i, iv.payLink)}${moreMenu(i)}</div></div>`,
  }));
  Z.openOverlay("inv-drawer", trigger);
}

/* ==========================================================================
   Books
   ========================================================================== */

export const bk = { month: null, lines: [], chart: null };

META.books = () => ({
  title: "Statement",
  sub: bk.month ? `${new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" }).format(new Date(`${bk.month}-15T12:00:00`))} · every euro in and out, with its booking receipt` : "Every euro in and out, with its booking receipt",
  actions: cap("export.ledger").allowed
    ? `${roleCan(org.role, "categorise") ? secondary("Create receipts", 'data-act="export-prepare"', "receipt") : ""}${secondary("Receipts as ZIP", 'data-act="export-zip"', "folder_zip")}${secondary("Lexware CSV", 'data-act="export-csv"', "download")}`
    : "",
});

RENDER.books = async () => {
  if (!cap("ledger.transactions").allowed) return gateHtml("ledger.transactions");
  const first = await api(`/api/orgs/${org.id}/bookkeeping/statement`);
  const months = first.months.length ? first.months : [new Date().toISOString().slice(0, 7)];
  if (!bk.month || !months.includes(bk.month)) bk.month = months[0];
  const [d, chart, mem] = await Promise.all([
    api(`/api/orgs/${org.id}/bookkeeping/statement?month=${encodeURIComponent(bk.month)}`),
    cap("coa.manage").allowed ? api(`/api/orgs/${org.id}/chart-of-accounts`).then((r) => r.accounts).catch(() => null) : Promise.resolve(null),
    loadMembers(),
  ]);
  bk.lines = d.lines;
  bk.chart = chart;
  // The header names the month; drawn again now that it is known, if Books is still shown.
  if (view === "books") $("#view-sub").textContent = META.books().sub;
  const monthName = (m) => new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" }).format(new Date(`${m}-15T12:00:00`));
  const pills = `<div class="zb-pills" role="group" aria-label="Month">${months.slice(0, 6).map((m) => `<button type="button" class="zb-pill" data-act="bk-month" data-m="${esc(m)}" aria-current="${m === bk.month}">${esc(monthName(m))}</button>`).join("")}</div>`;
  const mayMark = roleCan(org.role, "categorise");
  const rows = [...d.lines].sort((a, b) => b.valueDate.localeCompare(a.valueDate)).map((l) => {
    const inbound = l.amountCents >= 0;
    const who = lineWho(l);
    const cat = l.ownTransfer
      ? `Between my own accounts<span class="zb-sub2">Not income or an expense</span>${mayMark ? `<button type="button" class="zb-memo" data-act="bk-own" data-id="${esc(l.id)}" data-own="false">Undo<span class="z-sr">: ${esc(who)} is not between my own accounts</span></button>` : ""}`
      : chart
      ? `<label class="z-sr" for="cat-${esc(l.id)}">Category for ${esc(who)}, ${esc(day(ymd(l.valueDate)))}</label><select class="zb-inline" id="cat-${esc(l.id)}" data-cat-of="${esc(l.id)}" data-was="${esc(l.accountCode || "")}"${mayMark ? "" : " disabled"}>
          ${l.accountCode ? "" : '<option value="" selected>Choose…</option>'}${chart.map((c) => `<option value="${esc(c.code)}"${c.code === l.accountCode ? " selected" : ""}>${esc(plain(c.name))}</option>`).join("")}</select>`
      : l.accountCode ? esc(l.accountCode) : '<span class="z-dim">None</span>';
    const markOwn = !l.ownTransfer && l.ownTransferAllowed && mayMark
      ? `<button type="button" class="zb-memo" data-act="bk-own" data-id="${esc(l.id)}" data-own="true">Between my own accounts<span class="z-sr">: ${esc(who)}, ${esc(day(ymd(l.valueDate)))}</span></button>` : "";
    const memo = !mayMark ? esc(l.note || "")
      : l.note
      ? `<button type="button" class="zb-memo zb-memo--set" data-act="bk-memo" data-id="${esc(l.id)}">${esc(l.note)}<span class="z-sr">, change the memo</span></button>`
      : `<button type="button" class="zb-memo" data-act="bk-memo" data-id="${esc(l.id)}">${Z.icon("edit_note")}Add memo<span class="z-sr"> for ${esc(who)}</span></button>`;
    const beleg = l.documentCode
      ? `<a class="zb-beleg" href="${esc(l.documentUrl)}" target="_blank" rel="noopener">${Z.icon("attach_file")}Receipt<span class="z-sr"> ${esc(l.documentCode)} (opens in a new tab)</span></a>`
      : l.belegStale ? staleBeleg(l, mayMark, who)
      : mayMark ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="line-beleg" data-line="${esc(l.id)}">Create<span class="z-sr"> a booking receipt for ${esc(who)}</span></button>` : '<span class="z-dim">None yet</span>';
    return `<tr><td class="z-dim">${esc(day(ymd(l.valueDate)))}</td>
      <td><span class="z-tbl__who">${Z.avatar({ name: who })}<span>${esc(who)}${l.reference && l.reference !== l.note ? `<span class="zb-sub2">${esc(l.reference)}</span>` : ""}</span></span></td>
      <td>${memo}</td><td>${cat}${markOwn}</td><td>${beleg}${l.unexecuted ? ` ${Z.tag("Unproven", "amber")}` : ""}</td>
      <td class="z-tbl__num">${Z.amount({ value: Math.abs(l.amountCents) / 100, direction: inbound ? "in" : "out" })}</td></tr>`;
  });
  const accountants = (mem || []).filter((m) => m.role === "accountant" && m.status === "active");
  const who = accountants.length
    ? `Your accountant${accountants.length > 1 ? "s" : ""}, ${esc(accountants.map((m) => m.name || m.email).join(", "))}, can read the books and export on their own.`
    : "Invite your accountant as a member with the Accountant role: they can read the books and export on their own.";
  return {
    html: `${d.swapsHaveExecuted ? "" : `<div class="banner warn">${Z.icon("science")}<span>${esc(plain(d.note || ""))}</span></div>`}
      <div class="zb-bar">${pills}</div>
      ${rows.length ? table([["Date"], ["Who"], ["Memo"], ["Category"], ["Receipt"], ["Amount", "z-tbl__num"]], rows)
        : empty(`No money moved in ${esc(monthName(bk.month))}. Lines appear once money moves on an account backed by a member’s own account.`)}
      <div class="zb-notes"><div class="zb-note">${Z.icon("person")}<span>${who}</span>
        ${linkBtn("Connections", "integrations", "hub")}${cap("coa.manage").allowed ? linkBtn("Chart of accounts", "coa") : ""}</div>
        <div class="zb-note">${Z.icon("more_horiz")}<span>Also in your books:
          <a href="?view=ledger" data-view-link="ledger">every transaction</a>${cap("assets.costBasis").allowed ? `, <a href="?view=assets" data-view-link="assets">holdings and tax lots</a>, <a href="?view=gains" data-view-link="gains">realised gains</a>` : ""},
          <a href="?view=wallets" data-view-link="wallets">imported wallets</a> and the
          <a href="?view=export" data-view-link="export">month’s statement lines</a>.</span></div></div>`,
    bind(box) {
      box.querySelectorAll("[data-cat-of]").forEach((sel) => {
        sel.onchange = async () => {
          if (!sel.value) return;
          sel.disabled = true;
          try {
            await api(`/api/orgs/${org.id}/ledger/${sel.dataset.catOf}`, { method: "PATCH", body: { accountCode: sel.value } });
            sel.dataset.was = sel.value;
            sel.querySelector('option[value=""]')?.remove();
            Z.announce("Category saved.");
          } catch (e) {
            sel.value = sel.dataset.was;
            toast(plain(e.message), true);
          } finally { sel.disabled = false; }
        };
      });
    },
  };
};
