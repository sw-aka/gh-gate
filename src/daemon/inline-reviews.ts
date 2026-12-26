// Fixed REST routes for inline reviews. No git checkout, shell commands, deprecated position,
// or agent-supplied URLs. API file patches use GitHub's actual PR comparison (including renames).
import { isDeepStrictEqual } from 'node:util';
import { inlineTarget, type InlineTarget, type ReviewDiffRow, type ReviewSide } from '../shared/inline-reviews.ts';
import { validateOperation, type OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import * as github from './github.ts';
import { armedAutoMerge } from './auto-merge.ts';

export type InlineReviewApi = (path: string, method?: string, data?: unknown, beforeDispatch?: () => Promise<void>) => Promise<any>;

const MAX_PATCH = 1024 * 1024;
const MAX_ROWS = 20000;
const MAX_THREAD = 500;
const pick = (o: any, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));
async function readApi(api: InlineReviewApi, path: string, beforeRead: () => Promise<void>) {
  await beforeRead();
  try { return await api(path, 'GET', undefined, beforeRead); }
  finally { await beforeRead(); }
}

/** Parse complete unified hunks. Reject incomplete/truncated patches rather than guessing lines. */
export function parseReviewPatch(patch: string): ReviewDiffRow[] {
  if (typeof patch !== 'string' || !patch || Buffer.byteLength(patch) > MAX_PATCH) throw new Error('review diff is missing or exceeds 1 MiB; this file cannot receive a new inline comment');
  const rows: ReviewDiffRow[] = [];
  let old = 0, next = 0, oldLeft = 0, newLeft = 0, hunk = -1;
  let previousOldEnd = 0, previousNewEnd = 0;
  const lines = patch.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    // Not ".": the function name git copies here can hold a line separator (U+2028, U+2029) or CR.
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: [\s\S]*)?$/.exec(line);
    if (header) {
      if (oldLeft || newLeft) throw new Error('incomplete review diff hunk');
      old = Number(header[1]); next = Number(header[3]);
      oldLeft = header[2] === undefined ? 1 : Number(header[2]); newLeft = header[4] === undefined ? 1 : Number(header[4]);
      if (![old, next, oldLeft, newLeft].every(Number.isSafeInteger) || old + oldLeft > 9999999999 || next + newLeft > 9999999999 || old < previousOldEnd || next < previousNewEnd || (oldLeft && !old) || (newLeft && !next)) throw new Error('invalid review diff hunk');
      previousOldEnd = old + oldLeft; previousNewEnd = next + newLeft;
      hunk++;
      continue;
    }
    if (line === '\\ No newline at end of file' && hunk >= 0 && rows.at(-1)?.hunk === hunk && rows.at(-1)?.kind !== 'metadata') {
      rows.push({ kind: 'metadata', old: null, new: null, text: line, hunk });
      if (rows.length > MAX_ROWS) throw new Error('review diff exceeds 20000 lines');
      continue;
    }
    if (hunk < 0 || (line[0] !== ' ' && line[0] !== '+' && line[0] !== '-')) throw new Error('invalid review diff line');
    const kind = line[0] === '+' ? 'addition' : line[0] === '-' ? 'deletion' : 'context';
    const usesOld = kind !== 'addition', usesNew = kind !== 'deletion';
    if ((usesOld && oldLeft <= 0) || (usesNew && newLeft <= 0)) throw new Error('review diff exceeds its hunk bounds');
    rows.push({ kind, old: usesOld ? old++ : null, new: usesNew ? next++ : null, text: line.slice(1), hunk });
    if (usesOld) oldLeft--; if (usesNew) newLeft--;
    if (rows.length > MAX_ROWS) throw new Error('review diff exceeds 20000 lines');
  }
  if (hunk < 0 || oldLeft || newLeft) throw new Error('incomplete review diff hunk');
  return rows;
}

function numberOn(row: ReviewDiffRow, side: ReviewSide): number | null {
  // GitHub documents LEFT for deletions, RIGHT for additions and unchanged context.
  return side === 'LEFT' ? row.kind === 'deletion' ? row.old : null : row.new;
}

/** Both endpoints and every selected blob line must be present in one complete hunk. */
export function reviewContext(patch: string, target: InlineTarget): ReviewDiffRow[] {
  const rows = parseReviewPatch(patch);
  const start = target.start_line ?? target.line;
  const first = rows.findIndex((row) => numberOn(row, target.side) === start);
  const last = rows.findIndex((row) => numberOn(row, target.side) === target.line);
  if (first < 0 || last < first || rows[first].hunk !== rows[last].hunk) throw new Error('line target is not in a single reviewable diff hunk on the selected side');
  const selected = rows.slice(first, last + 1).filter((row) => numberOn(row, target.side) !== null);
  if (selected.length !== target.line - start + 1) throw new Error('line range includes lines outside the reviewable diff');
  return rows.slice(Math.max(0, first - 4), Math.min(rows.length, last + 5)).filter((row) => row.hunk === rows[first].hunk).map((row) => ({ ...row,
    selected: row.hunk === rows[first].hunk && numberOn(row, target.side) !== null && numberOn(row, target.side)! >= start && numberOn(row, target.side)! <= target.line }));
}

function prState(pr: any): Record<string, any> {
  if (!/^[0-9a-f]{40}$/.test(pr.head?.sha) || !/^[0-9a-f]{40}$/.test(pr.base?.sha)) throw new Error('GitHub returned invalid PR commit information');
  return { ...pick(pr, ['id', 'number', 'title', 'state', 'html_url']),
    head: { sha: pr.head.sha, ref: pr.head.ref }, base: { sha: pr.base.sha, ref: pr.base.ref } };
}

async function selectedFile(api: InlineReviewApi, root: string, target: string, path: string, beforeRead: () => Promise<void>): Promise<any> {
  // GitHub lists at most 3000 PR files. Page explicitly so the bound also holds for fake or
  // unexpected servers. A missing patch (binary/large file) is never treated as line evidence.
  for (let page = 1; page <= 30; page++) {
    const files = await readApi(api, `${root}/pulls/${target}/files?per_page=100&page=${page}`, beforeRead);
    if (!Array.isArray(files) || files.length > 100) throw new Error('invalid PR file list');
    const file = files.find((file: any) => file.filename === path);
    if (file) return file;
    if (files.length < 100) break;
  }
  throw new Error('file is not in the current PR diff (GitHub exposes at most 3000 files)');
}

function commentState(comment: any, repo: string, target: string): Record<string, any> {
  if (typeof comment.pull_request_url !== 'string' || comment.pull_request_url.toLowerCase() !== `https://api.github.com/repos/${repo.toLowerCase()}/pulls/${target}`) throw new Error('review comment does not belong to this pull request');
  if (!Number.isSafeInteger(comment.id) || comment.id < 1 || typeof comment.body !== 'string' || comment.body.length > 65536 || typeof comment.diff_hunk !== 'string' || Buffer.byteLength(comment.diff_hunk) > MAX_PATCH || typeof comment.path !== 'string' || comment.path.length > 1024) throw new Error('review comment exceeds supported bounds or is invalid');
  return { ...pick(comment, ['id', 'body', 'updated_at', 'html_url', 'pull_request_url', 'path', 'line', 'side', 'start_line', 'start_side', 'original_line', 'original_start_line', 'commit_id', 'original_commit_id', 'in_reply_to_id', 'diff_hunk', 'subject_type']), author: String(comment.user?.login ?? '') };
}

async function threadState(api: InlineReviewApi, root: string, repo: string, target: string, parent: number, beforeRead: () => Promise<void>) {
  const thread: any[] = [];
  let size = 0;
  // Bounded scan; refuse an incomplete conversation rather than silently dropping replies.
  for (let page = 1; page <= 30; page++) {
    const comments = await readApi(api, `${root}/pulls/${target}/comments?per_page=100&page=${page}`, beforeRead);
    if (!Array.isArray(comments) || comments.length > 100) throw new Error('invalid review thread');
    for (const comment of comments) if (comment.id === parent || comment.in_reply_to_id === parent) {
      const entry = commentState(comment, repo, target);
      size += Buffer.byteLength(JSON.stringify(entry));
      if (size > 2 * MAX_PATCH) throw new Error('review thread context exceeds 2 MiB');
      thread.push(entry);
    }
    if (thread.length > MAX_THREAD) throw new Error('review thread exceeds 500 comments');
    if (comments.length < 100) return thread.sort((a, b) => a.id - b.id);
  }
  throw new Error('PR has too many inline comments to review its complete thread safely');
}

/** Stable, bounded context participates in the ordinary operation revision/stale-state guard. */
async function snapshotBound(api: InlineReviewApi, type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void>): Promise<Record<string, any>> {
  const { fields: f } = validateOperation(type, target, fields);
  const root = `repos/${repo}`, pull = `${root}/pulls/${target}`;
  const pr = prState(await readApi(api, pull, beforeRead));
  if (pr.head.sha !== f.commit) throw new Error('reviewed commit is no longer the PR head; inspect the new code and submit a new inline review request');
  let inline: any;
  if (type === 'pr.review-comment') {
    if (pr.state !== 'open') throw new Error('new inline review comments require an open pull request');
    const anchor = inlineTarget(f);
    const file = await selectedFile(api, root, target, anchor.path, beforeRead);
    const rows = reviewContext(file.patch, anchor);
    inline = { kind: 'new', commit: f.commit, ...anchor, rows, file: pick(file, ['filename', 'previous_filename', 'sha', 'status']) };
  } else {
    const comment = commentState(await readApi(api, `${root}/pulls/comments/${f.comment}`, beforeRead), repo, target);
    if (String(comment.id) !== String(f.comment)) throw new Error('GitHub returned a different review comment');
    if (type === 'pr.review-reply' && comment.in_reply_to_id) throw new Error('reply to the top-level review comment ID; replies to replies are not supported');
    const thread = await threadState(api, root, repo, target, comment.in_reply_to_id ?? comment.id, beforeRead);
    if (!thread.some((entry) => entry.id === comment.id && isDeepStrictEqual(entry, comment))) throw new Error('review thread changed while loading; refresh and review again');
    inline = { kind: type === 'pr.review-reply' ? 'reply' : type === 'pr.review-comment-edit' ? 'edit' : 'delete', commit: f.commit,
      // diff_hunk is the original reviewed context. Do not label it with a shifted current
      // line number after subsequent commits; show that live location separately in the UI.
      path: comment.path, line: comment.original_line ?? comment.line, side: comment.side, start_line: comment.original_start_line ?? comment.start_line,
      start_side: comment.start_side, current_line: comment.line, current_start_line: comment.start_line,
      outdated: comment.subject_type !== 'file' && comment.line === null, comment, thread };
  }
  // Files/comments endpoints are not commit-addressed. Check both branches after collecting
  // context so a racing push or base update cannot make an inconsistent review snapshot.
  const last = await readApi(api, pull, beforeRead);
  if (!isDeepStrictEqual(prState(last), pr)) throw new Error('PR changed while loading inline context; refresh and review again');
  // Deleting the only comment removes its conversation, which can be the last unresolved one an armed auto-merge waits for.
  return { pr: inline.kind === 'delete' && inline.thread.length === 1 ? { ...pr, ...armedAutoMerge(last) } : pr, inline };
}

/** A provided credential scope is authoritative; injected API-only clients stay offline. */
export function createInlineReviews(deps: { api: InlineReviewApi; withCredential?: CredentialScope<InlineReviewApi> }) {
  const scoped = credentialScope(deps.api, deps.withCredential);
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}): Promise<Record<string, any>> {
    validateOperation(type, target, fields);
    const saved = structuredClone(fields);
    const check = async () => {
      await beforeRead();
      if (!isDeepStrictEqual(fields, saved)) throw new Error('inline review selectors changed while loading; submit or save the intended request');
    };
    return scoped(api => snapshotBound(api, type, repo, target, saved, check), check);
  }
  async function execute(r: GateRequest, beforeWrite?: () => Promise<void>, beforeRead?: () => Promise<void>): Promise<string> {
    if (r.status !== 'approved' || !r.operation) throw new Error('inline review execution requires normal Gate human approval');
    const { fields: f } = validateOperation(r.type, r.operation.target, r.operation.draft);
    if (f.commit !== r.operation.original.commit) throw new Error('the submitted review commit cannot be changed; submit a new request');
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, original: r.operation?.original, draft: r.operation?.draft, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
    const saved = structuredClone(capture());
    const assertSaved = () => { if (r.status !== 'approved' || !isDeepStrictEqual(capture(), saved)) throw new Error('inline review approval or saved request changed'); };
    const checkRead = async () => { assertSaved(); await (beforeRead ?? beforeWrite)?.(); assertSaved(); };
    const checkWrite = async () => { assertSaved(); await beforeWrite?.(); assertSaved(); };
    return scoped(async api => {
      // Use this scope's client for every contextual read and the single mutation.
      const live = await snapshotBound(api, saved.type, saved.repo, saved.target!, f, checkRead);
      if (!isDeepStrictEqual(live, saved.snapshot)) throw new Error('inline review context changed; refresh and review again before approving');
      const root = `repos/${saved.repo}`;
      if (saved.type === 'pr.review-comment') return (await api(`${root}/pulls/${saved.target}/comments`, 'POST', { body: f.body, commit_id: f.commit, ...inlineTarget(f) }, checkWrite)).html_url;
      if (saved.type === 'pr.review-reply') return (await api(`${root}/pulls/${saved.target}/comments/${f.comment}/replies`, 'POST', { body: f.body }, checkWrite)).html_url;
      if (saved.type === 'pr.review-comment-edit') return (await api(`${root}/pulls/comments/${f.comment}`, 'PATCH', { body: f.body }, checkWrite)).html_url;
      if (saved.type === 'pr.review-comment-delete') {
        await api(`${root}/pulls/comments/${f.comment}`, 'DELETE', undefined, checkWrite);
        return saved.snapshot!.pr.html_url;
      }
      throw new Error(`unsupported inline review operation: ${saved.type}`);
    }, checkRead);
  }
  return { snapshot, execute };
}
const production = createInlineReviews({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const snapshot = production.snapshot;
export const execute = production.execute;
