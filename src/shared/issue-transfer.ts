import type { OperationFields, OperationSpec } from './operations.ts';
import { REPO_RE } from './validate.ts';

export const ISSUE_TRANSFER_OPERATIONS: Record<string, OperationSpec> = {
  'issue.transfer': { title: 'Transfer issue to another repository', group: 'Issues', target: 'number', destructive: true, fields: [
    { key: 'destination', label: 'Destination repository (owner/repo)', kind: 'text', required: true, refreshOnChange: true,
      hint: 'Save to reload both repositories and review metadata loss, visibility and the moving issue. The destination number is assigned by GitHub.' },
  ] },
};
export function transferRepository(value: unknown): string {
  if (typeof value !== 'string' || value.length > 200 || !REPO_RE.test(value)) throw new Error('issue transfer requires a github.com owner/repo selector');
  return value.toLowerCase();
}
export function validateIssueTransfer(target: string, fields: OperationFields): void {
  if (!/^[1-9]\d*$/.test(target) || Number(target) > 2147483647) throw new Error('issue transfer requires a positive GraphQL issue number');
  fields.destination = transferRepository(fields.destination);
}
/** Call before credential capture and every read/write, including edited selectors. */
export async function ensureIssueTransferScope(repo: string, fields: Record<string, unknown>, allowed: (repo: string) => Promise<void>): Promise<void> {
  const source = transferRepository(repo), destination = transferRepository(fields.destination);
  if (source === destination) throw new Error('issue transfer requires distinct repositories');
  await allowed(source); await allowed(destination);
}
