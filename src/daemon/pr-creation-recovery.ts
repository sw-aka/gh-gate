// Read-only reconciliation of a retained creation target. Never creates or retries a PR.
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { GateRequest } from '../shared/types.ts';
import type { RecoveryItem } from '../shared/recovery.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { Candidate } from './recovery.ts';
import { assertHeadRepository, matchesFields, matchesMaintainerEdit, initialProgress, qualifiedHead } from './pr-creation.ts';
import { forkRepositories } from './pr-fork-head.ts';
import { HttpError } from './gate.ts';
import { parseStack } from '../shared/stack.ts';
import * as identity from './github-identity.ts';
import * as github from './github.ts';

const PAGE = 100, LIMIT = 1000, RAW_PAGE_BYTES = 512 * 1024;
const login = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const sha = /^[a-f0-9]{40}$/;
function fail(message: string): never { throw new Error(message); }
const equal = (a: unknown, b: unknown, message: string) => { if (!isDeepStrictEqual(a, b)) fail(message); };
function web(raw: unknown, repo: string, number: number, hash = ''): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return undefined; }
  const prefix = `/${repo}`;
  return raw === parsed.href && parsed.origin === 'https://github.com' && !parsed.username && !parsed.password && !parsed.search
    && parsed.hash === hash && parsed.pathname.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
    && parsed.pathname.slice(prefix.length) === `/pull/${number}` ? raw : undefined;
}
export interface CreationRecovery {
  supported: boolean;
  items: RecoveryItem[];
  evidence: unknown;
  fields?: OperationFields;
  target?: string;
  expected?: Candidate['expected'];
}
export interface StackCreationRecovery extends CreationRecovery { notDispatched: boolean; retainedTarget: boolean }
type LayerCreation = NonNullable<NonNullable<GateRequest['operation']>['prCreations']>[number];
export function stackCreationNotDispatched(entry: LayerCreation | undefined): boolean {
  if (!entry) return false;
  try {
    const progress = entry.progress, expected = initialProgress(entry.plan);
    return progress?.version === 1 && progress.created === null && Array.isArray(progress.steps) && progress.steps.length === expected.steps.length
      && progress.steps.every((step, i) => step.key === expected.steps[i].key && step.outcome === 'not-dispatched' && ['waiting', 'running', 'failed'].includes(step.status));
  } catch { return false; }
}
type CreationSource = Pick<GateRequest, 'repo' | 'head' | 'headSha' | 'baseSha' | 'headRepo' | 'draft' | 'prCreation' | 'result'>;

/** Durable layer progress, never an empty head search, establishes dispatch history. */
export async function inspectStackCreationLayer(source: GateRequest, index: number, retained?: LayerCreation): Promise<StackCreationRecovery> {
  const entry = retained ?? source.operation?.prCreations?.[index], pinned = source.operation?.snapshot.branches?.[index];
  const layer = parseStack(String(source.operation?.draft.plan), source.type === 'stack.sync').branches[index];
  const target = entry?.progress?.created;
  const url = target ? web(target.url, source.repo, target.number) : undefined;
  const blocked = (detail: string, state: RecoveryItem['state'] = 'uncertain'): StackCreationRecovery => ({ supported: true, notDispatched: false, retainedTarget: Boolean(target), evidence: { entry: entry ?? null },
    items: [{ key: 'creation-outcome', title: 'Layer creation outcome', state, detail, ...(url ? { url } : {}) }] });
  if (!entry) return blocked('No durable per-layer creation progress was retained. Absence from a PR search cannot prove that a write was not dispatched.');
  const expectedFields = layer && pinned ? { title: layer.title, body: layer.body, base: pinned.base, draft: layer.draft, labels: [], assignees: [], reviewers: [], milestone: null, projects: [] } : null;
  if (!expectedFields || !matchesFields(entry.plan, expectedFields) || entry.plan.headRepository || entry.plan.repo !== source.repo || entry.plan.head !== layer.head
    || entry.plan.headSha !== pinned.new_sha || entry.plan.baseSha !== pinned.base_sha
    || (pinned.creationPlan && !isDeepStrictEqual(entry.plan, pinned.creationPlan))) return blocked('The retained layer creation plan does not match its approved content, identities or commit pins.', 'blocked');
  if (source.type === 'stack.sync' && target && (target.number !== layer.number || target.id !== pinned.pr?.pr?.id)) return blocked('The retained target does not identify the originally numbered sync PR.', 'blocked');
  if (target) {
    const result = await inspectCreation({ repo: source.repo, head: entry.plan.head, headSha: entry.plan.headSha, baseSha: entry.plan.baseSha,
      draft: structuredClone(entry.plan.fields) as GateRequest['draft'], result: { url: target.url, edited: false },
      prCreation: { plan: entry.plan, revision: createHash('sha256').update(JSON.stringify(entry.plan)).digest('hex'), progress: entry.progress } });
    return { ...result, evidence: { entry, live: result.evidence }, notDispatched: false, retainedTarget: true };
  }
  if (!stackCreationNotDispatched(entry)) {
    return blocked('Creation may already have been dispatched. No retained ID or empty search permits another PR creation; inspect the outcome manually.');
  }
  try {
    const repository = await github.api(`repos/${source.repo}`);
    identity.repositoryIdentity(repository, source.repo);
    if (repository.id !== entry.plan.repositoryId) fail('The retained repository ID changed');
  } catch { return blocked('The original repository identity could not be confirmed before considering undispatched work.', 'blocked'); }
  return { supported: true, evidence: { entry }, notDispatched: true, retainedTarget: false,
    items: [{ key: 'creation-dispatch', title: 'Layer creation dispatch', state: 'remaining', detail: 'Durable per-layer checkpoints confirm creation was not dispatched. A bounded current-state check and fresh approval are still required.' }] };
}
function user(value: any) {
  identity.positiveId(value?.id);
  if (value.type !== 'User' || typeof value.login !== 'string' || !login.test(value.login)
    || value.url !== `https://api.github.com/users/${value.login}` || value.html_url !== `https://github.com/${value.login}`) fail('GitHub user identity is missing or ambiguous');
  return { id: value.id as number, login: value.login as string };
}
function array(raw: any, limit = LIMIT): any[] {
  if (!Array.isArray(raw) || raw.length > limit) fail('GitHub metadata list is missing or exceeds the inspection bound');
  return raw;
}
type Read = (path: string) => Promise<any>;
class RecoveryReadRefusal extends Error {}
async function reviews(root: string, repo: string, number: number, read: Read) {
  const result: { id: number; author: ReturnType<typeof user>; state: string; commit: string | null }[] = [];
  const seen = new Set<number>();
  for (let page = 1; page <= LIMIT / PAGE + 1; page++) {
    const raw = await read(`${root}/pulls/${number}/reviews?per_page=${PAGE}&page=${page}`);
    if (Buffer.byteLength(JSON.stringify(raw)) > RAW_PAGE_BYTES) fail('Review history page exceeds the inspection byte bound');
    const values = array(raw, PAGE);
    for (const value of values) {
      identity.positiveId(value?.id);
      if (seen.has(value.id) || result.length >= LIMIT) fail('Review history is incomplete, repeated or exceeds the 1000-review bound');
      seen.add(value.id);
      identity.apiIdentity(value.pull_request_url, repo, `/pulls/${number}`);
      if (!web(value.html_url, repo, number, `#pullrequestreview-${value.id}`)) fail('Review history canonical identity changed');
      if (!['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(value.state)) fail('Review state is ambiguous');
      if (value.state !== 'PENDING' && (typeof value.submitted_at !== 'string' || !Number.isFinite(Date.parse(value.submitted_at)) || !sha.test(value.commit_id))) fail('Submitted review history is incomplete');
      if (value.state === 'PENDING' && value.commit_id !== null && !sha.test(value.commit_id)) fail('Pending review commit is malformed');
      result.push({ id: value.id, author: user(value.user), state: value.state, commit: value.commit_id });
    }
    if (values.length < PAGE) return result;
  }
  fail('Review history cannot be proven complete within the inspection bound');
}
async function labels(root: string, repo: string, number: number, read: Read) {
  const result: { id: number; name: string }[] = [], seen = new Set<number>();
  for (let page = 1; page <= LIMIT / PAGE + 1; page++) {
    const values = array(await read(`${root}/issues/${number}/labels?per_page=${PAGE}&page=${page}`), PAGE);
    for (const value of values) {
      identity.labelIdentity(value, repo, value?.name);
      if (seen.has(value.id) || result.length >= LIMIT) fail('Label memberships are incomplete or repeated');
      seen.add(value.id); result.push({ id: value.id, name: value.name });
    }
    if (values.length < PAGE) return result.sort((a, b) => a.id - b.id);
  }
  fail('Label memberships exceed the inspection bound');
}

function matchesSource(source: CreationSource, saved: NonNullable<CreationSource['prCreation']>): boolean {
  const { plan } = saved;
  return matchesFields(plan, source.draft) && plan.repo === source.repo && plan.head === source.head
    && plan.headSha === source.headSha && plan.baseSha === source.baseSha && plan.headRepository?.fullName.toLowerCase() === source.headRepo
    && saved.revision === createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

/** Search results can point the human to a PR. Attribution requires a retained created ID. */
async function findForkCandidate(source: CreationSource, read: Read): Promise<string | undefined> {
  const saved = source.prCreation;
  if (!saved?.plan.headRepository || !matchesSource(source, saved)
    || !saved.progress.steps.some(step => step.key === 'create' && step.outcome === 'uncertain')) return undefined;
  const { plan } = saved, repo = source.repo;
  const query = new URLSearchParams({ state: 'all', head: qualifiedHead(plan), per_page: String(PAGE) });
  const pulls = await read(`repos/${repo}/pulls?${query}`);
  if (!Array.isArray(pulls) || pulls.length >= PAGE) return undefined;
  const candidates = pulls.filter(pr => pr?.head?.repo?.id === plan.headRepository!.id
    && pr.head.ref === plan.head && pr.head.sha === plan.headSha && pr.base?.repo?.id === plan.repositoryId
    && pr.base.ref === plan.fields.base && pr.base.sha === plan.baseSha);
  if (candidates.length !== 1) return undefined;
  const [candidate] = candidates;
  identity.pullIdentity(candidate, repo, candidate.number);
  const pr = await read(`repos/${repo}/pulls/${candidate.number}`);
  identity.pullIdentity(pr, repo, candidate.number);
  assertHeadRepository(pr.head.repo, plan);
  if (pr.id !== candidate.id || pr.head.ref !== plan.head || pr.head.sha !== plan.headSha || pr.base.repo.id !== plan.repositoryId
    || pr.base.ref !== plan.fields.base || pr.base.sha !== plan.baseSha || pr.state !== 'open' || pr.merged !== false
    || pr.title !== plan.fields.title || (pr.body ?? '') !== plan.fields.body || pr.draft !== plan.fields.draft
    || pr.user?.id !== plan.viewer?.id || !matchesMaintainerEdit(plan, pr.maintainer_can_modify)) return undefined;
  return web(pr.html_url, repo, pr.number);
}

/** Only a daemon-retained canonical target establishes attribution to this creation. */
export async function inspectCreation(source: CreationSource, beforeRead?: () => Promise<void>): Promise<CreationRecovery> {
  const saved = source.prCreation, target = saved?.progress.created;
  const policy = beforeRead && (async () => {
    try { await beforeRead(); }
    catch (error) { throw new RecoveryReadRefusal('Recovery read refused by policy', { cause: error }); }
  });
  const read: Read = path => github.api(path, 'GET', undefined, policy);
  const numberFromResult = typeof source.result?.url === 'string' ? /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/([1-9]\d*)$/.exec(source.result.url)?.[1] : undefined;
  const safeUrl = typeof target?.number === 'number' && target.number > 0 && Number.isSafeInteger(target.number)
    ? web(target.url, source.repo, target.number)
    : numberFromResult ? web(source.result?.url, source.repo, Number(numberFromResult)) : undefined;
  const items: RecoveryItem[] = [];
  const item = (key: string, title: string, state: RecoveryItem['state'], detail: string) => items.push({ key, title, state, detail, ...(safeUrl ? { url: safeUrl } : {}) });
  if (!saved || !target) {
    let candidate: string | undefined;
    try { candidate = await findForkCandidate(source, read); }
    catch (error) {
      if (error instanceof RecoveryReadRefusal) throw error.cause;
      if (error instanceof HttpError) throw error;
      // An incomplete search cannot prove any outcome.
    }
    if (candidate) items.push({ key: 'possible-fork-pr', title: 'Possible created fork PR', state: 'uncertain', detail: 'GitHub returned a PR that matches the approved fork, branches and content. Inspect it before taking further action.', url: candidate });
    item('creation-target', 'Creation outcome unknown', 'uncertain', 'No validated created target was retained. An empty search cannot prove that creation failed. Inspect GitHub manually; recovery never prepares another PR creation.');
    return { supported: false, items, evidence: { target: null, ...(candidate ? { candidate } : {}) } };
  }
  let evidence: any = { target };
  try {
    const plan = saved.plan, repo = source.repo, root = `repos/${repo}`, number = target.number;
    if (!matchesSource(source, saved)) fail('The retained creation plan no longer matches the approved request');
    identity.positiveId(target.id); identity.positiveId(number);
    if (target.repo !== repo || target.repositoryId !== plan.repositoryId || !web(target.url, repo, number)) fail('The retained created target is not canonical');
    const repository = plan.headRepository
      ? (await forkRepositories(read, repo, plan.headRepository.fullName, plan.headRepository)).base : await read(root);
    identity.repositoryIdentity(repository, repo);
    if (repository.id !== plan.repositoryId || repository.archived === true) fail('Repository identity or writable state changed');
    const pr = await read(`${root}/pulls/${number}`), issue = await read(`${root}/issues/${number}`);
    identity.pullIdentity(pr, repo, number); identity.issueIdentity(issue, repo, number, 'pr');
    identity.apiIdentity(pr.url, repo, `/pulls/${number}`); identity.apiIdentity(issue.url, repo, `/issues/${number}`);
    identity.apiIdentity(pr.issue_url, repo, `/issues/${number}`); identity.apiIdentity(issue.pull_request?.url, repo, `/pulls/${number}`);
    if (plan.headRepository) assertHeadRepository(pr.head?.repo, plan);
    for (const side of plan.headRepository ? ['base'] : ['head', 'base']) {
      identity.repositoryIdentity(pr[side]?.repo, repo);
      if (pr[side].repo.id !== plan.repositoryId) fail('PR repository identity changed');
    }
    if (pr.id !== target.id || pr.state !== 'open' || pr.merged !== false || issue.state !== 'open'
      || pr.head.ref !== plan.head || pr.head.sha !== plan.headSha || pr.base.ref !== plan.fields.base || pr.base.sha !== plan.baseSha) fail('Created PR identity, state, head or base changed');
    if (pr.title !== plan.fields.title || (pr.body ?? '') !== plan.fields.body || pr.draft !== plan.fields.draft
      || !matchesMaintainerEdit(plan, pr.maintainer_can_modify)
      || issue.title !== plan.fields.title || (issue.body ?? '') !== plan.fields.body) fail('Created PR approved content changed');
    const refs = [[source.headRepo ?? repo, plan.head, plan.headSha], [repo, plan.fields.base, plan.baseSha]];
    for (const [branchRepo, name, commit] of refs) {
      const branch = await read(`repos/${branchRepo}/branches/${encodeURIComponent(name)}`);
      if (branch?.name !== name || branch.commit?.sha !== commit) fail('Reviewed branch moved or vanished');
    }
    if (plan.viewer) equal(user(pr.user), plan.viewer, 'Created PR author changed from the approved viewer');
    const currentLabels = await labels(root, repo, number, read);
    const assignees = array(issue.assignees, 100).map(user).sort((a, b) => a.id - b.id);
    const requested = array(pr.requested_reviewers, 100).map(user).sort((a, b) => a.id - b.id);
    const teams = array(pr.requested_teams, 100).map((value) => {
      identity.positiveId(value?.id);
      if (typeof value.slug !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value.slug)) fail('Requested team identity is ambiguous');
      return { id: value.id as number, slug: value.slug as string };
    }).sort((a, b) => a.id - b.id);
    const remaining: OperationFields = {};
    const add = (key: string, value: string) => { const names = remaining[key] as string[] | undefined; remaining[key] = [...(names ?? []), value]; };
    evidence = { target, repositoryId: repository.id, issueId: issue.id, content: { title: pr.title, body: pr.body ?? '', draft: pr.draft }, head: { ref: pr.head.ref, sha: pr.head.sha, ...(plan.headRepository ? { repository: plan.headRepository } : {}) }, base: { ref: pr.base.ref, sha: pr.base.sha }, labels: currentLabels, assignees, requested, teams, milestone: issue.milestone ?? null };
    for (const label of plan.labels) {
      const live = await read(`${root}/labels/${encodeURIComponent(label.name)}`);
      identity.labelIdentity(live, repo, label.name);
      equal({ id: live.id, name: live.name }, label, 'Reviewed label identity changed');
      const present = currentLabels.some((value) => value.id === label.id && value.name === label.name);
      item(`label-${label.id}`, `Label: ${label.name}`, present ? 'complete' : 'remaining', present ? 'The reviewed label is already applied.' : 'Only this absent reviewed label will be added.');
      if (!present) add('add-label', label.name);
    }
    for (const [key, values, current] of [['assignee', plan.assignees, assignees], ['reviewer', plan.reviewers, requested]] as const) {
      for (const value of values) {
        equal(user(await read(`users/${encodeURIComponent(value.login)}`)), value, `Reviewed ${key} identity changed`);
        if (current.some((entry) => entry.login.toLowerCase() === value.login.toLowerCase() && entry.id !== value.id)) fail(`Current ${key} identity changed`);
      }
    }
    for (const value of plan.assignees) {
      const present = assignees.some((entry) => entry.id === value.id);
      item(`assignee-${value.id}`, `Assignee: ${value.login}`, present ? 'complete' : 'remaining', present ? 'The reviewed user is already assigned.' : 'Only this absent reviewed assignee will be added.');
      if (!present) add('add-assignee', value.login);
    }
    if (plan.milestone) {
      const live = await read(`${root}/milestones/${plan.milestone.number}`);
      identity.milestoneIdentity(live, repo, plan.milestone.number); identity.positiveId(live.id);
      equal({ id: live.id, number: live.number, title: live.title }, plan.milestone, 'Reviewed milestone identity changed');
      if (issue.milestone) {
        identity.milestoneIdentity(issue.milestone, repo, issue.milestone.number);
        equal({ id: issue.milestone.id, number: issue.milestone.number, title: issue.milestone.title }, plan.milestone, 'A different milestone is selected; recovery will not overwrite it');
        item('milestone', 'Milestone', 'complete', 'The reviewed milestone is already selected.');
      } else {
        if (live.state !== 'open') fail('The absent reviewed milestone is no longer open');
        remaining.milestone = plan.milestone.title;
        item('milestone', 'Milestone', 'remaining', 'The absent reviewed milestone can be selected without overwriting another milestone.');
      }
    }
    const missingReviewers = plan.reviewers.filter((value) => !requested.some((entry) => entry.id === value.id));
    const history = missingReviewers.length ? await reviews(root, repo, number, read) : [];
    evidence.reviews = history;
    for (const value of plan.reviewers) {
      if (history.some((entry) => entry.author.login.toLowerCase() === value.login.toLowerCase() && entry.author.id !== value.id)) fail('Submitted reviewer identity changed');
      const pending = requested.some((entry) => entry.id === value.id), fulfilled = history.some((entry) => entry.author.id === value.id && entry.state !== 'PENDING');
      item(`reviewer-${value.id}`, `Reviewer: ${value.login}`, pending || fulfilled ? 'complete' : 'remaining', pending ? 'This review request is already pending.' : fulfilled ? 'This reviewer has already submitted a review; recovery will not request another.' : 'Complete bounded review history confirms no submitted review from this user.');
      if (!pending && !fulfilled) add('add-reviewer', value.login);
    }
    for (const value of plan.teams) {
      const live = await read(`orgs/${repo.split('/')[0]}/teams/${encodeURIComponent(value.slug)}`);
      if (live?.id !== value.id || live.slug !== value.slug || live.organization?.login?.toLowerCase() !== repo.split('/')[0]
        || live.url !== `https://api.github.com/teams/${value.id}` || typeof live.html_url !== 'string' || live.html_url.toLowerCase() !== `https://github.com/orgs/${repo.split('/')[0]}/teams/${value.slug}`.toLowerCase()
        || new URL(live.html_url).href !== live.html_url) fail('Reviewed team identity changed');
      const present = teams.some((entry) => entry.id === value.id && entry.slug === value.slug);
      item(`team-${value.id}`, `Reviewer team: ${value.slug}`, present ? 'complete' : 'uncertain', present ? 'The reviewed team request is still pending.' : 'A missing team request may already have been fulfilled by a member. Inspect it manually; recovery will not request the team again.');
    }
    item('created-pr', `Existing pull request #${number}`, 'complete', 'Canonical created identity, approved content and both pinned branches match. Creation is never repeated.');
    return { supported: true, items, evidence, ...(Object.keys(remaining).length ? { fields: remaining, target: String(number), expected: { issueId: issue.id, prId: pr.id, prHead: plan.headSha, prRefs: { head: plan.head, base: plan.fields.base, baseSha: plan.baseSha } } } : {}) };
  } catch (error) {
    if (error instanceof RecoveryReadRefusal) throw error.cause;
    if (error instanceof HttpError) throw error;
    item('creation-context', 'Created PR needs inspection', 'blocked', String((error as Error).message).slice(0, 500));
    return { supported: true, items, evidence };
  }
}

/** Human edits may narrow this remaining additive work, never introduce other writes. */
export function assertPrCreationRecoveryFields(r: GateRequest, fields = r.operation?.draft): void {
  const constraints = r.prCreationRecovery;
  if (!constraints) return;
  if (r.type !== 'pr.edit' || r.repo !== constraints.plan.repo || r.operation?.target !== String(constraints.target.number)
    || r.recovery?.sourceId !== constraints.sourceId || !/^[a-f0-9]{12}$/.test(constraints.sourceId) || !fields) fail('Invalid retained PR recovery constraints; submit a new plan');
  for (const [key, value] of Object.entries(fields)) {
    const allowed = constraints.fields[key];
    if (['add-label', 'add-assignee', 'add-reviewer'].includes(key)) {
      if (!Array.isArray(value) || !Array.isArray(allowed) || new Set(value).size !== value.length || value.some((entry) => !allowed.includes(entry))) fail('Recovery may only retain or narrow the inspected additive associations; submit a new plan');
    } else if (key !== 'milestone' || value !== allowed || allowed === undefined) fail('Recovery may only retain or narrow the inspected additive associations; submit a new plan');
  }
}

/** Exact retained milestone selection; a numeric-looking title is never a number selector. */
export async function pinPrCreationRecoveryMilestone(r: GateRequest, snapshot: Record<string, any>, fields = r.operation!.draft, beforeRead?: () => Promise<void>): Promise<void> {
  const constraints = r.prCreationRecovery;
  if (!constraints) return;
  assertPrCreationRecoveryFields(r, fields);
  if (fields.milestone === undefined) { delete snapshot.milestone; return; }
  const milestone = constraints.plan.milestone;
  if (!milestone || fields.milestone !== milestone.title) fail('Retained recovery milestone selector changed; submit a new plan');
  const live = await github.api(`repos/${r.repo}/milestones/${milestone.number}`, 'GET', undefined, beforeRead);
  identity.milestoneIdentity(live, r.repo, milestone.number); identity.positiveId(live.id);
  equal({ id: live.id, number: live.number, title: live.title }, milestone, 'Retained recovery milestone identity changed; submit a new plan');
  if (live.state !== 'open') fail('Retained recovery milestone is no longer open; submit a new plan');
  snapshot.milestone = { number: live.number, title: live.title, state: live.state };
}

/** Verify one exact owned mutation before its execution step can be marked done. */
export async function verifyPrCreationRecoveryWrite(r: GateRequest, path: string, method: string, payload: unknown, response: any, beforeRead?: () => Promise<void>): Promise<void> {
  const constraints = r.prCreationRecovery;
  if (!constraints) return;
  const { plan, target } = constraints;
  // The target was retained before this new metadata request. A failed
  // observation never hides its known URL or permits another creation.
  r.result ??= { url: target.url, edited: !isDeepStrictEqual(r.operation?.original, r.operation?.draft) };
  try {
    assertPrCreationRecoveryFields(r);
    const f = r.operation!.draft, before = r.operation!.snapshot;
    let step: 'metadata' | 'reviewers';
    const expected: Record<string, any> = {};
    if (path === `issues/${target.number}` && method === 'PATCH') {
      step = 'metadata';
      if (f['add-label'] !== undefined) expected.labels = [...new Set([...before.issue.labels, ...f['add-label'] as string[]])];
      if (f['add-assignee'] !== undefined) expected.assignees = [...new Set([...before.issue.assignees, ...f['add-assignee'] as string[]])];
      if (f.milestone !== undefined) expected.milestone = plan.milestone?.number;
      if (!Object.keys(expected).length) fail('No approved metadata PATCH exists');
      equal(payload, expected, 'Metadata write differs from the exact approved additive intent');
      identity.issueIdentity(response, r.repo, target.number, 'pr');
      identity.apiIdentity(response.url, r.repo, `/issues/${target.number}`);
      identity.apiIdentity(response.pull_request?.url, r.repo, `/pulls/${target.number}`);
      if (response.id !== constraints.issueId) fail('Metadata response issue identity changed');
      if (expected.labels) {
        const values = array(response.labels).map((value) => { identity.labelIdentity(value, r.repo, value?.name); return { id: value.id, name: value.name }; });
        equal(values.map((value) => value.name).sort(), [...expected.labels].sort(), 'Metadata response omitted or changed requested label memberships');
        for (const name of f['add-label'] as string[]) {
          const original = plan.labels.find((value) => value.name === name);
          if (!original || !values.some((value) => value.id === original.id && value.name === original.name)) fail('Metadata response label ID differs from the retained identity');
        }
      }
      if (expected.assignees) {
        const values = array(response.assignees, 100).map(user);
        equal(values.map((value) => value.login).sort(), [...expected.assignees].sort(), 'Metadata response omitted or changed requested assignees');
        for (const name of f['add-assignee'] as string[]) {
          const original = plan.assignees.find((value) => value.login === name);
          if (!original || !values.some((value) => value.id === original.id && value.login === original.login)) fail('Metadata response assignee ID differs from the retained identity');
        }
      }
      if (f.milestone !== undefined) {
        identity.milestoneIdentity(response.milestone, r.repo, plan.milestone!.number);
        equal({ id: response.milestone?.id, number: response.milestone?.number, title: response.milestone?.title }, plan.milestone, 'Metadata response omitted or changed the retained milestone');
      }
    } else if (path === `pulls/${target.number}/requested_reviewers` && method === 'POST') {
      step = 'reviewers';
      const reviewers = f['add-reviewer'] as string[] | undefined;
      if (!reviewers?.length) fail('No approved reviewer request exists');
      equal(payload, { reviewers, team_reviewers: [] }, 'Reviewer write differs from the exact approved additive intent');
      identity.pullIdentity(response, r.repo, target.number);
      identity.apiIdentity(response.url, r.repo, `/pulls/${target.number}`);
      if (response.id !== target.id) fail('Reviewer response PR identity changed');
      const values = array(response.requested_reviewers, 100).map(user);
      for (const name of reviewers) {
        const original = plan.reviewers.find((value) => value.login === name);
        if (!original || !values.some((value) => value.id === original.id && value.login === original.login)) fail('Reviewer response omitted or changed a retained reviewer');
      }
    } else fail('Unexpected mutation in retained PR metadata recovery');
    const observed = await inspectCreation({ repo: r.repo, head: plan.head, headSha: plan.headSha, baseSha: plan.baseSha, headRepo: plan.headRepository?.fullName.toLowerCase(),
      draft: structuredClone(plan.fields) as GateRequest['draft'], result: r.result, prCreation: { plan,
        revision: createHash('sha256').update(JSON.stringify(plan)).digest('hex'), progress: { version: 1, created: target, steps: [], failedStep: null, error: null } } }, beforeRead);
    if (!observed.supported || observed.items.some((item) => item.state === 'blocked' || item.state === 'uncertain') || (observed.evidence as any).issueId !== constraints.issueId) fail('Created PR identity or context could not be confirmed after the write');
    const applied = (key: string) => observed.items.find((item) => item.key === key)?.state === 'complete';
    // Earlier confirmed metadata may change while a later reviewer call waits.
    // Final completion covers the entire still-approved subset, not just the
    // last mutation. Metadata verification must permit future reviewer work.
    for (const name of f['add-label'] as string[] ?? []) { const value = plan.labels.find((value) => value.name === name)!; if (!applied(`label-${value.id}`)) fail('Requested label is absent after the write'); }
    for (const name of f['add-assignee'] as string[] ?? []) { const value = plan.assignees.find((value) => value.login === name)!; if (!applied(`assignee-${value.id}`)) fail('Requested assignee is absent after the write'); }
    if (f.milestone !== undefined && !applied('milestone')) fail('Requested milestone is absent after the write');
    if (step === 'reviewers') for (const name of f['add-reviewer'] as string[]) { const value = plan.reviewers.find((value) => value.login === name)!; if (!applied(`reviewer-${value.id}`)) fail('Requested reviewer is absent and unfulfilled after the write'); }
  } catch (error) {
    fail(`PR recovery write outcome is uncertain; inspect the existing PR before preparing further work. ${String((error as Error).message).slice(0, 500)}`);
  }
}

/** Called after credential lookup immediately before each owned mutation, as well as approval. */
export async function validatePrCreationRecovery(r: GateRequest, beforeRead?: () => Promise<void>): Promise<void> {
  const constraints = r.prCreationRecovery;
  if (!constraints) return;
  assertPrCreationRecoveryFields(r);
  const { plan, target } = constraints;
  const checked = await inspectCreation({ repo: r.repo, head: plan.head, headSha: plan.headSha, baseSha: plan.baseSha, headRepo: plan.headRepository?.fullName.toLowerCase(),
    draft: structuredClone(plan.fields) as GateRequest['draft'], result: null, prCreation: { plan, revision: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
      progress: { version: 1, created: target, steps: [], failedStep: null, error: null } } }, beforeRead);
  if (!checked.supported || checked.items.some((item) => item.state === 'blocked' || item.state === 'uncertain')) fail('Retained PR recovery context changed; inspect GitHub and submit a new plan');
  const live = checked.evidence as any, before = r.operation!.snapshot;
  if (live.issueId !== constraints.issueId || before.issue?.id !== constraints.issueId || before.pr?.id !== target.id) fail('Retained PR recovery target changed; submit a new plan');
  if (r.operation!.draft.milestone !== undefined && (before.milestone?.number !== plan.milestone?.number || before.milestone?.title !== plan.milestone?.title)) fail('Prepared milestone does not match the retained identity; submit a new plan');
  // Generic pr.edit combines saved memberships into one PATCH. Admit the saved
  // memberships or this request's own applied result, never overwrite other edits.
  for (const [family, current] of [['label', live.labels.map((value: any) => value.name)], ['assignee', live.assignees.map((value: any) => value.login)]] as const) {
    const original = before.issue[`${family}s`] as string[];
    const desired = [...new Set([...original, ...(r.operation!.draft[`add-${family}`] as string[] ?? [])])];
    const sorted = (value: readonly string[]) => [...value].sort();
    if (!isDeepStrictEqual(sorted(current), sorted(original)) && !isDeepStrictEqual(sorted(current), sorted(desired))) fail('PR memberships changed during recovery execution; submit a new plan');
  }
  for (const reviewer of r.operation!.draft['add-reviewer'] as string[] ?? []) {
    if (!(checked.fields?.['add-reviewer'] as string[] | undefined)?.includes(reviewer)) fail('Reviewer request was already applied or fulfilled; inspect GitHub before another request');
  }
}

/** A failed metadata child retains the original IDs and only its human-approved subset. */
export async function inspectCreationRecoveryChild(source: GateRequest, beforeRead?: () => Promise<void>): Promise<CreationRecovery> {
  assertPrCreationRecoveryFields(source);
  const constraints = source.prCreationRecovery!, { plan, target } = constraints;
  const result = await inspectCreation({ repo: source.repo, head: plan.head, headSha: plan.headSha, baseSha: plan.baseSha, headRepo: plan.headRepository?.fullName.toLowerCase(),
    draft: structuredClone(plan.fields) as GateRequest['draft'], result: source.result,
    prCreation: { plan, revision: createHash('sha256').update(JSON.stringify(plan)).digest('hex'), progress: { version: 1, created: target, steps: [], failedStep: null, error: null } } }, beforeRead);
  if ((result.evidence as any).issueId !== undefined && (result.evidence as any).issueId !== constraints.issueId) {
    result.items.push({ key: 'issue-identity', title: 'Created PR issue identity', state: 'blocked', detail: 'The original created PR issue identity changed.', url: target.url });
    delete result.fields;
  }
  if (result.fields) {
    const scope = source.operation!.draft, remaining: OperationFields = {};
    for (const [key, value] of Object.entries(result.fields)) {
      if (Array.isArray(value)) {
        const selected = value.filter((name) => (scope[key] as string[] | undefined)?.includes(name));
        if (selected.length) remaining[key] = selected;
      } else if (scope[key] === value) remaining[key] = value;
    }
    result.fields = Object.keys(remaining).length ? remaining : undefined;
    const selectedKeys = new Set<string>([
      ...plan.labels.filter((value) => (scope['add-label'] as string[] | undefined)?.includes(value.name)).map((value) => `label-${value.id}`),
      ...plan.assignees.filter((value) => (scope['add-assignee'] as string[] | undefined)?.includes(value.login)).map((value) => `assignee-${value.id}`),
      ...plan.reviewers.filter((value) => (scope['add-reviewer'] as string[] | undefined)?.includes(value.login)).map((value) => `reviewer-${value.id}`),
      ...(scope.milestone ? ['milestone'] : []),
    ]);
    for (const item of result.items) if (item.state === 'remaining' && !selectedKeys.has(item.key)) {
      item.state = 'complete'; item.detail = 'This association is outside the human-approved recovery subset; no addition is proposed.';
    }
  }
  return result;
}
