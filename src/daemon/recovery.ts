import * as releaseDeletes from './release-delete.ts';
import * as repoFork from './repo-fork.ts';
// Reconciliation is read-only. Candidates describe ordinary NEW requests, never executable retries.
import { currentFieldValue, sameFieldValue, type IssueFieldValue } from '../shared/issue-fields.ts';
import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import type { RecoveryInspection, RecoveryItem, RecoveryChoice } from '../shared/recovery.ts';
import type { OperationFields } from '../shared/operations.ts';
import { parseMergeMessages, parseStack } from '../shared/stack.ts';
import * as github from './github.ts';
import * as git from './git.ts';
import * as operations from './operations.ts';
import { containsCommit, landedMerge, unmergedLanding } from './stack.ts';
import { inspectStart } from './pending-reviews.ts';
import { isStateRecovery, inspectState, inspectCloseComment } from './state-recovery.ts';
import { inspectCreation, inspectCreationRecoveryChild, inspectStackCreationLayer, stackCreationNotDispatched, pinPrCreationRecoveryMilestone } from './pr-creation-recovery.ts';
import { issueIdentity, pullIdentity, positiveId, samePullBranchRepository } from './github-identity.ts';
import * as repoCreates from './repo-create.ts';
import { branchLookup, repoEditPlan } from '../shared/repo-edit.ts';
import * as projects from './projects.ts';
import { isProject } from '../shared/projects.ts';
import { httpStatus } from '../shared/github-errors.ts';
import type { PrCreationPlan } from '../shared/pr-creation.ts';

export interface Candidate extends RecoveryChoice {
  submission: any;
  retained?: { publication?: { ref: string; sha: string | null }; refs?: { ref: string; sha: string }[] };
  assetIndexes?: number[];
  /** Private identity/commit constraints from this exact reconciliation, never client input. */
  expected?: {
    releaseDelete?: NonNullable<import('../shared/release-delete.ts').DeleteReview['constraint']>;
    issueId?: number; prId?: number; prHead?: string; baseSha?: string; releaseId?: number;
    /** Bound project IDs of the remaining project additions, in request order. */
    projectIds?: string[];
    /** Bound project IDs of the remaining project removals (null when the reviewed entry named none). */
    removeProjectIds?: (string | null)[];
    prRefs?: { head: string; base: string; baseSha: string };
    prCreationRecovery?: NonNullable<GateRequest['prCreationRecovery']>;
    creationPlan?: PrCreationPlan;
    creationPlans?: PrCreationPlan[];
    creationRecovery?: { sourceId: string; plans: PrCreationPlan[] };
    /** A fresh repository creation approval must still see the name as available. */
    repoCreateAvailable?: boolean;
    /** State transitions require the entire freshly prepared snapshot to match inspection. */
    stateRevision?: string;
    /** The project read failed during inspection: preparation records a prepare error for the human. */
    readFailed?: boolean;
    publication?: { old: string | null; next: string | null };
    refs?: { ref: string; sha: string | null }[];
    pulls?: { number: number; sha: string }[];
  };
}
/** `agentRevision` covers the agent's coarse view only: it omits live project values, memberships and bound project IDs. */
export interface Plan { inspection: RecoveryInspection; candidates: Candidate[]; agentRevision: string }

/** Explicit bounded pages; absence alone never establishes creation dispatch history. */
async function stackHeadMatches(repo: string, head: string, repositoryId: number): Promise<any[]> {
  const found: any[] = [], seen = new Set<number>();
  for (let page = 1; page <= 11; page++) {
    const values = await github.api(`repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${repo.split('/')[0]}:${head}`)}&per_page=100&page=${page}`);
    if (!Array.isArray(values) || values.length > 100 || Buffer.byteLength(JSON.stringify(values)) > 512 * 1024) throw new Error('stack PR search is incomplete or oversized');
    for (const pr of values) {
      pullIdentity(pr, repo, pr?.number); positiveId(pr?.id);
      if (seen.has(pr.id) || found.length >= 1000 || pr.head?.ref !== head || pr.head?.repo?.full_name?.toLowerCase() !== repo
        || pr.head.repo.id !== repositoryId || pr.base.repo?.id !== repositoryId) throw new Error('stack PR search identity is ambiguous or changed');
      seen.add(pr.id); found.push(pr);
    }
    if (values.length < 100) return found;
  }
  throw new Error('stack PR search end cannot be proven within the bound');
}

/** Follow daemon-owned stored links in both directions, never caller provenance or keys. */
function recoveryFamily(source: GateRequest, history: GateRequest[]): GateRequest[] {
  const byId = new Map(history.map((request) => [request.id, request]));
  byId.set(source.id, source);
  const neighbors = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    const ids = neighbors.get(from) ?? [];
    ids.push(to);
    neighbors.set(from, ids);
  };
  for (const request of byId.values()) {
    const parent = request.recovery?.sourceId;
    if (typeof parent !== 'string' || !/^[0-9a-f]{12}$/.test(parent)) continue;
    link(request.id, parent);
    link(parent, request.id);
  }
  const seen = new Set([source.id]), queue = [source.id], found: GateRequest[] = [];
  // Every stored edge is indexed/visited at most twice, without recursive ancestry walks.
  // Missing ancestors remain connecting IDs so retained siblings still share decisions.
  for (let i = 0; i < queue.length; i++) {
    for (const id of neighbors.get(queue[i]) ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      queue.push(id);
      const request = byId.get(id);
      if (request) found.push(request);
    }
  }
  return found;
}

/** A layer identity includes its canonical metadata identities and both pinned commits.
 * Human title/body/draft edits are allowed; selectors and resolved objects are not refreshed.
 */
function creationIdentity(plan: PrCreationPlan): unknown {
  const { title, body, draft, ...fields } = plan.fields;
  return { ...plan, fields };
}
function creationEntries(request: GateRequest, head?: string) {
  if (request.type === 'pr.create' && !request.operation) return !head || request.head === head ? [{ head: request.head, entry: request.prCreation }] : [];
  if (request.type !== 'stack.create') return [];
  return (request.operation?.snapshot.branches ?? []).flatMap((branch: any, i: number) => !head || branch.head === head
    ? [{ head: branch.head, entry: request.operation?.prCreations?.[i] }] : []);
}

function creationPinsMatch(request: GateRequest, plan: PrCreationPlan): boolean {
  if (request.repo !== plan.repo) return false;
  if (request.type === 'pr.create' && !request.operation) return request.head === plan.head && request.headSha === plan.headSha && request.baseSha === plan.baseSha;
  const branches = request.operation?.snapshot.branches?.filter((branch: any) => branch.head === plan.head) ?? [];
  return branches.length === 1 && branches[0].ref === `refs/heads/${plan.head}` && branches[0].new_sha === plan.headSha
    && branches[0].base === plan.fields.base && branches[0].base_sha === plan.baseSha;
}

/** Re-evaluate stored family evidence at actual create dispatch, never from a cached inspection.
 * The current attempt's own conservative uncertain checkpoint is deliberately excluded.
 */
export function assertCreationRecoveryDispatch(request: GateRequest, history: GateRequest[], activePlan: PrCreationPlan): void {
  if (!request.recovery && !request.creationRecovery) return;
  const constraint = request.creationRecovery;
  const fail = (detail: string): never => { throw new Error(`creation recovery family changed: ${detail}; inspect the family before preparing another approval`); };
  if (!constraint || !request.recovery || constraint.sourceId !== request.recovery.sourceId || !constraint.plans.length) return fail('missing retained creation lineage');
  const source = history.find(value => value.id === constraint.sourceId);
  if (!source || source.status !== 'failed' || source.repo !== request.repo) return fail('original failed source is unavailable');
  const retained = constraint.plans.find(plan => plan.head === activePlan.head);
  if (!retained || !isDeepStrictEqual(creationIdentity(retained), creationIdentity(activePlan))) return fail('approved layer identities or pinned commits changed');
  const sourceEntry = creationEntries(source, retained.head);
  if (!creationPinsMatch(source, retained) || sourceEntry.length !== 1 || !isDeepStrictEqual(sourceEntry[0].entry?.plan, retained) || !stackCreationNotDispatched(sourceEntry[0].entry)) fail('original layer no longer proves creation was not dispatched');
  const current = creationEntries(request, activePlan.head);
  if (!creationPinsMatch(request, activePlan) || current.length !== 1 || !isDeepStrictEqual(current[0].entry?.plan, activePlan)) fail('active plan is not the saved approval');
  const family = recoveryFamily(request, history);
  if (!family.some(value => value.id === source.id)) fail('original source is outside the retained family');
  for (const relative of family) {
    if (relative.status === 'rejected' || (relative.recovery && executedEditedIntent(relative))) fail('a human recovery decision supersedes this intent');
    for (const attempt of creationEntries(relative, activePlan.head)) {
      if ((attempt.entry && !creationPinsMatch(relative, attempt.entry.plan)) || relative.repo !== request.repo || !isDeepStrictEqual(creationIdentity(attempt.entry?.plan ?? retained), creationIdentity(retained))) fail('related layer identities or pins differ');
      if (attempt.entry?.progress?.created) fail('a related attempt already retains a created PR');
      if (['pending', 'approved'].includes(relative.status)) fail('another related approval is pending or executing');
      if (['failed', 'done'].includes(relative.status) && !stackCreationNotDispatched(attempt.entry)) fail('another related attempt has uncertain dispatch evidence');
    }
  }
}

function executedEditedIntent(request: GateRequest): boolean {
  if (!['approved', 'failed', 'done'].includes(request.status)) return false;
  // Failure (including a daemon restart) can follow a successful partial write and has
  // no result.edited marker. Compare the actual reviewed fields as well as that marker.
  const fields = request.operation ?? request;
  return !!request.result?.edited || !isDeepStrictEqual(fields.original, fields.draft);
}

/** Only failed, previously approved requests qualify. A rejection is never a recovery source. */
/** Number of the issue that an issue.create already created (its create step is done), else null. */
function createdIssueNumber(source: GateRequest): number | null {
  const step = source.operation?.steps?.find((s) => s.label === 'Create issue');
  if (step?.status !== 'done' || typeof step.url !== 'string') return null;
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/([1-9]\d{0,9})$/.exec(step.url);
  return match && `${match[1]}/${match[2]}`.toLowerCase() === source.repo.toLowerCase() ? Number(match[3]) : null;
}

export async function inspect(source: GateRequest, history: GateRequest[], beforeRead: () => Promise<void> = async () => {}): Promise<Plan> {
  if (source.status !== 'failed') throw new Error('only failed requests can be reconciled');
  if (source.type === 'pr.review-start') {
    const privateReview = await inspectStart(source, beforeRead);
    const exact = privateReview.state === 'exact-pending';
    const summaries = {
      'exact-pending': 'The approved private bundle is present at check time. The original failed request remains unchanged; no write is prepared.',
      'pending-differs': 'The complete current private bundle differs from the approved proposal. Inspect both before requesting any separate action.',
      submitted: 'The retained review is no longer private PENDING. Its current state is shown without retrying or attributing another action.',
      'absent-or-inaccessible': 'The retained review is absent or inaccessible. This does not prove deletion or creation failure; no retry is prepared.',
      'unknown-target': 'No single trustworthy created target was retained. Matching reviews cannot establish which attempt created them; no retry is prepared.',
      unavailable: 'Complete retained-review evidence could not be verified. Inspect GitHub before requesting another action.',
    };
    return { candidates: [], agentRevision: privateReview.evidenceRevision, inspection: { sourceId: source.id, revision: privateReview.evidenceRevision, checkedAt: privateReview.checkedAt,
      outcome: exact ? 'complete' : 'blocked', summary: summaries[privateReview.state], privateReview, candidates: [],
      items: [{ key: 'private-review-creation', title: 'Retained private review creation', state: exact ? 'complete' : 'uncertain',
        detail: 'Read-only observation of the exact retained target and complete bundle. The failed source, original proposal and execution history are preserved.',
        ...(privateReview.target ? { url: privateReview.target.url } : {}) }] } };
  }
  const items: RecoveryItem[] = [], candidates: Candidate[] = [];
  const op = source.operation;
  // A follow-up stack merge keeps the approved commit messages of the PRs it still merges.
  const remainingMerge = (pulls: string[]): OperationFields => {
    const kept = parseMergeMessages(op?.draft.messages, op?.draft.pulls).filter((m) => pulls.includes(String(m.pull)));
    return { pulls, ...(kept.length ? { messages: JSON.stringify(kept) } : {}) };
  };
  const f = op?.draft ?? {};
  const root = `repos/${source.repo}`;
  let evidence: unknown = null;
  let supported = true;
  const item = (key: string, title: string, state: RecoveryItem['state'], detail: string, url?: string) => items.push({ key, title, state, detail, ...(url ? { url } : {}) });
  const candidate = (key: string, type: string, title: string, description: string, fields: OperationFields, target = op?.target ?? '') => {
    const c: Candidate = { key, type, title, description, submission: { type, repo: source.repo, target, fields, agent: source.agent } };
    const existing = history.find((r) => r.recovery?.sourceId === source.id && r.recovery.candidateKey === key && ['pending', 'approved'].includes(r.status));
    if (existing) c.existingRequest = { id: existing.id, status: existing.status };
    candidates.push(c); return c;
  };
  const bindCreation = (choice: Candidate, plans: PrCreationPlan[]) => {
    choice.expected!.creationRecovery = { sourceId: source.id, plans: structuredClone(plans) };
    const family = recoveryFamily(source, history);
    const active = family.filter(request => ['pending', 'approved'].includes(request.status) && creationEntries(request).some(entry => plans.some(plan => entry.head === plan.head)));
    if (!active.length) return;
    const same = active.find(request => {
      const entries = creationEntries(request);
      return entries.length === plans.length && plans.every(plan => entries.some(entry => entry.head === plan.head && entry.entry && isDeepStrictEqual(creationIdentity(entry.entry.plan), creationIdentity(plan))));
    });
    if (active.length === 1 && same) choice.existingRequest = { id: same.id, status: same.status };
    else item('creation-inflight', 'Related creation approval', 'blocked', 'Another recovery approval already covers part of these layers. Resolve it before preparing overlapping creation work.');
  };
  if ((source.type === 'pr.create' && !op) || source.prCreationRecovery) {
    const creation = source.prCreationRecovery ? await inspectCreationRecoveryChild(source, beforeRead) : await inspectCreation(source, beforeRead);
    items.push(...creation.items); evidence = creation.evidence; supported = creation.supported;
    if (creation.fields) candidate('metadata', 'pr.edit', 'Review remaining PR associations', 'Adds only verified absent associations to the existing PR. Never creates another PR.', creation.fields, creation.target).expected = {
      ...creation.expected, prCreationRecovery: { sourceId: source.id, plan: source.prCreationRecovery?.plan ?? source.prCreation!.plan, target: source.prCreationRecovery?.target ?? source.prCreation!.progress.created!, issueId: creation.expected!.issueId!, fields: creation.fields } };
  } else if (source.type === 'repo.fork' && op) {
    const fork = await repoFork.inspect(source, beforeRead);
    evidence = { progress: source.repoFork, observation: fork.evidence };
    item('fork', 'Repository fork confirmation', fork.complete ? 'complete' : 'uncertain', fork.detail);
  } else if (source.type === 'repo.create' && op) {
    // GitHub refuses a second repository with the same owner/name, so a fresh approval is
    // offered only when nothing exists there; any existing repository is complete or uncertain.
    await beforeRead();
    const creation = await repoCreates.inspect(source);
    items.push(...creation.items); evidence = creation.evidence;
    if (creation.remaining) candidate('repository', 'repo.create', `Review creating ${source.repo} again`, 'Prepares the same reviewed fields as a fresh approval. Nothing is created without it.', f, '').expected = { repoCreateAvailable: true };
  } else if (source.type === 'repo.edit' && op) {
    // Each setting is compared with the reviewed value and the approved value: only unfinished settings are offered
    // again, and a value that is neither (changed outside this request) blocks the recovery.
    // The requested branch is checked separately: a deleted branch blocks only the default-branch setting.
    const { 'default-branch': requestedBranch, ...rest } = f;
    const live = await operations.snapshot(source.type, source.repo, op.target, rest, beforeRead); evidence = live;
    const reviewed = op.snapshot.repoEdit, now = live.repoEdit, plan = repoEditPlan(op.snapshot, f);
    const remaining: OperationFields = {};
    if (now.repository.id !== reviewed.repository.id) item('repository', 'Repository identity', 'blocked', 'The repository name now belongs to a different repository.');
    else if (now.repository.archived !== false || now.repository.disabled !== false) item('repository', 'Repository state', 'blocked', 'The repository is now archived or disabled; its settings cannot be edited.');
    else {
      const setting = (key: string, title: string, value: string | boolean | null, from: string | boolean | null, to: string | boolean, changes: boolean, requested: unknown) => {
        if (!changes) return;
        if (value === to) item(key, title, 'complete', 'GitHub already has the approved value.');
        else if (value === from) { item(key, title, 'remaining', 'GitHub still has the reviewed value.'); remaining[key] = requested as string | boolean; }
        else item(key, title, 'blocked', 'GitHub has a value that is neither the reviewed nor the approved one. Submit a new request.');
      };
      setting('description', 'Description', now.repository.description ?? '', plan.description.from ?? '', plan.description.to ?? '', plan.description.changes, f.description);
      for (const s of plan.settings) setting(s.key, s.label, now.settings?.[s.key] ?? null, s.from, s.to, s.changes, f[s.key]);
      // A remaining visibility change carries no acknowledgement: the human ticks it again on the fresh request.
      if (remaining['squash-merge-commit-message'] !== undefined) remaining['enable-squash-merge'] = true;
      let branchGone: 'missing' | 'renamed' | 'error' | null = null;
      if (plan.defaultBranch.changes && now.repository.default_branch === plan.defaultBranch.from) {
        await beforeRead();
        const result: { branch?: any; error?: unknown } = {};
        try { result.branch = await github.api(`${root}/branches/${encodeURIComponent(String(requestedBranch))}`); } catch (e) { result.error = e; }
        const outcome = branchLookup(String(requestedBranch), result, httpStatus);
        if (outcome !== 'found') branchGone = outcome;
      }
      // Its own key: this block leaves the description and topic candidates in place (see the blanket rule below).
      if (branchGone) item('default-branch-missing', 'Default branch', 'blocked', branchGone === 'error' ? `Branch ${String(requestedBranch)} could not be read on GitHub. Inspect recovery again.` : `Branch ${String(requestedBranch)} ${branchGone === 'renamed' ? 'was renamed' : 'no longer exists'} on GitHub. Submit a new request for the default branch.`);
      else setting('default-branch', 'Default branch', now.repository.default_branch, plan.defaultBranch.from, plan.defaultBranch.to, plan.defaultBranch.changes, requestedBranch);
      if (plan.topics.changes) {
        const sorted = (list: string[]) => JSON.stringify([...list].sort());
        if (sorted(now.topics) === sorted(plan.topics.to)) item('topics', 'Topics', 'complete', 'GitHub already has the approved topics.');
        else if (sorted(now.topics) === sorted(plan.topics.from)) {
          item('topics', 'Topics', 'remaining', 'GitHub still has the reviewed topics.');
          const add = plan.topics.to.filter((t) => !now.topics.includes(t)), remove = now.topics.filter((t: string) => !plan.topics.to.includes(t));
          if (add.length) remaining['add-topic'] = add;
          if (remove.length) remaining['remove-topic'] = remove;
        } else item('topics', 'Topics', 'blocked', 'Topics changed on GitHub outside this request. Submit a new request.');
      }
    }
    if (Object.keys(remaining).length) {
      // The fresh request is bound to the state inspected here, read with its own (remaining) fields.
      const fresh = await operations.snapshot(source.type, source.repo, op.target, remaining, beforeRead);
      candidate('settings', 'repo.edit', 'Review remaining repository settings', 'Prepares only the settings GitHub does not have yet, as a fresh request requiring human approval.', remaining).expected = { stateRevision: operations.revision(fresh) };
    }
  } else if (source.type === 'release.delete' && op) {
    const deletion = await releaseDeletes.inspect(source, beforeRead);
    items.push(...deletion.items); evidence = { live: deletion.live, progress: op.releaseDelete?.progress };
    if (deletion.constraint) candidate('remaining-deletion', 'release.delete', deletion.constraint.mode === 'tag' ? 'Review original tag deletion only' : 'Review original deletion', 'Only proven undispatched effects on the original IDs/OID. No retargeting or automatic retry.', f).expected = { releaseDelete: deletion.constraint };
  } else if (source.type === 'release.upload' && op?.assets) {
    const live = await operations.snapshot(source.type, source.repo, op.target, f, beforeRead); evidence = live;
    if (op.releaseUpload && (!isDeepStrictEqual(live.repository, op.snapshot.repository) || !isDeepStrictEqual(live.actor, op.snapshot.actor))) item('identity', 'Repository/account identity', 'blocked', 'Repository or acting account changed. Submit a new plan.');
    else if (live.release.id !== op.snapshot.release.id) item('release', 'Release identity', 'blocked', 'The tag now belongs to a different release. Submit a new plan.');
    else {
      const missing: number[] = [];
      op.assets.forEach((a, i) => {
        const found = live.assets.filter((x: any) => x.name === a.name);
        if (!found.length) { missing.push(i); item(`asset-${i}`, a.name, 'remaining', `Upload the retained ${a.size} bytes.`); }
        // The snapshot requires explicit remote label evidence. Legacy retained intent
        // without a label still means empty; explicit remote null and '' mean empty too.
        else if (found.length === 1 && (found[0].label ?? '') !== (a.label ?? '')) item(`asset-${i}`, a.name, 'uncertain', 'A same-name asset exists but its label differs from the reviewed label. Inspect it before replacing anything.');
        else if (found.length === 1 && found[0].size === a.size && found[0].digest === `sha256:${a.sha256}`) item(`asset-${i}`, a.name, 'complete', 'GitHub confirms the exact reviewed SHA-256 digest and label.');
        else item(`asset-${i}`, a.name, 'uncertain', 'A same-name asset exists but its exact bytes cannot be confirmed. Inspect it before replacing anything.');
      });
      if (missing.length) {
        const c = candidate('missing-assets', 'release.upload', 'Upload missing assets', 'Creates a fresh approval containing only absent assets.', {});
        c.assetIndexes = missing; c.expected = { releaseId: live.release.id };
      }
    }
  } else if (op?.publication) {
    const p = op.publication;
    const live = await git.remoteRefSha(source.repo, p.ref); evidence = live;
    if (live === p.sha) item('publication', p.ref, 'complete', 'The remote already has the reviewed result.');
    else if (live !== op.snapshot.old_sha) item('publication', p.ref, 'blocked', 'The remote moved to an unexpected object. Prepare a new publication from current state.');
    else {
      item('publication', p.ref, 'remaining', 'The reviewed change has not reached the remote.');
      const c = candidate('publication', source.type, 'Review the remaining publication', 'Retains the original verified Git objects and prepares a fresh lease and comparison.', f);
      c.submission.headSha = p.sha;
      c.retained = { publication: p };
      c.expected = { publication: { old: live, next: p.sha } };
    }
  } else if (isStateRecovery(source.type)) {
    const live = await operations.snapshot(source.type, source.repo, op!.target, f); evidence = live;
    const state = inspectState(source, live);
    items.push(state.item);
    const comment = inspectCloseComment(source, live.issue?.state === 'closed');
    if (comment) items.push(comment.item);
    if (state.expected && (!comment || comment.fields)) candidate('state', source.type, 'Review remaining state change', 'Prepares the reviewed transition as a fresh request requiring human approval.', comment?.fields ?? f).expected = state.expected;
  } else if (source.type === 'issue.create' && (op?.snapshot.project?.add?.length || op?.snapshot.issueType || op?.snapshot.issueFields) && createdIssueNumber(source) !== null) {
    // The issue exists; only its type, field values and project associations can remain. Never creates another issue.
    const number = createdIssueNumber(source)!;
    let live: Awaited<ReturnType<typeof projects.memberships>> | null = null, issueId: number | undefined, created: any = null;
    try {
      await beforeRead();
      const issue = created = await github.api(`${root}/issues/${number}`);
      issueIdentity(issue, source.repo, number);
      issueId = issue.id;
      live = op.snapshot.project?.add?.length ? await projects.memberships(source.repo, number, beforeRead) : { memberships: [] } as any;
    } catch (e) {
      item('issue', 'Created issue', httpStatus(e) === 404 ? 'blocked' : 'uncertain', httpStatus(e) === 404 ? 'The created issue is no longer readable at its URL.' : 'The created issue could not be read; inspect GitHub before any further action.');
    }
    if (live && issueId !== undefined) {
      evidence = { issue: issueId, memberships: live.memberships.map((m) => ({ project: m.project.id, item: m.item.id })) };
      const missing: string[] = [];
      const missingIds: string[] = [];
      // GitHub drops a type or field value the login may not set; what is still missing becomes an edit of the created issue.
      const metadata: OperationFields = {};
      if (op.snapshot.issueType) {
        const done = created?.type?.name === op.snapshot.issueType.name;
        item('type', `Issue type: ${op.snapshot.issueType.name}`, done ? 'complete' : 'remaining', done ? 'The created issue has this type.' : 'The created issue does not have this type yet.');
        if (!done) metadata.type = op.snapshot.issueType.name;
      }
      if (op.snapshot.issueFields?.set.length) {
        const values = Array.isArray(created?.issue_field_values) ? created.issue_field_values : [];
        const unset = (op.snapshot.issueFields.set as { id: number; name: string; value: IssueFieldValue }[]).filter((c) => !sameFieldValue(currentFieldValue(values.find((v: any) => v?.issue_field_id === c.id)), c.value));
        item('field', 'Set issue fields', unset.length ? 'remaining' : 'complete', unset.length ? `Still needed: ${unset.map((c) => c.name).join(', ')}` : 'The created issue has the requested values.');
        const fieldName = (entry: string) => entry.slice(0, entry.indexOf('=')).trim().toLowerCase();
        if (unset.length) metadata.field = ((f.field as string[] | undefined) ?? []).filter((entry) => unset.some((c) => c.name.toLowerCase() === fieldName(entry)));
      }
      if (Object.keys(metadata).length) candidate('metadata', 'issue.edit', 'Review remaining issue type and fields', 'Sets only the type and field values the created issue does not have yet. Never creates another issue.', metadata, String(number)).expected = { issueId };
      for (const [i, entry] of ((op.snapshot.project?.add ?? []) as any[]).entries()) {
        const title = String(entry.project.title);
        const done = live.memberships.some((m) => m.project.id === entry.project.id);
        item(`project-${i}`, `Add to project: ${title} (${op.snapshot.project.owner?.login} #${entry.project.number})`, done ? 'complete' : 'remaining', done ? 'The issue is already in this project.' : 'The issue is not in this project yet.');
        if (!done) { missing.push(title); missingIds.push(entry.project.id); }
      }
      // Titles are re-resolved at preparation; the candidate is refused if one now names another project.
      if (missing.length) candidate('projects', 'issue.edit', 'Review remaining project associations', 'Adds only the projects the created issue is not in yet. Never creates another issue.', { 'add-project': missing }, String(number)).expected = { issueId, projectIds: missingIds };
    }
  } else if (isProject(source.type) && source.type !== 'project.read') {
    let live: any = null;
    try { live = await operations.snapshot(source.type, source.repo, op!.target, f, beforeRead); }
    catch { live = null; }
    if (live) evidence = live;
    if (!live || live.project.error) {
      // An unreadable project does not fail the inspection. The same change can still be prepared for the
      // human; the preparation records the failure (expected.readFailed) instead of answering the agent with an error.
      item('project', 'GitHub project item', 'blocked', 'The project item could not be checked; inspect GitHub before any further action.');
      candidate('project', source.type, `Review the remaining ${source.type.replace('project.', '')}`, 'Prepares the same reviewed change as a fresh request; the human sees the GitHub check result when preparing.', f).expected = { readFailed: true };
    } else {
      const state = projects.recoveryState(source.type, live);
      const title = String(live.project.project.title);
      if (state === 'complete') item('project', title, 'complete', 'GitHub already has the requested state.');
      else if (state === 'remaining') {
        item('project', title, 'remaining', 'GitHub does not have the requested state yet.');
        candidate('project', source.type, `Review the remaining ${source.type.replace('project.', '')}`, 'Prepares the same reviewed change as a fresh request requiring human approval.', f).expected = { stateRevision: operations.revision(live) };
      } else item('project', title, 'blocked', 'The issue is no longer in this project. Add it with a new request before changing it.');
    }
  } else if (source.type === 'issue.edit' || source.type === 'pr.edit') {
    // A project failure (closed, renamed or read-only project) is reported as a blocked item. The inspection
    // still completes, but any blocked item clears every candidate (global rule below).
    let live: any, projectError: string | null = null;
    // Added labels are compared with the issue's own below. One that is gone from the repository does not
    // stop the inspection; preparing the remaining edit looks it up and refuses it by name.
    const { 'add-label': _labels, ...seen } = f;
    try {
      live = await operations.snapshot(source.type, source.repo, op!.target, seen, beforeRead);
      // A project read that failed comes back as a pending snapshot; its message blocks the project items below.
      if (live.project?.error) projectError = String(live.project.message);
    } catch (error) {
      if (f['add-project'] === undefined && f['remove-project'] === undefined) throw error;
      const { 'add-project': _add, 'remove-project': _remove, ...rest } = seen;
      live = await operations.snapshot(source.type, source.repo, op!.target, rest, beforeRead);
      projectError = (error as Error).message;
    }
    evidence = live;
    const remaining: OperationFields = {};
    const scalar = (key: string, value: unknown, desired: unknown = f[key]) => {
      const done = isDeepStrictEqual(value ?? '', desired ?? '');
      item(key, key, done ? 'complete' : 'remaining', done ? 'GitHub already has the requested value.' : 'The requested value still differs.');
      if (!done) remaining[key] = f[key];
    };
    for (const k of ['title', 'body']) if (f[k] !== undefined) scalar(k, live.issue[k]);
    if (f.base !== undefined) scalar('base', live.pr.base.ref);
    if (f.milestone !== undefined) scalar('milestone', live.issue.milestone?.number, live.milestone.number);
    if (f['remove-milestone']) { item('remove-milestone', 'Remove milestone', live.issue.milestone ? 'remaining' : 'complete', live.issue.milestone ? 'Milestone is still set.' : 'Milestone is already absent.'); if (live.issue.milestone) remaining['remove-milestone'] = true; }
    if (f.type !== undefined) scalar('type', live.issue.type, live.issueType.name);
    if (f['remove-type']) { item('remove-type', 'Remove issue type', live.issue.type ? 'remaining' : 'complete', live.issue.type ? 'Issue type is still set.' : 'Issue type is already absent.'); if (live.issue.type) remaining['remove-type'] = true; }
    if (live.issueFields) {
      // Remaining entries keep the agent's own Name=Value strings for the fields GitHub does not have yet.
      const valueOf = (id: number) => (live.issue.fields as { id: number; value: unknown }[]).find((x) => x.id === id)?.value as IssueFieldValue | null | undefined;
      const fieldName = (entry: string) => entry.slice(0, entry.indexOf('=')).trim().toLowerCase();
      const unset = (live.issueFields.set as { id: number; name: string; value: IssueFieldValue }[]).filter((c) => !sameFieldValue(valueOf(c.id), c.value));
      if (f.field !== undefined) {
        item('field', 'Set issue fields', unset.length ? 'remaining' : 'complete', unset.length ? `Still needed: ${unset.map((c) => c.name).join(', ')}` : 'GitHub already has the requested values.');
        if (unset.length) remaining.field = (f.field as string[]).filter((entry) => unset.some((c) => c.name.toLowerCase() === fieldName(entry)));
      }
      const stillSet = (live.issueFields.clear as { id: number; name: string }[]).filter((c) => valueOf(c.id) != null);
      if (f['clear-field'] !== undefined) {
        item('clear-field', 'Clear issue fields', stillSet.length ? 'remaining' : 'complete', stillSet.length ? `Still set: ${stillSet.map((c) => c.name).join(', ')}` : 'The fields are already empty.');
        if (stillSet.length) remaining['clear-field'] = (f['clear-field'] as string[]).filter((name) => stillSet.some((c) => c.name.toLowerCase() === name.toLowerCase()));
      }
    }
    for (const family of ['label', 'assignee', 'reviewer']) {
      const current = (family === 'reviewer' ? [...(live.pr?.reviewers ?? []), ...(live.pr?.teams ?? []).map((t: string) => `${source.repo.split('/')[0]}/${t}`)] : live.issue[`${family}s`] as string[]).map(operations.nameKey);
      // Match execution before selecting unfinished edits: metadata combines additions
      // then filters removals; reviewer POST also precedes DELETE. Resolve only the
      // aliases that each executor resolves, and compare as GitHub does.
      const resolve = (n: string) => {
        if (family === 'label') return operations.nameKey(n);
        const [login] = operations.logins([n], live.viewer?.login);
        return operations.nameKey(login.includes('/') ? `${source.repo.split('/')[0]}/${login.split('/')[1]}` : login);
      };
      const additions = (f[`add-${family}`] as string[] | undefined) ?? [];
      const removals = new Set(((f[`remove-${family}`] as string[] | undefined) ?? []).map(resolve));
      const desired = new Set([...current, ...additions.map(resolve)].filter((n) => !removals.has(n)));
      for (const direction of ['add', 'remove']) {
        const key = `${direction}-${family}`;
        const names = f[key] as string[] | undefined; if (!names?.length) continue;
        const needed = names.filter((n) => direction === 'add'
          ? desired.has(resolve(n)) && !current.includes(resolve(n))
          : !desired.has(resolve(n)) && current.includes(resolve(n)));
        if (family === 'reviewer' && direction === 'add' && needed.length) {
          item(key, 'Request reviews', 'uncertain', 'Absent review requests might already have been fulfilled. Check submitted reviews and prepare a separate request if needed.');
        } else {
          item(key, key, needed.length ? 'remaining' : 'complete', needed.length ? `Still needed: ${needed.join(', ')}` : 'The requested memberships already match.');
          if (needed.length) remaining[key] = needed;
        }
      }
    }
    // Project additions match by project ID against the reviewed snapshot; removals stay with the metadata candidate.
    const missingAdds: string[] = [], missingAddIds: string[] = [], presentRemoves: string[] = [];
    let projectBlocked = projectError !== null;
    if (projectError !== null) item('projects', 'Project associations', 'blocked', `Project associations could not be checked: ${projectError}`);
    const addTitles = (f['add-project'] as string[] | undefined) ?? [];
    const reviewedAdds = (op!.snapshot.project?.add ?? []) as any[];
    ((live.project?.add ?? []) as any[]).forEach((entry, i) => {
      const reviewed = reviewedAdds[i];
      const shown = (reviewed ?? entry).project;
      const label = `Add to project: ${String(shown.title)} (${op!.snapshot.project?.owner?.login} #${shown.number})`;
      if (!reviewed || reviewed.project?.id !== entry.project.id) {
        projectBlocked = true;
        item(`add-project:${i}`, label, 'blocked', 'A project title now names a different project than the one reviewed. Inspect the recovery again.');
        return;
      }
      const done = entry.member === true;
      item(`add-project:${i}`, label, done ? 'complete' : 'remaining', done ? 'The issue is already in this project.' : 'The issue is not in this project yet.');
      if (!done) { missingAdds.push(addTitles[i]!); missingAddIds.push(entry.project.id); }
    });
    // Removals are bound like adds: the reviewed project ID must match the live entry at the same index,
    // and the issue's current memberships decide whether the reviewed project is still there at all.
    const reviewedRemoves = (op!.snapshot.project?.remove ?? []) as any[];
    const memberIds = new Set(((live.project?.display?.memberships ?? []) as any[]).map((m) => m.project.id));
    const presentRemoveIds: (string | null)[] = [];
    ((live.project?.remove ?? []) as any[]).forEach((entry, i) => {
      const reviewed = reviewedRemoves[i];
      const reviewedId: string | null = reviewed?.project?.id ?? null;
      const liveId: string | null = entry.project?.id ?? null;
      const shown = reviewed?.project ?? entry.project;
      const title = String(reviewed?.title ?? entry.title);
      const label = shown ? `Remove from project: ${title} (${op!.snapshot.project?.owner?.login} #${shown.number})` : `Remove from project: ${title}`;
      if (reviewedId === null) {
        if (liveId !== null) { projectBlocked = true; item(`remove-project:${i}`, label, 'blocked', 'A project title now names a project the issue is in, but none was reviewed for removal. Inspect the recovery again.'); return; }
        item(`remove-project:${i}`, label, 'complete', 'The issue is already out of this project.');
        return;
      }
      if (liveId === reviewedId) {
        item(`remove-project:${i}`, label, 'remaining', 'The issue is still in this project.');
        presentRemoveIds.push(reviewedId); presentRemoves.push(title);
        return;
      }
      projectBlocked = true;
      if (memberIds.has(reviewedId)) item(`remove-project:${i}`, label, 'blocked', 'The reviewed project was renamed or its title now names another project. Inspect the recovery again.');
      else if (liveId !== null) item(`remove-project:${i}`, label, 'blocked', 'A project title now names a different project than the one reviewed. Inspect the recovery again.');
      else item(`remove-project:${i}`, label, 'complete', 'The issue is already out of this project.');
    });
    if (presentRemoves.length) remaining['remove-project'] = presentRemoves;
    // Any blocked project item clears every candidate (global rule below), so no removal is replayed by title.
    if (missingAdds.length && !projectBlocked) candidate('projects', 'issue.edit', 'Review remaining project associations', 'Adds only the projects the issue is not in yet.', { 'add-project': missingAdds }, op!.target).expected = { issueId: live.issue.id, projectIds: missingAddIds };
    if (source.type === 'pr.edit' && (live.pr.head.sha !== op!.snapshot.pr.head.sha || live.pr.state !== 'open')) item('pr-code', 'Reviewed PR code', 'blocked', 'PR head or open state changed. Prepare a new edit against the current code.');
    if (Object.keys(remaining).length) candidate('metadata', source.type, 'Review remaining edits', 'Keeps current unrelated labels and assignees; includes only unfinished fields.', remaining).expected = { issueId: live.issue.id, ...(live.pr ? { prId: live.pr.id, prHead: live.pr.head.sha } : {}), ...(presentRemoves.length ? { removeProjectIds: presentRemoveIds } : {}) };
  } else if (source.type === 'stack.create' || source.type === 'stack.sync') {
    const plan = parseStack(String(f.plan), source.type === 'stack.sync');
    const observed: any[] = [];
    const rootSha = await git.remoteBranchSha(source.repo, plan.base);
    const lineage = recoveryFamily(source, history);
    evidence = { branches: observed, rootSha };
    if (rootSha !== op!.snapshot.base_sha) item('stack-base', 'Reviewed stack base', 'blocked', 'The root base moved from its reviewed commit; submit a fresh plan.');
    let needsPush = false, existingCount = 0, unsafeCreation = false;
    for (let i = 0; i < plan.branches.length; i++) {
      const layer = plan.branches[i], pinned = op!.snapshot.branches[i];
      const sha = await git.remoteRefSha(source.repo, pinned.ref);
      const observation: any = { sha }; observed.push(observation);
      if (sha !== pinned.new_sha && sha !== pinned.old_sha) item(`ref-${i}`, layer.head, 'blocked', 'Branch moved outside the reviewed publication.');
      else { const done = sha === pinned.new_sha; needsPush ||= !done; item(`ref-${i}`, layer.head, done ? 'complete' : 'remaining', done ? 'Reviewed commit is published.' : 'Reviewed commit still needs publication.'); }
      if (source.type === 'stack.create' || op!.prCreations?.[i]) {
        const outcomes = [{ id: source.id, entry: op!.prCreations?.[i] }];
        for (const request of lineage.filter((request) => ['approved', 'failed', 'done'].includes(request.status))) {
          if (request.type === 'pr.create' && request.head === layer.head) outcomes.push({ id: request.id, entry: request.prCreation });
          if (request.type === 'stack.create') {
            const at = request.operation?.snapshot.branches?.findIndex((branch: any) => branch.head === layer.head) ?? -1;
            if (at >= 0) outcomes.push({ id: request.id, entry: request.operation?.prCreations?.[at] });
          }
        }
        observation.lineage = outcomes;
        const known = outcomes.filter((outcome) => outcome.entry?.progress?.created);
        if (known.some((outcome) => !isDeepStrictEqual(outcome.entry!.progress.created, known[0].entry!.progress.created))) { unsafeCreation = true; item(`pr-${i}-lineage`, layer.title, 'blocked', 'Stored recovery targets conflict. Inspect every retained PR before another write.'); continue; }
        const ambiguousDispatch = outcomes.some((outcome) => !outcome.entry?.progress?.created && !stackCreationNotDispatched(outcome.entry));
        if (ambiguousDispatch) {
          unsafeCreation = true; item(`pr-${i}-lineage`, layer.title, 'uncertain', 'A related creation attempt has missing or uncertain durable dispatch evidence. Earlier undispatched checkpoints cannot reset that outcome.');
        }
        const creation = await inspectStackCreationLayer(source, i, known[0]?.entry); observation.creation = creation.evidence;
        items.push(...creation.items.map((entry) => ({ ...entry, key: `pr-${i}-${entry.key}`, title: `${layer.head}: ${entry.title}` })));
        if (creation.retainedTarget) existingCount++;
        if (creation.items.some((entry) => ['blocked', 'uncertain'].includes(entry.state))) unsafeCreation = true;
        if (creation.retainedTarget || !creation.notDispatched || ambiguousDispatch) continue;
        if (source.type !== 'stack.create') { unsafeCreation = true; item(`pr-${i}`, layer.title, 'uncertain', 'A numbered sync layer cannot become a new PR creation. Inspect its original target.'); continue; }
        let matches: any[];
        try { matches = await stackHeadMatches(source.repo, layer.head, op!.prCreations![i].plan.repositoryId); observation.prs = matches; }
        catch { unsafeCreation = true; item(`pr-${i}`, layer.title, 'uncertain', 'A complete canonical head search could not be established. No creation or stack-publication candidate is safe.'); continue; }
        if (matches.length) {
          unsafeCreation = true; existingCount += matches.length;
          item(`pr-${i}`, layer.title, 'uncertain', 'A PR already exists for an undispatched layer. Inspect the existing PR; recovery will neither attribute it to this request nor create another.', matches.length === 1 ? matches[0].html_url : undefined);
          continue;
        }
        item(`pr-${i}`, layer.title, 'remaining', 'Durable checkpoints prove creation was not dispatched, and no current matching PR was found.');
        const savedPlan = op!.prCreations![i].plan;
        const c = candidate(`pr-${i}`, 'pr.create', `Create PR for ${layer.head}`, 'Prepares only proven-undispatched work as a fresh human approval.', {});
        c.submission = { type: 'pr.create', repo: source.repo, head: layer.head, headSha: pinned.new_sha, fields: structuredClone(savedPlan.fields), agent: source.agent };
        c.expected = { prHead: pinned.new_sha, baseSha: savedPlan.baseSha, creationPlan: savedPlan };
        bindCreation(c, [savedPlan]);
        continue;
      }
      let prs: any[];
      try { prs = [await github.api(`${root}/pulls/${layer.number}`)]; pullIdentity(prs[0], source.repo, layer.number!); }
      catch { item(`pr-${i}`, layer.title, 'blocked', 'The original numbered stack PR is unavailable or no longer canonical.', pinned.pr?.pr?.html_url); continue; }
      observation.prs = prs;
      if (prs[0].id !== pinned.pr?.pr?.id) { item(`pr-${i}`, layer.title, 'blocked', 'The original numbered stack PR identity changed.', pinned.pr?.pr?.html_url); continue; }
      existingCount++;
      const p = prs[0];
      if (p.state !== 'open' || !samePullBranchRepository(p, source.repo) || p.head.sha !== sha || p.head.ref !== layer.head || p.draft !== layer.draft) { item(`pr-${i}`, layer.title, 'blocked', 'Existing PR code, repository, state or draft status differs from the reviewed layer.'); continue; }
      const edits: OperationFields = {};
      for (const k of ['title', 'body']) if ((p[k] ?? '') !== layer[k]) edits[k] = layer[k];
      if (p.base.ref !== pinned.base) edits.base = pinned.base;
      if (Object.keys(edits).length) {
        item(`pr-${i}`, layer.title, 'remaining', 'Only differing PR metadata needs an update.'); candidate(`edit-${i}`, 'pr.edit', `Update PR #${p.number}`, 'Prepares only differing fields with a fresh code comparison.', edits, String(p.number)).expected = { prId: p.id, prHead: p.head.sha };
      } else item(`pr-${i}`, layer.title, 'complete', 'The existing PR exactly matches this layer.', p.html_url);
    }
    if (needsPush) {
      candidates.length = 0;
      if (unsafeCreation) item('uncertain-publication', 'Uncertain stack creation', 'blocked', 'Publication cannot reset uncertain or missing per-layer creation evidence. Inspect the original outcomes manually.');
      else if (source.type === 'stack.create' && existingCount) item('partial-publication', 'Partially created stack', 'blocked', 'Some PRs exist while reviewed branches are missing. Prepare a fresh stack sync plan.');
      else {
        const c = candidate('stack-publication', source.type, 'Review remaining stack work', 'Uses retained verified commits; already matching refs and metadata are skipped.', f);
        c.retained = { refs: op!.stack!.refs };
        c.expected = { baseSha: rootSha!, refs: observed.map((entry, i) => ({ ref: op!.stack!.refs[i].ref, sha: entry.sha })), ...(source.type === 'stack.create' ? { creationPlans: op!.prCreations!.map((entry) => entry.plan) } : {}) };
        if (source.type === 'stack.create') bindCreation(c, c.expected.creationPlans!);
      }
    }
  } else if (source.type === 'stack.merge' && op!.snapshot.native) {
    // GitHub merges its own stacks all or nothing, as one merge commit of the top head.
    const originals = op!.snapshot.pulls, native = op!.snapshot.native, top = originals.at(-1).pr;
    // A dispatched merge GitHub has not finished may still land. Ask GitHub for its result before
    // reading the PRs, so the PR reads are at least as new as its answer.
    let pending: string | null = null, reportedMerged = false;
    if (op!.asyncMerge?.uuid) {
      try {
        const status = (await github.api(`${root}/pulls/${op!.asyncMerge.pull}/merge-async/${encodeURIComponent(op!.asyncMerge.uuid)}`))?.status;
        if (status !== 'merged' && status !== 'failed') pending = String(status ?? 'unknown');
        // GitHub reports the merge done: PR reads that still show it open are lagging, not a reason to merge again.
        else if (status === 'merged') reportedMerged = true;
      } catch (e) { if (httpStatus(e) !== 404) pending = 'unknown'; }
    }
    const live: any[] = [];
    for (const original of originals) live.push(await github.api(`${root}/pulls/${original.pr.number}`));
    const base = await git.remoteBranchSha(source.repo, op!.snapshot.base);
    evidence = { pulls: live, base, ...(pending ? { asyncMerge: pending } : {}) };
    const sha = live.at(-1)?.merge_commit_sha;
    const merged = live.map((p, i) => p?.merged === true && p.id === originals[i].pr.id);
    const sameRepositories = live.every(p => samePullBranchRepository(p, source.repo));
    const reviewedHeads = live.every((p, i) => p?.head?.sha === originals[i].pr.head.sha && (!merged[i] || p.merge_commit_sha === sha));
    const unanswered = op!.asyncMerge !== undefined && !op!.asyncMerge.uuid && !merged.some(Boolean);
    if (!pending && reportedMerged && !merged.every(Boolean)) pending = 'merged on GitHub, but the PRs do not show it yet';
    if (unanswered) {
      live.forEach((p, i) => item(`pr-${i}`, `PR #${originals[i].pr.number}`, 'uncertain', 'gh-gate sent the stack merge, but GitHub\'s answer did not arrive, so it may still merge these PRs. Look at them on GitHub. If they stay open, submit a new stack merge.', p.html_url));
    } else if (pending) {
      live.forEach((p, i) => item(`pr-${i}`, `PR #${originals[i].pr.number}`, 'uncertain', `GitHub's stack merge request ${op!.asyncMerge!.uuid} is ${pending}; it may still merge these PRs. Inspect recovery again later.`, p.html_url));
    } else if (!sameRepositories) {
      item('stack-repositories', 'Stack repositories', 'blocked', 'The head repository of a stack PR changed or is unavailable. Cross-repository stacks are unsupported.');
    } else if (merged.every(Boolean) && reviewedHeads) {
      let reviewed = true;
      try { await landedMerge(github.api, source.repo, live.at(-1).merge_commit_sha, [op!.snapshot.base_sha, top.head.sha], native.tree, originals.length - 1); } catch { reviewed = false; }
      live.forEach((p, i) => item(`pr-${i}`, `PR #${originals[i].pr.number}`, reviewed ? 'complete' : 'uncertain', reviewed ? 'GitHub confirms the reviewed stack merge.' : 'GitHub merged this PR, but the stack merge commit is not the reviewed merge or could not be verified. Inspect GitHub.', p.html_url));
    } else if (merged.some(Boolean)) {
      live.forEach((p, i) => item(`pr-${i}`, `PR #${originals[i].pr.number}`, 'uncertain', merged[i] ? 'GitHub merged this PR, but not the whole requested stack. Inspect GitHub.' : 'GitHub has not merged this PR, although part of the requested stack merged. Inspect GitHub.', p.html_url));
    } else {
      let ready = true;
      live.forEach((p, i) => {
        const old = originals[i].pr;
        if (p.state !== 'open' || p.head.sha !== old.head.sha || p.draft) { ready = false; item(`pr-${i}`, `PR #${old.number}`, 'blocked', 'This PR closed or its reviewed code or draft status changed.', p.html_url); }
        else item(`pr-${i}`, `PR #${old.number}`, 'remaining', 'GitHub has not merged this PR.', p.html_url);
      });
      if (ready && base) candidate('merge-suffix', 'stack.merge', 'Review the stack merge again', 'GitHub merged none of these PRs; a new review prepares the same GitHub stack merge.', remainingMerge(live.map((p) => String(p.number)))).expected = { baseSha: base!, pulls: live.map((p) => ({ number: p.number, sha: p.head.sha })) };
    }
  } else if (source.type === 'stack.merge') {
    const originals = op!.snapshot.pulls;
    const live: any[] = []; evidence = live;
    let prefix = 0, seenOpen = false, expectedBase = op!.snapshot.base_sha;
    const base = await git.remoteBranchSha(source.repo, op!.snapshot.base);
    for (let i = 0; i < originals.length; i++) {
      const old = originals[i].pr;
      const p = await github.api(`${root}/pulls/${old.number}`); live.push(p);
      if (!samePullBranchRepository(p, source.repo) || p.head.sha !== old.head.sha || p.draft) item(`pr-${i}`, `PR #${old.number}`, 'blocked', 'Reviewed code, repository or draft status changed.');
      else if (p.merged) {
        if (seenOpen || p.base.ref !== op!.snapshot.base || !/^[0-9a-f]{40}$/.test(p.merge_commit_sha ?? '')) item(`pr-${i}`, `PR #${old.number}`, 'blocked', 'Merged PRs are not a verifiable bottom-to-top prefix.');
        else {
          // Requests that recorded simulated merge trees also require the landed merge commit to be
          // exactly the reviewed merge; otherwise later layers would continue on unreviewed content.
          let reviewed = true;
          if (Array.isArray(op!.snapshot.merges)) {
            try { await landedMerge(github.api, source.repo, p.merge_commit_sha, [expectedBase, old.head.sha], op!.snapshot.merges[i]?.tree, i); }
            catch { reviewed = false; }
          }
          if (!reviewed) { seenOpen = true; item(`pr-${i}`, `PR #${old.number}`, 'uncertain', 'GitHub merged this PR, but its merge commit is not the reviewed merge (parents or tree differ) or could not be verified. Inspect GitHub before preparing any further merges.', p.html_url); }
          else { prefix++; expectedBase = p.merge_commit_sha; item(`pr-${i}`, `PR #${old.number}`, 'complete', 'GitHub confirms the reviewed head was merged.', p.html_url); }
        }
      } else {
        // GitHub may not flip merged for a landed merge (the merge request failed after it landed).
        // Only a verifiable merge commit on the base branch completes the layer; a contained head
        // without one is uncertain, and only a base that lacks the head leaves the layer remaining.
        const landing = await unmergedLanding(github.api, source.repo, base, old.head.sha, seenOpen ? undefined : expectedBase, Array.isArray(op!.snapshot.merges) ? op!.snapshot.merges[i]?.tree : undefined, i);
        if (landing.state === 'complete') { prefix++; expectedBase = landing.sha!; item(`pr-${i}`, `PR #${old.number}`, 'complete', 'The base branch holds the reviewed merge commit, although GitHub has not marked this PR merged.', p.html_url); }
        else if (landing.state === 'uncertain') { seenOpen = true; item(`pr-${i}`, `PR #${old.number}`, 'uncertain', 'The reviewed head is in the base branch, but no verifiable merge commit of it was found. Inspect GitHub before preparing any further merges.', p.html_url); }
        else if (p.state !== 'open') item(`pr-${i}`, `PR #${old.number}`, 'blocked', 'This PR was closed without merging.');
        else { seenOpen = true; item(`pr-${i}`, `PR #${old.number}`, 'remaining', 'This reviewed head still needs merging.'); }
      }
    }
    evidence = { pulls: live, base };
    if (prefix < live.length && base !== expectedBase) item('merge-base', 'Stack base', 'blocked', 'The root branch moved beyond the verified merged prefix. Prepare a new stack merge plan.');
    // The next layer becomes the bottom of the remaining merges, where no request checks containment: it must still build on the merged layer below it.
    if (prefix && prefix < live.length) {
      const below = originals[prefix - 1].pr, next = originals[prefix].pr;
      let contained: boolean | null;
      try { contained = await containsCommit(github.api, source.repo, below.head.sha, next.head.sha); } catch { contained = null; }
      if (contained === null) item('containment', 'Stack layers', 'uncertain', `GitHub could not confirm that PR #${next.number}'s head contains the merged head of PR #${below.number}. Inspect recovery again later.`);
      else if (!contained) item('containment', 'Stack layers', 'blocked', `PR #${next.number}'s head does not contain the merged head of PR #${below.number}, the layer below it. Prepare a new plan.`);
    }
    if (prefix < live.length) {
      const first = live[prefix];
      if (first.base.ref !== op!.snapshot.base) {
        const expectedPrevious = prefix ? originals[prefix - 1].pr.head.ref : op!.snapshot.base;
        if (first.base.ref !== expectedPrevious) item('retarget', 'Next PR base', 'blocked', 'Next PR targets an unexpected branch.');
        else candidate('retarget', 'pr.edit', `Retarget PR #${first.number} first`, 'Approve this base change, then inspect recovery again to prepare the remaining merges.', { base: op!.snapshot.base }, String(first.number)).expected = { prId: first.id, prHead: first.head.sha, baseSha: base! };
      } else candidate('merge-suffix', 'stack.merge', 'Review remaining ordered merges', 'Includes only PRs GitHub confirms are still open and unmerged.', remainingMerge(live.slice(prefix).map((p) => String(p.number)))).expected = { baseSha: base!, pulls: live.slice(prefix).map((p) => ({ number: p.number, sha: p.head.sha })) };
    }
  } else {
    supported = false;
    item('unsupported', 'Outcome needs inspection', 'uncertain', 'Automatic recovery is unavailable for this operation. Check GitHub before preparing a separate request; a timeout does not prove a write failed.');
  }
  // Candidate keys change as recovery progresses (publication -> metadata, retarget -> merge).
  // Decisions on siblings also supersede this source's intent: recovering an earlier failed
  // sibling must not bypass them. Verified completion stays visible without preparing a write.
  if (candidates.length) {
    const family = recoveryFamily(source, history);
    const edited = family.find((r) => r.recovery && executedEditedIntent(r));
    if (family.some((r) => r.status === 'rejected')) item('recovery-decision', 'Recovery decision', 'blocked', 'A human rejected a recovery step in the recovery family of this failed request. Address that decision in a new plan before preparing any further recovery.');
    else if (edited) item('recovery-decision', 'Recovery decision', 'blocked', `A human ${edited.status === 'done' ? 'completed' : 'approved'} an edited version of a recovery step in the recovery family of this failed request. It may already have changed GitHub, even if execution failed. Submit a new plan before preparing any further recovery; the original intent cannot be restored automatically.`);
  }
  const blockingItems = items.filter((i) => i.state === 'blocked' || i.state === 'uncertain');
  // Only an unreadable project item keeps its re-preparation offered (see readFailed above).
  const projectReadFailed = candidates.some((c) => c.expected?.readFailed) && blockingItems.every((i) => i.key === 'project');
  const blocked = blockingItems.length > 0;
  // A deleted requested default branch blocks only that setting; the other settings do not depend on it.
  const repoEditBranchOnly = source.type === 'repo.edit' && blockingItems.every((i) => i.key === 'default-branch-missing');
  if (blocked && !projectReadFailed && !repoEditBranchOnly) candidates.length = 0;
  const outcome = !supported ? 'unsupported' : blocked ? 'blocked' : candidates.length ? 'remaining' : 'complete';
  const sourceView = { id: source.id, type: source.type, draft: op?.draft ?? source.draft, prCreation: source.prCreation, prCreations: op?.prCreations, snapshot: op?.snapshot, publication: op?.publication, stack: op?.stack, assets: op?.assets };
  const revision = operations.revision({ source: sourceView, evidence, candidates });
  // Repository settings evidence is the human's read; the agent revision keeps only the item states.
  const agentEvidence = source.type === 'repo.edit' ? { items: items.map((i) => [i.key, i.state]) } : withoutProjectEvidence(evidence);
  const agentRevision = operations.revision({ source: sourceView, evidence: agentEvidence, candidates: candidates.map(({ submission, retained, assetIndexes, expected, ...choice }) => choice) });
  return { candidates, agentRevision, inspection: { sourceId: source.id, revision, checkedAt: new Date().toISOString(), outcome,
    summary: outcome === 'complete' ? 'GitHub already has every verified result. No new write is needed.' : outcome === 'remaining' ? 'Remaining work can be prepared as a new approval.' : 'Resolve the uncertain or changed state before preparing another write.',
    items, candidates: candidates.map(({ submission, retained, assetIndexes, expected, ...choice }) => choice) } };
}

/** Live evidence without project data (values, titles, memberships, bound IDs): the agent's revision must not depend on it. */
function withoutProjectEvidence(evidence: unknown): unknown {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return evidence;
  const { project: _project, memberships: _memberships, ...rest } = evidence as Record<string, unknown>;
  return rest;
}

/** Items whose titles, numbers, values or raw errors come from the human's project read. */
const PROJECT_ITEM_KEY = /^(project|projects|project-\d+|add-project:\d+|remove-project:\d+)$/;

/**
 * The agent's view of an inspection: project items keep their key and state, and lose every project
 * title, number, value and raw error text (those are shown on the human's recovery page only).
 * Candidate keys, types and the revision are unchanged, so `gh-gate recover --prepare` still works.
 */
export function agentInspection(inspection: RecoveryInspection): RecoveryInspection {
  return {
    ...inspection,
    items: inspection.items.map((item) => PROJECT_ITEM_KEY.test(item.key)
      ? { key: item.key, title: 'GitHub project association', state: item.state, detail: 'Project details are shown only to the human reviewer.' }
      : item),
  };
}

/** A fresh normal snapshot must still describe the identities and commits just inspected. */
export async function assertPrepared(choice: Candidate, prepared: GateRequest, beforeRead?: () => Promise<void>): Promise<void> {
  const expected = choice.expected;
  if (!expected) throw new Error('recovery candidate has no inspected constraints');
  const before = prepared.operation?.snapshot;
  const require = (matches: boolean) => { if (!matches) throw new Error('GitHub changed during recovery preparation; inspect the updated outcome before preparing again'); };
  if (expected.releaseDelete) require(isDeepStrictEqual(prepared.operation?.releaseDelete?.constraint, expected.releaseDelete) && isDeepStrictEqual(before, expected.releaseDelete.snapshot));
  if (expected.issueId !== undefined) require(before?.issue?.id === expected.issueId);
  if (expected.projectIds !== undefined && !isDeepStrictEqual((before?.project?.add ?? []).map((entry: any) => entry.project?.id), expected.projectIds)) {
    throw new Error('a project title now names a different project than the one reviewed; inspect the recovery again before preparing');
  }
  if (expected.removeProjectIds !== undefined && !isDeepStrictEqual((before?.project?.remove ?? []).map((entry: any) => entry.project?.id ?? null), expected.removeProjectIds)) {
    throw new Error('a project title now names a different project than the one reviewed; inspect the recovery again before preparing');
  }
  if (expected.prId !== undefined) require(before?.pr?.id === expected.prId);
  if (expected.prHead !== undefined) require((before?.pr?.head?.sha ?? prepared.headSha) === expected.prHead);
  if (expected.prRefs) require(before?.pr?.head?.ref === expected.prRefs.head && before?.pr?.base?.ref === expected.prRefs.base && before?.pr?.base?.sha === expected.prRefs.baseSha);
  if (expected.readFailed) {
    // The reviewed project state was never read, so nothing can be compared: the verification fails and blocks approval.
    throw new Error('GitHub project state could not be checked during recovery; use Cancel request, then inspect recovery again');
  }
  if (expected.stateRevision !== undefined) require(operations.revision(before) === expected.stateRevision);
  if (expected.repoCreateAvailable) require(before?.repoCreate?.available === true && prepared.repo === choice.submission.repo);
  if (expected.releaseId !== undefined) require(before?.release?.id === expected.releaseId);
  if (expected.baseSha !== undefined) require((before?.next_base?.sha ?? before?.base_sha ?? prepared.baseSha) === expected.baseSha);
  if (expected.publication) require(before?.old_sha === expected.publication.old && before?.new_sha === expected.publication.next);
  if (expected.refs) require(isDeepStrictEqual(before?.branches?.map((b: any) => ({ ref: b.ref, sha: b.old_sha })), expected.refs));
  if (expected.pulls) require(isDeepStrictEqual(before?.pulls?.map((p: any) => ({ number: p.pr.number, sha: p.pr.head.sha })), expected.pulls));
  if (expected.creationPlan) require(isDeepStrictEqual(prepared.prCreation?.plan, expected.creationPlan));
  if (expected.creationPlans) require(isDeepStrictEqual(before?.branches?.map((entry: any) => entry.creationPlan), expected.creationPlans));
  if (expected.creationRecovery) prepared.creationRecovery = structuredClone(expected.creationRecovery);
  if (expected.prCreationRecovery) {
    const constraint = expected.prCreationRecovery;
    prepared.prCreationRecovery = structuredClone(constraint);
    await pinPrCreationRecoveryMilestone(prepared, before!, undefined, beforeRead);
    if (constraint.fields.milestone !== undefined) require(before?.milestone?.number === constraint.plan.milestone?.number && before?.milestone?.title === constraint.plan.milestone?.title);
    prepared.operation!.revision = operations.revision(before, { ignoreMergeability: operations.ignoresMergeability(prepared.type) });
  }
}
