import * as github from './github.ts';
import { issueIdentity } from './github-identity.ts';

export interface DependencyIssue {
  id: number;
  number: number;
  title: string;
  state: string;
  html_url: string;
}

function issueSummary(repo: string, issue: any, number: number): DependencyIssue {
  if (!Number.isSafeInteger(issue?.id) || issue.id < 1 || !Number.isSafeInteger(issue.number) || issue.number < 1 || issue.pull_request) {
    throw new Error('dependency targets must be issues, not pull requests');
  }
  issueIdentity(issue, repo, number);
  return { id: issue.id, number: issue.number, title: String(issue.title ?? ''), state: String(issue.state ?? ''), html_url: String(issue.html_url ?? '') };
}

/** Only same-repository issue numbers enter this fixed-route lookup. */
export async function snapshot(repo: string, issue: { id: number; number: number }, blockerNumber: number, removing: boolean) {
  if (!Number.isSafeInteger(blockerNumber) || blockerNumber < 1 || blockerNumber === issue.number) throw new Error('blocker must be a different issue in the same repository');
  const root = `repos/${repo}/issues`;
  const blocker = issueSummary(repo, await github.api(`${root}/${blockerNumber}`), blockerNumber);
  const blockedBy = await github.allPages(`${root}/${issue.number}/dependencies/blocked_by`);
  if (blockedBy.length > 1000) throw new Error('too many dependencies to review; manage this issue on GitHub');
  const blocked_by = blockedBy.map((related) => issueSummary(repo, related, related?.number)).sort((a, b) => a.id - b.id);
  const exists = blocked_by.some((i) => i.id === blocker.id);
  if (removing && !exists) throw new Error(`issue #${issue.number} is not blocked by #${blocker.number}`);
  if (!removing && exists) throw new Error(`issue #${issue.number} is already blocked by #${blocker.number}`);
  // blocked_by is page-only context (see withoutRelationshipDisplay in operations.ts); linked is bound.
  return { blocker, linked: exists, display: { blocked_by } };
}

export async function execute(repo: string, target: string, dependency: Awaited<ReturnType<typeof snapshot>>, removing: boolean): Promise<void> {
  const path = `repos/${repo}/issues/${target}/dependencies/blocked_by`;
  if (removing) await github.api(`${path}/${dependency.blocker.id}`, 'DELETE');
  else await github.api(path, 'POST', { issue_id: dependency.blocker.id });
}
