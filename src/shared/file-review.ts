import type { OperationFields, OperationSpec } from './operations.ts';

export const FILE_REVIEW_OPERATIONS: Record<string, OperationSpec> = {
  'pr.review-file-comment': {
    title: 'Publish whole-file review comment', group: 'Pull requests', target: 'number',
    fields: [
      { key: 'body', label: 'Public file review comment', kind: 'markdown', required: true },
      { key: 'commit', label: 'Reviewed PR head commit', kind: 'text', required: true },
      { key: 'path', label: 'Exact file path', kind: 'text', required: true },
    ],
  },
};

export const isFileReview = (type: string): boolean => Object.hasOwn(FILE_REVIEW_OPERATIONS, type);

/** Also usable before catalog integration: do not coerce or accept inline anchors. */
export function validateFileReview(type: string, fields: OperationFields): void {
  if (!isFileReview(type)) return;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('file review fields must be an object');
  for (const key of Object.keys(fields)) if (!['body', 'commit', 'path'].includes(key)) throw new Error(`unsupported file review field: ${key}`);
  if (typeof fields.commit !== 'string' || !/^[0-9a-f]{40}$/.test(fields.commit)) throw new Error('commit must be the full lowercase PR head SHA');
  if (typeof fields.body !== 'string' || !fields.body.trim() || fields.body.includes('\0') || new TextEncoder().encode(fields.body).length > 65536) throw new Error('file review body must be nonempty and at most 65536 UTF-8 bytes');
  const path = fields.path;
  if (typeof path !== 'string' || new TextEncoder().encode(path).length > 1024 || !path || path.startsWith('/') || path.includes('\\') || /[\x00-\x1f\x7f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('path must be an exact repository-relative file path of at most 1024 UTF-8 bytes');
}
