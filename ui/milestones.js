import { nameDisplay } from './names.js';
// Passive saved evidence only. The app owns inputs, Save, Refresh and approval.
export function milestoneReviewPanel(req, { h }, draft = req?.operation?.draft, { dirty = false } = {}) {
  if (!['milestone.create', 'milestone.edit', 'milestone.close', 'milestone.reopen', 'milestone.delete'].includes(req?.type)) return null;
  const saved = req.operation?.snapshot?.milestone;
  const creating = req.type === 'milestone.create', deleting = req.type === 'milestone.delete';
  const historical = req.status !== 'pending';
  const proposed = fields => ({
    title: Object.hasOwn(fields, 'title') ? fields.title : saved?.title,
    description: Object.hasOwn(fields, 'body') ? fields.body : creating ? null : saved?.description,
    'due-on': Object.hasOwn(fields, 'due-on') ? fields['due-on'] : creating ? null : saved?.due_on,
    state: creating || req.type === 'milestone.reopen' ? 'open' : req.type === 'milestone.close' ? 'closed' : saved?.state,
  });
  const display = (key, value) => value === undefined ? '(Unavailable in saved evidence)'
    : value === null || value === '' ? key === 'description' ? '(No description)' : key === 'due-on' ? '(No due date)' : '(Empty)'
      : String(value);
  const { revealHidden, revealText, notes } = nameDisplay(h);
  const card = (kind, title, fields) => h('div', { class: 'gg-compare-card min-width-0', 'data-milestone-card': kind },
    h('h3', { class: 'f6 color-fg-muted mb-2', text: title }),
    ...[['title', 'Title'], ['description', 'Description'], ['due-on', 'Due date'], ['state', 'State']].map(([key, label]) =>
      h('div', { class: 'mb-2' }, h('div', { class: 'f6 color-fg-muted', text: label }),
        h('pre', { class: 'gg-pre', 'data-milestone-field': key }, (key === 'description' ? revealText : revealHidden)(display(key, fields[key]))),
        key === 'title' && typeof fields.title === 'string' ? notes(fields.title) : null)));
  const open = saved?.open_issues, closed = saved?.closed_issues, total = open + closed;
  const validCounts = Number.isSafeInteger(open) && open >= 0 && Number.isSafeInteger(closed) && closed >= 0 && Number.isSafeInteger(total);
  const completion = h('div', { class: 'mb-3', 'data-milestone-progress': '' },
    h('h3', { class: 'f6 mb-1', text: 'Progress' }),
    validCounts
      ? [h('p', { class: 'f6 mb-1', text: `${closed} closed · ${open} open · ${total} total${total ? ` · ${Math.round(closed / total * 100)}% complete` : ' · No items counted'}` }),
        h('progress', { class: 'width-full', max: total || 1, value: closed, 'aria-label': 'Saved milestone completion', 'aria-valuetext': `${closed} closed, ${open} open, ${total} total` }),
]
      : h('p', { class: 'f6 color-fg-muted', text: 'Completion unavailable' }));
  const panel = h('section', { class: 'Box mb-3 min-width-0' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: deleting ? 'Milestone to delete' : creating ? 'New milestone' : 'Milestone' })),
    h('div', { class: 'Box-body min-width-0' },
      historical ? h('p', { class: 'f6 color-fg-muted', text: 'Retained review evidence; this does not show the current milestone on GitHub.' })
        : dirty ? h('p', { class: 'f6 color-fg-attention', text: 'Unsaved preview. Save changes and review them before approving.' }) : null,
      // The changes table above names what changes; the complete milestone is a disclosure, except for a new one.
      (cards => creating ? cards : h('details', { class: 'mb-3', 'data-review-disclosure': 'milestone-cards' }, h('summary', { class: 'f6', text: deleting ? 'Show the complete milestone' : 'Show the complete milestone, now and after approval' }), h('div', { class: 'mt-2' }, cards)))(h('div', { class: 'gg-compare' },
        creating ? card('saved-request', 'Request as saved', proposed(req.operation.draft))
          : saved ? card('current', historical ? 'On GitHub when reviewed' : 'Current on GitHub', { ...saved, 'due-on': saved.due_on })
            : h('p', { class: 'flash flash-warn', text: 'No milestone was retained in the saved GitHub snapshot.' }),
        deleting ? null
          : card('proposed', historical ? 'Reviewed change' : 'After approval', proposed(draft ?? {})))),
      deleting ? h('p', { class: 'f6', 'data-milestone-effect': '', text: 'Approval deletes this milestone. Closing issues or pull requests is not part of this approval.' }) : null,
      creating ? null : completion,
      h('p', { class: 'f6 color-fg-muted', text: 'Due dates are shown as entered, without timezone conversion.' }),
      ['milestone.close', 'milestone.reopen'].includes(req.type)
        ? h('p', { class: 'f6', 'data-milestone-effect': '', text: 'This approval changes the milestone state only. It does not close or reopen issues or pull requests.' }) : null));
  panel.style.overflowWrap = 'anywhere';
  return panel;
}
