import type { OperationFields, OperationSpec } from './operations.ts';

// GitHub's own stacked pull requests (REST "stacks"), linked or dissolved after review.
// The pull requests and their branches are untouched; only GitHub's stack record changes.
export const NATIVE_STACK_OPERATIONS: Record<string, OperationSpec> = {
  'stack.link': { title: 'Link pull requests as a GitHub stack', group: 'Pull requests', target: 'none', fields: [{ key: 'pulls', label: 'Pull request numbers, bottom first', kind: 'list', required: true }] },
  'stack.unstack': { title: 'Unstack a GitHub stack', group: 'Pull requests', target: 'number', fields: [] },
};
export const isNativeStack = (type: string): boolean => Object.hasOwn(NATIVE_STACK_OPERATIONS, type);
export const NATIVE_STACK_LIMIT = 20;

/** Distinct PR numbers, bottom first. GitHub needs at least two to create a stack. */
export function stackPulls(value: unknown, min: number): number[] {
  if (!Array.isArray(value) || value.length < min || value.length > NATIVE_STACK_LIMIT || value.some((n) => typeof n !== 'string' || !/^[1-9]\d{0,9}$/.test(n)) || new Set(value).size !== value.length) {
    throw new Error(`provide ${min}-${NATIVE_STACK_LIMIT} distinct PR numbers in bottom-to-top order`);
  }
  return value.map(Number);
}

export function validateNativeStack(type: string, fields: OperationFields): void {
  if (type === 'stack.link') stackPulls(fields.pulls, 2);
}
