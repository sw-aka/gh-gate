import { privateReviewInspectionPanel } from './private-review-inspection.js';
import { nameDisplay } from './names.js';
// Checking outcomes never writes to GitHub. Preparing a candidate only queues a fresh review.
export function createRecoveryPanel({ h, api, link, revealHidden = value => value }) {
  let root = null, source = null, report = null, busy = false, error = '';
  let disposed = false, suspended = false, generation = 0, sourceKey = null, sourceRoute, renderPending = false;
  // The hash changes synchronously; view disposal runs in a later hashchange
  // task. Check both so a settling promise cannot override navigation intent.
  // Session suspension also outlasts login's synchronous hash restoration.
  const current = (token, route) => !disposed && !suspended && token === generation && globalThis.location?.hash === route;
  function finish(token, route) {
    if (disposed || token !== generation) return;
    busy = false;
    // Same-view reauthentication can restore this panel without disposing it.
    // Settle internally now; only a later active render may update its controls.
    if (current(token, route)) render();
    else renderPending = true;
  }
  function render() {
    if (disposed || suspended || !root || !source) return;
    if (globalThis.location?.hash !== sourceRoute) { renderPending = true; return; }
    renderPending = false;
    const renderedGeneration = generation, renderedRoute = sourceRoute;
    const content = h('div', { class: 'Box-body' });
    root.replaceChildren(h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'Check what completed' })), content);
    const check = h('button', { type: 'button', class: 'btn', disabled: busy, onclick: async () => {
      if (!current(renderedGeneration, renderedRoute) || busy || !source) return;
      const token = ++generation, id = source.id;
      busy = true; error = ''; render();
      try {
        const next = await api('GET', `/api/requests/${id}/recovery`);
        if (current(token, renderedRoute)) report = next;
      } catch (e) { if (current(token, renderedRoute)) error = e.message; }
      finally { finish(token, renderedRoute); }
    } }, busy ? 'Checking…' : report ? 'Check GitHub again' : 'Check GitHub outcome');
    content.append(h('div', { class: 'd-flex flex-items-center flex-wrap' },
      h('p', { class: 'flex-auto mb-0 mr-2', text: 'Some steps may already be on GitHub. Check before retrying; any new write needs its own approval.' }), check));
    if (error) content.append(h('p', { class: 'flash flash-error mt-3', role: 'alert', text: error }));
    if (!report) return;
    content.append(h('p', { class: 'mt-3 mb-1 text-bold', role: 'status', text: report.summary }),
      h('p', { class: 'f6 color-fg-muted', text: `Checked ${report.checkedAt}.` }));
    content.append(h('ul', { class: 'list-style-none' }, report.items.map((item) => h('li', { class: 'border-bottom py-2' },
      h('span', { class: `Label mr-2 ${item.state === 'complete' ? 'Label--success' : item.state === 'remaining' ? 'Label--accent' : 'Label--danger'}`, text: item.state }),
      h('strong', null, nameDisplay(h).name(item.title, { free: true })), h('p', { class: 'f6 mt-1 mb-0' }, nameDisplay(h).revealHidden(item.detail)), item.url ? link(item.url, 'View on GitHub') : null))));
    if (report.privateReview) content.append(privateReviewInspectionPanel(report.privateReview, { h, link, revealHidden }));
    for (const c of report.candidates) {
      const button = h('button', { type: 'button', class: 'btn btn-primary mt-2', disabled: busy, onclick: async () => {
        if (!current(renderedGeneration, renderedRoute) || busy || !source) return;
        const token = ++generation, id = source.id, revision = report.revision;
        busy = true; error = ''; render();
        try {
          const next = await api('POST', `/api/requests/${id}/recover`, { revision, candidateKey: c.key });
          if (!current(token, renderedRoute)) return;
          if (!/^[0-9a-f]{12}$/.test(next.id)) throw new Error('Invalid prepared request');
          location.hash = `#/r/${next.id}`;
        } catch (e) { if (current(token, renderedRoute)) error = e.message; }
        finally { finish(token, renderedRoute); }
      } }, c.existingRequest ? `Open ${c.existingRequest.status} approval` : `Review remaining work: ${c.title}`);
      content.append(h('div', { class: 'mt-3' }, h('p', { class: 'mb-0', text: c.description }), button));
    }
  }
  const panel = (req) => {
    if (disposed) return null;
    const key = req.status === 'failed' ? JSON.stringify([req.id, req.repo, req.type]) : null;
    const changed = key !== sourceKey;
    if (changed) {
      generation++; sourceKey = key; sourceRoute = globalThis.location?.hash; report = null; busy = false; error = '';
    }
    if (req.status !== 'failed') { source = null; return null; }
    source = req;
    if (!root) { root = h('section', { class: 'Box mb-3 gg-recovery', 'aria-label': 'Failed operation recovery' }); render(); }
    else if (changed || renderPending) render();
    return root;
  };
  // A dispatched preparation may still create a pending request. Disposal only
  // prevents an abandoned view from rendering or navigating when it settles.
  panel.suspend = () => { if (!disposed) { suspended = true; generation++; busy = false; renderPending = true; } };
  panel.resume = () => { if (!disposed) { suspended = false; renderPending = true; } };
  panel.dispose = () => { disposed = true; generation++; source = report = null; };
  return panel;
}

export function recoveryProvenance(req, h) {
  const id = req.recovery?.sourceId;
  if (!/^[0-9a-f]{12}$/.test(id ?? '')) return null;
  return h('p', { class: 'flash mb-3' }, 'Remaining work from failed request ', h('a', { href: `#/r/${id}`, text: id }), '.');
}
