import type { OperationFields, OperationSpec } from './operations.ts';
import { isRepoOwner, repoNameProblem } from './repo-create.ts';

export const REPO_FORK_OPERATIONS: Record<string, OperationSpec> = {
  'repo.fork': { title: 'Fork repository', group: 'Code', target: 'none', fields: [
    { key: 'source', label: 'Source repository (owner/repo)', kind: 'text', required: true, refreshOnChange: true },
    { key: 'owner', label: 'Destination owner', kind: 'text', required: true, refreshOnChange: true },
    { key: 'name', label: 'Fork name', kind: 'text', required: true, refreshOnChange: true },
    { key: 'default-branch-only', label: 'Copy only the default branch', kind: 'boolean', refreshOnChange: true },
  ] },
};
export function forkSource(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('fork source must be github.com owner/repo');
  const parts = raw.split('/');
  if (parts.length !== 2 || !isRepoOwner(parts[0]) || repoNameProblem(parts[1])) throw new Error('fork source must be github.com owner/repo');
  return raw.toLowerCase();
}
export function forkDestination(fields: Record<string, unknown>): string {
  if (!isRepoOwner(fields.owner)) throw new Error('fork destination requires a user or organization login');
  const problem = repoNameProblem(fields.name); if (problem) throw new Error(problem);
  return `${fields.owner}/${fields.name}`.toLowerCase();
}
export function validateRepoFork(fields: OperationFields): void {
  fields.source = forkSource(fields.source);
  const destination = forkDestination(fields);
  if (fields.source === destination || fields.source.split('/')[0] === String(fields.owner).toLowerCase()) throw new Error('fork requires a different owner namespace from the source');
  if (fields['default-branch-only'] !== undefined && typeof fields['default-branch-only'] !== 'boolean') throw new Error('default-branch-only must be boolean');
}
export async function ensureRepoForkScope(fields: Record<string, unknown>, allowed: (repo: string) => Promise<void>): Promise<void> {
  await allowed(forkSource(fields.source));
  await allowed(forkDestination(fields));
}
export function forkBody(fields: OperationFields, organization: boolean) {
  return { name: fields.name, default_branch_only: fields['default-branch-only'] === true, ...(organization ? { organization: fields.owner } : {}) };
}

/** Daemon-owned dispatch evidence; never accepted from caller input. */
export type ForkProgress = { dispatchedAt: string; accepted?: { id: number; node_id: string; created_at: string }; settings?: Record<string, unknown> };
