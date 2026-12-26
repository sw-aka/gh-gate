import { REPO_RE } from './validate.ts';
import { parseGrants, type PushGrant } from './push-grants.ts';

/** What stands in for a rule id when a read ran without asking and no repository rule covers it. */
export const PUBLIC_READS = 'public-repository';
export const ALL_READS = 'all-repositories';
/** How a request that nobody was asked about is described: to the agent, and in its history. */
export function approvedWithoutAsking(ruleId: string): string {
  if (ruleId === PUBLIC_READS) return 'allowed without asking: GitHub shows this to everybody, and it was read without a login';
  if (ruleId === ALL_READS) return 'allowed without asking: the human allows reading all repositories';
  return `automatically approved by repository rule ${ruleId}`;
}

// Up to 20 grants of four lists of 50 patterns each.
export const APPROVAL_RESPONSE_LIMIT = 1024 * 1024;
export const APPROVAL_LIMITATIONS = [
  'These are current configured operations, not a guarantee that a request will execute. Rules may change after this read.',
  'gh-gate push runs automatically only under a listed push grant, within its branches, new or existing branch setting and expiry. A listed stack.create or stack.sync also pushes the branches of its stack without a grant, but never the default branch.',
  'Force-with-lease pushes need a grant that allows force, and the default branch only when that grant names it exactly. Stack rewrites and other forced writes require individual approval.',
  'Existing pending requests and recovery requests require individual approval. Failed or interrupted requests are never replayed automatically.',
  'Repository access, pinned state, credentials and operation prerequisites are still checked. GitHub token permissions are not checked by this command.',
  'Only the human can change these rules. Propose a change with gh-gate approvals request; it waits for individual approval.',
] as const;

export interface RepositoryApprovals {
  schemaVersion: 2;
  scope: 'repository-automatic-approvals';
  repo: string;
  operations: string[];
  pushGrants: PushGrant[];
  advisory: true;
  githubPermissions: 'not-checked';
  limitations: string[];
}

export function approvalRepository(value: unknown): string {
  if (typeof value !== 'string' || value.length > 200 || value !== value.trim() || !REPO_RE.test(value)) {
    throw new Error('use an exact owner/repository with --repo (no URL or wildcard)');
  }
  return value.toLowerCase();
}

/** `git.push` is listed while any push grant exists, so older readers of `operations` still see it. */
export function repositoryApprovals(repo: string, operations: readonly string[], pushGrants: readonly PushGrant[] = []): RepositoryApprovals {
  const listed = operations.filter(type => type !== 'git.push');
  return { schemaVersion: 2, scope: 'repository-automatic-approvals', repo,
    operations: [...listed, ...(pushGrants.length ? ['git.push'] : [])].sort(), pushGrants: structuredClone([...pushGrants]),
    advisory: true, githubPermissions: 'not-checked', limitations: [...APPROVAL_LIMITATIONS] };
}

/** Validate the bounded local-socket response before displaying it as policy evidence. */
export function parseRepositoryApprovals(raw: unknown, repo: string): RepositoryApprovals {
  const fail = () => { throw new Error('running daemon returned invalid automatic approval information; rules are unknown'); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail();
  const value = raw as Record<string, unknown>;
  const keys = ['schemaVersion', 'scope', 'repo', 'operations', 'pushGrants', 'advisory', 'githubPermissions', 'limitations'];
  if (Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))
    || value.schemaVersion !== 2 || value.scope !== 'repository-automatic-approvals' || value.repo !== repo
    || value.advisory !== true || value.githubPermissions !== 'not-checked'
    || !Array.isArray(value.operations) || value.operations.length > 256
    || value.operations.some(type => typeof type !== 'string' || type !== type.trim() || !/^[a-z][a-z-]*\.[a-z][a-z-]*$/.test(type) || type.length > 100)
    || new Set(value.operations).size !== value.operations.length
    || JSON.stringify(value.limitations) !== JSON.stringify(APPROVAL_LIMITATIONS)) return fail();
  let grants: PushGrant[];
  try { grants = parseGrants(value.pushGrants); } catch { return fail(); }
  if (value.operations.includes('git.push') !== grants.length > 0) return fail();
  return repositoryApprovals(repo, value.operations as string[], grants);
}
