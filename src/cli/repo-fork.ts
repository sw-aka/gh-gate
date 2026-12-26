import { run } from '../shared/exec.ts';
import type { OperationFields } from '../shared/operations.ts';
import { forkSource, validateRepoFork } from '../shared/repo-fork.ts';
import { hasNoLogin } from './own-login.ts';
import { isRepoOwner } from '../shared/repo-create.ts';

export const REPO_FORK_HELP = `gh-gate repo fork [owner/repo] [--org organization] [--fork-name name] [--default-branch-only]
Request a new fork, with editable source, destination owner/name and branch scope.
Omitted source uses the caller's repository resolver. Omitted owner uses the caller's
GitHub account, or without a login here the account that approves; --owner explicitly selects a personal account or organization.
Both source and proposed destination must be allowlisted before daemon reads.
Local clone/remote changes are unsupported: --clone/--remote must be omitted or false;
--remote-name and git flags after -- are refused before submission. No local changes
are implied by omission. Clone separately with caller credentials after confirmation.
Existing forks are never adopted. Creation is asynchronous; uncertain results allow
read-only inspection, never an automatic POST retry.
--dry-run  --no-wait  --json
`;
export function assertForkLocalFlags(flags: Record<string, any>, argv: string[]): void {
  if (flags.clone === true || flags.remote === true || flags['remote-name'] !== undefined || argv.includes('--')) throw new Error('repo fork local --clone, --remote, --remote-name and git flags after -- are unsupported; no request was submitted');
  if (flags.org !== undefined && flags.owner !== undefined) throw new Error('provide --org or --owner, not both');
}
/** Null without a login here: gh-gate then forks into the account of the human who approves. */
async function callerLogin(): Promise<string | null> {
  const result = await run('gh', ['api', 'user', '--jq', '.login'], { timeoutMs: 30000, maxStdout: 4096 });
  if (hasNoLogin(result)) return null;
  if (result.code || result.truncated || !isRepoOwner(result.stdout.trim())) throw new Error('caller cannot resolve its GitHub account; specify --owner or --org (no daemon credential fallback)');
  return result.stdout.trim();
}
export async function repoForkFields(source: string, flags: Record<string, any>, login = callerLogin): Promise<OperationFields> {
  assertForkLocalFlags(flags, []);
  source = forkSource(source);
  const owner = flags.org ?? flags.owner ?? await login();
  const fields: OperationFields = { source, ...(owner === null ? {} : { owner }), name: flags['fork-name'] ?? source.split('/')[1],
    ...(flags['default-branch-only'] === undefined ? {} : { 'default-branch-only': flags['default-branch-only'] }) };
  if (owner !== null) validateRepoFork(fields);
  return fields;
}
