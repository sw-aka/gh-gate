import { nameDisplay } from './names.js';
import { registerScreen, isResolved } from './screen.js';
// Render only saved, identity-bound evidence. The standard intent editor owns Save.
export function issueTransferPanel(req, draft, { h, revealHidden = v => v }) {
  const saved = req.operation?.snapshot?.issueTransfer;
  if (!saved) return h('p', { class: 'flash flash-error', text: 'Refresh to prepare the issue transfer.' });
  const { source, destination, actor, issue, effects } = saved.evidence;
  const visible = v => revealHidden(String(v ?? ''));
  // `tone` tints what is lost or changes access, as the shared changes table does.
  const row = (name, before, after, tone) => h('tr', { class: tone ? `gg-change gg-change-${tone}` : '' }, ...[name, before, after].map((value, i) => h('td', { class: i === 2 ? 'gg-cell-wrap gg-after' : 'gg-cell-wrap' }, visible(value))));
  const step = req.operation.steps?.[0];
  const labelIds = l => `${l.name} (#${l.color}; ${l.description ?? ''}; ID ${l.id}, node ${l.node_id})`;
  return h('section', { class: 'Box mb-3', 'aria-label': 'Issue transfer plan' },
    h('div', { class: 'Box-body' },
      h('p', { class: 'f5' }, `Transfers #${issue.number} from `, h('strong', {}, visible(source.full_name)), ' to ', h('strong', {}, visible(destination.full_name)),
        '. Comments move with the issue.'),
      h('div', { class: 'Box mb-3' },
        h('div', { class: 'Box-header' }, h('span', { class: 'Label mr-2' }, visible(issue.state)), h('strong', {}, visible(issue.title)), ' ',
          h('span', { class: 'color-fg-muted' }, `#${issue.number} · ${issue.comments} comment${issue.comments === 1 ? '' : 's'}${issue.locked ? ' · locked' : ''}`)),
        h('div', { class: 'Box-body' }, h('pre', { class: 'gg-pre' }, nameDisplay(h).revealText(issue.body)))),
      JSON.stringify(draft) !== JSON.stringify(saved.intent.fields) ? h('p', { class: 'flash flash-warn', text: 'Unsaved destination: save to prepare a fresh plan. This table still shows the saved intent.' }) : null,
      h('table', { class: 'width-full gg-review-table' },
        h('thead', {}, h('tr', {}, ...['Effect', 'Before', (isResolved(req) ? 'Requested' : 'After approval')].map(text => h('th', { text })))),
        h('tbody', {},
          row('Repository', source.full_name, destination.full_name, 'edit'),
          row('Visibility / access', source.visibility, `${destination.visibility}. People who can see ${source.full_name} but not ${destination.full_name} lose access to this issue.`, 'remove'),
          row('Number / URL', `#${issue.number} · ${issue.html_url}`, `A new address in ${destination.full_name}: GitHub assigns a destination number, which can be the same. The old URL redirects.`, 'edit'),
          ...effects.labels.map(effect => row('Label', effect.source.name, effect.destination ? `Match by name: ${effect.destination.name}` : 'Removed: no matching destination label. Missing labels will not be created.', effect.destination ? undefined : 'remove')),
          effects.labels.length ? null : row('Labels', 'None', 'None'),
          row('Assignees', issue.assignees.map(a => a.login).join(', ') || 'None', 'Kept, as GitHub documents; checked after transfer.'),
          row('Milestone', issue.milestone ? `${issue.milestone.title}; due ${issue.milestone.due_on ?? 'none'}` : 'None', effects.milestone ? effects.milestone.destination ? `Matching name and due date: ${effects.milestone.destination.title}` : 'Removed: no destination milestone with matching name and due date.' : 'None', effects.milestone && !effects.milestone.destination ? 'remove' : undefined),
          row('Projects / other relationships', 'Not checked', 'Unknown: project membership, project field values, issue type, dependencies and sub-issues may not be kept. Check them after transfer.', 'remove'))),
      h('p', { class: 'f6 color-fg-muted', text: 'GitHub may notify people or teams mentioned in the issue.' }),
      step ? h('p', {}, `Transfer: ${step.status}`, step.error ? ` · ${visible(step.error)}` : '', step.url ? ` · ${visible(step.url)}` : '') : null,
      h('details', { class: 'mt-2' }, h('summary', { text: 'Technical details' }),
        h('p', {}, 'GitHub account: ', visible(actor.login), ` (ID ${actor.id}, node ${actor.node_id})`),
        h('p', {}, `Issue identity: ID ${issue.id}, node ${issue.node_id}`),
        h('p', {}, 'Source: ', visible(source.full_name), ` (ID ${source.id}, node ${source.node_id}) · Destination: `, visible(destination.full_name), ` (ID ${destination.id}, node ${destination.node_id})`),
        ...effects.labels.map(effect => h('p', {}, 'Label: ', visible(labelIds(effect.source)), effect.destination ? [' → ', visible(labelIds(effect.destination))] : null)),
        issue.assignees.length ? h('p', {}, 'Assignees: ', visible(issue.assignees.map(a => `${a.login} (ID ${a.id})`).join(', '))) : null,
        h('p', { text: 'One transfer mutation is sent; no labels are created and no project writes are made. Both repository grants and the acting account are rechecked before dispatch. GitHub offers no conditional transfer mutation: an external change in the final network window remains possible. Partial or uncertain results are never automatically replayed or recovered.' }))));
}

// The notice names both repositories once the plan is loaded.
registerScreen('issue.transfer', { notice: (req) => {
  const e = req.operation?.snapshot?.issueTransfer?.evidence;
  return e ? `Moves issue #${e.issue.number} to ${e.destination.full_name}. People who cannot see ${e.destination.full_name} lose access to it.` : 'Moves the issue to another repository. People without access there lose access to it.';
} });
