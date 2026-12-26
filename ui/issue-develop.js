import { isResolved, registerScreen } from './screen.js';
// The branch may be created in another repository than the issue's: the identity line names both.
registerScreen('issue.develop', { identity: (req) => {
  const e = req.operation?.snapshot?.issueDevelop?.evidence;
  return e && e.destination.full_name !== e.source.full_name ? { object: `issue #${e.issue.number}, branch in ${e.destination.full_name}` } : {};
} });
export function issueDevelopPanel(req, draft, { h, revealHidden = v => v }) {
  const saved = req.operation?.snapshot?.issueDevelop;
  if (!saved) return h('p', { class: 'flash flash-error', text: 'Refresh to prepare the issue development branch.' });
  const { source, destination, actor, issue, base } = saved.evidence;
  const visible = v => revealHidden(String(v ?? ''));
  const name = saved.intent.fields.name, step = req.operation.steps?.[0];
  const edited = JSON.stringify(req.operation.original) !== JSON.stringify(saved.intent.fields);
  const shaRow = (label, before, [text, sha]) => h('tr', { class: 'gg-change gg-change-add' },
    h('th', { scope: 'row', text: label }),
    h('td', {}, h('span', { class: 'gg-value-label', text: 'Before' }), h('pre', { class: 'gg-pre' }, visible(before))),
    h('td', { class: 'gg-after' }, h('span', { class: 'gg-value-label', text: (isResolved(req) ? 'Requested' : 'After approval') }),
      h('pre', { class: 'gg-pre' }, visible(text), h('code', { class: 'gg-sha', title: String(sha), text: String(sha).slice(0, 7) }))));
  const row = (label, before, after, intent = false) => h('tr', { class: intent ? 'gg-issue-develop-intent' : 'gg-change gg-change-add' },
    h('th', { scope: 'row', text: label }),
    ...[before, after].map((v, i) => h('td', { class: i ? 'gg-after' : '' },
      h('span', { class: 'gg-value-label', text: intent ? (i ? 'Saved intent' : 'Original intent') : (i ? (isResolved(req) ? 'Requested' : 'After approval') : 'Before') }),
      h('pre', { class: 'gg-pre' }, visible(v)))));
  return h('section', { class: 'Box mb-3 gg-issue-develop', 'aria-label': 'Issue development branch plan' },
    h('div', { class: 'Box-body' },
      h('p', { class: 'f5' }, 'Creates branch ', h('strong', {}, visible(name)), ' in ', h('strong', {}, visible(destination.full_name)), ' from ', visible(base.name), ` and links it to issue #${issue.number} under Development.`),
      h('p', { class: 'mb-1' }, h('span', { class: 'Label mr-2' }, visible(issue.state)), h('strong', {}, visible(issue.title)), ' ', h('span', { class: 'color-fg-muted' }, `#${issue.number} in `, visible(source.full_name))),
      h('pre', { class: 'gg-pre' }, visible(issue.body)),
      JSON.stringify(draft) !== JSON.stringify(saved.intent.fields) ? h('p', { class: 'flash flash-warn', text: 'Unsaved branch intent: save to prepare fresh evidence. This table still shows the saved plan.' }) : null,
      h('table', { class: 'gg-review-table' },
        h('thead', {}, h('tr', {}, ...['Effect', 'Before', (isResolved(req) ? 'Requested' : 'After approval')].map(text => h('th', { scope: 'col', text })))),
        h('tbody', {},
          // Commit ids are short (full id on hover); the base itself does not change, so it has no row.
          shaRow('Branch', `${name}: does not exist`, [`${name}: created from ${base.name} at `, base.oid]),
          row('Issue link', 'No linked branch', `Development lists ${name} in ${destination.full_name}`))),
      edited ? h('p', { class: 'f6 color-fg-muted', 'data-issue-develop-original': '' }, 'The agent asked for ', h('strong', {}, visible(req.operation.original.name)),
        ' in ', visible(req.operation.original['branch-repo'] ?? source.full_name), req.operation.original.base ? [' from ', visible(req.operation.original.base)] : null, '.') : null,
      step ? h('p', {}, `Branch creation: ${step.status}`, step.error ? ` · ${visible(step.error)}` : '', step.url ? ` · ${visible(step.url)}` : '') : null,
      h('details', { class: 'mt-2' }, h('summary', { text: 'Technical details' }),
        h('p', {}, 'GitHub account: ', visible(actor.login), ` (ID ${actor.id}, node ${actor.node_id})`),
        h('p', {}, `Issue identity: ID ${issue.id}, node ${issue.node_id}. Issue repository: `, visible(source.full_name), ` (ID ${source.id}, node ${source.node_id}). Branch repository: `, visible(destination.full_name), ` (ID ${destination.id}, node ${destination.node_id}).`),
        h('p', {}, `Base ref: refs/heads/${base.name}, node ${base.node_id}. File contents are unchanged: branch creation is a reference operation, so there is no file-content diff.`),
        h('p', {}, 'Exact mutation: createLinkedBranch ', visible(JSON.stringify({ issueId: issue.node_id, repositoryId: destination.node_id, oid: base.oid, name, clientMutationId: req.id }))),
        h('p', { text: 'Only branch creation and linking run in the daemon. A requested local checkout or worktree and gh-merge-base setup run in the waiting caller after confirmed remote success, with caller credentials. Local failures never retry creation.' }),
        h('p', { text: 'Final actor, permissions, repository policy, base and branch absence are rechecked. GitHub accepts a pinned commit but has no conditional base-ref lease: an external change after the last read is still possible. Uncertain results are never automatically replayed or recovered.' }))));
}
