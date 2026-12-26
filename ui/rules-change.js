// The request page of approvals.update: an agent asks to change one repository's automatic approval
// rules. The human sees the current rules and each requested change, edits the resulting rules,
// saves that draft and approves it.
// Approving writes gh-gate's own rules only, so the page shows nothing from GitHub. The reason and
// the branch names are agent text: plain text nodes with hidden characters marked.
import { nameDisplay, markedText } from './names.js';
import { createRulesEditor, pushRuleSentence, pushRulesForceBlocker, rulesList, ruleOperationTitle } from './push-rules.js';
import { rulesDiff, rulesCovered, rulesRuleKey } from './rules-diff.js';
import { isDangerous, riskOf } from './risk.js';
import { contentKey, createApproveGuard, createRejectForm, keepFocus, shortLabel, showOutcome } from './decision.js';

const ruleProposalKey = (rule) => rulesRuleKey({ ...rule, expiresAt: null });
const ruleDraftKey = (draft) => JSON.stringify([[...draft.operations].sort(), draft.pushGrants.map((rule) => `${rule.id ?? ''} ${rulesRuleKey(rule)}`).sort()]);
const RULE_EFFECTS = { more: ['gg-change-remove', 'Label--danger', 'Allows more'], less: ['gg-change-add', 'Label--success', 'Allows less'], none: ['', 'Label--secondary', 'No change'] };

export function createRulesChangeView(app, initial, { h, api, screen, status, interval = 3000 }) {
  const { revealHidden } = nameDisplay(h);
  let req = initial, catalog = null, catalogError = '', draft, editor = null;
  // For each requested new push rule (by its place in the request), the draft rule that stands for it.
  let links = new Map(), proposedRules = [];
  let disposed = false, suspended = false, busy = false, stale = false, message = '', conflict = null, rejectOpen = false, cancelOpen = false, reason = '', timer;
  let sync = () => {};
  const guard = createApproveGuard();

  const path = (suffix) => `/api/requests/${encodeURIComponent(req.id)}${suffix ? `/${suffix}` : ''}`;
  const op = () => req.operation;
  const snapshot = () => op().snapshot;
  const pending = () => req.status === 'pending';
  const dirty = () => pending() && ruleDraftKey(draft) !== ruleDraftKey(op().draft);
  const effect = (kind) => {
    const [, label, text] = RULE_EFFECTS[kind];
    return h('span', { class: `Label ${label}`, text });
  };
  const title = (type) => ruleOperationTitle(catalog, type);
  const forceBlocker = () => pushRulesForceBlocker(draft.pushGrants, snapshot().current.pushGrants);

  // The proposal's new rules as the daemon prepared them, matched by content (expiry aside).
  function prepareProposed() {
    const unused = snapshot().proposed.pushGrants.filter((rule) => !rule.id);
    proposedRules = snapshot().proposal.allowPush.map((asked) => {
      const content = { ...asked, expiresAt: null };
      delete content.expires;
      const at = unused.findIndex((rule) => ruleProposalKey(rule) === ruleProposalKey(content));
      return at < 0 ? { rule: null, content } : { rule: unused.splice(at, 1)[0], content };
    });
  }

  /** Starts from the saved request; `keep` carries the links across a save of the same review. */
  function adopt(next, keep = null) {
    req = next;
    draft = structuredClone(op().draft);
    prepareProposed();
    links = new Map();
    if (keep) for (const [i, at] of keep) { if (draft.pushGrants[at]) links.set(i, draft.pushGrants[at]); }
    else {
      const unused = draft.pushGrants.filter((rule) => !rule.id);
      proposedRules.forEach(({ rule }, i) => {
        const at = rule ? unused.findIndex((other) => rulesRuleKey(other) === rulesRuleKey(rule)) : -1;
        if (at >= 0) links.set(i, unused.splice(at, 1)[0]);
      });
      // A reloaded page has no links for rules edited before: the draft keeps their order, so equal
      // numbers of unmatched requested and new rules stand for each other.
      const unlinked = [...proposedRules.keys()].filter((i) => proposedRules[i].rule && !links.has(i));
      if (unlinked.length === unused.length) unlinked.forEach((i, at) => links.set(i, unused[at]));
    }
    editor = null;
  }

  /** One entry per requested change: its words, effect, and how to include or leave it out. */
  function requested() {
    const { proposal, current } = snapshot();
    const ruleEffect = (rule) => !rule || current.pushGrants.some((other) => rulesCovered(rule, other)) ? 'none' : 'more';
    const operation = (type, add) => {
      const had = current.operations.includes(type);
      return {
        words: [add ? 'Run without asking: ' : 'Ask again for: ', h('strong', { text: title(type) })],
        effect: add === had ? 'none' : add ? 'more' : 'less',
        included: () => draft.operations.includes(type) === add,
        set(on) {
          const others = draft.operations.filter((other) => other !== type);
          draft.operations = on === add ? [...others, type].sort() : others;
        },
      };
    };
    return [
      ...proposal.allow.map((type) => operation(type, true)),
      ...proposal.revoke.map((type) => operation(type, false)),
      ...proposedRules.map(({ rule, content }, i) => ({
        words: ['Add push rule: ', ...pushRuleSentence(h, rule ?? content)],
        effect: ruleEffect(rule),
        fixed: !rule,
        included: () => !rule || draft.pushGrants.includes(links.get(i)),
        // What the draft holds instead of the rule as asked: approving saves this one.
        edited() {
          const mine = links.get(i);
          if (!rule || !draft.pushGrants.includes(mine) || rulesRuleKey(mine) === rulesRuleKey(rule)) return null;
          return { words: ['Add push rule: ', ...pushRuleSentence(h, mine)], effect: ruleEffect(mine),
            state: ['Your version. The agent asked for: ', ...pushRuleSentence(h, rule)] };
        },
        state: () => !rule ? 'Already allowed.' : !draft.pushGrants.includes(links.get(i)) ? 'Not included.' : '',
        set(on) {
          const linked = links.get(i);
          if (on) { const copy = structuredClone(rule); draft.pushGrants.push(copy); links.set(i, copy); }
          else { draft.pushGrants = draft.pushGrants.filter((other) => other !== linked); links.delete(i); }
        },
      })),
      ...proposal.revokePush.map((id) => {
        const old = current.pushGrants.find((rule) => rule.id === id);
        return {
          words: old ? ['Remove push rule: ', ...pushRuleSentence(h, old)] : ['Remove a push rule that no longer exists.'],
          effect: old ? 'less' : 'none',
          fixed: !old,
          included: () => !draft.pushGrants.some((rule) => rule.id === id),
          set(on) {
            draft.pushGrants = draft.pushGrants.filter((rule) => rule.id !== id);
            if (!on) draft.pushGrants.push(structuredClone(old));
          },
        };
      }),
    ];
  }

  function changeWords(change) {
    if (change.kind === 'operation') return [change.change === 'added' ? 'Run without asking: ' : 'Ask again for: ', h('strong', { text: title(change.type) })];
    if (change.change === 'added') return ['Add push rule: ', ...pushRuleSentence(h, change.after)];
    if (change.change === 'removed') return ['Remove push rule: ', ...pushRuleSentence(h, change.before)];
    return ['Change a push rule from “', ...pushRuleSentence(h, change.before), '” to “', ...pushRuleSentence(h, change.after), '”'];
  }

  function requestedTable(editable) {
    const updates = [];
    const rows = requested().map((entry, i) => {
      const id = `gg-rule-change-${i}`;
      const box = editable && !entry.fixed && entry.effect !== 'none'
        ? h('input', { type: 'checkbox', 'aria-labelledby': id, onchange: () => { entry.set(box.checked); editor?.refresh(); sync(); } }) : null;
      const words = h('span', { id }), state = h('span', { class: 'd-block f6 color-fg-muted' }), effectCell = h('td', { class: 'gg-rule-effect' });
      const row = h('tr', { 'data-change': '' },
        editable ? h('td', { class: 'gg-rule-include' }, box) : null,
        h('td', { class: 'gg-rule-text' }, words, state), effectCell);
      updates.push(() => {
        if (box) { box.checked = entry.included(); box.disabled = busy || suspended || !!editor?.isEditing(); }
        const shown = (editable && entry.edited?.()) || { words: entry.words, effect: entry.effect, state: [editable ? entry.state?.() ?? '' : ''] };
        words.replaceChildren(...shown.words);
        state.replaceChildren(...shown.state);
        effectCell.replaceChildren(effect(shown.effect));
        row.className = `gg-change ${RULE_EFFECTS[shown.effect][0]}`.trim();
        row.dataset.effect = shown.effect;
      });
      return row;
    });
    const table = h('table', { class: 'gg-review-table gg-rule-changes' },
      h('thead', null, h('tr', null, editable ? h('th', { scope: 'col', text: 'Include' }) : null, h('th', { scope: 'col', text: 'Change' }), h('th', { scope: 'col', text: 'Effect' }))),
      h('tbody', null, rows));
    return { table, update: () => { for (const update of updates) update(); } };
  }

  const panel = (label, ...children) => h('section', { class: 'Box mb-3', 'aria-label': label },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: label })), h('div', { class: 'Box-body' }, ...children));

  function outcome() {
    if (req.status === 'done') return h('div', { class: 'flash flash-success mb-3', 'data-outcome': '', text: 'Rules saved. They apply to new requests; requests already waiting still need you.' });
    if (req.status === 'approved') return h('div', { class: 'flash mb-3', role: 'status', 'data-outcome': '', text: 'Saving the rules…' });
    if (req.status === 'failed') return h('div', { class: 'flash flash-error mb-3', 'data-outcome': '' }, h('strong', { text: 'The rules were not changed.' }), h('pre', { class: 'gg-pre mt-2' }, revealHidden(req.error ?? '')));
    if (req.status === 'rejected') return h('div', { class: 'flash flash-error mb-3', 'data-outcome': '' }, h('strong', { text: 'Rejected. The rules were not changed.' }), h('pre', { class: 'gg-pre mt-2' }, revealHidden(req.rejectReason ?? '')));
    if (req.status === 'cancelled') return h('div', { class: 'flash flash-warn mb-3', 'data-outcome': '', text: 'Cancelled. The rules were not changed.' });
    return null;
  }

  function blockers() {
    return [
      editor?.isEditing() ? 'Finish or cancel the push rule you are editing.' : '',
      forceBlocker(),
      dirty() ? 'Save your changes, then approve them.' : '',
      stale ? 'Press Refresh rules and review the result.' : '',
      conflict ? 'Show the saved version first; see above.' : '',
      !catalog ? 'The list of operations is not loaded.' : '',
    ].filter(Boolean);
  }

  async function act(name, method, body) {
    if (disposed || busy || suspended || !pending()) return;
    // Places of the linked rules in the draft being saved; the daemon keeps the order.
    const places = name === 'draft' ? [...links].map(([i, rule]) => [i, draft.pushGrants.indexOf(rule)]) : null;
    busy = true; message = ''; render();
    try {
      const next = await api(method, path(name), body);
      if (disposed) return;
      stale = false; conflict = null;
      adopt(next, places);
      if (name === 'draft') message = 'Changes saved. Review the result, then approve.';
      if (name === 'refresh') message = 'Rules read again. Review the result before approving.';
    } catch (e) {
      if (disposed) return;
      if (e.status === 401) suspended = true;
      if (name === 'approve' && e.code === 'stale') stale = true;
      else if (e.code === 'edited') {
        try { conflict = await api('GET', path()); if (disposed) return; } catch { message = String(e.message); }
      }
      else message = String(e.message);
    } finally {
      if (!disposed) { busy = false; render(); if (['approve', 'reject', 'cancel'].includes(name)) showOutcome(app); }
    }
  }

  function decisionBar() {
    const save = h('button', { type: 'button', class: 'btn', onclick: () => act('draft', 'PUT', { draft: structuredClone(draft), saved: structuredClone(op().draft), revision: op().revision }) }, 'Save changes');
    // The saved draft, exactly as the daemon returned it.
    const approve = h('button', { type: 'button', id: 'gg-approve-rules', onclick: () => { if (!blockers().length) act('approve', 'POST', { draft: structuredClone(op().draft), revision: op().revision }); } }, busy ? 'Working…' : 'Approve: save rules');
    const why = screen.approveReason(approve);
    const { form: rejectForm, reason: textarea } = createRejectForm({ h, value: reason, open: rejectOpen, disabled: busy, onInput: (text) => { reason = text; },
      onReject: (text) => act('reject', 'POST', { reason: text }), onClose: () => { rejectToggle.click(); rejectToggle.focus(); } });
    const cancelConfirm = h('button', { type: 'button', class: 'btn', disabled: busy, onclick: () => act('cancel', 'POST', {}) }, 'Cancel request');
    const cancelForm = h('div', { class: 'gg-decision-form', hidden: !cancelOpen }, h('p', { class: 'f6 color-fg-muted mb-2', text: 'Withdraws this request without approving or rejecting it. The rules stay as they are.' }), cancelConfirm);
    const toggle = (label, cls, which) => h('button', { type: 'button', class: cls, disabled: busy, 'aria-expanded': String(which === 'reject' ? rejectOpen : cancelOpen), onclick: () => {
      rejectOpen = which === 'reject' && !rejectOpen; cancelOpen = which === 'cancel' && !cancelOpen;
      rejectForm.hidden = !rejectOpen; cancelForm.hidden = !cancelOpen;
      rejectToggle.setAttribute('aria-expanded', String(rejectOpen)); cancelToggle.setAttribute('aria-expanded', String(cancelOpen));
      if (rejectOpen) textarea.focus(); if (cancelOpen) cancelConfirm.focus();
    } }, label);
    const rejectToggle = toggle('Reject…', screen.rejectClass, 'reject'), cancelToggle = toggle(shortLabel(h, 'Cancel', ' request', '…'), 'btn btn-invisible', 'cancel');
    const refresh = h('button', { type: 'button', class: 'btn btn-invisible', title: 'Read the saved rules again and apply the request to them', onclick: () => act('refresh', 'POST', {}) }, shortLabel(h, 'Refresh', ' rules'));
    const state = h('span', { class: 'f6 color-fg-muted', role: 'status' });
    const element = h('section', { class: 'gg-decision', 'aria-label': 'Review decision' }, rejectForm, cancelForm,
      h('div', { class: 'gg-decision-row' },
        h('div', { class: 'gg-decision-secondary' }, rejectToggle, refresh, cancelToggle),
        h('div', { class: 'gg-decision-primary' }, state, why.element, save, approve)),
      screen.decisionHelp());
    const update = () => {
      const changed = dirty(), editing = !!editor?.isEditing(), reasons = blockers();
      save.hidden = !changed;
      save.disabled = busy || !!conflict || suspended || stale || editing || !!forceBlocker();
      approve.disabled = busy || suspended || reasons.length > 0;
      approve.className = screen.approveClass(riskOf(req.type, draft, req));
      why.update(busy ? [] : reasons);
      guard.sync(approve, contentKey(req.id, op().revision, op().draft));
      // Refresh would silently drop unsaved edits; a stale review needs it anyway and says so.
      refresh.disabled = busy || suspended || (changed && !stale);
      state.textContent = changed ? 'Unsaved changes' : '';
    };
    return { element, update };
  }

  function render() {
    if (disposed) return;
    document.title = markedText(`${op().spec.title} · ${req.repo} · gh-gate`);
    const editable = pending() && !!catalog;
    if (editable && !editor) {
      // Rows for what is allowed now, what the agent asks about and what the saved draft allows.
      const { current, proposal } = snapshot();
      const shown = new Set([...current.operations, ...proposal.allow, ...proposal.revoke, ...draft.operations]);
      editor = createRulesEditor({ h, catalog, value: draft, shown, onChange: (change) => {
        if (change.type === 'push') for (const [i, rule] of links) if (rule === change.before) { if (change.after) links.set(i, change.after); else links.delete(i); }
        sync();
      } });
    }
    editor?.setLocked(busy || suspended);
    const identity = h('p', { class: 'gg-identity', 'data-identity': '' }, 'Repository ', h('strong', { text: req.repo }));
    const noticeHost = h('div');
    const staleNotice = stale ? h('div', { class: 'flash flash-warn mb-3', role: 'alert', 'data-outcome': '', text: 'The rules of this repository changed since this request was prepared. Nothing was saved. Press Refresh rules: it reads the rules again, applies the agent’s request to them and discards your edits.' }) : null;
    const table = requestedTable(editable);
    const summary = h('div', { class: 'mb-3', 'data-rules-summary': '' });
    const before = panel(pending() ? 'Current rules' : 'Rules before this request', rulesList(h, snapshot().current, catalog));
    const asked = panel(pending() ? 'What the agent asks to change' : 'What the agent asked to change', table.table);
    const saved = req.status === 'done' ? req.result?.rules ?? op().draft : null;
    const after = pending()
      ? panel('Rules after approval', editable ? [summary, editor.element] : h('p', { class: 'color-fg-muted mb-0', text: catalogError ? '' : 'Loading the operations…' }),
        catalogError ? h('div', { class: 'flash flash-error' }, h('span', null, 'The automatic approval rules could not be read: ', revealHidden(catalogError), ' '),
          h('button', { type: 'button', class: 'btn btn-sm', onclick: () => loadCatalog() }, 'Try again')) : null)
      : saved ? panel('Saved rules', rulesList(h, saved, catalog)) : panel('Rules that were not saved', rulesList(h, op().draft, catalog));
    const why = panel('Reason written by the agent',
      h('p', { class: 'f6 color-fg-muted mb-2', text: 'The agent wrote this text. gh-gate has not checked it.' }),
      h('pre', { class: 'gg-pre gg-agent-text' }, revealHidden(snapshot().reason)));
    const details = h('details', { class: 'Box mb-3' }, h('summary', { class: 'Box-header', text: 'Agent request and audit history' }),
      h('div', { class: 'Box-body' }, h('p', { class: 'f6 color-fg-muted', text: `Request ${req.id}. Command and directory are unverified agent context.` }),
        h('pre', { class: 'gg-pre' }, revealHidden((req.agent?.argv ?? []).join(' '))), h('p', { class: 'f6 gg-mono mt-2' }, revealHidden(req.agent?.cwd ?? '')),
        h('ul', { class: 'list-style-none mt-3' }, req.log.map((entry) => h('li', { class: 'f6 mb-2' }, screen.timeAgo(entry.at), ' · ', revealHidden(entry.msg))))));
    const bar = pending() ? decisionBar() : null;
    app.replaceChildren(h('div', { class: 'gg-page', 'data-rules-change': '' },
      h('div', { class: 'Subhead gg-page-heading' }, h('h1', { class: 'Subhead-heading', text: op().spec.title }), screen.statusLine(req, status(req)), identity),
      noticeHost, staleNotice,
      snapshot().editsDiscarded && pending() ? h('div', { class: 'flash flash-warn mb-3', text: 'Refresh read the rules again and applied the agent’s request to them. The edits you had made were discarded.' }) : null,
      snapshot().leftOut?.length ? h('div', { class: 'flash flash-warn mb-3', 'data-left-out': '' }, 'The agent also asked to allow these request types, which rules no longer cover, so they were left out: ',
        snapshot().leftOut.flatMap((type, i) => [i ? ', ' : null, h('code', null, revealHidden(type))]), '. Requests of these types always need your approval.') : null,
      outcome(),
      conflict && pending() ? screen.editedElsewhere({ onLoad: () => { if (busy) return; adopt(conflict); conflict = null; render(); app.querySelector('h1')?.setAttribute('tabindex', '-1'); app.querySelector('h1')?.focus(); } }) : null,
      message ? h('div', { class: 'flash mb-3', role: 'alert', 'data-outcome': '' }, revealHidden(message)) : null,
      // Wide screens show both columns at once; narrow ones keep this order in one column.
      h('div', { class: 'gg-rules-columns' }, h('div', null, before, asked), h('div', null, why, after)),
      details, bar?.element));
    sync = () => {
      const danger = isDangerous(riskOf(req.type, draft, req));
      const text = danger ? `Approving lets more run on ${req.repo} without asking you. It changes only gh-gate’s rules; nothing is sent to GitHub.`
        : `Approving changes only gh-gate’s automatic approval rules for ${req.repo}. Nothing is sent to GitHub.`;
      // Replaced only when it changes, so the warning is not announced again on every edit.
      if (noticeHost.dataset.text !== text) {
        noticeHost.dataset.text = text;
        noticeHost.replaceChildren(...[screen.consequenceNotice(req, draft, { text })].filter(Boolean));
      }
      table.update();
      if (editable) {
        const changes = rulesDiff(snapshot().current, draft);
        summary.replaceChildren(h('h3', { class: 'h5 mb-1', text: 'Compared with now' }),
          changes.length ? h('ul', { class: 'gg-rule-list' }, changes.map((change) => h('li', null, effect(change.widens ? 'more' : 'less'), ' ', changeWords(change))))
            : h('p', { class: 'color-fg-muted mb-0', text: 'Nothing changes: the rules stay as they are.' }));
      }
      bar?.update();
    };
    sync();
  }

  async function loadCatalog() {
    catalogError = '';
    try { const result = await api('GET', '/api/automatic-approvals'); if (disposed) return; catalog = result; }
    catch (e) { if (disposed) return; catalogError = String(e.message); }
    render();
  }

  async function poll() {
    if (disposed || !['pending', 'approved'].includes(req.status)) return;
    try {
      if (!busy && !suspended) {
        const viewed = req, next = await api('GET', path());
        if (!disposed && req === viewed && !busy && !suspended
          && (next.updatedAt !== req.updatedAt || next.status !== req.status || next.operation.revision !== op().revision)) {
          const unsaved = pending() && next.status === 'pending' && (dirty() || editor?.isEditing());
          if (unsaved) { if (next.operation.revision !== op().revision && !stale) { stale = true; keepFocus(app, render); } }
          else { const ended = next.status !== req.status; adopt(next); stale = false; conflict = null; keepFocus(app, render); if (ended) showOutcome(app); }
        }
      }
    } catch (e) { if (!disposed && e.status === 401) suspended = true; }
    if (!disposed && ['pending', 'approved'].includes(req.status)) timer = setTimeout(poll, interval);
  }

  adopt(initial);
  render();
  void loadCatalog();
  timer = setTimeout(poll, interval);
  return {
    hasUnsavedChanges: () => pending() && (dirty() || !!editor?.editorDirty() || !!reason.trim()),
    suspendSession() { suspended = true; render(); },
    restoreSession() { if (disposed) return false; suspended = false; message = ''; render(); return true; },
    dispose() { disposed = true; clearTimeout(timer); },
  };
}
