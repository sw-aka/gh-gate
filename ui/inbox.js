import { repoForkIdentity } from './repo-fork.js';
import { repoSyncDestination } from './repo-sync.js';
import { focusDecision } from './decision.js';
import { nameDisplay, hasHiddenText, HIDDEN_NAME_PATTERN, markedText, prHeadRef } from './names.js';
// Inbox presentation only. Claimed directory/command context is never an identity or a grant.
// Keep this separate from operation forms and their saved-draft approval contract.
const STORAGE_KEY = 'gh-gate-inbox-v1';
const DEFAULTS = { search: '', status: '', operation: '', repo: '', directory: '', command: '', grouping: 'directory' };
const LIMITS = { search: 256, status: 32, operation: 64, repo: 256, directory: 1024, command: 384, grouping: 16 };
const GROUPINGS = ['none', 'directory', 'command'];
const VIEWS_KEY = 'gh-gate-inbox-views-v1';
const VIEW_LIMIT = 20, VIEW_NAME_LIMIT = 48, VIEWS_STORAGE_LIMIT = 256 * 1024;
const VIEW_STATUSES = ['', 'pending', 'approved', 'done', 'failed', 'rejected', 'cancelled'];
const VIEW_OPERATIONS = ['', 'Issues', 'Pull requests', 'Discussions', 'Code', 'Labels', 'Milestones', 'Releases'];

// Make characters that cannot be seen visible without interpreting any agent-provided markup.
function label(value, max = 1024) {
  return typeof value === 'string' ? value.slice(0, max).replace(new RegExp(HIDDEN_NAME_PATTERN, 'gu'), (c) => { const code = c.codePointAt(0).toString(16).padStart(4, '0'); return `\\u${code.length > 4 ? `{${code}}` : code}`; }).slice(0, max) : '';
}

function context(r) {
  const directory = label(r.agent?.cwd, 1024);
  // The command family, not arbitrary argument bodies, is useful across multiple requests.
  const argv = Array.isArray(r.agent?.argv) ? r.agent.argv.slice(0, 3) : [];
  const command = argv.map((part) => label(part, 96)).filter(Boolean).join(' ').slice(0, 384);
  return { directory, command };
}

function readPreferences(fallback = DEFAULTS) {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return { ...DEFAULTS };
    if (raw.length > 8192) return { ...fallback };
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ...fallback };
    const prefs = { ...DEFAULTS };
    for (const key of Object.keys(prefs)) if (typeof data?.[key] === 'string') prefs[key] = data[key].slice(0, LIMITS[key]);
    if (!GROUPINGS.includes(prefs.grouping)) prefs.grouping = DEFAULTS.grouping;
    return prefs;
  } catch { return { ...fallback }; }
}

function viewFilters(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const filters = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (typeof raw[key] !== 'string' || raw[key].length > LIMITS[key]) return null;
    filters[key] = raw[key];
  }
  return VIEW_STATUSES.includes(filters.status) && VIEW_OPERATIONS.includes(filters.operation) && GROUPINGS.includes(filters.grouping) ? filters : null;
}

function parseViews(raw, fallback = []) {
  if (raw === null) return [];
  if (raw.length > VIEWS_STORAGE_LIMIT) return fallback;
  try {
    const data = JSON.parse(raw);
    if (data?.version !== 1 || !Array.isArray(data.views) || data.views.length > VIEW_LIMIT) return fallback;
    const views = [], ids = new Set(), names = new Set();
    for (const item of data.views) {
      const filters = viewFilters(item?.filters);
      if (!filters || typeof item?.id !== 'string' || !/^[a-f0-9]{32}$/.test(item.id) || typeof item.name !== 'string' || item.name.length > VIEW_NAME_LIMIT) continue;
      const name = label(item.name.trim(), VIEW_NAME_LIMIT), normalized = name.toLowerCase();
      if (!name || ids.has(item.id) || names.has(normalized)) continue;
      ids.add(item.id); names.add(normalized);
      views.push({ id: item.id, name, filters });
    }
    return views;
  } catch { return fallback; }
}

function readViews(fallback = []) {
  try { return parseViews(localStorage.getItem(VIEWS_KEY), fallback); } catch { return fallback; }
}

function editable(event) {
  return event.composedPath().some((node) => node instanceof Element && (
    node.matches('input, textarea, select, [role="textbox"], [role="combobox"]') ||
    (node.hasAttribute('contenteditable') && node.getAttribute('contenteditable') !== 'false')
  ));
}

// The Requests page and the request context row show only requests that still need the human or
// are executing. Resolved requests live on the History page, which pages through them on the server.
const WAITING = ['pending', 'approved'];
const HISTORY_STATUSES = [['done', 'Completed'], ['rejected', 'Rejected'], ['cancelled', 'Cancelled'], ['failed', 'Failed']];
const HISTORY_PAGE = 50;
// Requests renders at most this many rows at first and this many more per "Show more", so a queue
// of thousands stays responsive. Search, filters, counts and Previous/Next still cover every request.
const INBOX_ROW_STEP = 200;
// replaceChildren() inserts null as the text "null"; h() already skips it, this does the same.
const present = (...nodes) => nodes.filter((node) => node != null && node !== false);
const waitingOnly = (data) => (Array.isArray(data) ? data : []).filter((r) => WAITING.includes(r?.status));

export function createInbox({ h, icon, timeEl, statusFor, statusIcon, statuses, api, setHeaderStatus, errorPage, pollMs, onQueue = () => {}, offlineText = (e) => `Offline: ${e?.message}` }) {
  let prefs = readPreferences(), requests = [], selectedId = null, currentId = null;
  let queueLoaded = false, ruleRepo = '', pageContext = null, seenWaiting = new Map(), historyState = { q: '', status: '', repo: '', type: '', reads: 'asked' };
  let unsavedPreferences = {};
  let views = readViews(), selectedViewId = '', appliedViewId = '', viewMessage = '';
  let listControls = null, reviewNav = null, routeVersion = 0, help = null;
  const app = document.getElementById('app');
  const { name } = nameDisplay(h);
  const href = (r) => `#/r/${encodeURIComponent(r.id)}`;
  const repository = (r) => repoForkIdentity(r)?.destination ?? repoSyncDestination(r);
  const title = (r) => repoForkIdentity(r) ? `Fork ${repoForkIdentity(r).source} → ${repoForkIdentity(r).destination}` : r.draft?.title || r.operation?.draft?.title || r.operation?.spec.title || '(no title)';
  const operation = (r) => r.operation?.spec.group ?? 'Pull requests';

  function save(changes) {
    // Another tab may have written since our last storage event. Only this
    // interaction's fields belong to us; preserve the latest unrelated choices.
    prefs = { ...readPreferences(prefs), ...unsavedPreferences, ...changes };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
      unsavedPreferences = {};
    } catch {
      // Reads can succeed even when writes are blocked (for example, quota).
      unsavedPreferences = { ...unsavedPreferences, ...changes };
    }
  }

  function mutateViews(change) {
    try {
      // Rebase this one explicit mutation on storage, even before its event arrives.
      const latest = parseViews(localStorage.getItem(VIEWS_KEY), views);
      const next = change(latest);
      if (!next) { views = latest; return false; }
      const raw = JSON.stringify({ version: 1, views: next });
      if (raw.length > VIEWS_STORAGE_LIMIT) throw Error('view storage limit');
      localStorage.setItem(VIEWS_KEY, raw);
      views = next; viewMessage = '';
      return true;
    } catch {
      views = readViews(views);
      viewMessage = 'Could not save views in this browser. Current filters are unchanged.';
      return false;
    }
  }

  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY && event.key !== VIEWS_KEY && event.key !== null) return;
    try { if (event.storageArea && event.storageArea !== localStorage) return; } catch { return; }
    if (event.key === STORAGE_KEY || event.key === null) prefs = { ...readPreferences(prefs), ...unsavedPreferences };
    if (event.key === VIEWS_KEY || event.key === null) views = readViews(views);
    listControls?.render();
    renderReviewNav();
  });

  function shownRequests() {
    const q = prefs.search.toLowerCase();
    const shown = requests.filter((r) => {
      const c = context(r);
      return (!prefs.status || r.status === prefs.status) && (!prefs.operation || operation(r) === prefs.operation) &&
        (!prefs.repo || repository(r) === prefs.repo) && (!prefs.directory || c.directory === prefs.directory) &&
        (!prefs.command || c.command === prefs.command) &&
        `${repository(r)} ${r.repo} ${r.type} ${r.id} ${title(r)} ${r.operation?.target ?? prHeadRef(r) ?? ''} ${c.directory} ${c.command}`.toLowerCase().includes(q);
    });
    const priority = (r) => r.status === 'pending' ? 0 : r.status === 'approved' ? 1 : 2;
    shown.sort((a, b) => priority(a) - priority(b));
    if (prefs.grouping === 'none') return shown;
    // Stable insertion order keeps the group with the earliest pending request first.
    const groups = new Map();
    for (const r of shown) {
      const key = context(r)[prefs.grouping];
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    return [...groups.values()].flat();
  }

  function helpButton() {
    return h('button', { type: 'button', class: 'gg-pill', onclick: openHelp, 'data-review-action': 'help', 'aria-haspopup': 'dialog', 'aria-keyshortcuts': 'Shift+/' }, 'Keyboard shortcuts');
  }

  function closeHelp() {
    if (!help) return;
    const { overlay, previous } = help;
    help = null; overlay.remove();
    (previous?.isConnected ? previous : app).focus();
  }

  function openHelp() {
    if (help) return;
    const previous = document.activeElement;
    const close = h('button', { type: 'button', class: 'btn btn-sm', onclick: closeHelp }, 'Close shortcuts');
    const shortcuts = [
      ['j / ↓', 'Focus the next inbox request'], ['k / ↑', 'Focus the previous inbox request'],
      ['Enter', 'Open the focused request'], ['/', 'Focus inbox search'],
      ['[ / ]', 'Open the previous / next waiting request'], ['u', 'Return to Requests'],
      ['d', 'Move to the decision bar of a request'],
      ['?', 'Show keyboard shortcuts'], ['Escape', 'Close this panel'],
    ];
    const overlay = h('div', { class: 'gg-shortcut-backdrop', onclick: (e) => { if (e.target === overlay) closeHelp(); } },
      h('section', { class: 'Box gg-shortcut-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'gg-shortcut-title', 'aria-describedby': 'gg-shortcut-note' },
        h('div', { class: 'Box-header gg-inbox-toolbar' }, h('h2', { id: 'gg-shortcut-title', class: 'f4 flex-auto', text: 'Keyboard shortcuts' }), close),
        h('div', { class: 'Box-body' }, h('dl', { class: 'gg-shortcut-list' }, shortcuts.map(([key, text]) => [h('dt', null, h('kbd', { text: key })), h('dd', { text })])),
          h('p', { id: 'gg-shortcut-note', class: 'f6 color-fg-muted mt-3 mb-0', text: 'Shortcuts pause while typing or using a form control. Approval and rejection always require the review controls.' }))));
    document.body.append(overlay); help = { overlay, previous, close }; close.focus();
  }

  document.addEventListener('keydown', (e) => {
    if (help) {
      if (e.key === 'Escape') { e.preventDefault(); closeHelp(); }
      else if (e.key === 'Tab') { e.preventDefault(); help.close.focus(); }
      // A modal also excludes navigation when a synthetic event targets the page behind it.
      return;
    }
    if (e.defaultPrevented || e.isComposing || e.repeat || e.ctrlKey || e.metaKey || editable(e)) return;
    // Some layouts type these with Option or Shift, so only the character counts.
    const typed = ['[', ']', '/'].includes(e.key);
    if (e.altKey && !typed) return;
    if (e.key === '?') { e.preventDefault(); openHelp(); return; }
    if (e.shiftKey && !typed) return;
    if (currentId) {
      // Only focus moves: no key approves or rejects.
      if (e.key === 'd') { if (focusDecision(app)) e.preventDefault(); return; }
      const action = e.key === '[' ? 'previous' : e.key === ']' ? 'next' : e.key === 'u' ? 'inbox' : null;
      const link = action && reviewNav?.querySelector(`[data-review-action="${action}"][href]`);
      if (link) { e.preventDefault(); link.click(); }
      return;
    }
    if (!listControls) return;
    if (e.key === '/') { e.preventDefault(); listControls.search.focus(); return; }
    // Buttons, links outside the request list, and expanded menus retain native behavior.
    if (e.target.closest?.('button, summary, a:not([data-request-row-link]), [role="dialog"]')) return;
    const links = [...app.querySelectorAll('[data-request-link]')];
    if (!links.length) return;
    const focused = links.findIndex((link) => link.dataset.requestLink === document.activeElement?.dataset?.requestRowLink);
    const index = focused >= 0 ? focused : links.findIndex((link) => link.dataset.requestLink === selectedId);
    const delta = ['j', 'ArrowDown'].includes(e.key) ? 1 : ['k', 'ArrowUp'].includes(e.key) ? -1 : 0;
    if (delta) {
      e.preventDefault();
      const next = Math.max(0, Math.min(links.length - 1, index < 0 ? (delta > 0 ? 0 : links.length - 1) : index + delta));
      links[next].focus(); links[next].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && focused >= 0) { e.preventDefault(); links[focused].click(); }
  });

  const filtersActive = () => Object.keys(DEFAULTS).some((key) => key !== 'grouping' && prefs[key]);
  const operationName = (r) => r.operation?.spec.title ?? (r.draft?.draft ? 'Create draft pull request' : 'Create pull request');
  const repoPattern = /^[\w.-]+\/[\w.-]+$/;
  let queueTimer = null, lastNavKey = '', lastOrder = [], queueAt = 0;
  const seenPending = new Set();

  function setQueue(data) {
    requests = waitingOnly(data); queueLoaded = true; queueAt = Date.now();
    for (const r of requests) if (r.status === 'pending') seenPending.add(r.id);
    onQueue(requests);
  }

  // What this request is, from the review view once it has loaded, else from its queue summary.
  function describeCurrent() {
    if (pageContext) return pageContext;
    const r = requests.find((x) => x.id === currentId);
    if (!r) return null;
    const fork = repoForkIdentity(r);
    return { operation: operationName(r), repo: fork ? '' : repository(r), fork };
  }

  function repoNodes(what) {
    if (what.fork) return [name(what.fork.source), ' → ', name(what.fork.destination)];
    if (!what.repo) return [];
    return repoPattern.test(what.repo)
      ? [h('a', { class: 'Link--muted', href: `https://github.com/${what.repo}`, target: '_blank', rel: 'noopener noreferrer', title: 'Open the repository on GitHub', text: what.repo })]
      : [name(what.repo)];
  }

  function renderReviewNav() {
    if (!reviewNav) return;
    const shown = shownRequests(), index = shown.findIndex((r) => r.id === currentId);
    const inQueue = requests.find((r) => r.id === currentId);
    if (index >= 0) lastOrder = shown.map((r) => r.id);
    // A request the human saw waiting that is no longer pending has just been decided.
    const decided = queueLoaded && seenPending.has(currentId) && inQueue?.status !== 'pending';
    const resolved = queueLoaded && !inQueue && !seenPending.has(currentId);
    const pendingIds = new Set(requests.filter((r) => r.status === 'pending' && r.id !== currentId).map((r) => r.id));
    const after = lastOrder.slice(lastOrder.indexOf(currentId) + 1).find((id) => pendingIds.has(id));
    const nextWaiting = decided ? requests.find((r) => r.id === after) ?? shown.find((r) => pendingIds.has(r.id)) ?? requests.find((r) => pendingIds.has(r.id)) : null;
    const what = describeCurrent();
    const key = JSON.stringify([currentId, ruleRepo, what, shown.map((r) => [r.id, r.status, title(r)]), index, decided, resolved, nextWaiting?.id, inQueue?.status, queueLoaded, filtersActive()]);
    if (key === lastNavKey) return;
    lastNavKey = key;
    const activeAction = reviewNav.contains(document.activeElement) ? document.activeElement.dataset?.reviewAction : null;
    const helpFromNav = help && reviewNav.contains(help.previous);
    // The arrows are decoration. The request a link opens is in its tooltip and, for screen readers, in hidden text.
    const arrow = (text) => h('span', { 'aria-hidden': 'true', text });
    const link = (request, action, text, glyph) => request
      ? h('a', { class: 'gg-pill', href: href(request), 'data-review-action': action, title: markedText(String(title(request)).slice(0, 160)), 'aria-keyshortcuts': action === 'previous' ? '[' : ']' }, glyph === 'left' ? arrow('‹ ') : null, text, glyph === 'right' ? arrow(' ›') : null,
        h('span', { class: 'gg-visually-hidden', text: `: ${markedText(String(title(request)).slice(0, 160))}` }))
      : h('span', { class: 'gg-pill', role: 'link', 'aria-disabled': 'true' }, glyph === 'left' ? arrow('‹ ') : null, text, glyph === 'right' ? arrow(' ›') : null);
    const position = !queueLoaded ? '' : index >= 0 ? `${index + 1} of ${shown.length} waiting${filtersActive() ? ' (filtered)' : ''}`
      : inQueue ? 'This request is outside the current inbox filters.' : decided ? 'No longer waiting' : 'Resolved: not in the waiting queue';
    const copyState = h('span', { class: 'gg-visually-hidden', role: 'status' });
    const copy = h('button', { type: 'button', class: 'gg-copy-id', 'data-review-action': 'copy-id', title: 'Copy request ID', 'aria-label': `Copy request ID ${label(currentId, 64)}`, onclick: async () => {
      try { await navigator.clipboard.writeText(currentId); copyState.textContent = 'Request ID copied'; copy.lastChild.textContent = 'Copied'; }
      catch { copyState.textContent = 'Could not copy the request ID'; }
      setTimeout(() => { if (copy.isConnected) copy.lastChild.textContent = label(currentId, 64); }, 1500);
    } }, icon('copy', 'octicon-muted', 12), h('span', { text: label(currentId, 64) }));
    reviewNav.replaceChildren(...present(
      h('a', { class: 'gg-context-back', href: resolved ? '#/history' : '#/', 'data-review-action': 'inbox', 'aria-keyshortcuts': 'u' }, icon('arrow-left', 'octicon-muted'), resolved ? 'History' : 'Requests'),
      h('div', { class: 'gg-context-what' },
        what ? h('span', { class: 'gg-context-operation', text: what.operation }) : null,
        what && (what.repo || what.fork) ? h('span', { class: 'gg-context-repo' }, 'in ', ...repoNodes(what)) : null,
        h('span', { class: 'gg-context-position', role: 'status', text: position }), copy, copyState),
      h('div', { class: 'gg-context-actions' },
        // Every request page leads to the rules of its repository, preselected.
        ruleRepo ? h('a', { class: 'gg-pill gg-rules-link', href: `#/settings/automatic-approvals?repo=${encodeURIComponent(ruleRepo)}`, 'data-rules-link': '', 'data-review-action': 'rules' }, `Automatic approvals for ${ruleRepo}`) : null,
        // A resolved request has no place in the waiting queue, so it has no Previous/Next.
        resolved ? null : link(index > 0 ? shown[index - 1] : null, 'previous', 'Previous', 'left'),
        resolved ? null : link(index >= 0 ? shown[index + 1] : null, 'next', 'Next', 'right'), helpButton()),
      decided ? h('div', { class: 'gg-context-done', 'data-review-decided': '' },
        h('strong', { text: inQueue?.status === 'approved' ? 'Approved.' : 'This request is finished.' }),
        nextWaiting
          ? [h('span', { class: 'color-fg-muted', text: `${pendingIds.size} more waiting.` }),
            h('a', { class: 'gg-pill is-primary', href: href(nextWaiting), 'data-review-action': 'next-waiting', title: markedText(String(title(nextWaiting)).slice(0, 160)) }, 'Open next waiting request', arrow(' ›'),
              h('span', { class: 'gg-visually-hidden', text: `: ${markedText(String(title(nextWaiting)).slice(0, 160))}` }))]
          : [h('span', { class: 'color-fg-muted', text: 'Nothing else is waiting.' }), h('a', { class: 'gg-pill', href: '#/', 'data-review-action': 'all-done' }, 'Back to Requests')]) : null));
    if (helpFromNav) help.previous = reviewNav.querySelector('[data-review-action="help"]');
    if (activeAction) (reviewNav.querySelector(`[data-review-action="${activeAction}"]:not([aria-disabled="true"])`) ?? app).focus({ preventScroll: true });
  }

  /** Called by a review view once its request is loaded; never read from agent text as markup. */
  function setContext(details) {
    if (!currentId) return;
    pageContext = details ? { operation: String(details.operation ?? ''), repo: details.fork ? '' : String(details.repo ?? ''), fork: details.fork ?? null } : null;
    renderReviewNav();
  }

  /** The repository whose automatic approval rules apply to the request shown: always the request's own. */
  function setRuleRepo(repo) {
    if (!currentId) return;
    ruleRepo = repoPattern.test(repo ?? '') ? String(repo).toLowerCase() : '';
    renderReviewNav();
  }

  function loadQueue(version, poll) {
    clearTimeout(queueTimer);
    // Read-only list of waiting requests: the queue position, Previous/Next and the nav count.
    api('GET', '/api/inbox').then((data) => {
      if (version !== routeVersion) return;
      if (queueNotice) { queueNotice = false; setHeaderStatus(''); }
      setQueue(data); renderReviewNav();
    }).catch((e) => {
      // A request page owns its session and offline errors. History and Settings do not poll on
      // their own, so without this a stopped daemon or a lost session would go unnoticed there.
      if (version !== routeVersion || !queuePolling) return;
      queueNotice = true;
      setHeaderStatus(e?.status === 401 ? 'Session expired: run gh-gate open to sign in again' : offlineText(e), true);
    }).finally(() => {
      if (poll && version === routeVersion) queueTimer = setTimeout(() => loadQueue(version, poll), pollMs);
    });
  }

  /** Reload the queue now, for example right after a decision on the current request. */
  function refreshQueue() { if (currentId || queuePolling) loadQueue(routeVersion, true); }
  let queuePolling = false, queueNotice = false;

  function enterRoute(id, { pollQueue = false } = {}) {
    prefs = { ...readPreferences(prefs), ...unsavedPreferences };
    views = readViews(views);
    routeVersion++; const version = routeVersion;
    clearTimeout(queueTimer); queuePolling = false;
    closeHelp(); reviewNav?.remove(); reviewNav = null; listControls = null;
    currentId = id; pageContext = null; ruleRepo = ''; lastNavKey = ''; lastOrder = [];
    if (id) {
      selectedId = id;
      reviewNav = h('nav', { id: 'gg-review-navigation', class: 'gg-context', 'aria-label': 'Request context' });
      app.before(reviewNav); renderReviewNav();
      // Direct links work without a prior inbox visit. This only fetches the read-only list.
      // Previous and Next reuse a queue loaded less than a poll ago instead of fetching the whole
      // queue again on every step; the poll keeps its rhythm. Decisions still reload it at once.
      const fresh = queueLoaded ? Math.max(0, pollMs - (Date.now() - queueAt)) : 0;
      if (fresh) queueTimer = setTimeout(() => loadQueue(version, true), fresh);
      else loadQueue(version, true);
    } else if (pollQueue) { queuePolling = true; loadQueue(version, true); }
    // Main is stable across asynchronous form renders; polling must not steal focus.
    app.focus({ preventScroll: true });
  }

  function row(r, { grouping = 'none', time = r.createdAt, timeLabel = '' } = {}) {
    const st = statusFor(r), op = r.operation, c = context(r);
    // Agent or GitHub names: each in its own <bdi> with hidden characters as visible markers, so a
    // right-to-left override in the head cannot visually swap it with the base.
    const hidden = [title(r), op?.target, r.object, r.objectTitle, ...(op ? [] : [prHeadRef(r), r.draft?.base])].some(hasHiddenText);
    // Context already named by the group heading is not repeated in the row.
    const claimed = [grouping === 'directory' ? '' : c.directory, grouping === 'command' ? '' : c.command].filter(Boolean).join(' · ');
    return h('li', { class: `Box-row Box-row--hover d-flex flex-items-start${r.status === 'pending' ? ' Box-row--unread' : ''}` },
      h('div', { class: 'mr-2 pt-1' }, statusIcon(r)),
      h('div', { class: 'flex-auto min-width-0' },
        h('div', { class: 'd-flex flex-wrap flex-items-center' },
          h('a', { class: 'Link--primary no-underline text-bold f4 mr-2 wb-break-word', href: href(r), 'data-request-link': r.id, 'data-request-row-link': r.id, 'data-request-link-kind': 'title', onfocus: () => { selectedId = r.id; } }, name(title(r), { free: true })),
          // Only a dangerous request says so here; its words come from the page's own risk table (src/shared/inbox.ts).
          r.danger && r.status === 'pending' ? h('span', { class: 'Label Label--danger gg-inbox-danger', text: r.danger }) : h('span', { class: `Label ${st.labelCls}`, text: st.label }),
          hidden ? h('span', { class: 'Label Label--attention ml-2 gg-inbox-hidden', text: 'Hidden Unicode characters' }) : null),
        h('div', { class: 'f6 color-fg-muted mt-1' },
          // When the request has no title of its own, the title already is the operation name.
          title(r) === op?.spec.title ? null : h('span', { class: 'text-bold mr-2 gg-inbox-operation', text: operationName(r) }),
          r.object ? h('span', { class: 'mr-2 gg-inbox-object' }, h('strong', { class: 'color-fg-default' }, name(r.object)), r.objectTitle && r.objectTitle !== title(r) ? [' ', name(r.objectTitle, { free: true })] : null)
            // Only issues, pull requests and discussions are numbered with "#"; other numbers are ids.
            : op?.target ? h('span', { class: 'mr-2' }, /^\d+$/.test(op.target) && /^(issue|pr|discussion)\./.test(r.type) ? '#' : null, name(op.target)) : !op ? h('span', { class: 'branch-name mr-2' }, name(prHeadRef(r)), ' → ', name(r.draft?.base)) : null,
          h('span', { class: 'mr-1', text: 'in' }),
          h('a', { class: 'Link--muted mr-2', href: href(r), 'data-request-row-link': r.id, 'data-request-link-kind': 'repository', onfocus: () => { selectedId = r.id; }, text: repository(r) }),
          ['repo.sync', 'repo.fork'].includes(r.type) ? h('span', { class: 'mr-2', text: `Original repository (provenance): ${r.repo}` }) : null,
          timeLabel ? h('span', { class: 'mr-1', text: timeLabel }) : null, h('span', { class: 'gg-inbox-row-time' }, timeEl(time))),
        claimed ? h('div', { class: 'f6 color-fg-muted gg-inbox-context mt-1', text: claimed }) : null),
      r.commitCount ? h('span', { class: 'f6 color-fg-muted ml-3', title: `${r.commitCount} commit${r.commitCount === 1 ? '' : 's'}` }, icon('git-commit', 'mr-1'), String(r.commitCount)) : null);
  }

  // A compact disclosure menu: native <details>, so it opens with Enter/Space and closes with Escape.
  function menu(text, panelLabel, ...content) {
    const badge = h('span', { class: 'gg-nav-count', hidden: true });
    const panel = h('div', { class: 'gg-menu-panel', role: 'group', 'aria-label': panelLabel }, ...content);
    const details = h('details', { class: 'gg-menu', onkeydown: (e) => { if (e.key === 'Escape' && details.open) { e.preventDefault(); e.stopPropagation(); details.open = false; details.querySelector('summary').focus(); } } },
      h('summary', { class: 'gg-pill', 'aria-label': panelLabel }, icon('filter', 'octicon-muted', 14), text, badge), panel);
    // The badge's count is part of the summary's name: "Filters, grouping and saved views, 2 active".
    const summary = details.querySelector('summary');
    const setCount = (n) => { badge.hidden = !n; badge.textContent = String(n); summary.setAttribute('aria-label', n ? `${panelLabel}, ${n} active` : panelLabel); };
    return { details, badge, setCount };
  }

  function listView(app) {
    let disposed = false, timer = null, last = '', firstLoad = true;
    let composing = false, rowLimit = INBOX_ROW_STEP, optionsKey = '';
    const selections = [];
    const rows = h('div', { 'data-inbox-rows': '' });
    const counts = h('div', { class: 'gg-card-head', role: 'status', 'data-inbox-counts': '' });
    // New requests still being prepared by the daemon. Only a count; it is not in the inbox yet.
    const preparingLine = h('p', { class: 'f6 color-fg-muted px-3 pt-2 mb-0', role: 'status', 'data-inbox-preparing': '' });
    let preparingCount = 0;
    function renderPreparing() {
      preparingLine.hidden = preparingCount < 1;
      preparingLine.textContent = preparingCount ? `Preparing ${preparingCount} new request${preparingCount === 1 ? '' : 's'}...` : '';
    }
    // A new search, filter or grouping shows the first rows again; polling keeps what was shown.
    const change = (key, control) => { save({ [key]: control.value.slice(0, LIMITS[key]) }); rowLimit = INBOX_ROW_STEP; render(); };
    const showMore = h('button', { type: 'button', class: 'btn', 'data-inbox-more': '', onclick: () => {
      const firstNew = rowLimit; rowLimit += INBOX_ROW_STEP; render();
      // Keyboard users continue at the first newly shown request.
      app.querySelectorAll('[data-request-link]')[firstNew]?.focus({ preventScroll: true });
    } });
    const moreRow = h('div', { class: 'gg-load-more', hidden: true }, showMore);
    const search = h('input', { type: 'search', class: 'gg-request-search', maxlength: LIMITS.search, placeholder: 'Search waiting requests, repositories, branches…', 'aria-label': 'Search requests', 'aria-keyshortcuts': '/', value: prefs.search,
      oncompositionstart: () => { composing = true; },
      oncompositionend: () => { composing = false; change('search', search); },
      oninput: (e) => { if (!composing && !e.isComposing) change('search', e.target); } });
    function select(key, aria, all, values) {
      const control = h('select', { class: 'form-select', 'aria-label': aria, onchange: (e) => change(key, e.target) });
      selections.push({ control, key, all, values });
      options(control, key, all, typeof values === 'function' ? values() : values);
      return control;
    }
    function options(control, key, all, values) {
      const entries = new Map(values.map((v) => Array.isArray(v) ? v : [v, v]));
      // Preserve a saved filter even if the corresponding request has since disappeared.
      if (prefs[key] && !entries.has(prefs[key])) entries.set(prefs[key], `${prefs[key]} (unavailable)`);
      control.replaceChildren(...(all ? [h('option', { value: '', text: all })] : []), ...[...entries].map(([value, text]) => h('option', { value, text })));
      control.value = prefs[key];
    }
    const field = (text, control) => h('label', { class: 'gg-field' }, h('span', { text }), control);
    const state = select('status', 'Filter by status', 'Waiting and executing', [['pending', 'Awaiting approval'], ['approved', 'Executing']]);
    const group = select('operation', 'Filter by operation', 'All operations', ['Issues', 'Pull requests', 'Code', 'Labels', 'Milestones', 'Releases', 'Actions', 'Discussions']);
    const repo = select('repo', 'Filter by repository', 'All repositories', () => [...new Set(requests.map((r) => repository(r)))].sort());
    const directory = select('directory', 'Filter by working directory', 'All working directories', () => [...new Set(requests.map((r) => context(r).directory))].filter(Boolean).sort());
    const command = select('command', 'Filter by command', 'All commands', () => [...new Set(requests.map((r) => context(r).command))].filter(Boolean).sort());
    const grouping = select('grouping', 'Group requests by', null, [['none', 'No grouping'], ['directory', 'Group by working directory'], ['command', 'Group by command']]);
    let viewOptions = '';
    const viewState = h('p', { class: 'f6 color-fg-muted mb-2 wb-break-word', role: 'status', 'data-inbox-view-state': '' });
    const viewFeedback = h('p', { class: 'f6 mb-0 wb-break-word', role: 'status', 'data-inbox-view-feedback': '' });
    const viewSelect = h('select', { class: 'form-select', 'aria-label': 'Saved inbox view', onchange: () => { selectedViewId = viewSelect.value; viewMessage = ''; renderViews(); } });
    const applyView = h('button', { type: 'button', class: 'btn btn-sm', onclick: () => {
      views = readViews(views);
      const view = views.find((v) => v.id === selectedViewId);
      if (view) { save(view.filters); appliedViewId = view.id; viewMessage = ''; }
      else viewMessage = 'That view is no longer available. Current filters are unchanged.';
      render();
    } }, 'Apply view');
    const updateView = h('button', { type: 'button', class: 'btn btn-sm', onclick: () => {
      const filters = viewFilters(prefs);
      if (!filters) { viewMessage = 'Choose a supported status, operation and grouping before saving a view.'; renderViews(); return; }
      if (mutateViews((latest) => {
        if (!latest.some((v) => v.id === selectedViewId)) { viewMessage = 'That view is no longer available.'; return null; }
        return latest.map((v) => v.id === selectedViewId ? { ...v, filters } : v);
      })) { appliedViewId = selectedViewId; viewMessage = 'Updated view with current filters.'; }
      renderViews();
    } }, 'Update selected view');
    const deleteView = h('button', { type: 'button', class: 'btn btn-sm', onclick: () => {
      if (mutateViews((latest) => latest.filter((v) => v.id !== selectedViewId))) {
        selectedViewId = ''; viewMessage = 'Deleted view. Current filters are unchanged.';
        viewSelect.focus();
      }
      renderViews();
    } }, 'Delete selected view');
    const viewName = h('input', { class: 'form-control', type: 'text', maxlength: VIEW_NAME_LIMIT, 'aria-label': 'New view name', placeholder: 'Name for a new view', autocomplete: 'off' });
    const createView = h('button', { type: 'submit', class: 'btn btn-sm' }, 'Save new view');
    const viewForm = h('form', { class: 'gg-inbox-toolbar mt-2', onsubmit: (event) => {
      event.preventDefault();
      const rawName = viewName.value.trim(), filters = viewFilters(prefs);
      if (!rawName || rawName.length > VIEW_NAME_LIMIT || !filters) {
        viewMessage = `Enter a name of 1-${VIEW_NAME_LIMIT} characters and choose supported filters.`; renderViews(); return;
      }
      const name = label(rawName, VIEW_NAME_LIMIT);
      const id = [...crypto.getRandomValues(new Uint8Array(16))].map((v) => v.toString(16).padStart(2, '0')).join('');
      if (mutateViews((latest) => {
        if (latest.length >= VIEW_LIMIT) { viewMessage = `You can save up to ${VIEW_LIMIT} views. Delete a view first.`; return null; }
        if (latest.some((v) => v.name.toLowerCase() === name.toLowerCase())) { viewMessage = 'A view with that name already exists. Choose another name or update the selected view.'; return null; }
        return [...latest, { id, name, filters }];
      })) {
        selectedViewId = appliedViewId = id; viewName.value = ''; viewMessage = 'Saved view from current filters.';
      }
      renderViews();
    } }, viewName, createView);
    const viewControls = h('div', { role: 'group', 'aria-label': 'Saved inbox views' },
      h('div', { class: 'gg-field' }, h('span', { text: 'Saved views' }), h('div', { class: 'gg-inbox-toolbar' }, viewSelect, applyView)), viewState,
      h('details', null, h('summary', { class: 'f6', text: 'Manage saved views' }),
        h('div', { class: 'gg-inbox-toolbar mt-2' }, updateView, deleteView), viewForm), viewFeedback);

    function renderViews() {
      if (!views.some((v) => v.id === selectedViewId)) selectedViewId = '';
      const signature = JSON.stringify(views.map((v) => [v.id, v.name]));
      if (signature !== viewOptions) {
        viewOptions = signature;
        viewSelect.replaceChildren(h('option', { value: '', text: views.length ? 'Choose a saved view' : 'No saved views yet' }), ...views.map((v) => h('option', { value: v.id, text: v.name })));
      }
      viewSelect.value = selectedViewId;
      applyView.disabled = updateView.disabled = deleteView.disabled = !selectedViewId;
      const applied = views.find((v) => v.id === appliedViewId);
      viewState.textContent = applied
        ? `${JSON.stringify(applied.filters) === JSON.stringify(prefs) ? 'Applied view' : 'Filters differ from applied view'}: ${applied.name}`
        : appliedViewId ? 'Applied view was deleted. Current filters are unchanged.' : 'Choose a view, then apply it. Current filters are remembered separately.';
      viewFeedback.textContent = viewMessage;
    }
    const reset = h('button', { type: 'button', class: 'gg-pill', onclick: () => {
      const { grouping: _grouping, ...filters } = DEFAULTS;
      save(filters);
      render(); search.focus();
    } }, 'Clear filters');
    const filterMenu = menu('Filters', 'Filters, grouping and saved views',
      field('Status', state), field('Operation', group), field('Repository', repo),
      field('Working directory', directory), field('Command', command),
      h('p', { class: 'f6 color-fg-muted mb-2', text: 'Directory and command are unverified agent context: the agent claims them, gh-gate does not check them.' }),
      field('Grouping', grouping), h('hr'), viewControls);
    const chips = h('div', { class: 'gg-active-filters', 'data-inbox-active-filters': '' });
    const groupNote = h('span', { class: 'f6 color-fg-muted' });
    app.replaceChildren(h('div', { class: 'gg-chrome' },
      h('div', { class: 'gg-chrome-head' },
        h('div', null, h('h1', { class: 'gg-chrome-title', text: 'Requests' }),
          h('p', { class: 'gg-chrome-sub', text: 'What your agents are waiting for. Open a request to review exactly what will happen on GitHub, then approve or reject it.' }))),
      h('div', { class: 'gg-toolbar' }, h('div', { class: 'gg-search' }, search), filterMenu.details, helpButton()),
      chips,
      h('div', { class: 'gg-card' }, counts, preparingLine, rows, moreRow)));
    renderPreparing();
    listControls = { search, render };

    function renderChips() {
      const names = { status: 'Status', operation: 'Operation', repo: 'Repository', directory: 'Directory', command: 'Command', search: 'Search' };
      const active = Object.keys(names).filter((key) => prefs[key]);
      filterMenu.setCount(active.filter((key) => key !== 'search').length);
      chips.hidden = !active.length;
      const statusText = { pending: 'Awaiting approval', approved: 'Executing' };
      chips.replaceChildren(h('span', { text: 'Showing only:' }),
        ...active.map((key) => h('span', { class: 'gg-chip', text: `${names[key]}: ${key === 'status' ? statusText[prefs.status] ?? prefs.status : prefs[key]}` })), reset);
      reset.disabled = !active.length;
    }

    function render() {
      if (disposed) return;
      const focusedId = document.activeElement?.dataset?.requestRowLink;
      const focusedKind = document.activeElement?.dataset?.requestLinkKind;
      renderViews();
      // Keep controls in sync with merged/storage-event preferences, including
      // selections whose requests disappeared. Do not interrupt an IME draft.
      if (!composing && search.value !== prefs.search) search.value = prefs.search;
      // The filter menus only change when the requests' repositories or context, or a saved filter, change.
      const menuValues = selections.map(({ values }) => typeof values === 'function' ? values() : values);
      const menuKey = JSON.stringify([menuValues, selections.map(({ key }) => prefs[key])]);
      if (menuKey !== optionsKey) {
        optionsKey = menuKey;
        selections.forEach(({ control, key, all }, i) => options(control, key, all, menuValues[i]));
      }
      renderChips();
      const pending = requests.filter((r) => r.status === 'pending').length, executing = requests.length - pending;
      document.title = `${pending ? `(${pending}) ` : ''}Requests · gh-gate`;
      const shown = shownRequests();
      // Returning from a request further down the list: show enough rows to focus it again.
      if (firstLoad && selectedId) {
        const at = shown.findIndex((r) => r.id === selectedId);
        if (at >= rowLimit) rowLimit = Math.ceil((at + 1) / INBOX_ROW_STEP) * INBOX_ROW_STEP;
      }
      const visible = shown.slice(0, rowLimit);
      groupNote.textContent = prefs.grouping === 'directory' ? 'Grouped by the folder the agent reported' : prefs.grouping === 'command' ? 'Grouped by the command the agent reported' : '';
      counts.replaceChildren(...present(icon('inbox', 'octicon-muted'), h('strong', { text: queueLoaded ? `${pending} waiting for your review` : 'Loading requests...' }),
        executing ? h('span', { class: 'color-fg-muted', text: `${executing} executing` }) : null,
        filtersActive() ? h('span', { class: 'color-fg-muted', text: `${shown.length} of ${requests.length} match` }) : null,
        visible.length < shown.length ? h('span', { class: 'color-fg-muted', 'data-inbox-partial': '', text: `first ${visible.length} listed` }) : null,
        h('span', { class: 'flex-auto' }), groupNote));
      if (prefs.grouping === 'none') rows.replaceChildren(h('ul', { class: 'list-style-none' }, visible.map((r) => row(r))));
      else {
        // Group headings count the whole group, also when only its first rows are listed.
        const groups = new Map();
        for (const r of shown) {
          const key = context(r)[prefs.grouping];
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(r);
        }
        const listed = new Set(visible);
        rows.replaceChildren(...[...groups].filter(([, items]) => listed.has(items[0])).map(([key, items], i) => {
          const headingId = `gg-inbox-group-${i}`;
          return h('section', { class: 'gg-inbox-group', 'aria-labelledby': headingId },
            h('div', { class: 'gg-inbox-group-heading' }, h('h2', { id: headingId, class: 'f5', text: key || (prefs.grouping === 'directory' ? 'No working directory context' : 'No command context') }),
              h('span', { class: 'Counter', text: String(items.length) }), h('span', { class: 'f6 color-fg-muted', text: `${items.filter((r) => r.status === 'pending').length} pending` })),
            h('ul', { class: 'list-style-none', 'aria-labelledby': headingId }, items.filter((r) => listed.has(r)).map((r) => row(r, { grouping: prefs.grouping }))));
        }));
      }
      const hiddenRows = shown.length - visible.length;
      moreRow.hidden = hiddenRows < 1;
      showMore.textContent = `Show ${Math.min(INBOX_ROW_STEP, hiddenRows)} more (${hiddenRows} not listed yet)`;
      if (!shown.length) {
        rows.replaceChildren(!queueLoaded ? h('p', { class: 'gg-empty color-fg-muted', text: 'Loading requests...' }) : requests.length
          ? h('div', { class: 'gg-empty' }, h('h2', { text: 'No matching requests' }), h('p', { text: 'No waiting request matches your search and filters. Clear the filters to see all of them.' }))
          : h('div', { class: 'gg-empty', 'data-inbox-empty': '' }, h('span', { class: 'gg-empty-mark', 'aria-hidden': 'true' }), h('h2', { text: 'Nothing is waiting for you' }),
            h('p', null, 'Requests appear here when an agent asks gh-gate to change something on GitHub. Finished requests are in ', h('a', { href: '#/history', text: 'History' }), '.')));
      }
      // Only restore a row that owned focus. Searches and selects keep their caret/focus.
      if (focusedId) {
        const link = [...rows.querySelectorAll('[data-request-row-link]')].find((el) => el.dataset.requestRowLink === focusedId && el.dataset.requestLinkKind === focusedKind);
        (link ?? search).focus({ preventScroll: true });
      }
    }

    // Preparation often takes only a second or two, so the count has its own faster poll. When it
    // drops, a request has just been saved (or failed): reload the list now so the line and the new
    // row do not leave a gap.
    let prepTimer = null, loading = false, reloadPending = false;
    async function pollPreparing() {
      try {
        const prep = await api('GET', '/api/inbox/preparing'); if (disposed) return;
        const count = Number.isSafeInteger(prep?.preparing) ? Math.max(0, prep.preparing) : 0;
        if (count !== preparingCount) {
          const dropped = count < preparingCount;
          preparingCount = count; renderPreparing();
          if (dropped) { if (loading) reloadPending = true; else { clearTimeout(timer); load(); } }
        }
      } catch (e) { if (e?.status === 401) return; /* the list poll reports other failures */ }
      if (!disposed) prepTimer = setTimeout(pollPreparing, Math.min(pollMs, 1000));
    }

    async function load() {
      if (loading) return;
      loading = true; reloadPending = false;
      try {
        const data = await api('GET', '/api/inbox'); if (disposed) return;
        setHeaderStatus('');
        const serialized = JSON.stringify(data);
        if (serialized !== last) {
          last = serialized; setQueue(data);
          render();
        }
        rows.setAttribute('data-inbox-loaded', '');
        if (firstLoad && selectedId && document.activeElement === app) {
          [...app.querySelectorAll('[data-request-link]')].find((link) => link.dataset.requestLink === selectedId)?.focus({ preventScroll: true });
        }
        firstLoad = false;
      } catch (e) { if (!disposed) { if (e.status === 401) { setHeaderStatus(''); return errorPage(app, e); } setHeaderStatus(offlineText(e), true); } }
      loading = false;
      if (!disposed) { clearTimeout(timer); timer = setTimeout(load, reloadPending ? 0 : pollMs); }
    }
    render(); load(); pollPreparing();
    return { dispose() { disposed = true; clearTimeout(timer); clearTimeout(prepTimer); listControls = null; } };
  }

  /** Retention wording shared by History and Settings. */
  function retentionText(days) {
    if (days === null) return 'Resolved requests are kept until you change this setting.';
    if (!Number.isSafeInteger(days) || days < 1) return '';
    return `Resolved requests are deleted after ${days === 365 ? '1 year' : `${days} day${days === 1 ? '' : 's'}`}.`;
  }

  function dayLabel(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return 'Unknown date';
    const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((start(new Date()) - start(d)) / 86400000);
    if (days === 0) return 'Today';
    if (days === 1) return 'Yesterday';
    return d.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  }

  // Resolved requests, paged and filtered by the daemon. Filters last for this tab's session.
  function historyView(app) {
    let disposed = false, generation = 0, items = [], next = null, total = null, matching = null, loading = false, failed = '';
    let facets = { repos: [], types: [], statuses: {} }, retention, composing = false, searchTimer = null;
    // Resolved requests do not change: Load more appends the new rows to the list that is already
    // shown, and the list is only rebuilt when the items or the failure change, not for the button.
    let listed = null, shownList = null, shownDay = null;
    const rows = h('div', { 'data-history-rows': '' });
    const counts = h('div', { class: 'gg-card-head', role: 'status', 'data-history-counts': '' });
    const more = h('button', { type: 'button', class: 'btn', 'data-history-more': '', onclick: () => load(true) }, 'Load more');
    const moreRow = h('div', { class: 'gg-load-more' }, more);
    const retentionLine = h('p', { class: 'gg-retention mb-0 mt-1', 'data-history-retention': '' });
    const search = h('input', { type: 'search', maxlength: LIMITS.search, placeholder: 'Search history: titles, repositories, request IDs…', 'aria-label': 'Search history', 'aria-keyshortcuts': '/', value: historyState.q,
      oncompositionstart: () => { composing = true; },
      oncompositionend: () => { composing = false; queueSearch(); },
      oninput: (e) => { if (!composing && !e.isComposing) queueSearch(); } });
    function queueSearch() {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { historyState.q = search.value.slice(0, LIMITS.search); load(false); }, 250);
    }
    const control = (key, aria, all) => h('select', { class: 'form-select', 'aria-label': aria, onchange: (e) => { historyState[key] = e.target.value; load(false); } }, h('option', { value: '', text: all }));
    const status = control('status', 'Filter history by status', 'All outcomes');
    const repo = control('repo', 'Filter history by repository', 'All repositories');
    const type = control('type', 'Filter history by operation', 'All operations');
    const clear = h('button', { type: 'button', class: 'gg-pill', onclick: () => { historyState = { q: '', status: '', repo: '', type: '', reads: 'asked' }; search.value = ''; load(false); search.focus(); } }, 'Clear filters');
    const filterMenu = menu('Filters', 'History filters',
      h('label', { class: 'gg-field' }, h('span', { text: 'Outcome' }), status),
      h('label', { class: 'gg-field' }, h('span', { text: 'Repository' }), repo),
      h('label', { class: 'gg-field' }, h('span', { text: 'Operation' }), type));
    // Reads nobody was asked about can be many: they are one click away, never mixed in unasked.
    let automatic = 0;
    const readsLine = h('p', { class: 'gg-retention mb-0 mt-1', 'data-history-reads': '', hidden: true });
    function renderReads() {
      const hidden = historyState.reads === 'asked';
      readsLine.hidden = hidden && !automatic;
      readsLine.replaceChildren(hidden ? `${automatic} read${automatic === 1 ? '' : 's'} that needed no question ${automatic === 1 ? 'is' : 'are'} not listed here. ` : 'Listing only reads that needed no question. ',
        h('button', { type: 'button', class: 'btn-link', 'data-history-reads-toggle': '', onclick: () => { historyState.reads = hidden ? 'automatic' : 'asked'; load(false).then(() => readsLine.querySelector('button')?.focus()); } }, hidden ? 'Show them' : 'Show the other requests'));
    }
    const chips = h('div', { class: 'gg-active-filters' });
    app.replaceChildren(h('div', { class: 'gg-chrome' },
      h('div', { class: 'gg-chrome-head' },
        h('div', null, h('h1', { class: 'gg-chrome-title', text: 'History' }),
          h('p', { class: 'gg-chrome-sub', text: 'Requests that are finished: completed, rejected, cancelled or failed. Newest first.' }), retentionLine, readsLine)),
      h('div', { class: 'gg-toolbar' }, h('div', { class: 'gg-search' }, search), filterMenu.details),
      chips,
      h('div', { class: 'gg-card' }, counts, rows, moreRow)));
    listControls = { search, render: () => {} };

    function fill(select, values, current) {
      const entries = new Map(values);
      if (current && !entries.has(current)) entries.set(current, `${current} (unavailable)`);
      select.replaceChildren(select.firstChild, ...[...entries].map(([value, text]) => h('option', { value, text })));
      select.value = current;
    }

    function renderControls() {
      const n = (key) => Number.isSafeInteger(facets.statuses?.[key]) ? ` (${facets.statuses[key]})` : '';
      fill(status, HISTORY_STATUSES.map(([value, text]) => [value, `${text}${n(value)}`]), historyState.status);
      fill(repo, facets.repos.map((value) => [value, label(value, 256)]), historyState.repo);
      fill(type, facets.types.map((value) => [value, label(value, 64)]), historyState.type);
      const active = [['status', 'Outcome'], ['repo', 'Repository'], ['type', 'Operation'], ['q', 'Search']].filter(([key]) => historyState[key]);
      const menuCount = active.filter(([key]) => key !== 'q').length;
      filterMenu.setCount(menuCount);
      chips.hidden = !active.length;
      chips.replaceChildren(h('span', { text: 'Showing only:' }), ...active.map(([key, text]) => h('span', { class: 'gg-chip', text: `${text}: ${key === 'status' ? HISTORY_STATUSES.find(([v]) => v === historyState.status)?.[1] ?? label(historyState.status, 32) : label(historyState[key], 256)}` })), clear);
      if (retention !== undefined) {
        const text = retentionText(retention);
        retentionLine.replaceChildren(...(text ? [text, ' ', h('a', { href: '#/settings', 'data-history-retention-change': '', text: 'Change' })] : []));
      }
    }

    function render() {
      if (disposed) return;
      renderControls(); renderReads();
      moreRow.hidden = !next;
      more.disabled = loading;
      more.textContent = loading && items.length ? 'Loading...' : `Load ${HISTORY_PAGE} more`;
      const filtered = ['q', 'status', 'repo', 'type'].some((key) => historyState[key]);
      counts.replaceChildren(...present(icon('history', 'octicon-muted'),
        total === null ? h('span', { class: 'color-fg-muted', text: failed ? 'History could not be loaded' : 'Loading history...' })
          : h('strong', { text: filtered ? `${matching} of ${total} resolved request${total === 1 ? '' : 's'} match` : `${total} resolved request${total === 1 ? '' : 's'}` }),
        items.length && total !== null ? h('span', { class: 'color-fg-muted', text: `showing ${items.length}` }) : null));
      const listKey = [items, failed, total === null], previous = listed;
      if (previous && listKey.every((v, i) => v === previous[i])) return;
      listed = listKey;
      const appending = shownList?.isConnected && previous[1] === failed && items.length > previous[0].length && previous[0].every((r, i) => items[i] === r);
      let previousDay = appending ? shownDay : null;
      const list = [];
      for (const r of items.slice(appending ? previous[0].length : 0)) {
        const when = r.updatedAt ?? r.createdAt, day = dayLabel(when);
        // A new heading whenever the day changes, so any server order stays truthful.
        if (day !== previousDay) list.push(h('li', { class: 'gg-day-heading' }, h('h2', { text: day })));
        previousDay = day;
        list.push(row(r, { time: when, timeLabel: 'finished' }));
      }
      shownDay = previousDay;
      if (appending) { shownList.append(...list); return; }
      shownList = null;
      if (failed && !items.length) rows.replaceChildren(h('div', { class: 'gg-empty' }, h('h2', { text: 'History could not be loaded' }), h('p', { text: failed })));
      else if (!items.length && total !== null) rows.replaceChildren(h('div', { class: 'gg-empty', 'data-history-empty': '' }, h('h2', { text: filtered ? 'No matching requests' : 'No history yet' }),
        h('p', { text: filtered ? 'No resolved request matches your search and filters.' : 'Finished requests appear here.' })));
      else rows.replaceChildren(shownList = h('ul', { class: 'list-style-none' }, list));
    }

    async function load(append) {
      const version = ++generation, before = items.length;
      if (!append) { next = null; }
      loading = true; failed = ''; render();
      const params = new URLSearchParams({ limit: String(HISTORY_PAGE) });
      if (append && next) params.set('before', next);
      for (const [key, value] of Object.entries(historyState)) if (value) params.set(key, value);
      try {
        const page = await api('GET', `/api/history?${params}`);
        if (disposed || version !== generation) return;
        const valid = Array.isArray(page?.items) ? page.items.filter((r) => r && typeof r.id === 'string') : [];
        items = append ? [...items, ...valid.filter((r) => !items.some((x) => x.id === r.id))] : valid;
        next = typeof page?.next === 'string' && page.next ? page.next : null;
        total = Number.isSafeInteger(page?.total) ? page.total : items.length;
        automatic = Number.isSafeInteger(page?.automaticReads) ? page.automaticReads : 0;
        matching = Number.isSafeInteger(page?.matching) ? page.matching : items.length;
        setHeaderStatus('');
      } catch (e) {
        if (disposed || version !== generation) return;
        if (e.status === 401) { errorPage(app, e); disposed = true; return; }
        failed = e.status === 404 ? 'This gh-gate daemon does not provide History yet. Update gh-gate, then reload.' : String(e.message ?? e);
        if (!append) { items = []; total = null; }
      }
      const hadFocus = append && document.activeElement === more;
      loading = false; render();
      rows.setAttribute('data-history-loaded', '');
      // "Load more" disappears after the last page: focus moves to the first newly loaded request.
      if (hadFocus && moreRow.hidden) rows.querySelectorAll('[data-request-row-link][data-request-link-kind="title"]')[before]?.focus();
    }

    api('GET', '/api/history/facets').then((data) => {
      if (disposed) return;
      const strings = (list, max) => Array.isArray(list) ? [...new Set(list.filter((v) => typeof v === 'string' && v && v.length <= max))].sort() : [];
      facets = { repos: strings(data?.repos, 256), types: strings(data?.types, 64), statuses: data?.statuses && typeof data.statuses === 'object' ? data.statuses : {} };
      renderControls();
    }).catch(() => { /* Filters still work with the values already chosen. */ });
    api('GET', '/api/settings').then((data) => {
      if (disposed) return;
      retention = data?.historyRetentionDays === null || Number.isSafeInteger(data?.historyRetentionDays) ? data.historyRetentionDays : undefined;
      renderControls();
    }).catch(() => {});
    load(false);
    return { dispose() { disposed = true; clearTimeout(searchTimer); listControls = null; } };
  }

  return { listView, historyView, enterRoute, setContext, setRuleRepo, refreshQueue, retentionText, waitingCount: () => requests.filter((r) => r.status === 'pending').length };
}
