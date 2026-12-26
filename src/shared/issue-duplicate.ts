import type { OperationFields, OperationSpec } from './operations.ts';

export const ISSUE_DUPLICATE_OPERATIONS: Record<string, OperationSpec> = {
  'issue.close-duplicate': {
    title: 'Close issue as duplicate', group: 'Issues', target: 'number',
    fields: [{ key: 'canonical', label: 'Canonical issue number (same repository)', kind: 'number', required: true }],
  },
};
export const isIssueDuplicate = (type: string): boolean => Object.hasOwn(ISSUE_DUPLICATE_OPERATIONS, type);
export type IssueDuplicateFields = OperationFields & { canonical: number };
/** Trusted existing identities retained after an uncertain close; no success claim. */
export interface IssueDuplicateObservedTarget {
  id: number; node_id: string; number: number; url: string; html_url: string;
  repository: string; repositoryId: number; repositoryNodeId: string;
  canonicalId: number; canonicalNodeId: string; canonicalNumber: number;
}

/** Only explicit issue numbers enter the daemon; routes and global IDs never do. */
export function validateIssueDuplicate(type: string, target: unknown, raw: unknown): { target: string; fields: IssueDuplicateFields } {
  if (!isIssueDuplicate(type)) throw new Error('unsupported issue duplicate operation');
  if (typeof target !== 'string' || !/^[1-9]\d{0,9}$/.test(target) || Number(target) > 2147483647) throw new Error('source must be a positive GraphQL Int issue number');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) throw new Error('issue duplicate fields must be a plain object');
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 1 || keys[0] !== 'canonical') throw new Error('issue duplicate accepts only the canonical issue number');
  const descriptor = Object.getOwnPropertyDescriptor(raw, 'canonical');
  const value = descriptor?.value;
  if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || !Number.isSafeInteger(value) || value < 1 || value > 2147483647) throw new Error('canonical must be a positive numeric GraphQL Int issue number');
  if (value === Number(target)) throw new Error('an issue cannot be its own canonical duplicate');
  return { target, fields: { canonical: value } };
}
