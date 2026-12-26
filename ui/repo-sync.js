// Only saved intent belongs in titles, inbox rows and approval affordances.
export function repoSyncDestination(req) { return req.type === 'repo.sync' ? req.operation?.savedDestination ?? req.operation?.draft?.destination ?? req.repo : req.repo; }

/** The title suffix: the branch and the destination it changes ("main in acme/destination"). */
export function repoSyncHeading(req) {
  const ref = req.operation?.snapshot?.repoSync?.evidence?.destinationRef?.ref ?? (req.operation?.draft?.branch ? `refs/heads/${req.operation.draft.branch}` : null);
  const destination = repoSyncDestination(req);
  return ref ? `${String(ref).replace(/^refs\/heads\//, '')} in ${destination}` : `in ${destination}`;
}

// Entire before/after contents, never a merge-base comparison for a forced reset.
export function repoSyncPanel(req, draft, { h, revealHidden = value => value, textComparison, shortCommit, timeEl }) {
  const saved = req.operation?.snapshot?.repoSync;
  if (!saved) return h('p', { class: 'flash flash-error', text: 'Save to prepare the exact repository sync comparison.' });
  const { evidence: e, comparison: c } = saved, visible = value => revealHidden(String(value));
  const code = value => h('code', { class: 'gg-mono' }, visible(value));
  const short = sha => String(sha).slice(0, 7);
  const branch = String(e.destinationRef.ref).replace(/^refs\/heads\//, '');
  // Seven characters, the full id on hover, and relative dates: the shared helpers when the page hands them over.
  const sha = value => shortCommit ? shortCommit(value) : h('code', { class: 'gg-mono gg-sha', title: String(value) }, visible(short(value)));
  // Each listed commit with its subject, author and relative date: "aaaaaaa Fix retry backoff (Ada Lovelace, 3 days ago)".
  // Requests saved before commit details were stored list ids only and ask for a refresh.
  const details = new Map((Array.isArray(c.commitDetails) ? c.commitDetails : []).map(d => [d?.sha, d]));
  const commitLine = value => {
    const d = details.get(value);
    const about = d && (d.author || d.date) ? [' (', d.author ? visible(d.author) : null, d.author && d.date ? ', ' : null, d.date ? (timeEl ? timeEl(d.date) : h('time', { datetime: String(d.date), text: String(d.date) })) : null, ')'] : null;
    return h('li', { class: 'gg-sync-commit', 'data-sync-commit': String(value) }, sha(value), ' ',
      d?.subject ? h('span', { class: 'wb-break-word' }, visible(d.subject)) : h('span', { class: 'color-fg-muted', text: d ? '(no commit message)' : '' }), about);
  };
  const commits = (title, list, tone) => [
    h('p', { class: `mb-1${tone ? ` ${tone}` : ''}`, text: `${title} (${list.length})${list.length ? ':' : ': none'}` }),
    list.length ? h('ul', { class: 'list-style-none mb-2 f6', 'aria-label': title }, list.map(commitLine)) : null];
  const unloaded = [...c.addedCommits, ...c.removedCommits].some(value => !details.has(value));
  const side = (title, entry) => h('div', { class: 'col-6 p-2' }, h('h3', { class: 'h4', text: title }), entry ? h('div', {},
    h('p', {}, `Mode ${entry.mode} · ${entry.sha} · ${entry.bytes} bytes · ${entry.encoding}`),
    h('pre', { class: 'gg-pre gg-value-preview' }, visible(entry.content))) : h('p', { text: 'Absent' }));
  return h('section', { class: 'Box mb-3', 'aria-label': 'Repository sync plan' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'Branch sync' })),
    h('div', { class: 'Box-body' },
      h('p', {}, saved.intent.force === true ? 'Resets ' : 'Fast-forwards ', code(branch), ' in ', code(e.destination.full_name), ' to match ', code(e.source.full_name),
        ` (${short(e.destinationRef.sha)} → ${short(e.sourceRef.sha)}).`),
      JSON.stringify(saved.intent) !== JSON.stringify(draft) ? h('p', { class: 'flash flash-warn', text: 'Unsaved changes: save to update this comparison before approving.' }) : null,
      ...(req.operation.steps ?? []).map(step => h('p', {}, visible(`${step.status}: ${step.error ?? step.label}`))),
      ...commits('Commits added', c.addedCommits),
      ...commits('Commits removed', c.removedCommits, c.removedCommits.length ? 'color-fg-danger' : null),
      unloaded ? h('p', { class: 'f6 color-fg-muted', 'data-sync-commits-unloaded': '', text: 'Commit messages are not loaded for this saved request. Refresh GitHub state to show them.' }) : null,
      h('p', { text: `${c.changes.length} changed files` }),
      ...c.changes.map(change => h('details', { open: true }, h('summary', {}, visible(change.path)),
        textComparison && (!change.before || change.before.encoding === 'utf8') && (!change.after || change.after.encoding === 'utf8')
          ? textComparison(change.before?.content ?? '', change.after?.content ?? '', String(change.path)) : null,
        h('details', { open: [change.before, change.after].some(entry => entry && entry.encoding !== 'utf8') }, h('summary', { class: 'f6', text: 'Complete before/after values and modes' }),
          h('p', { class: 'f6', text: `Mode ${change.before?.mode ?? 'absent'} → ${change.after?.mode ?? 'absent'} · Object ${change.before?.sha ?? 'absent'} → ${change.after?.sha ?? 'absent'}` }),
          h('div', { class: 'd-flex' }, side('Before', change.before), side('After', change.after))))),
      h('details', { class: 'mt-3' }, h('summary', { class: 'f6', text: 'Technical details' }),
        h('div', { class: 'mt-2 f6' },
          h('p', {}, `Acting account ID ${e.actor.id}`),
          h('p', {}, 'Source: ', visible(e.source.full_name), ` (ID ${e.source.id}) · `, visible(e.sourceRef.ref), ` · ${e.sourceRef.sha}`),
          h('p', {}, 'Saved destination: ', visible(e.destination.full_name), ` (ID ${e.destination.id}) · `, visible(e.destinationRef.ref)),
          h('p', {}, `Before ${e.destinationRef.sha} → After ${e.sourceRef.sha}`),
          h('p', {}, `Tree before ${c.beforeTree} → Tree after ${c.afterTree}`),
          h('p', { text: saved.intent.force === true ? 'Force enabled: hard reset destination to the reviewed source commit, including removal of destination-only history.' : 'Force disabled: only fast-forward or already-equal refs are accepted.' }),
          h('p', { text: 'The server must match the exact destination before SHA. A moved source is rechecked before dispatch; this never follows a newer source tip.' }),
          h('p', { text: 'No automatic replay or recovery after an uncertain write. Local checkout, credentials and remotes are not changed.' }),
          h('p', { text: 'Binary contents use base64, submodules show exact commit IDs. Renames appear as deletion and addition.' })))));
}
