// Human-owned local settings. No rule is saved without an explicit button action.
import { createRulesEditor, pushRulesForceBlocker, rulesList } from './push-rules.js';

const SETTINGS_PATH = '/api/automatic-approvals';
const SETTINGS_HASH = '#/settings/automatic-approvals';

/** Convert recognized GitHub links only; leave incomplete/invalid editor text alone. */
export function repositoryFromGitHubLink(value) {
  const text = value.trim();
  if (text.length > 8192 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return null;
  // Do not reinterpret paths whose browser-normalized repository could differ.
  if (/(?:^|\/)(?:\.{1,2}|%2e|\.%2e|%2e\.|%2e%2e)(?:\/|$)/i.test(text.split(/[?#]/, 1)[0])) return null;
  const match = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)(?:\/[^\s?#]*)?(?:[?#][^\s]*)?$/i.exec(text)
    ?? /^git@github\.com:([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/?$/i.exec(text);
  if (!match) return null;
  const owner = match[1].toLowerCase(), repo = match[2].replace(/\.git$/i, '').toLowerCase();
  if (!owner || !repo || [owner, repo].some(part => part === '.' || part === '..') || owner.length + repo.length + 1 > 200) return null;
  return `${owner}/${repo}`;
}

/** A request that repeats one whose outcome is not known: the human must look at GitHub first. */
export function unknownEarlierNotice(request, h) {
  const earlier = request.uncertainEarlier;
  if (request.status !== 'pending' || !earlier || (earlier.id !== null && !/^[0-9a-f]{12}$/.test(earlier.id ?? ''))) return null;
  const other = earlier.other === true;
  return h('section', { class: 'flash flash-warn mb-3', 'aria-label': other ? 'Similar request failed before' : 'Same request failed before' },
    h('p', { class: 'mb-0' }, h('strong', { text: 'This change may already be on GitHub' }), other
      ? '. A request of the same type failed here before, and gh-gate does not know whether GitHub made its change. This one may repeat it with other words. Check GitHub before you approve. '
      : '. The same request failed before, and gh-gate does not know whether GitHub made the change. Check GitHub before you approve. ',
      earlier.rule === true ? 'That is why your rule did not approve this request. ' : '', earlier.id === null ? 'The earlier request was deleted from the history.' : h('a', { href: `#/r/${earlier.id}`, text: 'Show the earlier request' })));
}

export function automaticApprovalBanner(request, h) {
  const approval = request.automaticApproval;
  if (!approval || typeof approval.approvedAt !== 'string') return null;
  const date = new Date(approval.approvedAt);
  const setting = { public: 'GitHub shows this to everybody. It was read without your login, so nobody was asked', 'all-repositories': 'Your setting for all repositories allowed it, so nobody was asked' }[approval.source];
  if (setting) {
    return h('section', { class: 'flash flash-attention mb-3', 'aria-label': 'Automatic approval history' },
      h('p', { class: 'mb-0' }, h('strong', { text: 'Read without asking' }), `. ${setting}${Number.isNaN(date.getTime()) ? '' : ` (${date.toLocaleString()})`}. `, h('a', { href: '#/settings', text: 'Settings' })));
  }
  if (!/^[a-f0-9]{32}$/.test(approval.ruleId ?? '')) return null;
  return h('section', { class: 'flash flash-attention mb-3', 'aria-label': 'Automatic approval history' },
    h('p', { class: 'mb-0' }, h('strong', { text: 'Automatically approved' }),
      ` by your rule for ${request.repo}: ${request.operation?.spec?.title ?? 'Create pull requests'}${Number.isNaN(date.getTime()) ? '' : ` (${date.toLocaleString()})`}. `,
      h('a', { href: SETTINGS_HASH, text: 'Manage automatic approvals' })),
    h('details', { class: 'f6 color-fg-muted mt-1' }, h('summary', { text: 'Technical details' }),
      h('p', { class: 'mt-1 mb-0' }, 'Rule ID: ', h('code', { text: approval.ruleId }))));
}

export function createAutomaticApprovalsView({ app, h, api, setHeaderStatus, errorPage, repo: requested = null }) {
  let catalog = null, disposed = false, suspended = false, busy = false, conflicted = false;
  // The draft of one repository's rule. loadedRepo names the saved rule it started from.
  let draftRepo = '', draft = { operations: [], pushGrants: [] }, loadedRepo = '', baseline = '', message = '', failed = false, generation = 0;
  let editor = null;
  const fingerprint = () => JSON.stringify([draftRepo, [...draft.operations].sort(), draft.pushGrants]);
  const exactRepo = () => draftRepo.trim().toLowerCase();
  const validRepo = () => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(exactRepo()) && exactRepo().split('/').every((part) => part !== '.' && part !== '..');
  const locked = () => busy || suspended;
  const savedRule = (repo) => catalog.rules.find((rule) => rule.repo === repo);
  const empty = () => !draft.operations.length && !draft.pushGrants.length;
  const forceBlocker = () => pushRulesForceBlocker(draft.pushGrants, savedRule(exactRepo())?.pushGrants);
  // The loaded saved rule, emptied: saving removes it. Typing a saved repository's name into an
  // empty editor does not count, so a removal never comes from the name alone.
  const removes = () => empty() && loadedRepo === exactRepo() && !!savedRule(exactRepo());
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  let repoInput, saveButton, removeButton, notice, summary, reloadButton, replaces, saveReason;

  function feedback() {
    if (!catalog || disposed) return;
    const repo = exactRepo(), existing = savedRule(repo), editing = editor.isEditing();
    notice.hidden = !message;
    notice.className = `flash ${failed ? 'flash-error' : 'flash-success'} mb-3`;
    notice.textContent = message;
    const blocker = editing ? 'Finish or cancel the push rule you are editing, then save.' : forceBlocker();
    const removal = removes();
    const missing = removal ? ''
      : empty() ? (existing ? 'Load the saved rules to change them, or select what should replace them.' : 'Add a push rule or check an operation to save a rule.')
        : !validRepo() ? 'Enter the exact repository as owner/repository.' : '';
    saveButton.textContent = removal ? 'Save: remove all automatic approvals' : 'Save rule';
    saveButton.className = removal ? 'btn btn-danger' : 'btn btn-primary';
    saveButton.disabled = locked() || conflicted || !!blocker || !!missing || !validRepo();
    saveReason.hidden = !(blocker || missing);
    saveReason.textContent = blocker || missing;
    removeButton.hidden = !existing || removal;
    removeButton.disabled = locked() || conflicted || !validRepo();
    reloadButton.hidden = !conflicted;
    reloadButton.disabled = locked();
    replaces.hidden = !existing || loadedRepo === repo;
    const parts = [draft.operations.length ? count(draft.operations.length, 'operation') : '', draft.pushGrants.length ? count(draft.pushGrants.length, 'push rule') : ''].filter(Boolean);
    summary.textContent = parts.length ? `${parts.join(' and ')} will run without asking you in ${repo || 'the repository you enter'}.` : 'No operations or push rules selected.';
    repoInput.disabled = locked();
    editor.setLocked(locked());
    for (const control of app.querySelectorAll('[data-rule-edit]')) control.disabled = locked();
  }

  /** Starts the editor from a repository's saved rule (or empty), with nothing unsaved. */
  function start(repo, rule) {
    draftRepo = repo;
    draft = { operations: [...rule?.operations ?? []], pushGrants: structuredClone(rule?.pushGrants ?? []) };
    loadedRepo = rule ? rule.repo : '';
    editor = createRulesEditor({ h, catalog, value: draft, onChange: () => feedback() });
    baseline = fingerprint();
  }

  function selectRule(rule) {
    if (locked()) return;
    // The router protects navigation; switching repository editors keeps an
    // unsaved draft until the user explicitly chooses another rule.
    start(rule.repo, rule);
    message = ''; failed = false; render();
    repoInput.focus();
  }

  async function load(preserveDraft = false) {
    if (disposed || busy) return;
    const current = ++generation, first = !catalog;
    busy = true;
    if (catalog) feedback();
    else app.replaceChildren(h('div', { class: 'container-lg px-3 py-6', text: 'Loading automatic approval settings…' }));
    try {
      const result = await api('GET', SETTINGS_PATH);
      if (disposed || current !== generation) return;
      catalog = result; conflicted = false;
      let gone = 0;
      if (!preserveDraft) start(first && requested ? requested : '', first && requested ? savedRule(requested) : null);
      else {
        // A rule removed meanwhile cannot be kept under its old id; saving adds it as a new one.
        const known = new Set(savedRule(exactRepo())?.pushGrants?.map((rule) => rule.id));
        for (const rule of draft.pushGrants) if (rule.id && !known.has(rule.id)) { delete rule.id; gone++; }
        editor.refresh();
      }
      message = preserveDraft ? `Latest rules loaded. Your unsaved repository and selections are retained. Review them before saving.${gone ? ` ${count(gone, 'push rule')} here ${gone === 1 ? 'is' : 'are'} no longer saved; saving adds ${gone === 1 ? 'it' : 'them'} again.` : ''}` : '';
      failed = false; setHeaderStatus('');
    } catch (error) {
      if (disposed || current !== generation) return;
      if (!catalog) { errorPage(app, error); return; }
      suspended = error.status === 401;
      message = suspended ? 'Session expired. Sign in again to keep editing this unsaved rule.' : String(error.message ?? 'Could not load rules.');
      failed = true;
    } finally {
      if (!disposed && current === generation) {
        busy = false;
        if (catalog) {
          render();
          // A link from a request opens at that repository's editor.
          if (first && requested) app.querySelector('[aria-label="Automatic approval rule editor"]')?.scrollIntoView?.();
        }
      }
    }
  }

  async function save(remove = false) {
    if (locked() || conflicted || !validRepo() || (!remove && (empty() || editor.isEditing() || forceBlocker()))) return;
    const repo = exactRepo();
    if (remove && !savedRule(repo)) return;
    const operations = remove ? [] : [...draft.operations].sort(), pushGrants = remove ? [] : structuredClone(draft.pushGrants);
    busy = true; message = ''; feedback();
    try {
      const result = await api('PUT', SETTINGS_PATH, { revision: catalog.revision, repo, operations, pushGrants });
      if (disposed) return;
      catalog = result;
      start(repo, savedRule(repo));
      message = remove ? `Automatic approval removed for ${repo}. New requests need individual approval.` : `Rule saved for ${repo}. It applies only to newly submitted requests.`;
      failed = false; setHeaderStatus('');
    } catch (error) {
      if (disposed) return;
      conflicted = error.status === 409;
      suspended = error.status === 401;
      message = conflicted ? 'Rules changed in another session. Your unsaved selections are retained. Reload latest rules, review your selections, then save again.' : suspended ? 'Session expired. Sign in again to keep editing this unsaved rule.' : String(error.message ?? 'Could not save the rule.');
      failed = true;
    } finally { if (!disposed) { busy = false; render(); } }
  }

  function render() {
    if (disposed || !catalog) return;
    document.title = 'Automatic approvals · gh-gate';
    notice = h('div', { role: 'status' });
    const updateRepo = (event) => {
      const completeInput = event.type === 'change' || event.type === 'compositionend'
        || ['insertFromPaste', 'insertFromDrop', 'insertReplacementText'].includes(event.inputType);
      if (!event.isComposing && completeInput) {
        const converted = repositoryFromGitHubLink(repoInput.value);
        if (converted) { repoInput.value = converted; repoInput.setSelectionRange(converted.length, converted.length); }
      }
      draftRepo = repoInput.value; feedback();
    };
    repoInput = h('input', { id: 'automatic-repo', class: 'form-control width-full', placeholder: 'owner/repository or GitHub URL', autocomplete: 'off', spellcheck: 'false', value: draftRepo, oninput: updateRepo, onchange: updateRepo, oncompositionend: updateRepo });
    summary = h('p', { class: 'f6 color-fg-muted', 'aria-live': 'polite' });
    saveButton = h('button', { type: 'button', class: 'btn btn-primary', 'aria-describedby': 'gg-save-reason', onclick: () => save(removes()) }, 'Save rule');
    removeButton = h('button', { type: 'button', class: 'btn btn-danger ml-2', onclick: () => save(true) }, 'Remove rule');
    saveReason = h('p', { class: 'f6 gg-approve-reason mb-2', id: 'gg-save-reason', 'data-save-reason': '', hidden: true });
    reloadButton = h('button', { type: 'button', class: 'btn mb-3', onclick: () => load(true) }, 'Reload latest rules');
    replaces = h('div', { class: 'flash flash-warn mb-3', 'data-replaces-rule': '', hidden: true },
      h('span', { text: 'This repository already has saved rules. Saving replaces them with what is selected below. ' }),
      h('button', { type: 'button', class: 'btn btn-sm', 'data-rule-edit': '', onclick: () => { const rule = savedRule(exactRepo()); if (rule) selectRule(rule); } }, 'Load the saved rules'));
    app.replaceChildren(h('div', { class: 'container-lg px-3 py-4' },
      h('div', { class: 'Subhead' }, h('h1', { class: 'Subhead-heading', text: 'Automatic approvals' })),
      h('div', { class: 'flash flash-attention mb-3' }, h('strong', { text: 'What you allow here runs on GitHub without asking you.' }),
        h('p', { class: 'mb-1', text: 'A rule covers one exact repository: the push rules you add and the operations you check. A force push needs a push rule that allows force.' }),
        h('p', { class: 'mb-0', text: 'Rules apply only to new requests. Existing pending requests, recovery requests and stopped work are never replayed. Removing a rule stops writes not yet sent; a dispatched write cannot be undone.' })),
      notice, reloadButton,
      h('section', { class: 'Box mb-4', 'aria-label': 'Saved automatic approval rules' },
        h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'Saved rules' })),
        catalog.rules.length ? catalog.rules.map((rule) => h('div', { class: 'Box-row' },
          h('div', { class: 'd-flex flex-items-center flex-justify-between' }, h('strong', { class: 'wb-break-word min-width-0', text: rule.repo }), h('button', { type: 'button', class: 'btn btn-sm ml-2', 'data-rule-edit': '', onclick: () => selectRule(rule) }, `Edit ${rule.repo}`)),
          h('div', { class: 'f6 mt-2' }, rulesList(h, rule, catalog)), h('code', { class: 'f6 color-fg-muted', text: `Rule ${rule.id}` }))) : h('p', { class: 'Box-row mb-0 color-fg-muted' }, 'No rules. Every request requires individual approval, apart from the reads you allow in ', h('a', { href: '#/settings', text: 'Settings' }), '.')),
      h('section', { class: 'Box p-3', 'aria-label': 'Automatic approval rule editor' },
        h('h2', { class: 'h3 mb-3', text: 'Add or edit a rule' }), h('label', { for: 'automatic-repo', class: 'd-block text-bold mb-2', text: 'Exact repository' }), repoInput,
        h('p', { class: 'f6 color-fg-muted mt-2', text: 'owner/repository, or paste a GitHub link. Wildcards are not supported.' }),
        replaces, editor.element, h('div', { class: 'gg-rule-save' }, summary, saveReason, saveButton, removeButton))));
    feedback();
  }

  void load();
  return {
    hasUnsavedChanges() { return !!catalog && (fingerprint() !== baseline || editor.editorDirty()); },
    suspendSession() { suspended = true; feedback(); },
    restoreSession() { if (disposed) return false; suspended = false; if (!catalog) void load(); else { render(); setHeaderStatus(''); } return true; },
    dispose() { disposed = true; generation++; },
  };
}
