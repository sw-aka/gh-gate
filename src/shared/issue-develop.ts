import type { OperationFields, OperationSpec } from './operations.ts';
import { isSafeBranch, REPO_RE } from './validate.ts';

export const ISSUE_DEVELOP_OPERATIONS: Record<string, OperationSpec> = {
  'issue.develop': { title: 'Create and link issue development branch', group: 'Issues', target: 'number', fields: [
    { key: 'name', label: 'New branch name', kind: 'text', required: true, refreshOnChange: true,
      hint: 'An explicit unused branch name is required so the exact creation can be reviewed.' },
    { key: 'base', label: 'Base branch', kind: 'text', refreshOnChange: true,
      hint: 'Omit to resolve the destination default branch. Save pins its current ref and commit.' },
    { key: 'branch-repo', label: 'Branch destination repository', kind: 'text', required: true, refreshOnChange: true,
      hint: 'Save destination edits to check repository policy and rebuild branch evidence.' },
  ] },
};
export function developRepository(value: unknown): string {
  if (typeof value !== 'string') throw new Error('issue develop requires a github.com repository');
  const name = value.startsWith('https://github.com/') ? value.slice(19) : value;
  if (name.length > 200 || !REPO_RE.test(name)) throw new Error('issue develop requires owner/repo or https://github.com/owner/repo');
  return name.toLowerCase();
}
export function developBranch(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !isSafeBranch(value) || value.startsWith('refs/') || value === 'HEAD' || value.endsWith('.') || value.split('/').some(p => p.endsWith('.lock')) || value.length > 200)
    throw new Error('issue develop requires a safe short branch name (not HEAD or refs/...)');
}
export function validateIssueDevelop(target: string, fields: OperationFields): void {
  if (!/^[1-9]\d*$/.test(target) || Number(target) > 2147483647) throw new Error('issue develop requires a positive GraphQL issue number');
  if (!fields.name) throw new Error('issue develop requires --name; server-generated names cannot be previewed before approval yet');
  developBranch(fields.name);
  if (fields.base !== undefined) developBranch(fields.base);
  fields['branch-repo'] = developRepository(fields['branch-repo']);
}
export async function ensureIssueDevelopScope(repo: string, fields: Record<string, unknown>, allowed: (repo: string) => Promise<void>): Promise<void> {
  await allowed(developRepository(repo)); await allowed(developRepository(fields['branch-repo']));
}
export interface DevelopResult { repository: string; name: string; base: string; oid: string; issue: string; configureBase: boolean }

/** Conditional native read: reject every write/local flag, even false/empty spellings.
 * Only these known tokens can select this route; upstream gets the original argv. */
export function isDevelopList(argv: readonly string[]): boolean {
  if (argv[0] !== 'issue' || argv[1] !== 'develop') return false;
  let list = false, selectors = 0, repo = false;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list' || arg === '-l' || arg === '--list=true' || arg === '-l=true') { if (list) return false; list = true; }
    else if (arg === '--repo' || arg === '-R') { if (repo || !argv[i + 1] || argv[i + 1].startsWith('-')) return false; repo = true; i++; }
    else if (arg.startsWith('--repo=') || /^-R[^=]/.test(arg)) { if (repo) return false; repo = true; }
    else if (arg === '--help') continue;
    else if (!arg.startsWith('-') && /^(?:[1-9]\d*|https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/[1-9]\d*)$/.test(arg)) selectors++;
    else return false;
  }
  return list && selectors === 1;
}
