// Private daemon executor. Routes and credentials are never agent request options.
import { isDeepStrictEqual } from 'node:util';
import * as github from './github.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { apiIdentity, issueIdentity, labelIdentity, milestoneIdentity, positiveId, pullIdentity, repositoryIdentity } from './github-identity.ts';
import { forkHeadIdentity, forkRepositories } from './pr-fork-head.ts';
import { isRepositoryNotAllowed, isSafeBranch, REPO_RE, SHA_RE, validateFields, validatePrHeadRepo } from '../shared/validate.ts';
import type { PrCreationExecutionOptions, PrCreationFields, PrCreationHeadRepository, PrCreationPlan, PrCreationProgress, PrCreationStep, PrCreationStepKey, PrCreationTarget, PrCreationTeam, PrCreationUser } from '../shared/pr-creation.ts';

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const LABELS: Record<PrCreationStepKey, string> = {
  create: 'Create pull request', labels: 'Add labels', assignees: 'Add assignees', milestone: 'Set milestone', reviewers: 'Request reviewers',
};

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Progress = Omit<Mutable<PrCreationProgress>, 'steps'> & { steps: Mutable<PrCreationStep>[] };
/** Internal dependency injection for offline tests, never an agent-facing transport. */
export type PrCreationApi = (path: string, method?: string, data?: unknown, beforeWrite?: () => Promise<void>) => Promise<any>;
type ForkPreparation = { headRepo: string; identity?: PrCreationHeadRepository; repositoryId?: number; beforeRead: () => Promise<void> };

function fail(message: string): never { throw new Error(message); }
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function snapshot<T>(value: T): T { return freeze(structuredClone(value)); }
function equal(actual: unknown, expected: unknown, message: string): void {
  if (!isDeepStrictEqual(actual, expected)) fail(message);
}
function web(raw: unknown, expected: string): void {
  if (typeof raw !== 'string' || raw.toLowerCase() !== expected.toLowerCase() || new URL(raw).href !== raw) fail('GitHub canonical web identity does not match');
}
function repoValue(value: any, repo: string): number {
  repositoryIdentity(value, repo);
  apiIdentity(value.url, repo, '');
  web(value.html_url, `https://github.com/${repo}`);
  return value.id;
}
function userValue(value: any, login?: string): PrCreationUser {
  positiveId(value?.id);
  if (value.type !== 'User' || typeof value.login !== 'string' || !LOGIN.test(value.login)
    || (login && value.login.toLowerCase() !== login.toLowerCase())) fail('invalid GitHub user identity');
  web(value.url, `https://api.github.com/users/${value.login}`);
  web(value.html_url, `https://github.com/${value.login}`);
  return { id: value.id, login: value.login };
}
function labelValue(value: any, repo: string, name: string) {
  if (typeof name !== 'string' || !name) fail('invalid GitHub label identity');
  labelIdentity(value, repo, name);
  return { id: value.id as number, name: value.name as string };
}
function milestoneValue(value: any, repo: string) {
  positiveId(value?.id);
  milestoneIdentity(value, repo, value.number);
  apiIdentity(value.url, repo, `/milestones/${value.number}`);
  if (typeof value.title !== 'string' || !value.title || value.title.length > 256) fail('invalid GitHub milestone title');
  return { id: value.id as number, number: value.number as number, title: value.title as string };
}
function teamValue(value: any, repo: string, slug: string): PrCreationTeam {
  positiveId(value?.id);
  const owner = repo.split('/')[0];
  if (typeof value.slug !== 'string' || !SLUG.test(value.slug) || value.slug.toLowerCase() !== slug.toLowerCase()) fail('invalid GitHub team identity');
  web(value.url, `https://api.github.com/teams/${value.id}`);
  web(value.html_url, `https://github.com/orgs/${owner}/teams/${value.slug}`);
  return { id: value.id, slug: value.slug };
}
function unique(values: readonly string[]): string[] { return [...new Set(values.map(value => value.toLowerCase()))]; }
function selectors(fields: PrCreationFields): unknown {
  return { base: fields.base, reviewers: fields.reviewers, assignees: fields.assignees, labels: fields.labels, milestone: fields.milestone, projects: fields.projects };
}
function normalized(fields: PrCreationFields): PrCreationFields {
  const result = validateFields(fields, { allowEmptyBase: false });
  if (result.projects.length) fail('Projects are unavailable for PR creation; remove projects and review again before any write');
  return result;
}
function preparationInput(repo: string, head: string, input: PrCreationFields, pins: { headSha: string; baseSha: string }, headRepo?: string) {
  const fields = normalized(input);
  if (typeof repo !== 'string' || repo.length > 200 || !REPO_RE.test(repo) || typeof head !== 'string' || !isSafeBranch(head)
    || !pins || !SHA_RE.test(pins.headSha) || !SHA_RE.test(pins.baseSha) || (!headRepo && head === fields.base)) fail('invalid PR creation repository, branch or reviewed commits');
  repo = repo.toLowerCase();
  if (headRepo !== undefined) validatePrHeadRepo(repo, headRepo);
  // Pure preflight precedes credential capture as well as every API read.
  for (const selector of fields.assignees) if (selector !== '@me') loginSelector(selector, null);
  for (const selector of fields.reviewers) selector.includes('/') ? teamSelector(selector, repo) : selector !== '@me' && loginSelector(selector, null);
  return snapshot({ repo, head, fields, pins });
}
function loginSelector(selector: string, viewer: PrCreationUser | null): string {
  if (selector === '@me') {
    if (!viewer) fail('missing reviewed credential viewer');
    return viewer.login.toLowerCase();
  }
  const login = selector.replace(/^@/, '');
  if (!LOGIN.test(login)) fail('unsupported PR user selector; use a user login or @me');
  return login.toLowerCase();
}
function teamSelector(selector: string, repo: string): string {
  const parts = selector.replace(/^@/, '').split('/');
  if (parts.length !== 2 || parts[0].toLowerCase() !== repo.split('/')[0] || !SLUG.test(parts[1])) fail('reviewer teams must belong to the repository owner');
  return parts[1].toLowerCase();
}

/** Validate serialized daemon-owned plans too. Remote IDs are revalidated at dispatch. */
function checkedPlan(raw: PrCreationPlan): PrCreationPlan {
  if (!raw || raw.version !== 1 || typeof raw.repo !== 'string' || raw.repo.length > 200 || !REPO_RE.test(raw.repo) || raw.repo !== raw.repo.toLowerCase()
    || typeof raw.head !== 'string' || !isSafeBranch(raw.head) || typeof raw.headSha !== 'string' || typeof raw.baseSha !== 'string'
    || !SHA_RE.test(raw.headSha) || !SHA_RE.test(raw.baseSha)) fail('invalid PR creation plan');
  positiveId(raw.repositoryId);
  const fields = normalized(raw.fields);
  equal(raw.fields, fields, 'PR creation fields are not normalized');
  if (raw.headRepository !== undefined) {
    const h = raw.headRepository;
    if (!h || h.id === raw.repositoryId || (h.ownerType !== 'User' && h.ownerType !== 'Organization')) fail('invalid planned fork head repository');
    validatePrHeadRepo(raw.repo, h.fullName);
    equal(h, forkHeadIdentity({ id: h.id, node_id: h.nodeId, full_name: h.fullName, owner: { login: h.owner, type: h.ownerType } }, h.fullName), 'invalid planned fork head repository');
  } else if (raw.head === fields.base) fail('PR head and base must differ');
  else if (fields['maintainer-can-modify'] !== undefined) fail('maintainer-can-modify only applies to fork heads');
  if (!raw.viewer) fail('saved PR creation viewer is missing; Refresh the canonical creation plan before approval');
  for (const list of [raw.labels, raw.assignees, raw.reviewers, raw.teams]) if (!Array.isArray(list) || list.length > 50) fail('invalid PR creation metadata plan');
  const users = [...raw.assignees, ...raw.reviewers, raw.viewer];
  for (const user of users) { positiveId(user?.id); if (typeof user.login !== 'string' || !LOGIN.test(user.login)) fail('invalid planned user'); }
  for (const label of raw.labels) { positiveId(label?.id); if (typeof label.name !== 'string' || !label.name || label.name.length > 200) fail('invalid planned label'); }
  for (const team of raw.teams) { positiveId(team?.id); if (typeof team.slug !== 'string' || !SLUG.test(team.slug)) fail('invalid planned team'); }
  if (raw.milestone) {
    positiveId(raw.milestone.id); positiveId(raw.milestone.number);
    if (typeof raw.milestone.title !== 'string' || raw.milestone.title !== fields.milestone) fail('invalid planned milestone');
  } else if (fields.milestone) fail('missing planned milestone');
  equal(raw.labels.map(value => value.name.toLowerCase()), unique(fields.labels), 'planned labels do not match reviewed selectors');
  equal(raw.assignees.map(value => value.login.toLowerCase()), unique(fields.assignees.map(value => loginSelector(value, raw.viewer))), 'planned assignees do not match reviewed selectors');
  equal(raw.reviewers.map(value => value.login.toLowerCase()), unique(fields.reviewers.filter(value => !value.includes('/')).map(value => loginSelector(value, raw.viewer))), 'planned reviewers do not match reviewed selectors');
  equal(raw.teams.map(value => value.slug.toLowerCase()), unique(fields.reviewers.filter(value => value.includes('/')).map(value => teamSelector(value, raw.repo))), 'planned teams do not match reviewed selectors');
  if (raw.reviewers.some(user => user.id === raw.viewer?.id)) fail('the PR author cannot be a requested reviewer');
  return snapshot(raw);
}

/** Approval binding is exact after the existing legacy field normalization. */
export function matchesFields(plan: PrCreationPlan, fields: PrCreationFields): boolean {
  try { return isDeepStrictEqual(checkedPlan(plan).fields, normalized(fields)); } catch { return false; }
}

export function qualifiedHead(plan: PrCreationPlan): string {
  return plan.headRepository ? `${plan.headRepository.owner}:${plan.head}` : plan.head;
}

export function matchesMaintainerEdit(plan: PrCreationPlan, value: unknown): boolean {
  // Same-repository PRs never carry the field; GitHub ignores it on organization-owned forks.
  return !plan.headRepository || plan.headRepository.ownerType === 'Organization' || value === (plan.fields['maintainer-can-modify'] ?? true);
}

export function assertHeadRepository(value: any, plan: PrCreationPlan): void {
  if (plan.headRepository) {
    equal(forkHeadIdentity(value, plan.headRepository.fullName), plan.headRepository, 'created PR head repository identity does not match');
  } else if (repoValue(value, plan.repo) !== plan.repositoryId) fail('created PR head repository identity does not match');
}

/** Saving content never silently resolves replacement label/user/milestone identities. */
export function withFields(previousPlan: PrCreationPlan, fields: PrCreationFields): PrCreationPlan {
  const plan = checkedPlan(previousPlan), next = normalized(fields);
  equal(selectors(next), selectors(plan.fields), 'PR metadata or base selectors changed; prepare and review a new canonical plan');
  return checkedPlan({ ...plan, fields: next });
}

export function initialProgress(plan: PrCreationPlan): PrCreationProgress {
  const value = checkedPlan(plan);
  const keys: PrCreationStepKey[] = ['create'];
  if (value.labels.length) keys.push('labels');
  if (value.assignees.length) keys.push('assignees');
  if (value.milestone) keys.push('milestone');
  if (value.reviewers.length || value.teams.length) keys.push('reviewers');
  return snapshot({ version: 1, created: null, steps: keys.map(key => ({ key, label: LABELS[key], status: 'waiting', outcome: 'not-dispatched' })), failedStep: null, error: null } as PrCreationProgress);
}

/** Also carries a created URL when checkpoint persistence itself failed. Never retry it. */
export class PrCreationError extends Error {
  readonly progress: PrCreationProgress;
  readonly checkpointFailed: boolean;
  constructor(message: string, progress: PrCreationProgress, checkpointFailed = false) {
    super(message);
    this.name = 'PrCreationError';
    this.progress = snapshot(progress);
    this.checkpointFailed = checkpointFailed;
  }
}

/** All internal calls share the supplied private client; never recapture credentials. */
function creationContext(api: PrCreationApi) {
  const root = (repo: string) => `repos/${repo}`;
  async function repository(repo: string, id?: number): Promise<number> {
    const current = repoValue(await api(root(repo)), repo);
    if (id !== undefined && current !== id) fail('GitHub repository identity changed; refresh and review again');
    return current;
  }
  async function branches(plan: PrCreationPlan) {
    const refs = [[plan.headRepository?.fullName.toLowerCase() ?? plan.repo, plan.head, plan.headSha], [plan.repo, plan.fields.base, plan.baseSha]];
    for (const [repo, name, sha] of refs) {
      const branch = await api(`${root(repo)}/branches/${encodeURIComponent(name)}`);
      if (branch?.name !== name || branch.commit?.sha !== sha) fail('PR branch changed from the reviewed commit; refresh and review again');
    }
  }
  async function currentRepositories(plan: PrCreationPlan) {
    if (!plan.headRepository) { await repository(plan.repo, plan.repositoryId); return; }
    const { base } = await forkRepositories(api, plan.repo, plan.headRepository.fullName, plan.headRepository);
    if (repoValue(base, plan.repo) !== plan.repositoryId) fail('GitHub repository identity changed; refresh and review again');
  }
  async function readUser(login: string): Promise<PrCreationUser> { return userValue(await api(`users/${encodeURIComponent(login)}`), login); }
  async function assignee(repo: string, login: string): Promise<PrCreationUser> {
    const user = await readUser(login);
    // The repository-scoped 204 endpoint binds this global user to the approved repo.
    if (await api(`${root(repo)}/assignees/${encodeURIComponent(user.login)}`) !== null) fail('invalid assignable-user response');
    return user;
  }
  async function reviewer(repo: string, login: string): Promise<PrCreationUser> {
    const user = await readUser(login);
    const permission = await api(`${root(repo)}/collaborators/${encodeURIComponent(user.login)}/permission`);
    equal(userValue(permission?.user, user.login), user, 'reviewer repository identity does not match');
    if (!['read', 'triage', 'write', 'maintain', 'admin'].includes(permission.permission)) fail('reviewer does not have repository access');
    return user;
  }
  async function team(repo: string, slug: string, repositoryId: number): Promise<PrCreationTeam> {
    const owner = repo.split('/')[0], path = `orgs/${owner}/teams/${encodeURIComponent(slug)}`;
    const readTeam = async () => {
      const result = await api(path), value = teamValue(result, repo, slug);
      if (result.organization?.login?.toLowerCase() !== owner) fail('reviewer team organization does not match the repository owner');
      return value;
    };
    await repository(repo, repositoryId);
    const value = await readTeam();
    // The default Accept returns 204/null for permitted access, not a repo body.
    // Bind that name-based permission check with canonical reads on both sides.
    const permission = await api(`${path}/repos/${repo}`);
    if (permission !== null && repoValue(permission, repo) !== repositoryId) fail('reviewer team repository identity does not match');
    equal(await readTeam(), value, 'reviewer team identity changed during its repository permission check');
    await repository(repo, repositoryId);
    return value;
  }
  async function milestones(repo: string) {
    const found: NonNullable<PrCreationPlan['milestone']>[] = [];
    const seen = new Set<number>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const values = await api(`${root(repo)}/milestones?state=all&per_page=${PAGE_SIZE}&page=${page}`);
      if (!Array.isArray(values) || values.length > PAGE_SIZE) fail('invalid milestone page');
      for (const raw of values) {
        const value = milestoneValue(raw, repo);
        if (seen.has(value.id)) fail('milestone pagination changed or repeated; refresh and review again');
        seen.add(value.id); found.push(value);
      }
      if (values.length < PAGE_SIZE) return found;
    }
    fail('milestone lookup exceeds the 10-page limit; no write was attempted');
  }
  async function metadataCurrent(plan: PrCreationPlan, key?: PrCreationStepKey) {
    if (!key || key === 'reviewers') equal(userValue(await api('user')), plan.viewer, 'credential viewer changed since PR preparation');
    if (!key || key === 'labels') for (const label of plan.labels) equal(labelValue(await api(`${root(plan.repo)}/labels/${encodeURIComponent(label.name)}`), plan.repo, label.name), label, 'label identity changed; refresh and review again');
    if (!key || key === 'assignees') for (const user of plan.assignees) equal(await assignee(plan.repo, user.login), user, 'assignee identity changed; refresh and review again');
    if ((!key || key === 'milestone') && plan.milestone) equal(milestoneValue(await api(`${root(plan.repo)}/milestones/${plan.milestone.number}`), plan.repo), plan.milestone, 'milestone identity changed; refresh and review again');
    if (!key || key === 'reviewers') {
      for (const user of plan.reviewers) equal(await reviewer(plan.repo, user.login), user, 'reviewer identity changed; refresh and review again');
      for (const value of plan.teams) equal(await team(plan.repo, value.slug, plan.repositoryId), value, 'reviewer team identity changed; refresh and review again');
    }
  }
  async function prepare(repo: string, head: string, input: PrCreationFields, pins: { headSha: string; baseSha: string }, fork?: ForkPreparation): Promise<PrCreationPlan> {
    const prepared = preparationInput(repo, head, input, pins, fork?.headRepo), fields = prepared.fields;
    repo = prepared.repo;
    const repositories = fork ? await forkRepositories(api, repo, fork.headRepo, fork.identity) : undefined;
    const repositoryId = repositories ? repoValue(repositories.base, repo) : await repository(repo);
    if (fork?.repositoryId !== undefined && fork.repositoryId !== repositoryId) fail('base repository identity changed; submit a new request');
    const viewer = userValue(await api('user'));
    // Pins can describe locally reviewed stack refs not yet published. Dispatch
    // checks the remote refs after atomic publication; preparation never repins.
    const plan: PrCreationPlan = { version: 1, repo, repositoryId, head, headSha: pins.headSha, baseSha: pins.baseSha, fields, labels: [], assignees: [], reviewers: [], teams: [], milestone: null, viewer,
      ...(repositories ? { headRepository: repositories.headRepository } : {}) };
    const labels: { id: number; name: string }[] = [];
    for (const name of unique(fields.labels)) {
      const found = await api(`${root(repo)}/labels/${encodeURIComponent(name)}`).catch((e: unknown) => {
        throw httpStatus(e) === 404 ? new Error(`label not found in ${repo}: ${name}; check the spelling, or create it first with gh-gate label create`) : e;
      });
      labels.push(labelValue(found, repo, name));
    }
    const assignees: PrCreationUser[] = [];
    for (const login of unique(fields.assignees.map(value => loginSelector(value, viewer)))) assignees.push(await assignee(repo, login));
    const reviewers: PrCreationUser[] = [], teams: PrCreationTeam[] = [];
    for (const login of unique(fields.reviewers.filter(value => !value.includes('/')).map(value => loginSelector(value, viewer)))) reviewers.push(await reviewer(repo, login));
    for (const slug of unique(fields.reviewers.filter(value => value.includes('/')).map(value => teamSelector(value, repo)))) teams.push(await team(repo, slug, repositoryId));
    let milestone: PrCreationPlan['milestone'] = null;
    if (fields.milestone) {
      const matches = (await milestones(repo)).filter(value => value.title === fields.milestone);
      if (matches.length !== 1) fail('milestone name is missing or ambiguous; refresh and review again');
      milestone = matches[0];
    }
    if (fork) await branches(plan);
    return checkedPlan({ ...plan, labels, assignees, reviewers, teams, milestone });
  }

  function target(value: any, plan: PrCreationPlan): PrCreationTarget {
    positiveId(value?.number);
    pullIdentity(value, plan.repo, value.number);
    apiIdentity(value.url, plan.repo, `/pulls/${value.number}`);
    apiIdentity(value.issue_url, plan.repo, `/issues/${value.number}`);
    if (repoValue(value.base.repo, plan.repo) !== plan.repositoryId) fail('created PR repository ID does not match');
    return { repo: plan.repo, repositoryId: plan.repositoryId, id: value.id, number: value.number, url: value.html_url };
  }
  function intent(value: any, plan: PrCreationPlan) {
    assertHeadRepository(value.head?.repo, plan);
    if (value.head.ref !== plan.head || value.head.sha !== plan.headSha
      || value.base.ref !== plan.fields.base || value.base.sha !== plan.baseSha || value.state !== 'open' || value.merged === true
      || value.title !== plan.fields.title || (value.body ?? '') !== plan.fields.body || value.draft !== plan.fields.draft
      || !matchesMaintainerEdit(plan, value.maintainer_can_modify)) fail('created PR code, branches or reviewed fields changed; inspect the created PR');
    equal(userValue(value.user), plan.viewer, 'created PR author does not match the reviewed credential viewer');
  }
  function issue(value: any, plan: PrCreationPlan, created: PrCreationTarget) {
    issueIdentity(value, plan.repo, created.number, 'pr');
    apiIdentity(value.url, plan.repo, `/issues/${created.number}`);
    apiIdentity(value.pull_request?.url, plan.repo, `/pulls/${created.number}`);
    return value;
  }
  async function current(plan: PrCreationPlan, created: PrCreationTarget) {
    await repository(plan.repo, plan.repositoryId);
    const pull = await api(`${root(plan.repo)}/pulls/${created.number}`);
    equal(target(pull, plan), created, 'created PR identity changed');
    intent(pull, plan);
    return { pull, issue: issue(await api(`${root(plan.repo)}/issues/${created.number}`), plan, created) };
  }
  function verifyLabels(values: any, plan: PrCreationPlan) {
    if (!Array.isArray(values) || values.length > 100) fail('invalid PR labels response');
    const labels = values.map(value => labelValue(value, plan.repo, value?.name));
    for (const label of plan.labels) if (!labels.some(value => isDeepStrictEqual(value, label))) fail('requested PR labels were not confirmed');
  }
  function verifyAssignees(value: any, plan: PrCreationPlan) {
    if (!Array.isArray(value.assignees) || value.assignees.length > 100) fail('invalid PR assignees response');
    const users = value.assignees.map((value: any) => userValue(value));
    for (const user of plan.assignees) if (!users.some((value: PrCreationUser) => isDeepStrictEqual(value, user))) fail('requested PR assignees were not confirmed');
  }
  async function fulfilledReviewers(plan: PrCreationPlan, created: PrCreationTarget, beforeRead: () => Promise<void>) {
    const seen = new Set<number>(), fulfilled: PrCreationUser[] = [];
    for (let page = 1; page <= MAX_PAGES + 1; page++) {
      await beforeRead();
      const values = await api(`${root(plan.repo)}/pulls/${created.number}/reviews?per_page=${PAGE_SIZE}&page=${page}`);
      if (!Array.isArray(values) || values.length > PAGE_SIZE || Buffer.byteLength(JSON.stringify(values)) > 512 * 1024) fail('review fulfillment history is missing, oversized or incomplete');
      for (const value of values) {
        positiveId(value?.id);
        if (seen.has(value.id) || seen.size >= MAX_PAGES * PAGE_SIZE) fail('review fulfillment history repeated or exceeded its bound');
        seen.add(value.id);
        apiIdentity(value.pull_request_url, plan.repo, `/pulls/${created.number}`);
        web(value.html_url, `https://github.com/${plan.repo}/pull/${created.number}#pullrequestreview-${value.id}`);
        const author = userValue(value.user);
        if (!['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(value.state)) fail('review fulfillment state is ambiguous');
        if (value.state !== 'PENDING') {
          if (!SHA_RE.test(value.commit_id) || typeof value.submitted_at !== 'string' || !Number.isFinite(Date.parse(value.submitted_at))) fail('submitted review fulfillment evidence is incomplete');
          fulfilled.push(author);
        }
      }
      if (values.length < PAGE_SIZE) return fulfilled;
    }
    fail('review fulfillment history end cannot be proven within the bound');
  }
  async function verifyReviewers(value: any, plan: PrCreationPlan, created: PrCreationTarget, beforeRead: () => Promise<void>) {
    equal(target(value, plan), created, 'reviewer mutation PR identity changed'); intent(value, plan);
    if (!Array.isArray(value.requested_reviewers) || value.requested_reviewers.length > 100
      || !Array.isArray(value.requested_teams) || value.requested_teams.length > 100) fail('invalid PR reviewer response');
    const users = value.requested_reviewers.map((value: any) => userValue(value));
    const teams = value.requested_teams.map((value: any) => teamValue(value, plan.repo, value?.slug));
    for (const team of plan.teams) if (!teams.some((value: PrCreationTeam) => isDeepStrictEqual(value, team))) fail('requested PR team reviewer was not confirmed');
    const missing = plan.reviewers.filter(user => !users.some((value: PrCreationUser) => isDeepStrictEqual(value, user)));
    if (missing.length) {
      const fulfilled = await fulfilledReviewers(plan, created, beforeRead);
      for (const user of missing) {
        if (fulfilled.some(value => value.login.toLowerCase() === user.login.toLowerCase() && value.id !== user.id)
          || !fulfilled.some(value => isDeepStrictEqual(value, user))) fail('requested PR reviewer is absent without proven fulfillment');
      }
    }
  }

  async function execute(raw: PrCreationPlan, options: PrCreationExecutionOptions): Promise<string> {
    if (!options || typeof options.beforeWrite !== 'function' || typeof options.checkpoint !== 'function') fail('PR creation requires policy and durable checkpoint callbacks');
    const plan = checkedPlan(raw);
    const progress = structuredClone(initialProgress(plan)) as Progress;
    let active: Mutable<PrCreationStep> | undefined, checkpointFailed = false, dispatched = false;
    async function checkpoint() {
      try { await options.checkpoint(snapshot(progress)); }
      catch { checkpointFailed = true; fail('PR creation checkpoint failed; execution stopped; inspect the outcome before another write'); }
    }
    const createdTarget = () => progress.created ?? fail('missing canonical created PR identity');
    const verifyCurrent = async () => {
      await options.beforeWrite();
      return current(plan, createdTarget());
    };
    async function guard(key: PrCreationStepKey) {
      await options.beforeWrite();
      // Persist possible dispatch before sending, so a crash never records a sent
      // write as definitely not dispatched. Final policy/context checks follow it.
      active!.outcome = 'uncertain';
      await checkpoint();
      await options.beforeWrite();
      if (key === 'create') {
        await metadataCurrent(plan);
        await currentRepositories(plan);
        await branches(plan);
      } else {
        await metadataCurrent(plan, key);
        const live = await current(plan, createdTarget());
        if (key === 'milestone' && live.issue.milestone !== null && live.issue.milestone !== undefined
          && !isDeepStrictEqual(milestoneValue(live.issue.milestone, plan.repo), plan.milestone)) fail('PR milestone was chosen concurrently; refusing to overwrite it');
      }
      // Runs inside github.api after credential loading, and after every read above.
      await options.beforeWrite();
      if (key === 'create') await options.beforeCreate?.();
      dispatched = true;
    }
    try {
      for (const step of progress.steps) {
        active = step;
        dispatched = false;
        step.status = 'running';
        await checkpoint();
        const route = `${root(plan.repo)}/issues/${progress.created?.number}`;
        switch (step.key) {
          case 'create': {
            const value = await api(`${root(plan.repo)}/pulls`, 'POST', {
              head: qualifiedHead(plan), base: plan.fields.base, title: plan.fields.title, body: plan.fields.body, draft: plan.fields.draft,
              ...(plan.headRepository ? { head_repo: plan.headRepository.fullName.split('/')[1] } : {}),
              ...(!plan.headRepository ? { maintainer_can_modify: true }
                : plan.headRepository.ownerType === 'User' ? { maintainer_can_modify: plan.fields['maintainer-can-modify'] ?? true } : {}),
            }, () => guard('create'));
            progress.created = target(value, plan);
            // Durable target first, including when intent checks or later reads fail.
            await checkpoint();
            intent(value, plan);
            break;
          }
          case 'labels': {
            const value = await api(`${route}/labels`, 'POST', { labels: plan.labels.map(value => value.name) }, () => guard('labels'));
            verifyLabels(value, plan);
            break;
          }
          case 'assignees': {
            const value = await api(`${route}/assignees`, 'POST', { assignees: plan.assignees.map(value => value.login) }, () => guard('assignees'));
            verifyAssignees(issue(value, plan, createdTarget()), plan);
            break;
          }
          case 'milestone': {
            const value = await api(route, 'PATCH', { milestone: plan.milestone!.number }, () => guard('milestone'));
            equal(milestoneValue(issue(value, plan, createdTarget()).milestone, plan.repo), plan.milestone, 'requested PR milestone was not confirmed');
            break;
          }
          case 'reviewers': {
            const value = await api(`${root(plan.repo)}/pulls/${createdTarget().number}/requested_reviewers`, 'POST', {
              reviewers: plan.reviewers.map(value => value.login), team_reviewers: plan.teams.map(value => value.slug),
            }, () => guard('reviewers'));
            await verifyReviewers(value, plan, createdTarget(), options.beforeWrite);
            break;
          }
        }
        // Reconfirm earlier approved associations as later writes complete;
        // associations belonging to future steps are not required yet.
        const live = await verifyCurrent();
        const reached = (key: PrCreationStepKey) => progress.steps.some(value => value.key === key && (value === step || value.status === 'done'));
        if (reached('labels')) verifyLabels(live.issue.labels, plan);
        if (reached('assignees')) verifyAssignees(live.issue, plan);
        if (reached('milestone')) equal(milestoneValue(live.issue.milestone, plan.repo), plan.milestone, 'requested PR milestone was not retained');
        if (reached('reviewers')) await verifyReviewers(live.pull, plan, createdTarget(), options.beforeWrite);
        step.outcome = 'confirmed'; step.status = 'done';
        await checkpoint();
      }
      return createdTarget().url;
    } catch (error) {
      const message = String((error as Error)?.message ?? error).split('\n')[0].slice(0, 500);
      if (active) {
        if (!dispatched && active.outcome !== 'confirmed') active.outcome = 'not-dispatched';
        active.status = 'failed'; active.error = message;
      }
      progress.failedStep = active?.key ?? null; progress.error = message;
      if (!checkpointFailed) {
        try { await checkpoint(); }
        catch { /* The error object still retains the latest validated target. */ }
      }
      throw new PrCreationError(checkpointFailed ? 'PR creation checkpoint failed; inspect the retained outcome before another write' : message, progress, checkpointFailed);
    }
  }
  return { prepare, execute };
}

export function createPrCreation(deps: { api: PrCreationApi; withCredential?: CredentialScope<PrCreationApi> }) {
  // Reserve each caller plan once, outside every short-lived credential context.
  const used = new WeakSet<object>(), scoped = credentialScope(deps.api, deps.withCredential);
  return {
    async prepare(repo: string, head: string, input: PrCreationFields, pins: { headSha: string; baseSha: string }, fork?: ForkPreparation): Promise<PrCreationPlan> {
      const prepared = preparationInput(repo, head, input, pins, fork?.headRepo);
      return scoped(api => creationContext(guardReads(api, fork?.beforeRead)).prepare(prepared.repo, prepared.head, prepared.fields, prepared.pins, fork), fork?.beforeRead);
    },
    async execute(raw: PrCreationPlan, options: PrCreationExecutionOptions): Promise<string> {
      if (!options || typeof options.beforeWrite !== 'function' || typeof options.checkpoint !== 'function') fail('PR creation requires policy and durable checkpoint callbacks');
      if (used.has(raw)) fail('PR creation plan already executed; inspect the previous outcome and prepare a fresh approval');
      const plan = checkedPlan(raw), pinnedOptions = { ...options };
      used.add(raw);
      let entered = false;
      try {
        return await scoped(api => { entered = true; return creationContext(guardReads(api, pinnedOptions.beforeRead)).execute(plan, pinnedOptions); }, pinnedOptions.beforeWrite);
      } catch (error) {
        if (entered || error instanceof PrCreationError) throw error;
        // Capture/policy failure precedes every possible mutation and checkpoint.
        // The caller can retain this terminal audit without retrying the plan.
        const message = error instanceof Error && isRepositoryNotAllowed(error.message) ? error.message
          : 'PR creation credential scope could not be established; no write was attempted; inspect before another approval';
        const progress = structuredClone(initialProgress(plan)) as Progress;
        progress.failedStep = 'create'; progress.error = message;
        progress.steps[0].status = 'failed'; progress.steps[0].error = message;
        throw new PrCreationError(message, progress);
      }
    },
  };
}

function guardReads(api: PrCreationApi, beforeRead?: () => Promise<void>): PrCreationApi {
  if (!beforeRead) return api;
  return (path, method = 'GET', data, beforeWrite) => api(path, method, data, method === 'GET' ? beforeRead : beforeWrite);
}

// Late binding permits github.ts integration without reading credentials at import time.
const production = createPrCreation({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const prepare = production.prepare;
export const execute = production.execute;
