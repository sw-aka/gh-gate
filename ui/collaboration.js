import { nameDisplay } from './names.js';
import { registerScreen } from './screen.js';

// The identity line names the account the discussion or deletion was prepared for.
registerScreen(['discussion.create', 'discussion.edit', 'discussion.comment', 'issue.delete'], {
  identity: (req) => { const viewer = req.operation?.snapshot?.collaboration?.viewer; return viewer?.login ? { actor: viewer } : {}; },
});

// Immutable context only; all submitted fields use the shared editable intent form.
export function collaborationPanel(req, { h, revealHidden = value => value }) {
  const reopen = req.operation?.snapshot?.reopenComment;
  if (reopen?.version === 1) return h('section', { class: 'Box mb-3', 'aria-label': 'Reopen comment account' },
    // The identity line names the acting account (ui/conversation-screens.js).
    h('div', { class: 'Box-body' }, h('p', { class: 'mb-0' }, 'Posts the comment, then reopens. Both use the account named under the title. If the target changes after posting, the comment is retained and reopening stops.')));
  const saved = req.operation?.snapshot?.collaboration;
  if (!saved || saved.version !== 1) return null;
  const visible = value => revealHidden(String(value));
  const deletion = req.type === 'issue.delete';
  const count = saved.comments?.length ?? 0;
  const effects = {
    'issue.delete': `Permanently deletes this issue${count ? ` and its ${count} ${count === 1 ? 'comment' : 'comments'}` : ''}. This cannot be undone, not even by reopening.`,
    'discussion.create': `Creates a new discussion with the title, description and category shown here.${Array.isArray(req.operation?.draft?.label) && req.operation.draft.label.length ? ' Labels are added after it is created.' : ''}`,
    'discussion.edit': 'Updates this discussion with the changes shown here. Fields that are not shown stay the same.',
    'discussion.comment': 'Posts a new top-level comment on this discussion.',
  };
  return h('section', { class: 'Box mb-3', 'aria-label': 'Collaboration operation context' },
    h('div', { class: 'Box-body' },
      // A deletion's consequence is the red notice under the title (ui/risk.js); it is not repeated here.
      deletion ? null : h('p', { class: 'f5', text: effects[req.type] }),
      deletion && count ? h('details', {}, h('summary', {}, `Show the ${count === 1 ? 'comment' : `${count} comments`} that will be deleted`),
        ...saved.comments.map(comment => h('article', { class: 'Box p-2 mt-2' }, h('strong', {}, `Comment ${comment.id}`), h('pre', { class: 'gg-pre' }, nameDisplay(h).revealText(comment.body ?? 'null'))))) : null,
      h('details', { class: 'mt-2' }, h('summary', { text: 'Technical details' }),
        h('p', {}, 'Repository: ', visible(saved.repository.nameWithOwner)),
        req.type === 'discussion.create' ? h('p', { text: 'If adding labels fails, the created discussion stays for inspection.' }) : null,
        req.type === 'discussion.edit' ? h('p', { text: 'Label changes are applied after the title, description and category update.' }) : null,
        h('p', { text: 'The daemon rechecks the saved object before writing. An uncertain outcome is never retried automatically.' }))));
}

const selectors = draft => ({ label: draft.label ?? [], add: draft['add-label'] ?? [], remove: draft['remove-label'] ?? [] });
export function discussionLabelsNeedRefresh(req, draft) {
  if (!['discussion.create', 'discussion.edit'].includes(req.type)) return false;
  const context = req.operation?.snapshot?.collaboration, selected = selectors(draft);
  const hasLabels = Object.values(selected).some(names => names.length) || Object.values(context?.labelSelectors ?? {}).some(names => names.length);
  if (!hasLabels) return false;
  return !context?.labelSelectors || !Array.isArray(context.addLabels) || !Array.isArray(context.removeLabels)
    || JSON.stringify(selected) !== JSON.stringify(context.labelSelectors);
}

export function discussionLabelChanges(req, draft) {
  if (!['discussion.create', 'discussion.edit'].includes(req.type) || !['label', 'add-label', 'remove-label'].some(key => Object.hasOwn(draft, key))) return [];
  const snapshot = req.operation.snapshot, context = snapshot.collaboration;
  const current = snapshot.discussion?.labels ?? [];
  // Typed names are looked up on save; the reason Approve waits is shown beside it, not in this cell.
  if (discussionLabelsNeedRefresh(req, draft)) {
    const typed = selectors(draft);
    const after = [...new Set([...current.map(label => label.name), ...typed.label, ...typed.add])].filter(name => !typed.remove.includes(name));
    return [['Labels', current.map(label => label.name), `${after.join(', ') || 'None'} (not looked up yet)`]];
  }
  // Match the executor: selectors resolve case-insensitively, but mutations use IDs.
  // Retain canonical names from the saved resolution instead of echoing typed selectors.
  const result = new Map(current.map(label => [label.id, label]));
  for (const label of context?.addLabels ?? []) result.set(label.id, label);
  for (const label of context?.removeLabels ?? []) result.delete(label.id);
  return [['Labels', current.map(label => label.name), [...result.values()].map(label => label.name)]];
}
