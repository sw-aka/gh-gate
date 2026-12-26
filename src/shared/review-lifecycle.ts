import type { OperationFields, OperationSpec } from './operations.ts';

export const REVIEW_BODY_LIMIT = 65536;
const review: OperationSpec['fields'][number] = { key: 'review', label: 'Review database ID', kind: 'text', required: true, hint: 'Changing the selected submitted review loads a fresh snapshot for approval.' };
export const REVIEW_LIFECYCLE_OPERATIONS: Record<string, OperationSpec> = {
  'pr.review-edit': { title: 'Edit pull request review', group: 'Pull requests', target: 'number', fields: [review,
    { key: 'body', label: 'New review summary', kind: 'markdown', required: true, hint: 'Supply a nonempty replacement summary. GitHub does not support clearing a submitted review summary.' }] },
  'pr.review-dismiss': { title: 'Dismiss pull request review', group: 'Pull requests', target: 'number', destructive: true, fields: [review,
    { key: 'body', label: 'Dismissal reason', kind: 'markdown', required: true }] },
};
export const operationSpecs = REVIEW_LIFECYCLE_OPERATIONS;
export const isReviewLifecycle = (type: string): boolean => Object.hasOwn(REVIEW_LIFECYCLE_OPERATIONS, type);
export interface ReviewLifecycleFields extends OperationFields { review: string; body: string }

export function isReviewId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
}

export function validateReviewLifecycleOperation(type: string, target: unknown, raw: unknown): { target: string; fields: ReviewLifecycleFields } {
  if (!isReviewLifecycle(type)) throw new Error(`unsupported review lifecycle operation: ${type}`);
  if (typeof target !== 'string' || !/^[1-9]\d{0,9}$/.test(target)) throw new Error('target must be a positive PR number');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('review lifecycle fields must be an object');
  const f = raw as Record<string, unknown>;
  for (const key of Object.keys(f)) if (key !== 'review' && key !== 'body') throw new Error(`unsupported field: ${key}`);
  if (!isReviewId(f.review)) throw new Error('review must be a positive, canonical safe-integer database ID');
  // A conservative UTF-8 bound also applies to bodies supplied through body-file.
  if (typeof f.body !== 'string' || !f.body.trim() || f.body.includes('\0') || new TextEncoder().encode(f.body).length > REVIEW_BODY_LIMIT) {
    throw new Error(`review body must be nonempty and at most ${REVIEW_BODY_LIMIT} UTF-8 bytes; clearing a submitted review summary is unsupported`);
  }
  return { target, fields: { review: f.review, body: f.body } };
}
