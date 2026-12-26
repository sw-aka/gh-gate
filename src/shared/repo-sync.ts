import type { OperationFields, OperationSpec } from './operations.ts';
import { REPO_RE, isSafeBranch } from './validate.ts';

export const REPO_SYNC_OPERATIONS: Record<string, OperationSpec> = {
  'repo.sync': { title: 'Sync repository branch', group: 'Code', target: 'none', destructive: true, fields: [
    { key: 'destination', label: 'Destination repository (owner/repo)', kind: 'text', required: true, refreshOnChange: true },
    { key: 'source', label: 'Source repository (owner/repo)', kind: 'text', required: true, refreshOnChange: true },
    { key: 'branch', label: 'Branch in both repositories', kind: 'text', refreshOnChange: true, hint: 'Omit to use the source default branch. Save to resolve and review exact refs.' },
    { key: 'force', label: 'Hard reset destination to the reviewed source commit', kind: 'boolean', refreshOnChange: true },
  ] },
};
export function syncRepository(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 200 || !REPO_RE.test(raw)) throw new Error('repo sync requires github.com owner/repo selectors');
  return raw.toLowerCase();
}
export function validateRepoSync(fields: OperationFields): void {
  fields.source = syncRepository(fields.source);
  fields.destination = syncRepository(fields.destination);
  if (fields.source === fields.destination) throw new Error('repo sync requires distinct source and destination repositories');
  if (fields.branch !== undefined && (typeof fields.branch !== 'string' || !isSafeBranch(fields.branch))) throw new Error('repo sync requires a valid branch name, or omit --branch');
  if (fields.force !== undefined && typeof fields.force !== 'boolean') throw new Error('repo sync force must be boolean');
}
export async function ensureRepoSyncScope(fields: Record<string, unknown>, allowed: (repo: string) => Promise<void>): Promise<void> {
  await allowed(syncRepository(fields.destination));
  await allowed(syncRepository(fields.source));
}
