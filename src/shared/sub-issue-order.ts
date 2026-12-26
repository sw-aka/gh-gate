import type { OperationFields, OperationSpec } from './operations.ts';

export const SUB_ISSUE_ORDER_OPERATIONS: Record<string, OperationSpec> = {
  'issue.sub-reorder': {
    title: 'Reorder sub-issue', group: 'Issues', target: 'number', fields: [
      { key: 'child', label: 'Child issue number (same repository)', kind: 'number', required: true },
      { key: 'before', label: 'Move before sibling issue number', kind: 'number' },
      { key: 'after', label: 'Move after sibling issue number', kind: 'number' },
    ],
  },
};
export const isSubIssueOrder = (type: string): boolean => Object.hasOwn(SUB_ISSUE_ORDER_OPERATIONS, type);
export type SubIssueOrderFields = OperationFields & { child: number; before?: number; after?: number };

/** Requesters supply issue numbers; global IDs and routes are daemon-owned. */
export function validateSubIssueOrderOperation(type: string, target: unknown, raw: unknown): { target: string; fields: SubIssueOrderFields } {
  if (!isSubIssueOrder(type)) throw new Error(`unsupported sub-issue ordering operation: ${type}`);
  if (typeof target !== 'string' || !/^[1-9]\d{0,9}$/.test(target)) throw new Error('parent must be a positive issue number');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('sub-issue ordering fields must be an object');
  const src = raw as Record<string, unknown>;
  if (Object.keys(src).some((key) => !['child', 'before', 'after'].includes(key))) throw new Error('sub-issue ordering accepts only child, before and after issue numbers');
  const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 1 && Number(v) <= 9999999999;
  if (!integer(src.child)) throw new Error('child must be a positive issue number');
  if ((src.before !== undefined) === (src.after !== undefined)) throw new Error('provide exactly one of before or after');
  const position = src.before === undefined ? 'after' : 'before';
  if (!integer(src[position])) throw new Error(`${position} must be a positive sibling issue number`);
  if (src.child === src[position]) throw new Error('child and sibling anchor must be different issues');
  if (src.child === Number(target) || src[position] === Number(target)) throw new Error('parent cannot be its own child or sibling anchor');
  return { target, fields: { child: src.child, [position]: src[position] } as SubIssueOrderFields };
}
