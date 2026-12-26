/** Exact deletion effects and linked selector replacement; no caller paths enter the plan. */
export function deleteEditorState(req) { return { repo: req.repo, tag: req.operation.target, cleanup: req.operation.draft['cleanup-tag'] === true }; }
export function deleteEditorDirty(req, state) { return JSON.stringify(state) !== JSON.stringify(deleteEditorState(req)); }
export function deleteEditorBody(req, state) { return { revision: req.operation.revision, repo: state.repo, tag: state.tag, draft: { 'cleanup-tag': state.cleanup } }; }
const size = bytes => typeof bytes !== 'number' ? 'size unknown' : bytes < 1000 ? `${bytes} bytes` : bytes < 1e6 ? `${(bytes / 1e3).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
export function releaseDeletePanel(req, state, { h, revealHidden, disabled, changed }) {
  const op = req.operation, review = op.releaseDelete, before = op.snapshot;
  const pre = value => h('pre', { class: 'gg-pre' }, revealHidden(JSON.stringify(value, null, 2) ?? 'Unavailable'));
  const field = (key, label) => h('label', { class: 'd-block mb-2' }, label, h('input', { class: 'form-control width-full', 'aria-label': label, value: state[key], disabled: disabled || !!req.recovery,
    oninput: e => { state[key] = e.target.value; changed(); } }));
  const argv = req.agent?.argv ?? [];
  const explicit = argv.some(a => a === '-R' || a === '--repo' || a.startsWith('--repo=') || /^-R./.test(a));
  const localEligible = !review?.predecessor && !req.recovery && !explicit && !argv.some(a => /^--no-wait(?:=(?:true|t|1))?$/i.test(a)) && review?.original?.fields['cleanup-tag'] === true && review.original.repo === req.repo && review.original.tag === op.target && op.draft['cleanup-tag'] === true;
  const tagOnly = review?.constraint?.mode === 'tag', cleanup = op.draft['cleanup-tag'] === true;
  const assets = before.assets ?? [], tag = op.target;
  const releaseName = before.release?.name || tag;
  const assetCount = `${assets.length} ${assets.length === 1 ? 'asset' : 'assets'}`;
  // The tag is agent text: shown with hidden characters revealed, like the release name.
  const tagText = revealHidden(String(tag));
  const statement = tagOnly
    ? ['Deletes the remote tag ', tagText, '. The release and its assets are already deleted.']
    : ['Deletes release ', revealHidden(releaseName), ' (', tagText, `)${assets.length ? `, its ${assetCount}` : ''}`, cleanup ? [' and the remote tag ', revealHidden(String(tag))] : null, '.'];
  return h('section', { class: 'Box p-3 mb-3', 'aria-label': 'Release deletion review' },
    h('p', { class: 'mb-3' }, ...statement, ' Commits and branches are kept.',
      !cleanup && before.tag ? [' The tag ', revealHidden(String(tag)), ' is kept.'] : null),
    review?.predecessor ? h('a', { href: `#/r/${review.predecessor}`, text: 'Previous deletion review' }) : null,
    review?.successor ? h('a', { href: `#/r/${review.successor}`, text: 'Open replacement deletion review' }) : null,
    !review?.prepared ? h('p', { class: 'flash flash-warn', text: 'The full list of what gets deleted is not ready, so this cannot be approved. Refresh, or save corrected values.' }) : null,
    h('h3', { class: 'f5 mt-3', text: `${tagOnly ? 'Assets already deleted' : 'Assets deleted'} (${assets.length})` }),
    assets.length ? h('ul', { class: 'ml-3 mb-3' }, ...assets.map(a => h('li', null, h('strong', null, revealHidden(a.name)),
      a.label ? [' ', h('span', { class: 'color-fg-muted' }, 'labelled ', revealHidden(a.label))] : null, h('span', { class: 'f6 color-fg-muted', text: ` · ${size(a.size)}` })))) : h('p', { class: 'f6 color-fg-muted', text: 'No assets.' }),
    // What is deleted is stated above as text; changing it is the exception (rule 6).
    h('details', { class: 'mb-2', 'data-change-target': '', open: state.repo !== req.repo || state.tag !== op.target },
      h('summary', { class: 'f6', text: 'Change target' }), h('div', { class: 'mt-2' }, field('repo', 'Release repository'), field('tag', 'Release tag'))),
    h('label', { class: 'd-block mb-2' }, h('input', { type: 'checkbox', checked: state.cleanup, disabled: disabled || !!req.recovery, 'aria-label': 'Delete remote tag', onchange: e => { state.cleanup = e.target.checked; changed(); } }), ' Also delete the remote tag'),
    req.recovery ? h('p', { class: 'f6', text: 'Recovery only finishes the remaining deletions. Repository, tag and tag deletion cannot change.' }) : null,
    h('details', { class: 'mt-3' }, h('summary', { text: 'Technical details' }),
      h('p', { class: 'f6', text: 'Deletion is irreversible. No rollback or backups are provided. The remote tag is deleted after the release. A partial failure stops without an automatic retry.' }),
      h('p', { class: 'f6', text: 'The REST tag-delete API has no expected-OID condition. Final checks cannot rule out a concurrent tag move between the check and the deletion.' }),
      h('p', { class: 'f6', text: 'Deleting the remote tag requires it to exist. If it is gone when the request is prepared, untick tag deletion to delete only the release; the gate refuses before deleting anything.' }),
      h('p', { class: 'f6', text: localEligible ? 'Caller-local cleanup is conditional: only the waiting original caller with omitted -R, a reserved matching Git context and unchanged local OID can delete its local tag after validated remote completion. The daemon does not access local paths.' : 'Caller-local cleanup is ineligible or was not reserved by the original intent: explicit -R, no-wait, added cleanup or a replacement/recovery request preserves the local tag. No automatic local follow-up from status or recovery.' }),
      h('p', { class: 'f6 text-bold mb-1', text: 'Release' }), pre({ repository: before.repository, actor: before.actor, release: before.release }),
      h('p', { class: 'f6 text-bold mb-1', text: 'Assets' }), ...assets.map(a => pre({ id: a.id, name: a.name, label: a.label, size: `${a.size} bytes`, digest: a.digest ?? 'Unavailable (GitHub supplied no digest)', updated_at: a.updated_at })),
      h('p', { class: 'f6 text-bold mb-1', text: `Remote tag: ${cleanup ? 'deleted after the release' : before.tag ? 'kept' : 'absent (no tag write)'}` }),
      pre({ name: tag, objectType: before.tag?.type, rawOID: before.tag?.sha, peeledCommit: before.tag?.commit }),
      h('p', { class: 'f6 text-bold mb-1', text: 'Original deletion intent' }), pre(review?.original)));
}
