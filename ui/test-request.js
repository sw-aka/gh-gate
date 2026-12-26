// The page of a gate.test request: the same decision as any other request, with nothing behind it.
// Approving or rejecting it changes nothing on GitHub or on this Mac.
import { nameDisplay } from './names.js';
import { createApproveGuard, createRejectForm, showOutcome } from './decision.js';

export function createTestRequestView(app, initial, { h, api, screen, status, interval = 3000 }) {
  const { revealHidden } = nameDisplay(h);
  let req = initial, disposed = false, suspended = false, busy = false, message = '', reason = '', rejectOpen = false, timer;
  const guard = createApproveGuard();
  const path = (suffix) => `/api/requests/${encodeURIComponent(req.id)}${suffix ? `/${suffix}` : ''}`;
  const pending = () => req.status === 'pending';

  async function decide(action, body) {
    if (busy || suspended) return;
    busy = true; message = ''; render();
    try { const next = await api('POST', path(action), body); if (disposed) return; req = next; }
    catch (e) { if (disposed) return; message = String(e.message); }
    busy = false; render(); showOutcome(app);
  }

  const row = (what, before, after) => h('tr', { class: 'gg-change' }, h('td', { text: what }), h('td', { text: before }), h('td', { text: after }));
  function outcome() {
    if (req.status === 'done') return h('div', { class: 'flash flash-success mb-3', role: 'status', 'data-outcome': '', text: 'Approved. gh-gate works: the command that asked was told you approved. Nothing was sent to GitHub.' });
    if (req.status === 'rejected') return h('div', { class: 'flash flash-error mb-3', role: 'status', 'data-outcome': '' }, h('strong', { text: 'Rejected. The command that asked was given your reason.' }), h('pre', { class: 'gg-pre mt-2' }, revealHidden(req.rejectReason ?? '')));
    if (req.status === 'cancelled') return h('div', { class: 'flash flash-warn mb-3', role: 'status', 'data-outcome': '', text: 'Cancelled.' });
    if (req.status === 'failed') return h('div', { class: 'flash flash-error mb-3', role: 'status', 'data-outcome': '' }, revealHidden(req.error ?? 'Failed.'));
    return null;
  }

  function render() {
    if (disposed) return;
    document.title = 'Test request · gh-gate';
    const locked = busy || suspended;
    const setReject = (open) => { rejectOpen = open; reject.form.hidden = !open; rejectToggle.setAttribute('aria-expanded', String(open)); (open ? reject.reason : rejectToggle).focus(); };
    const reject = createRejectForm({ h, value: reason, open: rejectOpen, disabled: locked, submitProps: { 'data-reject': '' },
      onInput: (text) => { reason = text; }, onReject: (text) => decide('reject', { reason: text }), onClose: () => setReject(false) });
    const rejectToggle = h('button', { type: 'button', class: screen.rejectClass, disabled: locked, 'data-reject-open': '', 'aria-expanded': String(rejectOpen), onclick: () => setReject(!rejectOpen) }, 'Reject…');
    const approveButton = h('button', { type: 'button', class: 'btn btn-primary', 'data-approve': '', onclick: () => decide('approve', { revision: req.operation.revision }) }, 'Approve test request');
    approveButton.disabled = locked;
    app.replaceChildren(h('div', { class: 'gg-page', 'data-test-request': '' },
      h('div', { class: 'Subhead gg-page-heading' }, h('h1', { class: 'Subhead-heading', text: 'Test request' }), screen.statusLine(req, status(req)),
        h('p', { class: 'gg-identity', 'data-identity': '', text: 'No repository and no GitHub account are involved.' })),
      outcome(),
      message ? h('div', { class: 'flash flash-error mb-3', role: 'alert', 'data-outcome': '' }, revealHidden(message)) : null,
      pending() ? h('div', { class: 'flash mb-3', text: 'This is what a request looks like. A real one shows the repository, the exact change and the account it runs as. Approve or reject this one: nothing happens on GitHub either way.' }) : null,
      h('table', { class: 'gg-review-table mb-3' },
        h('caption', { class: 'text-left text-bold mb-2', text: 'Changes after approval' }),
        h('thead', null, h('tr', null, h('th', { scope: 'col', text: 'What' }), h('th', { scope: 'col', text: 'Current' }), h('th', { scope: 'col', text: 'After approval' }))),
        h('tbody', null, row('GitHub', 'Unchanged', 'Unchanged'), row('This request', 'Awaiting approval', 'Completed'))),
      h('details', { class: 'Box mb-3' }, h('summary', { class: 'Box-header', text: 'Request details' }),
        h('div', { class: 'Box-body' }, h('p', { class: 'f6 color-fg-muted', text: `Request ${req.id}. Command and directory are unverified agent context.` }),
          h('pre', { class: 'gg-pre' }, revealHidden((req.agent?.argv ?? []).join(' '))), h('p', { class: 'f6 gg-mono mt-2' }, revealHidden(req.agent?.cwd ?? '')),
          h('ul', { class: 'list-style-none mt-3' }, req.log.map((entry) => h('li', { class: 'f6 mb-2' }, screen.timeAgo(entry.at), ' · ', revealHidden(entry.msg)))))),
      // The same decision bar as every real request page.
      pending() ? h('section', { class: 'gg-decision', 'aria-label': 'Review decision' }, reject.form,
        h('div', { class: 'gg-decision-row' }, h('div', { class: 'gg-decision-secondary' }, rejectToggle), h('div', { class: 'gg-decision-primary' }, approveButton))) : null));
    guard.sync(approveButton, `${req.id}:${req.operation.revision}`);
  }

  async function poll() {
    if (disposed || !['pending', 'approved'].includes(req.status)) return;
    try {
      if (!busy && !suspended) {
        const viewed = req, next = await api('GET', path());
        // Redrawn only for a new state, so typing a reason is never interrupted.
        if (!disposed && req === viewed && !busy && next.status !== req.status) { req = next; render(); showOutcome(app); }
      }
    } catch (e) { if (!disposed && e.status === 401) suspended = true; }
    if (!disposed && ['pending', 'approved'].includes(req.status)) timer = setTimeout(poll, interval);
  }

  render();
  timer = setTimeout(poll, interval);
  return {
    hasUnsavedChanges: () => pending() && !!reason.trim(),
    suspendSession() { suspended = true; render(); },
    restoreSession() { if (disposed) return false; suspended = false; message = ''; render(); return true; },
    dispose() { disposed = true; clearTimeout(timer); },
  };
}
