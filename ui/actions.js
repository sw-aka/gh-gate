// Passive, text-only Actions context. Save/approve and editable intent belong to the app.
import { registerScreen, changeRow, removed } from './screen.js';
const RUN_STATUS = { queued: 'Queued', in_progress: 'In progress', completed: 'Completed', waiting: 'Waiting', requested: 'Requested', pending: 'Pending' };
const WORKFLOW_STATE = { active: 'Enabled', disabled_manually: 'Disabled', disabled_inactivity: 'Disabled (inactive)', disabled_fork: 'Disabled (fork)', deleted: 'Deleted' };
const runStatus = run => [RUN_STATUS[run.status] ?? run.status, run.conclusion].filter(Boolean).join(', ');
const workflowState = state => WORKFLOW_STATE[state] ?? state;
const short = sha => String(sha ?? '').slice(0, 7);

export function actionChanges(req, draft) {
  const saved = req.operation?.snapshot?.actions;
  if (!saved) return [];
  const same = JSON.stringify(draft) === JSON.stringify(saved.intent);
  const after = value => same ? value : 'Save changes to validate selection and reload evidence';
  if (req.type === 'workflow.enable' || req.type === 'workflow.disable') return [['Workflow state', workflowState(saved.workflow.state), after(req.type === 'workflow.enable' ? 'Enabled' : 'Disabled')]];
  if (req.type === 'workflow.run') return [changeRow(`New run of ${saved.workflow.name}`, undefined, after(`On ${saved.ref.name} at ${short(saved.ref.sha)}`)), changeRow('Inputs including defaults', undefined, after(JSON.stringify(saved.dispatch.effective, null, 2)))];
  if (req.type === 'cache.delete') return saved.caches.length ? saved.caches.map(c => [`Cache ${c.key}`, `On ${c.ref}, ${c.size_in_bytes} bytes (cache ${c.id})`, after(removed('Deleted permanently'))]) : [['Caches', 'No matching caches', after('No deletion required')]];
  if (req.type === 'run.cancel') return [['Run state', RUN_STATUS[saved.run.status] ?? saved.run.status, after(draft.force ? 'Force cancellation requested; bypasses always()' : 'Cancellation requested')]];
  if (req.type === 'run.delete') return [changeRow('Workflow run', `Run ${saved.run.id}, ${runStatus(saved.run)}`, after('Run and logs deleted permanently'), { tone: 'remove' })];
  const jobName = rerunRuns(saved).flatMap(v => v.jobs ?? []).find(j => String(j.id) === String(draft.job))?.name;
  const selection = draft.job ? `${jobName ? `job ${jobName} (${draft.job})` : `job ${draft.job}`} and jobs that depend on it` : draft.failed ? 'Failed, cancelled and timed out jobs, and jobs that depend on them' : 'All jobs';
  return [...rerunRuns(saved).map(v => [saved.runs ? `Jobs to rerun in run ${v.run.id}` : 'Jobs to rerun', `Attempt ${v.run.run_attempt}: ${runStatus(v.run)}`, after(`Attempt ${v.run.run_attempt + 1}: ${selection}`)]),
    ...(draft.debug ? [changeRow('Debug logging', undefined, after('On for the new attempt'), { absent: 'Off' })] : [])];
}

// A several-run rerun saves `runs`; a single run keeps the original top-level shape.
function rerunRuns(saved) {
  return saved.runs ?? (saved.run ? [{ run: saved.run, workflow: saved.workflow, code: saved.code, jobs: saved.jobs }] : []);
}

export function actionsPanel(req, { h, revealHidden = v => v }, draft = req.operation?.draft) {
  const saved = req.operation?.snapshot?.actions;
  if (!saved) return null;
  const code = value => h('code', { class: 'gg-mono' }, revealHidden(String(value)));
  // Labels can be GitHub text too (a reusable workflow path): reveal hidden characters in both parts.
  const line = (label, value) => h('p', { class: 'f6 mb-1' }, revealHidden(String(label)), ': ', code(value));
  // One resource's workflow, run, jobs and workflow file. A repeated workflow file is listed once.
  const resourceBlock = ({ workflow, run, ref, jobs, code: file }, repeatedFile) => [
    workflow ? h('p', { class: 'mb-1' }, h('strong', null, revealHidden(workflow.name)), ' ', h('span', { class: 'Label' }, revealHidden(workflowState(workflow.state))), ' ', h('span', { class: 'f6 color-fg-muted' }, revealHidden(workflow.path))) : null,
    run ? h('p', { class: 'mb-1' }, h('strong', null, revealHidden(run.name)), ` run ${run.id}`, run.run_attempt > 1 ? `, attempt ${run.run_attempt}` : '', ' ', h('span', { class: 'Label' }, revealHidden(runStatus(run))),
      ' ', h('span', { class: 'f6 color-fg-muted' }, 'triggered by ', revealHidden(run.event), ' at ', code(short(run.head_sha)))) : null,
    ref ? h('p', { class: 'f6 mb-1' }, 'Branch or tag: ', code(ref.name), ' @ ', code(short(ref.sha))) : null,
    jobs ? h('div', { class: 'mt-2' }, h('p', { class: 'f6 text-bold mb-1', text: `Jobs in attempt ${run?.run_attempt ?? ''}`.trim() }),
      h('ul', { class: 'f6 ml-3' }, ...jobs.map(j => h('li', null, revealHidden(j.name), ` (job ${j.id}): `, revealHidden(String(j.conclusion ?? j.status)))))) : null,
    file ? h('details', { class: 'mt-2' }, h('summary', { text: repeatedFile ? `Workflow file ${file.path ?? ''} (same as above)`.trim() : `Workflow file ${file.path ?? ''}`.trim() }), repeatedFile ? null : h('pre', { class: 'gg-pre gg-mono' }, revealHidden(file.content))) : null,
  ];
  const run = saved.run, workflow = saved.workflow, many = saved.runs ?? null;
  const runName = run ? [revealHidden(run.name), ` run ${run.id}`] : many ? [`${many.length} runs`] : [];
  const caches = saved.caches ?? [];
  const summary = {
    'run.cancel': () => ['Cancels ', ...runName, '. ', draft?.force ? 'Force cancel skips always() conditions, so cleanup steps may not run.' : 'Running jobs may take a moment to stop.'],
    'run.delete': () => ['Deletes ', ...runName, ' and its logs.'],
    'run.rerun': () => ['Starts a new attempt of ', ...runName, many ? ', each with its original commit and event' : ' with its original commit and event', '. Selected jobs and jobs that depend on them run code, can use secrets and deploy, and use billed minutes.'],
    'workflow.enable': () => ['Enables workflow ', revealHidden(workflow.name), '. It runs again on its triggers and can be started manually, which can run code, use secrets and deploy.'],
    'workflow.disable': () => ['Disables workflow ', revealHidden(workflow.name), '. It stops running on its triggers; runs already in progress are not cancelled.'],
    'workflow.run': () => ['Runs workflow ', revealHidden(workflow.name), ' on ', revealHidden(saved.ref.name), ' with the inputs shown above. The run can run code, use secrets, deploy and use billed minutes.'],
    'cache.delete': () => caches.length ? [`Deletes ${caches.length === 1 ? 'this Actions cache' : `these ${caches.length} Actions caches`}. Caches created later are not deleted, and later runs rebuild what they need.`] : ['No caches match, so nothing is deleted.'],
  }[req.type];
  // Highlight only consequences a person cannot undo or that run code.
  const technical = {
    'run.rerun': 'Mutable action and reusable workflow references can resolve to changed code; the workflow file is the one at the run’s head commit, not a complete dependency audit.',
    'workflow.run': 'GitHub accepts a branch or tag name without an atomic expected-SHA condition: the ref is checked again just before dispatch but can still move before GitHub uses it.',
    'cache.delete': 'Only the cache IDs listed are deleted, one at a time; new caches are never added. A partial or uncertain attempt stops and is not retried automatically.',
  }[req.type];
  return h('section', { class: 'Box mb-3 gg-actions', 'aria-label': 'Actions approval evidence' },
    h('div', { class: 'Box-body' },
      // Plain text: the red notice under the title already states the consequence (rule 3).
      summary ? h('p', { class: 'mb-3' }, ...summary()) : null,
      JSON.stringify(saved.intent) !== JSON.stringify(draft) ? h('p', { class: 'flash flash-warn mb-3', text: 'Intent has changed. Save to validate it and load fresh details. The details below still describe the saved selection.' }) : null,
      req.status === 'failed' ? h('p', { class: 'flash flash-warn mb-3', text: 'Check the execution steps and GitHub before creating a new request. An uncertain write is not automatically retried.' }) : null,
      ...(many ? many.map((v, i) => h('div', { class: 'mb-3' }, ...resourceBlock(v, many.slice(0, i).some(o => o.code?.blob === v.code?.blob)))) : resourceBlock(saved, false)),
      caches.length ? h('ul', { class: 'f6 ml-3 mt-2' }, ...caches.map(c => h('li', null, code(c.key), ' on ', code(c.ref), `, ${c.size_in_bytes} bytes`))) : null,
      h('details', { class: 'mt-2' }, h('summary', { text: 'Technical details' }),
        technical ? h('p', { class: 'f6', text: technical }) : null,
        line('Repository', `${saved.repository.full_name} (ID ${saved.repository.id})`),
        line('Authenticated account', saved.actor ? `${saved.actor.login} (ID ${saved.actor.id}, node ${saved.actor.node_id})` : 'Not recorded; refresh before approval'),
        workflow ? line('Workflow', `${workflow.name} (ID ${workflow.id}, ${workflow.path}, ${workflow.state})`) : null,
        ...(many ?? (run ? [{ run }] : [])).flatMap(({ run }) => [line('Run', `${run.name} (ID ${run.id}, attempt ${run.run_attempt}, ${run.status}/${run.conclusion ?? 'pending'})`),
          line('Run code', `${run.head_repository.full_name}@${run.head_sha}; event ${run.event}; workflow ${run.path}`)]),
        saved.ref ? line('Selected ref and commit', `${saved.ref.name} @ ${saved.ref.sha}`) : null,
        ...(many ?? (run ? [{ run, code: saved.code }] : [])).flatMap(({ run, code: file }) => [
          run.referenced_workflows?.length ? [h('p', { class: 'f6 mb-1', text: many ? `Reusable workflows reported by GitHub for run ${run.id}:` : 'Reusable workflows reported by GitHub:' }), ...run.referenced_workflows.map(v => line(v.path, `${v.sha}${v.ref ? ` (${v.ref})` : ''}`))] : null,
          file ? line(many ? `Workflow file blob for run ${run.id}` : 'Workflow file blob', `${file.blob} at ${file.commit}`) : null]),
        !run && !many && saved.code ? line('Workflow file blob', `${saved.code.blob} at ${saved.code.commit}`) : null,
        saved.dispatch ? [h('p', { class: 'f6 mb-1', text: 'Input definitions and defaults:' }), h('pre', { class: 'gg-pre' }, revealHidden(JSON.stringify(saved.dispatch.definitions, null, 2)))] : null,
        caches.map(c => line(`Cache ${c.id}`, `${c.key}; ${c.ref}; ${c.size_in_bytes} bytes; version ${c.version}; created ${c.created_at}`)))));
}

// The run or workflow in the identity line (rule 1), so titles need no bare number.
registerScreen(['run.cancel', 'run.delete', 'run.rerun'], { identity: (req) => {
  const saved = req.operation?.snapshot?.actions;
  return saved?.run ? { object: `${saved.run.name} run ${saved.run.id}` } : saved?.runs ? { object: `${saved.runs.length} runs` } : {};
} });
registerScreen(['workflow.enable', 'workflow.disable', 'workflow.run'], { identity: (req) => {
  const workflow = req.operation?.snapshot?.actions?.workflow;
  return workflow ? { object: `workflow ${workflow.name}` } : {};
} });
