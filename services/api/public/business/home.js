/**
 * Home of the business console, top to bottom: the command box (search,
 * slash commands, and two questions it answers from your own records), the balance with the IBAN and
 * four round actions, what needs you, the accounts, invoices and payments at a
 * glance, the latest statement lines, then money in and out and who paid and
 * who got paid.
 *
 * Rules for what this file shows:
 * - There is no company balance. Only the account backed by YOUR own account
 *   shows a figure; another names the member who backs it.
 * - Money in and out is summed from the statement lines Books counts: not a
 *   move between the org's own accounts, not an unproven conversion. An org
 *   without Books gets no chart, never a row of zeros.
 * - Money out is Sent, never Paid: the bank's confirmation is not on a line.
 * - A round action is drawn only where the person may use it: the same
 *   capability and role checks as its screen.
 * - Security and the set-up list speak only for the company login in its own
 *   company, from what Access reads (access-model.js).
 */
import { $, Z, api, cap, day, ensureMe, esc, eur, gateHtml, maskIban, masked, me, org, ownSafe, readHealth, refreshMe, reviewOn, roleCan, safeAddressHtml, view, when, ymd } from "./core.js";
import { META, RENDER, linkBtn, moneriumLink } from "./views.js";
import { setTopBalance, submittedInvoices, waitingForMe } from "./nav.js";
import { draftTag, draftTitle, draftTotal, invAmount, invWho, loadMembers, memberName } from "./screens.js";
import { APP_LINKS, isOwnCompanyOrg, loadAccess } from "./access-model.js";
import { companyBalance, countedLines, lineWho, hasIban, assetTotals, lastMonth, localDay, monthIn, monthSummary, noIbanStep, owedInvoices, payingInvoices, pendingRuns, securityRows, setupOpen, setupSteps, submitFor, topBy, unreadOf } from "./home-model.js";
import { runLink } from "./payment.js";
import { openSearch } from "./search.js";
import { companyKeysHere, companySteps } from "./org-monerium-model.js";
import { runIdForLine } from "./payment-model.js";

const DAY = 86400000;
/* "Sep", not the "Sept" some locales give, to match dates elsewhere in the app. */
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const BAR_MAX_PX = 120;
const TOP_N = 4;
const ACTIVITY_ROWS = 8;
/* Access reads the chain; a slow read leaves out Security and Set up rather than hold up Home. */
const ACCESS_WAIT_MS = 4000;
const PERIODS = [["30d", "Last 30 days"], ["month", "This month"], ["3m", "3 months"]];
const LINE_WORD = { sepa_in: "Received", sepa_out: "Sent", sepa_out_reversal: "Refunded", crypto_converted: "Received", crypto_held: "Received", eure_in: "Received", sweep: "Done" };

/* What the page remembers between redraws of one section. */
const hs = { period: "30d", tab: "all", month: null };

const isoDay = (d) => d.toISOString().slice(0, 10);
export const cents = (lines, dir) => lines.reduce((n, l) => n + (dir === "in" ? Math.max(l.amountCents, 0) : Math.max(-l.amountCents, 0)), 0);
const sumEur = (d) => Number(d.totals?.EUR || d.totals?.EURe || 0);
const within = (iso, days) => !!iso && Date.now() - Date.parse(iso) <= days * DAY;

/* ── Money in and out ─────────────────────────────────────────────────────── */

function windowOf(period) {
  const today = new Date();
  const from = period === "month" ? new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1))
    : new Date(today.getTime() - (period === "3m" ? 89 : 29) * DAY);
  return { from: isoDay(from), to: isoDay(today) };
}

/** Weekly buckets from the Monday on or before `from`. */
export function weeks(lines, from, to) {
  const start = new Date(`${from}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  const out = [];
  for (let d = start; isoDay(d) <= to; d = new Date(d.getTime() + 7 * DAY)) {
    const a = isoDay(d), b = isoDay(new Date(d.getTime() + 6 * DAY));
    const wk = lines.filter((l) => l.valueDate >= a && l.valueDate <= b);
    out.push({ label: `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`, in: cents(wk, "in"), out: cents(wk, "out") });
  }
  return out;
}

/** Paired weekly bars, money in beside money out, with a list for screen readers. */
export function barsHtml(buckets, caption) {
  const max = Math.max(1, ...buckets.flatMap((b) => [b.in, b.out]));
  const h = (v) => (v ? Math.max(4, Math.round((v / max) * BAR_MAX_PX)) : 0);
  return `<figure class="zb-h-chart"><figcaption class="z-sr">${esc(caption)}</figcaption>
      <div class="zb-h-bars" style="--n:${buckets.length}">${buckets.map((b) => `<div class="zb-h-bar" title="${esc(b.label)}: in ${esc(eur(b.in / 100))}, out ${esc(eur(b.out / 100))}"><span class="zb-h-bar__in" style="height:${h(b.in)}px"></span><span class="zb-h-bar__out" style="height:${h(b.out)}px"></span></div>`).join("")}</div>
      <div class="zb-h-axis" style="--n:${buckets.length}" aria-hidden="true">${buckets.map((b) => `<span>${esc(b.label)}</span>`).join("")}</div>
      <ul class="z-sr">${buckets.map((b) => `<li>Week of ${esc(b.label)}: in ${esc(eur(b.in / 100))}, out ${esc(eur(b.out / 100))}</li>`).join("")}</ul></figure>`;
}

function flowCard(all) {
  const { from, to } = windowOf(hs.period);
  const lines = all.filter((l) => l.valueDate >= from && l.valueDate <= to);
  const inC = cents(lines, "in"), outC = cents(lines, "out");
  const buckets = weeks(lines, from, to);
  const label = PERIODS.find((p) => p[0] === hs.period)[1];
  const pills = PERIODS.map(([id, text]) => `<button type="button" class="zb-h-pill" data-hp="${id}" aria-pressed="${hs.period === id}">${text}</button>`).join("");
  const signed = (sign, c) => `${c ? sign : ""}${esc(eur(Math.abs(c) / 100))}`;
  return `<div class="zb-h-flowhead"><div class="zb-h-pills" role="group" aria-label="Period">${pills}</div>
      <span class="zb-h-io"><span class="is-in">${Z.icon("north_east")}<span class="z-sr">Money in </span>${signed("+", inC)}</span>
      <span class="is-out">${Z.icon("south_east")}<span class="z-sr">Money out </span>${signed("−", outC)}</span></span></div>
    ${lines.length ? barsHtml(buckets, `Money in and out per week, ${label.toLowerCase()}`)
      : `<p class="zb-hint">No money moved in this period.</p>`}`;
}

/** The balance as a figure with smaller cents, the way a bank app prints it. */
const bigEur = (v) => {
  const t = eur(v), m = t.match(/^(.*)([.,]\d{2})$/);
  return m ? `${esc(m[1])}<span class="zb-h-cents">${esc(m[2])}</span>` : esc(t);
};

/* The month "/where did … go" asks about when nothing else is named: last month. */
const MONTH_NAME = (ym) => new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${ym}-15T12:00:00Z`));
const MONTH_WORD = (ym) => new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "UTC" }).format(new Date(`${ym}-15T12:00:00Z`));

/** What the command box offers. No language model reads the box: a slash
 *  line opens the screen it names, under the same capability and role checks
 *  as that screen; two questions are answered here from the API's own
 *  records (answerHtml); anything else is searched (search.js). */
function commands() {
  const drafts = cap("transfers.drafts").allowed;
  const inv = cap("invoices").allowed;
  return [
    drafts && roleCan(org.role, "propose") && { cmd: "/make a payment", view: "send" },
    inv && roleCan(org.role, "invoices") && { cmd: "/send an invoice", act: "issue-invoice" },
    (inv || drafts) && { cmd: "/what is due", answer: "due" },
    cap("ledger.transactions").allowed && { cmd: `/where did ${MONTH_WORD(lastMonth(localDay()))} go`, answer: "month", match: /^\/where did .+ go$/ },
    inv && { cmd: "/see invoices", view: "invoices" },
    drafts && { cmd: "/see payments", view: "payments" },
  ].filter(Boolean);
}

function commandBox(cmds) {
  const chip = (c, i) => (c.view
    ? `<a class="zb-h-cmd__chip" href="?view=${c.view}" data-view-link="${c.view}" data-cmd="${i}">${esc(c.cmd)}</a>`
    : c.answer
      ? `<button type="button" class="zb-h-cmd__chip" data-answer="${i}" data-cmd="${i}">${esc(c.cmd)}</button>`
      : `<button type="button" class="zb-h-cmd__chip" data-act="${c.act}" data-cmd="${i}">${esc(c.cmd)}</button>`);
  return `<section class="zb-h-cmd" aria-label="Ask and search">
    <p class="zb-h-cmd__hello"><i aria-hidden="true"></i>${esc(hello())}</p>
    <p class="zb-h-cmd__line" id="hm-line" aria-hidden="true"></p>
    <label class="zb-h-cmd__label" for="hm-q">Ask or search</label>
    <form class="zb-h-cmd__box" id="hm-ask" role="search">
      <input id="hm-q" class="zb-h-cmd__input" type="search" name="q" autocomplete="off" spellcheck="false" placeholder="/what is due, or a name…">
      <button type="submit" class="zb-h-cmd__go" aria-label="Go">${Z.icon("arrow_upward")}</button>
    </form>
    <p class="zb-h-cmd__hint" id="hm-hint" role="status"></p>
    <div id="hm-answer"></div>
    ${cmds.length ? `<nav class="zb-h-cmd__chips" aria-label="Commands">${cmds.map(chip).join("")}</nav>` : ""}
  </section>`;
}

/** The line above the box names one command at a time, its last word in pink.
 *  Decoration: it stands still under reduced motion, once the box has focus,
 *  and stops for good when Home is redrawn. */
function rotateLine(box, cmds, late) {
  const line = box.querySelector("#hm-line");
  // While an invoice is overdue, "what is due" comes first.
  const order = late ? [...cmds.filter((c) => c.answer === "due"), ...cmds.filter((c) => c.answer !== "due")] : cmds;
  const words = order.length ? order.map((c) => c.cmd.slice(1)) : ["search your account"];
  let i = 0;
  const say = () => {
    const w = words[i++ % words.length].split(" ");
    line.innerHTML = `${esc(w.slice(0, -1).join(" "))} <span>${esc(w.at(-1))}</span>`;
  };
  say();
  if (words.length < 2 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const t = setInterval(() => {
    if (!line.isConnected) clearInterval(t);
    else if (!box.querySelector("#hm-ask").contains(document.activeElement)) say();
  }, 3800);
}

/** "Good morning, Miriam": by the browser's clock, the first name if there is one. */
function hello() {
  const h = new Date().getHours();
  const part = h < 5 ? "Good evening" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  return me?.name ? `${part}, ${me.name.trim().split(/\s+/)[0]}` : part;
}

const ansLink = (label, v) => `<a href="?view=${v}" data-view-link="${v}">${esc(label)}</a>`;
const ansRows = (rows) => `<ul class="zb-h-ans__rows">${rows.join("")}</ul>`;
const ansCard = (asked, body) => `<section class="z-card zb-h-ans" tabindex="-1" aria-labelledby="hm-ans-q">
    <h2 class="zb-h-ans__q" id="hm-ans-q">${esc(asked)}</h2>${body}<p class="zb-h-ans__src">Answered from your own records in Zold.</p></section>`;

/** "What is due": what customers owe you, and what waits on you to pay.
 *  `invoices` / `runs`: the list, null when its read failed, false when this
 *  person has no such list. A failed read is said, never answered as nothing. */
function dueAnswer({ invoices, runs }) {
  const parts = [];
  const unread = unreadOf({ invoices, payments: runs });
  if (unread.length) parts.push(`<h3>Zold can’t say all of it</h3><p>Your ${unread.join(" and ")} could not be read just now, so they are not in this answer. Reload to try again.</p>`);
  if (invoices) {
    const owed = owedInvoices(invoices);
    const late = owed.filter((i) => i.overdue);
    const inEur = owed.filter((i) => invAmount(i).currency === "EUR").reduce((n, i) => n + invAmount(i).value, 0);
    const other = owed.some((i) => invAmount(i).currency !== "EUR");
    parts.push(owed.length
      ? `<h3>${inEur || !other ? `Owed to you: ${esc(eur(inEur))}${other ? " and more in other currencies" : ""}` : "Owed to you, in other currencies"}</h3>
        <p>${owed.length} open invoice${owed.length > 1 ? "s" : ""}${late.length ? `, <b class="is-late">${late.length} overdue</b>` : ""}.</p>
        ${ansRows(owed.slice(0, 5).map((i) => { const a = invAmount(i); return `<li><span>${esc(invWho(i))}</span><span class="z-dim">${i.dueDate ? `due ${esc(day(ymd(i.dueDate)))}` : "no due date"}</span>${i.overdue ? Z.tag("OVERDUE") : ""}<b>${esc(Z.formatMoney(a.value, a.currency))}</b></li>`; }))}
        <p>${ansLink("All invoices", "invoices")}</p>`
      : "<h3>Nothing is owed to you</h3><p>No invoice you issued is open.</p>");
    const toPay = submittedInvoices(invoices);
    if (toPay.length) parts.push(`<h3>${toPay.length} supplier invoice${toPay.length > 1 ? "s" : ""} to pay</h3><p>${ansLink("See them", "invoices")}</p>`);
    // Pay made a payment run for these; nothing is sent until it is approved and sent.
    const paying = payingInvoices(invoices);
    if (paying.length) parts.push(`<h3>${paying.length} supplier invoice${paying.length > 1 ? "s" : ""} not paid yet</h3><p>A payment is prepared and waits in Approvals. ${ansLink("See them", "invoices")}</p>`);
  }
  const waiting = runs ? waitingForMe(runs) : [];
  if (waiting.length) {
    // Each asset on its own: a wallet payment in EURe or USDC is not euros in a bank account.
    const sums = Object.entries(assetTotals(waiting)).filter(([, v]) => v > 0)
      .map(([a, v]) => (a === "EUR" ? eur(v) : `${Number(v.toFixed(6))} ${a === "EURE" ? "EURe" : a}`));
    parts.push(`<h3>${waiting.length} payment${waiting.length > 1 ? "s" : ""} wait for your approval${sums.length ? `: ${esc(sums.join(" and "))}` : ""}</h3><p>${ansLink("Approve or decline", "payments")}</p>`);
  }
  return parts.join("") || "<h3>Nothing is due</h3>";
}

/** "Where did <month> go": that month's money in and out, from the lines Books counts. */
function monthAnswer(lines, ym) {
  if (!lines) return "<h3>Zold can’t say</h3><p>The statement could not be read just now. Reload to try again.</p>";
  const s = monthSummary(lines, ym);
  if (!s.count) return `<h3>No money moved in ${esc(MONTH_NAME(ym))}</h3>`;
  const list = (rows) => ansRows(rows.map(([who, c]) => `<li><span>${esc(who)}</span><b>${esc(eur(c / 100))}</b></li>`));
  return `<h3>${esc(MONTH_NAME(ym))}: ${esc(eur(s.inCents / 100))} in, ${esc(eur(s.outCents / 100))} out</h3>
    <p>${s.count} movement${s.count > 1 ? "s" : ""} on the statement.</p>
    ${s.payees.length ? `<h4>Sent most to</h4>${list(s.payees)}` : ""}
    ${s.payers.length ? `<h4>Received most from</h4>${list(s.payers)}` : ""}
    <p>${ansLink("See Books", "books-overview")}</p>`;
}

/** A round action: an icon in a circle with its label under it. */
const roundLink = (label, v, icon) => `<a class="zb-h-act" href="?view=${v}" data-view-link="${v}"><span class="zb-h-act__ic">${Z.icon(icon)}</span><span class="zb-h-act__label">${esc(label)}</span></a>`;

/** Each one under the capability and role its screen asks for; one the person may not use is left out. */
function roundActions() {
  return `<nav class="zb-h-acts" aria-label="Actions">${[
    roundLink("Details", "accounts", "account_balance"),
    cap("transfers.drafts").allowed && roleCan(org.role, "propose") ? roundLink("Send", "send", "arrow_outward") : "",
    roundLink("Get paid", "get-paid", "south_west"),
    cap("invoices").allowed && roleCan(org.role, "invoices")
      ? `<button type="button" class="zb-h-act" data-act="issue-invoice"><span class="zb-h-act__ic">${Z.icon("receipt_long")}</span><span class="zb-h-act__label">Invoice</span></button>` : "",
  ].join("")}</nav>`;
}

/** Only YOUR own Safe has a figure (RULES §4): through the account it backs,
 *  or on its own before any IBAN is connected, with its address. Only where
 *  this organisation may show it (ownSafe); `read` is false when the accounts
 *  could not be read, and then nothing is said about the Safe. Under the
 *  figure: that account's IBAN, or the state that keeps it from having one.
 *  A company's account is its own Safe: no figure; its IBAN once live, else
 *  what it is waiting for, or that the read failed (companyBalance). */
// The figure this render's balance card shows, for the top bar (nav.js setTopBalance).
let cardFig = null;

/* Hide balance: the app's own setting (phone-home.js), so one choice covers both. */
const HIDE_KEY = "zold-hide-balance";
const balHidden = () => document.documentElement.classList.contains("zb-bal-hidden");
try { document.documentElement.classList.toggle("zb-bal-hidden", localStorage.getItem(HIDE_KEY) === "1"); } catch { /* shown */ }
const hideBtn = () => `<button type="button" class="zb-h-icon-btn zb-h-hide" id="hm-hide" aria-pressed="${balHidden()}" aria-label="Hide balance">${Z.icon(balHidden() ? "visibility_off" : "visibility")}</button>`;
function toggleHidden(btn) {
  const on = !balHidden();
  document.documentElement.classList.toggle("zb-bal-hidden", on);
  try { localStorage.setItem(HIDE_KEY, on ? "1" : "0"); } catch { /* this visit only */ }
  btn.setAttribute("aria-pressed", String(on));
  btn.innerHTML = Z.icon(on ? "visibility_off" : "visibility");
}

function balanceCard(accounts, read) {
  const mine = accounts.find((a) => a.status === "active" && a.backingUserId && me && a.backingUserId === me.id);
  const safe = read ? ownSafe(accounts) : null;
  const fig = (mine || safe) && typeof me.balanceEur === "number";
  // A company's account has no backer, so no person to name.
  const other = !mine && org.entity !== "company" && accounts.find((a) => a.backingUserId);
  const company = companyBalance(org, read ? accounts : null);
  const label = mine ? `${mine.label || mine.currency} balance` : safe?.company ? "Company Zold account" : "Your Zold account";
  cardFig = fig ? { label, eur: me.balanceEur } : null;
  const head = fig
    ? `<span class="zb-h-bal__label">${esc(label)}${hideBtn()}</span><span class="zb-h-bal__fig">${masked(bigEur(me.balanceEur))}</span>`
    : mine || safe
      ? `<span class="zb-h-bal__label">${esc(label)}</span><p class="zb-hint">The balance could not be read just now. Reload to try again.</p>`
      : company
        ? `<span class="zb-h-bal__label">Company account</span>${company.note ? `<p class="zb-hint">${esc(company.note)}</p>` : ""}`
        : `<span class="zb-h-bal__label">Balance</span><p class="zb-hint">${other ? `Only ${esc(other.backingMemberName || "the member who backs it")} sees this account’s balance.` : "No account is connected yet."}</p>`;
  const iban = mine?.identifier?.iban || company?.iban;
  const ibanRow = iban
    ? `<div class="zb-safe-addr"><span class="z-mono" translate="no">${esc(Z.groupIban(iban))}</span>
      <button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="copy-text" data-text="${esc(String(iban).replace(/\s+/g, ""))}" data-said="IBAN copied">${Z.icon("content_copy")}<span>Copy<span class="z-sr"> IBAN</span></span></button></div>`
    : mine || safe || company?.iban === null ? `<p class="zb-hint">${mine?.profile?.status === "needs_check" ? "No IBAN yet. It needs its Monerium profile checked." : "No IBAN yet."}</p>` : "";
  return `<section class="z-card zb-side-card zb-h-bal" aria-labelledby="home-bal"><h2 id="home-bal" class="z-sr">Balance</h2>
    <div class="zb-h-bal__row"><div class="zb-h-bal__head">${head}${ibanRow}${safe ? safeAddressHtml(safe) : ""}</div>${roundActions()}</div></section>`;
}

/** Money in and out over a period, from the lines Books counts. */
const flowSection = (lines) => `<section class="z-card zb-side-card" aria-labelledby="home-flow"><div class="zb-side-card__head"><h2 id="home-flow">Money in and out</h2></div>
    <div id="hm-flow">${flowCard(lines)}</div></section>`;

/* ── Money movement and activity ──────────────────────────────────────────── */

const top = (lines, dir) => topBy(lines, dir, TOP_N);

function movement(all, months) {
  if (!hs.month || !months.includes(hs.month)) hs.month = months[0];
  const i = months.indexOf(hs.month);
  const lines = all.filter((l) => l.valueDate.slice(0, 7) === hs.month);
  const name = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" }).format(new Date(`${hs.month}-15T12:00:00`));
  const side2 = (dir, title, sub) => {
    const rows = top(lines, dir);
    const total = cents(lines, dir) / 100;
    return `<div class="z-card zb-h-move"><div class="zb-h-fig"><span class="zb-h-fig__label">${title}</span><span class="zb-h-fig__value ${dir === "in" ? "is-in" : ""}">${total ? (dir === "in" ? "+" : "−") : ""}${esc(eur(total))}</span></div>
      <h3 class="zb-h-sub">${sub}</h3>
      ${rows.length ? `<ul class="zb-h-tops">${rows.map(([who, v]) => `<li>${Z.avatar({ name: who })}<span>${esc(who)}</span><b>${esc(eur(v / 100))}</b></li>`).join("")}</ul>` : `<p class="zb-hint">None this month.</p>`}</div>`;
  };
  return `<div class="zb-h-head"><h2 class="zb-h2" id="home-move">Money movement</h2>
      <span class="zb-h-month"><button type="button" class="zb-h-icon-btn" data-hm="${esc(months[i + 1] || "")}" aria-label="Previous month"${months[i + 1] ? "" : ' disabled title="No earlier month with money in or out"'}>${Z.icon("chevron_left")}</button>
      <span>${esc(name)}</span>
      <button type="button" class="zb-h-icon-btn" data-hm="${esc(months[i - 1] || "")}" aria-label="Next month"${i > 0 ? "" : ' disabled title="This is the latest month"'}>${Z.icon("chevron_right")}</button></span></div>
    <div class="zb-grid2">${side2("in", "Money in", "Top payers")}${side2("out", "Money out", "Top payees")}</div>`;
}

/** Runs drafted and not yet sent, for the Pending tab. */
function pendingRows(runs, limit) {
  return pendingRuns(runs).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit).map((d) => {
    const ref = d.lines.length === 1 ? d.lines[0].note : "";
    return `<tr><td class="z-dim">${esc(when(d.createdAt))}</td>
        <td><span class="z-tbl__who">${Z.avatar({ name: draftTitle(d) })}${runLink(d.id, esc(draftTitle(d)))}</span></td>
        <td>${ref ? esc(ref) : '<span class="z-dim">No memo</span>'}</td>
        <td>${draftTag(d)}</td>
        <td class="z-tbl__num">−${esc(draftTotal(d))}</td></tr>`;
  });
}

/** Home shows the latest few; Transactions shows them all. `runs` (Home
 *  only) adds the Pending tab: payments drafted here, not yet sent. */
function activity(all, limit = ACTIVITY_ROWS, runs = null) {
  const tab = hs.tab === "pending" && !runs ? "all" : hs.tab;
  const tabs = [["all", "All"], ["in", "Money in"], ["out", "Money out"], ...(runs ? [["pending", "Pending"]] : [])].map(([id, text]) => `<button type="button" class="zb-h-chip" data-ht="${id}" aria-pressed="${tab === id}">${text}</button>`).join("");
  const exp = cap("export.ledger").allowed ? `<button type="button" class="z-btn z-btn--sm z-btn--secondary" data-act="export-ledger">${Z.icon("download")}<span>Export CSV</span></button>` : "";
  const rows = tab === "pending" ? pendingRows(runs, limit) : [...all].filter((l) => tab === "all" || (tab === "in") === (l.amountCents >= 0))
    .sort((a, b) => b.valueDate.localeCompare(a.valueDate)).slice(0, limit).map((l) => {
      const inbound = l.amountCents >= 0;
      const who = lineWho(l);
      // A payment this organisation sent opens its run; anything else opens Books.
      const run = runIdForLine(runs, l);
      return `<tr><td class="z-dim">${esc(when(ymd(l.valueDate)))}</td>
        <td><span class="z-tbl__who">${Z.avatar({ name: who })}${run ? runLink(run, esc(who)) : `<a class="z-tbl__link" href="?view=books" data-view-link="books">${esc(who)}</a>`}</span></td>
        <td>${l.note ? esc(l.note) : l.reference ? esc(l.reference) : '<span class="z-dim">No memo</span>'}</td>
        <td>${Z.tag(LINE_WORD[l.event] || (inbound ? "Received" : "Sent"))}${l.unexecuted ? ` ${Z.tag("Unproven", "amber")}` : ""}</td>
        <td class="z-tbl__num">${Z.amount({ value: Math.abs(l.amountCents) / 100, direction: inbound ? "in" : "out" })}</td></tr>`;
    });
  const all_ = limit === Infinity;
  return `<div class="zb-h-head">${all_ ? "" : `<h2 class="zb-h2" id="home-act">Recent activity</h2>`}<div class="zb-h-chips" role="group" aria-label="Show">${tabs}</div>
      <span class="zb-h-end zb-h-tools">${tab === "pending" ? "" : exp}${all_ ? "" : `<a class="z-group__action" href="?view=transactions" data-view-link="transactions">See all</a>`}</span></div>
    ${rows.length ? `<div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Date</th><th scope="col">Who</th><th scope="col">Memo</th><th scope="col">Status</th><th scope="col" class="z-tbl__num">Amount</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`
      : `<div class="z-card"><p class="empty">${tab === "pending" ? "No payment is waiting to be sent." : "No money has moved on this organisation’s accounts yet."}</p></div>`}`;
}

/* ── The cards that need no chart ─────────────────────────────────────────── */

function attention({ waiting, invoices, lines, accounts }) {
  const rows = [];
  const row = (icon, tone, title, sub, act) => `<li class="zb-h-att">${Z.iconTile({ icon, tone })}<span class="z-row__main"><span class="z-row__title">${title}</span><span class="z-row__sub">${sub}</span></span>${act}</li>`;
  if (waiting.length) {
    const oldest = [...waiting].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    const sum = waiting.reduce((n, d) => n + sumEur(d), 0);
    rows.push(row("inbox", "p", `${waiting.length} payment${waiting.length === 1 ? "" : "s"} wait${waiting.length === 1 ? "s" : ""} for your review`,
      `${sum ? `${esc(eur(sum))} in total · ` : ""}oldest drafted ${esc(when(oldest.createdAt).replace(/^(Today|Yesterday)/, (w) => w.toLowerCase()))} by ${esc(memberName(oldest.createdByMemberId))}`,
      linkBtn("Review", "payments", "", "primary")));
  }
  const fromSuppliers = submittedInvoices(invoices);
  if (fromSuppliers.length) {
    const n = fromSuppliers.length;
    rows.push(row("move_to_inbox", "p", `${n} supplier invoice${n === 1 ? "" : "s"} to check`,
      "Submitted through your invoice link",
      `<button type="button" class="z-btn z-btn--primary" data-act="inv-suppliers"><span>Review</span></button>`));
  }
  const late = owedInvoices(invoices).filter((i) => i.overdue);
  if (late.length) {
    const first = late[0];
    const who = first.issued?.recipient?.name || "Customer";
    rows.push(row("schedule", "a", `${late.length} invoice${late.length === 1 ? " is" : "s are"} overdue`,
      late.length === 1 ? `${esc(who)} · ${esc(eur(invAmount(first).value))}${first.dueDate ? `, due ${esc(when(ymd(first.dueDate)))}` : ""}` : `${esc(eur(late.reduce((n, i) => n + invAmount(i).value, 0)))} in total`,
      linkBtn(late.length === 1 ? "Open invoice" : "Open invoices", "invoices")));
  }
  const noReceipt = (lines || []).filter((l) => l.amountCents < 0 && !l.documentCode && within(ymd(l.valueDate), 60));
  if (noReceipt.length) {
    rows.push(row("attach_file", "n", `${noReceipt.length} payment${noReceipt.length === 1 ? " has" : "s have"} no receipt`,
      "In the last 60 days. Your accountant needs one for each payment out.", linkBtn("Add receipts", "books")));
  }
  for (const a of accounts.filter((x) => x.profile?.status === "needs_check")) {
    rows.push(row("verified_user", "a", `${esc(a.label || a.currency)} needs its Monerium profile checked`, "Payments from it wait until the check passes.", linkBtn("Accounts", "accounts")));
  }
  return rows.length ? `<section class="z-card zb-h-attention" aria-labelledby="home-att"><h2 id="home-att">Needs attention</h2><ul>${rows.join("")}</ul></section>` : "";
}

/** Why there is no IBAN yet, and the one step that moves it on. Only the
 *  login whose own account backs this organisation connects Monerium for it. */
function noIbanHtml(accounts) {
  // A company's account is its own Safe; its keys and its IBAN are in Settings → Monerium.
  if (org.entity === "company") return `<p class="zb-hint">No IBAN yet. Connect the company’s own Monerium keys, then issue the company’s IBAN onto its Safe, in Settings → Monerium.</p><a class="z-btn z-btn--secondary" href="?view=settings&amp;sec=monerium" data-settings-sec="monerium" data-view-link="settings"><span>Settings → Monerium</span></a>`;
  const step = noIbanStep(org.type === "personal" || isOwnCompanyOrg(me, org, accounts), me);
  const whose = org.type === "personal" ? "you" : esc(org.name);
  if (step === "not-own") return `<p class="zb-hint">No IBAN yet. Monerium issues one once it has verified ${whose}, and only the company’s own login can connect it.</p>${linkBtn("Accounts", "accounts")}`;
  if (step === "connect") return `<p class="zb-hint">No IBAN yet. Monerium issues it once it has verified ${whose}: connect Monerium to start the check.</p>${moneriumLink("Connect Monerium")}`;
  if (step === "activate") return `<p class="zb-hint">No IBAN yet. Monerium is connected: activate the IBAN in the app.</p>${moneriumLink("Activate IBAN")}`;
  return `<p class="zb-hint">Your IBAN is issued. Connect it to ${org.type === "personal" ? "this space" : whose} on the Accounts screen.</p>${linkBtn("Accounts", "accounts")}`;
}

function accountsCard(accounts, read) {
  if (!read) return `<section class="z-card zb-side-card" aria-labelledby="home-acc"><div class="zb-side-card__head"><h2 id="home-acc">Accounts</h2></div><p class="zb-hint">The accounts could not be read just now. Reload to try again.</p></section>`;
  if (!accounts.length) return `<section class="z-card zb-side-card" aria-labelledby="home-acc"><div class="zb-side-card__head"><h2 id="home-acc">Accounts</h2></div>${noIbanHtml(accounts)}</section>`;
  const one = (a) => {
    const mine = a.status === "active" && a.backingUserId && me && a.backingUserId === me.id;
    const iban = a.identifier?.iban;
    const right = mine && typeof me.balanceEur === "number" ? `<b class="zb-h-accrow__fig">${masked(esc(eur(me.balanceEur)))}</b>`
      // A company's own account holds its IBAN itself: no member backs it.
      : a.status === "active" ? `<span class="z-dim">${a.backingUserId ? "Member’s" : iban ? "Connected" : "Not connected"}</span>` : Z.tag(a.status === "gated" ? "Not open" : "Waiting");
    return `<li><a class="zb-h-accrow" href="?view=accounts" data-view-link="accounts">${Z.iconTile({ icon: "account_balance", tone: "n" })}
      <span class="z-row__main"><span class="z-row__title">${esc(a.label || a.currency)}</span>${iban ? `<span class="z-row__sub z-mono" translate="no">${esc(maskIban(iban))}</span>` : ""}</span>${right}</a></li>`;
  };
  return `<section class="z-card zb-side-card" aria-labelledby="home-acc"><div class="zb-side-card__head"><h2 id="home-acc">Accounts</h2><a href="?view=accounts" data-view-link="accounts">Details</a></div><ul class="zb-h-accs">${accounts.map(one).join("")}</ul>${hasIban(accounts) ? "" : noIbanHtml(accounts)}</section>`;
}

/** A row's mark: done, not done, or not checked. */
const mark = (ok) => Z.icon(ok ? "check_circle" : ok === false ? "error" : "help", `zb-h-mark ${ok ? "is-ok" : ok === false ? "is-warn" : "is-unknown"}`);
const appLink = (a, title) => `<a class="z-btn z-btn--secondary z-btn--sm" href="${esc(a.href)}">${esc(a.label)}<span class="z-sr">: ${esc(title)} (the app)</span></a>`;

function securityCard(rows) {
  const right = (r) => (r.action ? appLink(r.action, r.text) : r.view ? `<a href="?view=${r.view}" data-view-link="${r.view}">Details</a>` : "");
  return `<section class="z-card zb-side-card" aria-labelledby="home-sec"><div class="zb-side-card__head"><h2 id="home-sec">Security</h2><a href="?view=access" data-view-link="access">Access</a></div>
    <ul class="zb-h-checks">${rows.map((r) => `<li>${mark(r.ok)}<span class="z-row__main zb-h-checks__main"><span class="z-row__title">${esc(r.text)}</span>${r.sub ? `<span class="z-row__sub">${esc(r.sub)}</span>` : ""}</span>${right(r)}</li>`).join("")}</ul></section>`;
}

const STEP = {
  passkey: () => ({ title: `${Z.passkeyName().replace(/^./, (c) => c.toUpperCase())} sign-in`, sub: "Approves the company’s payments." }),
  account: () => ({ title: "Company account live", sub: "The Safe the company’s money is held in. It is deployed when the company signs up." }),
  monerium: () => ({ title: "Connect Monerium", sub: "Monerium verifies the company before it issues an IBAN.", action: { label: "Connect", href: "/app?from=business#monerium-settings" } }),
  iban: (s) => ({ title: "Activate the euro IBAN", sub: s.monerium ? "Receives and sends bank transfers." : "Follows the Monerium check.",
    ...(!s.monerium ? {} : me?.iban ? { view: "accounts" } : { action: { label: "Activate", href: "/app?from=business#monerium-settings" } }) }),
  // A company's own Monerium keys, then its IBAN onto its Safe: both in Settings → Monerium.
  companyMonerium: (_, d) => ({ title: "Connect the company’s Monerium keys", sub: d === null ? "Couldn’t check just now." : "API keys from the company’s own Monerium account. Monerium verifies the company.", view: "settings", sec: "monerium" }),
  companyIban: (by, d, s) => ({ title: "Issue the company’s IBAN", sub: d === null ? "Couldn’t check just now." : IBAN_SUB[s?.state] || "Onto the company’s own Safe, signed with an owner’s passkey.",
    ...(by.companyMonerium && s?.state !== "safe_needed" ? { view: "settings", sec: "monerium" } : {}) }),
  backup: (_, d) => ({ title: "Add a backup key", sub: d === null ? "Couldn’t check just now." : "A second key you keep, in case this sign-in is lost.", action: d === null ? null : { label: "Add", href: APP_LINKS.signers } }),
};

/** The IBAN step's line per state (org-monerium-model.js ibanState). */
const IBAN_SUB = {
  safe_needed: "Set up the company’s Safe first.",
  link_pending: "Monerium is checking the signed declaration.",
  iban_requested: "Requested. Monerium usually issues it within minutes.",
  moved: "Monerium lists the company’s IBAN elsewhere now; see Settings → Monerium.",
};

/** A step's "Open": the view, and the Settings section in the URL too, so the
 *  link also lands there when opened in a new tab. */
const openLink = (view, sec) => sec
  ? `<a class="z-btn z-btn--secondary z-btn--sm" href="?view=${esc(view)}&amp;sec=${esc(sec)}" data-settings-sec="${esc(sec)}" data-view-link="${esc(view)}"><span>Open</span></a>`
  : linkBtn("Open", view).replace('class="z-btn ', 'class="z-btn z-btn--sm ');

/** "N of 5 done": every step, the open ones with what moves them on. Nothing open: no card. */
function checklistCard(steps) {
  if (!setupOpen(steps)) return "";
  const done = steps.filter((s) => s.done).length;
  const by = Object.fromEntries(steps.map((s) => [s.id, s.done]));
  const rows = steps.map((s) => {
    const t = STEP[s.id](by, s.done, s);
    const right = s.done ? Z.tag("Done") : s.done === null ? Z.tag("Couldn’t check") : t.tag ? Z.tag(t.tag) : t.action ? appLink(t.action, t.title) : t.view ? openLink(t.view, t.sec) : Z.tag("Waiting");
    return `<li>${mark(s.done)}<span class="z-row__main zb-h-checks__main"><span class="z-row__title">${esc(t.title)}</span>${s.done ? "" : `<span class="z-row__sub">${esc(t.sub)}</span>`}</span>${right}</li>`;
  });
  return `<section class="z-card zb-side-card" aria-labelledby="home-ck"><div class="zb-side-card__head"><h2 id="home-ck">Set up</h2><span class="z-fig">${done} of ${steps.length} done</span></div>
    <ul class="zb-h-checks">${rows.join("")}</ul></section>`;
}

function statCard(id, title, view, cells) {
  return `<section class="z-card zb-side-card" aria-labelledby="${id}"><div class="zb-side-card__head"><h2 id="${id}">${title}</h2><a href="?view=${view}" data-view-link="${view}">View all</a></div>
    <dl class="zb-h-stats">${cells.map(([label, n, amount, tone, other]) => `<div><dt>${label}</dt><dd class="${tone || ""}"><b>${n}</b><span>${esc(eur(amount))}${other ? ` + ${other} not in euros` : ""}</span></dd></div>`).join("")}</dl></section>`;
}

/* ── Screen ───────────────────────────────────────────────────────────────── */

const greeting = () => (me?.name ? `Welcome, ${me.name.trim().split(/\s+/)[0]}` : "Welcome");

META.overview = () => ({ title: greeting(), sub: "", actions: "" });

RENDER.overview = async () => {
  // Until this render's own read lands, the top bar shows no figure at all.
  setTopBalance(null);
  const books = cap("ledger.transactions").allowed;
  // The greeting and the balance need the session, read again for a balance that moved.
  const companyKeys = companyKeysHere(org, roleCan(org.role, "accounts"));
  const [acc, dr, inv, , st, , ax, ks] = await Promise.allSettled([
    api(`/api/orgs/${org.id}/accounts`),
    cap("transfers.drafts").allowed ? api(`/api/orgs/${org.id}/drafts`) : Promise.resolve({ drafts: [] }),
    cap("invoices").allowed ? api(`/api/orgs/${org.id}/invoices`) : Promise.resolve(null),
    loadMembers(),
    books ? api(`/api/orgs/${org.id}/bookkeeping/statement`) : Promise.resolve(null),
    refreshMe(),
    // Null for any member but the company login (access-model.js).
    Promise.race([ensureMe().then((u) => loadAccess(u, api, readHealth)), new Promise((ok) => { setTimeout(ok, ACCESS_WAIT_MS, null); })]),
    // A company's own Monerium keys, for owners and admins (org-monerium-model.js).
    companyKeys ? api(`/api/orgs/${org.id}/monerium`) : Promise.resolve(null),
  ]);
  const accounts = acc.status === "fulfilled" ? acc.value.accounts : [];
  const runs = dr.status === "fulfilled" ? dr.value.drafts : [];
  // Only while Home is still the open view: a slow load must not overwrite another header.
  if (view === "overview") $("#view-title").textContent = greeting();
  const invoices = inv.status === "fulfilled" && inv.value ? inv.value.invoices : null;
  const lines = st.status === "fulfilled" && st.value ? st.value.lines : null;
  const months = st.status === "fulfilled" && st.value ? st.value.months : [];
  // Own-account moves are neither income nor expense; an unproven conversion is in no sum either.
  const counted = lines && countedLines(lines);
  const summed = counted && counted.filter((l) => !l.unexecuted);
  // Security and set-up are about the login's own account: only in its own company.
  const access = ax.status === "fulfilled" && acc.status === "fulfilled" && isOwnCompanyOrg(me, org, accounts) ? ax.value : null;
  const secRows = securityRows(access, APP_LINKS, Z.passkeyName());
  const keys = companyKeys ? (ks.status === "fulfilled" ? ks.value?.monerium ?? null : null) : undefined;
  const setup = [access ? checklistCard(setupSteps(me, accounts, access)) : "", keys !== undefined ? checklistCard(companySteps(keys)) : "", secRows ? securityCard(secRows) : ""].filter(Boolean);
  const pendingTab = cap("transfers.drafts").allowed && dr.status === "fulfilled" ? runs : null;

  const cards = [];
  if (invoices) {
    const out = invoices.filter((i) => i.direction === "outgoing" && i.state !== "DELETED");
    const open = owedInvoices(invoices);
    const late = open.filter((i) => i.overdue);
    const paid = out.filter((i) => ["PAID", "RECONCILED"].includes(i.state) && within(i.payment?.paidAt || i.payment?.manual?.at, 30));
    // Euros are summed; an invoice in another currency is counted beside the sum, never added into it.
    const inEur = (i) => invAmount(i).currency === "EUR";
    const cell = (label, list, tone = "") => [label, list.length, list.filter(inEur).reduce((n, i) => n + invAmount(i).value, 0), tone, list.filter((i) => !inEur(i)).length];
    cards.push(statCard("home-inv", "Invoices", "invoices", [cell("Open", open), cell("Overdue", late, late.length ? "is-late" : ""), cell("Paid, last 30 days", paid)]));
  }
  if (cap("transfers.drafts").allowed) {
    const by = (s) => runs.filter((d) => d.state === s);
    const total = (list) => list.reduce((n, d) => n + sumEur(d), 0);
    // What left the account, from the statement; without Books, the runs marked sent.
    const out30 = (summed || []).filter((l) => l.amountCents < 0 && within(ymd(l.valueDate), 30));
    const sent = lines
      ? ["Sent, last 30 days", out30.length, cents(out30, "out") / 100]
      : ["Sent", by("EXECUTED").length, total(by("EXECUTED"))];
    // With review off a saved payment waits as DRAFT, and there is nothing to review.
    const waiting = reviewOn()
      ? [["Waiting for review", by("PENDING_REVIEW").length, total(by("PENDING_REVIEW"))], ["Approved, not sent", by("REVIEWED").length, total(by("REVIEWED"))]]
      : [["Saved, not sent", by("DRAFT").length, total(by("DRAFT"))]];
    cards.push(statCard("home-pay", "Payments", "payments", [...waiting, sent]));
  }

  const cmds = commands();
  const html = `<div id="hm-root" class="zb-h-root">${commandBox(cmds)}<div class="zb-h-sheet">${balanceCard(accounts, acc.status === "fulfilled")}
    ${attention({ waiting: waitingForMe(runs), invoices, lines: counted, accounts })}
    ${setup.length ? `<div class="zb-grid2">${setup.join("")}</div>` : ""}
    <div class="zb-grid2">${accountsCard(accounts, acc.status === "fulfilled")}${cards.join("")}</div>
    ${lines ? `<section class="zb-h-section" id="hm-act" aria-labelledby="home-act">${activity(lines, ACTIVITY_ROWS, pendingTab)}</section>` : ""}
    ${summed ? flowSection(summed) : ""}
    ${lines && months.length ? `<section class="zb-h-section" id="hm-move" aria-labelledby="home-move">${movement(summed, months)}</section>` : ""}</div></div>`;

  return {
    html,
    bind(box) {
      setTopBalance(cardFig);
      box.querySelector("#hm-hide")?.addEventListener("click", (ev) => toggleHidden(ev.currentTarget));
      // The ask box stays put while the sheet slides over it; taller than the
      // screen (a long answer), it scrolls until its bottom shows, then stays.
      const hero = box.querySelector(".zb-h-cmd");
      new ResizeObserver(() => { hero.style.top = `${Math.min(0, innerHeight - hero.offsetHeight)}px`; }).observe(hero);
      // Focus moving into it while the sheet covers it brings it back into view.
      hero.addEventListener("focusin", () => { if (scrollY > 0) scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }); });
      rotateLine(box, cmds, owedInvoices(invoices).some((i) => i.overdue));
      const q = box.querySelector("#hm-q");
      const answer = (cmd, typed) => {
        box.querySelector("#hm-hint").textContent = "";
        const named = cmd.answer === "month" ? monthIn(typed, localDay()) : null;
        // "/where did marketing go" names no month: say so, never answer for last month.
        if (cmd.answer === "month" && !named && cmd.match.test(typed.trim().toLowerCase().replace(/[\s?.!]+$/, ""))) {
          box.querySelector("#hm-hint").textContent = "Name a month, such as /where did October go.";
          return false;
        }
        const ym = cmd.answer === "month" ? named || lastMonth(localDay()) : null;
        const asked = ym ? `where did ${MONTH_WORD(ym)} go` : cmd.cmd.slice(1);
        const el = box.querySelector("#hm-answer");
        el.innerHTML = ansCard(asked, ym ? monthAnswer(summed, ym) : dueAnswer({
          invoices: cap("invoices").allowed && invoices,
          runs: cap("transfers.drafts").allowed && (dr.status === "fulfilled" ? runs : null),
        }));
        el.firstElementChild.focus();
      };
      box.querySelector("#hm-ask").addEventListener("submit", (ev) => {
        ev.preventDefault();
        const todo = submitFor(q.value, cmds), hint = box.querySelector("#hm-hint");
        hint.textContent = todo?.unknown ? "No such command. Pick one below, or search without the slash." : "";
        if (todo?.cmd?.answer) { if (answer(todo.cmd, q.value) !== false) q.value = ""; }
        else if (todo?.cmd) box.querySelector(`[data-cmd="${cmds.indexOf(todo.cmd)}"]`).click();
        else if (todo?.search) { q.value = ""; openSearch(todo.search, q); }
      });
      box.querySelectorAll("[data-answer]").forEach((b) => { b.onclick = () => answer(cmds[Number(b.dataset.answer)], ""); });
      // On #hm-root, which each render replaces: #view itself outlives renders.
      box.querySelector("#hm-root").addEventListener("click", (ev) => {
        const b = ev.target.closest("[data-hp],[data-ht],[data-hm]");
        if (!b || !lines) return;
        // Redraw only the section, then put focus back on the control that was pressed.
        let again;
        if (b.dataset.hp) { hs.period = b.dataset.hp; box.querySelector("#hm-flow").innerHTML = flowCard(summed); again = `[data-hp="${hs.period}"]`; }
        else if (b.dataset.ht) { hs.tab = b.dataset.ht; box.querySelector("#hm-act").innerHTML = activity(lines, ACTIVITY_ROWS, pendingTab); again = `[data-ht="${hs.tab}"]`; }
        else if (b.dataset.hm) {
          const back = b.getAttribute("aria-label");
          hs.month = b.dataset.hm;
          box.querySelector("#hm-move").innerHTML = movement(summed, months);
          again = `[data-hm][aria-label="${back}"]:not([disabled])`;
        }
        box.querySelector(again)?.focus();
      });
    },
  };
};

/* ── Transactions: every statement line, newest first ─────────────────────── */

META.transactions = () => ({ title: "Transactions", sub: "Every euro in and out of this organisation’s accounts.", actions: "" });

RENDER.transactions = async () => {
  if (!cap("ledger.transactions").allowed) return gateHtml("ledger.transactions");
  const { lines } = await api(`/api/orgs/${org.id}/bookkeeping/statement`);
  return {
    html: `<section id="tx-root" aria-label="Transactions">${activity(lines, Infinity)}</section>`,
    bind(box) {
      box.querySelector("#tx-root").addEventListener("click", (ev) => {
        const b = ev.target.closest("[data-ht]");
        if (!b) return;
        hs.tab = b.dataset.ht;
        box.querySelector("#tx-root").innerHTML = activity(lines, Infinity);
        box.querySelector(`[data-ht="${hs.tab}"]`)?.focus();
      });
    },
  };
};
