import { nameDisplay } from './names.js';
import { contentKey, createApproveGuard, createRejectForm, keepFocus, shortLabel, showOutcome } from './decision.js';
// Protected editor: values exist only in a blank replacement control and transient binary buffers.
// Never send them through api(), JSON, draft history, storage, or the generic diff renderer.
export function createSecretSetView(root, initial, { h, api, putSecret, interval = 3000, screen = null, status = null }) {
  const { revealHidden } = nameDisplay(h);
  let req = initial, dirty = false, busy = false, disposed = false, suspended = false, timer, error = '';
  let rejectOpen = false, reason = '', drawnAvailable = false;
  const guard = createApproveGuard();
  let controls = {}, approveButton, saveButton, valueInput, approveReason = null;
  const path = suffix => `/api/requests/${req.id}${suffix ? `/${suffix}` : ''}`;
  const available = () => req.status === 'pending' && req.secretSet?.available && Date.parse(req.secretSet.expiresAt) > Date.now();
  const clearValue = () => { if (valueInput) valueInput.value = ''; };
  function buttons() {
    if (approveButton) approveButton.disabled = !available() || dirty || busy || suspended;
    // The visible reason beside a disabled Approve (ui/screen.js).
    approveReason?.update(busy || suspended || req.status !== 'pending' ? [] : [
      !available() ? 'The agent\'s value is no longer available. Ask the agent to submit again.' : '',
      dirty ? 'Save your changes, then review them.' : '']);
    if (saveButton) saveButton.disabled = !available() || busy || suspended;
    if (approveButton) guard.sync(approveButton, contentKey(req.id, req.secretSet?.revision, req.secretSet?.intent, req.secretSet?.evidence));
  }
  function changed() { dirty = true; buttons(); }
  function field(label, key, value, choices) {
    const input = choices
      ? h('select', { class: 'form-select', 'aria-label': label, disabled: !available() || busy || suspended, onchange: changed }, ...choices.map(x => h('option', { value: x, selected: value === x }, x)))
      : h('input', { class: 'form-control', 'aria-label': label, value, disabled: !available() || busy || suspended, oninput: changed });
    controls[key] = input;
    return h('label', { class: 'd-block mb-2' }, label, input);
  }
  async function save() {
    if (!available() || busy || suspended || disposed) return;
    let bytes, frame;
    busy = true; buttons();
    try {
      const intent = { repo: controls.repo.value, name: controls.name.value, app: controls.app.value,
        ...(controls.env.value ? { env: controls.env.value } : {}) };
      const replace = controls.replace.checked;
      const header = new TextEncoder().encode(JSON.stringify({ intent, revision: req.secretSet.revision, replace }));
      if (replace) {
        if (controls.encoding.value === 'base64') {
          // Strict, bounded standard Base64: no trimming, padding repair or value normalization.
          const encoded = valueInput.value;
          if (encoded.length > 64 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new Error();
          bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
          new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } else bytes = new TextEncoder().encode(valueInput.value);
      }
      if (header.length > 4096 || (bytes?.length ?? 0) > 48 * 1024) throw new Error();
      frame = new Uint8Array(4 + header.length + (bytes?.length ?? 0));
      new DataView(frame.buffer).setUint32(0, header.length); frame.set(header, 4);
      if (bytes) frame.set(bytes, 4 + header.length);
      bytes?.fill(0);
      clearValue(); // Drop the DOM value before any authentication/network await.
      busy = true; error = ''; render();
      const next = await putSecret(path('secret-input'), frame);
      if (!disposed) { req = next; dirty = false; }
    } catch {
      // Validation can fail before the upload starts. Clear even while the reload is stalled.
      bytes?.fill(0); frame?.fill(0); clearValue();
      dirty = true; error = 'Protected save failed. Input cleared. Reload the review and supply replacement input again if needed.';
      if (!disposed) render();
      // A failed started edit destroys the value; never leave an old approval enabled.
      try { const next = await api('GET', path()); if (!disposed) req = next; } catch { /* stay disabled */ }
    } finally {
      bytes?.fill(0); frame?.fill(0); clearValue(); busy = false;
      if (!disposed) render();
    }
  }
  async function decide(action, rejection) {
    if (!available() || busy || suspended || disposed || (action === 'approve' && dirty)) return;
    clearValue(); busy = true; error = ''; render();
    try {
      const body = action === 'approve' ? { revision: req.secretSet.revision } : action === 'reject' ? { reason: rejection } : {};
      const next = await api('POST', path(action), body);
      if (!disposed) { req = next; dirty = false; }
    } catch { error = 'Decision failed. Refresh and review the saved secret intent before proceeding.'; dirty = true; }
    finally { busy = false; if (!disposed) { render(); showOutcome(root); } }
  }
  function render() {
    clearValue(); controls = {}; drawnAvailable = !!available();
    const s = req.secretSet, evidence = s?.evidence, intent = s?.intent ?? {};
    const title = evidence?.effect === 'replace' ? 'Replace existing secret' : 'Create secret';
    const fields = [field('Repository', 'repo', intent.repo ?? ''), field('Secret name', 'name', intent.name ?? ''),
      field('Consumer app', 'app', intent.app ?? 'actions', ['actions', 'codespaces', 'dependabot']), field('Existing Actions environment (blank for repository scope)', 'env', intent.env ?? '')];
    controls.replace = h('input', { type: 'checkbox', 'aria-label': 'Replace supplied value', disabled: !available() || busy || suspended,
      onchange: () => { changed(); controls.encoding.disabled = !controls.replace.checked; if (valueInput) { valueInput.disabled = !controls.replace.checked; if (!controls.replace.checked) clearValue(); } } });
    controls.encoding = h('select', { class: 'form-select', 'aria-label': 'Replacement encoding', disabled: true,
      onchange: () => { clearValue(); changed(); } },
      h('option', { value: 'text' }, 'Text (LF line endings)'),
      h('option', { value: 'base64' }, 'Base64 (exact UTF-8 bytes)'));
    valueInput = h('textarea', { class: 'form-control', 'aria-label': 'New secret value', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', rows: 5, disabled: true,
      oninput: changed });
    // Creating a secret is an ordinary write (green); replacing one loses the old value (filled red).
    approveButton = h('button', { type: 'button', class: screen ? screen.approveClass(evidence?.effect === 'replace' ? 'hard' : 'write') : 'btn btn-danger', onclick: () => decide('approve') }, evidence?.effect === 'replace' ? 'Approve irreversible replacement' : 'Approve creation');
    approveReason = screen ? screen.approveReason(approveButton) : null;
    saveButton = h('button', { type: 'button', class: 'btn', onclick: save }, 'Save changes');
    const replacing = evidence?.effect === 'replace';
    const app = { actions: 'Actions', codespaces: 'Codespaces', dependabot: 'Dependabot' }[intent.app] ?? intent.app ?? 'Actions';
    // One sentence: which secret, where. Values are plain text nodes, never markup.
    // Names are agent text: hidden characters are shown as markers, like everywhere else.
    const shown = (value) => h('code', { class: 'gg-mono' }, revealHidden(String(value ?? '')));
    const sentence = [`${replacing ? 'Replaces the existing' : 'Creates the'} ${app} secret `, shown(intent.name),
      ...(intent.env ? [' in environment ', shown(intent.env), ' of ', shown(intent.repo)] : [' in repository ', shown(intent.repo)]), ' with the supplied value.'];
    const oldValue = 'GitHub cannot return the old secret value. No value diff, equality comparison or rollback is possible. Replacement is irreversible. Only metadata and the intended effect can be reviewed.';
    const locked = !available() || busy || suspended;
    const setReject = (open) => { rejectOpen = open; reject.form.hidden = !open; rejectToggle.setAttribute('aria-expanded', String(open)); (open ? reject.reason : rejectToggle).focus(); };
    const reject = createRejectForm({ h, value: reason, open: rejectOpen && !locked, disabled: locked, onInput: (text) => { reason = text; },
      onReject: (text) => decide('reject', text), onClose: () => setReject(false) });
    const rejectToggle = h('button', { type: 'button', class: screen ? screen.rejectClass : 'btn', disabled: locked, 'aria-expanded': String(rejectOpen), onclick: () => setReject(!rejectOpen) }, 'Reject…');
    root.replaceChildren(h('main', { class: 'container-lg px-3 py-4' },
      screen ? h('div', { class: 'Subhead gg-page-heading' }, h('h1', { class: 'Subhead-heading', text: title }),
        screen.statusLine(req, status(req)),
        screen.identityLine(req, { repo: intent.repo ?? req.repo, object: `${app} secret ${intent.name ?? ''}${intent.env ? ` in environment ${intent.env}` : ''}`, actor: evidence?.actor ?? null }))
        : h('h1', { class: 'h2 mb-1', text: title }),
      screen ? screen.consequenceNotice(req, req.secretSet?.intent ?? {}) : h('p', { class: 'color-fg-muted mb-3', text: `${req.status}${evidence ? ` · as ${evidence.actor.login}` : ''}` }),
      h('p', null, ...sentence),
      replacing && !screen ? h('p', { class: 'flash flash-warn', text: 'The current value is overwritten and cannot be recovered or compared: GitHub never returns secret values.' }) : null,
      h('section', { class: 'Box p-3 mb-3', 'aria-label': 'Secret to set' }, ...fields,
        h('p', { class: 'f6 color-fg-muted', text: available() ? 'Value supplied by the agent (hidden, never read back). Leave the box below unchecked to keep it.' : 'The agent\'s value is no longer available and cannot be recovered. Ask the agent to submit again.' }),
        h('label', { class: 'd-block' }, controls.replace, ' Replace supplied value (empty is a valid explicit replacement)'),
        h('label', { class: 'd-block' }, 'Replacement encoding', controls.encoding),
        h('label', { class: 'd-block' }, 'New secret value', valueInput),
        h('p', { class: 'f6 color-fg-muted mt-1 mb-0', text: 'Text uses LF line endings. For exact bytes, use Base64. Maximum 48 KiB.' })),
      error ? h('p', { class: 'flash flash-error mb-3', role: 'alert', 'data-outcome': '', text: error }) : null,
      req.error ? h('p', { class: 'flash flash-error mb-3', role: 'alert', 'data-outcome': '', text: req.error }) : null,
      s?.outcome ? h('p', { class: 'flash mb-3', 'data-outcome': '', text: s.outcome === 'uncertain' ? 'Write outcome uncertain. Inspect GitHub manually before submitting anything new. This request cannot replay.' : ['created', 'replaced'].includes(s.outcome) ? `GitHub accepted ${s.outcome === 'created' ? 'creation' : 'replacement'}. The value cannot be verified.` : 'Write blocked; fresh input and approval required.' }) : null,
      h('details', { class: 'mb-3' }, h('summary', { class: 'f6 color-fg-muted', text: 'Technical details' }),
        h('div', { class: 'mt-2' },
          h('pre', { class: 'gg-pre', text: evidence ? `Acting account ID: ${evidence.actor.id}\nRepository: ${evidence.repository.full_name} (ID ${evidence.repository.id})\nEnvironment: ${evidence.environment ? `${evidence.environment.name} (ID ${evidence.environment.id})` : 'repository scope'}\nEffect: ${evidence.effect}\n${evidence.current ? `Existing secret: ${evidence.current.name}\nCreated: ${evidence.current.created_at}\nUpdated: ${evidence.current.updated_at}` : 'No matching secret in the complete metadata list'}` : 'Review unavailable' }),
          h('p', { class: 'f6', text: `Request ${req.id}.` }),
          h('p', { class: 'f6', text: oldValue }),
          h('p', { class: 'f6', text: 'GitHub has no conditional secret PUT. Another writer may change this secret between the final evidence read and the write; matching timestamps cannot exclude that race.' }),
          h('p', { class: 'f6', text: 'Environment secrets may override repository or organization secrets; repository secrets may shadow organization secrets. This review does not enumerate consumers or broader scopes. Workflows, Codespaces or dependency updates may be affected.' }),
          h('p', { class: 'f6', text: 'Replacement input is visible while editing. For exact CRLF, CR, NUL or other UTF-8 bytes, use standard Base64 with padding and no whitespace; decoded bytes become the secret. Changing encoding clears the editor.' }),
          h('p', { class: 'f6 mb-0', text: 'Every save reloads evidence and creates a new revision. Unsaved edits block approval. Approval applies only to the saved intent.' }))),
      h('section', { class: 'gg-decision', 'aria-label': 'Review decision' }, reject.form,
        h('div', { class: 'gg-decision-row' },
          h('div', { class: 'gg-decision-secondary' },
            rejectToggle,
            h('button', { type: 'button', class: 'btn btn-invisible', disabled: !available() || busy || suspended, onclick: () => decide('cancel') }, screen ? shortLabel(h, 'Cancel', ' request') : 'Cancel')),
          h('div', { class: 'gg-decision-primary' }, approveReason?.element ?? null, saveButton, approveButton)),
        screen ? screen.decisionHelp() : null)));
    buttons();
  }
  async function poll() {
    if (disposed) return;
    if (!dirty && !busy && !suspended) {
      // Redrawn only for a change, so typing a rejection reason is never interrupted.
      try { const next = await api('GET', path()); if (!disposed && !dirty && !busy && (JSON.stringify(next) !== JSON.stringify(req) || drawnAvailable !== !!available())) { const ended = next.status !== req.status; req = next; keepFocus(root, render); if (ended) showOutcome(root); } }
      catch { error = 'Review unavailable; reload before approving'; dirty = true; buttons(); }
    }
    buttons(); // Expiry disables approval even while there are unsaved edits.
    if (!disposed) timer = setTimeout(poll, interval);
  }
  render(); timer = setTimeout(poll, interval);
  return {
    dispose() { disposed = true; clearTimeout(timer); clearValue(); valueInput = null; controls = {}; approveButton = null; saveButton = null; },
    hasUnsavedChanges() { return dirty || (req.status === 'pending' && !!reason.trim()); },
    flush() { clearValue(); dirty = true; },
    suspendSession() { suspended = true; dirty = true; clearValue(); render(); },
    restoreSession() { suspended = false; dirty = true; render(); return true; },
  };
}
