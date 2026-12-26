// One public whole-file comment. Fixed routes, no synthetic line, submission or retry.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isFileReview, validateFileReview } from '../shared/file-review.ts';
import { REPO_RE, SHA_RE, isSafeBranch } from '../shared/validate.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { apiIdentity, positiveId, pullIdentity, repositoryIdentity } from './github-identity.ts';
import { parseReviewPatch } from './inline-reviews.ts';
import * as github from './github.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';

export type FileReviewApi = (path: string, method?: string, data?: unknown, beforeWrite?: () => Promise<void>) => Promise<any>;
export interface FileReviewObservedTarget { id: number; node_id: string; url: string; html_url: string; pull_request_url: string }
export const FILE_REVIEW_LIMITS = Object.freeze({ pages: 30, pageSize: 100, pageBytes: 2 * 1024 * 1024, scanBytes: 8 * 1024 * 1024, patchBytes: 1024 * 1024, evidenceBytes: 4 * 1024 * 1024, rows: 20000 });
const effect = 'Publish one public whole-file review comment immediately';

/** A POST may have succeeded. Retain canonical evidence; never automatically replay it. */
export class FileReviewWriteError extends Error {
  readonly code = 'FILE_REVIEW_WRITE_UNCERTAIN';
  readonly dispatched = true;
  readonly retryable = false;
  readonly observedTarget?: FileReviewObservedTarget;
  readonly observedComment?: Record<string, any>;
  constructor(observedTarget?: FileReviewObservedTarget, observedComment?: Record<string, any>) {
    super('public file comment was not confirmed; inspect GitHub before a new approval (no automatic retry)');
    this.name = 'FileReviewWriteError';
    if (observedTarget) this.observedTarget = immutable(observedTarget);
    if (observedComment) this.observedComment = immutable(observedComment);
  }
}

function immutable<T>(value: T): T {
  const clone = structuredClone(value);
  const freeze = (entry: any) => { if (entry && typeof entry === 'object') { Object.values(entry).forEach(freeze); Object.freeze(entry); } };
  freeze(clone); return clone;
}
function bounded(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > max) throw new Error(`invalid or oversized file review ${label}`);
  return value;
}
function node(value: unknown): string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value)) throw new Error('invalid file review node identity');
  return value;
}
function sha(value: unknown): string {
  if (typeof value !== 'string' || !SHA_RE.test(value)) throw new Error('invalid full file review commit or blob SHA');
  return value;
}
function count(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > 9999999999) throw new Error('invalid file review change count');
  return value as number;
}
function date(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value.replace('Z', '.000Z')) throw new Error('invalid file review submission timestamp');
  return value;
}
function web(raw: unknown, repo: string, suffix = '', hashes = ['']): string {
  if (typeof raw !== 'string') throw new Error('invalid file review canonical web identity');
  const url = new URL(raw), prefix = `/${repo}`;
  if (raw !== url.href || url.origin !== 'https://github.com' || url.username || url.password || url.search || url.pathname.slice(0, prefix.length).toLowerCase() !== prefix || url.pathname.slice(prefix.length) !== suffix || !hashes.includes(url.hash)) throw new Error('file review canonical web identity does not match repository and target');
  return `https://github.com/${repo}${suffix}${url.hash}`;
}
function user(value: any) {
  positiveId(value?.id);
  const login = bounded(value.login, 'user login', 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*(?:\[bot\])?$/.test(login) || !['User', 'Bot'].includes(value.type)) throw new Error('invalid file review user identity');
  if (![ `https://api.github.com/users/${login}`, `https://api.github.com/users/${encodeURIComponent(login)}` ].includes(value.url)) throw new Error('invalid file review user canonical API identity');
  const bot = value.type === 'Bot' && login.endsWith('[bot]') ? login.slice(0, -5) : null;
  if (value.html_url !== `https://github.com/${login}` && !(bot && value.html_url === `https://github.com/apps/${bot}`)) throw new Error('invalid file review user canonical web identity');
  return { id: value.id as number, node_id: node(value.node_id), login, type: value.type as string, url: value.url as string, html_url: value.html_url as string };
}
function repository(value: any, repo: string) {
  repositoryIdentity(value, repo); apiIdentity(value.url, repo, ''); web(value.html_url, repo);
  return { id: value.id as number, node_id: node(value.node_id), full_name: repo, url: `https://api.github.com/repos/${repo}`, html_url: `https://github.com/${repo}` };
}
function prState(value: any, repo: string, target: string, info: ReturnType<typeof repository>) {
  pullIdentity(value, repo, Number(target)); apiIdentity(value.url, repo, `/pulls/${target}`);
  if (value.issue_url !== undefined) apiIdentity(value.issue_url, repo, `/issues/${target}`);
  const baseRepo = repository(value.base.repo, repo);
  if (!isDeepStrictEqual(baseRepo, info)) throw new Error('PR base repository canonical identity changed');
  if (value.state !== 'open' || value.merged !== false) throw new Error('file review requires an open, unmerged PR');
  if (typeof value.draft !== 'boolean' || typeof value.head?.ref !== 'string' || !isSafeBranch(value.head.ref) || typeof value.base?.ref !== 'string' || !isSafeBranch(value.base.ref)) throw new Error('invalid file review PR state or branches');
  return { id: value.id as number, node_id: node(value.node_id), number: Number(target), title: bounded(value.title, 'PR title', 4096), state: 'open', merged: false, draft: value.draft,
    head: { sha: sha(value.head.sha), ref: value.head.ref as string }, base: { sha: sha(value.base.sha), ref: value.base.ref as string, repo: baseRepo }, changed_files: count(value.changed_files),
    html_url: web(value.html_url, repo, `/pull/${target}`), url: `https://api.github.com/repos/${repo}/pulls/${target}` };
}
function filePath(value: unknown): string {
  const path = bounded(value, 'file path', 1024);
  if (!path || path.startsWith('/') || path.includes('\\') || /[\x00-\x1f\x7f]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('invalid exact file review path');
  return path;
}
function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function links(value: any, repo: string, target: string, suffix: string, hashes: string[]): void {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid file review canonical links');
  if (value.self !== undefined) apiIdentity(value.self?.href, repo, suffix);
  if (value.pull_request !== undefined) apiIdentity(value.pull_request?.href, repo, `/pulls/${target}`);
  if (value.html !== undefined) web(value.html?.href, repo, `/pull/${target}`, hashes);
}
function reviewState(value: any, repo: string, target: string, id?: number) {
  positiveId(value?.id);
  if (id !== undefined && value.id !== id) throw new Error('file comment parent review canonical ID mismatch');
  apiIdentity(value.pull_request_url, repo, `/pulls/${target}`);
  if (value.url !== undefined) apiIdentity(value.url, repo, `/pulls/${target}/reviews/${value.id}`);
  const hashes = [`#pullrequestreview-${value.id}`], html_url = web(value.html_url, repo, `/pull/${target}`, hashes);
  links(value._links, repo, target, `/pulls/${target}/reviews/${value.id}`, hashes);
  if (!['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(value.state)) throw new Error('invalid file comment parent review state');
  return { id: value.id as number, node_id: node(value.node_id), user: user(value.user), state: value.state as string, commit_id: value.commit_id === null ? null : sha(value.commit_id),
    body: bounded(value.body, 'review body', 65536), submitted_at: value.submitted_at == null ? null : date(value.submitted_at), html_url,
    pull_request_url: `https://api.github.com/repos/${repo}/pulls/${target}` };
}
function commentIdentity(value: any, repo: string, target: string): FileReviewObservedTarget {
  positiveId(value?.id);
  apiIdentity(value.url, repo, `/pulls/comments/${value.id}`); apiIdentity(value.pull_request_url, repo, `/pulls/${target}`);
  const hashes = [`#discussion_r${value.id}`, `#discussion-diff-${value.id}`];
  const html_url = web(value.html_url, repo, `/pull/${target}`, hashes);
  links(value._links, repo, target, `/pulls/comments/${value.id}`, hashes);
  return { id: value.id, node_id: node(value.node_id), url: `https://api.github.com/repos/${repo}/pulls/comments/${value.id}`, html_url, pull_request_url: `https://api.github.com/repos/${repo}/pulls/${target}` };
}
function commentState(value: any, repo: string, target: string, f: OperationFields, viewer: ReturnType<typeof user>) {
  const identity = commentIdentity(value, repo, target);
  positiveId(value.pull_request_review_id);
  if (value.subject_type !== 'file' || value.path !== f.path || value.commit_id !== f.commit || value.original_commit_id !== f.commit || value.body !== f.body || !isDeepStrictEqual(user(value.user), viewer)) throw new Error('returned file comment does not match approved subject, file, commit, author or body');
  const coordinates = ['line', 'original_line', 'position', 'original_position'];
  const unanchored = coordinates.every(key => value[key] == null);
  // The observed file-subject response uses four redundant ones with RIGHT.
  // Accept only that exact bookkeeping shape; never turn it into a selection.
  const bookkeeping = coordinates.every(key => value[key] === 1) && value.side === 'RIGHT' && value.start_side == null;
  if (!unanchored && !bookkeeping) throw new Error('file comment has unsupported or inconsistent coordinate bookkeeping');
  for (const key of ['start_line', 'original_start_line', 'in_reply_to_id']) if (value[key] != null) throw new Error('file comment unexpectedly has a range or reply target');
  for (const key of ['side', 'start_side']) if (value[key] != null && !['LEFT', 'RIGHT'].includes(value[key])) throw new Error('invalid returned file comment side');
  bounded(value.diff_hunk, 'returned comment diff', FILE_REVIEW_LIMITS.patchBytes);
  date(value.created_at); date(value.updated_at);
  // Retain every raw field (including optional side) for exact observation;
  // never infer line coordinates from a default side or a diff hunk.
  if (Buffer.byteLength(JSON.stringify(value)) > FILE_REVIEW_LIMITS.pageBytes) throw new Error('returned file comment exceeds observation limit');
  return { identity, raw: structuredClone(value) as Record<string, any> };
}
function ownedCommentTarget(value: any, repo: string, target: string, f: OperationFields, viewer: ReturnType<typeof user>): FileReviewObservedTarget {
  const identity = commentIdentity(value, repo, target);
  positiveId(value.pull_request_review_id);
  if (value.subject_type !== 'file' || value.path !== f.path || !isDeepStrictEqual(user(value.user), viewer)) throw new Error('returned target is not a canonical owned file-comment attempt association');
  return identity;
}

function validateFileReviewRequest(type: string, repo: string, target: string, fields: OperationFields) {
  if (!isFileReview(type)) throw new Error('unsupported file review operation');
  validateFileReview(type, fields);
  if (typeof repo !== 'string' || repo.length > 256 || !REPO_RE.test(repo) || typeof target !== 'string' || !/^[1-9]\d{0,9}$/.test(target)) throw new Error('invalid file review repository or PR target');
}

/** Internal offline dependency seam. Never exposed as a request option. */
function fileReviewContext(api: FileReviewApi, attempted: WeakSet<GateRequest>) {
  const guardedRead = async (path: string, beforeRead: () => Promise<void>) => {
    await beforeRead();
    const result = await api(path, 'GET', undefined, beforeRead);
    await beforeRead();
    return result;
  };
  async function files(repo: string, target: string, path: string, expectedCount: number, guard: () => Promise<void>) {
    const L = FILE_REVIEW_LIMITS, seen = new Set<string>(), fingerprints: any[] = [];
    let selected: any, complete = false, bytes = 0;
    for (let page = 1; page <= L.pages; page++) {
      const values = await guardedRead(`repos/${repo}/pulls/${target}/files?per_page=${L.pageSize}&page=${page}`, guard);
      const size = Buffer.byteLength(JSON.stringify(values) ?? ''); bytes += size;
      if (!Array.isArray(values) || values.length > L.pageSize || size > L.pageBytes || bytes > L.scanBytes) throw new Error('invalid or oversized complete PR file list');
      for (const value of values) {
        const filename = filePath(value?.filename);
        if (seen.has(filename)) throw new Error('duplicate PR filename in complete file list');
        seen.add(filename);
        if (!['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'].includes(value.status)) throw new Error('invalid PR file status');
        const file = { filename, previous_filename: value.previous_filename == null ? null : filePath(value.previous_filename), sha: sha(value.sha), status: value.status as string,
          additions: count(value.additions), deletions: count(value.deletions), changes: count(value.changes) };
        if (file.changes !== file.additions + file.deletions) throw new Error('PR file change counts are inconsistent');
        const patch = value.patch === undefined ? null : bounded(value.patch, 'file patch', L.patchBytes);
        fingerprints.push({ ...file, patchFingerprint: patch === null ? null : hash(patch) });
        if (filename !== path) continue;
        if (!['added', 'modified', 'renamed'].includes(file.status) || patch === null || !patch || !file.changes || file.status === 'renamed' && (!file.previous_filename || file.previous_filename === filename) || file.status !== 'renamed' && file.previous_filename !== null) throw new Error('file review supports only added, modified or text-renamed files with changed patches; binary, pure rename, removed and unsupported files require separate live proof');
        const rows = parseReviewPatch(patch);
        if (rows.length > L.rows) throw new Error('complete file review patch exceeds the row limit');
        if (rows.filter(row => row.kind === 'addition').length !== file.additions || rows.filter(row => row.kind === 'deletion').length !== file.deletions) throw new Error('file review patch is truncated or does not match complete change counts');
        selected = { ...file, patch, patchFingerprint: hash(patch), rows };
      }
      if (values.length < L.pageSize) { complete = true; break; }
    }
    if (!complete) throw new Error('complete PR file list cannot be proved at the 3000-file pagination bound');
    if (seen.size !== expectedCount) throw new Error('PR file list is truncated or changed while loading');
    if (!selected) throw new Error('file is not in the current PR diff');
    fingerprints.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
    return { file: selected, filesFingerprint: hash(JSON.stringify(fingerprints)) };
  }
  async function noPending(repo: string, target: string, viewer: ReturnType<typeof user>, guard: () => Promise<void>) {
    const L = FILE_REVIEW_LIMITS, ids = new Set<number>(), nodes = new Set<string>();
    let bytes = 0;
    for (let page = 1; page <= L.pages; page++) {
      const values = await guardedRead(`repos/${repo}/pulls/${target}/reviews?per_page=${L.pageSize}&page=${page}`, guard);
      const size = Buffer.byteLength(JSON.stringify(values) ?? ''); bytes += size;
      if (!Array.isArray(values) || values.length > L.pageSize || size > L.pageBytes || bytes > L.scanBytes) throw new Error('invalid or oversized complete PR review list');
      for (const value of values) {
        const review = reviewState(value, repo, target);
        if (ids.has(review.id) || nodes.has(review.node_id)) throw new Error('duplicate canonical PR review identity');
        ids.add(review.id); nodes.add(review.node_id);
        if (review.user.id === viewer.id && review.state === 'PENDING') throw new Error('current viewer has a PENDING review; public file commenting requires its absence');
        if (review.state === 'PENDING' && review.submitted_at !== null || review.state !== 'PENDING' && review.submitted_at === null) throw new Error('inconsistent PR review submission state');
      }
      if (values.length < L.pageSize) return;
    }
    throw new Error('complete PR review absence cannot be proved at the pagination bound');
  }
  async function read(repo: string, target: string, fields: OperationFields, guard: () => Promise<void>) {
    const info = repository(await guardedRead(`repos/${repo}`, guard), repo);
    const viewer = user(await guardedRead('user', guard));
    const pr = prState(await guardedRead(`repos/${repo}/pulls/${target}`, guard), repo, target, info);
    if (pr.head.sha !== fields.commit) throw new Error('reviewed commit is no longer the PR head; submit a new request at the new commit');
    const evidence = await files(repo, target, fields.path as string, pr.changed_files, guard);
    await noPending(repo, target, viewer, guard);
    return { pr, fileReview: { kind: 'public-file-comment', effect, viewer, commit: fields.commit, path: fields.path, ...evidence, pendingReviewAbsent: true } };
  }
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}): Promise<Record<string, any>> {
    validateFileReviewRequest(type, repo, target, fields);
    const pinned = immutable(fields), guard = async () => { await beforeRead(); if (!isDeepStrictEqual(pinned, fields)) throw new Error('file review input changed while loading'); };
    repo = repo.toLowerCase();
    const first = await read(repo, target, pinned, guard), current = await read(repo, target, pinned, guard);
    if (!isDeepStrictEqual(first, current)) throw new Error('file review context changed while loading; refresh and review again');
    if (Buffer.byteLength(JSON.stringify(current)) > FILE_REVIEW_LIMITS.evidenceBytes) throw new Error('complete file review evidence exceeds 4 MiB');
    return immutable(current);
  }
  async function execute(r: GateRequest, beforeWrite?: () => Promise<void>, beforeRead?: () => Promise<void>): Promise<string> {
    if (r.status !== 'approved' || !r.operation) throw new Error('file review execution requires normal Gate human approval');
    if (attempted.has(r)) throw new Error('file review write was already attempted; inspect GitHub before a new approval');
    const op = r.operation;
    validateFileReviewRequest(r.type, r.repo, op.target, op.draft);
    if (op.draft.commit !== op.original?.commit || op.draft.commit !== op.snapshot.fileReview?.commit || op.draft.path !== op.snapshot.fileReview?.path) throw new Error('commit is immutable and path changes require a fresh saved file snapshot');
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, draft: r.operation?.draft, original: r.operation?.original, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
    const pinned = immutable(capture()), f = pinned.draft!, repo = pinned.repo.toLowerCase(), target = pinned.target!;
    const assertPinned = () => { if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) throw new Error('file review approval or pinned request changed before dispatch'); };
    const guard = async () => { assertPinned(); await beforeRead?.(); assertPinned(); };
    const current = async () => {
      assertPinned();
      const live = await snapshot(pinned.type, repo, target, f, guard);
      assertPinned();
      if (!isDeepStrictEqual(live, pinned.snapshot)) throw new Error('file review context changed; refresh and review again before approving');
    };
    await current();
    let dispatched = false, raw: any;
    try {
      raw = await api(`repos/${repo}/pulls/${target}/comments`, 'POST', { body: f.body, commit_id: f.commit, path: f.path, subject_type: 'file' }, async () => {
        assertPinned(); await beforeWrite?.(); assertPinned();
        // This guard runs after credential lookup, then repeats complete context
        // reads. Policy is checked again after every remote read has completed.
        await current();
        await beforeWrite?.(); assertPinned();
        if (attempted.has(r)) throw new Error('file review write was already attempted');
        attempted.add(r); dispatched = true;
      });
    } catch (error) { if (!dispatched) throw error; throw new FileReviewWriteError(); }
    // A transport that omits its dispatch callback cannot establish safe success.
    if (!dispatched) { attempted.add(r); throw new FileReviewWriteError(); }
    let observed: FileReviewObservedTarget | undefined, observedComment: Record<string, any> | undefined;
    try {
      observed = ownedCommentTarget(raw, repo, target, f, pinned.snapshot!.fileReview.viewer);
      if (Buffer.byteLength(JSON.stringify(raw)) <= FILE_REVIEW_LIMITS.pageBytes) observedComment = structuredClone(raw);
      const returned = commentState(raw, repo, target, f, pinned.snapshot!.fileReview.viewer);
      let previousReview: ReturnType<typeof reviewState> | undefined;
      for (let pass = 0; pass < 2; pass++) {
        // Revocation during these observations means an uncertain outcome; it
        // cannot undo the POST and must never trigger a fallback submission.
        const comment = commentState(await guardedRead(observed.url.slice('https://api.github.com/'.length), guard), repo, target, f, pinned.snapshot!.fileReview.viewer);
        if (!isDeepStrictEqual(returned.raw, comment.raw)) throw new Error('file comment changed after posting');
        const reviewId = returned.raw.pull_request_review_id;
        const review = reviewState(await guardedRead(`repos/${repo}/pulls/${target}/reviews/${reviewId}`, guard), repo, target, reviewId);
        if (review.state !== 'COMMENTED' || review.submitted_at === null || review.commit_id !== f.commit || !isDeepStrictEqual(review.user, pinned.snapshot!.fileReview.viewer)) throw new Error('file comment was not proved publicly submitted by the approved viewer at the pinned commit');
        if (previousReview && !isDeepStrictEqual(previousReview, review)) throw new Error('file comment parent review changed while observing public effect');
        previousReview = review;
      }
      return returned.identity.html_url;
    } catch { throw new FileReviewWriteError(observed, observedComment); }
  }
  return { snapshot, execute };
}

/** Keep attempt state outside per-credential contexts, including concurrent calls. */
export function createFileReviews(deps: { api: FileReviewApi; withCredential?: CredentialScope<FileReviewApi> }) {
  const attempted = new WeakSet<GateRequest>(), scoped = credentialScope(deps.api, deps.withCredential);
  const context = (api: FileReviewApi) => fileReviewContext(api, attempted);
  return {
    async snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}) {
      validateFileReviewRequest(type, repo, target, fields);
      const pinned = immutable(fields);
      const guard = async () => { await beforeRead(); if (!isDeepStrictEqual(fields, pinned)) throw new Error('file review input changed while loading credentials'); };
      return scoped(api => context(api).snapshot(type, repo, target, pinned, guard), guard);
    },
    async execute(r: GateRequest, beforeWrite?: () => Promise<void>, beforeRead?: () => Promise<void>) {
      if (r.status !== 'approved' || !r.operation) throw new Error('file review execution requires normal Gate human approval');
      if (attempted.has(r)) throw new Error('file review write was already attempted; inspect GitHub before a new approval');
      validateFileReviewRequest(r.type, r.repo, r.operation.target, r.operation.draft);
      const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, draft: r.operation?.draft,
        original: r.operation?.original, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
      const pinned = immutable(capture());
      const assertCurrent = () => { if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) throw new Error('file review approval or pinned request changed while loading credentials'); };
      const guard = async () => { assertCurrent(); await (beforeRead ?? beforeWrite)?.(); assertCurrent(); };
      const writeGuard = async () => { assertCurrent(); await beforeWrite?.(); assertCurrent(); };
      return scoped(api => context(api).execute(r, writeGuard, guard), guard);
    },
  };
}

const production = createFileReviews({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const snapshot = production.snapshot;
export const execute = production.execute;
