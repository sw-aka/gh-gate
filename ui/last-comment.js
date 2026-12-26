export function lastCommentChanges(req, draft = req.operation?.draft) {
  const saved = req.operation?.snapshot?.lastComment;
  if (!saved) return [];
  const selected = saved.comment;
  const action = selected ? draft.mode : draft.mode === 'edit' && draft['create-if-none'] === true ? 'create' : 'blocked';
  return [
    ['Comment effect', selected ? `Comment ${selected.id}` : 'No eligible comment',
      action === 'create' ? 'New conversation comment posted' : action === 'delete' ? `Comment ${selected.id} permanently deleted` : action === 'edit' ? `Comment ${selected.id} edited` : 'Blocked: no eligible comment'],
    ['Comment text', selected?.body ?? '', action === 'delete' ? '' : action === 'blocked' ? selected?.body ?? '' : draft.body ?? '', true],
  ];
}
export function lastCommentPanel(req, { h, revealHidden = v => v, time = null }, draft = req.operation?.draft) {
  const saved = req.operation?.snapshot?.lastComment;
  if (!saved) return null;
  const text = v => revealHidden(String(v ?? '(none)'));
  const selected = saved.comment;
  const url = selected?.html_url ?? req.operation.snapshot.issue?.html_url;
  const expected = `https://github.com/${req.repo}/${req.type === 'pr.comment-last' ? 'pull' : 'issues'}/${req.operation.target}${selected ? `#issuecomment-${selected.id}` : ''}`;
  const action = lastCommentChanges(req, draft)[0][2];
  const where = `#${req.operation.target}`;
  const effect = !selected ? (action === 'New conversation comment posted' ? `Posts a new comment on ${where}, because this account has no comment there yet.` : `This account has no comment on ${where} to edit or delete.`)
    : draft.mode === 'delete' ? `Deletes your last comment on ${where}.` : `Edits your last comment on ${where}. The current and new text are compared next to the editor below.`;
  return h('section', { class: 'Box mb-3', 'aria-label': 'Last conversation comment target' },
    h('div', { class: 'Box-body' },
      h('p', { class: 'f5', text: effect }),
      selected ? h('p', { class: 'f6 color-fg-muted' }, h('strong', {}, text(selected.user.login)), ' commented · updated ', time ? time(selected.updated_at) : text(selected.updated_at),
        url === expected ? [' · ', h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: 'View comment on GitHub' })] : null)
        : url === expected ? h('p', { class: 'f6' }, h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: 'View the conversation on GitHub' })) : null,
      req.status === 'failed' ? h('p', { class: 'flash flash-warn', text: 'The result is unknown: the change may have been applied. Check the comment on GitHub before asking again; this request cannot be retried.' }) : null,
      h('details', { class: 'mt-2' }, h('summary', { text: 'Technical details' }),
        h('p', {}, 'Acting daemon account: ', text(saved.viewer.login), ' · ID ', text(saved.viewer.id)),
        h('p', {}, 'Repository: ', text(saved.repository.full_name), ' · ID ', text(saved.repository.id), ' · Object #', text(req.operation.target), selected ? ` · Comment ${selected.id}` : ''),
        h('p', { text: 'Only conversation comments by the daemon account qualify, ordered by creation time; inline review comments are excluded. The account, repository, object and comment stay fixed; a different last comment requires a new request. Approval rechecks the comment, but GitHub has no atomic body precondition, so a change after the final check can still race this write. Failed or uncertain writes are never replayed.' }))));
}
