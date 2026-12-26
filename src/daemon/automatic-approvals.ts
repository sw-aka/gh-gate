import { REPO_ADMIN_OPERATIONS } from '../shared/repo-admin.ts';
import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { GRANT_ID_RE, PUSH_GRANT_LIMITS, forceOutsidePush, grantCovers, isBranchPattern, grantUnexpired, parseGrantContent, parseGrants, sameGrantContent, type PushFacts, type PushGrant, type PushGrantContent } from '../shared/push-grants.ts';
import { gateHome, paths } from '../shared/paths.ts';
import { writeDurable } from './durable-file.ts';
import { OPERATIONS } from '../shared/operations.ts';
import { REPO_RE, SHA_RE, isSafeBranch } from '../shared/validate.ts';
import type { GateRequest } from '../shared/types.ts';
import { ALL_READS, PUBLIC_READS, repositoryApprovals } from '../shared/approvals.ts';
import { verificationBlock } from '../shared/verification.ts';
import { isJobLogRead } from '../shared/repository-read.ts';
import { canTriggerAutoMerge } from './auto-merge.ts';

export interface AutomaticApprovalRule { id: string; repo: string; operations: string[]; pushGrants: PushGrant[] }
/**
 * Reads without asking that belong to no single repository. `public`: what GitHub shows to everybody, read
 * without a login. `all`: every repository the human's login can read, also private ones.
 */
export interface ReadSettings { public: boolean; all: boolean }
export const DEFAULT_READS: Readonly<ReadSettings> = { public: true, all: false };
interface Policy { version: 2; rules: AutomaticApprovalRule[]; reads: ReadSettings }
/** A grant as the human states it: an id names the stored grant it keeps or edits. */
export type PushGrantInput = PushGrantContent & { id?: string };
/** One repository's rule as reviewed: no rule id when there is none, expired grants left out. */
export interface RuleState { ruleId: string | null; operations: string[]; pushGrants: PushGrant[] }
/** What approved a request: the rule, and for a push the one grant that covers it. */
export interface StandingApproval { id: string; grantId?: string }
export class AutomaticApprovalError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
/** Offered for rules once although no rule ever approved them: a saved rule that names one still loads, without it. */
const NEVER_WORKED = ['release.upload', 'release.delete'];
/**
 * Never available to standing rules. Every new repository needs its own human approval. Repository
 * settings edits always reach the human too: whether a rule approved one would otherwise tell the agent
 * about repository state it might not be able to read (archived, topic count, branch existence). Release
 * uploads and deletions have their own reviewed plans, which only a human's approval carries out.
 */
const MANUAL_ONLY = new Set([...NEVER_WORKED, 'issue.comment-last', 'pr.comment-last', 'repo.fork', 'repo.sync', 'issue.transfer', 'issue.develop', 'label.clone', 'repo.create', 'repo.edit', 'variable.set', 'variable.delete', 'secret.delete', ...Object.keys(REPO_ADMIN_OPERATIONS)]);
/** Job logs can hold secrets that GitHub did not mask, so a repository read grant never covers them:
 * they need this separate selector, which is not a request type of its own. */
export const JOB_LOG_GRANT = 'repo.read-logs';
/** Stack publications: they push the branches of their stack without a push grant. */
const STACK_PUSHES = new Set(['stack.create', 'stack.sync']);
/** Every kind of read, apart from job logs: what the switch for all repositories covers. */
export const READ_OPERATIONS = ['repo.read', 'repo.fetch', 'project.read'];
/** Request types a rule lists by name. Pushes are not among them: only push grants cover git.push. */
const TYPES = new Set(['pr.create', JOB_LOG_GRANT, ...Object.keys(OPERATIONS).filter(type => !MANUAL_ONLY.has(type) && type !== 'git.push')]);
/**
 * What "always allow" on a waiting read adds to the repository's rule: every way to read the repository itself.
 * Projects belong to its owner, not to the repository, and job logs can hold secrets, so each stays its own decision.
 */
export function alwaysAllowed(r: Pick<GateRequest, 'type' | 'operation'>): string[] {
  const grant = grantFor(r);
  return grant === 'repo.read' || grant === 'repo.fetch' ? ['repo.read', 'repo.fetch'] : [grant];
}
export const isRuleOperation = (type: string): boolean => TYPES.has(type);
const LIMIT = 1024 * 1024;
/** Client and daemon clocks may differ a little when the latest allowed expiry is chosen. */
const CLOCK_SKEW_MS = 60_000;
const digest = (policy: Policy) => createHash('sha256').update(JSON.stringify(policy)).digest('hex');
const object = (v: any, keys: string[]) => v && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
function selectors(value: unknown, allowed: Set<string> = TYPES): string[] {
  if (!Array.isArray(value) || value.length > allowed.size || value.some(v => typeof v !== 'string' || !allowed.has(v)) || new Set(value).size !== value.length) {
    throw new AutomaticApprovalError(400, 'select distinct supported request types (pushes are configured as push grants)');
  }
  return [...value].sort();
}

/** Version 1 listed git.push as an operation. Its grant id is derived, so it stays the same on every read. */
function migratedPushGrant(ruleId: string): PushGrant {
  return { id: createHash('sha256').update(`v1-push:${ruleId}`).digest('hex').slice(0, 32), create: true, update: true,
    branches: { all: true, include: [], exclude: [], excludeDefault: false }, force: { mode: 'off' }, expiresAt: null };
}
const SAVED_TYPES = new Set([...TYPES, ...NEVER_WORKED]);
const V1_TYPES = new Set([...SAVED_TYPES, 'git.push']);

function readSettings(raw: any): ReadSettings {
  if (!object(raw, ['public', 'all']) || typeof raw.public !== 'boolean' || typeof raw.all !== 'boolean') throw new Error('invalid read settings');
  return { public: raw.public, all: raw.all };
}

/**
 * The saved form. Version 3 adds the read settings; without a choice of the human's the file stays in
 * version 2, which an older gh-gate can still read.
 */
const saved = ({ rules, reads }: Policy) => isDeepStrictEqual(reads, DEFAULT_READS) ? { version: 2, rules } : { version: 3, rules, reads };

function validate(raw: any): Policy {
  if (!object(raw, raw?.version === 3 ? ['version', 'rules', 'reads'] : ['version', 'rules']) || ![1, 2, 3].includes(raw.version) || !Array.isArray(raw.rules) || raw.rules.length > 100) throw new Error('invalid policy');
  const reads = raw.version === 3 ? readSettings(raw.reads) : { ...DEFAULT_READS };
  const v1 = raw.version === 1, repos = new Set(), ids = new Set();
  const rules = raw.rules.map((rule: any) => {
    if (!object(rule, v1 ? ['id', 'repo', 'operations'] : ['id', 'repo', 'operations', 'pushGrants']) || typeof rule.id !== 'string' || !GRANT_ID_RE.test(rule.id)
      || typeof rule.repo !== 'string' || rule.repo.length > 200 || !REPO_RE.test(rule.repo) || rule.repo !== rule.repo.toLowerCase()
      || repos.has(rule.repo) || ids.has(rule.id)) throw new Error('invalid rule');
    repos.add(rule.repo); ids.add(rule.id);
    let operations = selectors(rule.operations, v1 ? V1_TYPES : SAVED_TYPES), pushGrants: PushGrant[];
    if (v1) {
      pushGrants = operations.includes('git.push') ? [migratedPushGrant(rule.id)] : [];
      operations = operations.filter(type => type !== 'git.push');
    } else pushGrants = parseGrants(rule.pushGrants);
    if (!operations.length && !pushGrants.length) throw new Error('empty rule');
    return { id: rule.id, repo: rule.repo, operations: operations.filter(type => !NEVER_WORKED.includes(type)), pushGrants };
  }).filter((rule: AutomaticApprovalRule) => rule.operations.length || rule.pushGrants.length).sort((a: AutomaticApprovalRule, b: AutomaticApprovalRule) => a.repo.localeCompare(b.repo));
  return { version: 2, rules, reads };
}

/**
 * Checks a stated rule against the grants it may keep, as settings saves and reviewed rule changes do.
 * An unchanged expiry is accepted; a new one must be in the future and at most 30 days away.
 * A new or changed grant's force list must build on its push branches. A grant kept exactly as stored
 * is not judged again: matching narrows it anyway, and it must not block other changes of the rule.
 */
export function checkRuleInput(rawOperations: unknown, rawGrants: unknown, existing: PushGrant[], now: number): { operations: string[]; pushGrants: PushGrantInput[] } {
  const operations = selectors(rawOperations);
  if (!Array.isArray(rawGrants) || rawGrants.length > PUSH_GRANT_LIMITS.perRepository) throw new AutomaticApprovalError(400, `pushGrants must list at most ${PUSH_GRANT_LIMITS.perRepository} push grants`);
  const seen = new Set<string>();
  const pushGrants = rawGrants.map((raw: unknown): PushGrantInput => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AutomaticApprovalError(400, 'a push grant must be an object');
    const { id, ...rest } = raw as Record<string, unknown>;
    let content: PushGrantContent;
    try { content = parseGrantContent(rest); }
    catch (e) { throw new AutomaticApprovalError(400, (e as Error).message); }
    let prior: PushGrant | undefined;
    if (Object.hasOwn(raw, 'id')) {
      prior = existing.find(grant => grant.id === id);
      if (!prior) throw new AutomaticApprovalError(400, 'unknown push grant id; reload the rules');
      if (seen.has(prior.id)) throw new AutomaticApprovalError(400, 'duplicate push grant id');
      seen.add(prior.id);
    }
    const outside = prior && sameGrantContent(prior, content) ? null : forceOutsidePush(content.branches, content.force, undefined, content.update);
    if (outside) throw new AutomaticApprovalError(400, `force push rules only narrow the push rule: ${outside}`);
    if (content.expiresAt !== null && content.expiresAt !== prior?.expiresAt) {
      const at = Date.parse(content.expiresAt);
      if (at <= now || at > now + PUSH_GRANT_LIMITS.maxExpiryDays * 24 * 3600_000 + CLOCK_SKEW_MS) {
        throw new AutomaticApprovalError(400, `a push grant expiry must be in the future and at most ${PUSH_GRANT_LIMITS.maxExpiryDays} days ahead`);
      }
    }
    return { ...(prior ? { id: prior.id } : {}), ...content };
  });
  return { operations, pushGrants };
}

/**
 * For a file saved in the future: the clock was wrong then, or is now. How long a grant with an end still lasts is
 * unknown, so none of them counts.
 */
function withoutTimedGrants(policy: Policy): Policy {
  return { ...policy, rules: policy.rules.map(rule => ({ ...rule, pushGrants: rule.pushGrants.filter(g => g.expiresAt === null) }))
    .filter(rule => rule.operations.length || rule.pushGrants.length) };
}

function stateOf(policy: Policy, repo: string, now: number): RuleState {
  const rule = policy.rules.find(r => r.repo === repo);
  return { ruleId: rule?.id ?? null, operations: [...rule?.operations ?? []], pushGrants: structuredClone((rule?.pushGrants ?? []).filter(g => grantUnexpired(g, now))) };
}

/** Applies a checked rule to one repository. Returns false when nothing would change. */
function applyRule(policy: Policy, repo: string, rawOperations: unknown, rawGrants: unknown, now: number): boolean {
  const current = policy.rules.find(r => r.repo === repo);
  const { operations, pushGrants } = checkRuleInput(rawOperations, rawGrants, current?.pushGrants ?? [], now);
  // A grant keeps its id only while its content is the same: an approval names exactly what was granted.
  const grants = pushGrants.map(({ id, ...content }): PushGrant => {
    const prior = current?.pushGrants.find(g => g.id === id);
    return prior && sameGrantContent(prior, content) ? prior : { id: randomBytes(16).toString('hex'), ...content };
  });
  const live = (list: PushGrant[]) => list.filter(g => grantUnexpired(g, now));
  const sameOperations = isDeepStrictEqual(current?.operations ?? [], operations);
  // A no-op save does not revoke the existing grant.
  if (sameOperations && isDeepStrictEqual(live(current?.pushGrants ?? []), live(grants))) return false;
  const others = policy.rules.filter(r => r.repo !== repo);
  // The rule id follows the other operations only, so a push grant change does not revoke them.
  policy.rules = [...others, { id: current && sameOperations ? current.id : randomBytes(16).toString('hex'), repo, operations, pushGrants: grants }];
  return true;
}

/** The rule selector that covers a request: job log reads need their own grant. */
export function grantFor(r: Pick<GateRequest, 'type' | 'operation'>): string {
  return r.type === 'repo.read' && isJobLogRead(String(r.operation?.target ?? '').toLowerCase()) ? JOB_LOG_GRANT : r.type;
}

/** Conditions no rule or grant waives. */
function eligible(rule: { repo: string }, r: GateRequest): boolean {
  if (r.type === 'pr.create' && (r.headRepo || r.prCreation?.plan?.headRepository)) return false;
  // Allowing a push or a resolved conversation does not allow the merge an armed auto-merge makes of it. Nobody
  // reads the page of an automatic approval, so an unanswered check needs the human too.
  if (r.operation && canTriggerAutoMerge(r.type, r.operation.draft, r.operation.snapshot)) return false;
  return rule.repo === r.repo.toLowerCase() && !r.recovery && !r.preparing && verificationBlock(r) === null && !r.prepareErrors.length && !r.unreviewed;
}

/** A read of repositories or their projects that the settings for all repositories may cover. Job logs never are. */
function openRead(r: GateRequest): boolean {
  return READ_OPERATIONS.includes(r.type) && grantFor(r) !== JOB_LOG_GRANT && eligible({ repo: r.repo.toLowerCase() }, r);
}
/** An API read or git transfer that can be tried without a login. GitHub's project data always needs one. */
export const triesPublicRead = (r: GateRequest): boolean => openRead(r) && r.type !== 'project.read';

/** What a push would do, from the reviewed snapshot and draft; null when they do not pin one exact publication. */
function pushFacts(r: GateRequest): PushFacts | null {
  const op = r.operation, snapshot = op?.snapshot;
  if (!op?.publication || !snapshot || !SHA_RE.test(op.publication.sha ?? '') || !isSafeBranch(op.target)
    || op.publication.ref !== `refs/heads/${op.target}` || snapshot.ref !== op.publication.ref || snapshot.new_sha !== op.publication.sha) return null;
  const isNew = snapshot.old_sha === null;
  if (!isNew && !SHA_RE.test(String(snapshot.old_sha ?? ''))) return null;
  // Anything but a plain fast-forward on record counts as a force push.
  const force = Boolean(op.draft['force-with-lease']) || snapshot.force_with_lease !== false || snapshot.fast_forward !== true;
  return { branch: op.target, isNew, force, defaultBranch: typeof snapshot.default_branch === 'string' && snapshot.default_branch ? snapshot.default_branch : null };
}

/**
 * Whether a stack may run under its rule although it also pushes branches: never when one of them is the
 * default branch, or when the saved review does not say which branch that is.
 */
function stackLeavesDefaultBranch(r: GateRequest): boolean {
  const { default_branch: name, branches } = r.operation?.snapshot ?? {};
  return typeof name === 'string' && name !== '' && Array.isArray(branches) && branches.length > 0
    && branches.every(b => typeof b?.head === 'string' && b.ref === `refs/heads/${b.head}` && b.head !== name);
}

type PushRule = { repo: string; pushGrants?: PushGrant[] };
/** The unexpired grants that cover a push, longest-lived first. */
function coveringGrants(rule: PushRule, r: GateRequest, now: number): PushGrant[] {
  const facts = r.type === 'git.push' && eligible(rule, r) ? pushFacts(r) : null;
  const life = (g: PushGrant) => g.expiresAt === null ? Infinity : Date.parse(g.expiresAt);
  return facts ? (rule.pushGrants ?? []).filter(g => grantCovers(g, facts, now)).sort((a, b) => life(a) === life(b) ? 0 : life(a) < life(b) ? 1 : -1) : [];
}

export function ruleMatches(rule: { id: string; repo: string; operations: string[]; pushGrants?: PushGrant[] }, r: GateRequest, now = Date.now()): boolean {
  if (r.type === 'git.push') return coveringGrants(rule, r, now).length > 0;
  if (MANUAL_ONLY.has(r.type) || !TYPES.has(r.type) || r.type === JOB_LOG_GRANT) return false;
  // Forced writes other than a granted push (stack rewrites and the like) stay manual.
  if (!eligible(rule, r) || !rule.operations.includes(grantFor(r)) || r.operation?.draft['force-with-lease']) return false;
  if (['issue.close', 'pr.close', 'issue.reopen', 'pr.reopen'].includes(r.type) && r.operation?.draft.comment !== undefined) return false;
  // Project associations are separate grants: a plain issue rule never covers them.
  const draft = r.operation?.draft ?? {};
  // Newly supported upserts and release retargets must not broaden existing metadata/creation grants.
  if (r.type === 'label.create' && draft.force === true) return false;
  if (r.type === 'release.create' && draft['generate-notes'] === true) return false;
  // Setting `draft` publishes a release or takes it back: neither is a metadata edit.
  if (r.type === 'release.edit' && (draft.tag !== undefined || draft.target !== undefined || draft.draft !== undefined)) return false;
  if (STACK_PUSHES.has(r.type) && !stackLeavesDefaultBranch(r)) return false;
  const listed = (value: unknown) => Array.isArray(value) && value.length > 0;
  if (r.type === 'issue.create' && listed(draft.project) && !rule.operations.includes('project.item-add')) return false;
  if (r.type === 'issue.edit' && listed(draft['add-project']) && !rule.operations.includes('project.item-add')) return false;
  if (r.type === 'issue.edit' && listed(draft['remove-project']) && !rule.operations.includes('project.item-delete')) return false;
  return true;
}

const GRANT_SCOPES = ['branch', 'pattern', 'existing', 'all'] as const;
const GRANT_HOURS: unknown[] = [null, 1, 24];

/**
 * The grant a human asks for while approving one push. Only choices come from the request: every
 * branch name is taken from the reviewed push itself.
 */
export function pushGrantFromApproval(r: GateRequest, raw: unknown, now: number): PushGrantContent {
  const bad = (message: string) => new AutomaticApprovalError(400, message);
  if (!object(raw, ['scope', 'force', 'excludeDefault', 'hours'])) throw bad('pushGrant is exactly {scope, force, excludeDefault, hours}');
  const { scope, force, excludeDefault, hours } = raw as Record<string, unknown>;
  if (!GRANT_SCOPES.includes(scope as typeof GRANT_SCOPES[number]) || typeof force !== 'boolean' || typeof excludeDefault !== 'boolean' || !GRANT_HOURS.includes(hours)) {
    throw bad('pushGrant needs scope branch, pattern, existing or all, boolean force and excludeDefault, and hours null, 1 or 24');
  }
  const facts = r.type === 'git.push' ? pushFacts(r) : null;
  if (!facts) throw bad('a push grant can only be added while approving a branch push');
  const { branch, defaultBranch } = facts;
  if (scope === 'branch' && excludeDefault && branch === defaultBranch) throw bad('this push is to the default branch, which excludeDefault would leave out of the grant');
  if (scope === 'pattern' && !branch.includes('/')) throw bad('this branch name has no "/" to build a pattern from');
  const include = scope === 'branch' ? [branch] : scope === 'pattern' ? [`${branch.split('/')[0]}/*`] : [];
  if (!include.every(isBranchPattern)) throw bad('this branch name cannot be written into a push rule; approve the push alone, or choose existing or all branches');
  try {
    return parseGrantContent({ create: scope !== 'existing', update: true, branches: { all: !include.length, include, exclude: [], excludeDefault },
      force: { mode: force ? 'same' : 'off' }, expiresAt: hours === null ? null : new Date(now + (hours as number) * 3600_000).toISOString() });
  } catch (e) { throw bad((e as Error).message); }
}

/** Human-owned policy, outside the agent socket directory. No GitHub access. */
export class AutomaticApprovals {
  private writes: Promise<unknown> = Promise.resolve();
  private now: () => number;
  constructor(now: () => number = () => Date.now()) { this.now = now; }

  private async read(): Promise<Policy> { return (await this.load()).policy; }

  /** `untimed`: the file holds grants with an end that do not count, see withoutTimedGrants. */
  private async load(): Promise<{ policy: Policy; untimed: boolean }> {
    let file;
    try {
      file = await open(paths.automaticApprovals, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > LIMIT) throw new Error('invalid file');
      const bytes = await file.readFile();
      if (bytes.length > LIMIT) throw new Error('invalid file');
      const policy = validate(JSON.parse(bytes.toString('utf8')));
      const untimed = stat.mtimeMs > this.now() + CLOCK_SKEW_MS && policy.rules.some(rule => rule.pushGrants.some(g => g.expiresAt !== null));
      return { policy: untimed ? withoutTimedGrants(policy) : policy, untimed };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { policy: { version: 2, rules: [], reads: { ...DEFAULT_READS } }, untimed: false };
      throw new AutomaticApprovalError(503, 'automatic approval rules are unreadable or invalid; manual approval is required');
    } finally { await file?.close(); }
  }

  async catalog() {
    const policy = await this.read(), now = this.now();
    const rules = policy.rules.map(rule => ({ ...rule, pushGrants: rule.pushGrants.filter(g => grantUnexpired(g, now)) }))
      .filter(rule => rule.operations.length || rule.pushGrants.length);
    return { revision: digest(policy), rules, reads: { ...policy.reads }, limits: { ...PUSH_GRANT_LIMITS }, operations: [
      { type: 'pr.create', title: 'Create pull requests', group: 'Pull requests' },
      { type: JOB_LOG_GRANT, title: 'Read Actions job logs through gate', group: 'Code', hint: 'Job logs only (gh-gate run view --log, --log-failed). Logs can contain secrets that GitHub did not mask. Separate from repository reads, which never include logs. No write permission is granted.' },
      ...Object.entries(OPERATIONS).filter(([type]) => TYPES.has(type)).map(([type, spec]) => ({ type, title: spec.title, group: spec.group,
        ...(spec.destructive ? { destructive: true } : {}),
        ...(type === 'label.create' ? { hint: 'Creation without --force only; forced updates always require individual approval.' } : {}),
        ...(type === 'release.create' ? { hint: 'Generated notes always require individual review of the final literal title and body.' } : {}),
        ...(type === 'release.edit' ? { hint: 'Metadata edits only; publishing a draft, turning a release back into a draft, and changing tag or target always require individual approval.' } : {}),
        ...(STACK_PUSHES.has(type) ? { hint: "Also pushes the stack's branches, without a push rule. A stack that would push the default branch always requires individual approval." } : {}),
        ...(type === 'pr.review' || type === 'pr.review-submit' ? { hint: 'Every review: also approving a pull request and requesting changes, not only comments. An approval can count toward the reviews that a merge needs.' } : {}),
        ...(type === 'repo.read' ? { hint: 'Issues, pull requests, files, releases and CI results through the API, except Actions job logs, which need their own rule. No write permission is granted.' } : {}),
        ...(type === 'project.read' ? { hint: "The GitHub Projects of the repository's owner: their names, fields and the items of this repository. Items of other repositories and draft items are left out. No write permission is granted." } : {}),
        ...(type === 'repo.fetch' ? { hint: 'Gated git fetch, pull and clone of branches and tags, including full history. Read-only; no write permission is granted.' } : {}) })),
    ] };
  }

  /** Agent-visible projection: one repository, no catalog revision or rule identities. */
  async forRepository(repo: string) {
    const state = stateOf(await this.read(), repo, this.now());
    return repositoryApprovals(repo, state.operations, state.pushGrants);
  }

  async current(repo: string): Promise<RuleState> { return stateOf(await this.read(), repo, this.now()); }

  /** One serialized read, change and atomic replace of the policy file. */
  private write(change: (policy: Policy, now: number, untimed: boolean) => boolean): Promise<Policy> {
    const task = this.writes.catch(() => {}).then(async () => {
      const { policy, untimed } = await this.load(), now = this.now();
      if (!change(policy, now, untimed)) return policy;
      // Expired grants go with any write; a rule with nothing left goes with them.
      policy.rules = policy.rules.map(rule => ({ ...rule, pushGrants: rule.pushGrants.filter(g => grantUnexpired(g, now)) }))
        .filter(rule => rule.operations.length || rule.pushGrants.length);
      if (policy.rules.length > 100) throw new AutomaticApprovalError(400, 'at most 100 repository rules are supported');
      const data = JSON.stringify(saved(policy), null, 2), next = validate(JSON.parse(data));
      if (Buffer.byteLength(data) > LIMIT) throw new AutomaticApprovalError(400, 'too many automatic approval rules');
      await mkdir(gateHome(), { recursive: true, mode: 0o700 });
      await writeDurable(paths.automaticApprovals, data);
      return next;
    });
    this.writes = task;
    return task;
  }

  /** Expired grants also go without a change of the rules. */
  async dropExpired(): Promise<void> {
    await this.write((policy, now, untimed) => untimed || policy.rules.some(rule => rule.pushGrants.some(g => !grantUnexpired(g, now))));
  }

  async update(body: any) {
    await this.write((policy, now) => {
      if (!object(body, ['revision', 'repo', 'operations', 'pushGrants']) || typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)
        || typeof body.repo !== 'string' || body.repo.length > 200 || !REPO_RE.test(body.repo)) {
        throw new AutomaticApprovalError(400, 'want the current revision, exact owner/repository, selected request types and push grants');
      }
      if (digest(policy) !== body.revision) throw new AutomaticApprovalError(409, 'automatic approval rules changed; reload before saving');
      return applyRule(policy, body.repo.toLowerCase(), body.operations, body.pushGrants, now);
    });
    return this.catalog();
  }

  /** The settings for reads of all repositories: saved from the review page only. */
  async updateReads(body: any) {
    await this.write((policy) => {
      if (!object(body, ['revision', 'public', 'all']) || typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)
        || typeof body.public !== 'boolean' || typeof body.all !== 'boolean') throw new AutomaticApprovalError(400, 'want the current revision and both read settings');
      if (digest(policy) !== body.revision) throw new AutomaticApprovalError(409, 'automatic approval rules changed; reload before saving');
      const reads = { public: body.public, all: body.all };
      if (isDeepStrictEqual(policy.reads, reads)) return false;
      policy.reads = reads;
      return true;
    });
    return this.catalog();
  }

  /** Adds one grant the daemon built while the human approved a push. Returns it with its id. */
  async addPushGrant(repo: string, content: PushGrantContent, revision: string): Promise<PushGrant> {
    let added: PushGrant | undefined;
    await this.write((policy, now) => {
      if (digest(policy) !== revision) throw new AutomaticApprovalError(409, 'automatic approval rules changed; reload and review before approving');
      const current = stateOf(policy, repo, now);
      applyRule(policy, repo, current.operations, [...current.pushGrants, content], now);
      added = policy.rules.find(r => r.repo === repo)!.pushGrants.at(-1);
      return true;
    });
    return added!;
  }

  /** Replaces one repository's rule only while it is still the rule that was reviewed. */
  async replace(repo: string, expected: RuleState, operations: unknown, pushGrants: unknown): Promise<RuleState> {
    const policy = await this.write((policy, now) => {
      if (!isDeepStrictEqual(stateOf(policy, repo, now), expected)) throw new AutomaticApprovalError(409, 'the automatic approval rule changed since review; refresh and review again');
      return applyRule(policy, repo, operations, pushGrants, now);
    });
    return stateOf(policy, repo, this.now());
  }

  async match(r: GateRequest): Promise<StandingApproval | undefined> {
    const now = this.now(), { rules, reads } = await this.read();
    // The switch shows entries of every repository; the rule of one repository leaves others out, so it must not win.
    if ((r.type === 'project.read' || r.type === 'repo.read') && reads.all && openRead(r)) return { id: ALL_READS };
    for (const rule of rules) {
      if (r.type === 'git.push') {
        const grant = coveringGrants(rule, r, now)[0];
        if (grant) return { id: rule.id, grantId: grant.id };
      } else if (ruleMatches(rule, r, now)) return { id: rule.id };
    }
    return reads.all && openRead(r) ? { id: ALL_READS } : undefined;
  }

  /** Whether the switch for all repositories is on and covers this read. */
  async showsEverywhere(r: GateRequest): Promise<boolean> { return openRead(r) && (await this.read()).reads.all; }

  /** Whether this read may be tried without a login before the human is asked. */
  async publicReads(r: GateRequest): Promise<boolean> { return triesPublicRead(r) && (await this.read()).reads.public; }

  /**
   * A push stays approved only while the exact grant that approved it exists, is unexpired and still
   * covers it. Other requests stay approved while their rule keeps its id.
   */
  async assertCurrent(ruleId: string, r: GateRequest, grantId?: string): Promise<void> {
    const { rules, reads } = await this.read(), now = this.now();
    const current = ruleId === ALL_READS ? reads.all && openRead(r)
      : ruleId === PUBLIC_READS ? reads.public && triesPublicRead(r)
      : r.type === 'git.push'
      ? grantId !== undefined && rules.some(rule => coveringGrants(rule, r, now).some(g => g.id === grantId))
      : rules.some(rule => rule.id === ruleId && ruleMatches(rule, r, now));
    if (!current) throw new Error(ruleId === ALL_READS || ruleId === PUBLIC_READS ? 'reading without asking was turned off; submit a new request' : 'automatic approval rule was removed or changed; submit a new request or use manual approval');
  }
}
