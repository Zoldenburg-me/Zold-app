/**
 * The shell: one click delegate, the screen renderer, and boot.
 *
 * ONE DELEGATED LISTENER for the whole dashboard rather than a handler per
 * button: rows are redrawn constantly, and per-element handlers would either
 * leak or be lost on the next render.
 */
import {
  $, api, cap, countrySelect, zipMode, esc, gateHtml, invoiceInputListener, org, orgs, readHealth, readRecovery, recoveryPending, recoveryUnknown, setInvoiceInputListener, ensureMe, setOrg,
  setChainId, setOrgs, setTestMode, setUsdSymbol, setView, signOut, toast, token, view,
} from "./core.js";
import { KNOWN, planBanner, refreshSide, renderNav, setMenu } from "./nav.js";
import { META, RENDER, setExportMonth } from "./views.js";
import { checkCustomerVatId, invoiceDraft, readInvoiceEditor, refreshInvoiceCheck, setInvoiceDraft } from "./invoice.js";
import { ACTIONS } from "./actions.js";
import { initSearch } from "./search.js";
import { seaFor } from "./sea.js";

// Elements whose action is still running. The element is also disabled, but
// the set covers anything without a `disabled` property and a click that
// lands before the attribute takes effect.
const busy = new WeakSet();

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-act]");
  if (!el) return;
  const fn = ACTIONS[el.dataset.act];
  if (!fn) return;
  ev.preventDefault();
  if (busy.has(el) || el.getAttribute("aria-disabled") === "true") return;
  busy.add(el);
  const canDisable = "disabled" in el;
  if (canDisable) el.disabled = true;
  const was = view;
  try {
    const keep = await fn(el);
    // An action that opened a dialog or drawer draws again when it closes.
    // One that changed the screen puts focus on its title, as a link to that screen does.
    if (keep !== "keep" && !$("#dlg").open && !document.querySelector("body > .z-scrim.is-open")) render({ focus: view !== was });
  } catch (e) { toast(e.message, true); }
  finally {
    busy.delete(el);
    // The render may already have replaced it; only a live element is re-armed.
    if (canDisable && el.isConnected) el.disabled = false;
  }
});

// A link to another view stays in the page (a modifier-click still opens a tab).
document.addEventListener("click", (ev) => {
  const a = ev.target.closest("a[data-view-link]");
  if (!a || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
  ev.preventDefault();
  if (a.closest(".z-scrim")) window.Z.closeOverlay(a.closest(".z-scrim").id);
  setView(a.dataset.viewLink);
  render({ focus: true });
});

// Back and Forward move between views: the URL is the source of truth there.
window.addEventListener("popstate", () => {
  if (!org) return;
  // Back from the open Menu closes it; the view underneath is unchanged.
  if (document.querySelector(".zb.is-menu")) { setMenu(false, { viaHistory: false }); return; }
  const wanted = new URLSearchParams(location.search).get("view") || "overview";
  setView(KNOWN.has(wanted) ? wanted : "overview", { push: false });
  render({ focus: true });
});

// ── render ─────────────────────────────────────────────────────────────────

let seq = 0;

export async function render({ focus = false } = {}) {
  if (!org) return;
  const mine = ++seq;
  // A correction lives only in its editor: any other screen ends it.
  if (view !== "invoice-new" && invoiceDraft?._correcting) setInvoiceDraft(null);
  // Leaving Home: the sea goes now, not once the next screen has loaded.
  if (view !== "overview") seaFor(view);
  renderNav();
  refreshSide().catch(() => { /* the sidebar keeps what it had */ });
  paintBanner();
  const meta = (META[view] ?? META.overview)();
  $("#view-title").textContent = meta.title;
  $("#view-sub").textContent = meta.sub || "";
  $("#view-actions").innerHTML = meta.actions || "";
  document.title = `${meta.title} · Zold`;
  const box = $("#view");
  box.innerHTML = `<div class="z-card">${window.Z.skeletonRows(4, "Loading…")}</div>`;
  box.setAttribute("aria-busy", "true");
  try {
    const out = await (RENDER[view] ?? RENDER.overview)();
    if (mine !== seq) return;   // a later render owns the page
    const r = typeof out === "string" ? { html: out } : out;
    box.innerHTML = r.html;
    r.bind?.(box, render);
    if (view === "export") {
      $("#x-month")?.addEventListener("change", (e) => { setExportMonth(e.target.value); render(); });
    }
    if (view === "invoice-new") {
      refreshInvoiceCheck();
      // Debounced so typing an address is not a request per keystroke, and
      // re-armed per render so listeners do not pile up on the persistent
      // #view element.
      let t;
      invoiceInputListener?.abort();
      setInvoiceInputListener(new AbortController());
      box.addEventListener("input", () => {
        clearTimeout(t);
        t = setTimeout(refreshInvoiceCheck, 400);
      }, { signal: invoiceInputListener.signal });
      box.addEventListener("change", (e) => {
        // The postcode keyboard follows the customer's country.
        if (e.target?.id === "inv-r-country") $("#inv-r-zip").inputMode = zipMode(e.target.value);
        // Leaving the VAT ID field looks it up in VIES (which then checks
        // again); any other change just checks again.
        if (e.target?.id === "inv-r-vat") checkCustomerVatId();
        // A new reason brings its own hint and, for some, the note field.
        else if (e.target?.id === "inv-reason") { readInvoiceEditor(); render(); }
        else refreshInvoiceCheck();
      }, { signal: invoiceInputListener.signal });
    }
  } catch (e) {
    if (mine !== seq) return;
    // A 409 naming a capability is the feature gate firing server-side. Show
    // the same prompt rather than an error, so the two agree; where this page
    // still has the feature as allowed, the server's reason is the prompt.
    box.innerHTML = e.status === 409 && e.capability
      ? cap(e.capability).allowed
        ? `<div class="gate"><h3>${esc(cap(e.capability).label)}</h3><p>${esc(e.error)}</p></div>`
        : gateHtml(e.capability)
      : e.status === 403
        ? `<div class="gate"><h3>Not for your role</h3><p>${esc(e.error || "Your role in this organisation can’t open this.")}</p></div>`
        : `<div class="banner warn">${window.Z.icon("warning")}<span>${esc(e.message)}</span></div>`;
  } finally {
    if (mine === seq) box.setAttribute("aria-busy", "false");
  }
  if (focus && mine === seq) {
    window.scrollTo(0, 0);
    $("#view-title").setAttribute("tabindex", "-1");
    $("#view-title").focus({ preventScroll: true });
  }
  // After the scroll reset, so the sea measures the command section where it now is.
  if (mine === seq) seaFor(view);
}

export async function loadOrg(id) {
  const r = await api(`/api/orgs/${id}`);
  setOrg(r.organisation);
  try { localStorage.setItem("zold-org", org.id); } catch { /* this visit only */ }
}

// ── boot ───────────────────────────────────────────────────────────────────

/* The codes GET /api/shopify/callback redirects with (routes/shopify.ts). */
const SHOPIFY_ERRORS = {
  NOT_SET_UP: "Shopify is not set up here yet, so the store was not connected.",
  INSTALL_OTHER_BROWSER: "Finish connecting the store in the browser where you started it, from Apps.",
  SHOP_CONNECTED_ELSEWHERE: "This store is connected to a different organisation.",
  SHOP_LINKED_THROUGH_CHECKOUT: "This store is linked through the Zold checkout. Disconnect it there first.",
  INSTALLER_NOT_ALLOWED: "Whoever started this install can no longer connect stores for the organisation. Start again from Apps.",
};

/* One of the three states is the page; the other two leave the DOM, so the
   page has one h1. */
function only(sel) {
  for (const id of ["#signed-out", "#no-answer", "#no-orgs", "#app"]) {
    if (id === sel) $(id).classList.remove("hidden"); else $(id)?.remove();
  }
  // The error screen has no sidebar or account chip: its own Sign out.
  if (sel === "#no-answer") $("#na-signout")?.addEventListener("click", signOut);
}

/* A recovery started while this page is open must show without a reload:
   read again every minute and whenever the tab comes back, and redraw the
   banner only when what it says changed. */
const RECOVERY_READ_MS = 60000;
let recoveryReadAt = 0;
/* The banner row, redrawn only when its text changes, so a minute's read
   never resets a button someone is about to press. */
let recoveryAnnounced = "";
function paintBanner() {
  const el = $("#plan-banner");
  if (!org || !el) return;
  const html = planBanner();
  if (el.dataset.sig === html) return;
  el.dataset.sig = html;
  el.innerHTML = html;
  // A recovery warning that newly appears is read out once.
  const urgent = recoveryPending ? "pending" : recoveryUnknown ? "unknown" : "";
  if (urgent && urgent !== recoveryAnnounced) window.Z.announce(el.querySelector(".banner.warn")?.textContent || "");
  recoveryAnnounced = urgent;
}
/* One read at a time, so an older answer never lands after a newer one. */
let recoveryRun = null;
function readRecoveryNow() {
  if (recoveryRun) return recoveryRun;
  recoveryReadAt = Date.now();
  recoveryRun = readRecovery().then(paintBanner).catch(() => { /* readRecovery itself fails closed */ })
    .finally(() => { recoveryRun = null; });
  return recoveryRun;
}
let watching = false;
/** Exported for scripts/recovery-alert-ui-test.ts; boot() starts it. */
export function watchRecovery() {
  if (watching) return;
  watching = true;
  readRecoveryNow();
  setInterval(() => { if (!document.hidden) readRecoveryNow(); }, RECOVERY_READ_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && Date.now() - recoveryReadAt > 15000) readRecoveryNow();
  });
}

export async function boot() {
  // Test mode follows the chain (GET /api/health realMoney), as in the app.
  readHealth().then((h) => { setTestMode(!h.realMoney); setChainId(h.chainId); setUsdSymbol(h.capabilities?.usdToken?.symbol); renderNav(); const net = document.getElementById("own-safe-chain"); if (net) net.textContent = String(h.chainId ?? ""); }).catch(() => { /* no pill */ });
  if (!token) { only("#signed-out"); return; }
  let list;
  try {
    list = await api("/api/orgs");
    if (!Array.isArray(list.organisations)) throw new Error("Zold’s answer could not be read.");
  } catch (e) {
    // Only a real 401 means signed out. Anything else keeps the session, and a
    // toast alone would leave an empty page.
    only(e.status === 401 ? "#signed-out" : "#no-answer");
    return;
  }
  const session = ensureMe().then((u) => {
    renderNav();
    // The personal-space banner needs to know who this is.
    paintBanner();
    return u;
  }).catch(() => null);
  // Whether or not the session read works: a failed one is "couldn't check" (readRecovery).
  watchRecovery();
  setOrgs(list.organisations);
  // ?setup=invoices: every "Invoice" tap without an organisation that can
  // invoice comes here (the app's Get paid, the org switcher, the banner), and
  // lands on Invoices once the organisation exists.
  const forInvoices = new URLSearchParams(location.search).get("setup") === "invoices" && !orgs.some((o) => o.type === "personal");
  if (!orgs.length || forInvoices) {
    // A person starts with their personal space, named and placed from the
    // account; a company login has none, and nobody has two (routes/orgs.ts).
    const u = await session;
    only("#no-orgs");
    // The server makes no organisation for a login that has not said where it lives.
    const undecided = u?.segment?.value === "UNDECIDED";
    $("#no-orgs-residence").classList.toggle("hidden", !undecided);
    if (forInvoices) $("#no-orgs-residence a").href = "/app?from=business&setup=invoices#residence";
    $("#new-org").classList.toggle("hidden", undecided);
    if (u?.accountType === "company") {
      $("#new-org-type option[value=personal]")?.remove();
      // The name given at signup; the rest is asked here.
      if (u.companyName) $("#new-org-name").defaultValue = u.companyName;
    } else if (u?.name) $("#new-org-name").defaultValue = u.name;
    // A picker, not two typed letters; the select keeps the input's id.
    $("#new-org-country").outerHTML = countrySelect("new-org-country", u?.country);
    // A business says whether it is a company or a sole trader; a personal space is neither.
    const showEntity = () => $("#new-org-entity-row")?.classList.toggle("hidden", $("#new-org-type").value !== "business");
    $("#new-org-type").onchange = showEntity;
    showEntity();
    $("#new-org").onsubmit = async (e) => {
      e.preventDefault();
      const typed = $("#new-org-name").value.trim();
      const type = $("#new-org-type").value;
      const entity = $("#new-org-entity").value;
      if (type === "business" && !entity) return toast("Choose whether the business is a company or a sole trader.", true);
      const email = $("#new-org-email").value.trim();
      if (!$("#new-org-email").checkValidity()) return toast("Enter an email address, or leave it empty.", true);
      try {
        const r = await api("/api/orgs", {
          method: "POST",
          body: {
            // A personal space is named after its person; what they typed is the name on invoices.
            // A company login gave its registered name at signup: it stays the legal name if the name here is changed.
            ...(type === "personal" ? { name: u?.name || typed, legalName: typed } : { name: typed, ...(u?.companyName ? { legalName: u.companyName } : {}) }),
            type,
            ...(type === "business" ? { entity } : {}),
            country: $("#new-org-country").value,
            ...(email ? { email } : {}),
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
        });
        try { localStorage.setItem("zold-org", r.organisation.id); } catch { /* opens the first org */ }
        location.assign(forInvoices ? "/business?view=invoices" : location.pathname);
      } catch (err) {
        // Made meanwhile (another tab): open that one, not the last org used.
        if (err.code === "PERSONAL_ORG_EXISTS") {
          const own = (await api("/api/orgs").catch(() => ({}))).organisations?.find((o) => o.type === "personal");
          try { if (own) localStorage.setItem("zold-org", own.id); } catch { /* opens the first org */ }
          return location.assign("/business?view=invoices");
        }
        toast(err.message, true);
      }
    };
    return;
  }
  let wanted = null;
  try { wanted = localStorage.getItem("zold-org"); } catch { /* the first one */ }
  setOrg(orgs.find((o) => o.id === wanted) ?? orgs[0]);
  try {
    await loadOrg(org.id);
  } catch (e) {
    toast(e.message, true);
    only(e.status === 401 ? "#signed-out" : "#no-answer");
    return;
  }
  // Deep links: /business?view=shopify after a store install, with the
  // outcome in the query so the redirect from Shopify lands on an answer.
  const qs = new URLSearchParams(location.search);
  if (qs.get("view") && KNOWN.has(qs.get("view"))) setView(qs.get("view"), { push: false });
  // The URL is anyone's to write: only the Shopify callback's codes are said in Zold's words.
  if (qs.get("error")) toast(SHOPIFY_ERRORS[qs.get("code")] || "The Shopify store did not connect. Start again from Apps.", true);
  if (qs.get("shop")) toast(`Connected ${qs.get("shop")}.`);
  // Keep ?view= (it is the address of this screen); drop the one-shot
  // outcome parameters so a reload does not repeat the toast.
  if (qs.toString()) {
    // Settings keeps its section too: RENDER.settings reads it from the address.
    const sec = view === "settings" && qs.get("sec") ? `&sec=${encodeURIComponent(qs.get("sec"))}` : "";
    history.replaceState({ view }, "", qs.get("view") ? `${location.pathname}?view=${encodeURIComponent(view)}${sec}` : location.pathname);
  }
  only("#app");
  initSearch();
  render();
}
