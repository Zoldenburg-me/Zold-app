/**
 * The renderer registry, and the views without a module of their own:
 * Accounts, Wallets, Transactions, Assets, Chart of accounts, the month's
 * statement lines, Connections, Organisation and the invoicing profile.
 * The other screens (screens.js, home.js, getpaid.js, send.js, settings.js,
 * apps.js, invoice.js and the rest) register here.
 *
 * RENDER maps a view id to its body (an HTML string, or { html, bind });
 * META to its title, subtitle and header actions. A map rather than a switch,
 * so a screen is added by naming it and the shell dispatches without knowing
 * what exists. Every renderer reads the live `org` from core.js.
 */
import { isOwnCompanyOrg } from "./access-model.js";
import { $, Z, api, cap, chainId, countrySelect, day, esc, eur, gateHtml, masked, issuerFieldNames, issuerIds, maskIban, mayActOnInvoice, mayPayInvoice, me, org, ownSafe, plain, refreshMe, roleCan, safeAddressHtml, toast, ymd, zipMode } from "./core.js";

export const RENDER = {};
export const META = {};

export const primary = (label, attrs, icon) => `<button type="button" class="z-btn z-btn--primary" ${attrs}>${icon ? Z.icon(icon) : ""}<span>${esc(label)}</span></button>`;
export const secondary = (label, attrs, icon) => `<button type="button" class="z-btn z-btn--secondary" ${attrs}>${icon ? Z.icon(icon) : ""}<span>${esc(label)}</span></button>`;
export const linkBtn = (label, view, icon, variant = "secondary") => `<a class="z-btn z-btn--${variant}" href="?view=${esc(view)}" data-view-link="${esc(view)}">${icon ? Z.icon(icon) : ""}<span>${esc(label)}</span></a>`;
export const table = (head, rows) => `<div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr>${head.map(([h, cls]) => `<th scope="col"${cls ? ` class="${cls}"` : ""}>${h ? esc(h) : `<span class="z-sr">Actions</span>`}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
/** A transaction hash, shortened, with the whole hash on hover; "none" without one. */
/** A line whose receipt stopped verifying: never drawn as its receipt. The old
 *  one still opens, so its page can say why; Replace revokes it and issues a
 *  new one from the books as they are now. */
export const staleBeleg = (l, may, who = "") => `${Z.tag("Does not verify", "amber")}<span class="zb-sub2">${esc(l.belegStale.detail)}. <a href="${esc(l.belegStale.url)}" target="_blank" rel="noopener">Old receipt<span class="z-sr"> ${esc(l.belegStale.code)} (opens in a new tab)</span></a></span>${may
  ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="line-beleg-replace" data-line="${esc(l.id)}">Replace<span class="z-sr"> the booking receipt${who ? ` for ${esc(who)}` : ""}</span></button>`
  : '<span class="zb-sub2">Someone who keeps the books can replace it.</span>'}`;
export const shortTx = (h) => (h ? `<span class="mono" title="${esc(h)}">${esc(h.slice(0, 10))}…${esc(h.slice(-6))}</span>` : "none");
const card = (title, desc, inner, right = "") => `<section class="card"><div class="h"><div><h2>${esc(title)}</h2>${desc ? `<p class="desc">${desc}</p>` : ""}</div>${right}</div>${inner}</section>`;
const statusTag = (s) => Z.tag(s === "active" ? "Active" : s === "gated" ? "Not open" : "Waiting");

/* ==========================================================================
   Accounts
   ========================================================================== */

/** Whose IBAN it is at Monerium, from the server's read-time verdict, as
 *  detail rows. The "Check again" control is drawn only for a role the API
 *  would accept. */
const profileRows = (a, mayManage) => {
  const p = a.profile;
  if (!p || p.status === "not_applicable") return [];
  if (p.status === "needs_check") {
    return [["Profile at Monerium", `${Z.tag("Needs a check", "amber")} ${esc(plain(p.reason))}
      ${mayManage ? `<div style="margin-top:8px"><button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="check-profile" data-id="${esc(a.id)}">Check again</button></div>` : ""}`]];
  }
  const kind = p.kind === "corporate" ? "Company profile" : "Personal profile";
  return [
    ["Profile at Monerium", `${p.name ? `<b>${esc(p.name)}</b> <span class="z-dim">· ${kind}</span>` : kind}`],
    p.warning ? ["Name check", `${Z.tag(p.name ? "Name differs" : "Name not compared", "amber")} ${esc(plain(p.warning))}`] : null,
  ].filter(Boolean);
};

/** The Monerium connection and the IBAN activation live in the app, which a
 *  company login may open for exactly this (app/phone.js PH_COMPANY_APP). */
export const moneriumLink = (label) => `<a class="z-btn z-btn--secondary z-btn--sm" href="/app?from=business#monerium-settings">${esc(label)}</a>`;

META.accounts = () => ({
  title: "Accounts",
  sub: "An account holds one currency and pays out on that currency’s own bank network.",
  actions: roleCan(org.role, "accounts") ? secondary("Open an account", 'data-act="open-account"', "add") : "",
});

RENDER.accounts = async () => {
  // The Zold account card needs the session, read again for a balance that moved.
  const [{ accounts, currencies, adoption, profileWait, mayManageAccounts, orgSafeDeploy }] = await Promise.all([api(`/api/orgs/${org.id}/accounts`), refreshMe().catch(() => null)]);
  const who = org.type === "business" ? "the company profile" : "your profile";
  const waitHtml = profileWait
    ? `${Z.tag("Waiting for Monerium", "amber")} Monerium had ${who} as ${esc(plain(profileWait.state))} on ${esc(new Date(profileWait.at).toLocaleString())}.`
    : "";
  // Only a login whose own account can back this one connects Monerium for
  // it; a member's personal profile cannot back a company.
  const ownMonerium = org.type === "personal" || isOwnCompanyOrg(me, org, accounts);
  const cards = accounts.map((a) => {
    const ident = a.identifier?.iban || a.identifier?.accountNumber || a.identifier?.mobile || "";
    const identLabel = a.identifier?.iban ? "IBAN" : a.identifier?.accountNumber ? "Account number" : a.identifier?.mobile ? "Mobile" : "IBAN";
    const mine = a.backingUserId && me && a.backingUserId === me.id;
    const company = org.entity === "company";
    const action = company && a.currency === "EUR" && !a.address
      ? orgSafeDeploy?.allowed
        ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="deploy-safe">Set up the company’s Safe</button>`
        : orgSafeDeploy?.reason ? `<p class="desc">${esc(plain(orgSafeDeploy.reason))}</p>` : ""
      : company ? ""
      : !a.backingUserId && a.currency === "EUR"
      ? adoption?.allowed
        ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="fund-account" data-id="${esc(a.id)}">${adoption.wallet ? "Connect your wallet" : profileWait ? "Check with Monerium again" : org.type === "business" ? "Connect the company’s IBAN" : "Fund from my account"}</button>`
        : adoption?.reason ? `<p class="desc">${esc(plain(adoption.reason))}</p>${ownMonerium ? moneriumLink("Connect Monerium") : ""}` : ""
      : "";
    const details = [
      a.gate ? ["Not open because", `${esc(plain(a.gate.reason))}<br>Needs: ${esc(plain(a.gate.needs))}`] : null,
      !a.backingUserId && a.currency === "EUR" && waitHtml ? ["Monerium", waitHtml] : null,
      // Gated with a backer: a wallet with no IBAN, paid into and never sent from by bank.
      a.backingUserId && !company ? a.status === "gated" ? ["Paid into", mine ? "Your wallet" : "A member’s wallet"] : ["Spends from", mine ? "Your own account" : "A member’s own account"] : null,
      ...profileRows(a, mayManageAccounts),
      mine && a.currency === "EUR" && a.status === "active" ? ["Documents", `<a href="?view=documents" data-view-link="documents">Statements and documents</a>`] : null,
    ].filter(Boolean);
    return `<section class="z-card zb-acard">
      <div class="zb-acard__head">
        <div><b class="zb-acard__name">${esc(a.label || a.currency)}</b><span class="zb-acard__cur">${esc(a.currency)}</span></div>
        ${statusTag(a.status)}
        ${action ? `<div class="zb-acard__act">${action}</div>` : ""}
      </div>
      <div class="zb-acard__iban">
        <span class="z-eyebrow">${identLabel}</span>
        ${ident
          ? `<div class="zb-acard__ibanrow"><span class="z-mono" translate="no">${esc(Z.groupIban(ident))}</span>
             <button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="copy-text" data-text="${esc(ident.replace(/\s+/g, ""))}" data-said="${identLabel} copied">${Z.icon("content_copy")}<span>Copy</span></button></div>`
          : '<span class="z-dim">None yet</span>'}
      </div>
      ${details.length ? `<dl class="zb-set-rows">${details.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>` : ""}
    </section>`;
  });
  const cur = currencies.map((c) => `<tr>
      <td><b>${esc(c.code)}</b> <span class="z-dim">${esc(plain(c.name))}</span></td>
      <td>${esc(plain(c.railName))}</td>
      <td>${c.token ? `<span class="z-mono">${esc(plain(c.token.symbol))}</span> ${Z.tag(c.token.heldByUs ? "Held" : "Not held")}` : '<span class="z-dim">None</span>'}</td>
      <td>${c.available ? Z.tag("Available", "mint") : `<span title="${esc(plain(c.needs))}">${Z.tag("Soon")}</span>`}</td></tr>`);
  const safe = ownSafe(accounts);
  const safeCard = safe ? `<section class="z-card zb-acard" aria-labelledby="acc-safe">
      <div class="zb-acard__head">
        <div><b class="zb-acard__name" id="acc-safe">${safe.company ? "Company Zold account" : "Your Zold account"}</b><span class="zb-acard__cur">EURe</span></div>
        ${safe.balanceEur === null ? '<span class="z-dim">Balance unavailable</span>' : `<b>${masked(esc(eur(safe.balanceEur)))}</b>`}
      </div>
      <div class="zb-acard__iban"><span class="z-eyebrow">Address</span>${safeAddressHtml(safe)}</div>
    </section>` : "";
  return `${safeCard ? `<div class="zb-acards" style="margin-bottom:16px">${safeCard}</div>` : ""}${accounts.length
      ? `<div class="zb-acards">${cards.join("")}</div>`
      : `<div class="z-card"><p class="empty">No IBAN connected yet.</p></div>`}
    <h2 class="zb-h2" style="margin:28px 0 6px">Currencies</h2>
    <p class="zb-hint" style="margin-bottom:12px">Currencies Zold supports.</p>
    <div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Currency</th><th scope="col">Network</th><th scope="col">Settles in</th><th scope="col">Status</th></tr></thead><tbody>${cur.join("")}</tbody></table></div>`;
};

/* ==========================================================================
   Books: wallets, transactions, assets, chart of accounts, statement lines
   ========================================================================== */

const booksBack = () => linkBtn("Books", "books-overview", "arrow_back");

/** What the sync has done with a wallet, in words. An error names its cause. */
const walletSyncCell = (s = {}) => {
  const skipped = s.skipped ? `<span class="zb-sub2">${esc(String(s.skipped))} transfer${s.skipped === 1 ? "" : "s"} not booked: ${esc(plain(s.lastSkipReason || ""))}</span>` : "";
  if (s.status === "error") return `${Z.tag("Not syncing", "amber")}<span class="zb-sub2">${esc(plain(s.error || ""))}</span>${skipped}`;
  if (s.status === "pending") return `<span class="z-dim">Waiting${s.from ? `, from ${esc(day(s.from))}` : ""}</span>`;
  const when = s.lastSyncedAt ? `<span class="zb-sub2">checked ${esc(day(s.lastSyncedAt))}</span>` : "";
  return `${s.status === "syncing" ? "Catching up" : "Up to date"}${when}${skipped}`;
};

/** Whether the wallet is proven to be the organisation's, in words. */
const PROOF_WORD = { proven: "Proven", lapsed: "Proof lapsed", unproven: "Not proven", removed: "No longer imported" };
const walletProofCell = (w) => {
  const o = w.ownership;
  if (w.proofState === "proven") return `${Z.tag("Proven", "mint")}<span class="zb-sub2">checked ${esc(day(o.checkedAt))}</span>`;
  if (w.proofState === "lapsed") return `${Z.tag("Proof lapsed", "amber")}<span class="zb-sub2">${esc(plain(o.lapseReason || ""))}, ${esc(day(o.lapsedAt || o.checkedAt))}</span>`;
  return `${Z.tag("Not proven", "amber")}<span class="zb-sub2">receipts are not invoiced</span>`;
};

META.wallets = () => ({ title: "Wallets", sub: "Addresses you want counted in your books. Read only: Zold never holds a key for one.", actions: roleCan(org.role, "wallets") ? secondary("Import wallet", 'data-act="import-wallet"', "add") : "" });
RENDER.wallets = async () => {
  const [{ wallets }, acc] = await Promise.all([api(`/api/orgs/${org.id}/wallets`), api(`/api/orgs/${org.id}/accounts`).catch(() => null)]);
  const unproven = wallets.filter((w) => w.proofState !== "proven").length;
  const safe = ownSafe(acc?.accounts ?? []);
  const unread = acc ? "" : `<div class="banner warn">${Z.icon("warning")}<span>Your Zold account could not be read, so it may be missing from this list. Reload to try again.</span></div>`;
  // The account's own Safe comes first: it is the account itself, so it has no proof, sync or Remove.
  const safeRow = safe ? `<tr>
        <td>${safe.company ? "Company Zold account" : "Your Zold account"}<span class="zb-sub2">SAFE</span></td><td class="z-mono" translate="no">${esc(safe.address)}</td><td id="own-safe-chain">${esc(String(chainId ?? ""))}</td>
        <td><span class="z-dim">The account itself</span></td><td>${Z.tag("Account’s own", "mint")}</td><td></td></tr>` : "";
  return unread + (wallets.length || safe
    ? `${unproven ? `<div class="banner warn">${Z.icon("verified_user")}<span>Importing a wallet does not show it is yours. Prove it by signing a short message in the wallet itself: until then it is synced and counted in your books, but its receipts are not collected into invoices.</span></div>` : ""}
      <div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Label</th><th scope="col">Address</th><th scope="col">Network</th><th scope="col">Sync</th><th scope="col">Ownership</th><th scope="col"><span class="z-sr">Actions</span></th></tr></thead><tbody>${safeRow}${wallets.map((w) => `<tr>
        <td>${esc(w.label)}<span class="zb-sub2">${esc(w.kind.toUpperCase())}</span></td><td class="z-mono" translate="no">${esc(w.address)}</td><td>${esc(String(w.chainId))}</td>
        <td>${walletSyncCell(w.sync)}</td>
        <td>${walletProofCell(w)}</td>
        <td><div class="zb-cellact">${w.proofState === "proven" || !roleCan(org.role, "wallets") ? "" : `<button type="button" class="z-btn z-btn--primary z-btn--sm" data-act="prove-wallet" data-id="${esc(w.id)}">Prove<span class="z-sr">: ${esc(w.label)}</span></button>`}
          ${w.ownership && roleCan(org.role, "wallets") ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="recheck-wallet" data-id="${esc(w.id)}">Check again<span class="z-sr">: ${esc(w.label)}</span></button>` : ""}
          ${roleCan(org.role, "wallets") ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="del-wallet" data-id="${esc(w.id)}">Remove<span class="z-sr">: ${esc(w.label)}</span></button>` : ""}</div></td></tr>`).join("")}</tbody></table></div>`
    : `<div class="z-card"><p class="empty">No wallets imported.</p></div>`);
};

/** A synced token with no feed price is booked as SYMBOL@chain:address, so it
 *  cannot merge into the real token's lots; show the symbol and the contract,
 *  and say why it has no value: on no token list, or listed but unpriced. */
const assetCell = (e) => {
  if (e.asset === "EURe") return "Euros";
  const m = /^(.*)@\d+:(0x[0-9a-f]{40})$/.exec(e.asset);
  if (!m) return esc(e.asset);
  const why = (e.tags || []).includes("unlisted") ? "not on a token list" : "no price";
  return `${esc(m[1])}<span class="zb-sub2 z-mono" translate="no">${esc(`${m[2].slice(0, 6)}…${m[2].slice(-4)}`)} · ${why}</span>`;
};

META.ledger = () => ({ title: "Every transaction", sub: "Every movement across your accounts and imported wallets.", actions: `${booksBack()}${cap("export.ledger").allowed ? secondary("Download CSV", 'data-act="export-ledger"', "download") : ""}` });
RENDER.ledger = async () => {
  if (!cap("ledger.transactions").allowed) return gateHtml("ledger.transactions");
  const { entries } = await api(`/api/orgs/${org.id}/ledger`);
  return entries.length
    ? `<div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Date</th><th scope="col">Currency</th><th scope="col">Category</th><th scope="col">Tags</th><th scope="col" class="z-tbl__num">Amount</th></tr></thead><tbody>${entries.map((e) => `<tr>
        <td class="z-dim">${esc(day(e.at))}</td><td>${assetCell(e)}</td><td>${esc(e.accountCode || "None")}</td><td class="z-dim">${esc(e.tags.join(", ") || "None")}</td>
        <td class="z-tbl__num"><span class="z-amount${e.direction === "in" ? " z-amount--in" : ""}">${e.direction === "in" ? "+" : "−"}${esc(e.amount)}</span></td></tr>`).join("")}</tbody></table></div>`
    : `<div class="z-card"><p class="empty">Nothing yet. Transactions appear once money moves or a wallet syncs.</p></div>`;
};

/** Euros from integer cents; a dash where the figure is unknown. */
const cents = (c) => (c === undefined || c === null ? "—" : eur(c / 100));
const shortHex = (h) => (h ? `${h.slice(0, 8)}…${h.slice(-4)}` : "");
/** A holding: its symbol, and which contract on which chain it is. */
const holdingCell = (x) =>
  `${esc(x.asset)}${x.token ? `<span class="zb-sub2 z-mono" translate="no">${esc(shortHex(x.token))} · chain ${esc(String(x.chainId))}</span>` : ""}`;
const signedCents = (c) => (c === undefined ? "—" : `<span class="z-amount${c >= 0 ? " z-amount--in" : ""}">${c < 0 ? "−" : ""}${eur(Math.abs(c) / 100)}</span>`);
const booksNotes = (notes = []) => `<div class="zb-notes">${notes.map((n) => `<div class="zb-note">${Z.icon("info")}<span>${esc(n)}</span></div>`).join("")}</div>`;

META.assets = () => ({ title: "Holdings and tax lots", sub: "What your wallets hold per token, what it cost, and the lots it came from. First in, first out.", actions: `${booksBack()}${linkBtn("Realised gains", "gains", "trending_up")}` });
RENDER.assets = async () => {
  if (!cap("assets.costBasis").allowed) return gateHtml("assets.costBasis");
  const d = await api(`/api/orgs/${org.id}/assets`);
  const walletName = Object.fromEntries(d.wallets.map((w) => [w.id, w.label]));
  const unproven = d.wallets.filter((w) => w.proofState !== "proven");
  const lotRow = (l) => `<tr>
      <td class="z-dim">${esc(day(l.acquiredAt))}</td>
      <td>${esc(walletName[l.walletId] || l.walletId || "Account")}${l.walletProofState && l.walletProofState !== "proven" ? ` ${Z.tag(PROOF_WORD[l.walletProofState] || l.walletProofState, "amber")}` : ""}</td>
      <td class="z-tbl__num" data-label="Quantity">${esc(l.quantity)}</td><td class="z-tbl__num" data-label="Left">${esc(l.remaining)}</td>
      <td class="z-tbl__num" data-label="Cost">${l.costCents === undefined ? "no value" : cents(l.costCents)}</td>
      <td class="z-mono z-dim" translate="no">${esc(shortHex(l.txHash))}</td></tr>`;
  const positionsHtml = d.positions.length
    ? d.positions.map((p) => `<section class="z-card" style="margin-bottom:12px" aria-label="${esc(p.asset)}">
        <div class="z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Token</th><th scope="col" class="z-tbl__num">Held</th><th scope="col" class="z-tbl__num">Cost of what is held</th><th scope="col" class="z-tbl__num">Realised to date</th></tr></thead><tbody><tr>
          <td>${holdingCell(p)}</td><td class="z-tbl__num" data-label="Held">${esc(p.quantity)}</td>
          <td class="z-tbl__num" data-label="Cost of what is held">${cents(p.costBasisCents)}${p.uncostedQuantity !== "0" ? `<span class="zb-sub2">and ${esc(p.uncostedQuantity)} with no known cost</span>` : ""}</td>
          <td class="z-tbl__num" data-label="Realised to date">${signedCents(p.realisedCents)}${p.unmeasured ? `<span class="zb-sub2">${p.unmeasured} sale${p.unmeasured === 1 ? "" : "s"} not measurable</span>` : ""}</td></tr></tbody></table></div>
        <details style="padding:0 16px 12px"><summary>${p.lots.length} lot${p.lots.length === 1 ? "" : "s"}</summary>
          <div class="z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Acquired</th><th scope="col">Wallet</th><th scope="col" class="z-tbl__num">Quantity</th><th scope="col" class="z-tbl__num">Left</th><th scope="col" class="z-tbl__num">Cost</th><th scope="col">Transaction</th></tr></thead><tbody>${p.lots.map(lotRow).join("")}</tbody></table></div></details>
      </section>`).join("")
    : `<div class="z-card"><p class="empty">No token with lots yet. A listed token a wallet receives opens one; euros and tokens on no list do not.</p></div>`;
  const quantityOnly = d.quantityOnly.length
    ? `<h2 class="zb-h2" style="margin:28px 0 6px">Tokens on no list</h2><p class="zb-hint" style="margin-bottom:12px">Counted, never valued: anyone can send any token to a wallet.</p>
      <div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Token</th><th scope="col" class="z-tbl__num">Held</th><th scope="col" class="z-tbl__num">Transfers</th></tr></thead><tbody>${d.quantityOnly.map((q) => `<tr><td>${holdingCell(q)}</td><td class="z-tbl__num">${esc(q.quantity)}</td><td class="z-tbl__num">${q.entryIds.length}</td></tr>`).join("")}</tbody></table></div>`
    : "";
  const mayRevalue = cap("ledger.transactions").allowed && roleCan(org.role, "categorise");
  const needs = d.needsValuation.length
    ? `<div class="zb-bar" style="margin:28px 0 12px"><div><h2 class="zb-h2">No value yet</h2><p class="zb-hint">The price feed had no price when these were synced. Asking again uses the same lookup for the same block time; a price cannot be typed in.</p></div>${mayRevalue ? secondary("Ask for all prices again", 'data-act="revalue-all"', "refresh") : ""}</div>
      <div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Date</th><th scope="col">Token</th><th scope="col" class="z-tbl__num">Quantity</th><th scope="col">Why</th><th scope="col"><span class="z-sr">Actions</span></th></tr></thead><tbody>${d.needsValuation.map((e) => `<tr>
        <td class="z-dim">${esc(day(e.at))}</td><td>${assetCell({ asset: e.asset, tags: [] })}</td>
        <td class="z-tbl__num"><span class="z-amount${e.direction === "in" ? " z-amount--in" : ""}">${e.direction === "in" ? "+" : "−"}${esc(e.amount)}</span></td>
        <td class="z-dim">${esc(plain(e.note || ""))}</td>
        <td><div class="zb-cellact">${mayRevalue ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="revalue-row" data-id="${esc(e.entryId)}">Ask again</button>` : ""}</div></td></tr>`).join("")}</tbody></table></div>`
    : "";
  const moved = d.moved.length
    ? `<h2 class="zb-h2" style="margin:28px 0 6px">Moved to your own addresses</h2><p class="zb-hint" style="margin-bottom:12px">Sent to your Zold account or to an address marked as your own: out of these holdings at cost, with no gain.</p>
      <div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Date</th><th scope="col">Token</th><th scope="col" class="z-tbl__num">Quantity</th><th scope="col">To</th><th scope="col" class="z-tbl__num">Cost</th></tr></thead><tbody>${d.moved.map((m) => `<tr>
        <td class="z-dim">${esc(day(m.at))}</td><td>${esc(m.asset)}</td><td class="z-tbl__num">${esc(m.quantity)}</td>
        <td>${m.to === "zold-account" ? "Your Zold account" : "An address marked as your own"}</td><td class="z-tbl__num">${cents(m.costBasisCents)}</td></tr>`).join("")}</tbody></table></div>`
    : "";
  const unreadable = d.unreadable.length
    ? `<div class="banner warn" style="margin-top:16px">${Z.icon("error")}<span>${d.unreadable.length} transaction${d.unreadable.length === 1 ? " has" : "s have"} an amount or time Zold cannot read and ${d.unreadable.length === 1 ? "is" : "are"} left out of these figures (${esc(d.unreadable.slice(0, 5).join(", "))}${d.unreadable.length > 5 ? "…" : ""}).</span></div>`
    : "";
  const shortfalls = d.shortfalls.length
    ? `<div class="banner warn" style="margin-top:16px">${Z.icon("warning")}<span>${d.shortfalls.length} transfer${d.shortfalls.length === 1 ? "" : "s"} out moved more than was ever booked (${d.shortfalls.map((s) => `${esc(s.quantity)} ${esc(s.asset)} on ${esc(day(s.at))}${s.kind === "moved" ? ", to your own address" : ""}`).join("; ")}). Usually history before the wallet’s sync start is missing. No gain is shown rather than one at zero cost.</span></div>`
    : "";
  return `${unproven.length ? `<div class="banner warn">${Z.icon("verified_user")}<span>${esc(unproven.map((w) => `${w.label} (${PROOF_WORD[w.proofState]})`).join(", "))}: counted here, and labelled on its lots, but not proven to be yours. <a href="?view=wallets" data-view-link="wallets">Prove it</a>.</span></div>` : ""}
    ${positionsHtml}${unreadable}${shortfalls}${needs}${moved}${quantityOnly}${booksNotes(d.notes)}`;
};

META.gains = () => ({ title: "Realised gains", sub: "Per month, the EUR value of what left your wallets minus the first-in, first-out cost of what it was sold from.", actions: `${booksBack()}${linkBtn("Holdings", "assets", "account_balance_wallet")}` });
RENDER.gains = async () => {
  if (!cap("assets.costBasis").allowed) return gateHtml("assets.costBasis");
  const d = await api(`/api/orgs/${org.id}/reports/realised-gains`);
  if (!d.disposals.length) return `<div class="z-card"><p class="empty">No token with lots has left your wallets yet. Euros are money and a token on no list is only counted, so neither makes a gain or a loss.</p></div>${booksNotes(d.notes)}`;
  const months = `<div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Month</th><th scope="col" class="z-tbl__num">Gains</th><th scope="col" class="z-tbl__num">Losses</th><th scope="col" class="z-tbl__num">Net</th><th scope="col" class="z-tbl__num">Not measurable</th></tr></thead><tbody>${[...d.months].reverse().map((m) => `<tr>
      <td>${esc(m.month)}</td><td class="z-tbl__num">${cents(m.gainsCents)}</td><td class="z-tbl__num">${cents(m.lossesCents)}</td>
      <td class="z-tbl__num">${signedCents(m.realisedCents)}</td><td class="z-tbl__num">${m.unmeasured || ""}</td></tr>`).join("")}</tbody></table></div>`;
  const rows = [...d.disposals].reverse().map((x) => `<tr>
      <td class="zb-top z-dim">${esc(day(x.at))}</td><td class="zb-top">${holdingCell(x)}</td><td class="zb-top z-tbl__num">${esc(x.quantity)}</td>
      <td class="zb-top z-tbl__num">${cents(x.proceedsCents)}</td><td class="zb-top z-tbl__num">${cents(x.costBasisCents)}</td>
      <td class="zb-top z-tbl__num">${x.realisedCents === undefined ? `<span class="z-dim">not measurable</span><span class="zb-sub2">${esc(x.notMeasurable || "")}</span>` : signedCents(x.realisedCents)}</td>
      <td class="zb-top">${x.consumed.map((c) => `<span class="zb-sub2">${esc(c.quantity)} from ${esc(c.lotId.replace(/^lot_/, ""))}${c.costCents === undefined ? ", no cost" : `, ${cents(c.costCents)}`}</span>`).join("") || `<span class="z-dim">none</span>`}</td>
      <td class="zb-top z-mono z-dim" translate="no">${esc(shortHex(x.txHash))}${x.sameTransaction.length ? `<span class="zb-sub2">same transaction: ${esc(x.sameTransaction.join(", "))}</span>` : ""}</td></tr>`).join("");
  const unreadable = d.unreadable?.length
    ? `<div class="banner warn">${Z.icon("error")}<span>${d.unreadable.length} transaction${d.unreadable.length === 1 ? " has" : "s have"} an amount or time Zold cannot read and ${d.unreadable.length === 1 ? "is" : "are"} left out of these figures.</span></div>`
    : "";
  return `${unreadable}${months}
    <h2 class="zb-h2" style="margin:28px 0 12px">Every sale</h2>
    <div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Date</th><th scope="col">Token</th><th scope="col" class="z-tbl__num">Quantity</th><th scope="col" class="z-tbl__num">Value when it left</th><th scope="col" class="z-tbl__num">Cost (FIFO)</th><th scope="col" class="z-tbl__num">Gain or loss</th><th scope="col">Lots used</th><th scope="col">Transaction</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${booksNotes(d.notes)}`;
};

META.coa = () => ({ title: "Categories", sub: "Your categories, and the rules that sort transactions into them.", actions: `${booksBack()}${roleCan(org.role, "categorise") ? secondary("Add a category", 'data-act="new-coa"', "add") : ""}` });
RENDER.coa = async () => {
  if (!cap("coa.manage").allowed) return gateHtml("coa.manage");
  const { accounts, rules } = await api(`/api/orgs/${org.id}/chart-of-accounts`);
  return `<div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Code</th><th scope="col">Name</th><th scope="col">Type</th></tr></thead><tbody>${accounts.map((a) => `<tr><td class="z-mono">${esc(a.code)}</td><td>${esc(plain(a.name))}</td><td>${Z.tag(a.type)}</td></tr>`).join("")}</tbody></table></div>
    <div class="zb-bar" style="margin:28px 0 12px"><div><h2 class="zb-h2">Rules</h2><p class="zb-hint">Most specific wins: contact, then wallet and currency, then the transaction type. Running them again never overwrites a category you set by hand.</p></div>${roleCan(org.role, "categorise") ? secondary("Run the rules again", 'data-act="apply-rules"', "refresh") : ""}</div>
    ${rules.length ? `<div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Scope</th><th scope="col">Match</th><th scope="col">Direction</th><th scope="col">Category</th></tr></thead><tbody>${rules.map((r) => `<tr><td>${Z.tag(r.scope)}</td><td class="z-dim">${esc(JSON.stringify(r.match).replace(/[{}"]/g, ""))}</td><td>${esc(r.direction)}</td><td class="z-mono">${esc(r.accountCode)}</td></tr>`).join("")}</tbody></table></div>` : `<div class="z-card"><p class="empty">No rules yet.</p></div>`}`;
};

/**
 * The accountant's month: one line per economic event, a Beleg per line, the
 * Lexware CSV and the ZIP. Figures from a conversion carry the rule-2 label
 * until a swap has moved real money.
 */
const EVENT_LABEL = {
  sepa_in: "Bank transfer in", sepa_out: "Bank transfer out", sepa_out_reversal: "Returned transfer",
  crypto_converted: "Digital dollars to euros", crypto_held: "Digital dollars in", crypto_disposal: "Digital dollars to euros (gain or loss)", eure_in: "Digital euros in", sweep: "Exchange difference",
};
export let exportMonth = null;
export const setExportMonth = (v) => { exportMonth = v; };

META.export = () => ({ title: "Export", sub: "One line per event on the euro account, the way a PayPal or Stripe account appears in the books. Each line gets one booking receipt (Beleg): the signed document your accountant files against it.", actions: booksBack() });
RENDER.export = async () => {
  if (!cap("export.ledger").allowed) return gateHtml("export.ledger");
  const first = await api(`/api/orgs/${org.id}/bookkeeping/statement`);
  const months = first.months.length ? first.months : [new Date().toISOString().slice(0, 7)];
  if (!exportMonth || !months.includes(exportMonth)) setExportMonth(months[0]);
  const d = await api(`/api/orgs/${org.id}/bookkeeping/statement?month=${encodeURIComponent(exportMonth)}`);
  const integrations = cap("integrations.accounting").allowed
    ? (await api(`/api/orgs/${org.id}/integrations`).catch(() => null))?.integrations : null;
  const withBeleg = d.lines.filter((l) => l.documentCode).length;
  const stale = d.lines.filter((l) => l.belegStale).length;
  // A stale receipt still opens the files: they say it was left out and why.
  const dis = withBeleg || stale ? "" : ` disabled title="Create receipts for ${esc(exportMonth)} first"`;
  const mayBook = roleCan(org.role, "categorise");
  return `${d.swapsHaveExecuted ? "" : `<div class="banner warn">${Z.icon("science")}<span>${esc(plain(d.note || ""))}</span></div>`}
    <div class="zb-bar"><div class="zb-inline"><label for="x-month" style="margin:0">Month</label>
      <select id="x-month" style="width:auto">${months.map((m) => `<option ${m === exportMonth ? "selected" : ""}>${esc(m)}</option>`).join("")}</select></div>
      <div class="row-actions">
        ${mayBook ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="export-rebuild">Rebuild lines</button>
        <button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="export-prepare">Create receipts for ${esc(exportMonth)}</button>` : ""}
        <button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="export-csv"${dis}>Lexware CSV</button>
        <button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="export-zip"${dis}>Receipts as ZIP</button>
        ${mayBook && integrations?.getmyinvoices?.connected ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="gmi-push"${dis}>Send to GetMyInvoices</button>` : ""}
      </div></div>
    <p class="zb-hint" style="margin-bottom:12px">${d.lines.length} line${d.lines.length === 1 ? "" : "s"}, ${withBeleg} with a receipt.${stale ? ` ${stale} with a receipt that no longer matches the books: replace it below.` : ""}${withBeleg || stale || !d.lines.length ? "" : " The CSV and the ZIP open once a line has its receipt: press Create receipts."}${mayBook && integrations && !integrations.getmyinvoices?.connected ? ` <a href="?view=integrations" data-view-link="integrations">Connect GetMyInvoices</a> to send the receipts there.` : ""}</p>
    ${d.lines.length ? `<div class="z-card z-tbl-wrap"><table class="z-tbl"><thead><tr><th scope="col">Value date</th><th scope="col">Event</th><th scope="col">Who</th><th scope="col">Reference</th><th scope="col" class="z-tbl__num">Euros</th><th scope="col">Receipt</th></tr></thead><tbody>${d.lines.map((l) => `<tr>
        <td class="zb-top z-dim">${esc(day(ymd(l.valueDate)))}${l.bookingDate !== l.valueDate ? `<span class="zb-sub2">booked ${esc(day(ymd(l.bookingDate)))}</span>` : ""}</td>
        <td class="zb-top">${esc(EVENT_LABEL[l.event] || l.event)}${l.unexecuted ? ` ${Z.tag("Unproven", "amber")}` : ""}</td>
        <td class="zb-top">${esc(l.counterparty?.name || "")}<span class="zb-sub2 z-mono">${esc(l.counterparty?.iban ? maskIban(l.counterparty.iban) : l.counterparty?.address ? `${l.counterparty.address.slice(0, 10)}…` : "")}</span></td>
        <td class="zb-top">${esc(l.reference)}${l.ownTransfer ? `<span class="zb-sub2">Between my own accounts</span>` : ""}${l.links?.invoiceNumber ? `<span class="zb-sub2">Invoice ${esc(l.links.invoiceNumber)}</span>` : ""}</td>
        <td class="zb-top z-tbl__num">${Z.amount({ value: Math.abs(l.amountCents) / 100, direction: l.amountCents >= 0 ? "in" : "out" })}</td>
        <td class="zb-top">${l.documentCode ? `<a class="zb-beleg" href="${esc(l.documentUrl)}" target="_blank" rel="noopener">${Z.icon("attach_file")}${esc(l.documentCode)}<span class="z-sr"> (opens in a new tab)</span></a>` : l.belegStale ? staleBeleg(l, mayBook) : mayBook ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="line-beleg" data-line="${esc(l.id)}">Create<span class="z-sr"> a booking receipt</span></button>` : '<span class="z-dim">None yet</span>'}</td></tr>`).join("")}</tbody></table></div>`
      : `<div class="z-card"><p class="empty">No statement lines in ${esc(exportMonth)}. Lines appear once money moves on an account backed by a member’s own account.</p></div>`}`;
};

/* ==========================================================================
   Connections
   ========================================================================== */

META.integrations = () => ({ title: "Connections", sub: "Get your books into the software your accountant already uses.", actions: "" });

const conn = (logo, title, sub, tag, text, act, wide = false) => `<section class="z-card zb-conn${wide ? " zb-conn--wide" : ""}" aria-label="${esc(title)}">
    <div class="zb-conn__head"><span class="zb-conn__logo" aria-hidden="true">${esc(logo)}</span><span class="z-row__main"><span class="z-row__title">${esc(title)}</span><span class="z-row__sub">${esc(sub)}</span></span>${tag}</div>
    <p>${text}</p><div class="zb-actions">${act}</div></section>`;

RENDER.integrations = async () => {
  if (!cap("integrations.accounting").allowed) return gateHtml("integrations.accounting");
  const r = await api(`/api/orgs/${org.id}/integrations`);
  const g = r.integrations.getmyinvoices;
  // The key is the organisation's (org.update): owners and admins, the same people who manage members.
  const mayConnect = roleCan(org.role, "members");
  const gmi = g.connected
    ? conn("GMI", "GetMyInvoices", `Connected to ${g.accountName || "your account"}${g.accountEmail ? ` (${g.accountEmail})` : ""} since ${day(g.connectedAt)}`, Z.tag("Beta"),
      "A month’s bank lines go to a manual bank account there, each with its booking receipt attached as a paid document. Sending twice adds nothing twice. Your accountant takes it from there.",
      `${roleCan(org.role, "categorise") ? primary("Send a month’s receipts", 'data-act="gmi-push"', "upload") : ""}${mayConnect ? secondary("Remove key", 'data-act="gmi-disconnect"') : ""}`, true)
    : conn("GMI", "GetMyInvoices", "API key · sends receipts each month", Z.tag("Beta"),
      "A month’s bank lines go to a manual bank account there, each with its booking receipt attached as a paid document. Sending twice adds nothing twice. Your accountant takes it from there.",
      !r.available ? `<p class="desc">Not available here: ${esc(plain(g.needs || ""))}.</p>` : mayConnect ? primary("Connect", 'data-act="gmi-drawer"', "link") : '<p class="desc">An owner or admin connects it.</p>', true);
  return `<h2 class="z-eyebrow zb-conn__group zb-conn__group--first">Sends your books for you</h2>
    ${gmi}
    <h2 class="z-eyebrow zb-conn__group">File exports</h2>
    <div class="zb-grid3">
      ${conn("LO", "Lexware Office", "CSV import", "", "Download the month’s bank lines as a Lexware CSV and import them as an offline account.", linkBtn("Download from Books", "books", "download"))}
      ${conn("sev", "sevDesk", "Not built yet", Z.tag("Soon"), "Until it’s built, use the Lexware CSV and the receipts ZIP from Books. sevDesk imports both.", linkBtn("CSV and ZIP", "books", "folder_zip"))}
      ${conn("DATEV", "DATEV", "Not built yet", Z.tag("Soon"), "Your tax adviser can take the receipts ZIP for now.", linkBtn("Exports", "books", "download"))}
    </div>
    <div class="zb-notes"><div class="zb-note">${Z.icon("person")}<span>Or give your accountant read-only access as a member with the Accountant role. They can export on their own.</span>${cap("members.manage").allowed ? linkBtn("Members", "members") : ""}</div></div>`;
};

/* ==========================================================================
   Documents: statements, balance confirmations, proofs of ownership and
   receipts. They belong to the account that backs the org's euro account
   (documents are a user's, routes/documents.ts), so they are offered here
   only to the member whose own account it is.
   ========================================================================== */

const DOC_LABEL = { statement: "Account statement", receipt: "Transfer receipt", balance: "Balance confirmation", ownership: "Proof of ownership", beleg: "Booking receipt" };
const DOC_ICON = { statement: "description", receipt: "receipt_long", balance: "account_balance", ownership: "verified_user", beleg: "attach_file" };
export const docMonth = { value: null };
/** Receipts list the most recent paid transfers only. */
const RECEIPT_ROWS = 50;
/** A document link from the API, opened only if it is ours or https. */
export const docHref = (url) => (typeof url === "string" && (url.startsWith("/") || /^https:\/\//i.test(url)) ? url : null);

META.documents = () => ({ title: "Statements and documents", sub: "Statements, balance confirmations, proof of ownership and the booking receipt for each line. Anyone you give one to can check it at the address printed on it.", actions: "" });

RENDER.documents = async () => {
  const { accounts } = await api(`/api/orgs/${org.id}/accounts`);
  const euro = accounts.find((a) => a.currency === "EUR" && a.status === "active");
  if (!euro) return `<div class="z-card"><p class="empty">The euro account isn’t open yet, so there is nothing to document. ${linkBtn("Accounts", "accounts")}</p></div>`;
  if (!me || euro.backingUserId !== me.id) {
    return `<div class="z-card"><p class="empty">This account spends from a member’s own account, and its documents are issued from there. Ask that member for a statement or proof of ownership.</p></div>`;
  }
  const [docs, tx] = await Promise.all([
    api(`/api/users/${me.id}/documents`).then((r) => r.documents || []),
    // The documents still render without the payment list; it says it failed.
    api(`/api/users/${me.id}/transfers`).then((r) => r.transfers || []).catch(() => null),
  ]);
  const months = Array.from({ length: 12 }, (_, i) => {
    const now = new Date();
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    return { value: d.toISOString().slice(0, 7), label: d.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }) };
  });
  const chosen = docMonth.value || months[0].value;
  // The API issues these two letters only for a verified account
  // (documents.ts holderLetterRefusal, 409 ACCOUNT_NOT_VERIFIED).
  const letters = me?.kycStatus === "approved";
  const paid = (tx || []).filter((t) => t.rail === "sepa" && t.state === "PAID").slice(0, RECEIPT_ROWS);
  const create = `<section class="card"><div class="h"><div><h2>Create</h2><p class="desc">Each one opens in a new tab, ready to print or save as PDF.</p></div></div>
    <div class="zb-doc-create">
      <div><label for="doc-month">Statement month</label><select id="doc-month">${months.map((m) => `<option value="${m.value}"${m.value === chosen ? " selected" : ""}>${esc(m.label)}</option>`).join("")}</select></div>
      ${primary("Statement", 'data-act="doc-statement"', "description")}
      ${letters ? `${secondary("Balance confirmation", 'data-act="doc-balance"', "account_balance")}
      ${secondary("Proof of ownership", 'data-act="doc-ownership"', "verified_user")}` : ""}
    </div>
    <p class="desc" style="margin-top:12px">${letters
      ? `The proof of ownership asks for your ${Z.passkeyName()}: the account itself confirms it, which shows you control it.`
      : "Balance confirmations and proofs of ownership are issued once Monerium has verified you and your IBAN is active."}</p></section>`;
  const issued = docs.length
    ? table([["Document"], ["Details"], ["Issued"], [""]], docs.map((d) => `<tr>
        <td>${Z.icon(DOC_ICON[d.kind] || "description")} ${esc(DOC_LABEL[d.kind] || d.kind)}</td>
        <td>${esc(d.summary || "")}${d.revokedAt ? ` ${Z.tag("Revoked")}` : ""}</td>
        <td class="mono">${esc(day(d.createdAt))}</td>
        <td class="num">${docHref(d.url) ? `<a class="z-btn z-btn--secondary z-btn--sm" href="${esc(docHref(d.url))}" target="_blank" rel="noopener">Open</a>` : ""}</td></tr>`))
    : `<div class="z-card"><p class="empty">Nothing issued yet.</p></div>`;
  const payments = tx === null
    ? `<div class="z-card"><p class="empty">Your payments could not be loaded, so their receipts aren’t listed. Reload to try again.</p></div>`
    : paid.length
    ? table([["Paid"], ["To"], ["Amount", "num"], [""]], paid.map((t) => `<tr>
        <td class="mono">${esc(day(t.updatedAt || t.createdAt))}</td>
        <td>${esc(t.recipientName || "—")}</td>
        <td class="num">${esc(eur(t.sendEur))}</td>
        <td class="num"><span class="zb-actions" style="justify-content:flex-end">${secondary("Receipt", `data-act="doc-receipt" data-id="${esc(t.id)}"`)}<a class="z-btn z-btn--secondary z-btn--sm" href="/app#share-compose/${encodeURIComponent(t.id)}" target="_blank" rel="noopener">Share</a></span></td></tr>`))
    : `<div class="z-card"><p class="empty">No bank transfer from this account has been paid yet.</p></div>`;
  return `${create}
    <h2 class="zb-h2" style="margin:28px 0 12px">Issued</h2>${issued}
    <h2 class="zb-h2" style="margin:28px 0 12px">Receipts for payments</h2>${payments}`;
};

/* ==========================================================================
   Coming soon: what this organisation can't do yet, and why. The personal
   app has its own list; linking there showed a company its owner's account.
   ========================================================================== */

META.soon = () => ({ title: "Coming soon", sub: "What this organisation can’t do yet, and why. Each one switches on here as soon as it works.", actions: "" });

RENDER.soon = async () => {
  // Each list is read on its own; one that fails leaves its row out rather
  // than claiming something the API did not say.
  const [acc, cur] = await Promise.allSettled([api(`/api/orgs/${org.id}/accounts`), api("/api/orgs/currencies")]);
  const accounts = acc.status === "fulfilled" ? acc.value.accounts : null;
  const later = (cur.status === "fulfilled" ? cur.value.currencies || [] : []).filter((c) => !c.available && c.code !== "EUR").map((c) => c.code);
  const lead = Z.iconTile({ icon: "hourglass_top", tone: "a" });
  const euroClosed = accounts !== null && !accounts.some((a) => a.currency === "EUR" && a.status === "active");
  const rows = [
    ...(euroClosed ? [Z.row({ lead, title: "Euro account", sub: org.entity === "company" ? "Issuing the company’s IBAN onto its Safe is not yet live" : org.type === "business" ? "Opens once the company’s IBAN is connected" : "Opens once your IBAN is connected", href: "?view=accounts" })] : []),
    ...(later.length ? [Z.row({ lead, title: "Accounts in other currencies", sub: `${later.length > 1 ? `${later.slice(0, -1).join(", ")} and ${later.at(-1)}` : later[0]}: waiting on an account provider`, soon: true })] : []),
    Z.row({ lead, title: "More countries", sub: "Bank transfers reach Europe only, for now", soon: true }),
    Z.row({ lead, title: "Paying a crypto wallet", sub: "Not built yet", soon: true }),
    Z.row({ lead, title: "sevDesk and DATEV", sub: "Use the Lexware CSV and the receipts ZIP until then", soon: true }),
    Z.row({ lead, title: "Ask Zold in your own words", sub: "Connecting NEAR AI, an AI model. Until then Home answers set questions", soon: true }),
  ];
  return Z.listGroup({ rows });
};

export const settingsBack = () => linkBtn("Settings", "settings", "arrow_back");

/* The languages an invoice can be written in — mirrors INVOICE_LANGUAGES in
   domain/invoicing.ts. Anything outside the set resolves to English. */
export const INVOICE_LANGUAGE_OPTIONS = [["en", "English"], ["de", "Deutsch"], ["fr", "Français"], ["es", "Español"]];

META.organisation = () => ({ title: org.type === "personal" ? "Profile" : "Business profile", sub: "Who you are on every invoice you issue. The country decides which invoicing rules apply.", actions: `${settingsBack()}${primary("Save", 'data-act="save-org"')}` });

/* The fields invoices print about the issuer: one place, read by the
   invoicing profile and every invoice. Labels follow the country. */
function issuerFieldsHtml(country) {
  const n = issuerFieldNames(country);
  const ids = issuerIds(org);
  const d = org.issuerDetails || {};
  const inp = (id, label, value, ex) => `<div><label for="${id}">${esc(label)} <span class="desc">(optional)</span></label><input id="${id}" name="${id}" autocomplete="off" spellcheck="false" value="${esc(value || "")}"${ex ? ` placeholder="${esc(ex)}…"` : ""} /></div>`;
  return `<div id="s-issuer">
      <h3 class="z-eyebrow" style="margin:18px 0 6px">Tax registration</h3>
      <p class="desc" style="margin:0 0 6px">Most countries require at least one of these on an invoice. A number Zold has no format for is printed as you write it.</p>
      <div class="grid g2">${inp("s-vatid", n.vatId, ids.vatId, n.vatEx)}${inp("s-taxno", n.taxNumber, ids.taxNumber, n.taxEx)}</div>
      <h3 class="z-eyebrow" style="margin:18px 0 6px">Company registration</h3>
      <div class="grid g2">${inp("s-court", n.court, d.registerCourt, n.courtEx)}${inp("s-reg", n.regNo, d.registerNumber, n.regEx)}</div>
      <div class="grid g2">${inp("s-gf", n.director, d.managingDirector, "")}</div>
    </div>`;
}

RENDER.organisation = async () => {
  return { html: `<form class="card" id="org-form" data-z-nosubmit>
      <div class="grid g2">
        <div><label for="s-name">Name</label><input id="s-name" name="organization" autocomplete="organization" value="${esc(org.name)}"${org.type === "personal"
          ? ' readonly aria-describedby="s-name-hint" /><p class="zb-hint" id="s-name-hint">Your personal space is named after you. Change your name in the Zold app, under Profile.</p>' : " />"}</div>
        <div><label for="s-legal">Legal name</label><input id="s-legal" name="legal" autocomplete="off" value="${esc(org.legalName || "")}" /></div>
      </div>
      <label for="s-addr1">Registered address</label>
      <input id="s-addr1" name="address-line1" autocomplete="address-line1" value="${esc(org.address?.line1 || "")}" placeholder="Street and number…" />
      <label for="s-addr2" class="z-sr">Address line 2</label>
      <input id="s-addr2" name="address-line2" autocomplete="address-line2" value="${esc(org.address?.line2 || "")}" placeholder="Address line 2 (optional)…" style="margin-top:8px" />
      <div class="zb-addr3">
        <div><label for="s-zip">Postcode</label><input id="s-zip" name="postal-code" autocomplete="postal-code" inputmode="${zipMode(org.address?.country)}" spellcheck="false" value="${esc(org.address?.postalCode || "")}" /></div>
        <div><label for="s-city">City</label><input id="s-city" name="city" autocomplete="address-level2" value="${esc(org.address?.city || "")}" /></div>
        <div><label for="s-country">Country</label>${countrySelect("s-country", org.address?.country)}</div>
      </div>
      ${issuerFieldsHtml(org.address?.country)}
      <div class="grid g2" style="margin-top:12px">
        <div><label for="s-email">Email on your invoices <span class="desc">(optional)</span></label><input id="s-email" name="invoice-email" type="email" autocomplete="email" spellcheck="false" value="${esc(org.email || "")}" /></div>
        <div><label for="s-notify">Notification email</label><input id="s-notify" name="email" type="email" autocomplete="email" spellcheck="false" value="${esc(org.notificationEmail || "")}" /></div>
        <div><label for="s-currency">Reporting currency</label>
          <input id="s-currency" name="currency" autocomplete="off" value="${esc(org.reporting.currency)}" style="max-width:140px" /></div>
        <div><label for="s-tz">Reporting time zone <span class="desc">(monthly reports run in it)</span></label>
          <input id="s-tz" name="timezone" list="z-tz" autocomplete="off" value="${esc(org.reporting.timeZone)}" />
          <datalist id="z-tz">${(Intl.supportedValuesOf ? Intl.supportedValuesOf("timeZone") : []).map((z) => `<option value="${esc(z)}"></option>`).join("")}</datalist></div>
      </div>
      <div class="zb-actions">${primary("Save", 'data-act="save-org"')}</div>
    </form>`,
  // The field names follow the country as it is picked; what was typed stays.
  bind: () => {
    // Typed and not saved: a reload (a pull down on a phone) asks first.
    $("#org-form")?.addEventListener("input", (e) => { e.currentTarget.dataset.dirty = "1"; });
    $("#s-country")?.addEventListener("change", (e) => {
    $("#s-zip").inputMode = zipMode(e.target.value);
    const typed = Object.fromEntries(["s-vatid", "s-taxno", "s-court", "s-reg", "s-gf"].map((id) => [id, $("#" + id)?.value ?? ""]));
    $("#s-issuer").outerHTML = issuerFieldsHtml(e.target.value);
    for (const [id, v] of Object.entries(typed)) $("#" + id).value = v;
    });
  } };
};
window.addEventListener("beforeunload", (e) => { if ($("#org-form")?.dataset.dirty) e.preventDefault(); });
// A tap on another screen never leaves the document, so it asks here, before the link's own handler.
// shortcut: Back and search results are not asked, keep the typed profile across views if that loses work.
document.addEventListener("click", (e) => {
  // A modifier-click opens a tab and the form stays.
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (e.target.closest?.("a[data-view], a[data-view-link]") && $("#org-form")?.dataset.dirty
    && !confirm("Leave without saving your changes?")) { e.preventDefault(); e.stopPropagation(); }
}, true);

/* ==========================================================================
   The invoicing profile
   Two rules from the tax code shape this screen:
    - Only optional blocks can be toggled. Everything § 14 UStG requires is
      always rendered; if a mandatory field could be switched off, the
      customer would lose their input-tax deduction.
    - Charging VAT or not is an either/or with a reason attached, never a rate
      box that can be zeroed. Showing tax you do not owe makes you liable for
      it (§ 14c UStG).
   ========================================================================== */

/**
 * What rules apply and how far we check them. "statutory": we encoded the
 * paragraphs; "directive": only the EU baseline; "structural": no tax law.
 * Rendered wherever an invoice is issued so `ok` is not over-read.
 */
export function jurisdictionBanner(j, disclaimer, notVerified) {
  const what = {
    statutory: "rules encoded to statute",
    directive: "Zold checks the content the EU VAT Directive requires; national tax rules aren’t checked.",
    structural: "tax rules aren’t checked. Zold checks only that your details and a unique invoice number are on the invoice.",
  }[j.verification];
  return `<details class="card zb-juris"><summary class="zb-summary">
      <span><b>${esc(j.countryName)}</b><span class="desc">: ${esc(what)}</span></span>${Z.icon("expand_more")}</summary>
    <p class="desc" style="margin:10px 0">${esc(plain(j.basis))} ${esc(plain(disclaimer))}</p>
    <p class="z-eyebrow" style="margin:10px 0 6px">Not checked by Zold</p>
    <ul class="desc" style="margin:0 0 0 18px">${(notVerified ?? []).map((x) => `<li>${esc(plain(x))}</li>`).join("")}</ul></details>`;
}

/* Which IBAN invoices print, and whether payments to it are matched. Only the
   org account's own IBAN is one Zold sees money arrive on. */
function bankNote(set, account) {
  const same = (a, b) => String(a || "").replace(/\s+/g, "").toUpperCase() === String(b || "").replace(/\s+/g, "").toUpperCase();
  if (!account) {
    return `<p class="desc" style="margin-top:-4px">${set
      ? "No Zold account with an IBAN yet, so payments to this IBAN are not matched to invoices automatically."
      : "Empty: invoices print no bank details until your Zold account has an IBAN or you enter one."}</p>`;
  }
  if (!set) return `<p class="desc" style="margin-top:-4px">Empty: invoices show your Zold account’s IBAN, ${esc(Z.groupIban(account.iban))}. Payments to it mark invoices paid.</p>`;
  if (same(set, account.iban)) return `<p class="desc" style="margin-top:-4px">Your Zold account’s IBAN. Payments to it mark invoices paid.</p>`;
  return `<p class="desc" style="margin-top:-4px">${Z.tag("Not matched", "amber")} This is not your Zold account’s IBAN (${esc(Z.groupIban(account.iban))}). Zold doesn’t see payments to it, so invoices paid there have to be marked paid by hand. Clear the field to use the Zold account.</p>`;
}

META["invoicing-settings"] = () => ({ title: "Invoicing profile", sub: "Set once, filled in on every invoice.", actions: `${settingsBack()}<button type="button" class="z-btn z-btn--primary" data-act="save-invoicing">Save</button>` });

RENDER["invoicing-settings"] = async () => {
  const d = await api(`/api/orgs/${org.id}/invoicing/profile`);
  const p = d.profile, iss = d.issuer, ref = d.reference, j = d.jurisdiction;
  const on = (k) => (p.display?.[k] !== false ? "checked" : "");
  const f = (id, label, value, extra = "") => `<label for="${id}">${label}</label><input id="${id}" name="${id}" autocomplete="off" value="${esc(value ?? "")}" ${extra} />`;
  const sug = d.suggested || {};
  const names = issuerFieldNames(iss.country);
  const a = org.address || {};
  const editProfile = linkBtn("Edit", "organisation", "edit");
  const missing = [
    !(iss.addressLine && iss.city && iss.country) ? "an address" : "",
    !(iss.vatId || iss.taxNumber) ? "a tax number" : "",
  ].filter(Boolean);
  const issuerRows = [
    ["Name", iss.name], ["Address", [a.line1, a.line2, [a.postalCode, a.city].filter(Boolean).join(" ")].filter(Boolean).join(", ")],
    ["Country", j.countryName], [names.vatId, iss.vatId], [names.taxNumber, iss.taxNumber],
    ["Registration", [p.registerCourt, p.registerNumber].filter(Boolean).join(" ")], [names.director, p.managingDirector],
  ].filter(([, v]) => v);
  return { bind: bindLogoUpload, html: jurisdictionBanner(j, d.disclaimer, d.notVerified) + `
  ${card("From your business profile", esc(j.ruleSet === "DE"
      ? "Printed at the top of every invoice. § 14 Abs. 4 UStG requires your full name, address and either a Steuernummer or a USt-IdNr."
      : j.ruleSet === "EU"
        ? `Printed at the top of every invoice. Art. 226 of the VAT Directive requires your full name, address and VAT number; ${j.countryName}’s own additions aren’t checked.`
        : `Printed at the top of every invoice. Almost every country requires your full name, address and a tax number. Zold doesn’t know which one ${j.countryName || "your country"} wants: add it as your own rule if these don’t fit.`),
    `<dl class="zb-set-rows">${issuerRows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
     ${missing.length ? `<div class="zb-note zb-note--a" style="margin-top:10px">${Z.icon("badge")}<span>Your business profile has no ${esc(missing.join(" and no "))} yet. Invoices need ${missing.length > 1 ? "them" : "it"}.</span></div>` : ""}
     ${!org.legalName && sug.source === "monerium" ? `<p class="desc" style="margin-top:8px">Your Monerium profile names you ${esc(sug.name)}. Add it as the legal name in your business profile if that is what the register says.</p>` : ""}`,
    editProfile)}
  ${card("Logo", "Printed top right on new invoices. PNG, JPEG or WebP; Zold scales it to at most 800 × 230 pixels and 40 kB. Invoices already issued keep the logo they were issued with.",
    `<div id="i-logo-box">${p.logo ? `<img src="${esc(p.logo)}" alt="Your current logo" style="display:block;max-width:220px;max-height:64px;margin-bottom:12px;background:#fff;padding:8px;border-radius:6px">` : `<p class="desc" style="margin-bottom:12px">No logo yet.</p>`}
     ${!roleCan(org.role, "profile") ? `<p class="desc">An owner or admin can change it.</p>` : `<label for="i-logo" class="z-btn z-btn--secondary z-btn--sm" style="cursor:pointer">${Z.icon("upload")}<span>${p.logo ? "Replace logo" : "Upload logo"}</span></label>
     <input id="i-logo" type="file" accept="image/png,image/jpeg,image/webp" class="z-sr" />
     ${p.logo ? `<button type="button" class="z-link-btn" data-act="remove-invoice-logo" style="margin-left:12px">Remove</button>` : ""}
     <div id="i-logos-kept"></div>`}</div>`)}
  ${card("Tax and numbering", "Defaults for new invoices. Each invoice can change them.",
    `<div class="grid g2"><div>
        <label for="i-lang">Invoice language</label>
        <select id="i-lang" name="i-lang">${INVOICE_LANGUAGE_OPTIONS.map(([v, l]) => `<option value="${v}"${p.language === v ? " selected" : ""}>${l}</option>`).join("")}</select>
        <label for="i-rate">Usual VAT rate</label>
        ${ref.vatRates
          ? `<select id="i-rate" name="i-rate">${ref.vatRates.map((r) => `<option value="${r}" ${p.defaultVatRate === r ? "selected" : ""}>${r} %</option>`).join("")}</select>`
          : `<input id="i-rate" name="i-rate" type="number" min="0" max="100" step="0.1" value="${esc(p.defaultVatRate ?? "")}" placeholder="23…" />
             <p class="desc" style="margin-top:6px">Zold keeps no rate table for ${esc(j.countryName)}, so it won’t guess. Set the rate you charge.</p>`}
        <label class="zb-check"><input type="checkbox" id="i-klein" ${p.smallBusiness ? "checked" : ""} />
          <span><b>${j.ruleSet === "DE" ? "Kleinunternehmer (§ 19 UStG)" : "Small business scheme"}</b>New invoices don’t charge VAT, and charging it is refused.${j.ruleSet === "DE" ? " The § 19 note is printed." : " You supply the note your country requires."}</span></label>
      </div><div>
        ${f("i-terms-days", "Days to pay", p.paymentTermsDays, 'type="number" min="0" inputmode="numeric"')}
        ${f("i-terms", "Payment terms note", p.paymentTermsNote, `placeholder="${esc(p.language === "de" ? "Zahlbar innerhalb von 14 Tagen ohne Abzug" : "Payable within 14 days")}…"`)}
        <label for="i-prefix">Invoice number series</label>
        <div style="display:flex;gap:8px"><input id="i-prefix" name="i-prefix" autocomplete="off" value="${esc(p.numberSeries.prefix)}" placeholder="INV-{YYYY}-…" />
          <label for="i-next" class="z-sr">Next number</label><input id="i-next" name="i-next" autocomplete="off" type="number" min="1" inputmode="numeric" value="${esc(p.numberSeries.next)}" style="width:110px" /></div>
        <p class="desc" style="margin-top:6px">Next: <b>${esc(p.numberSeries.prefix.replace("{YYYY}", new Date().getFullYear()))}${String(p.numberSeries.next).padStart(p.numberSeries.padding, "0")}</b>. A number is used once; it doesn’t have to be gapless${esc(j.ruleSet === "DE" ? " (§ 14 Abs. 4 Nr. 4 UStG)" : j.ruleSet === "EU" ? " (Art. 226(2) VAT Directive)" : "")}.</p>
      </div></div>`)}
  ${card("Bank details and footer", "Shown on the invoice when the matching block is switched on below. Customers can also pay with the Pay button on the invoice.",
    `<div class="grid g2"><div>
        ${f("i-bank-holder", "Account holder", p.bank?.holder, d.accountBank ? `placeholder="${esc(d.accountBank.holder)}…"` : "")}
        ${f("i-bank-iban", "IBAN", p.bank?.iban, `spellcheck="false"${d.accountBank ? ` placeholder="${esc(Z.groupIban(d.accountBank.iban))}…"` : ""}`)}
        ${bankNote(p.bank?.iban, d.accountBank)}
        ${f("i-bank-bic", "BIC", p.bank?.bic, 'spellcheck="false"')}
      </div><div>
        ${f("i-footer", "Footer note", p.footerNote)}
        <p class="desc" style="margin-top:6px">Printed with your company registration from the business profile.</p>
      </div></div>`)}
  ${card("What appears on the invoice", `Optional blocks only. Everything ${esc(j.ruleSet === "DE" ? "§ 14 UStG" : j.ruleSet === "EU" ? "the VAT Directive" : "Zold checks")} requires is always printed: a switch that can produce an invalid invoice is worse than no switch.`,
    `<div class="grid g3">${ref.displayOptions.map((k) => `<label class="zb-check" style="margin:4px 0"><input type="checkbox" data-display="${esc(k)}" ${on(k)} /><span style="color:var(--z-text)">${esc(k.replace(/([A-Z])/g, " $1").toLowerCase())}</span></label>`).join("")}</div>`)}
  ${card("Your own rules", `For anything ${esc(j.countryName)} requires that Zold doesn’t encode. The note you write is printed on the invoice word for word; Zold doesn’t check it.`,
    (p.customReasons ?? []).length
      ? `<table><thead><tr><th>Id</th><th>Label</th><th>Printed note</th><th></th></tr></thead><tbody>${p.customReasons.map((c) => `<tr>
          <td class="mono">${esc(c.id)}</td><td>${esc(c.label)}${c.legalBasis ? `<p class="desc">${esc(c.legalBasis)}</p>` : ""}</td><td class="desc">${esc(c.invoiceNote)}</td>
          <td><button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="del-custom-reason" data-id="${esc(c.id)}">Remove</button></td></tr>`).join("")}</tbody></table>`
      : `<p class="empty">No rules of your own.${j.ruleSet === "GENERIC" ? " You’ll probably need some: Zold applies no tax rules here." : ""}</p>`,
    secondary("Add rule", 'data-act="add-custom-reason"', "add"))}` };
};

/** Scale the picked file to fit 800 x 230 in the browser, then save it on its
 *  own: a logo is not part of the form's Save. The server checks it again.
 *  `rerender` is shell.js's render, passed in: shell.js imports this module. */
function bindLogoUpload(box, rerender) {
  // Logos used before, to choose again: only where the controls are (org.update).
  const kept = box.querySelector("#i-logos-kept");
  if (kept) {
    api(`/api/orgs/${org.id}/invoicing/logos`).then(({ current, logos }) => {
      const others = logos.filter((l) => l.id !== current);
      if (!others.length) return;
      kept.innerHTML = `<p class="desc" style="margin:16px 0 8px">Logos used before</p>
        <div style="display:flex;flex-wrap:wrap;gap:10px">${others.map((l) => `<div style="display:flex;flex-direction:column;align-items:flex-start;gap:6px">
          <img src="${esc(l.logo)}" alt="" style="display:block;max-width:140px;max-height:40px;background:#fff;padding:6px;border-radius:6px">
          <button type="button" class="z-link-btn" data-act="use-invoice-logo" data-id="${esc(l.id)}">Use this one</button></div>`).join("")}</div>`;
    }).catch(() => {}); // the card works without the list
  }
  box.querySelector("#i-logo")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const img = await createImageBitmap(file).catch(() => { throw new Error("That image could not be read. Use a PNG, JPEG or WebP file."); });
      const k = Math.min(1, 800 / img.width, 230 / img.height);
      const c = Object.assign(document.createElement("canvas"), { width: Math.round(img.width * k), height: Math.round(img.height * k) });
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      img.close(); // the decoded pixels, released now rather than at GC
      // PNG keeps a transparent background; JPEG when PNG is too large to
      // send (the server takes at most 40 kB, invoice-logo.ts).
      const fits = (u) => u.length * 0.75 <= 40_000;
      let logo = c.toDataURL("image/png");
      if (!fits(logo)) {
        // JPEG has no transparency: paint white behind, or it prints black.
        const g = c.getContext("2d");
        g.globalCompositeOperation = "destination-over";
        g.fillStyle = "#fff";
        g.fillRect(0, 0, c.width, c.height);
        logo = c.toDataURL("image/jpeg", 0.85);
      }
      if (!fits(logo)) throw new Error("This image is too detailed for a logo. Use a simpler one, such as the logo on a plain background.");
      await api(`/api/orgs/${org.id}/invoicing/profile`, { method: "PATCH", body: { logo } });
    } catch (err) {
      toast(err?.message || "That image could not be read.", true);
      return;
    } finally {
      e.target.value = ""; // the same file picked again fires change again
    }
    toast("Logo saved. New invoices print it.");
    await rerender();
  });
}

/* ==========================================================================
   Pieces the screens share
   ========================================================================== */

/* What can be done with an invoice, by state. An issued one still open gets a
   payment link where the API would make one (`payLink` from GET invoices). For an incoming one, "Pay" only appears
   when the supplier gave an IBAN or a wallet address, and "Mark paid" stays
   beside it: one paid another way is recorded from here. */
export function invoiceActions(i, payLink) {
  if (i.state === "DRAFT") {
    // Issue only where the API would accept it: receipts on the draft, and a
    // total that net plus VAT can reach.
    const issuable = i.lines.length && !i.fromReceipts?.mismatchCents;
    return `${issuable ? `<button type="button" class="z-btn z-btn--primary z-btn--sm" data-act="issue-receipt-draft" data-id="${esc(i.id)}">Issue invoice</button>` : ""}
      <button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="discard-receipt-draft" data-id="${esc(i.id)}">Discard draft</button>`;
  }
  if (i.direction === "outgoing") {
    return i.state === "SUBMITTED" && payLink?.allowed
      ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="invoice-pay-link" data-id="${esc(i.id)}">Payment link</button>`
      : "";
  }
  // A member who may not act on it sees no button the API would refuse.
  if (["SUBMITTED", "PAID"].includes(i.state) && !mayActOnInvoice(i)) return "";
  if (i.state === "SUBMITTED") {
    const payable = i.payTo?.bank?.iban || i.payTo?.address;
    return `${payable ? "" : `<span class="desc">No payment details given</span>`}
      ${mayPayInvoice(i) ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="pay-invoice" data-id="${esc(i.id)}">Pay</button>` : ""}
      ${roleCan(org.role, "invoices") ? `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="reconcile-invoice" data-id="${esc(i.id)}">Mark paid</button>` : ""}`;
  }
  if (i.state === "PAYING") return `<span class="desc">${i.payment?.transferId ? "Sent, waiting for the bank" : i.payment?.cryptoSendId ? "Waiting for a signature" : "In Approvals"}</span>`;
  if (i.state === "PAID") return `<button type="button" class="z-btn z-btn--secondary z-btn--sm" data-act="reconcile-invoice" data-id="${esc(i.id)}">Reconcile</button>`;
  return "";
}

/**
 * How an invoice was actually paid, for the books. Every figure here is one
 * recorded at the time it happened, not recomputed: the wallet transaction,
 * the euro value at receipt with the rate and whose feed it came from, the
 * conversion with the venue's rate against the mid, and the spread. An asset
 * still held shows a receipt and no conversion, which is the true position.
 * Shown to the ORG only; the supplier's view of an invoice is a separate
 * allowlist and none of this is in it.
 */
export function settlementRows(list) {
  if (!list?.length) return "";
  const n = (v, d = 2) => (v === undefined || v === null ? "unknown" : Number(v).toFixed(d));
  const money = (v) => (v === undefined || v === null ? "unknown" : eur(v));
  return `<section class="card"><h2>How it was paid</h2>
    <p class="desc">Recorded when it happened. These are the figures your accountant books, not recalculated from today’s rates.</p>
    ${list.map((p) => p.method === "bank" ? `
      <div class="issue">${Z.tag("Bank")}<div>
        <div>${esc(eur(p.amountEur))} from ${esc(p.counterpartyName || "a payer without a name")}</div>
        <p class="desc">${esc(p.counterpartyIban ? maskIban(p.counterpartyIban) : "No IBAN given")}${p.memo ? ` · “${esc(p.memo)}”` : ""}</p>
        <p class="desc">Matched on ${esc(p.matchedOn === "payment-link" ? "the payment link code" : "the invoice number")} · ${esc(day(p.at))}</p>
      </div></div>` : p.method === "wallet-receipt" ? `
      <div class="issue">${Z.tag(p.asset || "Token")}<div>
        <div>${esc(p.receivedAmount)} ${esc(p.asset)} received in your wallet · ${shortTx(p.txHash)}</div>
        <p class="desc">Worth ${esc(eur(p.amountEur))} when it arrived · ${esc(day(p.at))}</p>
      </div></div>` : `
      <div class="issue">${Z.tag(p.receivedAsset || "Crypto")}<div>
        <div>${esc(n(p.receivedAmount, 6))} ${esc(p.receivedAsset)} received · ${shortTx(p.receiptTxHash)}</div>
        <p class="desc">Worth ${esc(money(p.receiptAmountEur))} when it arrived${p.receiptRate ? ` · 1 EUR = ${esc(n(p.receiptRate, 4))} USD` : ""}${p.receiptRateProvider ? ` · ${esc(p.receiptRateProvider)}` : ""}</p>
        ${p.conversion ? `<p class="desc">Converted at ${esc(n(p.conversion.rate, 4))}${p.conversion.midRate ? ` against a mid of ${esc(n(p.conversion.midRate, 4))}` : ""}${p.conversion.spreadEur === undefined ? "" : ` · spread ${esc(eur(p.conversion.spreadEur))}`}</p>
          <p class="desc">Credited ${esc(money(p.conversion.creditedEur))}${p.realisedGainEur === undefined ? " · gain not measurable, so none is claimed" : ` · realised ${p.realisedGainEur >= 0 ? "gain" : "loss"} ${esc(eur(Math.abs(p.realisedGainEur)))}`}</p>`
          : `<p class="desc">Still held as ${esc(p.receivedAsset)}: bought, not yet sold, so there is no gain to report yet.</p>`}
      </div></div>`).join("")}
    <p class="desc" style="margin-top:10px">Network fees aren’t taken from what you receive, so they aren’t shown as a cost here.</p></section>`;
}
