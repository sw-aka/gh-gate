import * as releaseDeletes from './release-delete.ts';
import { deleteTagName, type DeleteReview } from '../shared/release-delete.ts';
import * as releaseUploads from './release-upload.ts';
import { generatedRelease } from '../shared/release-notes.ts';
import * as releaseNotes from './release-notes.ts';
import { ensureIssueDevelopScope } from '../shared/issue-develop.ts';
import { assertIssueDevelopPins, persistTerminal as persistIssueDevelopTerminal } from './issue-develop.ts';
import { isLastComment } from '../shared/last-comment.ts';
import { assertPins as assertLastCommentPins } from './last-comment.ts';
import { authorizeSecretRepoDispatch } from './secret-set-policy.ts';
import { SecretUploads } from './secret-upload.ts';
import { SecretGate, secretWaitResult } from './secret-gate.ts';
import { createSecretSetService } from './secret-set.ts';
import { SECRET_SET_ENABLED, SECRET_SET_UNAVAILABLE, secretInputMetadata, type SecretInputMetadata } from '../shared/secret-input.ts';
import { ensureRepoForkScope, forkSource } from '../shared/repo-fork.ts';
import { persistTerminal as persistRepoForkTerminal } from './repo-fork.ts';
import { persistTerminal as persistRepoSyncTerminal } from './repo-sync.ts';
import { ensureRepoSyncScope } from '../shared/repo-sync.ts';
import { persistTerminal as persistIssueTransferTerminal } from './issue-transfer.ts';
import { ensureIssueTransferScope } from '../shared/issue-transfer.ts';
import { ensureLabelCloneScope } from '../shared/label-clone.ts';
import { LFS_STAGE_MAX_AGE_MS, lfsKeep } from './lfs-store.ts';
import { ReviewCommentReactionWriteError } from './review-comment-reactions.ts';
import { FileViewedWriteError } from './file-viewed.ts';
// Request lifecycle: submit (agent) -> pending -> approve/reject (human) -> done/failed.

import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { GateRequest, PrCreateSubmission, PrFields, RequestStatus, WaitResult } from '../shared/types.ts';
import { parseRequestDiff, unreadDiffProblem } from '../../ui/diff-parse.js';
import { REPO_RE, SHA_RE, isSafeBranch, repositoryNotAllowed, plainPrText, validateFields, validatePrHeadRepo } from '../shared/validate.ts';
import { join } from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import { gateHome, paths } from '../shared/paths.ts';
import { isSlim, Store, type StoredRequest } from './store.ts';
import { madeWrite, placeKey, unknownWrite, withWriteLedger, writeKey, type KeptWrite, type UnknownWrite, type WriteLedger } from './write-ledger.ts';
import { MAY_BE_PARTLY_MADE, mayHaveApplied } from '../shared/github-errors.ts';
import { requestReferences } from '../shared/history.ts';
import * as git from './git.ts';
import * as github from './github.ts';
import * as operations from './operations.ts';
import * as repositoryFetch from './repository-fetch.ts';
import { FETCH_BUNDLE_TTL_MS } from '../shared/repository-fetch.ts';
import * as repositoryRead from './repository-read.ts';
import * as publish from './publish.ts';
import * as stack from './stack.ts';
import * as templates from './templates.ts';
import type { TemplateKind, TemplateState } from '../shared/templates.ts';
import { importAssets, checkedAsset } from './assets.ts';
import { requestEditSet } from '../shared/edits.ts';
import { validateOperation, operationSpec } from '../shared/operations.ts';
import { mergeCommitPayload } from '../shared/merge-commit.ts';
import type { RecoveryLink } from '../shared/recovery.ts';
import * as recovery from './recovery.ts';
import { loadReviewContext } from './review-context.ts';
import * as prCreation from './pr-creation.ts';
import { readForkHead } from './pr-fork-head.ts';
import { assertPrCreationRecoveryFields, validatePrCreationRecovery, pinPrCreationRecoveryMilestone } from './pr-creation-recovery.ts';
import type { PrCreationPlan, PrCreationProgress } from '../shared/pr-creation.ts';
import { PendingReviewStartError } from './pending-reviews.ts';
import { isPendingReview } from '../shared/pending-reviews.ts';
import { FileReviewWriteError } from './file-review.ts';
import { prepareContextAction, assertContextActionPrepared, ContextActionError } from './context-actions.ts';
import { ReleaseAssetEditWriteError } from './release-asset-edit.ts';
import { BranchRenameWriteError } from './branch-rename.ts';
import { IssueDuplicateWriteError } from './issue-duplicate.ts';
import { CommentPinWriteError } from './comment-pin.ts';
import { removeRequestState } from './request-state.ts';
import { AutomaticApprovals, AutomaticApprovalError, JOB_LOG_GRANT, READ_OPERATIONS as READS, alwaysAllowed, checkRuleInput, grantFor, pushGrantFromApproval, type RuleState, type StandingApproval } from './automatic-approvals.ts';
import { ALL_READS, PUBLIC_READS, approvalRepository, approvedWithoutAsking } from '../shared/approvals.ts';
import { PublicReadsBusy, noteStoppedFetch, takePublicAnswer, tryPublicRead } from './public-read.ts';
import { textWithoutCredentials } from './read-filter.ts';
import { APPROVALS_UPDATE, APPROVALS_UPDATE_TITLE } from '../shared/approvals-update.ts';
import { TEST_REQUEST, TEST_REQUEST_REPO, TEST_REQUEST_TITLE } from '../shared/test-request.ts';
import { applyProposal, supportedProposal, asFields, parseProposal, ruleDraft, rulesOperation, rulesSnapshot } from './approvals-update.ts';
import { describeGrant, type PushGrant, type PushGrantContent } from '../shared/push-grants.ts';
import { isRepoCreate, repoCreateDestination } from '../shared/repo-create.ts';
import { repoRenameDestination, withoutSubmittedConfirmation } from '../shared/repo-admin.ts';
import { deleteConfirmationProblem } from './repo-admin.ts';
import { visibilityAcknowledgementProblem, withVisibilityAcknowledgementCleared, withVisibilityAcknowledgementReset, withoutSubmittedVisibilityAcknowledgement } from '../shared/repo-edit.ts';
import { isProject } from '../shared/projects.ts';
import { verificationBlock, UNVERIFIABLE_RECOVERY_ERROR, StaleStateError } from '../shared/verification.ts';
import * as projects from './projects.ts';
import { withoutEmptyProjectLists, type OperationFields } from '../shared/operations.ts';

const TERMINAL: RequestStatus[] = ['done', 'failed', 'rejected', 'cancelled'];
const MAX_BACKGROUND_PREPARATIONS = 4;
class PreparationStopped extends Error {}
/** What `POST /requests` accepts at the top level; the test request checks its own. */
const SUBMISSION_KEYS = new Set(['type', 'repo', 'target', 'fields', 'agent', 'template', 'headSha', 'bundle', 'prerequisite', 'refs', 'assets']);
const PR_SUBMISSION_KEYS = new Set(['type', 'repo', 'head', 'headSha', 'headRepo', 'baseSha', 'fields', 'agent', 'template', 'bundle']);
const MAX_PENDING = 25;
/** Reads that need no question, held or running at once. */
export const MAX_AUTOMATIC_READS = 50;
/** Of those, for one repository: its reads run one after another, so a slow one must not use up the places of the others. */
export const MAX_REPOSITORY_READS = 10;
/**
 * How long a request that a standing rule should approve is kept from the human, from when it is saved.
 * Under two minutes, so that the notification still arrives within two minutes when a companion's
 * poll is added.
 */
export const RULE_HOLD_MS = 110_000;
const MAX_IN_FLIGHT_SUBMITS = 4;
const MAX_IN_FLIGHT_FORK_PINS = 2;
const MAX_FORK_PINS_PER_MINUTE = 30;
const FORK_PINS_WINDOW_MS = 60_000;
export const MAX_WAITERS = 64;
function assertSupportedPrProjects(fields: PrFields): void {
  if (fields.projects.length) throw new HttpError(400, 'Projects are unavailable for PR creation; remove projects and review again before any GitHub or Git read. After creation, add the pull request with gh-gate project item-add <number> --url <pr-url>');
}

/** What a Reject that comes too late says: above all that a rule, not another person or window, decided. */
function tooLateToReject(r: GateRequest): string {
  const now = r.status === 'approved' ? 'It is being carried out now.' : r.status === 'done' ? 'It is already done.' : r.status === 'failed' ? 'It has already run, and failed.' : '';
  const auto = r.automaticApproval;
  if (!auto || auto.source === 'always-allow' || !now) return `request is ${r.status}`;
  const by = auto.source === 'public' ? 'gh-gate reads public repositories without asking, and had already started this one'
    : auto.source === 'all-repositories' ? 'your setting to read all repositories without asking had already approved it'
      : `your automatic approval rule for ${r.repo} (${r.operation?.spec.title ?? 'Create pull requests'}) had already approved it`;
  return `too late, because ${by}. ${now}`;
}

export class HttpError extends Error {
  status: number;
  /** 'stale': the reviewed GitHub state no longer matches; the approval page requires Refresh before approving again.
   *  'edited': another window saved an edit since this page loaded the request. */
  code?: 'stale' | 'edited';
  constructor(status: number, msg: string, code?: 'stale' | 'edited') { super(msg); this.status = status; if (code) this.code = code; }
}

/**
 * A page sends the draft it last got from the daemon as `saved`. When that is no longer the saved one, another window
 * edited the request: saving or approving from here would undo that edit unseen.
 */
function assertDraftUnchanged(r: GateRequest, body: any): void {
  if (body?.saved === undefined) return;
  if (!isDeepStrictEqual(body.saved, JSON.parse(JSON.stringify(r.operation?.draft ?? r.draft)))) throw new HttpError(409, 'this request was edited in another window', 'edited');
}

export interface GateHooks {
  /** Called once a new request is ready for review. */
  onNewRequest?: (r: GateRequest) => void;
}

/**
 * The human's repo allow-list, if they created one. Checked before any GitHub call so agents
 * cannot use the human's login to probe repos they have no business with. null = no list.
 */
async function allowedRepos(): Promise<string[] | null> {
  let text: string;
  try {
    text = await readFile(paths.allowedRepos, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    // Any other error must not silently switch the list off.
    throw new HttpError(503, 'gh-gate cannot read its allowed-repos list; ask the human to check it');
  }
  return text.split('\n').map((l) => l.replace(/#.*/, '').trim().toLowerCase()).filter(Boolean);
}

/**
 * Execution chain for an approved request. Writes of one repository run one after another, and so
 * do its reads, on a chain of their own. A gated fetch (repo.fetch) has its own chain: it can wait a long time for the
 * global fetch slot and must not hold back approved writes; conflicts on the shared mirror
 * are handled by the mirror lock it takes.
 */
function executionKey(r: GateRequest): string {
  // Nobody approved a public fetch: it must not hold up one that was approved for the same repository.
  if (r.type === 'repo.fetch' && r.automaticApproval?.source === 'public') return `public-fetch:${r.repo}`;
  // A slow read must not hold up an approved write either.
  if (r.type === 'repo.read' || r.type === 'project.read') return `read:${r.repo}`;
  return r.type === 'repo.fetch' ? `fetch:${r.repo}` : `execute:${r.repo}`;
}

const MAX_LISTED_REQUESTS = 100;
const MAX_PENDING_RULE_CHANGES = 5;

/** Human-created release candidates are private until this record was approved.
 * A failed status alone is not approval evidence. The daemon-owned approval log
 * survives execution failure/restart, and replacement staging starts a fresh log.
 */
function privateReleaseReplacement(r: GateRequest) {
  const review = r.type === 'release.create' ? r.operation?.releaseNotes : r.type === 'release.upload' ? r.operation?.releaseUpload : r.type === 'release.delete' ? r.operation?.releaseDelete : undefined;
  if (!review?.predecessor || r.status === 'approved' || r.status === 'done') return undefined;
  if (r.status === 'failed' && r.log.some(entry => entry.msg === 'approved by human')) return undefined;
  return review;
}

/** Blocking a duplicate still signals a conflict, but must not disclose a private
 * replacement's ID or review data. Use this at both lookup and locked publication.
 */
function duplicateSubmissionError(r: GateRequest): HttpError {
  return new HttpError(409, privateReleaseReplacement(r)
    ? 'an identical request is already waiting for review'
    : `an identical request (${r.id}) is waiting; use gh-gate status ${r.id} --wait`);
}

/** The agent context is only shown, but String() of an object can throw or read as something else. */
function plainAgentContext(agent: any): boolean {
  const parts = [agent?.cwd, agent?.pid, ...(Array.isArray(agent?.argv) ? agent.argv : []), ...Object.values(agent?.env ?? {})];
  return parts.every((v) => v === null || typeof v !== 'object');
}

/** Short label built only from what the agent submitted (never the human's draft or page-only data). */
function agentSubmittedSummary(r: GateRequest): string {
  const caller = r.type === 'release.create' ? r.operation?.releaseNotes?.original : r.type === 'release.upload' ? r.operation?.releaseUpload?.original : r.type === 'release.delete' ? r.operation?.releaseDelete?.original : undefined;
  const submitted: Record<string, unknown> = (caller?.fields ?? (r.operation ? r.operation.original : r.original) as Record<string, unknown> | undefined) ?? {};
  const label = (r.operation ? `${r.operation.spec.title} ${caller?.tag ?? r.operation.target}` : r.type).trim();
  // The linked issue tells parallel sub-issue and blocker requests on one issue apart.
  const linked = (['child', 'blocker'] as const).filter((k) => typeof submitted[k] === 'string' || typeof submitted[k] === 'number').map((k) => `${k} #${String(submitted[k]).replace(/^#/, '')}`).join(', ');
  const title = [linked, typeof submitted.title === 'string' ? submitted.title : ''].filter(Boolean).join(': ');
  const text = [label, title].filter(Boolean).join(': ').replace(/\s+/g, ' ').trim();
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

function repoAllowed(list: string[], repo: string): boolean {
  const r = repo.toLowerCase();
  return list.some((p) => p === r || (p.endsWith('/*') && r.startsWith(p.slice(0, -1))));
}

const notAllowed = (repo: string) => new HttpError(403, repositoryNotAllowed(repo));

async function ensureRepoAllowed(repo: string): Promise<void> {
  const allow = await allowedRepos();
  if (allow && !repoAllowed(allow, repo)) throw notAllowed(repo);
}

async function ensurePrRepositoriesAllowed(repo: string, headRepo?: string): Promise<void> {
  const fork = headRepo === undefined ? undefined : validatePrHeadRepo(repo, headRepo);
  const allow = await allowedRepos();
  for (const name of [repo, fork]) if (allow && name && !repoAllowed(allow, name)) throw notAllowed(name);
}

function requestHeadRepo(r: GateRequest): string | undefined {
  return r.headRepo ?? r.prCreation?.plan?.headRepository?.fullName ?? r.prCreationRecovery?.plan.headRepository?.fullName;
}

const requestPrScope = (r: GateRequest) => () => ensurePrRepositoriesAllowed(r.repo, requestHeadRepo(r));
const prTemplateReader = (repo: string, headRepo?: string) => headRepo === undefined ? undefined
  : (path: string) => github.templateRead(path, () => ensurePrRepositoriesAllowed(repo, headRepo));

/** Multi-repository operations never extend the allowlist. */
async function ensureOperationRepoAllowed(type: string, repo: string, fields?: OperationFields): Promise<void> {
  await ensureRepoAllowed(repo);
  if (type === 'repo.rename') await ensureRepoAllowed(repoRenameDestination(repo, fields ?? {}));
  if (type === 'repo.fork') await ensureRepoForkScope(fields ?? {}, ensureRepoAllowed);
  if (type === 'repo.sync') await ensureRepoSyncScope(fields ?? {}, ensureRepoAllowed);
  if (type === 'issue.transfer') await ensureIssueTransferScope(repo, fields ?? {}, ensureRepoAllowed);
  if (type === 'issue.develop') await ensureIssueDevelopScope(repo, fields ?? {}, ensureRepoAllowed);
  if (type === 'label.clone') await ensureLabelCloneScope(repo, fields ?? {}, ensureRepoAllowed);
}

/** A repository created from a template reads that template: it must pass the allowlist too. */
async function ensureTemplateAllowed(fields: Record<string, unknown> | undefined): Promise<void> {
  if (typeof fields?.template !== 'string') return;
  const allow = await allowedRepos();
  if (!allow || repoAllowed(allow, fields.template)) return;
  // The agent-supplied string is echoed only when it is a plain owner/repo, never raw.
  const named = fields.template.length <= 200 && REPO_RE.test(fields.template) ? fields.template : null;
  throw new HttpError(403, named ? `template repository ${named} is not in allowed-repos` : 'template repository is not in allowed-repos');
}
const requestTemplateAllowed = (r: GateRequest) => r.type === 'repo.fork' ? ensureRepoForkScope(r.operation!.draft, ensureRepoAllowed) : r.type === 'repo.sync' ? ensureRepoSyncScope(r.operation!.draft, ensureRepoAllowed) : r.type === 'issue.develop' ? ensureIssueDevelopScope(r.repo, r.operation!.draft, ensureRepoAllowed) : r.type === 'issue.transfer' ? ensureIssueTransferScope(r.repo, r.operation!.draft, ensureRepoAllowed) : r.type === 'label.clone' ? ensureLabelCloneScope(r.repo, r.operation!.draft, ensureRepoAllowed) : isRepoCreate(r.type) ? ensureTemplateAllowed(r.operation?.draft) : Promise.resolve();

/** Request-log text; pending review outcomes add their sanitized internal cause. */
export function executionFailureLog(type: string, e: unknown): string {
  const diagnostic = isPendingReview(type) && typeof (e as any)?.diagnostic === 'string' ? `; internal cause: ${(e as any).diagnostic}` : '';
  return `execution failed: ${textWithoutCredentials(String((e as Error)?.message ?? e)).slice(0, 4000)}${diagnostic}`;
}

/** Error text for the agent: first line only, without daemon paths. */
function agentMessage(e: unknown): string {
  return textWithoutCredentials(String((e as Error)?.message ?? e).split('\n')[0]).split(gateHome()).join('<gh-gate>').slice(0, 500);
}

/** What an older daemon did not save, or not in the way a review needs it. */
const missingReview = (r: GateRequest): string | null => publish.removedListMissing(r) ?? publish.uncheckedDiff(r);

interface Comparison {
  baseSha: string | null;
  commits: GateRequest['commits'];
  diff: string;
  diffMark?: string;
  headRemoteSha: string | null;
  prepareErrors: string[];
}

/** GitHub ignores the case of a repository's name. */
const sameRepo = (a: { repo: string }, b: { repo: string }): boolean => a.repo.toLowerCase() === b.repo.toLowerCase();

export class Gate {
  readonly secretUploads = new SecretUploads();
  #secretGate?: SecretGate;
  get secretInputEnabled(): boolean { return !!this.#secretGate; }
  async initializeSecretSet(testDependencies?: Pick<Parameters<typeof createSecretSetService>[0], 'fetch' | 'token' | 'now'>): Promise<void> {
    if (!SECRET_SET_ENABLED && !testDependencies) return;
    if (this.#secretGate) throw new Error('secret service already initialized');
    // Parent owns the Store implementation. Refuse activation if its durability API is absent.
    const publicationStore = this.store as Store & { holdTerminalPublication?: (r: GateRequest) => () => void };
    if (typeof publicationStore.holdTerminalPublication !== 'function') throw new Error('protected secret input requires terminal publication protection');
    const dependencies = { ...testDependencies, authorize: ensureRepoAllowed, authorizeDispatch: authorizeSecretRepoDispatch };
    const service = await createSecretSetService(dependencies);
    this.#secretGate = new SecretGate(service, this.store, r => this.hooks.onNewRequest?.(r), (repo, work) => {
      this.locked(`execute:${repo}`, work).catch(() => console.error('protected secret terminal persistence failed; inspect GitHub; no replay'));
    }, r => publicationStore.holdTerminalPublication!(r));
  }
  closeSecretSet(): void { this.#secretGate?.close(); }
  #stopping = false;
  #approving = 0;
  /** Approvals already under way are finished; new ones, human or automatic, are refused. */
  private approving<T>(work: () => Promise<T>): Promise<T> {
    if (this.#stopping) return Promise.reject(new HttpError(503, 'gh-gate is stopping; approve this request when it runs again'));
    this.#approving++;
    return work().finally(() => { this.#approving--; });
  }
  /** Before the daemon exits: true once no approved request is still being carried out, false after `limitMs`. */
  async finishApproved(limitMs: number): Promise<boolean> {
    this.#stopping = true;
    for (const end = Date.now() + limitMs; this.#approving || this.store.active().some((r) => r.status === 'approved');) {
      if (Date.now() >= end) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
    return true;
  }
  private protectedSecrets(): SecretGate {
    if (!this.#secretGate) throw new HttpError(503, SECRET_SET_UNAVAILABLE);
    return this.#secretGate;
  }
  submitSecret(metadata: SecretInputMetadata, bytes: Buffer, signal?: AbortSignal) {
    try { return this.protectedSecrets().submit(secretInputMetadata(metadata, 'submit'), bytes, signal); }
    catch (e) { bytes.fill(0); throw e; }
  }
  secretReview(id: string) { return this.protectedSecrets().review(id); }
  editSecret(id: string, metadata: SecretInputMetadata, bytes?: Buffer, signal?: AbortSignal) {
    try { return this.protectedSecrets().edit(id, secretInputMetadata(metadata, 'edit'), bytes, signal); }
    catch (e) { bytes?.fill(0); throw e; }
  }
  store: Store;
  hooks: GateHooks;
  private locks = new Map<string, Promise<unknown>>();
  private inFlightSubmits = 0;
  private inFlightForkPins = 0;
  private forkPinStarts: number[] = [];
  // New requests whose submission is still being prepared (not yet saved). Only the human UI reads this count.
  private arrivingSubmits = 0;
  private waiters = 0;
  private contextReads = 0;
  private contextPreparations = 0;
  // Background project reads: at most MAX_BACKGROUND_PREPARATIONS run at once; the rest wait in order.
  private preparationsRunning = 0;
  private preparationQueue: (() => void)[] = [];
  // Pending requests a standing rule is expected to approve, each with the timer that ends the hold.
  private ruleHolds = new Map<string, NodeJS.Timeout>();
  // Requests that timer has announced, until their rule or preparation settles: a late failure is not announced again.
  private toldEarly = new Set<string>();
  private holdEndListeners = new Set<() => void>();
  // Requests being rejected or cancelled, counted from the click until that is saved or failed. No rule approves these.
  private closing = new Map<string, number>();
  // The rule a submission matched before its read; it approves only if it still holds when the read ends.
  private capturedRules = new Map<string, { rule?: StandingApproval; policyUnavailable: boolean }>();
  // The verification a deferred recovery submission must pass; re-run on every Refresh while the request is open.
  private verifiers = new Map<string, (r: GateRequest) => Promise<void>>();
  // Bumped whenever the saved draft changes; a background read started under an older value never applies.
  private draftGenerations = new Map<string, number>();
  // One queued/running linked-branch preparation per request; newer edits coalesce.
  private developPreparations = new Set<string>();
  private automaticApprovals = new AutomaticApprovals();
  dropExpiredGrants(): Promise<void> { return this.automaticApprovals.dropExpired(); }
  constructor(store: Store, hooks: GateHooks = {}) { this.store = store; this.hooks = hooks; lfsKeep.inUse = () => this.lfsInUse(); }

  async automaticApprovalRules() {
    try { return await this.automaticApprovals.catalog(); }
    catch (e) { if (e instanceof AutomaticApprovalError) throw new HttpError(e.status, e.message); throw e; }
  }

  async updateAutomaticApprovalRules(body: unknown) {
    try { return await this.automaticApprovals.update(body); }
    catch (e) { if (e instanceof AutomaticApprovalError) throw new HttpError(e.status, e.message); throw e; }
  }

  /** Which reads need no question, for all repositories. Human only, like the rules. */
  async updateReadSettings(body: unknown) {
    try { return await this.automaticApprovals.updateReads(body); }
    catch (e) { if (e instanceof AutomaticApprovalError) throw new HttpError(e.status, e.message); throw e; }
  }

  async repositoryApprovals(rawRepo: unknown) {
    let repo: string;
    try { repo = approvalRepository(rawRepo); }
    catch { throw new HttpError(400, 'want an exact owner/repository (no URL or wildcard)'); }
    await ensureRepoAllowed(repo);
    try {
      const result = await this.automaticApprovals.forRepository(repo);
      await ensureRepoAllowed(repo);
      return result;
    } catch (e) { if (e instanceof AutomaticApprovalError) throw new HttpError(e.status, e.message); throw e; }
  }

  // ---- approvals.update: an agent's proposal to change one repository's rule ------------------
  // Local only. Nothing here calls GitHub, consults a rule or is reachable as an approval or edit
  // from the agent socket.

  private async policyCall<T>(work: () => T | Promise<T>): Promise<T> {
    try { return await work(); }
    catch (e) { if (e instanceof AutomaticApprovalError) throw new HttpError(e.status, e.message); throw e; }
  }

  private async submitRulesChange(raw: any): Promise<GateRequest> {
    if (raw.template !== undefined || raw.bundle !== undefined || raw.assets !== undefined) throw new HttpError(400, 'a rule change cannot include templates, bundles or assets');
    let repo: string;
    try { repo = approvalRepository(raw.repo); }
    catch { throw new HttpError(400, 'want an exact owner/repository (no URL or wildcard)'); }
    await ensureRepoAllowed(repo);
    let parsed: ReturnType<typeof parseProposal>;
    try { parsed = parseProposal(raw.fields); }
    catch (e) { throw new HttpError(400, (e as Error).message); }
    const { proposal, reason } = parsed;
    // The same lock as every other publication: one waiting change per repository, and the capacity limit.
    return this.locked('submission-publication', async () => {
      await ensureRepoAllowed(repo);
      const twin = this.store.active().find((r) => r.type === APPROVALS_UPDATE && r.repo === repo);
      if (twin) throw new HttpError(409, `a rule change for this repository (${twin.id}) is already waiting; use gh-gate status ${twin.id} --wait`);
      // A rule change needs no GitHub read, so made-up repository names must not be able to fill the queue.
      if (this.store.active().filter((r) => r.type === APPROVALS_UPDATE).length >= MAX_PENDING_RULE_CHANGES) throw new HttpError(429, 'too many rule changes are waiting for approval; ask the human to review them first');
      if (this.waitingCount() >= MAX_PENDING) throw new HttpError(429, 'too many requests waiting for approval');
      const now = Date.now(), current = await this.policyCall(() => this.automaticApprovals.current(repo));
      if (proposal.revokePush.some((id) => !current.pushGrants.some((grant) => grant.id === id))) throw new HttpError(400, 'no current push grant has the id to revoke; read them with gh-gate approvals');
      const { draft, changed } = applyProposal(current, proposal, now);
      if (!changed) throw new HttpError(400, 'the current rules already match this proposal; nothing to change');
      await this.policyCall(() => checkRuleInput(draft.operations, draft.pushGrants, current.pushGrants, now));
      const created = new Date(now).toISOString(), a = raw.agent ?? {};
      const display: PrFields = { title: APPROVALS_UPDATE_TITLE, body: '', base: '', draft: false, labels: [], reviewers: [], assignees: [], milestone: null, projects: [] };
      const r: GateRequest = {
        id: randomBytes(6).toString('hex'), type: APPROVALS_UPDATE, repo, status: 'pending', createdAt: created, updatedAt: created,
        operation: rulesOperation(current, proposal, reason, draft), original: structuredClone(display), draft: display, head: '', headSha: '', baseSha: null, headRemoteSha: null,
        commits: [], diff: '', prepareErrors: [], rejectReason: null, result: null, error: null, log: [],
        agent: { cwd: String(a.cwd ?? '').slice(0, 4096), argv: Array.isArray(a.argv) ? a.argv.slice(0, 200).map((x: unknown) => String(x).slice(0, 70000)) : [], pid: Number(a.pid) || 0, env: {} },
      };
      await this.store.save(r, 'submitted by agent', { publishAfterPersist: true });
      this.hooks.onNewRequest?.(r);
      return r;
    });
  }

  /** Human edit of the resulting rule, checked like a settings save against the reviewed current rule. */
  private editRulesChange(id: string, body: any): Promise<GateRequest> {
    return this.locked(id, async () => {
      const saved = this.must(id);
      if (saved.status !== 'pending') throw new HttpError(409, `request is ${saved.status}`);
      if (!body || typeof body !== 'object' || Object.keys(body).some((key) => !['draft', 'revision', 'saved'].includes(key))) throw new HttpError(400, 'want exactly {draft, revision}');
      assertDraftUnchanged(saved, body);
      if (body.revision !== saved.operation!.revision) throw new HttpError(409, 'this review changed; reload before saving');
      const draft = body.draft;
      if (!draft || typeof draft !== 'object' || Array.isArray(draft) || Object.keys(draft).length !== 2 || !Object.hasOwn(draft, 'operations') || !Object.hasOwn(draft, 'pushGrants')) {
        throw new HttpError(400, 'a rule draft is exactly {operations, pushGrants}');
      }
      await ensureRepoAllowed(saved.repo);
      const checked = await this.policyCall(() => checkRuleInput(draft.operations, draft.pushGrants, rulesSnapshot(saved).current.pushGrants, Date.now()));
      const next = structuredClone(saved);
      next.operation!.draft = asFields(checked);
      await this.store.save(next, 'human edited the proposed rules', { publishAfterPersist: true });
      return next;
    });
  }

  /** Re-reads the current rule and applies the agent's proposal to it again; page edits do not survive. */
  private refreshRulesChange(id: string): Promise<GateRequest> {
    return this.locked(id, async () => {
      const saved = this.must(id);
      if (saved.status !== 'pending') throw new HttpError(409, `request is ${saved.status}`);
      await ensureRepoAllowed(saved.repo);
      const { reason, proposal: asked, leftOut = [] } = rulesSnapshot(saved), proposal = supportedProposal(asked), current = await this.policyCall(() => this.automaticApprovals.current(saved.repo));
      const discarded = !isDeepStrictEqual(saved.operation!.draft, saved.operation!.original);
      const next = structuredClone(saved);
      next.operation = rulesOperation(current, proposal, reason, applyProposal(current, proposal, Date.now()).draft, discarded,
        [...new Set([...leftOut, ...asked.allow.filter((type) => !proposal.allow.includes(type))])].sort());
      await this.store.save(next, `refreshed the current rule and re-applied the proposal${discarded ? '; edits made on this page were discarded' : ''}`, { publishAfterPersist: true });
      return next;
    });
  }

  /** Called under the request lock, for a pending approvals.update. */
  private async approveRulesChange(r: GateRequest, body: any, automatic: boolean): Promise<GateRequest> {
    if (automatic) throw new HttpError(409, 'a rule change requires individual human approval');
    if (!body || typeof body !== 'object' || Object.keys(body).some((key) => !['draft', 'revision'].includes(key))) throw new HttpError(400, 'approve a rule change with exactly {draft, revision}');
    if (body.revision !== r.operation!.revision || !isDeepStrictEqual(body.draft, r.operation!.draft)) throw new HttpError(409, 'draft or review changed; save and review again');
    await ensureRepoAllowed(r.repo);
    const reviewed: RuleState = rulesSnapshot(r).current, current = await this.policyCall(() => this.automaticApprovals.current(r.repo));
    if (!isDeepStrictEqual(current, reviewed)) throw new HttpError(409, 'the automatic approval rule changed since review; refresh and review again', 'stale');
    const draft = ruleDraft(r);
    try { checkRuleInput(draft.operations, draft.pushGrants, reviewed.pushGrants, Date.now()); }
    catch (e) { throw new HttpError(409, `cannot approve: ${(e as Error).message}; press Refresh`); }
    await this.saveApproval(r, 'approved by human');
    // Its own chain: removing a permission must not wait behind the GitHub writes that use it.
    this.locked(`rules:${r.repo}`, () => this.executeRulesChange(r)).catch((e) => console.error(`execute ${r.id}:`, e));
    return r;
  }

  /** Writes the policy, and only that. Pending requests are not looked at again. */
  private async executeRulesChange(r: GateRequest): Promise<void> {
    const publishTerminal = this.store.holdTerminalPublication(r);
    let message: string;
    try {
      await ensureRepoAllowed(r.repo);
      const draft = ruleDraft(r);
      const saved = await this.automaticApprovals.replace(r.repo, rulesSnapshot(r).current, draft.operations, draft.pushGrants);
      r.status = 'done';
      r.result = { url: '', edited: !isDeepStrictEqual(r.operation!.draft, r.operation!.original), rules: { operations: saved.operations, pushGrants: saved.pushGrants } };
      message = `completed: saved automatic approval rules for ${r.repo}: operations ${saved.operations.join(', ') || 'none'}; push grants: ${saved.pushGrants.map((g) => `${g.id}: ${describeGrant(g)}`).join(' | ') || 'none'}`;
    } catch (e) {
      r.status = 'failed';
      r.error = agentMessage(e);
      message = executionFailureLog(r.type, e);
    }
    await this.store.save(r, message).catch((e) => {
      console.error(`saving ${r.id}:`, e);
      // Only a saved success can be published; without this the request would look approved for ever.
      if (r.status === 'done') { r.status = 'failed'; r.error = 'the automatic approval rules were changed, but gh-gate could not save the result; check the rules'; }
    });
    publishTerminal();
  }

  // ---- gate.test: a harmless request to try the gate out ---------------------------------------
  // Fixed content from this file. Approving it runs nothing: no GitHub call, git, file or rule.

  private async submitTest(raw: any): Promise<GateRequest> {
    if (Object.keys(raw).some((key) => !['type', 'agent'].includes(key))) throw new HttpError(400, 'a test request takes no repository, target or fields');
    return this.locked('submission-publication', async () => {
      const twin = this.store.active().find((r) => r.type === TEST_REQUEST);
      if (twin) throw new HttpError(409, `a test request (${twin.id}) is already waiting; use gh-gate status ${twin.id} --wait`);
      if (this.waitingCount() >= MAX_PENDING) throw new HttpError(429, 'too many requests waiting for approval');
      const now = new Date().toISOString(), a = raw.agent ?? {};
      const display: PrFields = { title: 'Try out gh-gate: nothing changes on GitHub', body: '', base: '', draft: false, labels: [], reviewers: [], assignees: [], milestone: null, projects: [] };
      const r: GateRequest = {
        id: randomBytes(6).toString('hex'), type: TEST_REQUEST, repo: TEST_REQUEST_REPO, status: 'pending', createdAt: now, updatedAt: now,
        operation: { target: '', spec: { title: TEST_REQUEST_TITLE, group: 'Code', target: 'none', fields: [] }, original: {}, draft: {}, snapshot: {}, revision: randomBytes(32).toString('hex') },
        original: structuredClone(display), draft: display, head: '', headSha: '', baseSha: null, headRemoteSha: null,
        commits: [], diff: '', prepareErrors: [], rejectReason: null, result: null, error: null, log: [],
        agent: { cwd: String(a.cwd ?? '').slice(0, 4096), argv: Array.isArray(a.argv) ? a.argv.slice(0, 20).map((x: unknown) => String(x).slice(0, 1000)) : [], pid: Number(a.pid) || 0, env: {} },
      };
      await this.store.save(r, 'submitted by agent', { publishAfterPersist: true });
      this.hooks.onNewRequest?.(r);
      return r;
    });
  }

  /** Called under the request lock, for a pending gate.test. The decision is the whole effect. */
  private async approveTest(r: GateRequest, body: any, automatic: boolean): Promise<GateRequest> {
    if (automatic) throw new HttpError(409, 'a test request requires individual human approval');
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || body.revision !== r.operation!.revision) throw new HttpError(400, 'approve a test request with exactly {revision}');
    const next = structuredClone(r);
    next.status = 'done';
    next.result = { url: '', edited: false };
    await this.store.save(next, 'approved by human', { publishAfterPersist: true });
    return next;
  }

  /** Requests for one repository that an agent is still waiting on (pending or approved), newest first. */
  async repositoryRequests(rawRepo: unknown) {
    let repo: string;
    try { repo = approvalRepository(rawRepo); }
    catch { throw new HttpError(400, 'want an exact owner/repository (no URL or wildcard)'); }
    await ensureRepoAllowed(repo);
    // Every local agent shares this list. Reads are left out: their IDs would let another agent fetch an approved read result.
    // A human-only replacement's ID and repository association are private too,
    // including staged orphans whose predecessor was never durably retired.
    const open = this.store.active().filter((r) => (r.status === 'pending' || r.status === 'approved') && !privateReleaseReplacement(r) && r.repo.toLowerCase() === repo && r.type !== 'repo.read' && r.type !== 'repo.fetch' && r.type !== 'project.read' && r.type !== 'secret.set')
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return {
      requests: open.slice(0, MAX_LISTED_REQUESTS).map((r) => ({ ...this.waitResult(r), createdAt: r.createdAt, summary: agentSubmittedSummary(r) })),
      ...(open.length > MAX_LISTED_REQUESTS ? { truncated: true } : {}),
    };
  }

  /** What creation recovery checks read: the request's linked family in full (see Store.linkedFull). */
  private creationRecoveryHistory(r: GateRequest): GateRequest[] {
    return this.store.linkedFull([r.id, ...requestReferences(r)]);
  }

  private async ensureAutomaticApprovalCurrent(r: GateRequest): Promise<void> {
    if (!r.automaticApproval) return;
    await this.automaticApprovals.assertCurrent(r.automaticApproval.ruleId, r, r.automaticApproval.grantId);
    // Another creation in the same place was approved before that one failed: only the same write stops here.
    this.assertNoUnknownWrite(r, true);
  }

  /** The same write was lost, and not the one the human saw on the page of `r` when approving it. Then it is not sent; asked again, the page warns. */
  private assertNotLostSince(r: GateRequest): void {
    if (r.automaticApproval || READS.includes(r.type)) return;
    const earlier = this.unknownEarlier(r);
    if (!earlier?.same || earlier.at === r.uncertainEarlier?.at) return;
    throw new HttpError(409, `the same request ${earlier.id ?? '(deleted from the history)'} failed and the human did not see that before approving this one, and GitHub may have made its change, so gh-gate did not repeat it; check GitHub, and submit it again if it is still needed`);
  }

  /**
   * A failed write that GitHub made or may have made, and that `r` would repeat: the same write, or for something that
   * is added each time, such as a comment, any one of its type in the same place. A rule must not send `r` then: only the
   * human can look at GitHub first. The same write done later settles it, since GitHub is then as the agent asked. For the
   * place it is enough that the human approved another one there. `id` is null when history retention deleted the request.
   */
  private unknownEarlier(r: GateRequest): { id: string | null; same: boolean; at: string } | undefined {
    if (READS.includes(r.type)) return undefined;
    const key = writeKey(r), place = placeKey(r);
    const alike = [...this.store.values()].filter((x) => x.id !== r.id && x.type === r.type && sameRepo(x, r));
    const failed: { id: string | null; write: UnknownWrite }[] = this.store.unknownWrites().map((write) => ({ id: null, write }));
    for (const x of alike) { const write = isSlim(x) ? x.unknownWrite : unknownWrite(x); if (write) failed.push({ id: x.id, write }); }
    const found = failed.map(({ id, write }) => ({ id, write, same: write.key === key })).filter(({ write, same }) => same || (place !== undefined && write.place === place))
      .sort((a, b) => Number(b.same) - Number(a.same) || b.write.at.localeCompare(a.write.at))
      .find(({ write, same }) => { const by = this.settledBy(write, alike); return same ? by !== 'same' : by === undefined; });
    return found && { id: found.id, same: found.same, at: found.write.at };
  }

  /** What was done after an unknown write: the `same` write, or `another` one in its place that the human approved. */
  private settledBy(write: UnknownWrite, alike: StoredRequest[]): 'same' | 'another' | undefined {
    // By a request that history retention deleted before the lost one.
    const deleted = this.store.settledWrite(write);
    if (deleted === 'same') return 'same';
    let another = deleted === 'another';
    for (const x of alike) {
      if (x.status !== 'done') continue;
      const made = isSlim(x) ? x.madeWrite : madeWrite(x);
      // One whose page showed this loss came after it, whatever the clock says.
      if (!made || (x.updatedAt <= write.at && made.knew !== write.at)) continue;
      if (made.key === write.key) return 'same';
      // Without that loss on its page, the human did not know of it.
      if (write.place !== undefined && made.place === write.place && made.knew === write.at) another = true;
    }
    return another ? 'another' : undefined;
  }

  /** Before history retention deletes `r`: what it says about unknown writes stays, as hashes without content. */
  private async keepWhatIsUnknown(r: StoredRequest): Promise<void> {
    const write = isSlim(r) ? r.unknownWrite : unknownWrite(r);
    if (write) {
      const by = this.settledBy(write, [...this.store.values()].filter((x) => x.type === r.type && sameRepo(x, r)));
      if (by === 'same' && !this.store.settledWrite(write)) return;
      const { place, ...same } = write, kept = by === undefined ? write : same;
      await this.store.keepUnknownWrites((all) => [...all.filter((x) => x.key !== write.key || x.at !== write.at), ...by === 'same' ? [] : [kept]].sort((a, b) => a.at.localeCompare(b.at)));
    } else if (r.status === 'done') {
      // `r` may settle a lost write whose request is still there, or one that was deleted before.
      const settles: KeptWrite[] = [];
      for (const x of this.store.values()) {
        if (x.type !== r.type || !sameRepo(x, r) || x.status !== 'failed') continue;
        const lost = isSlim(x) ? x.unknownWrite : unknownWrite(x), by = lost && this.settledBy(lost, [r]);
        if (by && by !== this.store.settledWrite(lost)) settles.push({ key: lost.key, at: lost.at, settled: by });
      }
      if (!settles.length && !this.store.unknownWrites().some((x) => this.settledBy(x, [r]))) return;
      await this.store.keepUnknownWrites((all) => [...all.filter((x) => !settles.some((s) => s.key === x.key && s.at === x.at)).flatMap((x) => {
        if (x.settled) return [x];
        const by = this.settledBy(x, [r]), { place, ...same } = x;
        return by === 'same' ? [] : [by === 'another' ? same : x];
      }), ...settles].sort((a, b) => a.at.localeCompare(b.at)));
    }
  }

  private assertNoUnknownWrite(r: GateRequest, onlySame = false): void {
    const earlier = this.unknownEarlier(r);
    if (!earlier || (onlySame && !earlier.same)) return;
    const name = earlier.id ?? '(deleted from the history)';
    throw new HttpError(409, earlier.same ? `the same request ${name} failed and GitHub may have made its change, so a rule does not repeat it; it needs the human's own approval`
      : `request ${name} of the same type failed here and GitHub may have made its change, so a rule does not send another one; it needs the human's own approval`);
  }

  /**
   * A push grant treats the default branch apart (it may leave it out, and a force push to it needs its
   * exact name), and a stack rule never pushes it, so a push or stack they approved re-reads which branch that is before writing: a long upload or a
   * queued push can outlast a change. A failed read stops the push.
   */
  private async ensureDefaultBranchUnchanged(r: GateRequest): Promise<void> {
    const snapshot = r.operation?.snapshot;
    if (!r.automaticApproval || !['git.push', 'stack.create', 'stack.sync'].includes(r.type) || !snapshot) return;
    if (await github.defaultBranch(r.repo) !== snapshot.default_branch) throw new Error(`the default branch changed since review; this ${r.type === 'git.push' ? 'push' : 'stack'} needs your own approval`);
  }

  private must(id: string): GateRequest {
    const r = this.store.get(id);
    if (!r) {
      // Agents polling a request id must learn that history retention removed it, not see a crash.
      // The period itself is the human's setting and is not shown: agents read this message.
      if (this.store.isDamaged(id)) throw new HttpError(404, `request ${id}: its saved file is damaged; check GitHub before asking again`);
      if (this.store.deletedInfo(id)) throw new HttpError(404, `no request ${id}: it was resolved and has since been deleted by history retention`);
      throw new HttpError(404, `no request ${id}${typeof this.historyRetentionDays === 'number' ? ' (resolved requests are deleted after a while by history retention)' : ''}`);
    }
    return r;
  }

  /** Current history retention period, kept up to date by HistoryRetention; undefined until it has read the setting. */
  historyRetentionDays?: number | null;

  /**
   * History retention: delete one resolved request and the state that exists only for it. Runs
   * under the repository's recovery lock (recovery requests that name a source are created under
   * it) and the request's own lock, and re-checks eligibility there. The request's own state is
   * removed first; when that fails the request is kept and the error rethrown.
   */
  deleteHistoryRequest(id: string, stillEligible: (r: StoredRequest) => boolean, retentionDays: number): Promise<boolean> {
    // Only list fields are read here (id, repo, status, eligibility), so a slim request's file is not read.
    const repo = this.store.peek(id)?.repo;
    if (repo === undefined) return Promise.resolve(false);
    return this.locked(`recovery-repo:${repo}`, () => this.locked(id, async () => {
      const r = this.store.peek(id);
      if (!r || !stillEligible(r) || this.store.isHeld(id)) return false;
      this.store.assertDeletable(id);
      await this.keepWhatIsUnknown(r);
      await removeRequestState(r);
      await this.store.delete(id, retentionDays);
      this.verifiers.delete(id); this.capturedRules.delete(id); this.draftGenerations.delete(id); this.developPreparations.delete(id);
      return true;
    }));
  }

  /**
   * Agent download of a completed gated fetch's bundle. The allowlist and the automatic
   * approval the fetch ran under (if any) are rechecked first; when either no longer allows
   * it, the bundle is deleted and the download refused.
   */
  async fetchBundle(id: string): Promise<{ file: string; size: number }> {
    const r = this.must(id);
    try {
      await ensureRepoAllowed(r.repo);
      await this.ensureAutomaticApprovalCurrent(r);
    } catch (e) {
      if (r.type === 'repo.fetch') await repositoryFetch.discardFetchBundle(r.id).catch(() => {});
      if (e instanceof HttpError) throw e;
      throw new HttpError(403, agentMessage(e));
    }
    try { return await repositoryFetch.fetchBundle(r); }
    catch (e) { throw new HttpError((e as { status?: number }).status ?? 500, agentMessage(e)); }
  }

  /** Run state changes for one request strictly one after another. */
  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.locks.set(id, next);
    // A settled entry would keep the finished request, with its diff, in memory until the daemon stops.
    const settled = () => { if (this.locks.get(id) === next) this.locks.delete(id); };
    next.then(settled, settled);
    return next;
  }

  /** Publish prepared requests atomically across both submission paths. Preparation
   * remains concurrent/bounded; the last grant, duplicate and capacity checks stay
   * inside this short lock through persistence, including any asynchronous Store work.
   * A request saved as preparing reads GitHub Projects after this response; see runPreparation.
   */
  private publishSubmission(r: GateRequest, findDuplicate: () => GateRequest | undefined, verifyPrepared?: (r: GateRequest) => Promise<void>, fallback?: StandingApproval): Promise<GateRequest> {
    return this.locked('submission-publication', async () => {
      await requestPrScope(r)();
      // An identical read that is already answered needs no second question, so it is no duplicate of one.
      const twin = fallback ? undefined : findDuplicate();
      if (twin) throw duplicateSubmissionError(twin);
      // Captured now, while the standing grant is what the agent's request was submitted under.
      const captured = await this.matchRule(r.preparing ? { ...r, preparing: false } : r);
      this.noteUnknownEarlier(r, captured);
      this.checkRoom(r, captured.rule ?? fallback);
      if (r.preparing) {
        this.capturedRules.set(r.id, captured);
        if (verifyPrepared) this.verifiers.set(r.id, verifyPrepared);
        await this.saveNew(r, captured.rule, 'submitted by agent; reading GitHub project data');
        setImmediate(() => { this.runPreparation(r.id, { publish: true, verifyPrepared }).catch((e) => console.error(`preparation ${r.id}:`, agentMessage(e))); });
        return r;
      }
      // Capture only a standing grant that exists before this new request is
      // published. Settings changes never scan/reapprove pending history.
      const { rule = fallback, policyUnavailable } = captured;
      await this.saveNew(r, rule, policyUnavailable ? 'submitted by agent; automatic approval unavailable, manual review required' : 'submitted by agent');
      this.dispatchPublished(r, rule);
      return r;
    });
  }

  /** Tells the human that the same write may already be on GitHub, and takes the rule out that would repeat it. */
  private noteUnknownEarlier(r: GateRequest, captured?: { rule?: StandingApproval }): void {
    const earlier = this.unknownEarlier(r);
    if (!earlier) return;
    r.uncertainEarlier = { id: earlier.id, at: earlier.at, rule: captured === undefined || Boolean(captured.rule), ...(earlier.same ? {} : { other: true as const }) };
    if (captured) delete captured.rule;
  }

  /** The same after the human changed what `r` asks for or where. */
  private noteUnknownEarlierAgain(r: GateRequest): void {
    const before = r.uncertainEarlier; delete r.uncertainEarlier;
    // The rule that did not send it then is still the reason on the page for the same loss.
    this.noteUnknownEarlier(r, {}); const now = r.uncertainEarlier as GateRequest['uncertainEarlier'];
    if (now && before?.rule && now.at === before.at) now.rule = true;
  }

  /** `failed` may have changed GitHub: tells the human so on the waiting requests that would repeat it. */
  private warnWaiting(failed: GateRequest): void {
    if (!unknownWrite(failed)) return;
    for (const x of this.store.pending()) if (x.id !== failed.id && x.type === failed.type && sameRepo(x, failed)) this.refreshWarning(x.id);
  }

  /** Shows on a waiting request the lost write that it would repeat now. */
  private refreshWarning(id: string): void {
    this.locked(id, async () => {
      const waiting = this.store.get(id);
      if (waiting?.status !== 'pending') return;
      const before = waiting.uncertainEarlier, earlier = this.unknownEarlier(waiting);
      if (!earlier || (before?.id === earlier.id && before.at === earlier.at && before.other !== true === earlier.same)) return;
      waiting.uncertainEarlier = { id: earlier.id, at: earlier.at, rule: before?.rule === true, ...(earlier.same ? {} : { other: true as const }) };
      await this.store.save(waiting, `request ${earlier.id ?? '(deleted from the history)'} failed and GitHub may have made its change`);
    }).catch((e) => console.error(`warning ${id}:`, agentMessage(e)));
  }

  /** Requests that need the human, or may: a read that a rule or setting is about to answer is no question. */
  private waitingCount(): number {
    return this.store.pending().filter((r) => !(READS.includes(r.type) && this.ruleHolds.has(r.id))).length;
  }

  /** A full list stops new questions, not reads that need none. Those have their own limit, for all agents together. */
  private checkRoom(r: GateRequest, rule: StandingApproval | undefined): void {
    if (!rule || !READS.includes(r.type)) {
      if (this.waitingCount() >= MAX_PENDING) throw new HttpError(429, 'too many requests waiting for approval');
      return;
    }
    const reads = this.store.active().filter((x) => READS.includes(x.type) && (x.status === 'pending' ? this.ruleHolds.has(x.id) : Boolean(x.automaticApproval)));
    if (reads.length >= MAX_AUTOMATIC_READS || reads.filter((x) => x.repo === r.repo).length >= MAX_REPOSITORY_READS) throw new HttpError(429, 'busy with other reads; retry later');
  }

  /** The standing rule that would approve this request, if any. A failed policy read means manual review. */
  private async matchRule(r: GateRequest): Promise<{ rule?: StandingApproval; policyUnavailable: boolean }> {
    // approveRequest never lets a rule approve these, so they must not be held for one.
    if (r.type === 'release.upload' || generatedRelease(r.type, r.operation?.draft)) return { policyUnavailable: false };
    try { return { rule: await this.automaticApprovals.match(r), policyUnavailable: false }; }
    catch { return { policyUnavailable: true }; }
  }

  /**
   * A read that no rule or setting covers is first tried without a login. If GitHub answers, it is public
   * and needs no question. This runs before the request is saved, so the human never sees it come and go.
   */
  private async publicReadApproval(r: GateRequest): Promise<StandingApproval | undefined> {
    if (!READS.includes(r.type)) return undefined;
    const approval = { id: PUBLIC_READS };
    try {
      if ((await this.matchRule(r)).rule || !await this.automaticApprovals.publicReads(r)) return undefined;
      const guard = async () => {
        await ensureRepoAllowed(r.repo);
        if (!await this.automaticApprovals.publicReads(r)) throw new Error('reading without asking was turned off');
      };
      return await tryPublicRead(r, guard) ? approval : undefined;
    } catch (e) {
      if (e instanceof PublicReadsBusy) throw new HttpError(429, 'busy reading public repositories; retry later');
      return undefined;
    }
  }

  /** Pending requests that need the human. One a standing rule is about to approve is left out until its hold ends. */
  waitingForHuman(): GateRequest[] {
    return this.store.pending().filter((r) => !this.ruleHolds.has(r.id));
  }

  /** Calls `fn` when a hold ends, which can add a request to waitingForHuman() without any saved change. */
  onHoldEnd(fn: () => void): () => void {
    this.holdEndListeners.add(fn);
    return () => this.holdEndListeners.delete(fn);
  }

  /**
   * The hold begins before the save, which publishes the request: a companion's read in between must not see it.
   * `awaitingRule` is saved with it, so a daemon that stops during the hold tells the human after its restart.
   */
  private async saveNew(r: GateRequest, rule: StandingApproval | undefined, log: string): Promise<void> {
    if (rule) { this.holdForRule(r.id); r.awaitingRule = true; }
    try { await this.store.save(r, log, { publishAfterPersist: true }); }
    catch (e) { this.settleHold(r.id); throw e; }
  }

  /** Keeps a request from the human while its rule approves it. The timer lists and announces one whose approval hangs. */
  private holdForRule(id: string): void {
    this.ruleHolds.set(id, setTimeout(() => {
      this.endRuleHold(id);
      const r = this.store.get(id);
      if (r?.status !== 'pending') return;
      try { this.hooks.onNewRequest?.(r); this.toldEarly.add(id); }
      catch (e) { console.error(`notification ${id}:`, agentMessage(e)); }
    }, RULE_HOLD_MS).unref());
  }

  private endRuleHold(id: string): void {
    clearTimeout(this.ruleHolds.get(id));
    if (this.ruleHolds.delete(id)) for (const told of [...this.holdEndListeners]) told();
  }

  /** The hold is over and nothing is left to announce. */
  private settleHold(id: string): void {
    this.endRuleHold(id);
    this.toldEarly.delete(id);
  }

  /**
   * Lists the request and tells the human, unless the hold's timer already did. A hold that ended while the approval
   * was being saved told nobody that the request is back, so a waiting companion is always woken.
   */
  private announce(r: GateRequest): void {
    clearTimeout(this.ruleHolds.get(r.id));
    this.ruleHolds.delete(r.id);
    for (const told of [...this.holdEndListeners]) told();
    if (!this.toldEarly.delete(r.id)) this.hooks.onNewRequest?.(r);
  }

  /**
   * Rejects or cancels in the request's turn, but stops its rule at once: the rule may hold that turn for a long check,
   * and a decision given before the approval is saved comes first. When it cannot be saved, the request waits for the
   * human: without awaitingRule no rule approves it, also one that has not started yet.
   */
  private async close(id: string, work: () => Promise<GateRequest>): Promise<GateRequest> {
    this.closing.set(id, (this.closing.get(id) ?? 0) + 1);
    try {
      return await this.locked(id, async () => {
        try { return await work(); }
        catch (e) { delete this.store.get(id)?.awaitingRule; throw e; }
      });
    } finally {
      const left = this.closing.get(id)! - 1;
      if (left) this.closing.set(id, left); else this.closing.delete(id);
    }
  }

  /** The last word before a rule's approval is saved. Nothing may wait between this and saveApproval. */
  private assertRuleMayApprove(r: GateRequest): void {
    if (this.closing.has(r.id) || !r.awaitingRule) throw new HttpError(409, 'the request was rejected or cancelled, or no longer waits for a rule');
    this.assertNoUnknownWrite(r);
  }

  /** A matching rule approves outside the request lock; otherwise the human is told about the request. */
  private dispatchPublished(r: GateRequest, rule: StandingApproval | undefined): void {
    if (rule?.id !== PUBLIC_READS) takePublicAnswer(r.id);
    if (!rule) { this.announce(r); return; }
    const body = r.operation
      ? { draft: structuredClone(r.operation.draft), revision: r.operation.revision }
      : { draft: structuredClone(r.draft), creationRevision: r.prCreation?.revision, baseSha: r.baseSha, headRemoteSha: r.headRemoteSha };
    if (r.template) Object.assign(body, { templateRevision: r.template.revision });
    setImmediate(() => {
      this.approveRequest(r.id, body, rule).then(() => this.settleHold(r.id), () => {
        takePublicAnswer(r.id);
        // Outside the lock and before the save: neither a queued action nor a full disk may delay this.
        const failed = this.store.get(r.id);
        // Being rejected or cancelled: there is something to tell only if that fails, which is known below.
        const closing = this.closing.has(r.id);
        if (failed?.status !== 'pending') this.settleHold(r.id);
        else if (!closing) this.announce(failed);
        return this.locked(r.id, async () => {
          const current = this.must(r.id);
          if (current.status !== 'pending') { this.settleHold(r.id); return; }
          if (closing) this.announce(current);
          delete current.awaitingRule;
          this.noteUnknownEarlier(current);
          await this.store.save(current, 'automatic approval did not apply; manual review required');
        });
      }).catch(e => console.error(`automatic approval ${r.id}:`, agentMessage(e)));
    });
  }

  private bumpDraftGeneration(id: string): void {
    this.draftGenerations.set(id, (this.draftGenerations.get(id) ?? 0) + 1);
  }

  /** Coalesced edits belong to the accepted in-flight preparation; retries after
   * settlement get a fresh identity, independent of timestamps and revisions. */
  private beginOperationPreparation(r: GateRequest): void {
    if (r.preparing && r.operationPreparation?.state === 'pending') return;
    r.operationPreparation = { id: randomBytes(16).toString('hex'), state: 'pending' };
  }

  private finishOperationPreparation(r: GateRequest, succeeded: boolean): void {
    if (!r.operationPreparation) return;
    const id = r.operationPreparation.id;
    r.operationPreparation = succeeded && r.status === 'pending' && r.operation?.revision
      && !r.prepareErrors.length && !verificationBlock(r) && !r.template?.stale && !r.template?.errors.length
      ? { id, state: 'succeeded', revision: r.operation.revision }
      : { id, state: 'failed' };
  }

  /** Resolves with a release function once fewer than MAX_BACKGROUND_PREPARATIONS reads are running. */
  private acquirePreparationSlot(): Promise<() => void> {
    const release = () => {
      const next = this.preparationQueue.shift();
      if (next) next(); else this.preparationsRunning--;
    };
    if (this.preparationsRunning < MAX_BACKGROUND_PREPARATIONS) {
      this.preparationsRunning++;
      return Promise.resolve(release);
    }
    return new Promise((resolve) => this.preparationQueue.push(() => resolve(release)));
  }

  /**
   * Reads GitHub Projects for a request saved as preparing, then applies the result under the lock.
   * Only the initial submission (publish) may approve or notify the human, and only with the rule it
   * captured at submission if that rule still matches. A Refresh or a restart re-preparation (publish
   * false) never consults the rules and never notifies. The read stops before each GitHub call once the
   * request is no longer pending. A failure becomes a prepare error for the human (the agent sees only pending).
   */
  private async runPreparation(id: string, opts: { publish: boolean; notify?: boolean; verifyPrepared?: (r: GateRequest) => Promise<void> }): Promise<void> {
    if (this.store.get(id)?.type === 'issue.develop') return this.runDevelopPreparation(id, opts.publish || opts.notify === true);
    const captured = opts.publish ? this.capturedRules.get(id) : undefined;
    this.capturedRules.delete(id);
    // A submission read announces the request; a restart of that read (a newer draft) announces it too, but never with a rule.
    const announce = opts.publish || opts.notify === true;
    const generation = this.draftGenerations.get(id) ?? 0;
    const release = await this.acquirePreparationSlot();
    let restart = false;
    const published: { value?: { request: GateRequest; rule?: StandingApproval } } = {};
    try {
      // A cancellation or rejection being saved right now decides first: a closed request is not read.
      await this.locked(id, async () => {});
      const saved = this.store.get(id);
      if (!saved?.preparing || !saved.operation) return;
      const stopped = () => this.store.get(id)?.status !== 'pending';
      if (stopped()) { await this.endStoppedPreparation(id); return; }
      // Only a passing verifier run in this read sets verification ok; enrich and draft saves never touch it.
      const work = structuredClone(saved);
      let failure: string | null = null;
      let verifyFailed = false;
      try {
        const checkpoint = () => { if (stopped()) throw new PreparationStopped(); if (generatedRelease(work.type, work.operation?.draft)) this.assertReleaseNotesLink(work); if (work.type === 'release.upload') this.assertUploadLink(work); if (work.type === 'release.delete') this.assertDeleteLink(work); };
        checkpoint();
        const notes = generatedRelease(work.type, work.operation!.draft);
        const live = work.type === 'release.delete' ? await releaseDeletes.prepare(work, async () => { checkpoint(); await ensureRepoAllowed(work.repo); checkpoint(); }) : work.type === 'release.upload' ? await releaseUploads.prepare(work, async () => { checkpoint(); await ensureRepoAllowed(work.repo); checkpoint(); }) : notes && !work.operation!.releaseNotes?.generated
          ? await releaseNotes.generate(work, async () => { checkpoint(); await ensureRepoAllowed(work.repo); checkpoint(); })
          : await this.operationSnapshot(work, work.operation!.draft, undefined, notes || work.type === 'issue.transfer' || work.type === 'issue.develop' || isLastComment(work.type) ? checkpoint : undefined);
        if (notes && work.operation!.releaseNotes?.generated && Object.keys(work.operation!.snapshot).length && !isDeepStrictEqual(live, work.operation!.snapshot)) throw new StaleStateError('Release source changed. Explicitly regenerate and review again.');
        work.operation!.draft = withVisibilityAcknowledgementReset(work.type, work.operation!.snapshot, live, work.operation!.draft);
        work.operation!.snapshot = live;
        work.operation!.revision = operations.revision(live, { ignoreMergeability: operations.ignoresMergeability(work.type) });
        checkpoint();
        await operations.enrich(work, () => ensureRepoAllowed(work.repo));
        if (notes || ['release.upload', 'release.delete'].includes(work.type)) {
          work.operation!.revision = randomBytes(16).toString('hex');
          if (notes) { work.draft.title = String(work.operation!.draft.title); work.draft.body = String(work.operation!.draft.body); }
        }
        checkpoint();
        if (work.template) await templates.refresh(work);
        checkpoint();
        // After a daemon restart the in-memory verifier is gone: it is rebuilt from the saved recovery link.
        const verify = opts.verifyPrepared ?? this.verifiers.get(id) ?? (saved.verifyOnPrepare ? this.restoredVerifier(saved) : undefined);
        if (saved.verifyOnPrepare && !verify) throw new Error(UNVERIFIABLE_RECOVERY_ERROR);
        if (verify) {
          try { await verify(work); }
          catch (e) {
            verifyFailed = true;
            // Capacity limits are transient: the human retries with Refresh, and the request stays unapprovable meanwhile.
            if (e instanceof HttpError && e.status === 429) throw new Error('could not verify; press Refresh later');
            throw e;
          }
        }
      } catch (e) {
        if (e instanceof PreparationStopped) { await this.endStoppedPreparation(id); return; }
        failure = agentMessage(e) || 'GitHub project data could not be read';
      }
      await this.locked(id, async () => {
        const current = this.store.get(id);
        if (!current?.preparing) return;
        if ((this.draftGenerations.get(id) ?? 0) !== generation) { restart = true; return; } // a newer draft: read it again
        const next = structuredClone(current);
        next.preparing = false;
        next.updatedAt = new Date().toISOString(); // the human's page re-renders when this changes
        // A failed verification keeps the read's own problems (e.g. an unreadable project) beside its message.
        if (failure !== null) next.prepareErrors = verifyFailed ? [...new Set([...work.prepareErrors, failure])] : [failure];
        else {
          next.operation = work.operation; next.prepareErrors = work.prepareErrors;
          if (generatedRelease(next.type, next.operation?.draft)) next.draft = work.draft;
          if (work.template) next.template = work.template;
        }
        // Verified only when the verifier passed: a failed read, a missing verifier or a thrown check all leave it blocked.
        if (next.verifyOnPrepare) next.verification = failure === null ? { ok: true } : { ok: false, error: failure };
        this.finishOperationPreparation(next, failure === null);
        if (next.status !== 'pending') { this.verifiers.delete(id); await this.store.save(next, 'GitHub project data read finished after the request was closed', { publishAfterPersist: true }); return; }
        if (!announce) {
          await this.store.save(next, failure !== null ? 'GitHub project data could not be prepared; manual review required' : 'GitHub project data prepared', { publishAfterPersist: true });
          return;
        }
        let standing: StandingApproval | undefined;
        // A rejection that could not be saved during the read took awaitingRule away.
        if (captured?.rule && failure === null && next.awaitingRule) {
          try { await this.automaticApprovals.assertCurrent(captured.rule.id, next, captured.rule.grantId); standing = captured.rule; }
          catch { standing = undefined; }
        }
        if (!standing) delete next.awaitingRule;
        await this.store.save(next, failure !== null ? 'GitHub project data could not be prepared; manual review required'
          : captured?.policyUnavailable ? 'GitHub project data prepared; automatic approval unavailable, manual review required' : 'GitHub project data prepared', { publishAfterPersist: true });
        published.value = { request: next, rule: standing };
      });
    } catch (e) {
      // The job's own save failed: the request must not stay preparing until restart.
      await this.abandonPreparation(id, e, announce).catch((x) => console.error(`preparation ${id}:`, agentMessage(x)));
    } finally {
      release();
      // No rule will approve it now (the read failed, restarted or stopped). A repeated read announces
      // the request when it ends, so what the timer already announced is kept until then.
      if (!published.value) { if (restart) this.endRuleHold(id); else this.settleHold(id); }
      // A newer draft began while this read ran: the read is repeated for it, outside this slot.
      if (restart) setImmediate(() => { this.runPreparation(id, { publish: false, notify: announce, verifyPrepared: opts.verifyPrepared }).catch((e) => console.error(`preparation ${id}:`, agentMessage(e))); });
    }
    if (published.value) this.dispatchPublished(published.value.request, published.value.rule);
  }

  /** Linked-branch reads never hold the human decision lock. Retain the previous
   * snapshot/revision as a pair, including source/actor pins, until a complete
   * generation can be persisted. Preparing and failed reads cannot be approved. */
  private async runDevelopPreparation(id: string, announce: boolean): Promise<void> {
    if (this.developPreparations.has(id)) return;
    this.developPreparations.add(id);
    this.capturedRules.delete(id); // issue.develop always requires individual human approval
    let generation = -1;
    try {
      let restart: boolean;
      do {
        restart = false;
        const release = await this.acquirePreparationSlot();
        try {
          // Read after capacity is available: queued edits need only their latest draft.
          await this.locked(id, async () => {}); // As in runPreparation: a decision being saved comes first.
          generation = this.draftGenerations.get(id) ?? 0;
          const saved = this.store.get(id);
          if (!saved?.preparing || !saved.operation) return;
          const checkpoint = () => {
            const current = this.store.get(id);
            if (current?.status !== 'pending' || !current.preparing || (this.draftGenerations.get(id) ?? 0) !== generation) throw new PreparationStopped();
          };
          const work = structuredClone(saved);
          let failure: string | null = null;
          try {
            checkpoint();
            const live = await this.operationSnapshot(work, work.operation!.draft, undefined, checkpoint);
            checkpoint();
            work.operation!.draft = withVisibilityAcknowledgementReset(work.type, work.operation!.snapshot, live, work.operation!.draft);
            work.operation!.snapshot = live;
            work.operation!.revision = operations.revision(live);
            await operations.enrich(work, () => ensureRepoAllowed(work.repo));
            checkpoint();
            if (work.template) await templates.refresh(work);
            checkpoint();
            const verify = this.verifiers.get(id) ?? (saved.verifyOnPrepare ? this.restoredVerifier(saved) : undefined);
            if (saved.verifyOnPrepare && !verify) throw new Error(UNVERIFIABLE_RECOVERY_ERROR);
            if (verify) await verify(work);
            checkpoint();
          } catch (e) {
            if (!(e instanceof PreparationStopped)) failure = agentMessage(e) || 'Issue development branch plan could not be read';
          }
          await this.locked(id, async () => {
            const current = this.store.get(id);
            if (!current?.preparing) return;
            if (current.status !== 'pending') {
              const next = structuredClone(current);
              next.preparing = false;
              this.finishOperationPreparation(next, false);
              await this.store.save(next, 'issue development branch preparation stopped; request closed', { publishAfterPersist: true });
              return;
            }
            if ((this.draftGenerations.get(id) ?? 0) !== generation) { restart = true; return; }
            // Policy can change while waiting for capacity or final publication.
            try { await ensureOperationRepoAllowed(current.type, current.repo, current.operation!.draft); }
            catch (e) { failure = agentMessage(e); }
            checkpoint();
            const next = structuredClone(current);
            next.preparing = false;
            if (failure !== null) next.prepareErrors = [failure];
            else {
              next.operation = work.operation; next.prepareErrors = work.prepareErrors;
              if (work.template) next.template = work.template;
            }
            if (next.verifyOnPrepare) next.verification = failure === null ? { ok: true } : { ok: false, error: failure };
            this.finishOperationPreparation(next, failure === null);
            await this.store.save(next, failure === null ? 'issue development branch plan prepared' : 'issue development branch preparation failed; manual review required', { publishAfterPersist: true });
            if (announce) { announce = false; this.hooks.onNewRequest?.(next); }
          });
        } catch (e) {
          // A failed publication exposes neither new evidence nor an approvable
          // revision. If the error save also fails, the persisted preparing state
          // remains blocked, including after restart.
          await this.locked(id, async () => {
            const current = this.store.get(id);
            if (!current?.preparing || (this.draftGenerations.get(id) ?? 0) !== generation) return;
            const next = structuredClone(current);
            next.preparing = false;
            if (next.status === 'pending') {
              next.prepareErrors = ['preparation failed; press Refresh'];
              if (next.verifyOnPrepare) next.verification = { ok: false, error: 'preparation failed; press Refresh' };
            }
            this.finishOperationPreparation(next, false);
            await this.store.save(next, 'issue development branch preparation publication failed; press Refresh', { publishAfterPersist: true });
            if (announce && next.status === 'pending') { announce = false; this.hooks.onNewRequest?.(next); }
          }).catch(error => console.error(`preparation ${id}:`, agentMessage(error)));
          console.error(`preparation ${id}:`, agentMessage(e));
        } finally { release(); }
      } while (restart);
    } finally {
      this.developPreparations.delete(id);
      // An edit can commit while the old worker is leaving its publication lock.
      const current = this.store.get(id);
      if (current?.preparing && (this.draftGenerations.get(id) ?? 0) !== generation) {
        setImmediate(() => { this.runDevelopPreparation(id, announce).catch(e => console.error(`preparation ${id}:`, agentMessage(e))); });
      }
    }
  }

  private reprepareDevelop(id: string, body?: any): Promise<GateRequest> {
    return this.locked(id, async () => {
      const saved = this.must(id);
      if (saved.status !== 'pending') throw new HttpError(409, `request is ${saved.status}`);
      const next = structuredClone(saved);
      if (body !== undefined) {
        assertDraftUnchanged(saved, body);
        try {
          templates.updateDraft(next, body);
          next.operation!.draft = validateOperation(next.type, next.operation!.target, body?.draft).fields;
        }
        catch (e) { throw new HttpError(400, agentMessage(e)); }
      }
      await ensureOperationRepoAllowed(next.type, next.repo, next.operation!.draft);
      this.beginOperationPreparation(next);
      next.preparing = true;
      next.prepareErrors = [];
      // Do not discard the previous snapshot: it owns the original issue/actor
      // pins even when another edit arrives before this generation finishes.
      await this.store.save(next, 'issue development branch review requested; preparing GitHub evidence', { publishAfterPersist: true });
      this.bumpDraftGeneration(id);
      setImmediate(() => { this.runDevelopPreparation(id, false).catch(e => console.error(`preparation ${id}:`, agentMessage(e))); });
      return next;
    });
  }

  /** A failed evidence publication cannot expose success. Publish only the failed
   * outcome in memory before its save, preserving explicit retry if disk remains
   * unavailable. The durable preparing checkpoint still fails closed on restart. */
  private abandonPreparation(id: string, cause: unknown, announce: boolean): Promise<void> {
    return this.locked(id, async () => {
      const current = this.store.get(id);
      if (!current || (!current.preparing && current.status !== 'pending')) return;
      console.error(`preparation ${id}:`, agentMessage(cause));
      const next = structuredClone(current);
      next.preparing = false;
      if (next.status === 'pending') {
        next.prepareErrors = ['preparation failed; press Refresh'];
        if (next.verifyOnPrepare) next.verification = { ok: false, error: 'preparation failed; press Refresh' };
        delete next.awaitingRule;
      }
      this.finishOperationPreparation(next, false);
      try { await this.store.save(next, 'GitHub project data preparation failed; press Refresh'); }
      catch (e) { console.error(`preparation ${id} save:`, agentMessage(e)); }
      if (announce && next.status === 'pending') this.announce(this.must(id));
    });
  }

  /** Clears the preparing flag of a request closed during its read, without notifying anyone. */
  private endStoppedPreparation(id: string): Promise<void> {
    return this.locked(id, async () => {
      const current = this.store.get(id);
      if (!current?.preparing) return;
      this.verifiers.delete(id);
      const next = structuredClone(current);
      next.preparing = false;
      next.updatedAt = new Date().toISOString();
      this.finishOperationPreparation(next, false);
      await this.store.save(next, 'GitHub project data read stopped; request closed before the read finished', { publishAfterPersist: true });
    });
  }

  /**
   * Writes down that a change which a crash interrupted has failed. Until then its file says "approved", which
   * makes the app put off an update. It is never run again, and a save that fails leaves it as it was loaded.
   */
  async saveInterrupted(): Promise<void> {
    for (const id of this.store.failedAtLoad()) {
      try {
        await this.locked(id, async () => {
          const r = this.store.get(id);
          if (r?.status === 'failed' && this.store.failedAtLoad().includes(id)) await this.store.save(r, 'interrupted by a restart of the approval service');
        });
      } catch (e) { console.error(`interrupted request ${id}:`, agentMessage(e)); }
    }
  }

  /** A waiting request whose review an older daemon saved shows why it needs a Refresh (approval refuses it regardless). */
  async markLegacyPublications(): Promise<void> {
    // Startup must survive any one record: a malformed request or a failed save is logged and skipped
    // (approval still refuses it through missingReview).
    for (const r of this.store.list()) {
      try {
        if (r.status !== 'pending' || !missingReview(r)) continue;
        await this.locked(r.id, async () => {
          const current = this.store.get(r.id);
          const missing = current?.status === 'pending' ? missingReview(current) : null;
          if (!missing) return;
          const next = structuredClone(current!);
          next.prepareErrors = [missing];
          await this.store.save(next, 'saved by an older daemon: Refresh loads the review again');
        });
      } catch (e) { console.error(`legacy publication ${r.id}:`, agentMessage(e)); }
    }
  }

  /**
   * A request left preparing by a daemon stop cannot finish its read: the human is asked to Refresh it, and is told.
   * One that a rule was about to approve is no longer approved by it: it waits for the human, who was not told yet.
   */
  async markInterruptedPreparations(): Promise<void> {
    // As above, one bad record or failed save is logged and never stops startup; a request whose save
    // failed stays preparing, which approval refuses.
    for (const r of this.store.list()) {
      try {
        const awaiting = (x: StoredRequest) => x.status === 'pending' && (x as GateRequest).awaitingRule === true;
        if (!r.preparing && !awaiting(r)) continue;
        await this.locked(r.id, async () => {
          const current = this.store.get(r.id);
          if (!current?.preparing) {
            if (!current || !awaiting(current)) return;
            const next = structuredClone(current);
            delete next.awaitingRule;
            // Told first: a full disk must not keep the request from the human.
            this.hooks.onNewRequest?.(next);
            await this.store.save(next, 'automatic approval interrupted by a daemon restart; manual review required', { publishAfterPersist: true });
            return;
          }
          const next = structuredClone(current);
          delete next.awaitingRule;
          next.preparing = false;
          if (next.status === 'pending') next.prepareErrors = ['preparation interrupted; press Refresh'];
          this.finishOperationPreparation(next, false);
          await this.store.save(next, 'preparation interrupted by a daemon restart', { publishAfterPersist: true });
          if (next.status === 'pending') this.hooks.onNewRequest?.(next);
        });
      } catch (e) { console.error(`interrupted preparation ${r.id}:`, agentMessage(e)); }
    }
    // A write that the stop interrupted is lost, and a warning saved before can name a loss in a way that approval does not take.
    for (const r of this.store.pending()) this.refreshWarning(r.id);
  }

  /** LFS objects that pending, running or recoverable requests still need; staging cleanup keeps them. */
  lfsInUse(): Set<string> {
    // A failed request keeps its objects for recovery only as long as an unused object would stay.
    const recent = (r: StoredRequest) => Date.now() - Date.parse(r.updatedAt) <= LFS_STAGE_MAX_AGE_MS;
    const publications = this.store.list().filter((r) => ['pending', 'approved'].includes(r.status) || (r.status === 'failed' && recent(r))).flatMap((r) => r.lfs?.objects.map((o) => o.oid) ?? []);
    const fetches = this.store.list().filter((r) => r.type === 'repo.fetch' && r.status === 'done' && !r.fetchResult?.expired).flatMap((r) => r.fetchResult?.lfs?.objects.map((o) => o.oid) ?? []);
    return new Set([...publications, ...fetches]);
  }

  private lfsRepositories = new Map<string, { id: number; until: number }>();
  /** The repository that an agent sends LFS objects for. Kept for a minute: a push can send very many of them. */
  async lfsRepository(repo: string): Promise<number> {
    await ensureRepoAllowed(repo);
    const known = this.lfsRepositories.get(repo.toLowerCase());
    if (known && known.until > performance.now()) return known.id;
    let id: number;
    try { id = await github.repositoryId(repo); }
    catch (e) { throw new HttpError(502, `could not read ${repo} on GitHub, so its Git LFS objects cannot be sent: ${agentMessage(e)}`); }
    if (this.lfsRepositories.size >= 100) this.lfsRepositories.clear();
    this.lfsRepositories.set(repo.toLowerCase(), { id, until: performance.now() + 60_000 });
    return id;
  }

  /** Agent download of a Git LFS object listed by a completed fetch, under the same policy checks as its bundle. */
  async fetchLfsObject(id: string, oid: string): Promise<{ file: string; size: number }> {
    const r = this.must(id);
    try {
      await ensureRepoAllowed(r.repo);
      await this.ensureAutomaticApprovalCurrent(r);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(403, agentMessage(e));
    }
    try { return await repositoryFetch.fetchLfsObject(r, oid); }
    catch (e) { throw new HttpError((e as { status?: number }).status ?? 502, agentMessage(e)); }
  }

  waitResult(r: GateRequest): WaitResult {
    if (r.type === 'secret.set') return secretWaitResult(r);
    // The agent learns the decision and, once saved, the resulting rule; never the page's drafts.
    if (r.type === TEST_REQUEST) return { id: r.id, status: r.status, type: r.type, repo: r.repo, url: null, edited: false, rejectReason: r.rejectReason, error: r.error, result: r.result };
    if (r.type === APPROVALS_UPDATE) return { id: r.id, status: r.status, type: r.type, repo: r.repo, url: null, edited: r.result?.edited ?? false,
      rejectReason: r.rejectReason, error: r.error, result: r.status === 'done' ? r.result : null };
    const privateReplacement = privateReleaseReplacement(r);
    if (privateReplacement) return {
      id: r.id, status: r.status, type: r.type, repo: privateReplacement.original.repo,
      url: null, edited: false, error: null,
      // The human supplies this reason explicitly for the caller, unlike private
      // preparation errors, generation inputs, payload, steps and replacement links.
      rejectReason: r.rejectReason,
    };
    // Before 1.0.0 credentials and content of other repositories stayed in the saved answer.
    const readGone = r.readResultExpired || (['repo.read', 'project.read'].includes(r.type) && r.status === 'done' && !r.readResultFiltered);
    const edits = ['approved', 'done', 'failed'].includes(r.status) ? requestEditSet(r.operation ? r.operation.original : r.original, r.operation ? r.operation.draft : r.draft) : null;
    return {
      ...(r.type === 'repo.read' && r.status === 'done' && !readGone ? { readResult: r.readResult, readResultPaginated: r.readResultPaginated } : {}),
      ...(r.type === 'project.read' && r.status === 'done' && !readGone ? { readResult: r.readResult } : {}),
      ...(readGone ? { readResultExpired: true as const } : {}),
      // Only the limit is told: "private" and "does not exist" must look the same to the agent.
      ...(r.status === 'pending' && r.publicRead?.outcome === 'limited' ? { publicReadLimitedUntil: r.publicRead.until } : {}),
      ...(r.status === 'pending' && r.publicRead?.outcome === 'stopped' ? { publicReadStopped: r.publicRead.reason } : {}),
      ...(r.type === 'repo.fetch' && r.status === 'done' ? { fetchResult: r.fetchResult } : {}),
      id: r.id,
      status: r.status,
      // Only a standing rule approval is reported; a human "Always allow" approval has a grant id too but was not a rule.
      ...(r.automaticApproval?.source && r.automaticApproval.source !== 'always-allow' ? { automaticApproval: { ruleId: r.automaticApproval.ruleId } } : {}),
      url: r.result?.url ?? null,
      edited: r.result?.edited ?? false,
      ...(edits?.edits.length ? { edits: edits.edits, ...(edits.truncated ? { editsTruncated: true } : {}) } : {}),
      rejectReason: r.rejectReason,
      error: r.error,
      result: r.result,
      type: r.type, repo: r.repo,
      // Preparation success and planned effects are private until the human approves.
      steps: (['release.upload', 'release.delete'].includes(r.type) && !r.log.some(entry => entry.msg === 'approved by human') ? undefined : (isLastComment(r.type) || ['label.clone', 'issue.transfer', 'issue.develop', 'repo.sync', 'repo.fork'].includes(r.type)) && !['approved', 'done', 'failed'].includes(r.status) ? undefined : (r.operation?.steps ?? r.prCreation?.progress.steps))?.map((s) => ({ ...s, ...(s.error ? { error: agentMessage(s.error) } : {}) })),
    };
  }

  async repositoryTemplates(repo: string, kind: TemplateKind, fork?: string) {
    if (typeof repo !== 'string' || repo.length > 200 || !REPO_RE.test(repo) || !['issue', 'pr'].includes(kind)) throw new HttpError(400, 'invalid template repository or kind');
    let headRepo: string | undefined;
    try { if (fork !== undefined) headRepo = validatePrHeadRepo(repo, fork); }
    catch (e) { throw new HttpError(400, agentMessage(e)); }
    await ensurePrRepositoriesAllowed(repo, headRepo);
    try { return await templates.catalog(repo.toLowerCase(), kind, prTemplateReader(repo, headRepo)); }
    catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(422, agentMessage(e)); }
  }

  /** Scope passive approval-page reads to the repositories of the selected request. */
  reviewReadPolicy(id: string, repo?: string): () => Promise<void> {
    const r = this.must(id);
    if (repo !== undefined && r.repo !== repo.toLowerCase()) throw new HttpError(400, 'repository does not match the request');
    return requestPrScope(r);
  }

  /** Fixed preflight for the CLI to pin the two published branches before it submits. */
  async forkHeadPins(repo: string, fork: string, head: string, base: string) {
    if (repo.length > 200 || !REPO_RE.test(repo) || !isSafeBranch(head) || (base && !isSafeBranch(base))) {
      throw new HttpError(400, 'invalid fork PR repository or branch');
    }
    repo = repo.toLowerCase();
    let headRepo: string;
    try { headRepo = validatePrHeadRepo(repo, fork); }
    catch (e) { throw new HttpError(400, agentMessage(e)); }
    const beforeRead = () => ensurePrRepositoriesAllowed(repo, headRepo);
    await beforeRead();
    const now = performance.now();
    this.forkPinStarts = this.forkPinStarts.filter(start => now - start < FORK_PINS_WINDOW_MS);
    if (this.forkPinStarts.length >= MAX_FORK_PINS_PER_MINUTE) {
      const seconds = Math.ceil((this.forkPinStarts[0] + FORK_PINS_WINDOW_MS - now) / 1000);
      throw new HttpError(429, `Fork branch pinning is limited to 30 calls per minute. Retry in ${seconds} second${seconds === 1 ? '' : 's'}.`);
    }
    if (this.inFlightForkPins >= MAX_IN_FLIGHT_FORK_PINS) {
      throw new HttpError(429, 'Two fork branch pin lookups are already in progress. Retry shortly.');
    }
    this.forkPinStarts.push(now);
    this.inFlightForkPins++;
    try {
      const pins = await readForkHead({ repo, headRepo, head, base }, beforeRead);
      return { headSha: pins.headSha, baseSha: pins.baseSha, base: pins.base };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(422, agentMessage(e));
    } finally { this.inFlightForkPins--; }
  }

  /** Advisory human context, kept independent of saved drafts and approval revisions. */
  async reviewContext(id: string) {
    const source = this.must(id);
    if (source.type === 'secret.set') throw new HttpError(409, 'use the protected secret review');
    if (source.type === APPROVALS_UPDATE) throw new HttpError(409, 'a rule change has no GitHub context');
    if (source.type === TEST_REQUEST) throw new HttpError(409, 'a test request has no GitHub context');
    const allow = await allowedRepos();
    if (allow && !repoAllowed(allow, source.repo)) throw notAllowed(source.repo);
    if (this.contextReads >= 4) throw new HttpError(429, 'busy loading GitHub feedback; retry later');
    this.contextReads++;
    try { return await loadReviewContext(source, { beforeRead: requestPrScope(source) }); }
    finally { this.contextReads--; }
  }

  /** Human prepares a separate request from current feedback, without saving the source. */
  prepareFeedbackAction(id: string, body: any): Promise<GateRequest> {
    if (this.contextPreparations >= 4) return Promise.reject(new HttpError(429, 'busy preparing feedback requests; retry later'));
    this.contextPreparations++;
    return this.locked(id, async () => {
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).length !== 2 || !Object.hasOwn(body, 'selection')
        || typeof body.contextRevision !== 'string' || !/^[0-9a-f]{64}$/.test(body.contextRevision)
        || Object.keys(body).some(key => !['contextRevision', 'selection'].includes(key))) {
        throw new HttpError(400, 'want the displayed feedback revision and one action selection');
      }
      const source = structuredClone(this.must(id));
      await ensureRepoAllowed(source.repo);
      const context = await this.reviewContext(id);
      if (context.contextRevision !== body.contextRevision) throw new HttpError(409, 'GitHub feedback changed. Reload feedback before preparing a separate request.');
      try {
        const next = await prepareContextAction(source, context, body.selection, () => ensureRepoAllowed(source.repo));
        await ensureRepoAllowed(source.repo);
        const { type, repo, target, fields } = next;
        const prepared = await this.submit({ type, repo, target, fields, agent: { cwd: '', argv: ['gh-gate', 'prepare-from-feedback', id, body.selection.action], pid: process.pid, env: {} } }, undefined, async request => {
          assertContextActionPrepared(next, request);
          await ensureRepoAllowed(source.repo);
        });
        await this.store.save(prepared, `prepared separately from feedback on request ${id}; source draft unchanged`);
        return prepared;
      } catch (error) {
        if (error instanceof ContextActionError) throw new HttpError(
          ['policy-denied', 'not-owner'].includes(error.code) ? 403 : error.code === 'invalid-selection' ? 400 : 422, error.message);
        throw error;
      }
    }).finally(() => { this.contextPreparations--; });
  }

  /** Human explicitly selects/reloads a template; never done during execution. */
  selectTemplate(id: string, body: any): Promise<GateRequest> {
    if (this.must(id).type === 'secret.set') throw new HttpError(409, 'secret requests do not use templates');
    if (this.must(id).type === APPROVALS_UPDATE) throw new HttpError(409, 'rule changes do not use templates');
    if (this.must(id).type === TEST_REQUEST) throw new HttpError(409, 'a test request does not use templates');
    return this.locked(id, async () => {
      const saved = this.must(id), r = structuredClone(saved);
      if (r.status !== 'pending') throw new HttpError(409, `request is ${r.status}`);
      if (r.preparing) throw new HttpError(409, 'still reading GitHub project data for this request; try again shortly');
      const { saved: shown, ...selection } = body && typeof body === 'object' ? body : { saved: undefined };
      assertDraftUnchanged(saved, { saved: shown });
      this.bumpDraftGeneration(id);
      if (!r.operation) assertSupportedPrProjects(r.draft);
      await requestPrScope(r)();
      try {
        r.template = await templates.prepare(r.type, r.repo, selection, prTemplateReader(r.repo, requestHeadRepo(r)), false);
        const fields = templates.apply(r.template, r.operation?.draft ?? r.draft, r.type);
        if (r.operation) {
          r.operation.draft = validateOperation(r.type, r.operation.target, fields).fields;
          const before = await this.operationSnapshot(r);
          // A tick was given for the direction then shown; another current visibility needs a new one.
          r.operation.draft = withVisibilityAcknowledgementReset(r.type, r.operation.snapshot, before, r.operation.draft);
          r.operation.snapshot = before;
          r.operation.revision = operations.revision(before, { ignoreMergeability: operations.ignoresMergeability(r.type) });
          await operations.enrich(r, () => ensureRepoAllowed(r.repo));
          r.draft.body = String(r.operation.draft.body ?? '');
          r.draft.title = String(r.operation.draft.title ?? '');
        } else {
          const draft = validateFields(fields, { allowEmptyBase: false });
          assertSupportedPrProjects(draft);
          await this.updateLegacyPlan(r, draft);
          r.draft = draft;
        }
      } catch (e) { throw new HttpError(422, agentMessage(e)); }
      return this.saveEdit(saved, r, 'human selected repository template; review the rendered payload');
    });
  }

  /** Human UI only: how many new requests are being prepared and have not reached the inbox yet. */
  preparingSubmissions(): number { return this.arrivingSubmits; }

  /** Counts a submission as arriving until it is saved (or fails). Refresh and inspection do not create requests. */
  private counted<T>(fn: () => Promise<T>): Promise<T> {
    this.arrivingSubmits++;
    return fn().finally(() => { this.arrivingSubmits--; });
  }

  /** Agent side. Validates, imports commits into the mirror, then queues for review. */
  submit(raw: any, provenance?: RecoveryLink, verifyPrepared?: (r: GateRequest) => Promise<void>): Promise<GateRequest> {
    return this.counted(() => this.submitRequest(raw, provenance, verifyPrepared));
  }

  private async submitRequest(raw: any, provenance?: RecoveryLink, verifyPrepared?: (r: GateRequest) => Promise<void>): Promise<GateRequest> {
    if (raw && typeof raw.type !== 'string') throw new HttpError(400, 'the request type must be text');
    if (raw && !plainAgentContext(raw.agent)) throw new HttpError(400, 'the agent context must hold plain text values');
    if (raw?.type === TEST_REQUEST) {
      if (provenance || verifyPrepared) throw new HttpError(400, 'test requests are never recovered');
      return this.submitTest(raw);
    }
    // What the daemon would ignore is refused, so nobody believes it was asked for. A recovery is built by the daemon.
    if (raw && !provenance && !verifyPrepared) {
      const known = raw.type === 'pr.create' ? PR_SUBMISSION_KEYS : SUBMISSION_KEYS, unknown = Object.keys(raw).find((key) => !known.has(key));
      if (unknown !== undefined) throw new HttpError(400, `unsupported key in the request: ${JSON.stringify(unknown.slice(0, 60))}`);
      if (raw.type !== 'pr.create') {
        const gitObjects = publish.isPublication(raw.type) || stack.isStack(raw.type);
        const unused = raw.refs != null && !stack.isStack(raw.type) ? 'refs' : raw.headSha != null && !publish.isPublication(raw.type) ? 'headSha' : raw.prerequisite != null && !(gitObjects && raw.bundle != null) ? 'prerequisite' : null;
        if (unused) throw new HttpError(400, `a request of type ${String(raw.type).slice(0, 60)} does not use the key "${unused}"`);
      }
    }
    if (raw?.type === 'repo.create') raw = await this.resolveRepoCreate(raw);
    if (raw?.type === 'repo.fork') raw = await this.resolveForkOwner(raw);
    if (raw && typeof raw.repo === 'string' && raw.repo.length <= 200 && REPO_RE.test(raw.repo)) raw = { ...raw, repo: raw.repo.toLowerCase() };
    else if (raw?.repo) throw new HttpError(400, 'invalid repo (want owner/name)');
    if (raw?.type === APPROVALS_UPDATE) {
      if (provenance || verifyPrepared) throw new HttpError(400, 'rule changes are never recovered');
      return this.submitRulesChange(raw);
    }
    if (raw && raw.type !== 'pr.create') return this.submitOperation(raw, undefined, provenance, verifyPrepared);
    if (!raw || raw.type !== 'pr.create') throw new HttpError(400, 'unsupported request type (only pr.create)');
    if (typeof raw.repo !== 'string' || !REPO_RE.test(raw.repo)) throw new HttpError(400, 'invalid repo (want owner/name)');
    if (typeof raw.head !== 'string' || !isSafeBranch(raw.head)) throw new HttpError(400, 'invalid head branch');
    if (typeof raw.headSha !== 'string' || !SHA_RE.test(raw.headSha)) throw new HttpError(400, 'invalid headSha');
    if (raw.bundle !== undefined && raw.bundle !== null) {
      throw new HttpError(400, 'gh-gate no longer pushes commits; push the branch to GitHub first, then retry');
    }
    let fields: PrFields, headRepo: string | undefined;
    try {
      fields = validateFields(raw.fields, { allowEmptyBase: true });
      // A recovery repeats what an earlier request saved.
      if (!provenance) plainPrText(fields);
      if (raw.headRepo !== undefined) {
        headRepo = validatePrHeadRepo(raw.repo, raw.headRepo);
        if (!fields.base || typeof raw.baseSha !== 'string' || !SHA_RE.test(raw.baseSha)) throw new Error('fork PRs require a base branch and pinned baseSha');
      } else {
        if (raw.baseSha !== undefined) throw new Error('baseSha is only accepted for a fork PR');
        if (fields['maintainer-can-modify'] !== undefined) throw new Error('maintainer-can-modify only applies to fork heads');
      }
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    assertSupportedPrProjects(fields);
    const sub = raw as PrCreateSubmission;
    const allow = await allowedRepos();
    for (const name of [sub.repo, headRepo]) if (allow && name && !repoAllowed(allow, name)) throw notAllowed(name);
    let template: TemplateState | undefined;
    if (raw.template !== undefined) {
      try {
        template = await templates.prepare(raw.type, raw.repo, raw.template, prTemplateReader(sub.repo, headRepo));
        fields = validateFields(templates.apply(template, fields, raw.type), { allowEmptyBase: true });
        assertSupportedPrProjects(fields);
      } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(422, agentMessage(e)); }
    }
    const pending = this.store.pending();
    const dup = pending.find((r) => r.repo === sub.repo && r.headRepo === headRepo && r.head === sub.head && r.headSha === sub.headSha);
    if (dup) throw new HttpError(409, `an identical request (${dup.id}) is already waiting for approval; use: gh-gate status ${dup.id} --wait`);
    if (this.waitingCount() >= MAX_PENDING) throw new HttpError(429, `too many requests are waiting for approval (${this.waitingCount()}); ask the human to review them first`);
    if (this.inFlightSubmits >= MAX_IN_FLIGHT_SUBMITS) throw new HttpError(429, 'gh-gate is busy preparing other requests; retry in a minute');

    const a = sub.agent ?? ({} as any);
    const agent = {
      cwd: String(a.cwd ?? '').slice(0, 4096),
      argv: Array.isArray(a.argv) ? a.argv.slice(0, 200).map((x: unknown) => String(x).slice(0, 70000)) : [],
      pid: Number(a.pid) || 0,
      env: Object.fromEntries(Object.entries(a.env ?? {}).slice(0, 50).map(([k, v]) => [String(k).slice(0, 200), String(v).slice(0, 1000)])),
    };

    const id = randomBytes(6).toString('hex');
    this.inFlightSubmits++;
    try {
      let cmp: Comparison;
      let creationPlan: PrCreationPlan | undefined;
      try {
        if (headRepo) {
          const fork = await this.compareFork(sub.repo, headRepo, sub.head, sub.headSha, fields.base, sub.baseSha);
          cmp = fork.comparison;
          creationPlan = await this.prepareForkPlan(sub.repo, headRepo, sub.head, fields, fork.pins);
        } else {
          cmp = await git.withMirror(sub.repo, async () => {
            await git.ensureMirror(sub.repo);
            const defaultBranch = await github.defaultBranch(sub.repo);
            if (!fields.base) fields.base = defaultBranch;
            if (fields.base === sub.head) throw new Error('head and base are the same branch');
            const remote = await git.remoteBranchSha(sub.repo, sub.head);
            if (!remote) throw new Error(`branch ${sub.head} is not on GitHub; publish it with gh-gate push, wait for approval, then retry`);
            if (remote !== sub.headSha) {
              throw new Error(`branch ${sub.head} on GitHub is at ${remote.slice(0, 7)} but your local branch is at ${sub.headSha.slice(0, 7)}; publish the reviewed update with gh-gate push (or fetch if GitHub is ahead), then retry`);
            }
            await git.pinRemoteHead(sub.repo, id, sub.head, sub.headSha);
            return this.compare(sub.repo, sub.head, sub.headSha, fields.base);
          });
          if (cmp.baseSha && !cmp.prepareErrors.length) {
            creationPlan = await prCreation.prepare(sub.repo, sub.head, fields, { headSha: sub.headSha, baseSha: cmp.baseSha });
          }
        }
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(422, agentMessage(e));
      }

      const now = new Date().toISOString();
      const r: GateRequest = {
        id, type: 'pr.create', status: 'pending', createdAt: now, updatedAt: now,
        repo: sub.repo, head: sub.head, headSha: sub.headSha, ...(headRepo ? { headRepo } : {}),
        original: structuredClone(fields), draft: structuredClone(fields), agent,
        ...cmp, ...(template ? { template } : {}),
        ...(creationPlan ? { prCreation: { plan: creationPlan, revision: operations.revision(creationPlan), progress: prCreation.initialProgress(creationPlan) } } : {}),
        rejectReason: null, result: null, error: null, log: [],
        ...(provenance ? { recovery: provenance } : {}),
      };
      await verifyPrepared?.(r);
      return await this.publishSubmission(r, () => this.store.pending().find((x) => x.status === 'pending' && x.repo === r.repo && x.headRepo === r.headRepo && x.head === r.head && x.headSha === r.headSha));
    } finally { this.inFlightSubmits--; }
  }

  private async approvingLogin(): Promise<string> {
    let viewer: any;
    try { viewer = await github.api('user'); } catch (e) { throw new HttpError(502, `could not identify the approving GitHub account: ${agentMessage(e)}`); }
    if (typeof viewer?.login !== 'string' || !viewer.login) throw new HttpError(502, 'GitHub did not identify the approving account');
    return viewer.login;
  }

  /** An agent without a login cannot name the account to fork into: as for a new repository, it is the approving one. */
  private async resolveForkOwner(raw: any): Promise<any> {
    if (!raw.fields || typeof raw.fields !== 'object' || Array.isArray(raw.fields) || raw.fields.owner !== undefined) return raw;
    if (this.waitingCount() >= MAX_PENDING) throw new HttpError(429, 'too many requests waiting for approval');
    let source: string;
    try { source = forkSource(raw.fields.source); } catch (e) { throw new HttpError(400, agentMessage(e)); }
    await ensureRepoAllowed(source);
    if (this.inFlightSubmits >= MAX_IN_FLIGHT_SUBMITS) throw new HttpError(429, 'busy preparing requests; retry later');
    this.inFlightSubmits++;
    try { return { ...raw, fields: { ...raw.fields, owner: await this.approvingLogin() } }; }
    finally { this.inFlightSubmits--; }
  }

  /**
   * A new repository has no existing repo to name. The destination owner/name is the request
   * repository (so the allowlist and every policy check apply to it); a missing owner means
   * the approving account, resolved here without reading any repository.
   */
  private async resolveRepoCreate(raw: any): Promise<any> {
    if (!raw.fields || typeof raw.fields !== 'object' || Array.isArray(raw.fields)) throw new HttpError(400, 'fields must be an object');
    // Capacity and policy before any GitHub call, including the account lookup below.
    if (this.waitingCount() >= MAX_PENDING) throw new HttpError(429, 'too many requests waiting for approval');
    if (this.inFlightSubmits >= MAX_IN_FLIGHT_SUBMITS) throw new HttpError(429, 'busy preparing requests; retry later');
    // Resolution holds an in-flight slot from the check on, so concurrent submissions cannot overrun the cap.
    this.inFlightSubmits++;
    let fields = raw.fields;
    try {
      await ensureTemplateAllowed(fields);
      if (typeof fields.owner === 'string' && typeof fields.name === 'string') await ensureRepoAllowed(`${fields.owner}/${fields.name}`);
      if (fields.owner === undefined) {
        fields = { ...fields, owner: await this.approvingLogin() };
      }
    } finally { this.inFlightSubmits--; }
    let valid;
    try { valid = validateOperation(raw.type, raw.target ?? '', fields); } catch (e) { throw new HttpError(400, agentMessage(e)); }
    const destination = repoCreateDestination(valid.fields);
    if (raw.repo !== undefined && (typeof raw.repo !== 'string' || raw.repo.toLowerCase() !== destination.toLowerCase())) throw new HttpError(400, 'repo must equal the owner and repository name being created');
    await ensureTemplateAllowed(valid.fields);
    return { ...raw, target: valid.target, fields: valid.fields, repo: destination.toLowerCase() };
  }

  private async submitOperation(raw: any, retained?: recovery.Candidate['retained'], provenance?: RecoveryLink, verifyPrepared?: (r: GateRequest) => Promise<void>, retainedAssets?: { sourceId: string; indexes: number[] }, deleteConstraint?: DeleteReview['constraint']): Promise<GateRequest> {
    if (typeof raw.repo !== 'string' || !REPO_RE.test(raw.repo)) throw new HttpError(400, 'invalid repo (want owner/name)');
    if (raw.headSha != null && typeof raw.headSha !== 'string') throw new HttpError(400, 'invalid headSha');
    if ((raw.type === 'repo.read' || raw.type === 'repo.fetch') && (raw.template !== undefined || raw.bundle !== undefined || raw.assets !== undefined)) throw new HttpError(400, 'read requests cannot include templates, bundles or assets');
    const allow = await allowedRepos();
    if (allow && !repoAllowed(allow, raw.repo)) throw notAllowed(raw.repo);
    const fork = provenance && raw.type === 'pr.edit' ? requestHeadRepo(this.must(provenance.sourceId)) : undefined;
    const beforeRead = async () => {
      await ensureOperationRepoAllowed(raw.type, raw.repo, raw.fields);
      if (fork) await ensurePrRepositoriesAllowed(raw.repo, fork);
    };
    let template: TemplateState | undefined;
    if (raw.template !== undefined) {
      try {
        template = await templates.prepare(raw.type, raw.repo, raw.template);
        raw = { ...raw, fields: templates.apply(template, raw.fields, raw.type) };
      } catch (e) { throw new HttpError(422, agentMessage(e)); }
    }
    try {
      // Dropped before validation, so a gh-style acknowledgement is accepted and ignored in every combination.
      if (raw.type === 'repo.edit') raw = { ...raw, fields: withoutSubmittedVisibilityAcknowledgement(raw.type, raw.fields) };
      const valid = validateOperation(raw.type, raw.target, raw.fields);
      if (raw.type === 'label.create') raw = { ...raw, fields: valid.fields };
      if (raw.type === 'repo.delete') raw = { ...raw, fields: withoutSubmittedConfirmation(raw.type, raw.fields) };
    } catch (e) { throw new HttpError(400, agentMessage(e)); }
    if (raw.fields && typeof raw.fields === 'object' && !Array.isArray(raw.fields)) raw = { ...raw, fields: withoutEmptyProjectLists(raw.fields) };
    if (raw.bundle !== undefined && !publish.isPublication(raw.type) && !stack.isStack(raw.type)) throw new HttpError(400, 'this operation cannot carry a git bundle');
    // Whether a read needs a question is known only later; checkRoom decides.
    if (!READS.includes(raw.type) && this.waitingCount() >= MAX_PENDING) throw new HttpError(429, 'too many requests waiting for approval');
    if (this.inFlightSubmits >= MAX_IN_FLIGHT_SUBMITS) throw new HttpError(429, 'busy preparing requests; retry later');
    const findDuplicate = () => this.store.pending().find((r) => {
      const original = r.type === 'label.create' && r.operation ? { ...r.operation.original, name: r.operation.original.name ?? r.operation.target } : r.operation?.original;
      return r.status === 'pending' && r.type === raw.type && r.repo === raw.repo && r.operation?.target === raw.target && (!r.operation?.publication || r.operation.publication.sha === (raw.headSha ?? null)) && isDeepStrictEqual(original, raw.fields);
    });
    const duplicate = findDuplicate();
    if (duplicate) throw duplicateSubmissionError(duplicate);
    this.inFlightSubmits++;
    let counted = true;
    const leave = () => { if (counted) { counted = false; this.inFlightSubmits--; } };
    const id = randomBytes(6).toString('hex');
    try {
      // Private evidence reads come after the answer; only input and policy checks run here.
      const deferred = generatedRelease(raw.type, raw.fields) || isLastComment(raw.type) || ['release.delete', 'release.upload', 'label.clone', 'issue.transfer', 'issue.develop', 'repo.sync', 'repo.fork'].includes(raw.type) || projects.readsProjects(raw.type, raw.fields);
      const operation = deferred ? await operations.preflight(raw.type, raw.repo, raw.target, raw.fields, beforeRead)
        : retained?.refs ? await stack.prepareRetained(raw, id, retained.refs) : retained?.publication ? await publish.prepareRetained(raw, id, retained.publication) : stack.isStack(raw.type) ? await stack.prepare(raw, id) : publish.isPublication(raw.type) ? await publish.prepare(raw, id) : await operations.prepare(raw.type, raw.repo, raw.target, raw.fields, beforeRead, Boolean(fork));
      if (raw.type === 'release.upload') {
        // Large retained reads/encoding belong inside the normal pending/capacity reservation.
        // Only trusted recovery choices supply source IDs and indices; JSON fields cannot.
        let assets = raw.assets;
        if (retainedAssets) {
          const source = this.must(retainedAssets.sourceId);
          assets = [];
          for (const index of retainedAssets.indexes) {
            const { bytes, asset } = await checkedAsset(source, index);
            assets.push({ name: asset.name, label: asset.label, data: bytes.toString('base64') });
          }
        }
        operation.assets = await importAssets(id, assets);
        operation.steps = operation.assets.map((a) => ({ label: `Upload ${a.name} (${a.size} bytes)`, status: 'waiting' }));
      } else if (raw.assets !== undefined) throw new Error('only release upload accepts assets');
      const now = new Date().toISOString();
      // v1 display fields retained so old request lists and history readers remain compatible.
      const display: PrFields = { title: String(operation.draft.title ?? `${operation.spec.title}${operation.target ? `: ${operation.target}` : ''}`), body: String(operation.draft.body ?? ''), base: '', draft: false, labels: [], reviewers: [], assignees: [], milestone: null, projects: [] };
      const a = raw.agent ?? {};
      const r: GateRequest = {
        id, type: raw.type, repo: raw.repo, status: 'pending', createdAt: now, updatedAt: now,
        ...(deferred ? { preparing: true, ...(verifyPrepared ? { verifyOnPrepare: true } : {}) } : {}),
        ...(template ? { template } : {}), operation, original: structuredClone(display), draft: display, head: '', headSha: '', baseSha: null, headRemoteSha: null,
        commits: [], diff: '', prepareErrors: [], rejectReason: null, result: null, error: null, log: [],
        agent: { cwd: String(a.cwd ?? '').slice(0, 4096), argv: Array.isArray(a.argv) ? a.argv.slice(0, 200).map((x: unknown) => String(x).slice(0, 70000)) : [], pid: Number(a.pid) || 0, env: {} },
        ...(provenance ? { recovery: provenance } : {}),
      };
      if (r.type === 'release.delete') {
        deleteTagName(operation.target);
        operation.releaseDelete = { original: { repo: r.repo, tag: operation.target, fields: structuredClone(operation.original) }, progress: [], ...(deleteConstraint ? { constraint: structuredClone(deleteConstraint) } : {}) };
        this.beginOperationPreparation(r);
      }
      if (r.type === 'release.upload') {
        operation.releaseUpload = { original: { repo: r.repo, tag: operation.target, fields: structuredClone(operation.original), assets: structuredClone(operation.assets!) } };
        this.beginOperationPreparation(r);
      }
      if (generatedRelease(r.type, operation.draft)) {
        operation.releaseNotes = { original: { repo: r.repo, tag: operation.target, fields: structuredClone(operation.original) }, intent: { repo: r.repo, tag: operation.target, fields: structuredClone(operation.original) }, overrides: {} };
        this.beginOperationPreparation(r);
      }
      if (!operation.stack && !operation.publication) await operations.enrich(r, fork ? beforeRead : () => ensureRepoAllowed(r.repo));
      if (operation.stack) await stack.enrich(r);
      if (operation.publication) Object.assign(r, await publish.comparison(r.repo, operation.snapshot));
      // Prepare errors (including project no-ops) stay on the pending request for the human to see.
      // Refusing here would let the agent probe project state with the human's credential.
      // A deferred request is verified in the background, against the snapshot it will have.
      if (!deferred) await verifyPrepared?.(r);
      // A read needs no preparation, and waiting for GitHub must not take a place from a write.
      if (READS.includes(r.type)) leave();
      return await this.publishSubmission(r, findDuplicate, deferred ? verifyPrepared : undefined, await this.publicReadApproval(r));
    } catch (e) {
      takePublicAnswer(id);
      if (!this.store.get(id)) await rm(join(gateHome(), 'assets', id), { recursive: true, force: true });
      if (e instanceof HttpError) throw e; throw new HttpError(422, agentMessage(e));
    }
    finally { leave(); }
  }

  // Errors that stay immediate (4xx to the agent) are the ones raised before any project read with the
  // human's credential: input validation, allowlist, duplicate requests, capacity, REST issue or repository
  // checks, owner mismatch, duplicate project titles in the input, and the missing "project" scope.
  // Errors after the first project read do not reach here: projects.ts saves them as pending requests.
  private async operationSnapshot(r: GateRequest, fields = r.operation!.draft, publicationRefusals?: string[], beforeRead?: () => void) {
    const op = r.operation!;
    const lookup = { ...fields };
    if (r.prCreationRecovery && lookup.milestone) delete lookup.milestone;
    const fork = requestHeadRepo(r);
    const policy = async () => {
      beforeRead?.();
      await ensureOperationRepoAllowed(r.type, r.repo, fields);
      if (fork) await ensurePrRepositoriesAllowed(r.repo, fork);
      if (isRepoCreate(r.type)) await ensureTemplateAllowed(fields);
      beforeRead?.();
    };
    const snapshot = op.stack ? await stack.snapshot(r.type, r.repo, fields, op.stack.refs) : op.publication ? await publish.snapshot(r.repo, op.target, fields, op.publication, publicationRefusals) : await operations.snapshot(r.type, r.repo, op.target, lookup, policy, true, true, Boolean(fork));
    if (isLastComment(r.type)) assertLastCommentPins(op.snapshot, snapshot);
    if (r.type === 'issue.develop') assertIssueDevelopPins(op.snapshot, snapshot);
    await pinPrCreationRecoveryMilestone(r, snapshot, fields, fork ? policy : undefined);
    return snapshot;
  }

  private ensureOperationCurrent(r: GateRequest) { return r.operation!.stack ? stack.ensureCurrent(r) : r.operation!.publication ? publish.ensureCurrent(r) : operations.ensureCurrent(r, async () => { await ensureOperationRepoAllowed(r.type, r.repo, r.operation?.draft); if (requestHeadRepo(r)) await requestPrScope(r)(); await requestTemplateAllowed(r); }); }

  private async recoveryPlan(id: string, ignoring?: string): Promise<recovery.Plan> {
    const source = this.must(id);
    if (source.type === 'secret.set') throw new HttpError(409, 'secret requests cannot recover or replay');
    if (source.type === TEST_REQUEST) throw new HttpError(409, 'a test request has nothing to recover');
    if (source.type === APPROVALS_UPDATE) throw new HttpError(409, 'rule changes cannot recover or replay; request the change again');
    if (source.status !== 'failed') throw new HttpError(409, 'only failed requests can be reconciled; rejected requests cannot be recovered');
    await requestPrScope(source)();
    if (this.inFlightSubmits >= MAX_IN_FLIGHT_SUBMITS) throw new HttpError(429, 'busy preparing requests; retry later');
    this.inFlightSubmits++;
    try { return await recovery.inspect(source, this.store.linkedFull([source.id]).filter((r) => r.id !== ignoring), async () => { await requestPrScope(source)(); if (source.type === 'repo.fork') await ensureRepoForkScope(source.operation!.draft, ensureRepoAllowed); }); }
    catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(422, agentMessage(e)); }
    finally { this.inFlightSubmits--; }
  }

  /** The agent gets the coarse view (no project titles, numbers or values); the human UI gets the full inspection. */
  inspectRecovery(id: string, audience: 'agent' | 'human') {
    if (this.must(id).type === 'secret.set') throw new HttpError(409, 'secret requests cannot recover or replay');
    return this.locked(`recovery:${id}`, async () => {
      const plan = await this.recoveryPlan(id);
      return audience === 'agent' ? recovery.agentInspection({ ...plan.inspection, revision: plan.agentRevision }) : plan.inspection;
    });
  }

  /**
   * The verifier of a deferred recovery request, rebuilt from its saved provenance after a daemon restart.
   * It re-inspects the failed source (ignoring this request, as at preparation) and passes only when the
   * human inspection revision is the one the request was prepared under and the same candidate still
   * accepts the prepared request. Anything else fails closed; the human can cancel the request.
   */
  private restoredVerifier(r: GateRequest): ((prepared: GateRequest) => Promise<void>) | undefined {
    const link = r.recovery;
    if (!link?.inspectionRevision) return undefined;
    const changed = 'GitHub recovery state changed since this request was prepared; use Cancel request, then inspect recovery again';
    return async (prepared) => {
      const plan = await this.recoveryPlan(link.sourceId, prepared.id);
      if (plan.inspection.revision !== link.inspectionRevision) throw new HttpError(409, changed);
      const choice = plan.candidates.find((c) => c.key === link.candidateKey);
      if (!choice) throw new HttpError(409, changed);
      try { await recovery.assertPrepared(choice, prepared, requestPrScope(this.must(link.sourceId))); }
      catch (e) { throw new HttpError(409, agentMessage(e)); }
    };
  }

  /**
   * Preparing recovery can never approve, execute or mutate the failed source request. The agent names the
   * coarse revision it was shown; only the human UI, which shows the full inspection, may name the full one.
   */
  recover(id: string, body: any, audience: 'agent' | 'human'): Promise<GateRequest> {
    return this.locked(`recovery-repo:${this.must(id).repo}`, async () => {
      if (typeof body?.revision !== 'string' || !/^[0-9a-f]{64}$/.test(body.revision) || typeof body?.candidateKey !== 'string' || body.candidateKey.length > 100) throw new HttpError(400, 'want recovery revision and candidateKey');
      const plan = await this.recoveryPlan(id);
      const choice = plan.candidates.find((c) => c.key === body.candidateKey);
      if (!choice) throw new HttpError(409, 'remaining work changed or cannot be prepared; inspect recovery again');
      // Returning an existing approval is safe even when its creation changed the report revision.
      if (choice.existingRequest) return this.must(choice.existingRequest.id);
      // The agent holds the coarse revision; the human UI holds the full one (or the coarse one). Both name the same inspected state.
      const accepted = audience === 'agent' ? [plan.agentRevision] : [plan.inspection.revision, plan.agentRevision];
      if (!accepted.includes(body.revision)) throw new HttpError(409, 'GitHub recovery state changed; inspect the updated outcome first');
      const raw = structuredClone(choice.submission);
      // A deferred request keeps the inspected revision so its verifier can be rebuilt after a restart (restoredVerifier).
      const provenance: RecoveryLink = { sourceId: id, candidateKey: choice.key, ...((['release.upload', 'release.delete'].includes(raw.type) || projects.readsProjects(raw.type, raw.fields ?? {})) ? { inspectionRevision: plan.inspection.revision } : {}) };
      const verify = async (prepared: GateRequest) => {
        try { await recovery.assertPrepared(choice, prepared, requestPrScope(this.must(id))); }
        catch (e) { throw new HttpError(409, agentMessage(e)); }
        // Preparation may read multiple endpoints. Reconcile once more before saving so
        // candidate membership, human decisions and other observed state cannot drift.
        // The prepared request itself is ignored: once saved (deferred preparation), it is a related approval of the plan.
        if ((await this.recoveryPlan(id, prepared.id)).inspection.revision !== plan.inspection.revision) throw new HttpError(409, 'GitHub changed during recovery preparation; inspect the updated outcome first');
      };
      return choice.retained || choice.assetIndexes || choice.expected?.releaseDelete
        ? this.counted(() => this.submitOperation(raw, choice.retained, provenance, verify, choice.assetIndexes ? { sourceId: id, indexes: choice.assetIndexes } : undefined, choice.expected?.releaseDelete))
        : this.submit(raw, provenance, verify);
    });
  }

  /** Human explicitly reloads mutable GitHub state; a new revision must be reviewed. */
  refresh(id: string): Promise<GateRequest> {
    if (this.must(id).type === 'secret.set') throw new HttpError(409, 'use the protected secret editor to refresh evidence');
    if (this.must(id).type === 'issue.develop') return this.reprepareDevelop(id);
    if (this.must(id).type === APPROVALS_UPDATE) return this.refreshRulesChange(id);
    if (this.must(id).type === TEST_REQUEST) return Promise.reject(new HttpError(409, 'a test request has nothing to refresh'));
    return this.locked(id, async () => {
      const saved = this.must(id);
      const r = structuredClone(saved);
      if (r.status !== 'pending') throw new HttpError(409, `request is ${r.status}`);
      if (r.type === 'release.delete') {
        r.operation!.releaseDelete ??= { original: { repo: r.repo, tag: r.operation!.target, fields: structuredClone(r.operation!.original) }, progress: [] };
        this.assertDeleteLink(r);
      }
      if (r.type === 'release.upload') {
        r.operation!.releaseUpload ??= { original: { repo: r.repo, tag: r.operation!.target, fields: structuredClone(r.operation!.original), assets: structuredClone(r.operation!.assets ?? []) } };
        this.assertUploadLink(r);
      }
      if (generatedRelease(r.type, r.operation?.draft)) {
        this.assertReleaseNotesLink(r);
        if (!r.operation?.releaseNotes?.generated) throw new HttpError(409, 'Use Regenerate notes to explicitly retry generation');
      }
      if (saved.operation && (generatedRelease(saved.type, saved.operation.draft) || ['release.upload', 'release.delete'].includes(saved.type) || saved.type === 'repo.sync' || projects.readsProjects(saved.type, saved.operation.draft))) {
        // Same background read as submission; the human's page polls until it finishes.
        if (saved.preparing) throw new HttpError(409, 'still reading GitHub project data for this request; try again shortly');
        await ensureRepoAllowed(saved.repo);
        const next = structuredClone(r);
        this.beginOperationPreparation(next);
        next.preparing = true;
        next.prepareErrors = [];
        next.updatedAt = new Date().toISOString();
        this.bumpDraftGeneration(id);
        await this.store.save(next, 'refresh requested: reading GitHub project data', { publishAfterPersist: true });
        setImmediate(() => { this.runPreparation(id, { publish: false }).catch((e) => console.error(`preparation ${id}:`, agentMessage(e))); });
        return next;
      }
      if (!r.operation) assertSupportedPrProjects(r.draft);
      await requestPrScope(r)();
      // A read has no remote evidence before approval. Refresh must not erase
      // the saved edit generation or resurrect an older approval revision.
      if (r.type === 'repo.read') { repositoryRead.assertReadIntent(r); return saved; }
      if (r.operation) this.beginOperationPreparation(r);
      if (r.headRepo && !r.operation) {
        await this.refreshForkPlan(r, r.draft);
      } else if (!r.operation) {
        Object.assign(r, await git.withMirror(r.repo, () => this.compare(r.repo, r.head, r.headSha, r.draft.base)));
        if (r.baseSha && !r.prepareErrors.length) {
          const plan = await prCreation.prepare(r.repo, r.head, r.draft, { headSha: r.headSha, baseSha: r.baseSha });
          r.prCreation = { plan, revision: operations.revision(plan), progress: prCreation.initialProgress(plan) };
        } else delete r.prCreation;
      } else {
        if (r.operation.publication) await this.reviewPublication(r);
        else {
          const before = await this.operationSnapshot(r);
          // A tick was given for the direction then shown; another current visibility needs a new one.
          r.operation.draft = withVisibilityAcknowledgementReset(r.type, r.operation.snapshot, before, r.operation.draft);
          r.operation.snapshot = before;
          r.operation.revision = operations.revision(before, { ignoreMergeability: operations.ignoresMergeability(r.type) });
          if (!r.operation.stack) await operations.enrich(r, requestPrScope(r));
          else await stack.enrich(r);
        }
      }
      await templates.refresh(r, prTemplateReader(r.repo, requestHeadRepo(r)));
      if (r.operation) {
        this.finishOperationPreparation(r, true);
        this.noteUnknownEarlierAgain(r);
        await this.store.save(r, 'refreshed GitHub state for human review', { publishAfterPersist: true });
        return r;
      }
      return this.saveEdit(saved, r, 'refreshed GitHub state for human review');
    });
  }

  /**
   * Re-reads a publication for the human (Refresh, or a save that changes force-with-lease): the
   * snapshot, revision, comparison and every blocking reason are rebuilt together, so no earlier
   * comparison or refusal survives. A push the remote no longer accepts as reviewed is still saved,
   * blocked, with the new remote state. A force-with-lease push whose remote moved since the page
   * last showed it is blocked once, so its removed commits are seen before the new lease is approved.
   */
  private async reviewPublication(r: GateRequest, fields = r.operation!.draft): Promise<void> {
    // The tip last shown with force-with-lease on: a save with it off (a refusal) does not move it,
    // so turning it off and on again after a remote move still blocks once.
    const op = r.operation!, seen: string | null = r.leaseShownTip !== undefined ? r.leaseShownTip : op.snapshot.old_sha ?? null;
    const refusals: string[] = [];
    const before = await this.operationSnapshot(r, fields, refusals);
    op.snapshot = before;
    op.revision = operations.revision(before, { ignoreMergeability: operations.ignoresMergeability(r.type) });
    delete r.unreviewed; delete r.removedCommits; delete r.lfs;
    Object.assign(r, await publish.comparison(r.repo, before));
    const moved = before.force_with_lease && !before.fast_forward && before.old_sha !== seen;
    r.leaseShownTip = before.force_with_lease ? before.old_sha ?? null : seen;
    r.prepareErrors = [...refusals, ...(moved ? [publish.leaseMovedNotice(op.target, seen, before.old_sha)] : []), ...r.prepareErrors];
  }

  /** Check saved comparison endpoints without fetching or silently repinning them. */
  private async ensureLegacyCurrent(r: GateRequest): Promise<void> {
    if (r.headRepo) {
      const plan = r.prCreation?.plan;
      if (!plan?.headRepository || plan.headRepository.fullName.toLowerCase() !== r.headRepo || plan.repo !== r.repo
        || plan.head !== r.head || plan.headSha !== r.headSha || plan.baseSha !== r.baseSha || r.headRemoteSha !== r.headSha) {
        throw new HttpError(409, 'reviewed fork PR identity or branch pins are missing; refresh and review again', 'stale');
      }
      try {
        await readForkHead({ repo: r.repo, headRepo: r.headRepo, head: r.head, base: r.draft.base,
          expected: plan, identity: plan.headRepository, repositoryId: plan.repositoryId }, requestPrScope(r));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(409, agentMessage(e), 'stale');
      }
      return;
    }
    await git.withMirror(r.repo, async () => {
      const [head, base] = await Promise.all([
        git.remoteBranchSha(r.repo, r.head),
        git.remoteBranchSha(r.repo, r.draft.base),
      ]);
      if (head !== r.headSha || head !== r.headRemoteSha) {
        throw new HttpError(409, `branch ${r.head} on GitHub is no longer at the reviewed commit; refresh and review again before approving`, 'stale');
      }
      if (!base || base !== r.baseSha) {
        throw new HttpError(409, `base branch ${r.draft.base} on GitHub changed since review; refresh and review the updated commits and diff before approving`, 'stale');
      }
    });
  }

  private async compareFork(repo: string, headRepo: string, head: string, headSha: string, base: string, baseSha?: string, plan?: PrCreationPlan) {
    const pins = await readForkHead({ repo, headRepo, head, base, expected: { headSha, baseSha },
      identity: plan?.headRepository, repositoryId: plan?.repositoryId, comparison: true }, () => ensurePrRepositoriesAllowed(repo, headRepo));
    const comparison: Comparison = { baseSha: pins.baseSha, headRemoteSha: pins.headSha, commits: [...pins.commits].reverse(), diff: pins.diff, diffMark: git.diffMark(pins.diff), prepareErrors: [] };
    return { comparison, pins };
  }

  private prepareForkPlan(repo: string, headRepo: string, head: string, fields: PrFields, pins: Pick<PrCreationPlan, 'headSha' | 'baseSha' | 'headRepository' | 'repositoryId'>) {
    return prCreation.prepare(repo, head, fields, pins, {
      headRepo, identity: pins.headRepository, repositoryId: pins.repositoryId, beforeRead: () => ensurePrRepositoriesAllowed(repo, headRepo),
    });
  }

  private async refreshForkPlan(r: GateRequest, fields: PrFields): Promise<void> {
    try {
      const fork = await this.compareFork(r.repo, r.headRepo!, r.head, r.headSha, fields.base, undefined, r.prCreation?.plan);
      const plan = await this.prepareForkPlan(r.repo, r.headRepo!, r.head, fields, fork.pins);
      Object.assign(r, fork.comparison);
      r.prCreation = { plan, revision: operations.revision(plan), progress: prCreation.initialProgress(plan) };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(409, agentMessage(e), 'stale');
    }
  }

  /** Base sha, commits, diff and remote head state, computed in the mirror. Never throws. */
  private async compare(repo: string, head: string, headSha: string, base: string): Promise<Comparison> {
    const c: Comparison = { baseSha: null, commits: [], diff: '', headRemoteSha: null, prepareErrors: [] };
    try {
      c.baseSha = await git.fetchBase(repo, base);
      const count = await git.countCommits(repo, c.baseSha, headSha);
      if (count === 0) c.prepareErrors.push(`no commits between ${base} and ${head}`);
      c.commits = await git.commitsBetween(repo, c.baseSha, headSha);
      const d = await git.diffBetween(repo, c.baseSha, headSha);
      c.diff = d.diff;
      c.diffMark = git.diffMark(d.diff);
      if (d.truncated) c.prepareErrors.push('the diff is too large to review in full (over 8 MB); split the change');
      c.headRemoteSha = await git.remoteBranchSha(repo, head);
      if (c.headRemoteSha !== headSha) {
        c.prepareErrors.push(`branch ${head} on GitHub moved to ${c.headRemoteSha?.slice(0, 7) ?? 'deleted'} since the request was made; ask the agent to resubmit`);
      }
    } catch (e) {
      c.prepareErrors.push(agentMessage(e));
    }
    return c;
  }

  /** Agent side: resolves when the request reaches a final state, after timeoutMs, or on abort. */
  wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<WaitResult> {
    const r = this.must(id);
    if (TERMINAL.includes(r.status) || timeoutMs <= 0) return Promise.resolve(this.waitResult(r));
    if (this.waiters >= MAX_WAITERS) return Promise.reject(new HttpError(429, 'too many waiting clients; retry later'));
    this.waiters++;
    return new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        this.waiters--;
        clearTimeout(timer);
        off();
        signal?.removeEventListener('abort', done);
        resolve(this.waitResult(this.must(id)));
      };
      const timer = setTimeout(done, timeoutMs);
      const off = this.store.onChange((changed) => {
        if (changed.id === id && TERMINAL.includes(changed.status)) done();
      });
      signal?.addEventListener('abort', done);
    });
  }

  /**
   * Withdraws a pending request. The agent cancels its own request; the human can cancel one too (for example a
   * recovery request that can no longer be verified). Either way the request ends as cancelled, not rejected, so
   * it does not count as a human recovery decision and the recovery can be prepared again. The request lock
   * orders it with approval: an approved (executing) request is no longer pending and cannot be cancelled. A rule
   * that is still checking the request no longer approves it.
   */
  cancel(id: string, by: 'agent' | 'human' = 'agent'): Promise<GateRequest> {
    if (this.must(id).type === 'secret.set') return this.protectedSecrets().finish(id, 'cancelled');
    return this.close(id, async () => {
      const r = this.must(id);
      if (r.type === 'secret.set') throw new HttpError(409, 'protected secret requires individual human approval');
      if (r.status !== 'pending') throw new HttpError(409, `request is ${r.status}`);
      const next = structuredClone(r);
      next.status = 'cancelled';
      await this.store.save(next, `cancelled by ${by}`, { publishAfterPersist: true });
      this.verifiers.delete(id);
      return next;
    });
  }

  private parseDraft(r: GateRequest, body: any): PrFields {
    let draft: PrFields;
    try {
      draft = plainPrText(validateFields(body?.draft, { allowEmptyBase: false }));
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    if (!r.headRepo && draft.base === r.head) throw new HttpError(400, 'base cannot be the head branch');
    if (!r.headRepo && draft['maintainer-can-modify'] !== undefined) throw new HttpError(400, 'maintainer-can-modify only applies to fork heads');
    return draft;
  }

  /** Content-only edits preserve resolved IDs; explicit selector edits load a new plan. */
  private async updateLegacyPlan(r: GateRequest, draft: PrFields): Promise<void> {
    assertSupportedPrProjects(draft);
    if (!r.prCreation || !r.prCreation.plan.viewer) return; // Old stored requests need an explicit Refresh.
    if (!r.baseSha || r.prepareErrors.length) { delete r.prCreation; return; }
    const selectors = ['base', 'reviewers', 'assignees', 'labels', 'milestone', 'projects'] as const;
    const changed = selectors.some((key) => !isDeepStrictEqual(draft[key], r.draft[key]));
    const plan = changed
      ? r.headRepo ? await this.prepareForkPlan(r.repo, r.headRepo, r.head, draft, r.prCreation.plan)
        : await prCreation.prepare(r.repo, r.head, draft, { headSha: r.headSha, baseSha: r.baseSha })
      : prCreation.withFields(r.prCreation.plan, draft);
    r.prCreation = { plan, revision: operations.revision(plan), progress: prCreation.initialProgress(plan) };
  }

  /** Makes `saved` exactly the edited copy `next` (a key it dropped goes too) and saves it; a failed save puts back what was there. */
  private async saveEdit(saved: GateRequest, next: GateRequest, message?: string): Promise<GateRequest> {
    this.noteUnknownEarlierAgain(next);
    const before = { ...saved };
    const become = (state: GateRequest) => {
      for (const key of Object.keys(saved)) delete (saved as any)[key];
      Object.assign(saved, state);
    };
    become(next);
    try { await this.store.save(saved, message); } catch (e) { become(before); throw e; }
    return saved;
  }

  /** Human side: autosave. A base change recomputes the comparison before it is stored. */
  updateDraft(id: string, body: any): Promise<GateRequest> {
    if (this.must(id).type === 'secret.set') throw new HttpError(409, 'use the protected secret editor to refresh evidence');
    if (this.must(id).type === APPROVALS_UPDATE) return this.editRulesChange(id, body);
    if (this.must(id).type === TEST_REQUEST) return Promise.reject(new HttpError(409, 'a test request has nothing to edit'));
    if (generatedRelease(this.must(id).type, this.must(id).operation?.draft)) return this.updateReleaseNotes(id, body);
    if (this.must(id).type === 'release.delete') throw new HttpError(400, 'use the deletion editor to prepare a fresh review');
    if (this.must(id).type === 'release.upload') throw new HttpError(400, 'use the upload editor to prepare a fresh review');
    if (this.must(id).type === 'repo.read') return this.updateReadIntent(id, body);
    if (this.must(id).type === 'issue.develop') return this.reprepareDevelop(id, body ?? {});
    return this.locked(id, async () => {
      const saved = this.must(id);
      const r = structuredClone(saved);
      if (r.status !== 'pending') throw new HttpError(409, `request is ${r.status}`);
      if (r.preparing) throw new HttpError(409, 'still reading GitHub project data for this request; try again shortly');
      assertDraftUnchanged(saved, body);
      this.bumpDraftGeneration(id);
      await requestPrScope(r)();
      try { templates.updateDraft(r, body); } catch (e) { throw new HttpError(400, agentMessage(e)); }
      if (r.operation) {
        let fields;
        try { fields = validateOperation(r.type, r.operation.target, body?.draft).fields; }
        catch (e) { throw new HttpError(400, agentMessage(e)); }
        fields = withVisibilityAcknowledgementCleared(r.type, r.operation.draft, fields);
        if (generatedRelease(r.type, fields)) throw new HttpError(400, 'submit a new release create --generate-notes request');
        try { assertPrCreationRecoveryFields(r, fields); } catch (e) { throw new HttpError(400, agentMessage(e)); }
        if (isRepoCreate(r.type)) {
          // Owner and name select the destination: it must pass the allowlist, and request.repo
          // follows it so every later policy check covers the repository actually created.
          const destination = repoCreateDestination(fields).toLowerCase();
          if (destination !== r.repo) { await ensureRepoAllowed(destination); r.repo = destination; }
          await ensureTemplateAllowed(fields);
        }
        if (r.operation.snapshot.reviewThread && (fields.commit !== r.operation.original.commit || fields.thread !== r.operation.original.thread)) throw new HttpError(400, 'submitted thread and commit cannot be changed; submit a new request');
        const contentSnapshot = r.operation.stack ? stack.contentSnapshot(r, fields) : null;
        // These fields select additional remote objects; changing them requires a fresh review.
        if (contentSnapshot) {
          r.operation.snapshot = contentSnapshot;
          r.operation.revision = operations.revision(contentSnapshot, { ignoreMergeability: operations.ignoresMergeability(r.type) });
        } else if (isRepoCreate(r.type) || isProject(r.type)
          || operationSpec(r.type).fields.some(f => f.refreshOnChange === true && !isDeepStrictEqual(fields[f.key], r.operation!.draft[f.key]))
          || ['milestone', 'child', 'blocker', 'target', 'base', 'force-with-lease', 'plan', 'pulls', 'name', 'label', 'add-label', 'assignee', 'add-assignee', 'remove-assignee', 'add-reviewer', 'remove-reviewer', 'draft', 'latest', 'project', 'add-project', 'remove-project', 'default-branch', 'type', 'remove-type', 'field', 'clear-field'].some((k) => !isDeepStrictEqual(fields[k], r.operation!.draft[k]))) {
          // A publication's comparison and refusals follow its snapshot, as on Refresh.
          if (r.operation.publication) await this.reviewPublication(r, fields);
          else {
            const before = await this.operationSnapshot(r, fields);
            fields = withVisibilityAcknowledgementReset(r.type, r.operation.snapshot, before, fields);
            r.operation.snapshot = before;
            r.operation.revision = operations.revision(before, { ignoreMergeability: operations.ignoresMergeability(r.type) });
          }
        }
        r.operation.draft = fields;
        if (!r.operation.stack && !r.operation.publication) await operations.enrich(r, requestPrScope(r));
        if (r.operation.stack) await stack.enrich(r);
        if (fields.title !== undefined) r.draft.title = String(fields.title);
        r.draft.body = String(fields.body ?? '');
        return this.saveEdit(saved, r);
      }
      const draft = this.parseDraft(r, body);
      assertSupportedPrProjects(draft);
      if (r.headRepo && draft.base !== r.draft.base) {
        await this.refreshForkPlan(r, draft);
      } else {
        if (draft.base !== r.draft.base) {
          const cmp = await git.withMirror(r.repo, () => this.compare(r.repo, r.head, r.headSha, draft.base));
          Object.assign(r, cmp);
        }
        await this.updateLegacyPlan(r, draft);
      }
      r.draft = draft;
      return this.saveEdit(saved, r);
    });
  }

  private assertDeleteLink(r: GateRequest): void {
    const review = r.operation?.releaseDelete;
    if (!review || review.successor) throw new HttpError(409, 'deletion request was replaced or needs fresh preparation');
    if (review.predecessor) {
      const source = this.store.get(review.predecessor);
      if (source?.status !== 'cancelled' || source.operation?.releaseDelete?.successor !== r.id) throw new HttpError(409, 'deletion replacement is not activated; original remains authoritative');
    }
  }

  reprepareReleaseDelete(id: string, body: any): Promise<GateRequest> {
    return this.locked(id, () => this.locked('submission-publication', async () => {
      const saved = this.must(id);
      if (saved.type !== 'release.delete') throw new HttpError(400, 'not a release deletion');
      this.assertDeleteLink(saved);
      if (saved.recovery || saved.operation!.releaseDelete!.constraint) throw new HttpError(409, 'recovery is restricted to the original remaining effects; cancel to propose independent work');
      if (saved.status !== 'pending' || saved.preparing) throw new HttpError(409, 'deletion is not ready for editing');
      if (body?.revision !== saved.operation!.revision) throw new HttpError(409, 'deletion review changed; reload before saving');
      if (Object.keys(body).some(k => !['revision', 'repo', 'tag', 'draft'].includes(k)) || typeof body.repo !== 'string' || body.repo.length > 200 || !REPO_RE.test(body.repo)) throw new HttpError(400, 'invalid deletion edit');
      let fields: OperationFields;
      try { deleteTagName(body.tag); fields = validateOperation('release.delete', body.tag, body.draft).fields; }
      catch (e) { throw new HttpError(400, agentMessage(e)); }
      await ensureRepoAllowed(saved.repo); await ensureRepoAllowed(body.repo);
      if (this.waitingCount() >= MAX_PENDING) throw new HttpError(429, 'too many pending requests');
      const next = structuredClone(saved), op = next.operation!;
      next.id = randomBytes(6).toString('hex'); next.repo = body.repo.toLowerCase();
      op.target = body.tag; op.draft = fields; op.snapshot = {}; op.revision = randomBytes(16).toString('hex');
      op.releaseDelete = { original: structuredClone(saved.operation!.releaseDelete!.original), predecessor: id, progress: [] }; op.steps = [];
      next.createdAt = new Date().toISOString(); next.updatedAt = next.createdAt; next.log = [];
      next.draft = { ...next.draft, title: `Delete release: ${op.target}` };
      next.preparing = true; next.prepareErrors = []; this.beginOperationPreparation(next);
      delete next.recovery; delete next.verifyOnPrepare; delete next.verification;
      this.noteUnknownEarlierAgain(next);
      await this.store.save(next, 'deletion replacement staged; original remains authoritative', { publishAfterPersist: true });
      const retired = structuredClone(saved); retired.status = 'cancelled'; retired.operation!.releaseDelete!.successor = next.id;
      await this.store.save(retired, `replaced by human deletion review ${next.id}`, { publishAfterPersist: true });
      this.bumpDraftGeneration(id);
      setImmediate(() => { this.runPreparation(next.id, { publish: false, notify: true }).catch(e => console.error(`preparation ${next.id}:`, agentMessage(e))); });
      return next;
    }));
  }

  private assertUploadLink(r: GateRequest): void {
    const review = r.operation?.releaseUpload;
    if (!review || review.successor) throw new HttpError(409, 'upload request was replaced; refresh or open replacement review');
    if (review.predecessor) {
      const source = this.store.get(review.predecessor);
      if (source?.status !== 'cancelled' || source.operation?.releaseUpload?.successor !== r.id) throw new HttpError(409, 'upload replacement is not activated; original review remains authoritative');
    }
  }

  /** Every human edit stages fresh bytes and evidence. Only durable retirement activates it. */
  reprepareReleaseUpload(id: string, body: any): Promise<GateRequest> {
    return this.locked(id, () => this.locked('submission-publication', async () => {
      const saved = this.must(id);
      if (saved.type !== 'release.upload') throw new HttpError(400, 'not a release upload');
      this.assertUploadLink(saved);
      if (saved.status !== 'pending' || saved.preparing) throw new HttpError(409, 'upload is not ready for editing');
      if (body?.revision !== saved.operation!.revision) throw new HttpError(409, 'upload review changed; reload before saving');
      if (typeof body.repo !== 'string' || !REPO_RE.test(body.repo)) throw new HttpError(400, 'invalid repo');
      let fields: OperationFields;
      try { fields = validateOperation('release.upload', body.tag, body.draft).fields; }
      catch (e) { throw new HttpError(400, agentMessage(e)); }
      if (!Array.isArray(body.assets) || !body.assets.length || body.assets.length > 10) throw new HttpError(400, 'select 1-10 release assets');
      await ensureRepoAllowed(saved.repo); await ensureRepoAllowed(body.repo);
      if (this.waitingCount() >= MAX_PENDING) throw new HttpError(429, 'too many pending requests');
      const next = structuredClone(saved), op = next.operation!;
      next.id = randomBytes(6).toString('hex'); next.repo = body.repo.toLowerCase();
      const selected = new Set<number>(), raw: { name: unknown; label: unknown; data: unknown }[] = [];
      for (const item of body.assets) {
        if (!Number.isSafeInteger(item?.index) || item.index < 0 || !saved.operation!.assets?.[item.index] || selected.has(item.index)) throw new HttpError(400, 'invalid selected asset index');
        if (Object.keys(item).some(k => !['index', 'name', 'label', 'data'].includes(k))) throw new HttpError(400, 'unsupported upload edit field');
        selected.add(item.index);
        const data = Object.hasOwn(item, 'data') ? item.data : (await checkedAsset(saved, item.index)).bytes.toString('base64');
        raw.push({ name: item.name, label: item.label, data });
      }
      try {
        op.assets = await importAssets(next.id, raw);
        op.target = body.tag; op.draft = fields; op.snapshot = {}; op.revision = randomBytes(16).toString('hex');
        op.releaseUpload = { original: structuredClone(saved.operation!.releaseUpload!.original), predecessor: id };
        op.steps = [];
        next.createdAt = new Date().toISOString(); next.updatedAt = next.createdAt; next.log = [];
        next.draft = { ...next.draft, title: `Upload release assets: ${op.target}` };
        next.preparing = true; next.prepareErrors = []; next.operationPreparation = { id: randomBytes(16).toString('hex'), state: 'pending' };
        delete next.recovery; delete next.verifyOnPrepare; delete next.verification;
        this.noteUnknownEarlierAgain(next);
        await this.store.save(next, 'upload replacement staged; original remains authoritative', { publishAfterPersist: true });
        const retired = structuredClone(saved); retired.status = 'cancelled'; retired.operation!.releaseUpload!.successor = next.id;
        await this.store.save(retired, `replaced by human upload review ${next.id}`, { publishAfterPersist: true });
        this.bumpDraftGeneration(id);
        setImmediate(() => { this.runPreparation(next.id, { publish: false, notify: true }).catch(e => console.error(`preparation ${next.id}:`, agentMessage(e))); });
        return next;
      } catch (e) {
        if (!this.store.get(next.id)) await rm(join(gateHome(), 'assets', next.id), { recursive: true, force: true });
        throw e;
      }
    }));
  }

  /** A candidate becomes eligible only through its predecessor's durable retirement. */
  private assertReleaseNotesLink(r: GateRequest): void {
    const review = r.operation?.releaseNotes;
    if (!review || review.successor) throw new HttpError(409, 'release notes request was replaced or needs fresh preparation');
    if (review.predecessor) {
      const source = this.store.get(review.predecessor);
      if (source?.status !== 'cancelled' || source.operation?.releaseNotes?.successor !== r.id) throw new HttpError(409, 'replacement is not activated; return to the original request');
    }
  }

  private updateReleaseNotes(id: string, body: any): Promise<GateRequest> {
    return this.locked(id, async () => {
      const saved = this.must(id);
      this.assertReleaseNotesLink(saved);
      if (saved.status !== 'pending' || saved.preparing) throw new HttpError(409, 'request is not ready for editing');
      assertDraftUnchanged(saved, body);
      if (body?.revision !== saved.operation!.revision) throw new HttpError(409, 'release review changed; reload before saving');
      const next = structuredClone(saved), op = next.operation!, review = op.releaseNotes!;
      let fields: OperationFields;
      try { fields = validateOperation(next.type, op.target, body?.draft).fields; }
      catch (e) { throw new HttpError(400, agentMessage(e)); }
      if (!generatedRelease(next.type, fields)) throw new HttpError(400, 'generated release intent cannot be disabled; submit a separate request');
      for (const key of ['target', 'notes-start-tag']) if (!isDeepStrictEqual(fields[key], op.draft[key])) throw new HttpError(400, 'source/range changes require Regenerate notes');
      for (const key of ['title', 'body'] as const) {
        if (typeof fields[key] !== 'string') throw new HttpError(400, 'final title and body must be literal strings');
        if (fields[key] !== op.draft[key]) review.overrides[key] = fields[key];
      }
      await ensureRepoAllowed(next.repo);
      op.draft = fields;
      // Preserve failed preparation receipts/errors: text edits cannot certify evidence.
      op.revision = randomBytes(16).toString('hex');
      if (next.operationPreparation?.state === 'succeeded') {
        next.operationPreparation.revision = op.revision;
        next.prepareErrors = fields['verify-tag'] === true && !op.snapshot.tag ? ['The remote tag does not exist; verify-tag prevents creating it.'] : [];
      }
      next.draft.title = String(fields.title); next.draft.body = String(fields.body);
      await this.store.save(next, 'human edited literal release payload; generated content retained', { publishAfterPersist: true });
      return next;
    });
  }

  /** Human-only explicit regeneration/selection. Two durable records, one eligibility edge. */
  regenerateReleaseNotes(id: string, body: any): Promise<GateRequest> {
    return this.locked(id, () => this.locked('submission-publication', async () => {
      const saved = this.must(id);
      if (!generatedRelease(saved.type, saved.operation?.draft)) throw new HttpError(400, 'not a generated release request');
      this.assertReleaseNotesLink(saved);
      if (saved.status !== 'pending' || saved.preparing) throw new HttpError(409, 'request is not ready for regeneration');
      if (body?.revision !== saved.operation!.revision) throw new HttpError(409, 'release review changed; reload before regenerating');
      if (typeof body.repo !== 'string' || !REPO_RE.test(body.repo)) throw new HttpError(400, 'invalid repo');
      const next = structuredClone(saved), op = next.operation!, review = op.releaseNotes!;
      let fields: OperationFields;
      try { fields = validateOperation(next.type, body.tag, body.draft).fields; }
      catch (e) { throw new HttpError(400, agentMessage(e)); }
      if (!generatedRelease(next.type, fields)) throw new HttpError(400, 'generate-notes must remain enabled');
      await ensureRepoAllowed(saved.repo); await ensureRepoAllowed(body.repo);
      if (this.waitingCount() >= MAX_PENDING) throw new HttpError(429, 'too many pending requests');
      // An explicit regeneration consumes only saved payload; do not lose dirty UI edits.
      for (const key of ['title', 'body']) if (fields[key] !== op.draft[key]) throw new HttpError(409, 'save payload changes before regenerating');
      if (body.resetOverrides === true) review.overrides = {};
      else if (body.resetOverrides !== undefined && body.resetOverrides !== false) throw new HttpError(400, 'invalid resetOverrides');
      next.id = randomBytes(6).toString('hex'); next.repo = body.repo.toLowerCase();
      next.createdAt = new Date().toISOString(); next.updatedAt = next.createdAt; next.log = [];
      op.target = body.tag; op.draft = fields; op.snapshot = {}; op.revision = randomBytes(16).toString('hex');
      review.intent = { repo: next.repo, tag: op.target, fields: { ...fields } };
      // Caller prefix/title remain provenance; final payload overrides are kept separately.
      for (const key of ['title', 'body']) {
        delete review.intent.fields[key];
        if (review.original.fields[key] !== undefined) review.intent.fields[key] = review.original.fields[key];
      }
      review.previousGenerated = review.generated ?? review.previousGenerated; delete review.generated;
      review.predecessor = id; delete review.successor;
      next.preparing = true; next.prepareErrors = []; next.operationPreparation = { id: randomBytes(16).toString('hex'), state: 'pending' };
      // Orphan candidate is unapprovable, even after restart. Never mutate source before both writes.
      this.noteUnknownEarlierAgain(next);
      await this.store.save(next, 'replacement staged; original request remains authoritative', { publishAfterPersist: true });
      const retired = structuredClone(saved);
      retired.status = 'cancelled'; retired.operation!.releaseNotes!.successor = next.id;
      await this.store.save(retired, `replaced by human release review ${next.id}`, { publishAfterPersist: true });
      this.bumpDraftGeneration(id);
      setImmediate(() => { this.runPreparation(next.id, { publish: false, notify: true }).catch(e => console.error(`preparation ${next.id}:`, agentMessage(e))); });
      return next;
    }));
  }

  private updateReadIntent(id: string, body: any): Promise<GateRequest> {
    return this.locked(id, async () => {
      const saved = this.must(id);
      if (saved.status !== 'pending') throw new HttpError(409, `request is ${saved.status}`);
      if (body?.revision !== saved.operation!.revision) throw new HttpError(409, 'read intent cannot be edited from a stale revision; reload and review before saving');
      let next: GateRequest;
      try { next = repositoryRead.editedRead(saved, body); }
      catch (e) { throw new HttpError(400, agentMessage(e)); }
      await ensureRepoAllowed(next.repo);
      // Do not mutate the live object: readers keep seeing the last durable
      // intent while a save is pending or fails. Approval/cancel share this lock.
      await this.store.save(next, `human edited read intent: ${JSON.stringify(repositoryRead.readIntent(saved))} -> ${JSON.stringify(repositoryRead.readIntent(next))}`, { publishAfterPersist: true });
      return next;
    });
  }

  /**
   * Human side. The approval must be for exactly what the page showed: same base and base sha.
   * A base change goes through updateDraft first so the human sees the new commits and diff.
   */
  approve(id: string, body: any): Promise<GateRequest> {
    if (this.must(id).type === 'secret.set') {
      if (body?.pushGrant !== undefined) return Promise.reject(new HttpError(400, 'pushGrant is only available for a human push approval'));
      return this.approving(() => this.protectedSecrets().approve(id, body));
    }
    return this.approveRequest(id, body);
  }

  private approveRequest(id: string, body: any, rule?: StandingApproval): Promise<GateRequest> {
    return this.approving(() => this.locked(id, async () => {
      const r = this.must(id);
      if (r.type === 'secret.set') throw new HttpError(409, 'protected secret requires individual human approval');
      if (r.status !== 'pending') throw new HttpError(409, `request is ${r.status}`);
      // Older versions accepted a type sent as a list: its page may name another action than the one that would run.
      if (typeof r.type !== 'string') throw new HttpError(409, 'this request was saved with an invalid type and cannot be approved; reject it and ask the agent to submit it again');
      if (r.preparing) throw new HttpError(409, 'still reading GitHub project data for this request; try again shortly');
      if (r.type === TEST_REQUEST) return this.approveTest(r, body, rule !== undefined);
      if (r.type === APPROVALS_UPDATE) return this.approveRulesChange(r, body, rule !== undefined);
      // An open page may not show a loss yet; one that sends nothing showed nothing.
      if (!rule && !isDeepStrictEqual(body?.uncertainEarlier ?? null, r.uncertainEarlier ?? null)) throw new HttpError(409, 'a request like this one failed, and GitHub may have made its change; this page did not show that yet. Read the warning on the page, then approve again');
      if (generatedRelease(r.type, r.operation?.draft)) {
        this.assertReleaseNotesLink(r);
        if (rule) throw new HttpError(409, 'generated release notes require individual human approval');
        if (r.operationPreparation?.state !== 'succeeded' || r.operationPreparation.revision !== r.operation!.revision) throw new HttpError(409, 'release notes preparation must succeed before approval');
      }
      if (r.type === 'release.delete') {
        this.assertDeleteLink(r);
        if (rule) throw new HttpError(409, 'release deletion requires individual human approval');
        if (r.operationPreparation?.state !== 'succeeded' || r.operationPreparation.revision !== r.operation!.revision) throw new HttpError(409, 'deletion preparation must succeed before approval');
      }
      if (r.type === 'release.upload') {
        this.assertUploadLink(r);
        if (rule) throw new HttpError(409, 'release uploads require individual human approval');
        if (r.operationPreparation?.state !== 'succeeded' || r.operationPreparation.revision !== r.operation!.revision) throw new HttpError(409, 'upload preparation must succeed before approval');
      }
      // Independent of prepareErrors: a draft save or template selection can clear those, never this.
      const unverified = verificationBlock(r);
      if (unverified) throw new HttpError(409, `cannot approve: ${unverified}`);
      if (body?.alwaysRead !== undefined && ((r.type !== 'repo.read' && r.type !== 'repo.fetch' && r.type !== 'project.read') || body.alwaysRead !== true || rule)) throw new HttpError(400, 'alwaysRead is only available for a human repository read or fetch approval');
      // The grant is built before anything else happens, from the reviewed push and the human's choices only.
      let pushGrant: PushGrantContent | undefined;
      if (body?.pushGrant !== undefined) {
        if (rule || r.type !== 'git.push' || !r.operation) throw new HttpError(400, 'pushGrant is only available for a human push approval');
        if (typeof body.policyRevision !== 'string' || !/^[a-f0-9]{64}$/.test(body.policyRevision)) throw new HttpError(400, 'pushGrant needs the policyRevision of the rules shown');
        try { pushGrant = pushGrantFromApproval(r, body.pushGrant, Date.now()); }
        catch (e) { if (e instanceof AutomaticApprovalError) throw new HttpError(e.status, e.message); throw e; }
      }
      if (rule) await this.automaticApprovals.assertCurrent(rule.id, r, rule.grantId);
      if (!r.operation) { assertDraftUnchanged(r, body); assertSupportedPrProjects(r.draft); assertSupportedPrProjects(this.parseDraft(r, body)); }
      // A request that cannot be prepared has no plan either: say what is wrong, not that a refresh would help.
      if (!r.operation && r.prepareErrors.length) throw new HttpError(409, `cannot approve: ${r.prepareErrors.join('; ')}`);
      if (!r.operation && !r.prCreation?.plan.viewer) throw new HttpError(409, 'refresh the PR creation plan and review its acting account before approving');
      if (r.type === 'stack.create') {
        try { stack.assertCreationAccounts(r); }
        catch (e) { throw new HttpError(409, agentMessage(e)); }
      }
      // The page blocks this too; an old page or another client may not.
      const unreadDiff = r.prepareErrors.length ? null : unreadDiffProblem(r.diff, parseRequestDiff(r, { check: true }));
      if (unreadDiff) throw new HttpError(409, `cannot approve: ${unreadDiff}`);
      const missing = missingReview(r);
      if (missing) throw new HttpError(409, `cannot approve: ${missing}`);
      await requestPrScope(r)();
      await requestTemplateAllowed(r);
      try { templates.approvalGuard(r, body); await templates.ensureCurrent(r, prTemplateReader(r.repo, requestHeadRepo(r))); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(409, agentMessage(e), e instanceof StaleStateError ? 'stale' : undefined); }
      if (r.operation) {
        if (body?.revision !== r.operation.revision || !isDeepStrictEqual(body?.draft, r.operation.draft)) throw new HttpError(409, 'draft or review changed; save and review again');
        if (r.prepareErrors.length) throw new HttpError(409, `cannot approve: ${r.prepareErrors.join('; ')}`);
        const unconfirmed = deleteConfirmationProblem(r) ?? (r.type === 'repo.edit' ? visibilityAcknowledgementProblem(r.operation) : null);
        if (unconfirmed) throw new HttpError(409, `cannot approve: ${unconfirmed}`);
        // The page lists these files. The revision above pins the commits they come from, and
        // ensureOperationCurrent below recomputes the list and compares it with the stored one.
        const unreviewedCount = r.unreviewed?.files.length ?? 0;
        // Rules never match such a request (see eligible); refused here as well.
        if (rule && r.unreviewed) throw new HttpError(409, 'files that could not be shown in full require individual human approval');
        // A refresh can change the list and keep the revision, for example after an update of gh-gate. The page sends the digest of the list it shows.
        if (!rule && (body?.unreviewedDigest ?? null) !== (r.unreviewed?.digest ?? null)) throw new HttpError(409, 'the list of files that could not be shown in full changed; review the page again, then approve');
        try {
          if (r.creationRecovery) for (const entry of r.operation.prCreations ?? []) recovery.assertCreationRecoveryDispatch(r, this.creationRecoveryHistory(r), entry.plan);
          await validatePrCreationRecovery(r, requestHeadRepo(r) ? requestPrScope(r) : undefined);
        } catch (e) { throw new HttpError(409, agentMessage(e)); }
        // Only a changed GitHub state is stale (the page must Refresh first). Policy refusals (allowlist, template)
        // keep their own status and message; any other failure, such as a transient read error, keeps its message
        // and stays retryable. Every failure still refuses this approval.
        try { await this.ensureOperationCurrent(r); }
        catch (e) {
          if (e instanceof StaleStateError) throw new HttpError(409, agentMessage(e), 'stale');
          if (e instanceof HttpError) throw e;
          throw new HttpError(409, agentMessage(e));
        }
        // Checked again right before the upload, but then the approval is already used up.
        try { await publish.ensureLfsStored(r); }
        catch (e) { throw new HttpError(409, agentMessage(e) + (e instanceof publish.LfsNotStoredError ? '. That sends the file again, and then you can approve this request' : '')); }
        if (rule) {
          await this.automaticApprovals.assertCurrent(rule.id, r, rule.grantId);
          this.assertRuleMayApprove(r);
          r.automaticApproval = { ruleId: rule.id, approvedAt: new Date().toISOString(), source: rule.id === PUBLIC_READS ? 'public' : rule.id === ALL_READS ? 'all-repositories' : 'rule', ...(rule.grantId ? { grantId: rule.grantId } : {}) };
        }
        if (body?.alwaysRead === true) {
          const policy = await this.automaticApprovals.catalog();
          const existing = policy.rules.find(entry => entry.repo === r.repo);
          try {
            const saved = await this.automaticApprovals.update({ revision: body.policyRevision, repo: r.repo, operations: [...new Set([...existing?.operations ?? [], ...alwaysAllowed(r)])], pushGrants: existing?.pushGrants ?? [] });
            const grant = saved.rules.find(entry => entry.repo === r.repo)!;
            r.automaticApproval = { ruleId: grant.id, approvedAt: new Date().toISOString(), source: 'always-allow' };
          } catch (e) { if (e instanceof AutomaticApprovalError) throw new HttpError(e.status, e.message); throw e; }
        }
        // Saved before the approval: a stale revision refuses it and the request stays pending. The
        // human approved this push, so it does not depend on the new grant.
        let granted: PushGrant | undefined;
        if (pushGrant) {
          try { granted = await this.automaticApprovals.addPushGrant(r.repo, pushGrant, body.policyRevision); }
          catch (e) { if (e instanceof AutomaticApprovalError) throw new HttpError(e.status, e.message); throw e; }
        }
        await this.saveApproval(r, rule ? approvedWithoutAsking(rule.id) : granted ? `approved by human; added push grant ${granted.id} for ${r.repo}: ${describeGrant(granted)} (revocable in Settings)${unreviewedCount ? `; ${unreviewedCount} file${unreviewedCount === 1 ? '' : 's'} not shown in full` : ''}` : body?.alwaysRead ? `approved by human; future ${grantFor(r) === JOB_LOG_GRANT ? 'job log reads' : r.type === 'project.read' ? 'project reads' : 'reads and git fetches'} allowed for this repository (revocable in Settings)` : unreviewedCount ? `approved by human; ${unreviewedCount} file${unreviewedCount === 1 ? '' : 's'} not shown in full` : 'approved by human').catch((e) => {
          // The rule was saved first and stays in force.
          if (!granted && body?.alwaysRead !== true) throw e;
          throw new HttpError(500, `the approval was not saved, so nothing ran, but the new automatic approval for ${r.repo} was saved and is active; try again, or remove it under Automatic approvals (${agentMessage(e)})`);
        });
        this.verifiers.delete(r.id);
        this.locked(executionKey(r), () => this.execute(r)).catch((e) => console.error(`execute ${r.id}:`, e));
        return r;
      }
      const draft = this.parseDraft(r, body);
      if (!r.prCreation?.plan.viewer || body?.creationRevision !== r.prCreation.revision || !prCreation.matchesFields(r.prCreation.plan, draft)) {
        throw new HttpError(409, 'save changes and refresh the PR creation plan before approving');
      }
      if (draft.base !== r.draft.base || body?.baseSha !== r.baseSha) {
        throw new HttpError(409, 'the base changed since this page loaded; review the updated commits and diff, then approve again');
      }
      if (r.prepareErrors.length) throw new HttpError(409, `cannot approve: ${r.prepareErrors.join('; ')}`);
      if ((body?.headRemoteSha ?? null) !== r.headRemoteSha) {
        throw new HttpError(409, `branch ${r.head} on GitHub is not in the state this page showed; reload and review again`);
      }
      try { recovery.assertCreationRecoveryDispatch(r, this.creationRecoveryHistory(r), r.prCreation.plan); }
      catch (e) { throw new HttpError(409, agentMessage(e)); }
      try {
        await this.ensureLegacyCurrent(r);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(502, 'could not check the reviewed PR branches on GitHub; try again');
      }
      r.draft = draft;
      if (rule) {
        await this.automaticApprovals.assertCurrent(rule.id, r, rule.grantId);
        this.assertRuleMayApprove(r);
        r.automaticApproval = { ruleId: rule.id, approvedAt: new Date().toISOString(), source: 'rule' };
      }
      await this.saveApproval(r, rule ? `automatically approved by repository rule ${rule.id}` : 'approved by human');
      this.verifiers.delete(r.id);
      this.locked(executionKey(r), () => this.execute(r)).catch((e) => console.error(`execute ${r.id}:`, e));
      return r;
    }));
  }

  /** Saves an approval on the object the executor will use. After a failed save the request is pending as before. */
  private async saveApproval(r: GateRequest, message: string): Promise<void> {
    const { updatedAt, awaitingRule } = r, logged = r.log.length;
    r.status = 'approved';
    delete r.awaitingRule;
    try { await this.store.save(r, message); }
    catch (e) {
      if (awaitingRule) r.awaitingRule = true;
      r.status = 'pending'; r.updatedAt = updatedAt; r.log.length = logged;
      delete r.automaticApproval;
      throw e;
    }
  }

  reject(id: string, body: any): Promise<GateRequest> {
    if (this.must(id).type === 'secret.set') return this.protectedSecrets().finish(id, 'rejected', body?.reason);
    const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 4000) : '';
    if (!reason) return Promise.reject(new HttpError(400, 'a reason is required (the agent sees it)'));
    return this.close(id, async () => {
      const r = this.must(id);
      if (r.type === 'secret.set') throw new HttpError(409, 'protected secret requires individual human approval');
      if (r.status !== 'pending') throw new HttpError(409, tooLateToReject(r));
      const next = structuredClone(r);
      next.status = 'rejected';
      next.rejectReason = reason;
      await this.store.save(next, 'rejected by human', { publishAfterPersist: true });
      this.verifiers.delete(id);
      return next;
    });
  }

  /** A public fetch that hit a limit waits for the human instead, with the reason. Gives the error when it cannot. */
  private async askAfterAll(r: GateRequest, limit: git.PublicLimitError): Promise<Error | null> {
    if (limit.lasting) noteStoppedFetch(r.repo, limit.message);
    const next = structuredClone(r);
    delete next.automaticApproval;
    next.status = 'pending';
    next.publicRead = { outcome: 'stopped', reason: limit.message };
    const failed = (why: string) => new Error(`gh-gate does not fetch this public repository without asking: ${limit.message}. ${why}`);
    // The same lock and limit as for a new request: these must not fill the list beyond it either.
    return this.locked('submission-publication', async () => {
      if (this.waitingCount() >= MAX_PENDING) return failed('It cannot wait for the human, because too many requests already do. Run the command again when some are decided');
      try { await this.store.save(next, `not fetched without asking: ${limit.message}; waiting for the human`, { publishAfterPersist: true }); }
      catch (e) { console.error(`saving ${r.id}:`, e); return failed('The request for the human could not be saved'); }
      this.hooks.onNewRequest?.(next);
      return null;
    });
  }

  private execute(r: GateRequest): Promise<void> {
    return withWriteLedger((ledger) => this.executeNoted(r, ledger));
  }

  private async executeNoted(r: GateRequest, ledger: WriteLedger): Promise<void> {
    let publishTerminal: (() => void) | undefined;
    const holdTerminal = () => { publishTerminal ??= this.store.holdTerminalPublication(r); };
    const transfer = r.type === 'issue.transfer';
    const sync = r.type === 'repo.sync';
    const fork = r.type === 'repo.fork';
    // A save that fails after GitHub took the change must not read like a refused change.
    let unsaved: unknown, accepted = false;
    const save = async (message: string) => {
      try { await this.store.save(r, message); }
      catch (e) {
        unsaved = e;
        const steps = r.operation?.steps ?? [];
        accepted ||= steps.length > 0 && steps.every((step) => step.status === 'done');
        throw e;
      }
    };
    const saveTerminal = (message: string) => r.type === 'issue.develop'
      ? persistIssueDevelopTerminal(r, () => save(message)) : transfer
      ? persistIssueTransferTerminal(r, () => save(message)) : sync
        ? persistRepoSyncTerminal(r, () => save(message)) : fork
          ? persistRepoForkTerminal(r, () => save(message)) : save(message);
    try {
      // Runs inside the request's execution chain (the repository write chain, or the
      // separate fetch:<repo> chain for repo.fetch): an approval can wait here while the
      // human removes the repository from the allowlist.
      await requestPrScope(r)();
      await requestTemplateAllowed(r);
      await this.ensureAutomaticApprovalCurrent(r);
      this.assertNotLostSince(r);
      await templates.ensureCurrent(r, prTemplateReader(r.repo, requestHeadRepo(r)));
      if (r.operation) await this.ensureOperationCurrent(r);
      else await this.ensureLegacyCurrent(r);
      if (r.operation?.assets) for (let i = 0; i < r.operation.assets.length; i++) await checkedAsset(r, i);
      await requestPrScope(r)();
      await this.ensureAutomaticApprovalCurrent(r);
      // Propagate private policy checks to every owned mutation, after any
      // executor reads, credential lookup, temporary files or mirror queue.
      const beforeWrite = async () => {
        // Legacy PR creation has no server-side expected-head/base precondition.
        // Recheck after its own metadata/tempfile awaits, then policy last.
        if (!r.operation && !r.headRepo) await this.ensureLegacyCurrent(r);
        await validatePrCreationRecovery(r, requestHeadRepo(r) ? requestPrScope(r) : undefined);
        await this.ensureDefaultBranchUnchanged(r);
        await ensureOperationRepoAllowed(r.type, r.repo, r.operation?.draft);
        if (requestHeadRepo(r)) await requestPrScope(r)();
        await requestTemplateAllowed(r);
        await this.ensureAutomaticApprovalCurrent(r);
        this.assertNotLostSince(r);
      };
      const checkpoint = async (progress: PrCreationProgress) => {
        if (!r.prCreation) throw new Error('saved PR creation plan is missing');
        r.prCreation.progress = structuredClone(progress);
        if (progress.created) r.result = { url: progress.created.url, edited: !isDeepStrictEqual(r.draft, r.original) };
        await this.store.save(r, 'saved PR creation progress');
      };
      if (!r.operation && (!r.prCreation?.plan.viewer || !prCreation.matchesFields(r.prCreation.plan, r.draft))) throw new Error('saved PR creation plan is missing or changed; refresh before approving');
      const beforeRead = async () => {
        if (r.status !== 'approved') throw new Error('approval was revoked');
        await ensureOperationRepoAllowed(r.type, r.repo, r.operation?.draft);
        if (requestHeadRepo(r)) await requestPrScope(r)();
        await requestTemplateAllowed(r);
        await this.ensureAutomaticApprovalCurrent(r);
      };
      const url = r.operation?.stack ? await stack.execute(r, save, beforeWrite, async (plan) => recovery.assertCreationRecoveryDispatch(r, this.creationRecoveryHistory(r), plan)) : r.operation?.publication ? await publish.execute(r, beforeWrite) : r.operation ? await operations.execute(r, save, beforeWrite, beforeRead, async () => { const allow = await allowedRepos(); return (repo: string) => !allow || repoAllowed(allow, repo); }, () => this.automaticApprovals.showsEverywhere(r)) : await prCreation.execute(r.prCreation!.plan, { beforeWrite, ...(r.headRepo ? { beforeRead } : {}), checkpoint, beforeCreate: async () => recovery.assertCreationRecoveryDispatch(r, this.creationRecoveryHistory(r), r.prCreation!.plan) });
      accepted = true;
      holdTerminal();
      r.status = 'done';
      if (Object.hasOwn(r, 'readResult') && r.automaticApproval?.source && r.automaticApproval.source !== 'always-allow') r.readResultUntil = new Date(Date.now() + FETCH_BUNDLE_TTL_MS).toISOString();
      github.invalidateMeta(r.repo);
      const urls = [...new Set((r.operation?.steps ?? []).flatMap((s) => s.url ? [s.url] : []))];
      // A merge reports the commit title it used, so an agent that sent none learns the generated one.
      const merged = r.type === 'pr.merge' && r.operation && r.operation.draft.method !== 'rebase' ? mergeCommitPayload(r.operation.draft, r.operation.snapshot) : null;
      r.result = { url, ...(r.type === 'release.delete' && r.result?.releaseDelete ? { releaseDelete: structuredClone(r.result.releaseDelete) } : {}), ...(r.type === 'issue.develop' && r.result?.issueDevelop ? { issueDevelop: structuredClone(r.result.issueDevelop) } : {}), ...(urls.length ? { urls } : {}), edited: r.type === 'release.delete' && !!r.operation?.releaseDelete?.predecessor ? true : r.type === 'repo.read' ? repositoryRead.readWasEdited(r) : r.type === 'release.upload' && !!r.operation?.releaseUpload?.predecessor ? true : r.operation ? !isDeepStrictEqual(r.operation.draft, r.operation.original) : !isDeepStrictEqual(r.draft, r.original),
        ...(merged ? { mergeCommit: { title: merged.commit_title!, description: merged.commit_message! } } : {}) };
      await saveTerminal(`completed: ${url}`);
      publishTerminal!();
    } catch (e) {
      if (e instanceof git.PublicLimitError) {
        const failure = await this.askAfterAll(r, e);
        if (!failure) return;
        e = failure;
      }
      holdTerminal();
      if (['pr.file-viewed', 'pr.file-unviewed'].includes(r.type) && e instanceof FileViewedWriteError) {
        r.fileViewedOutcome = { outcome: 'uncertain', ...(e.observedTarget ? { observedTarget: structuredClone(e.observedTarget) } : {}) };
        if (e.observedTarget) r.result = { url: e.observedTarget.url, edited: !isDeepStrictEqual(r.operation!.draft, r.operation!.original) };
      }
      if (r.type === 'branch.rename' && e instanceof BranchRenameWriteError) {
        r.branchRenameOutcome = { outcome: 'uncertain', ...(e.observedTarget ? { observedTarget: structuredClone(e.observedTarget) } : {}) };
        if (e.observedTarget) r.result = { url: e.observedTarget.url, edited: !isDeepStrictEqual(r.operation!.draft, r.operation!.original) };
      }
      if (r.type === 'issue.close-duplicate' && e instanceof IssueDuplicateWriteError) {
        r.issueDuplicateOutcome = { outcome: 'uncertain', observedTarget: structuredClone(e.observedTarget) };
        r.result = { url: e.observedTarget.html_url, edited: !isDeepStrictEqual(r.operation!.draft, r.operation!.original) };
      }
      if (['pr.review-comment-react', 'pr.review-comment-unreact'].includes(r.type) && e instanceof ReviewCommentReactionWriteError) {
        r.reviewCommentReactionOutcome = { outcome: 'uncertain', ...(e.observedTarget ? { observedTarget: structuredClone(e.observedTarget) } : {}) };
        if (e.observedTarget) r.result = { url: e.observedTarget.html_url, edited: !isDeepStrictEqual(r.operation!.draft, r.operation!.original) };
      }
      if (['comment.pin', 'comment.unpin'].includes(r.type) && e instanceof CommentPinWriteError) {
        r.commentPinOutcome = { outcome: 'uncertain', ...(e.observedTarget ? { observedTarget: structuredClone(e.observedTarget) } : {}) };
        if (e.observedTarget) r.result = { url: e.observedTarget.html_url, edited: !isDeepStrictEqual(r.operation!.draft, r.operation!.original) };
      }
      if (r.type === 'release.edit-asset' && e instanceof ReleaseAssetEditWriteError) {
        r.releaseAssetEditOutcome = { outcome: 'uncertain', observedTarget: structuredClone(e.observedTarget) };
        r.result = { url: r.operation!.snapshot.releaseAssetEdit.release.html_url, edited: !isDeepStrictEqual(r.operation!.draft, r.operation!.original) };
      }
      if (r.type === 'pr.review-file-comment' && e instanceof FileReviewWriteError) {
        r.fileReviewOutcome = { outcome: 'uncertain', ...(e.observedTarget ? { observedTarget: structuredClone(e.observedTarget) } : {}),
          ...(e.observedComment ? { observedComment: structuredClone(e.observedComment) } : {}) };
        if (e.observedTarget) r.result = { url: e.observedTarget.html_url, edited: !isDeepStrictEqual(r.operation!.draft, r.operation!.original) };
      }
      if (r.type === 'pr.review-start' && e instanceof PendingReviewStartError) {
        r.pendingReviewStart = structuredClone(e.progress);
        if (e.progress.created) r.result = { url: e.progress.created.url, edited: !isDeepStrictEqual(r.operation!.draft, r.operation!.original) };
      }
      if (!r.operation && r.prCreation && e instanceof prCreation.PrCreationError) {
        r.prCreation.progress = structuredClone(e.progress);
        if (e.progress.created) r.result = { url: e.progress.created.url, edited: !isDeepStrictEqual(r.draft, r.original) };
      }
      r.status = 'failed';
      // The agent sees r.error: keep it to one line without daemon paths; the full text goes to the log.
      r.error = !unsaved || e !== unsaved || READS.includes(r.type) ? agentMessage(e)
        : accepted ? 'GitHub accepted this change, but gh-gate could not save the result; do not repeat it'
        : 'gh-gate could not save the progress of this change and stopped; check GitHub before repeating it';
      if (!READS.includes(r.type)) {
        r.writeOutcome = accepted ? 'maybe' : ledger.outcome();
        // For example a read after the write failed: its error alone would say that nothing happened.
        if (r.writeOutcome === 'maybe' && !accepted && !mayHaveApplied(r.error)) r.error += `; ${MAY_BE_PARTLY_MADE}`;
      }
      await saveTerminal(executionFailureLog(r.type, e)).catch((e2) => console.error(`saving ${r.id}:`, e2));
      this.warnWaiting(r);
      publishTerminal!();
    } finally {
      // A run can end before it picks the answer up; nobody else will.
      takePublicAnswer(r.id);
    }
  }
}
