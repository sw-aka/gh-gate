// Auto-merge: GitHub merges a pull request by itself once its last requirement is met. A request that
// can meet that requirement (new commits, a resolved conversation, a green rerun) can therefore merge
// it without another approval. The reviewed snapshot records it, so the page can say so and a later
// switch-on is a changed state. ui/risk.js (autoMergeNotice) mirrors canTriggerAutoMerge.
import { isDeepStrictEqual } from 'node:util';
import type { OperationFields } from '../shared/operations.ts';
import { REPO_RE, isSafeBranch } from '../shared/validate.ts';
import * as github from './github.ts';

export interface AutoMerge { method: string; enabled_by: string | null }
/** The open pull requests from one branch that have auto-merge on. */
export interface BranchAutoMerge {
  pulls: (AutoMerge & { number: number; base: string })[];
  /** GitHub gave no complete answer: `pulls` is only a lower bound. */
  unknown?: true;
  /** The repository is a fork: pull requests from the branch in this parent (null: not named) are not read. */
  fork?: string | null;
}

/** For a pull request as REST returns it. Only recorded when it is on, so other requests keep their shape. */
export function armedAutoMerge(pr: any): { auto_merge?: AutoMerge } {
  return pr?.auto_merge ? { auto_merge: { method: String(pr.auto_merge.merge_method ?? ''), enabled_by: pr.auto_merge.enabled_by?.login ?? null } } : {};
}

/**
 * The parent of a fork as GitHub names it: undefined for a repository that is not a fork, null for
 * a fork whose parent GitHub does not name.
 */
export function forkParent(info: any): string | null | undefined {
  if (info?.fork !== true && (info?.parent === undefined || info?.parent === null)) return undefined;
  const parent = info.parent?.full_name;
  return typeof parent === 'string' && REPO_RE.test(parent) ? parent : null;
}

const PAGE = 100;
/**
 * One read of the open pull requests of this repository whose head is `branch` (with `sha`: at that
 * commit). Nothing is recorded when none has auto-merge on. It never throws: without a usable answer,
 * or with a full page (there can be more), the result is `unknown` and the page says so. The error is
 * dropped, because the agent must not learn what the human's login can or cannot read.
 */
export async function branchAutoMerge(repo: string, branch: string, info: any, opts: { api?: (path: string) => Promise<any>; sha?: string } = {}): Promise<{ autoMerge?: BranchAutoMerge }> {
  const parent = forkParent(info), found: BranchAutoMerge = { pulls: [] };
  try {
    const raw = await (opts.api ?? github.api)(`repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${repo.split('/')[0]}:${branch}`)}&per_page=${PAGE}`);
    if (!Array.isArray(raw) || raw.length > PAGE) throw new Error('invalid list');
    for (const pr of raw) {
      // GitHub ignores a filter it does not understand, so each entry must itself match it.
      if (!Number.isSafeInteger(pr?.number) || pr.number < 1 || pr.state !== 'open' || pr.head?.ref !== branch || !isSafeBranch(pr.base?.ref) || pr.auto_merge === undefined) throw new Error('invalid pull request');
      // The filter names the owner, not the repository: a fork of the same owner can have this branch too.
      if (pr.head.repo?.id !== info.id || (opts.sha !== undefined && pr.head.sha !== opts.sha) || !pr.auto_merge) continue;
      found.pulls.push({ number: pr.number, base: pr.base.ref, ...armedAutoMerge(pr).auto_merge! });
    }
    found.pulls.sort((a, b) => a.number - b.number);
    if (raw.length === PAGE) found.unknown = true;
  } catch { found.pulls = []; found.unknown = true; }
  if (parent !== undefined) found.fork = parent;
  return found.pulls.length || found.unknown || parent !== undefined ? { autoMerge: found } : {};
}

/**
 * Before the live state is compared with the reviewed one: keeps the reviewed value where a missing
 * answer explains the difference. The page already said "not known" and GitHub now names nothing new;
 * or the request is approved, which checked it, and a failed read must not fail the write. A pull
 * request with auto-merge on that the page did not name always stays a difference.
 */
export function settleAutoMerge(live: Record<string, any>, saved: Record<string, any>, approved: boolean): void {
  const now: BranchAutoMerge | undefined = live.autoMerge, was: BranchAutoMerge | undefined = saved.autoMerge;
  const named = (now?.pulls ?? []).every((p) => was?.pulls.some((q) => isDeepStrictEqual(p, q)));
  if (named && (was?.unknown || (approved && now?.unknown))) { if (was) live.autoMerge = was; else delete live.autoMerge; }
  if (live.actions && saved.actions) settleAutoMerge(live.actions, saved.actions, approved);
  if (Array.isArray(live.runs) && Array.isArray(saved.runs)) live.runs.forEach((run: any, i: number) => { if (saved.runs[i]) settleAutoMerge(run, saved.runs[i], approved); });
}

/** The pull request fields a required check can look at. */
const CHECKED_EDITS = ['title', 'body', 'base', 'add-label', 'remove-label'];
/**
 * Whether approving can make GitHub merge a pull request by itself, from what was reviewed. An
 * unanswered read counts, since nobody can say it cannot. The unread parent of a fork does not.
 */
export function canTriggerAutoMerge(type: string, draft: OperationFields, snapshot: Record<string, any> | undefined): boolean {
  if (!snapshot) return false; // a repository read has none
  if ((type === 'pr.review' || type === 'pr.review-submit') && draft.event !== 'APPROVE') return false;
  if (type === 'pr.edit' && !CHECKED_EDITS.some((key) => draft[key] !== undefined)) return false;
  const pulls = [snapshot.pr, ...(Array.isArray(snapshot.branches) ? snapshot.branches.map((b: any) => b?.pr?.pr) : [])];
  const lists: (BranchAutoMerge | undefined)[] = [snapshot.autoMerge, snapshot.actions?.autoMerge, ...(snapshot.actions?.runs ?? []).map((run: any) => run?.autoMerge)];
  return pulls.some((pr) => pr?.auto_merge) || lists.some((list) => list && (list.unknown || list.pulls.length > 0));
}
