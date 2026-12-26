import { reviewContextPanel } from './review-context.js';

/** One persistent panel per review view. Explicit reloads never touch drafts or approval. */
export function createContextLoader({ h, api, document: doc = globalThis.document }) {
  let root = null, button = null, alert = null, feedback = null, body = null;
  let request = null, requestKey = null, busy = false, preparing = false, loaded = null, error = '';
  let generation = 0, disposed = false;
  function render() {
    if (!root) return;
    // Keep the control mounted and focusable even while busy. The handler guards
    // repeat activation; native disabled controls can discard keyboard focus.
    button.textContent = busy ? 'Loading GitHub feedback…' : loaded ? 'Reload GitHub feedback' : 'Load GitHub feedback';
    button.setAttribute('aria-disabled', String(busy || preparing || !request || disposed));
    root.setAttribute('aria-busy', String(busy || preparing));
    alert.textContent = error;
    alert.hidden = !error;
    if (error) alert.setAttribute('role', 'alert');
    else alert.removeAttribute('role');
    body.hidden = !error && !feedback.hasChildNodes();
  }
  async function load() {
    if (disposed || busy || preparing || !request) return;
    const id = request.id, token = ++generation;
    busy = true; error = ''; render();
    try {
      const next = await api('GET', `/api/requests/${id}/context`);
      if (token !== generation) return;
      loaded = next;
      feedback.replaceChildren(reviewContextPanel(loaded, { document: doc, onPrepare: prepareFollowup }));
    } catch (e) {
      if (token === generation) error = e.message;
    } finally {
      if (token === generation) { busy = false; render(); }
    }
  }
  async function prepareFollowup(selection) {
    if (disposed || busy || preparing || !request || !loaded) throw new Error('Load current feedback before preparing another request.');
    const id = request.id, token = generation, contextRevision = loaded.contextRevision;
    preparing = true; render();
    try { return await api('POST', `/api/requests/${id}/context-actions`, { contextRevision, selection }); }
    finally { if (token === generation) { preparing = false; render(); } }
  }
  function clear() {
    generation++;
    request = requestKey = loaded = null;
    busy = false; preparing = false; error = '';
    feedback?.replaceChildren();
    render();
  }
  const panel = (req) => {
    if (disposed) return null;
    if (!req?.operation || !/^(issue|pr)\./.test(req.type) || !/^[1-9]\d*$/.test(req.operation.target)) { clear(); return null; }
    const key = JSON.stringify([req.id, req.repo, req.type, req.operation.target]);
    if (key !== requestKey) { clear(); requestKey = key; }
    request = req;
    if (!root) {
      button = h('button', { type: 'button', class: 'btn btn-sm', onclick: load });
      alert = h('p', { class: 'flash flash-error' });
      feedback = h('div');
      body = h('div', {}, alert, feedback);
      // Collapsed by default, like the audit history: it is empty until the human asks for it.
      root = h('details', { class: 'Box mb-3 gg-feedback', 'aria-label': 'GitHub feedback loader', 'data-review-disclosure': 'github-feedback' },
        h('summary', { class: 'Box-header' },
          h('h2', { class: 'Box-title d-inline', text: 'Comments and reviews' }),
          h('span', { class: 'f6 color-fg-muted ml-2', text: 'Read-only, from GitHub.' })),
        h('div', { class: 'Box-body' }, h('p', { class: 'mb-2' }, button), body));
    }
    render();
    return root;
  };
  panel.clear = clear;
  panel.dispose = () => { disposed = true; clear(); };
  return panel;
}
