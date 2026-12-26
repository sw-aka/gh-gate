import { run } from '../shared/exec.ts';
import { syncRepository, validateRepoSync } from '../shared/repo-sync.ts';
import { hasNoLogin } from './own-login.ts';
import type { OperationFields } from '../shared/operations.ts';

export const REPO_SYNC_HELP = `gh-gate repo sync [destination-repository] [-R owner/repo] [-s|--source owner/repo] [-b|--branch name] [--force]
Sync one existing branch with a reviewed exact destination lease. Omitted source
resolves the destination's parent with your gh, or through gh-gate without a login here.
Omitted branch uses the source default branch. Source, destination, branch and force
are editable before approval. Both repositories must be allowed and in one fork network.
Complete bounded before/after trees and contents are required. No implicit merge,
unconditional force, local Git changes or replay after an uncertain write.
--dry-run  --no-wait  --json
`;

/** `gated` reads the repository through gh-gate when there is no login here. */
async function callerParent(repo: string, gated: (repo: string) => Promise<unknown>): Promise<unknown> {
  const result = await run('gh', ['api', `repos/${repo}`], { maxStdout: 1024 * 1024, timeoutMs: 30000 });
  if (hasNoLogin(result)) return gated(repo);
  if (result.code || result.truncated) throw new Error('caller cannot resolve the parent; provide --source owner/repo explicitly (no daemon credential fallback)');
  return JSON.parse(result.stdout);
}
export const syncParent = (gated: (repo: string) => Promise<unknown>) => (repo: string): Promise<any> => callerParent(repo, gated);

export async function repoSyncFields(destination: string, flags: Record<string, any>, readParent: (repo: string) => Promise<any>): Promise<OperationFields> {
  destination = syncRepository(destination);
  let source = flags.source;
  if (source === undefined) {
    const info = await readParent(destination);
    if (info?.full_name?.toLowerCase() !== destination || info?.fork !== true || !info.parent?.full_name) throw new Error('destination has no confirmed parent; provide --source owner/repo');
    source = info.parent.full_name;
  }
  const fields: OperationFields = { source, destination, ...(flags.branch === undefined ? {} : { branch: flags.branch }), ...(flags.force === undefined ? {} : { force: flags.force }) };
  validateRepoSync(fields);
  return fields;
}
