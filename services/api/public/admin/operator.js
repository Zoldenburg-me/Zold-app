/* The signed-in operator's own passkeys: which work on this admin host, and
   removing one. Declarations and wiring only; main.js draws it. */

let operatorMe = null;

function renderOperator(root) {
  const keys = operatorMe?.passkeys || [];
  root.innerHTML = `<section class="card">
    <div class="card-h"><h2>Your passkeys</h2><span class="sub">A passkey for another admin host cannot sign in here. Remove it once you have one for this host.</span></div>
    ${objTable(keys, [
      ['Passkey', (p) => esc(p.label)],
      ['Host', (p) => `<span class="mono">${esc(p.rpId)}</span>${p.usable ? '' : ' <span class="pill warn">other host</span>'}`],
      ['Added', (p) => esc(fmtWhen(p.createdAt))],
      ['Last used', (p) => esc(p.lastUsedAt ? fmtWhen(p.lastUsedAt) : '—')],
      ['', (p) => `<button type="button" class="btn sm danger" data-remove-passkey="${esc(p.credentialId)}" data-label="${esc(p.label)}">Remove</button>`],
    ], 'No passkeys.')}</section>`;
}

/** Removal is a change: a fresh approval from a passkey for this host. */
async function removePasskey(root, credentialId, label) {
  if (!window.confirm(`Remove the passkey "${label}"? It will no longer sign in.`)) return;
  const body = JSON.stringify({ credentialId });
  try {
    const approval = await approveChange('/api/admin/auth/passkeys/remove', 'POST', body);
    operatorMe = (await api('/api/admin/auth/passkeys/remove', { method: 'POST', body, headers: { 'X-Operator-Step-Up': approval } })).operator;
    renderOperator(root);
    root.insertAdjacentHTML('afterbegin', `<div class="note">Removed "${esc(label)}".</div>`);
  } catch (err) {
    root.insertAdjacentHTML('afterbegin', `<div class="note bad">${esc(err.message)}</div>`);
  }
}

VIEWS.operator = {
  title: 'Your passkeys',
  async load() { operatorMe = (await api('/api/admin/auth/me')).operator; },
  render: renderOperator,
  click(ev, root) {
    const b = ev.target.closest('[data-remove-passkey]');
    if (b) removePasskey(root, b.dataset.removePasskey, b.dataset.label);
  },
};
