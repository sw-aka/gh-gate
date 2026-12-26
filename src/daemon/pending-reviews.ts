// Fixed REST routes. Each action is a separate human approval; never replay writes.
import { HIDDEN_CHARACTERS_RE, httpStatus } from '../shared/github-errors.ts';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { PENDING_REVIEW_BODY_LIMIT, PENDING_REVIEW_EVENTS, validatePendingReviewOperation, type PendingReviewFields } from '../shared/pending-reviews.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE, SHA_RE, isRepositoryNotAllowed, isSafeBranch } from '../shared/validate.ts';
import { apiIdentity, positiveId, pullIdentity, repositoryIdentity } from './github-identity.ts';
import * as github from './github.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import { enrichPendingReviewAnchors, enrichPublishedReviewAnchors, needsPendingReviewAnchorEvidence } from './pending-review-anchors.ts';
import { parsePendingReviewComments, pendingReviewCommentInput } from '../shared/pending-review-comments.ts';
import type { PendingReviewStartProgress } from '../shared/pending-reviews.ts';
import { armedAutoMerge } from './auto-merge.ts';
import type { PendingReviewStartInspection, PendingReviewInspectionState, PendingReviewInspectionProposal, PendingReviewObservedBundle } from '../shared/pending-review-inspection.ts';
import { assertCreatedPendingReviewComments, immutablePendingReviewEvidence, preparePendingReviewComments, type PendingReviewApi } from './pending-review-comments.ts';
export { withPendingReviewStartContent } from './pending-review-comments.ts';

export interface PendingReviewStartHooks { checkpoint?: (progress: PendingReviewStartProgress) => Promise<void>; beforeRead?: () => Promise<void> }
export class PendingReviewStartError extends Error {
  readonly progress: PendingReviewStartProgress;
  readonly checkpointFailed: boolean;
  /** Sanitized one-line internal cause for the daemon request log only. */
  readonly diagnostic?: string;
  constructor(message: string, progress: PendingReviewStartProgress, checkpointFailed = false, diagnostic?: string) {
    super(message); this.name = 'PendingReviewStartError';
    this.progress = immutablePendingReviewEvidence({ ...progress, error: message });
    this.checkpointFailed = checkpointFailed;
    if (diagnostic) this.diagnostic = diagnostic;
  }
}

const TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})|\b(?:bearer|token)\s+[\x21-\x7e]{8,}/gi;
/** One line, at most 300 characters, no hidden characters or token-like strings. */
export function pendingReviewDiagnostic(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const text = raw.replace(/\s+/g, ' ').replace(HIDDEN_CHARACTERS_RE, '').replace(TOKEN_RE, '[redacted]').replace(/\s+/g, ' ').trim();
  return (text || 'unknown error').slice(0, 300).trim();
}
/** Uncertain non-start outcome: the agent-facing message stays fixed; the cause is daemon-only. */
function uncertainError(message: string, cause: unknown): Error {
  return Object.assign(new Error(message, { cause }), { diagnostic: pendingReviewDiagnostic(cause) });
}

export const PENDING_REVIEW_LIMITS = Object.freeze({ comments: 200, reviews: 500, pageSize: 100, pageBytes: 2 * 1024 * 1024, bundleBytes: 1024 * 1024, hunkBytes: 256 * 1024 });
const states = ['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'];
function bounded(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > max) throw new Error(`invalid or oversized pending review ${label}`);
  return value;
}
function node(value: unknown): string { const v = bounded(value, 'node ID', 512); if (!/^[\x21-\x7e]+$/.test(v)) throw new Error('invalid pending review node ID'); return v; }
function sha(value: unknown): string { if (typeof value !== 'string' || !SHA_RE.test(value)) throw new Error('invalid pending review full commit SHA'); return value; }
function date(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value.replace('Z', '.000Z')) throw new Error('invalid pending review timestamp');
  return value;
}
function user(value: any) {
  positiveId(value?.id);
  const login = bounded(value.login, 'user login', 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*(?:\[bot\])?$/.test(login) || !['User', 'Bot'].includes(value.type)) throw new Error('invalid pending review user identity');
  if (value.url !== undefined && ![`https://api.github.com/users/${login}`, `https://api.github.com/users/${encodeURIComponent(login)}`].includes(value.url)) throw new Error('invalid pending review user canonical identity');
  const bot = value.type === 'Bot' && login.endsWith('[bot]') ? login.slice(0, -5) : null;
  if (value.html_url !== undefined && value.html_url !== `https://github.com/${login}` && !(bot && value.html_url === `https://github.com/apps/${bot}`)) throw new Error('invalid pending review user canonical identity');
  return { id: value.id as number, node_id: node(value.node_id), login, type: value.type as string };
}
function web(raw: unknown, repo: string, target: string, hashes: string[]): string {
  if (typeof raw !== 'string') throw new Error('invalid pending review canonical web identity');
  const url = new URL(raw), prefix = `https://github.com/${repo}/pull/${target}`;
  const repoPath = `/${repo}`;
  if (raw !== url.href || url.origin !== 'https://github.com' || url.username || url.password || url.search ||
      url.pathname.slice(0, repoPath.length).toLowerCase() !== repoPath || url.pathname.slice(repoPath.length) !== `/pull/${target}` || !hashes.includes(url.hash)) throw new Error('pending review canonical web identity does not match selected repository and PR');
  return `${prefix}${url.hash}`;
}
function reviewState(value: any, repo: string, target: string, id: string) {
  positiveId(value?.id); if (String(value.id) !== id) throw new Error('pending review canonical ID mismatch');
  apiIdentity(value.pull_request_url, repo, `/pulls/${target}`);
  const html_url = web(value.html_url, repo, target, [`#pullrequestreview-${id}`]);
  if (value.url !== undefined) apiIdentity(value.url, repo, `/pulls/${target}/reviews/${id}`);
  if (!states.includes(value.state)) throw new Error('invalid pending review state');
  if (value._links !== undefined) {
    if (!value._links || typeof value._links !== 'object' || Array.isArray(value._links)) throw new Error('invalid pending review links');
    if (value._links.html !== undefined) web(value._links.html.href, repo, target, [`#pullrequestreview-${id}`]);
    if (value._links.pull_request !== undefined) apiIdentity(value._links.pull_request.href, repo, `/pulls/${target}`);
    if (value._links.self !== undefined) apiIdentity(value._links.self.href, repo, `/pulls/${target}/reviews/${id}`);
  }
  const submitted_at = value.submitted_at == null ? null : date(value.submitted_at);
  if (value.state === 'PENDING' && submitted_at !== null) throw new Error('pending review unexpectedly has a submission timestamp');
  return { id: value.id as number, node_id: node(value.node_id), user: user(value.user), state: value.state as string,
    body: bounded(value.body, 'body', PENDING_REVIEW_BODY_LIMIT), commit_id: value.commit_id === null ? null : sha(value.commit_id),
    submitted_at, created_at: value.created_at == null ? null : date(value.created_at), updated_at: value.updated_at == null ? null : date(value.updated_at),
    html_url, pull_request_url: `https://api.github.com/repos/${repo}/pulls/${target}` };
}
function prState(value: any, repo: string, target: string) {
  pullIdentity(value, repo, Number(target)); apiIdentity(value.url, repo, `/pulls/${target}`); repositoryIdentity(value.base.repo, repo);
  if (!['open', 'closed'].includes(value.state) || typeof value.merged !== 'boolean' || typeof value.draft !== 'boolean' || !isSafeBranch(value.head?.ref) || !isSafeBranch(value.base?.ref)) throw new Error('invalid pending review PR state');
  return { id: value.id as number, node_id: node(value.node_id), number: Number(target), title: bounded(value.title, 'PR title', 4096),
    repository: { id: value.base.repo.id as number, full_name: repo }, user: user(value.user), state: value.state as string, merged: value.merged as boolean, draft: value.draft as boolean,
    head: { sha: sha(value.head.sha), ref: value.head.ref as string }, base: { sha: sha(value.base.sha), ref: value.base.ref as string },
    updated_at: date(value.updated_at), html_url: `https://github.com/${repo}/pull/${target}` };
}
function optionalNumber(value: unknown, label: string, nullable = true): number | null {
  if (value === undefined || nullable && value === null) return null;
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error(`invalid pending comment ${label}`);
  return value as number;
}
function commentState(value: any, repo: string, target: string, review: string) {
  positiveId(value?.id); positiveId(value.pull_request_review_id);
  if (String(value.pull_request_review_id) !== review) throw new Error('pending comment belongs to a different review');
  apiIdentity(value.url, repo, `/pulls/comments/${value.id}`); apiIdentity(value.pull_request_url, repo, `/pulls/${target}`);
  const hashes = [`#discussion_r${value.id}`, `#discussion-diff-${value.id}`], html_url = web(value.html_url, repo, target, hashes);
  if (value._links !== undefined) {
    if (!value._links || typeof value._links !== 'object' || Array.isArray(value._links)) throw new Error('invalid pending comment links');
    if (value._links.self !== undefined) apiIdentity(value._links.self.href, repo, `/pulls/comments/${value.id}`);
    if (value._links.html !== undefined) web(value._links.html.href, repo, target, hashes);
    if (value._links.pull_request !== undefined) apiIdentity(value._links.pull_request.href, repo, `/pulls/${target}`);
  }
  const path = bounded(value.path, 'comment path', 1024);
  if (!path || /[\r\n\x00-\x1f\x7f]/.test(path)) throw new Error('invalid pending comment path');
  for (const key of ['side', 'start_side']) if (value[key] != null && !['LEFT', 'RIGHT'].includes(value[key])) throw new Error('invalid pending comment side');
  if (value.subject_type != null && !['line', 'file'].includes(value.subject_type)) throw new Error('invalid pending comment subject type');
  if (!Object.hasOwn(value, 'position') || !Object.hasOwn(value, 'original_position')) throw new Error('pending comment is missing its legacy anchor context');
  return { id: value.id as number, node_id: node(value.node_id), pull_request_review_id: value.pull_request_review_id as number, user: user(value.user),
    body: bounded(value.body, 'comment body', PENDING_REVIEW_BODY_LIMIT), diff_hunk: bounded(value.diff_hunk, 'comment diff hunk', PENDING_REVIEW_LIMITS.hunkBytes), path,
    commit_id: sha(value.commit_id), original_commit_id: sha(value.original_commit_id),
    position: optionalNumber(value.position, 'position'), original_position: optionalNumber(value.original_position, 'original position'),
    line: optionalNumber(value.line, 'line'), original_line: optionalNumber(value.original_line, 'original line'),
    start_line: optionalNumber(value.start_line, 'start line'), original_start_line: optionalNumber(value.original_start_line, 'original start line'),
    side: value.side ?? null, start_side: value.start_side ?? null, subject_type: value.subject_type ?? null, in_reply_to_id: optionalNumber(value.in_reply_to_id, 'reply ID'),
    created_at: date(value.created_at), updated_at: date(value.updated_at), html_url, url: `https://api.github.com/repos/${repo}/pulls/comments/${value.id}`,
    pull_request_url: `https://api.github.com/repos/${repo}/pulls/${target}` };
}
/** Internal test dependency seam, never an agent-selected API or route. */
function pendingReviewContext(api: PendingReviewApi, attemptedStarts: WeakSet<GateRequest>, inspectionScope = credentialScope(api)) {
  const guardedReads = (beforeRead: () => Promise<void>, client = api): PendingReviewApi => async (path, method = 'GET', data, atDispatch) => {
    await beforeRead();
    const result = await client(path, method, data, async () => { await beforeRead(); await atDispatch?.(); });
    await beforeRead();
    return result;
  };
  async function collection(route: string, maximum: number, readApi: PendingReviewApi = api): Promise<any[]> {
    const result: any[] = [], ids = new Set<number>(), L = PENDING_REVIEW_LIMITS;
    for (let page = 1; page <= maximum / L.pageSize + 1; page++) {
      const raw = await readApi(`${route}?per_page=${L.pageSize}&page=${page}`);
      if (!Array.isArray(raw) || raw.length > L.pageSize || Buffer.byteLength(JSON.stringify(raw)) > L.pageBytes) throw new Error('invalid or oversized pending review collection page');
      if (result.length + raw.length > maximum) throw new Error(`pending review collection incomplete: exceeds ${maximum} entries`);
      for (const item of raw) { positiveId(item?.id); if (ids.has(item.id)) throw new Error('pending review collection contains duplicate IDs'); ids.add(item.id); result.push(item); }
      if (raw.length < L.pageSize) return result;
    }
    throw new Error('pending review collection incomplete: bounded pagination limit');
  }
  async function comments(repo: string, target: string, review: ReturnType<typeof reviewState>, viewer: ReturnType<typeof user>, pr: ReturnType<typeof prState>, beforeRead: () => Promise<void>, client = api) {
    const readApi = guardedReads(beforeRead, client);
    const raw = await collection(`repos/${repo}/pulls/${target}/reviews/${review.id}/comments`, PENDING_REVIEW_LIMITS.comments, readApi);
    let result: any[] = raw.map((value) => commentState(value, repo, target, String(review.id))).sort((a, b) => a.id - b.id);
    if (result.some((comment) => comment.user.id !== viewer.id)) throw new Error('pending review comment ownership could not be established');
    // Some private REST responses genuinely omit modern anchor fields. Resolve
    // those only through complete, canonical GraphQL comment/thread evidence.
    // Explicit nulls remain historical evidence and never trigger inference.
    if (needsPendingReviewAnchorEvidence(raw)) {
      const enrich = review.state === 'PENDING' ? enrichPendingReviewAnchors : enrichPublishedReviewAnchors;
      result = await enrich(client, { repo, target, pr, review, viewer }, result, raw, beforeRead);
    }
    if (Buffer.byteLength(JSON.stringify(result)) > PENDING_REVIEW_LIMITS.bundleBytes) throw new Error('complete pending review comment bundle exceeds 1 MiB');
    return result;
  }
  async function read(type: string, repo: string, target: string, f: PendingReviewFields, beforeRead: () => Promise<void>) {
    const readApi = guardedReads(beforeRead);
    const viewer = user(await readApi('user')), rawPr = await readApi(`repos/${repo}/pulls/${target}`);
    // An approval can be what an armed auto-merge waits for.
    const pr = { ...prState(rawPr, repo, target), ...(type === 'pr.review-submit' ? armedAutoMerge(rawPr) : {}) };
    if (type === 'pr.review-start') {
      const list = await collection(`repos/${repo}/pulls/${target}/reviews`, PENDING_REVIEW_LIMITS.reviews, readApi);
      // A null author cannot prove that no viewer-owned draft exists.
      const all = list.map((value) => reviewState(value, repo, target, String(value.id)));
      if (all.some((review) => review.state === 'PENDING' && review.user.id === viewer.id)) throw new Error('an own pending review already exists; submit or discard it through a separate approval');
      const proposed = { body: f.body!, comments: await preparePendingReviewComments(readApi, repo, target, f.comments) };
      return { pr, pendingReview: { kind: 'start', viewer, review: null, comments: [], commit: f.commit, existingPending: [], proposed } };
    }
    const review = reviewState(await readApi(`repos/${repo}/pulls/${target}/reviews/${f.review}`), repo, target, f.review!);
    if (review.state !== 'PENDING' || review.user.id !== viewer.id) throw new Error('selected review must be the credential viewer\'s own PENDING review');
    const bundle = await comments(repo, target, review, viewer, pr, beforeRead);
    return { pr, pendingReview: { kind: type === 'pr.review-submit' ? 'submit' : 'discard', viewer, review, comments: bundle, commit: review.commit_id } };
  }

  /** Full approval evidence; no advisory truncation or silent comment omission. */
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}): Promise<Record<string, any>> {
    const { fields: f } = validatePendingReviewOperation(type, target, fields);
    if (!REPO_RE.test(repo) || repo.length > 255) throw new Error('invalid repository');
    repo = repo.toLowerCase();
    const first = await read(type, repo, target, f, beforeRead), current = await read(type, repo, target, f, beforeRead);
    if (!isDeepStrictEqual(first, current)) throw new Error('pending review, complete comment bundle or PR changed while loading; refresh and review again');
    if (type !== 'pr.review-discard') {
      if (current.pr.state !== 'open' || current.pr.merged) throw new Error('starting or submitting a review requires an open PR');
      if (current.pendingReview.commit !== current.pr.head.sha) throw new Error('reviewed commit is no longer the current PR head; inspect the new code before starting or submitting a review');
    }
    assertReviewDecision(current, f);
    return current;
  }
  /** Save-time decision validation without refreshing a body-only stale snapshot. */
  function assertReviewDecision(saved: Record<string, any>, fields: OperationFields): void {
    if (saved.pendingReview?.kind !== 'submit') return;
    if (!PENDING_REVIEW_EVENTS.includes(fields.event as any)) throw new Error('event must be COMMENT, APPROVE or REQUEST_CHANGES');
    positiveId(saved.pr?.user?.id); positiveId(saved.pendingReview.viewer?.id);
    if (fields.event !== 'COMMENT' && saved.pr.user.id === saved.pendingReview.viewer.id) throw new Error('own pull requests support COMMENT only; approval or requested changes cannot be submitted on your own PR');
  }
  const notFound = (error: unknown): boolean => error instanceof Error && httpStatus(error) === 404;

  /** Passive inspection of a daemon-retained creation target. No search, storage or writes. */
  async function inspectStart(source: GateRequest, beforeRead: () => Promise<void> = async () => {}): Promise<PendingReviewStartInspection> {
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const diagnostics: Record<PendingReviewInspectionState, string> = {
      'exact-pending': 'The retained review is pending and its complete contents match the saved approved proposal. The failed request remains unchanged.',
      'pending-differs': 'The retained review is pending, but its complete contents differ from the saved approved proposal. No action was prepared.',
      submitted: 'The retained review is no longer pending. Its current state is reported without attributing submission to the failed request.',
      'absent-or-inaccessible': 'The retained review was not accessible at its exact route after checking the viewer and pull request. This does not establish deletion or whether creation succeeded.',
      'unknown-target': 'No single consistent retained review target is available. Inspection will not search for or recreate a review.',
      unavailable: 'Complete stable inspection evidence is unavailable. The failed request remains unchanged; no action was prepared.',
    };
    let saved: GateRequest;
    let target: PendingReviewStartProgress['created'] = null;
    let approvedProposal: PendingReviewInspectionProposal | null = null;
    const finish = (state: PendingReviewInspectionState, observed: PendingReviewObservedBundle | null = null,
      proof: any = null): PendingReviewStartInspection => {
      const pr = observed?.pr ?? proof?.pr;
      const evidence = { sourceId: typeof saved?.id === 'string' ? saved.id : '', state, target, approvedProposal,
        observedBundle: observed,
        headChanged: pr && approvedProposal ? pr.head.sha !== approvedProposal.commit : null,
        baseChanged: pr && approvedProposal ? pr.base.sha !== approvedProposal.baseCommit : null,
        diagnostics: [diagnostics[state]] };
      return immutablePendingReviewEvidence({ ...evidence, checkedAt: new Date().toISOString(), evidenceRevision: hash({ evidence, proof }) });
    };
    try { saved = structuredClone(source); } catch { saved = {} as GateRequest; return finish('unavailable'); }
    try { await beforeRead(); } catch { return finish('unavailable'); }
    if (saved.type !== 'pr.review-start' || saved.status !== 'failed' || typeof saved.id !== 'string' || !saved.id || saved.id.length > 255) return finish('unavailable');
    // Bind the final saved human draft to the exact saved proposal, never the
    // agent's original body or a freshly pinned remote comparison.
    try {
      const op = saved.operation;
      if (!op || !REPO_RE.test(saved.repo) || saved.repo.length > 255) throw new Error('missing operation');
      const { fields: f } = validatePendingReviewOperation('pr.review-start', op.target, op.draft);
      if (f.commit !== op.original.commit || hash(op.snapshot) !== op.revision) throw new Error('saved proposal changed');
      const pending = op.snapshot.pendingReview, pr = op.snapshot.pr;
      if (pending?.kind !== 'start' || pending.review !== null || pending.commit !== f.commit || pending.proposed?.body !== f.body
        || !Array.isArray(pending.proposed.comments) || pr.head.sha !== f.commit) throw new Error('missing approved proposal');
      sha(pr.head.sha); sha(pr.base.sha); positiveId(pr.id); positiveId(pr.repository.id); node(pr.node_id);
      if (pr.number !== Number(op.target) || pr.repository.full_name?.toLowerCase() !== saved.repo.toLowerCase()) throw new Error('saved PR mismatch');
      web(pr.html_url, saved.repo.toLowerCase(), op.target, ['']);
      const viewer = user(pending.viewer);
      if (!isDeepStrictEqual(viewer, pending.viewer)) throw new Error('saved viewer mismatch');
      const batch = parsePendingReviewComments(f.comments);
      if (!isDeepStrictEqual(pending.proposed.comments.map(pendingReviewCommentInput), batch)) throw new Error('approved ordered comments differ');
      if (Buffer.byteLength(JSON.stringify(pending.proposed.comments)) > 1024 * 1024) throw new Error('oversized approved proposal');
      for (const c of pending.proposed.comments) {
        if (c.file?.filename !== c.path || !SHA_RE.test(c.file.sha) || !/^[0-9a-f]{64}$/.test(c.file.patchSha256)
          || !Array.isArray(c.rows) || !c.rows.length) throw new Error('missing saved file evidence');
      }
      approvedProposal = { commit: f.commit!, baseCommit: pr.base.sha, body: f.body!, comments: structuredClone(pending.proposed.comments) };
    } catch { return finish('unavailable'); }
    try {
      const progress = saved.pendingReviewStart, retained = progress?.created, op = saved.operation!, pr = op.snapshot.pr, pending = op.snapshot.pendingReview;
      if (!progress || progress.version !== 1 || !retained || !['uncertain', 'confirmed'].includes(progress.outcome)) return finish('unknown-target');
      for (const id of [retained.pr, retained.prId, retained.reviewId, retained.viewerId]) positiveId(id);
      node(retained.nodeId); sha(retained.commit);
      if (typeof retained.repo !== 'string' || retained.repo.toLowerCase() !== saved.repo.toLowerCase()
        || retained.pr !== Number(op.target) || retained.prId !== pr.id || retained.viewerId !== pending.viewer.id
        || retained.commit !== approvedProposal.commit) throw new Error('conflicting retained identity');
      const url = web(retained.url, saved.repo.toLowerCase(), op.target, [`#pullrequestreview-${retained.reviewId}`]);
      if (saved.result?.url !== undefined && saved.result.url !== url) throw new Error('conflicting retained result');
      target = { repo: saved.repo.toLowerCase(), pr: retained.pr, prId: retained.prId, reviewId: retained.reviewId,
        nodeId: retained.nodeId, viewerId: retained.viewerId, commit: retained.commit, url };
    } catch { return finish('unknown-target'); }
    let policyFailed = false;
    const guard = async () => { try { await beforeRead(); } catch { policyFailed = true; throw new Error('inspection read blocked'); } };
    const inspectBound = async (client: PendingReviewApi) => {
      // Check policy on failed reads too, particularly before interpreting a 404.
      const readApi: PendingReviewApi = async (path, method = 'GET', data, atDispatch) => {
        await guard();
        try { return await client(path, method, data, async () => { await guard(); await atDispatch?.(); }); }
        finally { await guard(); }
      };
      const observe = async () => {
        const repo = target!.repo, prNumber = String(target!.pr), root = `repos/${repo}/pulls/${prNumber}`;
        const viewer = user(await readApi('user'));
        if (!isDeepStrictEqual(viewer, saved.operation!.snapshot.pendingReview.viewer)) throw new Error('viewer changed');
        const repository = await readApi(`repos/${repo}`);
        repositoryIdentity(repository, repo);
        if (repository.id !== saved.operation!.snapshot.pr.repository.id) throw new Error('repository identity changed');
        const pr = prState(await readApi(root), repo, prNumber), original = saved.operation!.snapshot.pr;
        if (pr.id !== target!.prId || pr.node_id !== original.node_id || !isDeepStrictEqual(pr.repository, original.repository)) throw new Error('PR identity changed');
        let raw: any;
        try { raw = await readApi(`${root}/reviews/${target!.reviewId}`); }
        catch (e) { if (!policyFailed && notFound(e)) return { viewer, pr, review: null, comments: null }; throw e; }
        const review = reviewState(raw, repo, prNumber, String(target!.reviewId));
        if (review.node_id !== target!.nodeId || !isDeepStrictEqual(review.user, viewer)) throw new Error('review identity changed');
        const bundle = await comments(repo, prNumber, review, viewer, pr, guard, client);
        return { viewer, pr, review, comments: bundle };
      };
      try {
        const first = await observe(), second = await observe();
        if (!isDeepStrictEqual(first, second)) throw new Error('inspection changed');
        await guard();
        if (!isDeepStrictEqual(source, saved)) throw new Error('saved source changed');
        if (!second.review) return finish('absent-or-inaccessible', null, second);
        const bundle = second as PendingReviewObservedBundle;
        if (second.review.state !== 'PENDING') return finish('submitted', bundle);
        let exact = second.review.body === approvedProposal.body && second.review.commit_id === approvedProposal.commit;
        try { assertCreatedPendingReviewComments(second.comments!, approvedProposal.comments, approvedProposal.commit); }
        catch { exact = false; }
        return finish(exact ? 'exact-pending' : 'pending-differs', bundle);
      } catch { return finish('unavailable'); }
    };
    try { return await inspectionScope(inspectBound, guard); }
    catch { return finish('unavailable'); }
  }

  /** No retries, event downgrade, implicit submission or discard recovery. */
  async function execute(r: GateRequest, beforeWrite?: () => Promise<void>, hooks: PendingReviewStartHooks = {}): Promise<string> {
    if (r.status !== 'approved' || !r.operation) throw new Error('pending review execution requires normal Gate human approval');
    const op = r.operation, { fields: f } = validatePendingReviewOperation(r.type, op.target, op.draft);
    if (r.type === 'pr.review-start' && f.commit !== op.original?.commit) throw new Error('submitted review commit cannot be changed; submit a new request');
    if (r.type !== 'pr.review-start' && f.review !== String(op.snapshot.pendingReview?.review?.id)) throw new Error('save changes to load the selected pending review before approving');
    const readGuard = async () => {
      if (r.status !== 'approved') throw new Error('pending review approval was revoked');
      await hooks.beforeRead?.();
      if (r.status !== 'approved') throw new Error('pending review approval was revoked');
    };
    const readApi = guardedReads(readGuard);
    const approvedSnapshot = immutablePendingReviewEvidence(op.snapshot);
    const live = await snapshot(r.type, r.repo, op.target, f, readGuard);
    if (!isDeepStrictEqual(live, approvedSnapshot)) throw new Error('pending review, complete comment bundle or PR changed; refresh and review again before approving');
    const saved = live.pendingReview, repo = r.repo.toLowerCase(), route = `repos/${repo}/pulls/${op.target}/reviews`;
    const starting = r.type === 'pr.review-start';
    if (starting && attemptedStarts.has(r)) throw new Error('pending review start was already attempted; inspect the previous outcome before a new approval');
    if (starting) attemptedStarts.add(r);
    let blocked = false, dispatched = false, checkpointFailed = false;
    let progress: PendingReviewStartProgress = { version: 1, created: null, outcome: 'not-dispatched', error: null };
    const checkpoint = async () => {
      try { await hooks.checkpoint?.(immutablePendingReviewEvidence(progress)); }
      catch { checkpointFailed = true; throw new Error('pending review checkpoint failed; inspect the retained outcome before another write'); }
    };
    const check = async () => {
      try {
        if (r.status !== 'approved') throw new Error('pending review approval was revoked');
        await beforeWrite?.();
        if (r.status !== 'approved') throw new Error('pending review approval was revoked');
      } catch (e) { blocked = true; throw e; }
    };
    const dispatch = async () => {
      await check();
      if (starting) {
        // Persist conservative uncertainty before any possible send. Every read
        // and final policy check follows this await and credential loading.
        progress = { ...progress, outcome: 'uncertain' };
        await checkpoint();
        await check();
      }
      try {
        const current = await snapshot(r.type, repo, op.target, f, readGuard);
        if (!isDeepStrictEqual(current, approvedSnapshot)) throw new Error('changed context');
      } catch {
        blocked = true;
        throw new Error('pending review context changed or could not be checked after credential loading; refresh and review again');
      }
      await check();
      dispatched = true;
    };
    const startFailure = (message: string, cause?: unknown) => {
      progress = { ...progress, outcome: dispatched ? progress.outcome : 'not-dispatched', error: message };
      return new PendingReviewStartError(message, progress, checkpointFailed, cause === undefined ? undefined : pendingReviewDiagnostic(cause));
    };
    let raw: any;
    try {
      if (starting) {
        const batch = parsePendingReviewComments(f.comments);
        raw = await api(route, 'POST', { commit_id: f.commit, body: f.body, ...(batch.length ? { comments: batch.map(pendingReviewCommentInput) } : {}) }, dispatch);
      } else if (r.type === 'pr.review-submit') raw = await api(`${route}/${f.review}/events`, 'POST', { event: f.event, body: f.body }, dispatch);
      else raw = await api(`${route}/${f.review}`, 'DELETE', undefined, dispatch);
    } catch (e) {
      if (starting) {
        const message = checkpointFailed ? 'pending review checkpoint failed; inspect the retained outcome before another write'
          : blocked ? (e instanceof Error && isRepositoryNotAllowed(e.message) ? e.message : 'pending review dispatch was blocked; check current policy and refresh the complete review context')
            : 'pending review write was not confirmed; inspect GitHub before submitting another request (no automatic retry)';
        throw startFailure(message, e);
      }
      if (blocked) throw e;
      throw uncertainError('pending review write was not confirmed; inspect GitHub before submitting another request (no automatic retry)', e);
    }
    try {
      const id = starting ? String(raw?.id) : f.review!;
      const returned = reviewState(raw, repo, op.target, id);
      if (returned.user.id !== saved.viewer.id || !isDeepStrictEqual(returned.user, saved.review?.user ?? saved.viewer)) throw new Error('result ownership mismatch');
      if (starting) {
        progress = { ...progress, created: { repo, pr: Number(op.target), prId: live.pr.id, reviewId: returned.id, nodeId: returned.node_id,
          viewerId: returned.user.id, commit: returned.commit_id, url: returned.html_url } };
        // Save the observed target before any subsequent observation can fail.
        await checkpoint();
        if (returned.commit_id !== saved.commit) throw new Error('result reviewed commit mismatch');
        if (returned.state !== 'PENDING' || returned.body !== f.body || returned.submitted_at !== null) throw new Error('new pending review context mismatch');
        const observe = async () => {
          await check();
          const viewer = user(await readApi('user')), pr = prState(await readApi(`repos/${repo}/pulls/${op.target}`), repo, op.target);
          const review = reviewState(await readApi(`${route}/${id}`), repo, op.target, id);
          const { updated_at: _before, ...originalPr } = live.pr, { updated_at: _after, ...currentPr } = pr;
          if (!isDeepStrictEqual(viewer, saved.viewer) || !isDeepStrictEqual(currentPr, originalPr) || review.id !== returned.id || review.node_id !== returned.node_id
            || !isDeepStrictEqual(review.user, saved.viewer) || review.commit_id !== saved.commit || review.state !== 'PENDING' || review.body !== f.body || review.submitted_at !== null) throw new Error('created pending review observation changed');
          const bundle = await comments(repo, op.target, review, saved.viewer, pr, readGuard);
          assertCreatedPendingReviewComments(bundle, parsePendingReviewComments(f.comments), f.commit!);
          return { viewer, pr, review, comments: bundle };
        };
        const first = await observe(), second = await observe();
        if (!isDeepStrictEqual(first, second)) throw new Error('complete created private review changed during confirmation');
        progress = { ...progress, outcome: 'confirmed' };
        await checkpoint();
        return returned.html_url;
      }
      if (returned.commit_id !== saved.commit) throw new Error('result reviewed commit mismatch');
      if (returned.id !== saved.review.id || returned.node_id !== saved.review.node_id || returned.created_at !== saved.review.created_at) throw new Error('selected review identity changed');
      if (r.type === 'pr.review-submit') {
        const expected = { COMMENT: 'COMMENTED', APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED' }[f.event!];
        if (returned.state !== expected || returned.body !== f.body || !returned.submitted_at) throw new Error('submitted review state or body mismatch');
        const published = await comments(repo, op.target, returned, saved.viewer, live.pr, readGuard);
        // Publishing can advance timestamps and normalize private/public URLs;
        // identity, text and every available anchor must remain exactly reviewed.
        const stable = (entries: any[]) => entries.map(({ created_at, updated_at, html_url, anchorEvidence, ...entry }) => entry);
        if (!isDeepStrictEqual(stable(published), stable(saved.comments))) throw new Error('published comment bundle mismatch');
        return returned.html_url;
      }
      if (returned.body !== saved.review.body) throw new Error('discarded summary mismatch');
      // DELETE returns a review object; its example state is not outcome evidence.
      // Confirm absence using the exact fixed route, with current identity/access.
      const viewer = user(await readApi('user'));
      const pr = prState(await readApi(`repos/${repo}/pulls/${op.target}`), repo, op.target);
      if (viewer.id !== saved.viewer.id || pr.id !== live.pr.id) throw new Error('discard observation identity changed');
      for (let attempt = 0; attempt < 2; attempt++) {
        try { await readApi(`${route}/${id}`); }
        catch (e) { if (notFound(e)) continue; throw e; }
        throw new Error('discarded review is still present');
      }
      return live.pr.html_url;
    } catch (e) {
      if (starting) throw startFailure(checkpointFailed ? 'pending review checkpoint failed; inspect the retained outcome before another write'
        : 'pending review outcome could not be confirmed; inspect GitHub before submitting another request (no automatic retry)', e);
      throw uncertainError('pending review outcome could not be confirmed; inspect GitHub before submitting another request (no automatic retry)', e);
    }
  }
  return { snapshot, execute, assertReviewDecision, inspectStart };
}

/** One shared attempt registry; each awaited API context gets one private credential. */
export function createPendingReviews(deps: { api: PendingReviewApi; withCredential?: CredentialScope<PendingReviewApi> }) {
  const attemptedStarts = new WeakSet<GateRequest>(), scoped = credentialScope(deps.api, deps.withCredential);
  const context = (api: PendingReviewApi) => pendingReviewContext(api, attemptedStarts);
  // Inspection preserves its conservative unavailable report even when credential
  // capture fails; it enters the scope only after validating the retained target.
  const inspection = pendingReviewContext(deps.api, attemptedStarts, scoped);
  return {
    async snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}) {
      validatePendingReviewOperation(type, target, fields);
      if (!REPO_RE.test(repo) || repo.length > 255) throw new Error('invalid repository');
      const pinned = immutablePendingReviewEvidence(fields);
      const guard = async () => { await beforeRead(); if (!isDeepStrictEqual(fields, pinned)) throw new Error('pending review input changed while loading credentials'); };
      return scoped(api => context(api).snapshot(type, repo, target, pinned, guard), guard);
    },
    async execute(r: GateRequest, beforeWrite?: () => Promise<void>, hooks: PendingReviewStartHooks = {}) {
      if (r.status !== 'approved' || !r.operation) throw new Error('pending review execution requires normal Gate human approval');
      if (r.type === 'pr.review-start' && attemptedStarts.has(r)) throw new Error('pending review start was already attempted; inspect the previous outcome before a new approval');
      validatePendingReviewOperation(r.type, r.operation.target, r.operation.draft);
      const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, original: r.operation?.original,
        draft: r.operation?.draft, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
      const pinned = immutablePendingReviewEvidence(capture());
      const assertCurrent = () => {
        if (r.status !== 'approved') throw new Error('pending review approval was revoked');
        if (!isDeepStrictEqual(capture(), pinned)) throw new Error('pending review approval or saved request changed while loading credentials');
      };
      const guard = async () => { assertCurrent(); await (hooks.beforeRead ?? beforeWrite)?.(); assertCurrent(); };
      const writeGuard = async () => { assertCurrent(); await beforeWrite?.(); assertCurrent(); };
      return scoped(api => context(api).execute(r, writeGuard, { ...hooks, beforeRead: guard }), guard);
    },
    assertReviewDecision: inspection.assertReviewDecision,
    inspectStart: inspection.inspectStart,
  };
}

const production = createPendingReviews({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const snapshot = production.snapshot;
export const execute = production.execute;
export const assertReviewDecision = production.assertReviewDecision;
export const inspectStart = production.inspectStart;
