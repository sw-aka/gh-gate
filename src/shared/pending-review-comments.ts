import { validateInlineReview, type InlineTarget, type ReviewDiffRow } from './inline-reviews.ts';

/** Application bounds, not a claim about GitHub's maximum review size. */
export const PENDING_REVIEW_COMMENT_LIMITS = Object.freeze({ comments: 20, jsonBytes: 65536, bodyBytes: 65536, pathBytes: 1024, evidenceBytes: 1024 * 1024 });
export interface PendingReviewCommentInput extends InlineTarget { body: string }
export interface PreparedPendingReviewComment extends PendingReviewCommentInput {
  file: { filename: string; previous_filename: string | null; sha: string; status: string; patchSha256: string };
  rows: ReviewDiffRow[];
}
export interface PendingReviewStartProposal { body: string; comments: PreparedPendingReviewComment[] }

const bytes = (value: string) => new TextEncoder().encode(value).length;
const keys = new Set(['path', 'body', 'line', 'side', 'start_line', 'start_side']);
const positiveLine = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= 9999999999;

/** Only documented modern review-create comment fields, never API options. */
export function parsePendingReviewComments(json?: string): readonly PendingReviewCommentInput[] {
  if (json === undefined) return Object.freeze([]);
  if (typeof json !== 'string' || bytes(json) > PENDING_REVIEW_COMMENT_LIMITS.jsonBytes) throw new Error('pending comments must be JSON text of at most 65536 UTF-8 bytes');
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { throw new Error('pending comments must be a valid JSON array'); }
  // JSON.parse accepts duplicate object keys by silently keeping the last one.
  // Tokenize already-valid JSON so approval cannot conceal a second selector.
  const tokens = json.match(/"(?:\\[\s\S]|[^"\\])*"|[{}:[\],]/g) ?? [];
  const objects: Set<string>[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.startsWith('"') && tokens[i + 1] === ':') {
      const key = JSON.parse(token) as string, seen = objects.at(-1)!;
      if (seen.has(key)) throw new Error('pending comment contains duplicate JSON keys');
      seen.add(key);
    }
  }
  if (!Array.isArray(raw) || raw.length > PENDING_REVIEW_COMMENT_LIMITS.comments) throw new Error('pending comments must be an array of at most 20 comments');
  const seen = new Set<string>();
  const comments = raw.map((value): PendingReviewCommentInput => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.has(key))) throw new Error('pending comment contains unsupported fields');
    if (typeof value.path !== 'string' || !value.path || bytes(value.path) > PENDING_REVIEW_COMMENT_LIMITS.pathBytes) throw new Error('pending comment path must be an exact relative path of at most 1024 UTF-8 bytes');
    if (typeof value.body !== 'string' || !value.body.trim() || value.body.includes('\0') || bytes(value.body) > PENDING_REVIEW_COMMENT_LIMITS.bodyBytes) throw new Error('pending comment body must be nonblank, contain no NUL and fit 65536 UTF-8 bytes');
    if (!positiveLine(value.line) || !['LEFT', 'RIGHT'].includes(value.side)) throw new Error('pending comment needs a positive line and LEFT or RIGHT side');
    const hasStart = Object.hasOwn(value, 'start_line'), hasSide = Object.hasOwn(value, 'start_side');
    if (hasStart !== hasSide || hasStart && (!positiveLine(value.start_line) || !['LEFT', 'RIGHT'].includes(value.start_side))) throw new Error('pending comment range needs both a positive start_line and start_side');
    validateInlineReview('pr.review-comment', { commit: '0'.repeat(40), path: value.path, body: value.body, line: value.line, side: value.side,
      ...(hasStart ? { 'start-line': value.start_line, 'start-side': value.start_side } : {}) });
    const comment: PendingReviewCommentInput = { path: value.path, body: value.body, line: value.line, side: value.side,
      ...(hasStart ? { start_line: value.start_line, start_side: value.start_side } : {}) };
    const key = JSON.stringify(pendingReviewCommentAnchor(comment));
    if (seen.has(key)) throw new Error('duplicate pending comment anchor; combine its text into one comment');
    seen.add(key);
    return Object.freeze(comment);
  });
  if (bytes(JSON.stringify(comments)) > PENDING_REVIEW_COMMENT_LIMITS.jsonBytes) throw new Error('normalized pending comments exceed 65536 UTF-8 bytes');
  return Object.freeze(comments);
}

export function pendingReviewCommentAnchor(comment: PendingReviewCommentInput) {
  return { path: comment.path, line: comment.line, side: comment.side, start_line: comment.start_line ?? null, start_side: comment.start_side ?? null };
}

/** Order/count/anchors must match exactly; only comment bodies may change. */
export function samePendingReviewCommentAnchors(previous?: string, next?: string): boolean {
  try {
    return JSON.stringify(parsePendingReviewComments(previous).map(pendingReviewCommentAnchor)) === JSON.stringify(parsePendingReviewComments(next).map(pendingReviewCommentAnchor));
  } catch { return false; }
}

/** Strip daemon evidence before building the sole allowed API payload. */
export function pendingReviewCommentInput(comment: PendingReviewCommentInput): PendingReviewCommentInput {
  return { path: comment.path, body: comment.body, line: comment.line, side: comment.side,
    ...(comment.start_line !== undefined ? { start_line: comment.start_line, start_side: comment.start_side } : {}) };
}
