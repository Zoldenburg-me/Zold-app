/**
 * Connecting a Monerium account with your OWN API keys, plus the mobile
 * screens' event wiring.
 */
/* ---------- Monerium: an IBAN moved away ---------- */
/* Monerium lists the account's IBAN paying into another address: someone
   moved it there from another app or from Monerium's own site, and the API
   took it off this account (user.moneriumIbanElsewhere says where it went).
   Bank payments to it no longer reach this account until it is moved back. */
const IBAN_MOVED_AWAY = {
  title: "Your IBAN was moved to another app.",
  sub: "Payments to it no longer reach this account.",
  action: "Move IBAN back to Zold",
};
/* Approved, yet this account holds no IBAN now and Monerium has not said it
   pays elsewhere (a move back not confirmed yet, or a cleared IBAN). The way
   back is switching it on again, which offers the move when Monerium answers
   that the IBAN pays another address; never a second ID check. */
const IBAN_SWITCHED_OFF = "Your IBAN isn’t switched on for this account. One approval switches it on again.";
function ibanSwitchedOff(u = user) {
  return !!u && kycApproved(u) && !u.iban && bankOffered(u) && !ibanMovedAway(u);
}

/* Whether this account may switch on an IBAN at all, as the API decides
   (ibanActivationRefusal): a bank account is offered, and Monerium approved
   it or it is pending. Under review or rejected is not offered one. */
function ibanActivationOffered(u = user) {
  return !!u && bankOffered(u) && (kycApproved(u) || u.kycStatus === "pending");
}

/* Monerium is still reviewing it, connected or not: there is no IBAN to get
   or switch on yet, and nothing to redo (the API refuses one either way).
   Every "Verify your identity" says this instead of opening the IBAN sign-in. */
const IBAN_UNDER_REVIEW = "Monerium is still reviewing this account. No IBAN yet.";
function ibanUnderReview(u = user) {
  return !!u && bankOffered(u) && !ibanActivationOffered(u);
}

function ibanMovedAway(u = user) {
  return !!u && kycApproved(u) && !u.iban && u.funding?.status === "iban_pending" && !!u.moneriumIbanElsewhere?.iban;
}
/* The warning and the button that moves it back. The button is wired by
   phBindIbanBack (app/phone-home.js). */
function ibanMovedAwayHtml(id) {
  return `${Z.note({ tone: "a", role: "status", html: `<strong>${esc(IBAN_MOVED_AWAY.title)}</strong> ${esc(IBAN_MOVED_AWAY.sub)}` })}
    ${Z.button({ variant: "primary", full: true, label: IBAN_MOVED_AWAY.action, id })}
    <p class="z-err" id="${esc(id)}-err" role="alert" hidden></p>`;
}

/* ---------- Monerium: sign in at Monerium, or your own API keys ----------
   The one Monerium screen a company login may open (PH_COMPANY_APP), so it
   offers the sign-in too, not only the developer keys. */
function renderMoneriumScreen() {
  const el = $("m-mon-body");
  const u = user || {};
  const m = u.monerium;
  const keys = m?.method === "api_keys" ? m.apiKeys : null;
  const oauth = m?.method === "oauth";
  const env = caps.moneriumEnvironment || "sandbox";
  const portal = env === "production" ? "monerium.app" : env === "sandbox" ? "monerium.dev" : caps.moneriumHost;
  $("m-mon-lede").textContent = oauth
    ? "Connected by signing in at Monerium."
    : keys || !caps.moneriumOAuth
      ? `Connect the API keys of your own Monerium account. This deployment talks to Monerium ${env} (${caps.moneriumHost}), so the keys must come from an app created at ${portal} — keys from the other environment are refused as a wrong secret.`
      // Under review, the sign-in still connects the account, but no IBAN follows yet.
      : ibanUnderReview(u) ? `${IBAN_UNDER_REVIEW} You can still connect your Monerium account here.`
      : "Monerium issues your IBAN. Sign in or sign up there, then come back here.";
  const row = (k, v) => `<div class="m-row"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`;
  const when = (iso) => { const d = new Date(iso || ""); return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString(); };

  if (keys || oauth) {
    const funding = u.funding || {};
    // Connected and pending still activates: issuing the IBAN is what
    // approves it (issueAppIban). A company login has no Home to do it. Not
    // under review, rejected, where no bank account is offered, or once the
    // IBAN is requested and Monerium is still issuing it (ibanWait), unless
    // Monerium holds one at another address: the button is the way to move it.
    const activates = kycApproved(u) || (u.kycStatus === "pending" && hasConnectedMonerium(u) && bankOffered(u)
      && (funding.status !== "iban_pending" || !!u.moneriumIbanElsewhere?.iban));
    const needsIban = activates && !u.iban && funding.mode === "sandbox";
    const movedAway = ibanMovedAway(u);
    el.innerHTML = `
      <div class="m-rows">
        ${row("Status", "Connected")}
        ${keys ? `${row("Client id", keys.clientId)}
        ${keys.label ? row("Label", keys.label) : ""}
        ${keys.accountEmail ? row("Monerium account", keys.accountEmail) : ""}
        ${row("Environment", `${keys.environment} · ${keys.host}`)}
        ${row("Verified", when(keys.verifiedAt))}
        ${m.profileId ? row("Profile", m.profileId) : ""}` : moneriumConnectedRows(u).map((r) => row(r.key, r.value)).join("")}
        ${row("IBAN", u.iban || (movedAway ? "Moved to another app" : "Not issued yet"))}
      </div>
      <div class="m-lede" style="font-size:13px;margin-top:16px">${esc(movedAway
        ? `${IBAN_MOVED_AWAY.title} ${IBAN_MOVED_AWAY.sub}`
        : funding.detail || `Deposits to this account and SEPA payouts from it run on ${keys ? "these keys" : "this connection"}.`)}</div>
      ${needsIban ? `<button class="m-cta" id="m-mon-activate" style="margin-top:16px">${movedAway ? IBAN_MOVED_AWAY.action : "Get your IBAN"}</button>` : ""}
      <button class="m-link" id="m-mon-refresh" style="margin-top:12px">Refresh accounts</button>
      <button class="m-link" id="m-mon-remove" style="margin-top:12px">${keys ? "Remove keys" : "Use a different Monerium account"}</button>
      <div class="m-err hidden" role="alert" id="m-mon-err" style="margin-top:12px"></div>
      ${keys ? `<div class="m-lede" style="font-size:12px;margin-top:20px;color:var(--m-dim)">
        The secret was checked against Monerium once and stored encrypted. It is never shown again, not even to you —
        to rotate it, remove the keys and connect the new pair.
      </div>` : ""}`;
    const act = $("m-mon-activate");
    if (act) act.onclick = async () => {
      if (act.disabled) return;
      clearErr("m-mon-err");
      act.disabled = true;
      try {
        await issueAppIban();
        // A company goes on to connect that IBAN on Business → Accounts.
        if (u.accountType === "company" && kycApproved(user)) return obFinish("accounts");
        mobileNav("monerium");
      } catch (e) { showErr("m-mon-err", e); act.disabled = false; }
    };
    $("m-mon-refresh").onclick = async () => {
      clearErr("m-mon-err");
      try {
        const accounts = await api(`/api/users/${user.id}/monerium/accounts`);
        user = { ...user, monerium: { ...(user.monerium || {}), ...accounts } };
        renderUser(await api(`/api/users/${user.id}`));
        mobileNav("monerium");
      } catch (e) { showErr("m-mon-err", e); }
    };
    $("m-mon-remove").onclick = async () => {
      clearErr("m-mon-err");
      if (!confirm(keys
        ? "Remove the Monerium keys from this account? Deposits and payouts on it pause until keys are connected again."
        : "Disconnect this Monerium login? Deposits and payouts on it pause until you sign in again.")) return;
      try {
        // The same passkey-approved disconnect obReconnect uses; the screen then offers the sign-in again.
        renderUser(await api(`/api/users/${user.id}/monerium/${keys ? "api-keys" : "connect"}`, await moneriumStepUp(user, true), "DELETE"));
        mobileNav("monerium");
      } catch (e) { showErr("m-mon-err", e); }
    };
    return;
  }

  // Not connected: the sign-in first, the developer keys under it.
  // connect/start refuses without a data encryption key, as the keys do.
  const signIn = caps.moneriumOAuth && caps.moneriumApiKeys ? `
    ${u.moneriumRefusal ? `<div class="m-note warn" style="font-size:13px">${esc(u.moneriumRefusal.error)}</div>` : ""}
    <div class="m-note" style="font-size:13px;margin-top:12px">${u.accountType === "company"
      ? "When asked, choose Company. A personal profile can’t be used for a company account."
      : "When asked, choose Personal. A company profile can’t be used for a personal account."}</div>
    <button class="m-cta" id="m-mon-oauth" style="margin-top:16px">Continue with Monerium</button>` : "";
  if (!caps.moneriumApiKeys) {
    el.innerHTML = `
      <div class="m-rows">${row("Status", "Unavailable")}</div>
      <div class="m-lede" style="font-size:13px;margin-top:16px">This deployment has no data encryption key (DATA_ENCRYPTION_KEYS), so it cannot store a Monerium connection. It refuses rather than keep one in plaintext.</div>`;
    return;
  }
  el.innerHTML = `${signIn}
    ${signIn ? `<div class="m-h2" style="margin-top:32px">Developer option: your own API keys</div>` : ""}
    <div class="m-field"${signIn ? ' style="margin-top:12px"' : ""}><label>Client id</label><input id="m-mon-id" autocomplete="off" spellcheck="false" placeholder="from your Monerium app"></div>
    <div class="m-field" style="margin-top:12px"><label>Client secret</label><input id="m-mon-secret" type="password" autocomplete="off" placeholder="shown once when the app was created"></div>
    <div class="m-field" style="margin-top:12px"><label>Label (optional)</label><input id="m-mon-label" placeholder="e.g. my sandbox app"></div>
    <button class="m-cta" id="m-mon-connect" style="margin-top:16px">Verify and connect</button>
    <div class="m-err hidden" role="alert" id="m-mon-err" style="margin-top:12px"></div>
    <div class="m-lede" style="font-size:12px;margin-top:20px;color:var(--m-dim)">
      Zold verifies the pair against Monerium before storing anything, encrypts the secret at rest and never returns it.
      Your Monerium account, its profile and its IBANs stay yours; Zold links your account address under that profile and asks
      Monerium for an IBAN bound to it. Deposits and SEPA payouts on this account then run on your keys.
    </div>`;
  $("m-mon-connect").onclick = connectMoneriumKeys;
  if (signIn) bindMoneriumSignIn();
}

/* startMoneriumConnect lives in app/onboarding.js; this runs on a click,
   after every script has loaded. */
function bindMoneriumSignIn() {
  const b = $("m-mon-oauth");
  b.onclick = async () => {
    clearErr("m-mon-err");
    b.disabled = true;
    // On its way to Monerium: stays off, so a second click mints no second state.
    if (!(await startMoneriumConnect("m-mon-err"))) b.disabled = false;
  };
}

async function connectMoneriumKeys() {
  clearErr("m-mon-err");
  const btn = $("m-mon-connect");
  btn.disabled = true;
  btn.textContent = "Checking with Monerium…";
  try {
    const updated = await api(`/api/users/${user.id}/monerium/api-keys`, {
      ...(await moneriumStepUp(user)),
      clientId: $("m-mon-id").value,
      clientSecret: $("m-mon-secret").value,
      label: $("m-mon-label").value,
    });
    $("m-mon-secret").value = "";
    renderUser(updated);
    mobileNav("monerium");
  } catch (e) {
    showErr("m-mon-err", e);
    btn.disabled = false;
    btn.textContent = "Verify and connect";
  }
}


/* The older screens' back buttons: back where the user came from. */
document.querySelectorAll("[data-mback]").forEach((b) => {
  b.onclick = () => phBack(b.dataset.mback || "home");
});
$("m-back").onclick = () => phBack("home");

/**
 * What this deployment lets the browser do. Defaults are the SAFE ones: with
 * no answer from /api/health every optional rail reads as closed, so a failed
 * probe hides a control the server might refuse rather than offering one it
 * will.
 */
let caps = { sandbox: true, cashRail: false, moneriumOAuth: false, moneriumApiKeys: false, moneriumEnvironment: "production", moneriumHost: "api.monerium.app", emailSmsRecovery: false };

/* Real money only when /api/health says so: capabilities.sandbox is true on
   every deployment, so it cannot decide the "Test mode" pill. */
let realMoney = false;

/* The app's dollar token as it names itself: "USDC" on Base mainnet, "zUSD"
   on a staging chain. Read only after loadCapabilities(), never at load. */
const usdSym = () => {
  const s = caps.usdToken?.symbol;
  return typeof s === "string" && /^[A-Za-z0-9.]{1,11}$/.test(s) ? s : "USDC";
};

/* Whether /api/health has answered with capabilities. Until it has, the
   defaults above say a feature is off when it may be on, so a check that
   depends on one (the recovery strip) says it could not check. */
let capsLoaded = false;
async function loadCapabilities() {
  try {
    const h = await (await fetch("/api/health")).json();
    if (h?.capabilities) { caps = { ...caps, ...h.capabilities }; capsLoaded = true; }
    realMoney = h?.realMoney === true;
  } catch {
    /* keep the safe defaults */
  }
  obCapsChanged();
}

/* What the account's segment includes. A pre-segmentation account keeps
   everything, as on the server (requireCapability's fallback). */
function segmentHas(u, cap) {
  const list = u?.segment?.capabilities;
  return !Array.isArray(list) || list.includes(cap);
}

/* A segment without "safe" (India's collections path) gets no Safe: the
   server refuses the deployment with CAPABILITY_UNAVAILABLE, so asking for it
   only strands the person on a step that cannot finish. */
function needsPasskeySafeSetup(u = user) {
  return !!(u?.passkeySafe && u.passkeySafe.status !== "active" && segmentHas(u, "safe"));
}

/* Bringing in a company's existing Safe (onboarding's b-safe-choice). Offered
   only where the server takes it and this login could still switch: a passkey
   and a Safe of its own that was never activated. The server also refuses a
   planned Safe that is deployed or holds money; only `prepare` can say so. */
function safeImportOffered(u = user) {
  return !!(caps.safeImport && u?.accountType === "company" && u.passkey && u.passkeySafe
    && u.passkeySafe.status !== "active");
}

/* "An import was started on THIS device." `prepare` stores nothing, so the
   server cannot know an owner change may be on its way; this flag is the only
   thing that keeps this browser from deploying the account's own Safe in the
   meantime, which would end the import for good. Per device: another browser
   signed in to the same account does not see it. A hint, never the truth —
   every screen that reads it asks `prepare` again. */
const SAFE_IMPORT_KEY = "zold-safe-import";
function safeImportFlag(u = user) {
  try {
    const f = JSON.parse(localStorage.getItem(SAFE_IMPORT_KEY) || "null");
    return f && u?.id && f.userId === u.id && /^0x[0-9a-fA-F]{40}$/.test(f.address || "") ? f : null;
  } catch { return null; }
}
function setSafeImportFlag(address, u = user) {
  try { localStorage.setItem(SAFE_IMPORT_KEY, JSON.stringify({ userId: u.id, address })); } catch { /* private mode: this visit only */ }
}
function clearSafeImportFlag() {
  try { localStorage.removeItem(SAFE_IMPORT_KEY); } catch {}
}

function hasConnectedMonerium(u = user) {
  return !!u?.monerium?.connectedAt;
}

/* Which Monerium login and profile the connection stands for, as rows for
   Z.kv. A browser still signed in at Monerium skips its login form, so this
   is the one place the user sees which login Zold got. */
function moneriumConnectedRows(u = user) {
  const m = u?.monerium;
  if (!m) return [];
  const p = (m.profiles || []).find((x) => x?.id === m.profileId);
  const kind = p?.kind === "corporate" ? "Company" : p?.kind === "personal" ? "Personal" : "";
  const state = p?.state && p.state !== "approved" ? ` · ${p.state}` : "";
  return [
    ...(m.accountEmail ? [{ key: "Monerium login", value: m.accountEmail }] : []),
    ...(p ? [{ key: "Profile", value: `${p.name || "Unnamed"}${kind ? ` (${kind})` : ""}${state}` }] : []),
  ];
}

/* The IBAN has been asked for and the account waits on Monerium, not on the
   user. null when there is something to do here (or nothing left to wait for).
   `idCheck` reads the profile state Zold last saw, which only says "still
   checking" while Monerium itself says so. */
function ibanWait(u = user) {
  if (!u || kycApproved(u) || u.iban || u.funding?.status !== "iban_pending") return null;
  const detail = String(u.funding?.detail || "");
  if (/linked under Monerium profile/.test(detail)) {
    return { support: true, title: "Monerium needs to fix a link",
      sub: "Your account is linked to a different Monerium profile than the one you signed in with. Only Monerium support can move it. Write to us and we’ll raise it with them." };
  }
  const profile = (u.monerium?.profiles || []).find((p) => p.id === u.monerium?.profileId);
  const idCheck = !!profile && profile.state !== "approved";
  return idCheck
    ? { idCheck, title: "Monerium is checking your ID",
        sub: "Your IBAN is requested. Monerium issues it once they’ve verified you. If they ask for anything, it comes by email from Monerium." }
    : { idCheck, title: "Monerium is issuing your IBAN",
        sub: "Your IBAN is requested. It usually appears within minutes." };
}

/* The Monerium screens redraw from a new account state (app/onboarding.js). */
function renderKycState(u = user) {
  if (u) renderKycGate();
}

async function refresh() {
  if (!user) return;
  try {
    renderUser(await api(`/api/users/${user.id}`));
    await loadTransfers();
  } catch (e) {
    // A 401 means the session is gone; frozen numbers would say otherwise.
    if (e?.status === 401) return signOut();
  }
  // Conversion happens on the server's poll, not on a user action, so the
  // payments are re-read rather than updated optimistically.
  await phLoadDeposits();
  phRefresh();
  // At most once a minute, one read at a time; it never rejects (a failure
  // shows as "couldn't check"). A recovery under way shows on every screen.
  phRecoveryCheck();
}

/* Back on a hidden tab: read now, not at the next tick. */
document.addEventListener("visibilitychange", () => { if (!document.hidden && user && poll) refresh(); });

async function loadTransfers() {
  if (!user) return;
  try {
    const data = await api(`/api/users/${user.id}/activity`);
    hist.splice(0, hist.length, ...(data.activity || []));
    histLoadFailed = false;
    histLoaded = true;
    renderHistory();
  } catch {
    // Say so rather than letting the list read "No transfers yet".
    histLoadFailed = true;
    renderHistory();
  }
}
