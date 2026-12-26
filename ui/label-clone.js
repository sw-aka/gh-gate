// Saved approval evidence only; selectors/JSON edits use the standard Save flow.
export function labelClonePanel(req, draft, { h, revealHidden = value => value }) {
  const saved = req.operation?.snapshot?.labelClone;
  if (!saved) return h('p', { class: 'flash flash-error', text: 'Refresh to prepare the complete label clone plan.' });
  const visible = value => revealHidden(String(value ?? ''));
  const cell = value => h('td', { class: 'gg-cell-wrap' }, value);
  // `was` marks the values that differ from the current destination label.
  const mark = (differs) => differs ? h('span', { class: 'Label Label--attention ml-1', text: 'changes' }) : null;
  const values = (label, was) => label ? h('div', {},
    h('strong', {}, visible(label.name)), mark(was && was.name !== label.name),
    h('p', {}, `Color: #${label.color}`, mark(was && was.color !== label.color)),
    h('pre', { class: 'gg-pre gg-value-preview' }, visible(label.description ?? '')), mark(was && (was.description ?? '') !== (label.description ?? ''))) : 'Does not exist';
  const ACTIONS = { create: 'Create', update: 'Update', skip: 'Skip' };
  const STEP = { waiting: null, running: 'running', done: 'done', failed: 'failed', uncertain: 'outcome unknown' };
  const stepText = (status) => Object.hasOwn(STEP, status) ? STEP[status] : status;
  const evidence = saved.evidence, changed = JSON.stringify(draft) !== JSON.stringify(saved.intent);
  let step = 0;
  const count = action => saved.plan.filter(row => row.action === action).length;
  return h('section', { class: 'Box mb-3', 'aria-label': 'Label clone plan' },
    h('div', { class: 'Box-body' },
      h('p', { class: 'f5' }, 'Copies labels from ', h('strong', {}, visible(evidence.source.full_name)), ' to ', h('strong', {}, visible(evidence.destination.full_name)),
        `: ${count('create')} new, ${count('update')} updated, ${count('skip')} skipped. Labels that exist only in the destination are not changed.`),
      h('p', { text: saved.intent.force === true ? 'Labels with the same name in the destination get the source color and description; their name spelling is kept.' : 'Labels whose name already exists in the destination are skipped, including renamed labels that collide.' }),
      changed ? h('p', { class: 'flash flash-warn', text: 'Unsaved intent: save changes to re-prepare. The table still shows the saved plan, not the edited intent.' }) : null,
      h('table', { class: 'width-full' },
        h('thead', {}, h('tr', {}, ...['Action', 'Source label', 'Current destination', 'Destination after approval'].map(text => h('th', { text })))),
        h('tbody', {}, ...saved.plan.map(row => {
          const progress = row.action === 'skip' ? null : req.operation.steps?.[step++];
          return h('tr', { 'data-label-clone-action': row.action },
            // Step progress only once something ran; a waiting step says nothing new.
            cell(h('div', {}, ACTIONS[row.action] ?? row.action, progress && stepText(progress.status) ? ` (${stepText(progress.status)})` : '', progress?.error ? h('p', {}, visible(progress.error)) : null)),
            cell(values(row.source)), cell(values(row.before)), cell(row.action === 'skip' ? values(row.before) : values(row.after, row.before)));
        }))),
      saved.plan.length ? null : h('p', { text: 'The source has no labels. No writes are proposed.' }),
      h('details', { class: 'mt-2' }, h('summary', { text: 'Technical details' }),
        h('p', {}, 'Source: ', visible(evidence.source.full_name), ` (ID ${evidence.source.id}) → Destination: `, visible(evidence.destination.full_name), ` (ID ${evidence.destination.id})`),
        h('p', {}, 'GitHub account: ', visible(evidence.actor.login), ` (ID ${evidence.actor.id})`),
        h('p', { text: 'Any label change in either repository after review invalidates this plan. Each write rechecks both repositories and the account. GitHub has no conditional label write, so a small race remains after the final check. Partial or uncertain writes are never automatically replayed or recovered; inspect GitHub before a new request.' }))));
}
