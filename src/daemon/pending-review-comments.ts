import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { reviewContext } from './inline-reviews.ts';
import { REPO_RE, SHA_RE } from '../shared/validate.ts';
import { parsePendingReviewComments, pendingReviewCommentAnchor, pendingReviewCommentInput, PENDING_REVIEW_COMMENT_LIMITS, samePendingReviewCommentAnchors } from '../shared/pending-review-comments.ts';
import type { PendingReviewCommentInput, PreparedPendingReviewComment, PendingReviewStartProposal } from '../shared/pending-review-comments.ts';
import type { OperationFields } from '../shared/operations.ts';
import { validatePendingReviewOperation } from '../shared/pending-reviews.ts';

export type PendingReviewApi = (path: string, method?: string, data?: unknown, beforeWrite?: () => Promise<void>) => Promise<any>;
export const PENDING_REVIEW_FILE_LIMITS = Object.freeze({ pages: 30, pageSize: 100, pageBytes: 2 * 1024 * 1024, patchBytes: 1024 * 1024 });

export function immutablePendingReviewEvidence<T>(value: T): T {
  const cloned = structuredClone(value);
  const freeze = (entry: any) => {
    if (entry && typeof entry === 'object') { Object.values(entry).forEach(freeze); Object.freeze(entry); }
  };
  freeze(cloned);
  return cloned;
}

/** One complete bounded file scan per pass, including when several comments share a file. */
export async function preparePendingReviewComments(api: PendingReviewApi, repo: string, target: string, json?: string): Promise<PreparedPendingReviewComment[]> {
  if (!REPO_RE.test(repo) || repo.length > 255 || !/^[1-9]\d{0,9}$/.test(target)) throw new Error('invalid pending comment repository or PR');
  const comments = parsePendingReviewComments(json);
  if (!comments.length) return [];
  const wanted = new Set(comments.map(comment => comment.path));
  const selected = new Map<string, any>(), seen = new Set<string>(), L = PENDING_REVIEW_FILE_LIMITS;
  let complete = false;
  for (let page = 1; page <= L.pages; page++) {
    const files = await api(`repos/${repo}/pulls/${target}/files?per_page=${L.pageSize}&page=${page}`);
    if (!Array.isArray(files) || files.length > L.pageSize || Buffer.byteLength(JSON.stringify(files)) > L.pageBytes) throw new Error('invalid or oversized pending review files page');
    for (const file of files) {
      if (typeof file?.filename !== 'string' || !file.filename || seen.has(file.filename)) throw new Error('duplicate or invalid pending review file identity');
      seen.add(file.filename);
      if (!wanted.has(file.filename)) continue;
      if (typeof file.sha !== 'string' || !SHA_RE.test(file.sha) || !['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'].includes(file.status)
        || file.previous_filename !== undefined && (typeof file.previous_filename !== 'string' || !file.previous_filename || /[\x00-\x1f\x7f]/.test(file.previous_filename))
        || typeof file.patch !== 'string' || Buffer.byteLength(file.patch) > L.patchBytes) throw new Error('invalid or unsupported pending comment file context');
      selected.set(file.filename, file);
    }
    if (files.length < L.pageSize) { complete = true; break; }
  }
  // GitHub caps this endpoint at 3000 files. A full final page cannot establish
  // completeness, so conservatively refuse rather than silently review a prefix.
  if (!complete) throw new Error('pending review file pagination is incomplete at the 3000-file bound');
  const result = comments.map(comment => {
    const file = selected.get(comment.path);
    if (!file) throw new Error('pending comment file is not in the current PR diff');
    return { ...comment, file: { filename: file.filename as string, previous_filename: file.previous_filename ?? null, sha: file.sha as string, status: file.status as string,
      patchSha256: createHash('sha256').update(file.patch).digest('hex') }, rows: reviewContext(file.patch, comment) };
  });
  if (Buffer.byteLength(JSON.stringify(result)) > PENDING_REVIEW_COMMENT_LIMITS.evidenceBytes) throw new Error('complete proposed pending comment evidence exceeds 1 MiB');
  return immutablePendingReviewEvidence(result);
}

/** No reads: content saves preserve every reviewed remote identity, patch and row. */
export function withPendingReviewStartContent(saved: Record<string, any>, fields: OperationFields): Record<string, any> {
  const pending = saved?.pendingReview;
  if (pending?.kind !== 'start' || !pending.proposed || !Array.isArray(pending.proposed.comments)) throw new Error('Refresh GitHub state before saving this older pending review start');
  const { fields: f } = validatePendingReviewOperation('pr.review-start', String(saved.pr?.number), fields);
  if (f.commit !== pending.commit || f.commit !== saved.pr?.head?.sha) throw new Error('submitted review commit cannot be changed; submit a new request');
  const previous = JSON.stringify(pending.proposed.comments.map(pendingReviewCommentInput));
  if (!samePendingReviewCommentAnchors(previous, f.comments)) throw new Error('pending comment anchors changed; save and review fresh context');
  const comments = parsePendingReviewComments(f.comments);
  const proposed: PendingReviewStartProposal = { body: f.body!, comments: pending.proposed.comments.map((comment: PreparedPendingReviewComment, index: number) => ({ ...comment, body: comments[index].body })) };
  if (Buffer.byteLength(JSON.stringify(proposed.comments)) > PENDING_REVIEW_COMMENT_LIMITS.evidenceBytes) throw new Error('complete proposed pending comment evidence exceeds 1 MiB');
  return immutablePendingReviewEvidence({ ...saved, pendingReview: { ...pending, proposed } });
}

/** Order is not a server guarantee. No legacy-position inference or missing comments. */
export function assertCreatedPendingReviewComments(actual: readonly any[], proposed: readonly PendingReviewCommentInput[], commit: string): void {
  if (actual.length !== proposed.length) throw new Error('created private comment count does not match the reviewed batch');
  const expected = new Map(proposed.map(comment => [JSON.stringify(pendingReviewCommentAnchor(comment)), comment.body]));
  const seen = new Set<string>();
  for (const comment of actual) {
    if (comment.commit_id !== commit || comment.original_commit_id !== commit || comment.in_reply_to_id !== null || comment.subject_type !== null && comment.subject_type !== 'line') throw new Error('created private comment commit or subject does not match');
    const key = JSON.stringify(pendingReviewCommentAnchor(comment));
    if (!expected.has(key) || seen.has(key) || expected.get(key) !== comment.body) throw new Error('created private comment body or modern anchor does not match');
    // New comments cannot already describe a different original line range.
    if (comment.original_line !== null && comment.original_line !== comment.line
      || comment.original_start_line !== null && comment.original_start_line !== comment.start_line) throw new Error('created private comment original anchor does not match');
    seen.add(key);
  }
  if (!isDeepStrictEqual([...seen].sort(), [...expected.keys()].sort())) throw new Error('created private comment batch is incomplete');
}
