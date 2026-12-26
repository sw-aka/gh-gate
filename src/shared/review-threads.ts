// Type-only catalog imports keep this module safe to import from the catalog itself.
import type { OperationFields, OperationSpec } from './operations.ts';

const fields: OperationSpec['fields'] = [
  { key: 'thread', label: 'Review thread node ID', kind: 'text', required: true },
  { key: 'commit', label: 'Reviewed PR head commit', kind: 'text', required: true },
];

export const REVIEW_THREAD_OPERATIONS: Record<string, OperationSpec> = {
  'pr.thread-resolve': { title: 'Resolve review thread', group: 'Pull requests', target: 'number', fields },
  'pr.thread-unresolve': { title: 'Unresolve review thread', group: 'Pull requests', target: 'number', fields },
};
export const operationSpecs = REVIEW_THREAD_OPERATIONS;
export const isReviewThread = (type: string): boolean => Object.hasOwn(REVIEW_THREAD_OPERATIONS, type);

export interface ReviewThreadFields extends OperationFields { thread: string; commit: string }

/** Opaque ID: never decode, infer its node kind, or interpolate it into a query. */
export function isThreadNodeId(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,512}$/.test(value);
}

/** Catalog hook; self-contained until the parent registers these operations. */
export function validateReviewThread(type: string, raw: unknown): void {
  if (!isReviewThread(type)) return;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('review thread fields must be an object');
  const f = raw as Record<string, unknown>;
  for (const key of Object.keys(f)) if (key !== 'thread' && key !== 'commit') throw new Error(`unsupported field: ${key}`);
  if (!isThreadNodeId(f.thread)) throw new Error('thread must be an opaque GraphQL node ID (1–512 visible ASCII characters)');
  if (typeof f.commit !== 'string' || !/^[0-9a-f]{40}$/.test(f.commit)) throw new Error('commit must be the full lowercase PR head SHA');
}

export function validateThreadOperation(type: string, target: unknown, raw: unknown): { target: string; fields: ReviewThreadFields } {
  if (!isReviewThread(type)) throw new Error(`unsupported review thread operation: ${type}`);
  // GitHub's GraphQL number argument is a signed 32-bit Int.
  if (typeof target !== 'string' || !/^[1-9]\d{0,9}$/.test(target) || Number(target) > 2147483647) throw new Error('target must be a positive PR number within GraphQL Int bounds');
  validateReviewThread(type, raw);
  const f = raw as ReviewThreadFields;
  return { target, fields: { thread: f.thread, commit: f.commit } };
}
