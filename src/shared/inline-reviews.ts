import type { OperationFields, OperationSpec } from './operations.ts';

export type ReviewSide = 'LEFT' | 'RIGHT';
export interface InlineTarget {
  path: string;
  line: number;
  side: ReviewSide;
  start_line?: number;
  start_side?: ReviewSide;
}
export interface ReviewDiffRow {
  kind: 'context' | 'addition' | 'deletion' | 'metadata';
  old: number | null;
  new: number | null;
  text: string;
  hunk: number;
  selected?: boolean;
}

const commit = { key: 'commit', label: 'Reviewed PR head commit', kind: 'text' as const, required: true };
const body = { key: 'body', label: 'Review comment', kind: 'markdown' as const, required: true };
const comment = { key: 'comment', label: 'Review comment ID', kind: 'number' as const, required: true };
export const INLINE_OPERATIONS: Record<string, OperationSpec> = {
  'pr.review-comment': { title: 'Add inline review comment', group: 'Pull requests', target: 'number', fields: [
    body, commit, { key: 'path', label: 'File path', kind: 'text', required: true },
    { key: 'line', label: 'End line', kind: 'number', required: true },
    { key: 'side', label: 'Diff side', kind: 'choice', choices: ['LEFT', 'RIGHT'], required: true },
    { key: 'start-line', label: 'Start line', kind: 'number' },
    { key: 'start-side', label: 'Start side', kind: 'choice', choices: ['LEFT', 'RIGHT'] },
  ] },
  'pr.review-reply': { title: 'Reply to inline review comment', group: 'Pull requests', target: 'number', fields: [body, commit, comment] },
  'pr.review-comment-edit': { title: 'Edit inline review comment', group: 'Pull requests', target: 'number', fields: [body, commit, comment] },
  'pr.review-comment-delete': { title: 'Delete inline review comment', group: 'Pull requests', target: 'number', destructive: true, fields: [commit, comment] },
};
export const isInlineReview = (type: string) => Object.hasOwn(INLINE_OPERATIONS, type);

/** Called after the shared catalog's primitive validation, on CLI and daemon inputs. */
export function validateInlineReview(type: string, fields: OperationFields): void {
  if (!isInlineReview(type)) return;
  if (!/^[0-9a-f]{40}$/.test(String(fields.commit))) throw new Error('commit must be the full lowercase PR head SHA');
  if (fields.body !== undefined && !String(fields.body).trim()) throw new Error('review comment body cannot be empty');
  if (type !== 'pr.review-comment') return;
  const path = String(fields.path);
  if (path.startsWith('/') || path.includes('\\') || /[\x00-\x1f\x7f]/.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('path must be an exact repository-relative file path');
  const start = fields['start-line'], side = fields['start-side'];
  if ((start === undefined) !== (side === undefined)) throw new Error('start-line and start-side must be supplied together');
  // Same-side ranges are deliberately conservative: no ambiguous cross-side selections.
  if (start !== undefined && (side !== fields.side || Number(start) >= Number(fields.line))) throw new Error('a range must start before its end line on the same side');
  if (start !== undefined && Number(fields.line) - Number(start) > 1000) throw new Error('review ranges may span at most 1001 lines');
}

export function inlineTarget(fields: OperationFields): InlineTarget {
  return { path: String(fields.path), line: Number(fields.line), side: fields.side as ReviewSide,
    ...(fields['start-line'] !== undefined ? { start_line: Number(fields['start-line']), start_side: fields['start-side'] as ReviewSide } : {}) };
}
