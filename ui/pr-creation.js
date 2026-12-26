// Passive daemon-owned creation plan/progress. No networking or retry controls.
const fields = ['title', 'body', 'base', 'draft', 'maintainer-can-modify', 'reviewers', 'assignees', 'labels', 'milestone', 'projects'];
export function prCreationMatches(req, draft = req?.draft) {
  const plan = req?.prCreation?.plan;
  return Boolean(plan?.version === 1 && Number.isSafeInteger(plan.viewer?.id) && plan.viewer.id > 0 && /^[a-f0-9]{64}$/.test(req.prCreation.revision ?? '') && plan.repo === req.repo && Number.isSafeInteger(plan.repositoryId) && plan.repositoryId > 0 &&
    plan.head === req.head && plan.headSha === req.headSha && plan.baseSha === req.baseSha &&
    (req.headRepo === undefined || ['User', 'Organization'].includes(plan.headRepository?.ownerType)) &&
    plan.headRepository?.fullName?.toLowerCase() === req.headRepo &&
    fields.every((key) => JSON.stringify(plan.fields?.[key]) === JSON.stringify(draft?.[key])));
}
export function knownCreatedPr(req) {
  if (typeof req?.repo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo)) return null;
  const target = req.prCreation?.progress?.created;
  let number, raw;
  if (target) {
    const plan = req.prCreation?.plan;
    if (target.repo !== req.repo || target.repositoryId !== plan?.repositoryId || !Number.isSafeInteger(target.id) || target.id < 1 || !Number.isSafeInteger(target.number) || target.number < 1) return null;
    number = target.number; raw = target.url;
  } else {
    raw = req.result?.url;
    if (typeof raw !== 'string') return null;
    const match = /^https:\/\/github\.com\/(?:[^/]+)\/(?:[^/]+)\/pull\/([1-9]\d*)$/.exec(raw);
    if (!match || !Number.isSafeInteger(Number(match[1]))) return null;
    number = Number(match[1]);
  }
  if (typeof raw !== 'string') return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  const prefix = `/${req.repo}`;
  if (raw !== url.href || url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash ||
      url.pathname.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase() ||
      url.pathname.slice(prefix.length) !== `/pull/${number}`) return null;
  return { number, url: raw };
}
export function prCreationPanel(req, { h, revealHidden = (s) => s }, draft = req?.draft) {
  if (req?.type !== 'pr.create' || req.operation) return null;
  const plan = req.prCreation?.plan, progress = req.prCreation?.progress;
  const visible = (value) => revealHidden(String(value ?? '(none)'));
  const code = (value) => h('code', { class: 'gg-mono' }, visible(value));
  const known = knownCreatedPr(req);
  const header = h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'Pull request creation' }));
  // A request whose branch moved cannot be approved at all; the page says so once, at the top.
  if ((!plan || !/^[a-f0-9]{64}$/.test(req.prCreation?.revision ?? '')) && req.status === 'pending' && req.headRemoteSha !== req.headSha) return null;
  if (!plan || !/^[a-f0-9]{64}$/.test(req.prCreation?.revision ?? '')) return h('section', { class: 'Box mb-3 gg-pr-creation', 'aria-label': 'Pull request creation execution plan' }, header,
    h('div', { class: 'Box-body' }, h('p', { class: 'flash flash-warn mb-0', text: req.status === 'pending'
      ? 'The details of this pull request are not loaded yet. Refresh GitHub state before approving.'
      : 'This legacy history has no resolved creation plan. The request is closed and cannot be resumed or approved.' })));
  const pending = req.status === 'pending';
  const kinds = [plan.labels?.length ? 'labels' : null, plan.assignees?.length ? 'assignees' : null, plan.milestone ? 'the milestone' : null,
    plan.reviewers?.length || plan.teams?.length ? 'review requests' : null].filter(Boolean);
  const kindText = kinds.length > 1 ? `${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)}` : kinds[0];
  // The daemon records "uncertain" before it sends a step, so an answer that is still awaited is not a problem yet.
  const live = req.status === 'approved';
  const lead = pending ? 'Approving opens a pull request from ' : live ? 'Opening a pull request from ' : req.status === 'done' ? 'Opened a pull request from ' : 'Asked to open a pull request from ';
  // The acting account is named once, in the identity line under the title.
  const statement = h('p', { class: 'mb-2' }, lead, code(plan.headRepository ? `${plan.headRepository.fullName}:${plan.head}` : plan.head), ' into ',
    code(plan.headRepository ? `${plan.repo}:${plan.fields.base}` : plan.fields.base), '.');
  const steps = progress?.steps ?? [];
  const started = steps.some((step) => step.status === 'running' || step.status === 'failed' || step.outcome === 'uncertain');
  const outcome = (step) => step.outcome === 'confirmed' ? 'Done on GitHub' : live && step.status === 'running' ? 'Waiting for GitHub to answer' : step.outcome === 'uncertain' ? 'Outcome unknown; check GitHub before another action' : pending ? 'Not started' : 'Not run';
  // A step that never ran on a closed request is "not run", not "waiting".
  // A step that may or may not have reached GitHub is not called failed.
  const stepStatus = (step) => step.outcome === 'uncertain' && step.status === 'failed' ? 'outcome unknown'
    : step.status === 'waiting' ? pending ? 'not started' : live ? 'waiting' : 'not run' : step.status;
  const stepList = steps.length ? h('ol', { class: 'list-style-none gg-execution-steps' }, steps.map((step) => h('li', { class: `gg-execution-step is-${['waiting', 'running', 'done', 'failed'].includes(step.status) ? step.status : 'waiting'}` },
    h('div', null, h('strong', null, visible(step.label)), ' ', h('span', { class: 'Label' }, visible(stepStatus(step))),
      !pending && step.status === 'waiting' ? null : h('p', { class: 'f6 mt-1 mb-1' }, outcome(step)), step.error ? h('pre', { class: 'gg-pre color-fg-danger' }, visible(step.error)) : null)))) : null;
  const row = (label, ...value) => [h('dt', { text: label }), h('dd', null, ...value)];
  const ids = (entries, key) => entries?.length ? entries.map((item, i) => [i ? ', ' : '', code(item[key]), ' (ID ', code(item.id), ')']) : null;
  const identities = [['Labels', ids(plan.labels, 'name')], ['Assignees', ids(plan.assignees, 'login')], ['Reviewers', ids(plan.reviewers, 'login')], ['Teams', ids(plan.teams, 'slug')],
    ['Milestone', plan.milestone ? [visible(plan.milestone.title), ' (number ', code(plan.milestone.number), ', ID ', code(plan.milestone.id), ')'] : null]].filter(([, value]) => value);
  const technical = h('details', { class: 'f6 color-fg-muted mt-2' }, h('summary', { text: 'Technical details' }),
    h('dl', { class: 'gg-kv mt-2' },
      row('Repository', code(plan.repo), ' · Repository ID: ', code(plan.repositoryId)),
      plan.headRepository ? row('Head repository', code(plan.headRepository.fullName), ' · Repository ID: ', code(plan.headRepository.id), ' · Node ID: ', code(plan.headRepository.nodeId)) : null,
      row('Head', code(plan.head), ' at ', code(plan.headSha)),
      row('Base', code(plan.fields.base), ' at ', code(plan.baseSha)),
      row('Acting account', plan.viewer ? [code(plan.viewer.login), ' · User ID: ', code(plan.viewer.id)] : 'Not recorded in this legacy plan'),
      ...identities.map(([label, value]) => row(label, ...value))),
    known ? h('p', { class: 'mt-2 mb-1' }, 'Created by this request: ', h('a', { href: known.url, target: '_blank', rel: 'noopener noreferrer', text: `#${known.number}` })) : null,
    started ? null : stepList,
    h('p', { class: 'mt-2 mb-0', text: 'Each step is a separate write. Completed steps stay applied if a later step fails. An uncertain outcome is never retried automatically.' }));
  return h('section', { class: 'Box mb-3 gg-pr-creation', 'aria-label': 'Pull request creation execution plan' }, header,
    h('div', { class: 'Box-body' },
      !plan.viewer ? h('p', { class: 'flash flash-warn', text: pending ? 'This legacy plan has no pinned acting account. Use Refresh GitHub state and check the account before approving.' : 'This historical plan did not retain an acting account. The request is closed and cannot be resumed.' }) : null,
      pending && plan.viewer && !prCreationMatches(req, draft) ? h('p', { class: 'flash flash-warn', text: 'Save changes and review the updated plan before approving.' }) : null,
      statement,
      pending && kinds.length ? h('p', { class: 'f6 color-fg-muted mb-0', text: `Then adds ${kindText} as separate steps. If one fails, the pull request still exists.` }) : null,
      started ? stepList : null,
      technical));
}
