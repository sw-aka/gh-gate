import type { OperationFields, OperationSpec } from './operations.ts';
import { isSafeBranch } from './validate.ts';

export const BRANCH_RENAME_OPERATIONS: Record<string, OperationSpec> = {
  'branch.rename': { title: 'Rename remote development branch', group: 'Code', target: 'name', destructive: true, fields: [
    { key: 'new-name', label: 'New remote branch name', kind: 'text', required: true,
      hint: 'Only nonfork repositories with zero forks in the whole network are supported. Saving a changed name loads fresh evidence. Local branches and upstream settings need a separate manual update.' },
  ] },
};
export const isBranchRename = (type: string): boolean => Object.hasOwn(BRANCH_RENAME_OPERATIONS, type);

/** Deliberately narrow initial scope; each component also obeys Git ref rules. */
export function isBranchRenameName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_./-]{1,255}$/.test(value) && isSafeBranch(value)
    && value.split('/').every(part => !part.endsWith('.') && !part.endsWith('.lock'));
}
export function validateBranchRename(type: string, target: unknown, fields: unknown): void {
  if (!isBranchRename(type)) throw new Error('unsupported branch rename operation');
  if (!isBranchRenameName(target)) throw new Error('source must be a safe ASCII Git branch name');
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('branch rename fields must be an object');
  for (const key of Object.keys(fields)) if (key !== 'new-name') throw new Error('unsupported branch rename field');
  const destination = (fields as OperationFields)['new-name'];
  if (!isBranchRenameName(destination)) throw new Error('new-name must be a safe ASCII Git branch name');
  if (target === destination) throw new Error('source and destination branch names must differ');
}

/** Observed only after a canonical rename response matches the approved repository and SHA.
 * It identifies the possible result, not proof that asynchronous settlement completed.
 */
export interface BranchRenameObservedTarget {
  readonly repo: string;
  readonly repositoryId: number;
  readonly repositoryNodeId: string;
  readonly oldName: string;
  readonly newName: string;
  readonly sha: string;
  readonly url: string;
}
