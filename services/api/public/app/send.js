/**
 * The payment page settings (the older #paylink-card), sign-out, and the
 * payment history the app's screens read (app/phone-activity.js, desktop.js).
 */
/* ---------- payment page ---------- */
function renderHandle(page) {
  const row = $("paylink-row");
  const addrRow = $("payaddr-row");
  if (!page?.handle) {
    row.style.display = "none";
    addrRow.style.display = "none";
    return;
  }
  $("handle-input").value = page.handle;
  // Shown as an absolute URL because the whole point is pasting it elsewhere.
  $("paylink").textContent = `${location.origin}/pay/${page.handle}`;
  $("payaddr").textContent = page.depositAddress || "—";
  row.style.display = "flex";
  addrRow.style.display = "flex";
  $("btn-handle").textContent = "Update";
}

$("btn-handle").onclick = async () => {
  clearErr("handle-err");
  try {
    const handle = $("handle-input").value.trim().toLowerCase();
    // Main currency owns the asset; a rename keeps it (the route defaults
    // an absent one to EURE).
    const settlementAsset = user.paymentPage?.settlementAsset;
    const r = await api(`/api/users/${user.id}/handle`, {
      handle,
      ...(user.paymentPage?.displayName ? { displayName: user.paymentPage.displayName } : {}),
      ...(settlementAsset ? { settlementAsset } : {}),
    });
    user.paymentPage = r.paymentPage;
    user.ensName = r.ensName; // a new handle is a new name, or none (absent in the answer)
    renderHandle(r.paymentPage);
    renderMobile(user);
  } catch (e) { showErr("handle-err", e); }
};

document.querySelectorAll(".copybtn").forEach((b) => {
  b.onclick = async () => {
    try {
      await navigator.clipboard.writeText($(b.dataset.copy).textContent);
      b.textContent = "Copied";
      announce("Copied");
      setTimeout(() => (b.textContent = "copy"), 1200);
    } catch {}
  };
});

function signOut() {
  endSession();
  location.reload();
}

/* ---------- a transfer's recorded steps (app/phone-activity.js) ---------- */
/* What the server records but a person should not read as progress: the
   intent marked before a call goes out (".pending", hash "0x"), an outcome the
   error or the SEPA line already states (".placed" carries the Monerium order
   id, ".refused", ".reverted", ".not-sent", ".unconfirmed"). */
const INTERNAL_STEP = /\.(pending|placed|refused|reverted|not-sent|unconfirmed)$/;
const txStepShown = (x) => !!x?.step && !INTERNAL_STEP.test(x.step);
/* Only a chain transaction hash is shown or linked as one; the same field
   also holds order ids, deposit addresses and the "0x" placeholder. */
const isTxHash = (h) => /^0x[0-9a-fA-F]{64}$/.test(String(h || ""));

/* ---------- history ---------- */
const hist = [];
/* Money in: a crypto deposit, or a bank transfer in (a Monerium issue order). */
const histIsIn = (t) => t.kind === "funding" || t.kind === "bank_in";
/* Set when the last activity load failed. An empty `hist` then means "we could
   not ask", not "nothing happened": an outage must not read as an empty
   account. Rows already loaded stay on screen; only the empty state changes. */
let histLoadFailed = false;
/* Set once the first activity load answered, so an empty list before then
   draws as loading rather than as "No payments yet". */
let histLoaded = false;

function addHistory(t) {
  // The activity endpoint tags entries with kind; a raw POST /api/transfers
  // response has none, and the filters would drop the just-sent one.
  hist.unshift(t.kind ? t : { kind: "transfer", ...t });
  renderHistory();
}
function updateHistory(t) {
  const i = hist.findIndex((x) => x.id === t.id);
  if (i >= 0) hist[i] = t;
  renderHistory();
}
/* The screens draw from `hist`: redraw the open one. */
function renderHistory() {
  phRefresh();
}
