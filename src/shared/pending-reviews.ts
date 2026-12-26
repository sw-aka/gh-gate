import type { OperationFields, OperationSpec } from './operations.ts';
import { isReviewId } from './review-lifecycle.ts';
import { SHA_RE } from './validate.ts';
import { parsePendingReviewComments } from './pending-review-comments.ts';
export { samePendingReviewCommentAnchors } from './pending-review-comments.ts';

export const PENDING_REVIEW_BODY_LIMIT = 65536;
export const PENDING_REVIEW_EVENTS = ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'] as const;
export type PendingReviewEvent = typeof PENDING_REVIEW_EVENTS[number];
const review = { key: 'review', label: 'Own pending review database ID', kind: 'text', required: true } as const;
const body = { key: 'body', label: 'Exact review summary', kind: 'markdown', required: true, allowEmpty: true } as const;
export const PENDING_REVIEW_OPERATIONS: Record<string, OperationSpec> = {
  'pr.review-start': { title: 'Start pending pull request review', group: 'Pull requests', target: 'number', fields: [
    { key: 'commit', label: 'Current PR head commit (full SHA)', kind: 'text', required: true }, body,
    { key: 'comments', label: 'Private inline comment batch (JSON)', kind: 'json', hint: 'Up to 20 modern line/range comments; omitted means summary only.' }] },
  'pr.review-submit': { title: 'Publish entire pending review', group: 'Pull requests', target: 'number', fields: [review,
    { key: 'event', label: 'Review decision', kind: 'choice', required: true, choices: [...PENDING_REVIEW_EVENTS] }, body] },
  'pr.review-discard': { title: 'Discard entire pending review', group: 'Pull requests', target: 'number', destructive: true, fields: [review] },
};
export const isPendingReview = (type: string): boolean => Object.hasOwn(PENDING_REVIEW_OPERATIONS, type);
export type PendingReviewFields = OperationFields & { review?: string; commit?: string; body?: string; comments?: string; event?: PendingReviewEvent };

export interface PendingReviewStartTarget {
  readonly repo: string;
  readonly pr: number;
  readonly prId: number;
  readonly reviewId: number;
  readonly nodeId: string;
  readonly viewerId: number;
  readonly commit: string | null;
  readonly url: string;
}
export interface PendingReviewStartProgress {
  readonly version: 1;
  readonly created: PendingReviewStartTarget | null;
  readonly outcome: 'not-dispatched' | 'uncertain' | 'confirmed';
  readonly error: string | null;
}

export function validatePendingReviewOperation(type: string, target: unknown, raw: unknown): { target: string; fields: PendingReviewFields } {
  if (!isPendingReview(type)) throw new Error(`unsupported pending review operation: ${type}`);
  if (typeof target !== 'string' || !/^[1-9]\d{0,9}$/.test(target)) throw new Error('target must be a positive PR number');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('pending review fields must be an object');
  const f = raw as Record<string, unknown>, spec = PENDING_REVIEW_OPERATIONS[type];
  for (const key of Object.keys(f)) if (!spec.fields.some((field) => field.key === key)) throw new Error(`unsupported pending review field: ${key}`);
  if (type === 'pr.review-start') {
    if (typeof f.commit !== 'string' || !SHA_RE.test(f.commit)) throw new Error('commit must be the full lowercase 40-character PR head SHA');
    parsePendingReviewComments(f.comments as string | undefined);
  } else if (!isReviewId(f.review)) throw new Error('review must be a canonical positive safe-integer database ID');
  if (type !== 'pr.review-discard' && (typeof f.body !== 'string' || f.body.includes('\0') || new TextEncoder().encode(f.body).length > PENDING_REVIEW_BODY_LIMIT)) throw new Error('an explicit review body is required (empty is allowed), at most 65536 UTF-8 bytes');
  if (type === 'pr.review-submit' && !PENDING_REVIEW_EVENTS.includes(f.event as PendingReviewEvent)) throw new Error('event must be COMMENT, APPROVE or REQUEST_CHANGES');
  return { target, fields: Object.fromEntries(spec.fields.filter(({ key }) => f[key] !== undefined).map(({ key }) => [key, f[key]])) as PendingReviewFields };
}
