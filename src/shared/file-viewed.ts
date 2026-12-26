import type { OperationFields, OperationSpec } from './operations.ts';

export interface FileViewedFields extends OperationFields { commit: string; path: string }
export type FileViewedState = 'VIEWED' | 'UNVIEWED' | 'DISMISSED';
export const FILE_VIEWED_OPERATIONS: Record<string, OperationSpec> = Object.fromEntries(['viewed', 'unviewed'].map(action => [`pr.file-${action}`, {
  title: `Mark changed file as ${action}`, group: 'Pull requests', target: 'number',
  fields: [{ key: 'commit', label: 'Reviewed PR head commit', kind: 'text', required: true }, { key: 'path', label: 'Exact changed file path', kind: 'text', required: true }],
} as OperationSpec]));
export const isFileViewed = (type: string): boolean => Object.hasOwn(FILE_VIEWED_OPERATIONS, type);
export function validateFileViewed(type: string, target: unknown, fields: unknown): { target: string; fields: FileViewedFields } {
  if (!isFileViewed(type)) throw new Error('unsupported file viewed operation');
  if (typeof target !== 'string' || !/^[1-9]\d{0,9}$/.test(target) || Number(target) > 2147483647) throw new Error('file viewed target must be a canonical positive PR number within GraphQL Int bounds');
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || ![Object.prototype, null].includes(Object.getPrototypeOf(fields))) throw new Error('file viewed fields must be a plain object');
  for (const key of Reflect.ownKeys(fields)) {
    const property = Object.getOwnPropertyDescriptor(fields, key)!;
    if (typeof key !== 'string' || !['commit', 'path'].includes(key) || !property.enumerable || !Object.hasOwn(property, 'value')) throw new Error('file viewed accepts only plain commit and path values');
  }
  const f = fields as Record<string, unknown>;
  if (typeof f.commit !== 'string' || !/^[0-9a-f]{40}$/.test(f.commit)) throw new Error('commit must be the full lowercase reviewed PR head SHA');
  if (typeof f.path !== 'string' || !f.path || new TextEncoder().encode(f.path).length > 1024 || f.path.startsWith('/') || f.path.includes('\\') || /[\x00-\x1f\x7f]/.test(f.path) || f.path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('path must be an exact repository-relative path of at most 1024 UTF-8 bytes');
  return { target, fields: { commit: f.commit, path: f.path } };
}
/** Verified existing PR and viewer only; never a claim that the marker succeeded. */
export interface FileViewedObservedTarget {
  repository: string; repositoryId: number; repositoryNodeId: string;
  prId: number; prNodeId: string; prNumber: number; url: string;
  viewerId: number; viewerNodeId: string; path: string; commit: string;
}
