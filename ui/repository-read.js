import { nameDisplay, markedText } from './names.js';
import { contentKey, createApproveGuard, createRejectForm, keepFocus, showOutcome } from './decision.js';
const refLabel = ref => ref === 'refs/heads/*' ? 'All branches' : ref === 'refs/tags/*' ? 'All tags' : ref;
const bytes = n => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GiB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MiB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${n} bytes`;

const technical = (h, ...children) => h('details', { class: 'mt-3' }, h('summary', { class: 'f6 color-fg-muted', text: 'Technical details' }), h('div', { class: 'mt-2' }, ...children));

/** What a gated git fetch (repo.fetch) asks for; sizes are only known after approval. */
function fetchDetails(h, req, pending) {
  const refs = req.operation.draft.refs ?? [], haves = req.operation.draft.haves ?? [], result = req.fetchResult;
  return [
    h('p', null, 'The agent will download the commits of these refs from ', h('strong', { text: req.repo }),
      haves.length ? ', leaving out history it already has:' : ', with their full history:'),
    h('pre', { class: 'gg-pre' }, nameDisplay(h).revealHidden(refs.map(refLabel).join('\n'))),
    // Expired results keep only the ref count; the ref list and bundle are gone.
    result ? h('p', { class: 'f6 mt-2', text: `Transferred ${result.refs?.length ?? result.refCount ?? 0} ref(s)${result.bundle ? ` in a ${bytes(result.bundle.size)} bundle` : ' with no new objects'}.${result.expired ? ' Result expired: the download window has passed.' : ''}` }) : null,
    technical(h,
      h('p', { class: 'f6', text: 'Read access only: it grants no writes. Your GitHub credential stays in the approval service.' }),
      h('p', { class: 'f6', text: `Branches update the agent's remote-tracking refs; tags update its local tags. ${haves.length
        ? `The agent reported ${haves.length} commit(s) it already has; history reachable from them is left out of the transfer.`
        : 'The agent reported no local commits, so the transfer contains the complete history of these refs.'}` }),
      result ? null : h('p', { class: 'f6', text: pending ? 'Size: unknown until approval. The gate does not use your login for this request before you decide.' : 'Size: not available.' }),
  ),
  ];
}

/** What a gated project read (project.read) asks for. Only the request fields are known before approval. */
function projectDetails(h, req) {
  const d = req.operation.draft;
  const what = { list: `the projects of ${d.owner}`, view: `project #${d.project} of ${d.owner}`, 'field-list': `the fields of project #${d.project} of ${d.owner}`,
    'item-list': d.item ? `the projects that contain ${d.item.startsWith('pr:') ? `pull request #${d.item.slice(3)}` : `issue #${d.item.slice(6)}`}` : `the items of project #${d.project} of ${d.owner}` }[d.kind] ?? 'GitHub Projects data';
  return [
    h('p', { text: `The agent will read ${what}${d.limit ? ` (up to ${d.limit})` : ''}${d.linked ? `, only those linked to ${req.repo}` : ''}${d.kind === 'list' ? d.closed ? ', open and closed ones' : ', not the closed ones' : ''}.` }),
    technical(h,
      h('pre', { class: 'gg-pre' }, nameDisplay(h).revealHidden(`kind: ${d.kind}\nowner: ${d.owner}\nproject: ${d.project ?? '-'}\nrepository: ${req.repo}\nlimit: ${d.limit}`)),
      h('p', { class: 'f6', text: 'Read access only: it grants no writes. Your GitHub credential stays in the approval service.' }),
      h('p', { class: 'f6', text: 'Item lists redact items in repositories outside the allowed list: the result keeps only their type and archive state.' }),
  ),
  ];
}

/** What "Always allow" grants, shown beside its button (not inside the technical details). */
function alwaysAllowScope(req) {
  if (jobLog(req)) return `This is an Actions job log. Logs can contain secrets that GitHub did not mask. Always allow applies to future job log reads of ${req.repo} only; it does not cover other reads or git fetches and grants no writes. Remove “Read Actions job logs through gate” from its automatic approval rule in Settings to revoke it.`;
  if (req.type === 'project.read') return `Projects belong to ${req.repo.split('/')[0]}, not to one repository: this read can show titles and fields of issues and pull requests in the owner's other repositories, also private ones. Always allow covers later project reads for ${req.repo}. Those show the names and fields of the owner's projects and the items of ${req.repo}, but leave out items of other repositories and draft items. It grants no writes. To take it back, uncheck “Read project through gate” in the repository's rule under Automatic approvals.`;
  return `Always allow covers every later read of ${req.repo}: issues, pull requests, files and CI results, and git fetch, pull and clone with the full history. Access tokens in GitHub's answers are removed, and issues and pull requests of other private repositories are left out. It also covers draft releases, the list of collaborators, and commits that exist only in a private fork of the same network. It does not cover Actions job logs or GitHub Projects, and grants no writes. To take it back, uncheck the two read operations in the repository's rule under Automatic approvals. Removing the whole rule also removes its push rules.`;
}

/** Why a read that needs no question in a public repository is asked about here. */
function whyAsked(h, req) {
  const tried = req.publicRead;
  if (tried?.outcome === 'refused') return h('p', { class: 'f6 mt-2 mb-0', 'data-why-asked': '', text: 'GitHub did not answer this without a login. It is private, it does not exist, or GitHub could not be reached.' });
  if (tried?.outcome === 'login') return h('p', { class: 'f6 mt-2 mb-0', 'data-why-asked': '', text: 'GitHub gives this only to a login, also for a public repository, so gh-gate asks you.' });
  if (tried?.outcome === 'stopped') return h('p', { class: 'f6 mt-2 mb-0', 'data-why-asked': '', text: `This is public, but gh-gate reads it without asking only up to a limit: ${tried.reason}. If you approve, it uses your login${req.type === 'repo.fetch' ? ' and has no such limit' : ': up to 100 pages, 64 MiB and 10 minutes'}.` });
  if (tried?.outcome !== 'limited') return null;
  const until = new Date(tried.until);
  return h('p', { class: 'f6 mt-2 mb-0', 'data-why-asked': '', text: `This may be public. GitHub allows 60 API reads an hour without a login, and they are used up${Number.isNaN(until.getTime()) ? '' : ` until ${until.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}, so gh-gate asks you.` });
}

/** Mirrors isJobLogRead in src/shared/repository-read.ts: log reads have their own always-allow rule. */
const jobLog = r => r.type === 'repo.read' && /^repos\/[^/?]+\/[^/?]+\/actions\/jobs\/[1-9]\d*\/logs$/.test(String(r.operation?.target ?? '').toLowerCase());

/** Read approvals deliberately load no GitHub metadata or previews before the decision. */
export function createRepositoryReadView(app, initial, { h, api, interval = 3000, screen = null, status = null, viewer = () => null, banner = () => null }) {
  let req = initial, busy = false, disposed = false, suspended = false, error = '', pollError = '', reason = '', rejectOpen = false, timer;
  const guard = createApproveGuard();
  const editable = initial.type === 'repo.read';
  const values = r => {
    const [pathname, query = ''] = r.operation.target.split('?');
    return { repo: r.repo, resource: pathname.split('/').slice(3).join('/'), query, paginate: r.operation.draft.paginate === true };
  };
  let edit = editable ? values(req) : null, dirty = false, stale = false;
  const target = () => `repos/${edit.repo}${edit.resource ? `/${edit.resource}` : ''}${edit.query ? `?${edit.query}` : ''}`;
  const path = suffix => `/api/requests/${req.id}${suffix ? `/${suffix}` : ''}`;
  async function decide(always = false, reject = false) {
    if (busy || disposed || suspended || req.status !== 'pending' || (!reject && (dirty || stale))) return;
    busy = true; error = ''; render();
    try {
      const body = reject ? { reason: reason.trim() } : { draft: req.operation.draft, revision: req.operation.revision };
      if (always && !reject) {
        const policy = await api('GET', '/api/automatic-approvals');
        if (disposed || suspended) return;
        body.alwaysRead = true; body.policyRevision = policy.revision;
      }
      const next = await api('POST', path(reject ? 'reject' : 'approve'), body);
      if (!disposed) req = next;
    } catch (e) { if (!disposed) { error = e.message; if (editable && !reject) stale = true; } }
    finally { busy = false; if (!disposed) { render(); showOutcome(app); } }
  }
  async function saveIntent() {
    if (!editable || busy || disposed || suspended || stale || !dirty || req.status !== 'pending') return;
    busy = true; error = ''; render();
    try {
      const next = await api('PUT', path('draft'), { revision: req.operation.revision, repo: edit.repo, target: target(), draft: { paginate: edit.paginate } });
      if (!disposed) { req = next; edit = values(req); dirty = false; }
    } catch (e) { if (!disposed) error = e.message; }
    finally { busy = false; if (!disposed) render(); }
  }
  async function reloadIntent() {
    if (busy || disposed || suspended) return;
    busy = true; error = ''; render();
    try {
      const next = await api('GET', path());
      if (!disposed) { req = next; edit = values(req); dirty = stale = false; }
    } catch (e) { if (!disposed) error = e.message; }
    finally { busy = false; if (!disposed) render(); }
  }
  function intentDetails(label, intent) {
    const [pathname, query = ''] = intent.path.split('?');
    return h('section', { class: 'mb-3', 'aria-label': label },
      h('h2', { class: 'f5', text: label }),
      h('pre', { class: 'gg-pre' }, nameDisplay(h).revealHidden(`Repository: ${intent.repo}\nMethod: GET\nAPI path: ${pathname}\nQuery: ${query || '(none)'}\nPagination: ${intent.paginate ? 'all remaining pages' : 'one response'}`)));
  }
  function readDetails(pending, locked) {
    const saved = { repo: req.repo, path: req.operation.target, paginate: req.operation.draft.paginate === true };
    const original = req.operation.readIntent?.original ?? saved;
    const edited = original.repo !== saved.repo || original.path !== saved.path || original.paginate !== saved.paginate;
    // The endpoint inside the repository, as the agent will call it (path and query only).
    const endpoint = intent => {
      const [pathname, query] = String(intent.path).split('?');
      return `${pathname.split('/').slice(3).join('/') || '(repository)'}${query ? `?${query}` : ''}`;
    };
    const changed = () => {
      dirty = true;
      // Keep focus while typing, but immediately disable both approval handlers.
      for (const button of app.querySelectorAll('[data-read-approve]')) button.disabled = true;
      const save = app.querySelector('[data-read-save]'); if (save) save.disabled = stale || busy || suspended;
      const notice = app.querySelector('[data-read-unsaved]'); if (notice) notice.hidden = false;
    };
    const input = (key, label) => h('label', { class: 'd-block mb-2' }, label,
      h('input', { type: 'text', class: 'form-control width-full', id: `gg-read-${key}`, 'aria-label': label, value: edit[key], disabled: locked,
        oninput: e => { edit[key] = e.target.value; changed(); } }));
    return [
      h('p', null, 'The agent will read ', h('code', { class: 'gg-mono' }, nameDisplay(h).revealHidden(endpoint(saved))), ' in ', h('strong', null, nameDisplay(h).revealHidden(String(saved.repo))),
        saved.paginate ? ', all pages.' : ', one page.'),
      edited ? h('p', { class: 'f6 color-fg-muted' }, 'The agent asked for ', h('code', { class: 'gg-mono', text: endpoint(original) }), ` in ${original.repo}, ${original.paginate ? 'all pages' : 'one page'}.`) : null,
      // Changing what is read is the exception: behind a disclosure, open while edits are unsaved.
      pending ? h('details', { class: 'mt-3', 'data-read-intent': '', open: dirty || stale },
        h('summary', { class: 'f6', text: 'Change what is read' }),
        input('repo', 'Repository (owner/name)'), input('resource', 'API resource path within repository'), input('query', 'Query parameters (without ?)'),
        h('label', { class: 'd-block mb-2' }, h('input', { type: 'checkbox', checked: edit.paginate, disabled: locked, 'aria-label': 'Read all remaining pages',
          onchange: e => { edit.paginate = e.target.checked; changed(); } }), ' Read all remaining pages'),
        h('p', { 'data-read-unsaved': '', hidden: !dirty, class: 'flash flash-warn', text: 'Unsaved read edits. Save, then review the saved repository, path, query and pagination before approving.' }),
        stale ? h('p', { class: 'flash flash-warn', text: 'The saved review may have changed. Reload and review before saving or approving.' }) : null,
        h('button', { type: 'button', class: 'btn mr-2', 'data-read-save': '', disabled: locked || stale || !dirty, onclick: saveIntent }, 'Save read intent'),
        h('button', { type: 'button', class: 'btn', disabled: locked, onclick: reloadIntent }, 'Discard edits and reload saved read')) : null,
      technical(h,
        intentDetails('Original agent read', original),
        intentDetails('Saved read to approve', saved),
        h('p', { class: 'f6', text: saved.paginate
          ? 'This read includes all remaining pages. If per_page is absent, the first GET adds per_page=100; subsequent pages retain this endpoint and its filters.'
          : 'This approval covers one complete response.' }),
        h('p', { class: 'f6', text: 'After approval, the gate also reads repository identity at GET repos/' + req.repo + '. Only the closed repository GET catalog and query keys are accepted.' }),
        h('p', { class: 'f6', text: pending ? 'Read access only: it grants no writes. The gate uses your login only after approval, and it stays in the approval service.' : 'Your GitHub credential is never returned to the agent.' })),
    ];
  }
  function decisionBar(locked, fetch, project) {
    const setReject = (open) => { rejectOpen = open; reject.form.hidden = !open; rejectToggle.setAttribute('aria-expanded', String(open)); (open ? reject.reason : rejectToggle).focus(); };
    const reject = createRejectForm({ h, value: reason, open: rejectOpen, disabled: locked, submitLabel: fetch ? 'Reject fetch' : 'Reject read',
      onInput: (text) => { reason = text; }, onReject: () => decide(false, true), onClose: () => setReject(false) });
    const rejectToggle = h('button', { type: 'button', class: screen ? screen.rejectClass : 'btn', disabled: locked, 'aria-expanded': String(rejectOpen), onclick: () => setReject(!rejectOpen) }, 'Reject…');
    // The visible reason beside the disabled approve buttons (ui/screen.js).
    const why = screen && !locked ? [dirty ? 'Save the read intent, then review it.' : '', stale ? 'Reload and review the saved read first.' : ''].filter(Boolean) : [];
    // A disabled button cannot take focus: the reason is a tab stop before it and describes both buttons.
    const reasonLine = why.length ? h('span', { class: 'f6 gg-approve-reason', id: 'gg-approve-reason', tabindex: '0', 'data-approve-reason': '', text: why.join(' ') }) : null;
    const describedBy = reasonLine ? 'gg-approve-reason' : null;
    return h('section', { class: 'gg-decision', 'aria-label': 'Review decision' }, reject.form,
      h('p', { class: 'f6 color-fg-muted mb-2', 'data-always-scope': '', text: alwaysAllowScope(req) }),
      h('div', { class: 'gg-decision-row' },
        h('div', { class: 'gg-decision-secondary' }, rejectToggle),
        h('div', { class: 'gg-decision-primary' }, reasonLine,
          h('button', { type: 'button', class: 'btn', 'data-read-approve': '', 'aria-describedby': describedBy, disabled: locked || dirty || stale, onclick: () => decide(true) }, jobLog(req) ? 'Always allow job log reads for this repository' : project ? 'Always allow project reads for this repository' : 'Always allow reading this repository'),
          h('button', { type: 'button', class: 'btn btn-primary', 'data-read-approve': '', 'aria-describedby': describedBy, 'aria-label': `Approve once: ${fetch ? 'fetch these commits' : project ? 'read these projects' : jobLog(req) ? 'read this job log' : 'read this repository data'}`, disabled: locked || dirty || stale, onclick: () => decide() }, 'Approve once'))));
  }
  function render() {
    const pending = req.status === 'pending', locked = busy || suspended, fetch = req.type === 'repo.fetch', project = req.type === 'project.read';
    // The tab title names the page and the repository; agent text keeps its hidden characters visible.
    document.title = markedText(`${fetch ? 'Fetch repository commits' : project ? 'Read GitHub Projects' : jobLog(req) ? 'Read an Actions job log' : 'Read repository'} · ${req.repo} · gh-gate`);
    app.replaceChildren(h('div', { class: 'container-lg px-3 py-4' },
      ...(() => {
        const title = fetch ? 'Fetch repository commits through gate' : project ? 'Read GitHub Projects through gate' : jobLog(req) ? 'Read an Actions job log through gate' : 'Read repository through gate';
        if (!screen) return [h('h1', { class: 'h2 mb-1', text: title }), h('p', { class: 'color-fg-muted mb-3' }, h('strong', { class: 'color-fg-default', text: req.repo }), ` · ${req.status}`)];
        // The shared heading, identity line and read-only note (ui/screen.js). Reads use the gate's own
        // GitHub account, which this page knows only when another page has shown it.
        return [h('div', { class: 'Subhead gg-page-heading' }, h('h1', { class: 'Subhead-heading', text: title }),
          screen.statusLine(req, status(req)), screen.identityLine(req, { actor: viewer(), actorPending: "gh-gate's signed-in account" })),
          screen.consequenceNotice(req)];
      })(),
      banner(req, h),
      jobLog(req) && pending ? h('p', { class: 'flash flash-warn mb-3', 'data-log-warning': '', text: 'Job logs can contain secrets that GitHub did not mask, such as encoded or split values and environment dumps. Approve only if the agent may see everything this job printed.' }) : null,
      req.status === 'done' ? h('p', { class: 'flash flash-success mb-3', 'data-outcome': '', text: fetch ? (req.fetchResult?.expired ? 'Fetch completed; result expired. The agent must run the gh-gate fetch command again.' : 'Fetch completed. The agent can download the bundle for one hour.') : req.readResultExpired ? 'Read completed. The content was deleted an hour later; this record stays.' : !req.readResultFiltered ? 'Read completed by an older version of gh-gate. The agent no longer gets the result and must read again.' : 'Read completed. The result is available to the agent.' }) : null,
      req.error || req.rejectReason ? h('pre', { class: 'flash flash-error gg-pre mb-3', 'data-outcome': '' }, nameDisplay(h).revealHidden(req.error ?? req.rejectReason)) : null,
      h('section', { class: 'Box mb-3', 'aria-label': fetch ? 'Requested repository fetch' : project ? 'Requested project read' : 'Requested repository read' },
        fetch ? h('div', { class: 'Box-body' }, ...fetchDetails(h, req, pending)) : project ? h('div', { class: 'Box-body' }, ...projectDetails(h, req)) : h('div', { class: 'Box-body' },
          ...readDetails(pending, locked)),
        pending ? h('div', { class: 'px-3 pb-3' }, whyAsked(h, req)) : null),
      error || pollError ? h('p', { class: 'flash flash-error mb-3', role: 'alert', 'data-outcome': '', text: error || pollError }) : null,
      pending ? decisionBar(locked, fetch, project) : null,
      h('details', { class: 'Box' }, h('summary', { class: 'Box-header', text: 'Agent request and audit history' }),
        h('div', { class: 'Box-body' }, h('p', { class: 'f6', text: `Request ${req.id}. Command and directory are unverified agent context.` }),
          h('pre', { class: 'gg-pre' }, nameDisplay(h).revealHidden(JSON.stringify(req.agent?.argv ?? []))),
          h('p', { class: 'f6' }, nameDisplay(h).name(req.agent?.cwd ?? '')),
          ...req.log.map(entry => h('p', { class: 'f6' }, `${entry.at} · `, nameDisplay(h).revealHidden(entry.msg)))))));
    guard.sync([...app.querySelectorAll('[data-read-approve]')], contentKey(req.id, req.repo, req.operation.target, req.operation.draft, req.operation.revision));
  }
  async function poll() {
    if (disposed || !['pending', 'approved'].includes(req.status)) return;
    try {
      if (!busy && !suspended) {
        const viewed = req, next = await api('GET', path());
        if (!disposed && req === viewed && !busy && !suspended && (next.updatedAt !== req.updatedAt || next.status !== req.status || next.operation.revision !== req.operation.revision)) {
          const ended = next.status !== req.status;
          if (editable && next.status === 'pending' && next.operation.revision !== req.operation.revision) stale = true;
          if (!dirty || next.status !== 'pending') { req = next; if (editable) edit = values(req); }
          if (next.status !== 'pending') { dirty = stale = false; }
          pollError = '';
          keepFocus(app, render);
          if (ended) showOutcome(app);
        } else if (!disposed && pollError) { pollError = ''; keepFocus(app, render); }
      }
    } catch (e) { if (!disposed && pollError !== e.message) { pollError = e.message; keepFocus(app, render); } }
    if (!disposed && ['pending', 'approved'].includes(req.status)) timer = setTimeout(poll, interval);
  }
  render(); timer = setTimeout(poll, interval);
  return {
    hasUnsavedChanges: () => (dirty || Boolean(reason)) && req.status === 'pending',
    suspendSession() { suspended = true; render(); },
    restoreSession() { if (disposed) return false; suspended = false; error = pollError = ''; render(); return true; },
    dispose() { disposed = true; clearTimeout(timer); reason = ''; },
  };
}
