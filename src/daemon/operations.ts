import * as releaseDeletes from './release-delete.ts';
import * as releaseUploads from './release-upload.ts';
import { generatedRelease } from '../shared/release-notes.ts';
import { assertReviewed as assertReleaseNotesReviewed } from './release-notes.ts';
import * as issueDevelop from './issue-develop.ts';
import { isLastComment } from '../shared/last-comment.ts';
import * as lastComment from './last-comment.ts';
import * as repoFork from './repo-fork.ts';
import { CLOSES_NOTHING, closingIssues } from './closing-issues.ts';
import { armedAutoMerge, branchAutoMerge, settleAutoMerge } from './auto-merge.ts';
import * as repoSync from './repo-sync.ts';
import * as issueTransfers from './issue-transfer.ts';
import * as labelClones from './label-clone.ts';
import * as labelReleases from './label-release.ts';
import { isActions } from '../shared/actions.ts';
import * as actions from './actions.ts';
import { isCollaboration } from '../shared/collaboration.ts';
import * as collaboration from './collaboration.ts';
import * as reopenComment from './reopen-comment.ts';
import * as secretDelete from './secret-delete.ts';
import { isRepoAdmin } from '../shared/repo-admin.ts';
import * as repoAdmin from './repo-admin.ts';
import { isVariable } from '../shared/variables.ts';
import * as variables from './variables.ts';
import * as issueMetadata from './issue-fields.ts';
import { isReviewCommentReaction } from '../shared/review-comment-reactions.ts';
import { httpStatus, MAY_HAVE_APPLIED } from '../shared/github-errors.ts';
import { isFileViewed } from '../shared/file-viewed.ts';
import * as fileViewed from './file-viewed.ts';
import * as reviewCommentReactions from './review-comment-reactions.ts';
import { isFileReview } from '../shared/file-review.ts';
import { isIssueDuplicate } from '../shared/issue-duplicate.ts';
import { isProject } from '../shared/projects.ts';
import * as projects from './projects.ts';
import * as issueDuplicates from './issue-duplicate.ts';
import { isCommentPin } from '../shared/comment-pin.ts';
import * as commentPins from './comment-pin.ts';
import * as fileReviews from './file-review.ts';
import { isBranchRename } from '../shared/branch-rename.ts';
import * as branchRenames from './branch-rename.ts';
import { isReleaseAssetEdit } from '../shared/release-asset-edit.ts';
import * as releaseAssetEdits from './release-asset-edit.ts';
import { isRepoCreate } from '../shared/repo-create.ts';
import * as repoCreates from './repo-create.ts';
import { isRepoEdit } from '../shared/repo-edit.ts';
import * as repoEdits from './repo-edit.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isSafeBranch } from '../shared/validate.ts';
import { operationSpec, validateOperation, type OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import * as github from './github.ts';
import * as git from './git.ts';
import * as dependencies from './issue-dependencies.ts';
import { isInlineReview, inlineTarget } from '../shared/inline-reviews.ts';
import * as inlineReviews from './inline-reviews.ts';
import { isReviewThread } from '../shared/review-threads.ts';
import * as reviewThreads from './review-threads.ts';
import { isReviewLifecycle } from '../shared/review-lifecycle.ts';
import * as reviewLifecycle from './review-lifecycle.ts';
import * as identity from './github-identity.ts';
import { isReaction } from '../shared/reactions.ts';
import * as reactions from './reactions.ts';
import { isSubIssueOrder } from '../shared/sub-issue-order.ts';
import * as subIssueOrder from './sub-issue-order.ts';
import { isNativeStack } from '../shared/native-stack.ts';
import * as nativeStacks from './native-stack.ts';
import { isPendingReview } from '../shared/pending-reviews.ts';
import * as pendingReviews from './pending-reviews.ts';
import { pendingReviewCommentInput, samePendingReviewCommentAnchors } from '../shared/pending-review-comments.ts';
import { pinPrCreationRecoveryMilestone, verifyPrCreationRecoveryWrite } from './pr-creation-recovery.ts';
import { readSnapshot, executeRead, assertReadIntent } from './repository-read.ts';
import { defaultMergeTitles, hasHiddenCharacters, mergeCommitPayload, mergeCommitProblem, mergeSetting, squashSetting, UNCONFIRMED_DELETED_HEAD, type MergeCommitSnapshot } from '../shared/merge-commit.ts';
import { fetchSnapshot, executeFetch } from './repository-fetch.ts';
import { StaleStateError } from '../shared/verification.ts';

const enc = encodeURIComponent;
const pick = (o: any, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));
const STALE_UPDATE_BRANCH = 'this update-branch request has no reviewed base branch tip; refresh and review again';
const FORK_UPDATE_BRANCH = 'PR update-branch requires the head and base to be in the same repository; update the fork branch separately';
// GitHub computes mergeability asynchronously and it moves when checks finish. For requests other
// than pr.merge and stack.merge, the reviewed revision leaves it out, so it is not a reason to go
// stale. Merge requests keep it: their approval page shows mergeable_state and the human relies on it.
// Only the exact PR paths that carry these keys are stripped; no other object is touched.
const MERGEABILITY_KEYS = ['mergeable', 'mergeable_state'];
const MERGE_REQUEST_TYPES = new Set(['pr.merge', 'stack.merge']);
export function ignoresMergeability(type: string): boolean { return !MERGE_REQUEST_TYPES.has(type); }
function withoutMergeability(snapshot: Record<string, any>): Record<string, any> {
  const strip = (pr: any) => {
    if (!pr || typeof pr !== 'object') return pr;
    const out = { ...pr };
    for (const k of MERGEABILITY_KEYS) delete out[k];
    return out;
  };
  const out: Record<string, any> = { ...snapshot };
  // Single-PR requests carry the PR at snapshot.pr. stack.sync carries each branch's whole PR
  // snapshot ({ issue, pr, reviews, stackContext }) at branches[].pr, so the PR is branches[].pr.pr.
  // stack.merge (pulls[]) is always strict, so pulls are never stripped.
  if (out.pr !== undefined) out.pr = strip(out.pr);
  if (Array.isArray(out.branches)) {
    out.branches = out.branches.map((entry: any) => (entry?.pr && typeof entry.pr === 'object' && entry.pr.pr !== undefined ? { ...entry, pr: { ...entry.pr, pr: strip(entry.pr.pr) } } : entry));
  }
  return out;
}
/** Strict by default. Callers pass ignoreMergeability only for requests where ignoresMergeability(type) holds. */
/** Repository creation keeps page-only lists (owners, full catalogs) out of the bound revision. */
function withoutRepoCreateDisplay(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const rc = (value as Record<string, any>).repoCreate;
  if (!rc || typeof rc !== 'object' || !Object.hasOwn(rc, 'display')) return value;
  const { display: _display, ...bound } = rc;
  return { ...(value as Record<string, any>), repoCreate: bound };
}
/** Project pickers and listings are page-only context; the bound project state is what the human approves. */
function withoutProjectDisplay(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const project = (value as Record<string, any>).project;
  if (!project || typeof project !== 'object' || !Object.hasOwn(project, 'display')) return value;
  const { display: _display, ...bound } = project;
  return { ...(value as Record<string, any>), project: bound };
}
/**
 * The squash title of a single-commit PR comes from a separate commit read that can fail
 * transiently. Its inputs are all bound (settings, PR title, commit count and the head SHA, whose
 * commit message cannot change), so the read's result is left out of the revision: a flaky read does
 * not make a plain merge or a titled request stale. A squash that relies on a missing title is still
 * blocked by its method-scoped prepare error, from the stored snapshot.
 */
function withoutSquashRead(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const merge = (value as Record<string, any>).mergeCommit;
  if (!merge || typeof merge !== 'object' || !merge.titles || !merge.problems) return value;
  const { single_commit_subject: _subject, ...bound } = merge;
  const { squash: _title, ...titles } = merge.titles;
  const { squash: _problem, ...problems } = merge.problems;
  return { ...(value as Record<string, any>), mergeCommit: { ...bound, titles, problems } };
}
/**
 * Issue relationship writes (sub-add, sub-remove, block-add, block-remove) bind only what decides this one
 * link: the repository, the target issue's shown fields, the child or blocker identity and shown fields
 * (the blocker's state), whether this link exists now, and for sub-add the child's current parent (the add
 * never replaces a parent, so a parent set elsewhere must be reviewed). The list of the target's OTHER links
 * is page-only context: parallel requests on one parent each change it, and this write's effect does not
 * depend on it. It is re-read on every refresh. sub-reorder keeps its full list bound (subIssueOrder).
 */
function withoutRelationshipDisplay(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  let out = value as Record<string, any>;
  for (const key of ['subIssue', 'dependency']) {
    const part = out[key];
    if (!part || typeof part !== 'object' || !Object.hasOwn(part, 'display')) continue;
    const { display: _display, ...bound } = part;
    out = { ...out, [key]: bound };
  }
  return out;
}
/** The open PR count shown with a default-branch change moves with unrelated work; it is page-only context. */
function withoutRepoEditDisplay(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const edit = (value as Record<string, any>).repoEdit;
  if (!edit || typeof edit !== 'object' || !Object.hasOwn(edit, 'display')) return value;
  const { display: _display, ...bound } = edit;
  return { ...(value as Record<string, any>), repoEdit: bound };
}
export function revision(snapshot: unknown, { ignoreMergeability = false }: { ignoreMergeability?: boolean } = {}): string {
  snapshot = withoutRelationshipDisplay(withoutSquashRead(withoutRepoEditDisplay(withoutProjectDisplay(withoutRepoCreateDisplay(snapshot)))));
  const value = ignoreMergeability && snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? withoutMergeability(snapshot as Record<string, any>) : snapshot;
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
async function optional(path: string): Promise<any> {
  try { return await github.api(path); } catch (e) { if (httpStatus(e) === 404) return null; throw e; }
}
/** Reads of one pull request that record its armed auto-merge. stack.sync reads its pull requests as pr.edit. */
const AUTO_MERGE_TYPES = new Set(['pr.review', 'pr.edit', 'pr.ready', 'pr.update-branch']);
const RELATIONSHIP_TYPES = new Set(['issue.sub-add', 'issue.sub-remove', 'issue.block-add', 'issue.block-remove']);
/** GitHub allows at most 100 sub-issues per parent issue. */
export const SUB_ISSUE_LIMIT = 100;
/** The child's current parent, possibly in another repository. GitHub answers 404 when there is none. */
async function subIssueParent(root: string, child: number): Promise<{ id: number; number: number; html_url: string } | null> {
  const parent = await optional(`${root}/issues/${child}/parent`);
  if (parent === null) return null;
  if (!Number.isSafeInteger(parent?.id) || parent.id < 1 || !Number.isSafeInteger(parent.number) || parent.number < 1) throw new Error('GitHub returned an invalid parent issue for the child');
  return { id: parent.id, number: parent.number, html_url: String(parent.html_url ?? '') };
}

/** Project name with its owner and number, so titles that repeat across owners stay distinguishable. */
function projectLabel(project: { title: string; number?: number }, owner: string | undefined): string {
  return project.number === undefined ? project.title : `${project.title} (${owner ?? 'owner'} #${project.number})`;
}

/**
 * GitHub's default merge and squash titles for a PR, from the repository's title settings, the PR
 * title, head owner and ref, and (for a single-commit squash) the commit subject. Both methods are
 * computed so switching method on the approval page needs no new read, and the result is part of
 * the reviewed revision: a changed title, head, commit or setting makes the request stale.
 */
async function mergeCommitSnapshot(info: any, root: string, target: string, pr: any): Promise<MergeCommitSnapshot> {
  const settings = { merge_commit_title: mergeSetting(info.merge_commit_title), squash_merge_commit_title: squashSetting(info.squash_merge_commit_title) };
  const settings_reported = { merge_commit_title: info.merge_commit_title != null, squash_merge_commit_title: info.squash_merge_commit_title != null };
  // A deleted head repository has no owner to name; the user's login is not GitHub's confirmed default.
  const headOwner = pr.head?.repo == null ? null : pr.head.repo.owner?.login;
  if ((headOwner !== null && (typeof headOwner !== 'string' || !headOwner)) || typeof pr.head?.ref !== 'string' || typeof pr.title !== 'string') throw new Error('could not read the PR head owner, ref or title for the merge commit title');
  const commits = pr.commits;
  if (!Number.isSafeInteger(commits) || commits < 1) throw new Error('could not read the PR commit count for the merge commit title');
  const problems: MergeCommitSnapshot['problems'] = {}, unconfirmed: MergeCommitSnapshot['unconfirmed'] = {};
  let subject: string | null = null;
  if (settings.squash_merge_commit_title === 'COMMIT_OR_PR_TITLE' && commits === 1) {
    // Only squash needs the commit subject: a failed read blocks that method, not a plain merge.
    let list: any;
    for (let attempt = 0; attempt < 2 && list === undefined; attempt++) {
      try { list = await github.api(`${root}/pulls/${target}/commits?per_page=2`); } catch { if (attempt === 1) list = null; }
    }
    if (Array.isArray(list) && list.length === 1 && list[0]?.sha === pr.head.sha && typeof list[0]?.commit?.message === 'string') subject = list[0].commit.message.split('\n')[0].replace(/\r$/, '');
    else problems.squash = "gh-gate could not read the PR's single commit to generate GitHub's default squash title. Refresh, or enter a commit title.";
  }
  const generated = defaultMergeTitles({ number: Number(target), prTitle: pr.title, headOwner, headRef: pr.head.ref, commits, singleCommitSubject: subject ?? '', mergeSetting: settings.merge_commit_title, squashSetting: settings.squash_merge_commit_title });
  const titles: MergeCommitSnapshot['titles'] = { merge: generated.merge, squash: problems.squash ? null : generated.squash };
  for (const method of ['merge', 'squash'] as const) {
    const title = titles[method];
    // The text input must show exactly what is sent, so a title with invisible characters is never generated.
    if (title !== null && hasHiddenCharacters(title)) {
      titles[method] = null;
      problems[method] = `GitHub's default ${method} title contains hidden or control characters (from the ${method === 'squash' && subject !== null ? 'commit subject' : method === 'merge' && settings.merge_commit_title === 'MERGE_MESSAGE' ? 'head branch' : 'PR title'}), so gh-gate does not generate it. Enter a commit title.`;
    }
  }
  if (headOwner === null && settings.merge_commit_title === 'MERGE_MESSAGE' && titles.merge !== null) unconfirmed.merge = UNCONFIRMED_DELETED_HEAD;
  return { settings, settings_reported, head_owner: headOwner, commits, single_commit_subject: subject, titles, problems, unconfirmed };
}

/**
 * The repository setting "Automatically delete head branches": with it on, GitHub deletes the head
 * branch of a merged pull request. Null when GitHub does not report it (it leaves the setting out
 * for accounts without enough access to the repository). It is part of a merge request's reviewed revision, so a change to the setting
 * between review and approval makes the request stale.
 */
export function deleteBranchOnMerge(info: any): boolean | null {
  return typeof info?.delete_branch_on_merge === 'boolean' ? info.delete_branch_on_merge : null;
}

const stackedMergeRefusal = (pr: string, stack: number | null) => `PR #${pr} is part of GitHub stack${stack ? ` #${stack}` : ''}, which GitHub merges only as a whole: use gh-gate stack merge --pulls with the stack's open PRs from the bottom up to #${pr}, or gh-gate stack unstack ${pr} first to merge it on its own`;

/**
 * The repository labels an issue or pull request write adds. GitHub does not document what these routes do
 * with a name the repository does not have: refuse it, drop it or create the label. A new label needs its
 * own approval (label.create), so a missing name is refused here, before anything is sent. Any other failure
 * of the lookup is thrown as it is: without a confirmed label there is no snapshot, and so no write.
 * One read for each name, at most the 50 a list can hold.
 */
async function resolveLabels(root: string, repo: string, names: string[], beforeRead?: () => Promise<void>): Promise<{ id: number; name: string }[]> {
  const found: { id: number; name: string }[] = [], missing: string[] = [];
  for (const name of new Map(names.map((n) => [nameKey(n), n])).values()) {
    let label: any;
    try { label = await github.api(`${root}/labels/${enc(name)}`, 'GET', undefined, beforeRead); }
    catch (e) { if (httpStatus(e) !== 404) throw e; missing.push(name); continue; }
    identity.labelIdentity(label, repo, name);
    found.push({ id: label.id, name: label.name });
  }
  if (missing.length) throw new Error(`${missing.length === 1 ? 'label' : 'labels'} not found in ${repo}: ${missing.join(', ')}; check the spelling, or create ${missing.length === 1 ? 'it' : 'them'} first with gh-gate label create`);
  return found;
}

/**
 * Snapshot only reviewable state, excluding counters and volatile API links. mergeCommit is false
 * for stack.merge's per-PR reads: its layers take their messages from the stack merge's own field.
 */
export async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}, readProjects = true, mergeCommit = true, guardPrReads = false): Promise<Record<string, any>> {
  await beforeRead();
  if (isLastComment(type)) return lastComment.snapshot(type, repo, target, fields, beforeRead);
  if (reopenComment.applies(type, fields)) return reopenComment.snapshot(type, repo, target, fields, beforeRead);
  if (isCollaboration(type)) return collaboration.snapshot(type, repo, target, fields, beforeRead);
  if (type === 'project.read') return projects.snapshot(repo, fields);
  if (isProject(type)) return projects.itemSnapshot(type, repo, target, fields, beforeRead);
  if (type === 'repo.read') return readSnapshot(repo, target, fields);
  if (type === 'repo.fetch') return fetchSnapshot(repo, target, fields);
  if (isRepoCreate(type)) return repoCreates.snapshot(repo, fields, beforeRead);
  if (type === 'secret.delete') return secretDelete.snapshot(type, repo, target, fields, beforeRead);
  if (isRepoAdmin(type)) return repoAdmin.snapshot(type, repo, target, fields, beforeRead);
  if (isVariable(type)) return variables.snapshot(type, repo, target, fields, beforeRead);
  if (isRepoEdit(type)) return repoEdits.snapshot(type, repo, target, fields, beforeRead);
  if (isFileViewed(type)) return fileViewed.snapshot(type, repo, target, fields, beforeRead);
  if (isReviewCommentReaction(type)) return reviewCommentReactions.snapshot(type, repo, target, fields, beforeRead);
  if (isCommentPin(type)) return commentPins.snapshot(type, repo, target, fields, beforeRead);
  if (isIssueDuplicate(type)) return issueDuplicates.snapshot(type, repo, target, fields, beforeRead);
  if (isActions(type)) return actions.snapshot(type, repo, target, fields, beforeRead);
  if (isBranchRename(type)) return branchRenames.snapshot(type, repo, target, fields, beforeRead);
  if (isReleaseAssetEdit(type)) return releaseAssetEdits.snapshot(type, repo, target, fields, beforeRead);
  if (type === 'repo.fork') return repoFork.snapshot(fields, beforeRead);
  if (type === 'repo.sync') return repoSync.snapshot(fields, beforeRead);
  if (type === 'issue.transfer') return issueTransfers.snapshot(repo, target, fields, beforeRead);
  if (type === 'issue.develop') return issueDevelop.snapshot(repo, target, fields, beforeRead);
  if (type === 'label.clone') return labelClones.snapshot(repo, fields, beforeRead);
  if (type === 'release.delete') return releaseDeletes.snapshot(type, repo, target, fields, beforeRead);
  if (type === 'release.upload') return releaseUploads.snapshot(type, repo, target, fields, beforeRead);
  if (labelReleases.supports(type)) return labelReleases.snapshot(type, repo, target, fields, beforeRead);
  if (isFileReview(type)) return fileReviews.snapshot(type, repo, target, fields, beforeRead);
  if (isPendingReview(type)) return pendingReviews.snapshot(type, repo, target, fields, beforeRead);
  if (isSubIssueOrder(type)) return subIssueOrder.snapshot(type, repo, target, fields);
  if (isNativeStack(type)) { await beforeRead(); return nativeStacks.snapshot(type, repo, target, fields); }
  if (isReaction(type)) return reactions.snapshot(type, repo, target, fields);
  if (isReviewThread(type)) return reviewThreads.snapshot(type, repo, target, fields, beforeRead);
  if (isReviewLifecycle(type)) return reviewLifecycle.snapshot(type, repo, target, fields);
  if (isInlineReview(type)) return inlineReviews.snapshot(type, repo, target, fields, beforeRead);
  const root = `repos/${repo}`;
  const group = type.split('.')[0];
  const result: Record<string, any> = {};
  if (group === 'issue' || group === 'pr') {
    const prPolicy = guardPrReads ? beforeRead : undefined;
    let liveIssue: any = null;
    if (target) {
      const issue = liveIssue = await github.api(`${root}/issues/${target}`, 'GET', undefined, prPolicy);
      if (group === 'issue' && issue.pull_request) throw new Error('target is a pull request; use gh-gate pr');
      identity.issueIdentity(issue, repo, Number(target), group === 'pr' ? 'pr' : 'issue');
      result.issue = pick(issue, ['id', 'node_id', 'number', 'title', 'body', 'state', 'state_reason', 'locked', 'active_lock_reason', 'updated_at', 'html_url']);
      result.issue.labels = (issue.labels ?? []).map((l: any) => typeof l === 'string' ? l : l.name).sort();
      result.issue.assignees = (issue.assignees ?? []).map((u: any) => u.login).sort();
      result.issue.milestone = issue.milestone ? pick(issue.milestone, ['number', 'title']) : null;
      if (group === 'pr') {
        const pr = await github.api(`${root}/pulls/${target}`, 'GET', undefined, prPolicy);
        identity.pullIdentity(pr, repo, Number(target));
        if (type === 'pr.update-branch' && !identity.samePullBranchRepository(pr, repo)) throw new Error(FORK_UPDATE_BRANCH);
        result.pr = pick(pr, ['id', 'node_id', 'number', 'title', 'body', 'state', 'draft', 'merged', 'mergeable', 'mergeable_state', 'html_url']);
        if (type === 'pr.merge' && fields['match-head-commit'] !== undefined && fields['match-head-commit'] !== pr.head.sha) throw new Error('PR head does not match --match-head-commit; no merge is prepared');
        result.pr.head = { sha: pr.head.sha, ref: pr.head.ref, repo: pr.head.repo?.full_name?.toLowerCase() ?? null };
        result.pr.base = { sha: pr.base.sha, ref: pr.base.ref, repo: pr.base.repo?.full_name?.toLowerCase() ?? null };
        result.pr.reviewers = (pr.requested_reviewers ?? []).map((u: any) => u.login).sort();
        result.pr.teams = (pr.requested_teams ?? []).map((u: any) => u.slug).sort();
        // These can be what an armed auto-merge waits for.
        if (AUTO_MERGE_TYPES.has(type)) Object.assign(result.pr, armedAutoMerge(pr));
        result.reviews = (await github.allPages(`${root}/pulls/${target}/reviews`, prPolicy)).map((r: any) => pick(r, ['id', 'state', 'body', 'commit_id', 'submitted_at']));
        // GitHub refuses the merge endpoint for a PR in one of its own stacks (HTTP 403).
        if (type === 'pr.merge' && mergeCommit) {
          // Lenient: GitHub refuses a stacked PR's merge anyway, and execution reports that refusal plainly.
          const stacked = await nativeStacks.stackFor(github.api, repo, pr, true);
          if (stacked) throw new Error(stackedMergeRefusal(target, stacked.number));
        }
        if (type === 'pr.merge' && mergeCommit) {
          // One repository read gives the merge title settings and the head branch setting.
          const info = await github.api(root);
          identity.repositoryIdentity(info, repo);
          result.mergeCommit = await mergeCommitSnapshot(info, root, target, pr);
          result.deleteBranchOnMerge = deleteBranchOnMerge(info);
          result.closesIssues = pr.base.ref === info.default_branch ? await closingIssues(repo, pr, true, prPolicy) : { ...CLOSES_NOTHING };
          // Merging into the branch of another pull request adds commits to that one, like a push.
          if (pr.base.ref !== info.default_branch) Object.assign(result, await branchAutoMerge(repo, pr.base.ref, info));
        }
        if (type === 'pr.update-branch') {
          result.prRepositoryId = pr.base.repo.id;
          // GitHub keeps pr.base.sha at the base tip of the last head push, so it does not move when
          // the base branch advances. The update merges the live tip: make it part of the revision.
          const branch = await github.api(`${root}/branches/${enc(pr.base.ref)}`);
          if (branch?.name !== pr.base.ref || typeof branch?.commit?.sha !== 'string') throw new Error('could not read the PR base branch tip');
          result.live_base = { ref: pr.base.ref, sha: branch.commit.sha };
        }
      }
      if (type === 'issue.pin' || type === 'issue.unpin') {
        const [owner, name] = repo.split('/');
        const query = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){isPinned}}}';
        result.pinned = JSON.parse(await github.command(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${target}`])).data.repository.issue.isPinned;
      }
      // A relationship write moves the target's updated_at, so parallel link requests on one issue would
      // make each other stale. Every field of the issue the page shows is bound separately.
      if (RELATIONSHIP_TYPES.has(type)) delete result.issue.updated_at;
      if (type === 'issue.sub-add' || type === 'issue.sub-remove') {
        const children = (await github.allPages(`${root}/issues/${target}/sub_issues`)).map((c: any) => {
          identity.issueIdentity(c, repo, c?.number);
          return { id: c.id, number: c.number, title: c.title };
        });
        const child = await github.api(`${root}/issues/${fields.child}`);
        if (child.pull_request || String(fields.child) === target) throw new Error('child must be a different issue in the same repository');
        identity.issueIdentity(child, repo, Number(fields.child));
        result.child = pick(child, ['id', 'number', 'title', 'html_url']);
        const linked = children.some((c: { id: number }) => c.id === child.id);
        // Concurrent adds are no longer stale for each other, so the cap is checked on every read,
        // including the one right before the write, and reported plainly.
        if (type === 'issue.sub-add' && !linked && children.length >= SUB_ISSUE_LIMIT) throw new Error(`issue #${target} already has ${SUB_ISSUE_LIMIT} sub-issues, the most GitHub allows; remove one before adding #${child.number}`);
        result.subIssue = { linked, ...(type === 'issue.sub-add' ? { childParent: await subIssueParent(root, Number(fields.child)) } : {}), display: { children } };
      }
      if (type === 'issue.block-add' || type === 'issue.block-remove') {
        result.dependency = await dependencies.snapshot(repo, issue, Number(fields.blocker), type === 'issue.block-remove');
      }
    } else {
      const info = await github.api(root);
      identity.repositoryIdentity(info, repo);
      if (!info.has_issues) throw new Error('issues are disabled for this repository');
      result.repository = pick(info, ['id', 'full_name', 'archived', 'has_issues']);
    }
    if (fields.base !== undefined) {
      if (!isSafeBranch(String(fields.base))) throw new Error('invalid base branch');
      const branch = await github.api(`${root}/branches/${enc(String(fields.base))}`);
      result.next_base = { ref: String(fields.base), sha: branch.commit.sha };
    }
    for (const key of ['add-reviewer', 'remove-reviewer']) {
      const names = fields[key] as string[] | undefined;
      if (names?.some((n) => n.includes('/') && n.split('/')[0].toLowerCase() !== repo.split('/')[0].toLowerCase())) throw new Error('reviewer teams must belong to the repository owner');
    }
    if (['assignee', 'add-assignee', 'remove-assignee', 'add-reviewer', 'remove-reviewer'].some((k) => (fields[k] as string[] | undefined)?.includes('@me'))) result.viewer = { login: (await github.api('user', 'GET', undefined, prPolicy)).login };
    // Removing a label never creates one, so only added names are looked up. Before the milestone:
    // a recovery sets its pinned milestone last, and the revision depends on the order.
    const addedLabels = fields[type === 'issue.create' ? 'label' : 'add-label'] as string[] | undefined;
    if (addedLabels?.length) result.resolvedLabels = await resolveLabels(root, repo, addedLabels, prPolicy);
    if (fields.milestone) {
      const milestones = await github.allPages(`${root}/milestones?state=all`, prPolicy);
      for (const milestone of milestones) identity.milestoneIdentity(milestone, repo, milestone?.number);
      // A title wins over a number: a milestone can be titled "3". The page shows which one was found.
      const found = milestones.find((m: any) => m.title === fields.milestone) ?? milestones.find((m: any) => String(m.number) === fields.milestone);
      if (!found) throw new Error(`milestone not found: ${fields.milestone}`);
      result.milestone = pick(found, ['number', 'title', 'state']);
    }
    if (readProjects && (fields.project !== undefined || fields['add-project'] !== undefined || fields['remove-project'] !== undefined)) {
      Object.assign(result, await projects.issueSnapshot(type, repo, target, fields, beforeRead));
    }
    if (group === 'issue' && issueMetadata.requested(fields)) {
      const meta = await issueMetadata.snapshot(repo, fields);
      Object.assign(result, meta);
      if (result.issue) Object.assign(result.issue, issueMetadata.currentIssueMetadata(liveIssue, fields, meta));
    }
  } else if (group === 'comment') {
    await beforeRead();
    let comment: any;
    try { comment = await github.api(`${root}/issues/comments/${target}`, 'GET', undefined, beforeRead); }
    finally { await beforeRead(); }
    identity.commentIdentity(comment, repo, Number(target));
    result.comment = pick(comment, ['id', 'node_id', 'body', 'updated_at', 'html_url', 'issue_url', 'created_at']);
    result.comment.user = comment.user?.login ? { login: comment.user.login } : null; // null: the account was deleted
  } else if (group === 'milestone') {
    const milestone = target ? await github.api(`${root}/milestones/${target}`) : null;
    if (target) identity.milestoneIdentity(milestone, repo, Number(target));
    result.milestone = milestone ? pick(milestone, ['number', 'title', 'description', 'state', 'due_on', 'updated_at', 'html_url']) : null;
  } else {
    throw new Error(`unsupported operation: ${type}`);
  }
  return result;
}

/**
 * The part of preparation that runs before the agent is answered when the request reads GitHub Projects:
 * the same validation and REST checks as prepare, with no project read. The result is a skeleton
 * (empty snapshot, empty revision) that the gate fills in by running prepare in the background.
 */
export async function preflight(type: string, repo: string, target: unknown, fields: unknown, beforeRead: () => Promise<void> = async () => {}): Promise<NonNullable<GateRequest['operation']>> {
  const valid = validateOperation(type, target, fields);
  let before: Record<string, any> = {};
  if (generatedRelease(type, valid.fields) || isLastComment(type) || ['release.delete', 'release.upload', 'label.clone', 'issue.transfer', 'issue.develop', 'repo.sync', 'repo.fork'].includes(type)) await beforeRead(); // Syntax/allowlist only; evidence errors belong to human preparation.
  else if (isProject(type)) await projects.preflight(type, repo, valid.target, valid.fields, beforeRead);
  else {
    before = await snapshot(type, repo, valid.target, valid.fields, beforeRead, false);
    await projects.preflight(type, repo, valid.target, valid.fields, beforeRead);
  }
  return { target: valid.target, spec: operationSpec(type), original: structuredClone(valid.fields), draft: valid.fields, snapshot: before, revision: '' };
}

export async function prepare(type: string, repo: string, target: unknown, fields: unknown, beforeRead: () => Promise<void> = async () => {}, guardPrReads = false): Promise<NonNullable<GateRequest['operation']>> {
  const valid = validateOperation(type, target, fields);
  const before = await snapshot(type, repo, valid.target, valid.fields, beforeRead, true, true, guardPrReads);
  return { target: valid.target, spec: operationSpec(type), original: structuredClone(valid.fields), draft: valid.fields, snapshot: before, revision: revision(before, { ignoreMergeability: ignoresMergeability(type) }) };
}

export async function ensureCurrent(r: GateRequest, beforeRead: () => Promise<void> = async () => {}): Promise<void> {
  if (r.type === 'release.delete') return releaseDeletes.ensureCurrent(r, beforeRead);
  if (r.type === 'release.upload') return releaseUploads.ensureCurrent(r, beforeRead);
  if (r.type === 'repo.read') { assertReadIntent(r); return; }
  const op = r.operation!;
  if (r.type === 'label.create' && !op.snapshot.labelCreate) throw new StaleStateError('Refresh GitHub state and review the label name, repository and acting account before approving this saved request.');
  const fields = { ...op.draft };
  if (r.prCreationRecovery && fields.milestone) delete fields.milestone;
  const fork = r.prCreationRecovery?.plan.headRepository;
  const live = await snapshot(r.type, r.repo, op.target, fields, beforeRead, true, true, Boolean(fork));
  await pinPrCreationRecoveryMilestone(r, live, op.draft, fork ? beforeRead : undefined);
  // A merge request saved before the head branch setting was recorded is checked against the shape
  // it was reviewed with, so it stays approvable exactly as it was. Refresh adds the setting.
  if (!Object.hasOwn(op.snapshot, 'deleteBranchOnMerge')) delete live.deleteBranchOnMerge;
  if (!Object.hasOwn(op.snapshot, 'closesIssues')) delete live.closesIssues;
  // The same for a request saved before added labels were looked up: the lookup above still refused a missing one.
  if (!Object.hasOwn(op.snapshot, 'resolvedLabels')) delete live.resolvedLabels;
  // The same for a comment request saved before the comment's author was.
  if (live.comment && op.snapshot.comment) for (const key of ['user', 'created_at']) if (!Object.hasOwn(op.snapshot.comment, key)) delete live.comment[key];
  // A legacy update-branch still requires both live branches to be in the same repository.
  if (!Object.hasOwn(op.snapshot, 'prRepositoryId')) delete live.prRepositoryId;
  settleAutoMerge(live, op.snapshot, r.status !== 'pending');
  if (isRepoCreate(r.type)) repoCreates.assertCurrent(live);
  if (generatedRelease(r.type, op.draft)) {
    assertReleaseNotesReviewed(r);
    if (!isDeepStrictEqual(live, op.snapshot)) throw new StaleStateError('Release source changed. Explicitly regenerate and review again.');
    return;
  }
  if (revision(live, { ignoreMergeability: ignoresMergeability(r.type) }) !== op.revision) throw new StaleStateError('GitHub changed since this request was prepared. Refresh the request, review the changes, then approve again.');
}

/** The logins a draft names: `@me` is the account of the request, and a leading `@` is not part of a login. */
export const logins = (names: unknown, viewer?: string): string[] => ((names ?? []) as string[]).map((name) => {
  if (name === '@me' && !viewer) throw new Error('the account behind @me is not known; refresh and review again');
  return name === '@me' ? viewer! : name.replace(/^@/, '');
});
/** GitHub compares label names and logins without regard to letter case. */
export const nameKey = (name: string): string => name.toLowerCase();
/** The names an item has after an edit, each as GitHub writes it. A name that is both added and removed is removed. */
export function combineNames(existing: string[], add: string[], remove: string[]): string[] {
  const removed = new Set(remove.map(nameKey)), result = new Map<string, string>();
  for (const name of [...existing, ...add]) if (!removed.has(nameKey(name)) && !result.has(nameKey(name))) result.set(nameKey(name), name);
  return [...result.values()];
}

/** Executes only normalized, validated fields. Each route/method is owned by this code. */
export async function execute(r: GateRequest, save: (msg: string) => Promise<void> = async () => {}, beforeWrite: () => Promise<void> = async () => {}, beforeRead: () => Promise<void> = async () => {}, loadAllowed: () => Promise<(repo: string) => boolean> = async () => (repo: string) => repo.toLowerCase() === r.repo.toLowerCase(), loadEverywhere: () => Promise<boolean> = async () => false): Promise<string> {
  if (isLastComment(r.type)) return lastComment.execute(r, save, beforeWrite, beforeRead);
  if (reopenComment.applies(r.type, r.operation?.draft ?? {})) return reopenComment.execute(r, save, beforeWrite, beforeRead);
  if (isCollaboration(r.type)) return collaboration.execute(r, beforeWrite, beforeRead, save);
  if (r.type === 'repo.read') return executeRead(r, beforeRead, loadAllowed, loadEverywhere);
  if (r.type === 'project.read') return projects.execute(r, beforeRead, loadAllowed);
  if (isProject(r.type)) return projects.executeItem(r, beforeWrite, beforeRead);
  if (r.type === 'repo.fetch') return executeFetch(r, beforeRead);
  if (isRepoCreate(r.type)) return repoCreates.execute(r, save, beforeWrite);
  if (r.type === 'secret.delete') return secretDelete.execute(r, beforeWrite, beforeRead);
  if (isRepoAdmin(r.type)) return repoAdmin.execute(r, beforeWrite, beforeRead, undefined, save);
  if (isVariable(r.type)) return variables.execute(r, beforeWrite, beforeRead);
  if (isRepoEdit(r.type)) return repoEdits.execute(r, save, beforeWrite, beforeRead);
  if (isFileViewed(r.type)) return fileViewed.execute(r, beforeWrite, beforeRead);
  if (isReviewCommentReaction(r.type)) return reviewCommentReactions.execute(r, beforeWrite, beforeRead);
  if (isCommentPin(r.type)) return commentPins.execute(r, beforeWrite, beforeRead);
  if (isIssueDuplicate(r.type)) return issueDuplicates.execute(r, beforeWrite, beforeRead);
  if (isActions(r.type)) return actions.execute(r, beforeWrite, beforeRead, save);
  if (isBranchRename(r.type)) return branchRenames.execute(r, beforeWrite, beforeRead);
  if (isReleaseAssetEdit(r.type)) return releaseAssetEdits.execute(r, beforeWrite, beforeRead);
  if (r.type === 'repo.fork') return repoFork.execute(r, save, beforeWrite, beforeRead);
  if (r.type === 'repo.sync') return repoSync.execute(r, save, beforeWrite, beforeRead);
  if (r.type === 'issue.transfer') return issueTransfers.execute(r, save, beforeWrite, beforeRead);
  if (r.type === 'issue.develop') return issueDevelop.execute(r, save, beforeWrite, beforeRead);
  if (r.type === 'label.clone') return labelClones.execute(r, save, beforeWrite, beforeRead);
  if (r.type === 'release.delete') return releaseDeletes.execute(r, save, beforeWrite, beforeRead);
  if (r.type === 'release.upload') return releaseUploads.execute(r, save, beforeWrite, beforeRead);
  if (labelReleases.supports(r.type)) return labelReleases.execute(r, save, beforeWrite, beforeRead);
  if (isNativeStack(r.type)) return nativeStacks.execute(r, beforeWrite, beforeRead);
  await beforeWrite();
  if (isFileReview(r.type)) return fileReviews.execute(r, beforeWrite, beforeRead);
  if (isPendingReview(r.type)) return pendingReviews.execute(r, beforeWrite, { beforeRead, checkpoint: async (progress) => {
    r.pendingReviewStart = structuredClone(progress);
    if (progress.created) r.result = { url: progress.created.url, edited: !isDeepStrictEqual(r.operation!.draft, r.operation!.original) };
    await save('saved private review creation progress');
  } });
  if (isSubIssueOrder(r.type)) return subIssueOrder.execute(r, beforeWrite);
  if (isReaction(r.type)) return reactions.execute(r, beforeWrite);
  if (isReviewThread(r.type)) return reviewThreads.execute(r, beforeWrite, beforeRead);
  if (isReviewLifecycle(r.type)) return reviewLifecycle.execute(r, beforeWrite);
  if (isInlineReview(r.type)) return inlineReviews.execute(r, beforeWrite, beforeRead);
  const op = r.operation!;
  const { fields: f } = validateOperation(r.type, op.target, op.draft);
  const root = `repos/${r.repo}`;
  const t = op.target;
  const before = op.snapshot;
  const url = before.pr?.html_url ?? before.issue?.html_url ?? before.comment?.html_url ?? before.release?.html_url ?? before.milestone?.html_url ?? `https://github.com/${r.repo}`;
  const write = async (path: string, method: string, data?: unknown, verify?: () => Promise<void>) => {
    await beforeWrite();
    if (r.prCreationRecovery && !r.result) {
      // The PR is already known even when a later metadata response is lost.
      r.result = { url: r.prCreationRecovery.target.url, edited: !isDeepStrictEqual(op.draft, op.original) };
      await save('retained created PR target before recovery write');
    }
    const response = await github.api(`${root}/${path}`, method, data, verify ? async () => { await verify(); await beforeWrite(); } : beforeWrite);
    await verifyPrCreationRecoveryWrite(r, path, method, data, response, beforeRead);
    return response;
  };
  const command = async (args: string[]) => {
    await beforeWrite();
    let started = false;
    try { return await github.command(args, async () => { await beforeWrite(); started = true; }); }
    catch (e) {
      const message = String((e as Error).message).replace(/\s*\n\s*/g, ' ');
      if (!started || github.refusedByGitHub(message)) throw e;
      throw new Error(`${message.slice(0, 350)}; ${MAY_HAVE_APPLIED}`, { cause: e });
    }
  };
  const issueBody = (create: boolean) => {
    const out: any = {};
    if (f.title !== undefined) out.title = f.title;
    if (f.body !== undefined) out.body = f.body;
    if (create) { if (f.label) out.labels = f.label; if (f.assignee) out.assignees = f.assignee; }
    if (f.milestone) out.milestone = before.milestone.number;
    if (create && before.issueType) out.type = before.issueType.name;
    if (create && before.issueFields?.set.length) out.issue_field_values = before.issueFields.set.map((c: any) => ({ field_id: c.id, value: c.value }));
    return out;
  };
  let index = 0;
  // Each step is saved before and after its write so recovery knows which effects landed.
  const step = async (fn: () => Promise<any>, urlOf?: (response: any) => unknown) => {
    const item = op.steps![index++]; item.status = 'running'; await save(item.label);
    try {
      const response = await fn();
      const stepUrl = urlOf?.(response);
      if (typeof stepUrl === 'string') item.url = stepUrl;
      item.status = 'done'; await save(`completed: ${item.label}`);
      return response;
    } catch (e) { item.status = 'failed'; item.error = String((e as Error).message).slice(0, 2000); await save(`failed: ${item.label}`); throw e; }
  };
  const closeComment = async () => {
    if (f.comment !== undefined) await step(() => write(`issues/${t}/comments`, 'POST', { body: f.comment }), (c) => c?.html_url);
  };
  const close = (path: string, data: Record<string, unknown>) => f.comment !== undefined ? step(() => write(path, 'PATCH', data)) : write(path, 'PATCH', data);
  switch (r.type) {
    case 'issue.create': {
      const out = issueBody(true);
      if (out.assignees) out.assignees = logins(out.assignees, before.viewer?.login);
      // GitHub silently drops a type or field value the login may not set. The issue exists by then, so the
      // failure keeps its URL and names what is missing rather than inviting a duplicate create.
      const checkCreated = async (created: any) => {
        try {
          if (before.issueType) issueMetadata.assertType(created, before.issueType.name);
          if (before.issueFields) issueMetadata.assertFieldValues(created?.issue_field_values, before.issueFields, false);
        } catch (e) {
          r.result = { url: created.html_url, edited: !isDeepStrictEqual(op.draft, op.original) };
          await save('retained created issue after an unapplied type or field value');
          throw new Error(`issue created at ${created.html_url}, but ${(e as Error).message}. Run gh-gate recover ${r.id}`);
        }
      };
      if (!op.steps?.length) return (await write('issues', 'POST', out)).html_url;
      // The issue exists once its REST create succeeds. Its URL is retained before any project write, so a
      // failed association leaves the agent with the created issue and a recovery path.
      const created = await step(() => write('issues', 'POST', out), (c) => c?.html_url);
      identity.issueIdentity(created, r.repo, created?.number);
      await checkCreated(created);
      if (typeof created.node_id !== 'string') throw new Error('GitHub did not return the created issue identity');
      r.result = { url: created.html_url, edited: !isDeepStrictEqual(op.draft, op.original) };
      await save('retained created issue before project associations');
      for (const entry of before.project?.add ?? []) {
        try {
          await step(() => projects.addMembership(r.repo, created.number, created.node_id, entry.project, beforeWrite), () => entry.project.url);
        } catch (e) {
          throw new Error(`issue created; adding it to project ${entry.project.title} failed: ${String((e as Error).message).split('\n')[0]}. Run gh-gate recover ${r.id}`);
        }
      }
      return created.html_url;
    }
    case 'issue.edit': case 'pr.edit': {
      const updates: Record<string, any> = {};
      if (f.title !== undefined) updates.title = f.title;
      if (f.body !== undefined) updates.body = f.body;
      const viewer = before.viewer?.login;
      if (f['add-label'] || f['remove-label']) updates.labels = combineNames(before.issue.labels, f['add-label'] as string[] ?? [], f['remove-label'] as string[] ?? []);
      if (f['add-assignee'] || f['remove-assignee']) updates.assignees = combineNames(before.issue.assignees, logins(f['add-assignee'], viewer), logins(f['remove-assignee'], viewer));
      if (f.milestone) updates.milestone = before.milestone.number;
      if (f['remove-milestone']) updates.milestone = null;
      if (f.type !== undefined) updates.type = before.issueType.name;
      if (f['remove-type']) updates.type = null;
      if (Object.keys(updates).length) await step(async () => {
        const response = await write(`issues/${t}`, 'PATCH', updates);
        if ('type' in updates) issueMetadata.assertType(response, updates.type);
        return response;
      });
      if (f.base !== undefined) await step(async () => {
        const live = await github.api(`${root}/pulls/${t}`);
        identity.pullIdentity(live, r.repo, Number(t));
        if (live.head.sha !== before.pr.head.sha || live.base.ref !== before.pr.base.ref) throw new Error('PR branches changed during execution');
        if (await git.remoteBranchSha(r.repo, String(f.base)) !== before.next_base.sha) throw new Error('proposed base changed during execution');
        return write(`pulls/${t}`, 'PATCH', { base: f.base });
      });
      for (const [key, method] of [['add-reviewer', 'POST'], ['remove-reviewer', 'DELETE']]) {
        const names = f[key] as string[] | undefined;
        if (names?.length) await step(() => write(`pulls/${t}/requested_reviewers`, method, { reviewers: names.filter((n) => !n.includes('/')).map((n) => n === '@me' ? before.viewer.login : n.replace(/^@/, '')), team_reviewers: names.filter((n) => n.includes('/')).map((n) => n.split('/')[1]) }));
      }
      // Field values merge: only the named fields change. Clearing deletes each named value; a value
      // that is already absent (404) is the requested state.
      const issueFields = before.issueFields;
      if (issueFields?.set.length) await step(async () => {
        const values = await write(`issues/${t}/issue-field-values`, 'POST', { issue_field_values: issueFields.set.map((c: any) => ({ field_id: c.id, value: c.value })) });
        issueMetadata.assertFieldValues(values, { set: issueFields.set, clear: [] }, false);
        return values;
      });
      if (issueFields?.clear.length) await step(async () => {
        for (const cleared of issueFields.clear) {
          try { await write(`issues/${t}/issue-field-values/${cleared.id}`, 'DELETE'); }
          catch (e) { if (httpStatus(e) !== 404) throw e; }
        }
        await beforeRead();
        issueMetadata.assertFieldValues(await github.api(`${root}/issues/${t}/issue-field-values?per_page=100`), { set: [], clear: issueFields.clear }, true);
      });
      // Project steps follow the metadata steps, in field order: additions, then removals.
      for (const entry of before.project?.add ?? []) await step(() => projects.addMembership(r.repo, Number(t), before.project.content.id, entry.project, beforeWrite), () => entry.project.url);
      for (const entry of before.project?.remove ?? []) await step(() => projects.removeMembership(r.repo, Number(t), entry.project, entry.item, beforeWrite), () => entry.project.url);
      return url;
    }
    case 'issue.close':
      await closeComment();
      await close(`issues/${t}`, { state: 'closed', state_reason: f.reason === 'not planned' ? 'not_planned' : 'completed' }); break;
    case 'issue.reopen': await closeComment(); await close(`issues/${t}`, { state: 'open', state_reason: 'reopened' }); break;
    case 'issue.comment': case 'pr.comment': return (await write(`issues/${t}/comments`, 'POST', { body: f.body })).html_url;
    case 'issue.lock': case 'pr.lock': await write(`issues/${t}/lock`, 'PUT', f.reason ? { lock_reason: f.reason } : {}); break;
    case 'issue.unlock': case 'pr.unlock': await write(`issues/${t}/lock`, 'DELETE'); break;
    case 'issue.pin': case 'issue.unpin': await command(['issue', r.type.split('.')[1], t, '--repo', r.repo]); break;
    case 'issue.sub-add': await write(`issues/${t}/sub_issues`, 'POST', { sub_issue_id: before.child.id }); break;
    case 'issue.sub-remove': await write(`issues/${t}/sub_issue`, 'DELETE', { sub_issue_id: before.child.id }); break;
    case 'issue.block-add': await write(`issues/${t}/dependencies/blocked_by`, 'POST', { issue_id: before.dependency.blocker.id }); break;
    case 'issue.block-remove': await write(`issues/${t}/dependencies/blocked_by/${before.dependency.blocker.id}`, 'DELETE'); break;
    case 'pr.close':
      await closeComment();
      await close(`pulls/${t}`, { state: 'closed' }); break;
    case 'pr.reopen': await closeComment(); await close(`pulls/${t}`, { state: 'open' }); break;
    case 'pr.ready': case 'pr.draft': await command(['pr', 'ready', t, '--repo', r.repo, ...(r.type === 'pr.draft' ? ['--undo'] : [])]); break;
    case 'pr.review': return (await write(`pulls/${t}/reviews`, 'POST', { event: f.event, body: f.body ?? '', commit_id: before.pr.head.sha })).html_url;
    case 'pr.merge': {
      if (f['match-head-commit'] !== undefined && f['match-head-commit'] !== before.pr.head.sha) throw new Error('PR head does not match --match-head-commit');
      // The title shown for approval (agent's, human's or the generated default) is sent as is, and a
      // blank description is sent as "" so GitHub does not append its default description.
      const result = await write(`pulls/${t}/merge`, 'PUT', { merge_method: f.method, sha: before.pr.head.sha, ...mergeCommitPayload(f, before) }).catch((e) => {
        // GitHub refuses this endpoint for a PR that joined one of its stacks after the last check.
        if (httpStatus(e) === 403 && /stacked/i.test((e as Error).message)) throw new Error(`${stackedMergeRefusal(t, null)}. GitHub refused the merge; nothing was merged: ${(e as Error).message}`, { cause: e });
        throw e;
      });
      if (!result.merged) throw new Error(result.message ?? 'GitHub refused the merge');
      break;
    }
    case 'pr.update-branch': {
      if (!before.live_base) throw new Error(STALE_UPDATE_BRANCH);
      await write(`pulls/${t}/update-branch`, 'PUT', { expected_head_sha: before.pr.head.sha }, async () => {
        const live = await github.api(`${root}/pulls/${t}`, 'GET', undefined, beforeRead);
        identity.pullIdentity(live, r.repo, Number(t));
        if (!identity.samePullBranchRepository(live, r.repo)) throw new Error(FORK_UPDATE_BRANCH);
        if ((before.prRepositoryId !== undefined && live.base.repo.id !== before.prRepositoryId)
          || live.head.sha !== before.pr.head.sha || live.head.ref !== before.pr.head.ref
          || live.base.ref !== before.pr.base.ref || before.live_base.ref !== before.pr.base.ref) throw new Error('PR branches changed during execution; refresh and review again');
        // GitHub accepts expected_head_sha. The live base is checked immediately before dispatch.
        await beforeRead();
        if (await git.remoteBranchSha(r.repo, before.live_base.ref) !== before.live_base.sha) throw new Error('base branch changed during execution; refresh and review again');
      });
      break;
    }
    case 'comment.edit': await write(`issues/comments/${t}`, 'PATCH', { body: f.body }); break;
    case 'comment.delete': await write(`issues/comments/${t}`, 'DELETE'); break;
    case 'milestone.create': case 'milestone.edit': {
      const data = { ...(f.title !== undefined ? { title: f.title } : {}), ...(f.body !== undefined ? { description: f.body } : {}), ...(f['due-on'] !== undefined ? { due_on: f['due-on'] || null } : {}) };
      return (await write(t ? `milestones/${t}` : 'milestones', t ? 'PATCH' : 'POST', data)).html_url;
    }
    case 'milestone.close': case 'milestone.reopen': await write(`milestones/${t}`, 'PATCH', { state: r.type === 'milestone.close' ? 'closed' : 'open' }); break;
    case 'milestone.delete': await write(`milestones/${t}`, 'DELETE'); break;
    default: throw new Error(`unsupported operation: ${r.type}`);
  }
  return url;
}


/** Code-affecting PR operations include a pinned comparison, including a proposed base change. */
export async function enrich(r: GateRequest, beforeRead: () => Promise<void> = async () => {}): Promise<void> {
  if (r.type === 'release.delete') { r.prepareErrors = r.operation?.releaseDelete?.prepared ? [] : ['Prepare and review all deletion effects before approval']; return; }
  if (r.type === 'release.upload') { r.prepareErrors = r.operation?.releaseUpload?.items ? [] : ['Prepare and review the upload plan before approval']; return; }
  if (isLastComment(r.type)) return lastComment.enrich(r);
  if (r.type === 'repo.fork') return repoFork.enrich(r);
  if (r.type === 'repo.sync') return repoSync.enrich(r);
  if (r.type === 'issue.transfer') return issueTransfers.enrich(r);
  if (r.type === 'issue.develop') return issueDevelop.enrich(r);
  if (r.type === 'label.clone') return labelClones.enrich(r);
  if (r.type === 'label.create') {
    const op = r.operation!;
    op.spec = operationSpec(r.type);
    op.draft = validateOperation(r.type, op.target, op.draft).fields;
    r.prepareErrors = op.snapshot.labelCreate ? [] : ['Refresh GitHub state and review the label name, repository and acting account before approving this saved request.'];
    return;
  }
  if (isCollaboration(r.type)) {
    const op = r.operation!;
    if (r.type !== 'issue.delete' && ((op.draft.category ?? null) !== op.snapshot.collaboration?.categorySelector || !isDeepStrictEqual({ label: op.draft.label ?? [], add: op.draft['add-label'] ?? [], remove: op.draft['remove-label'] ?? [] }, op.snapshot.collaboration?.labelSelectors))) {
      op.snapshot = await collaboration.snapshot(r.type, r.repo, op.target, op.draft, beforeRead);
      op.revision = revision(op.snapshot);
    }
    return;
  }
  if (r.type === 'secret.delete') { r.prepareErrors = secretDelete.prepareErrors(r); return; }
  if (isRepoAdmin(r.type)) { r.prepareErrors = repoAdmin.prepareErrors(r); return; }
  if (isVariable(r.type)) { r.prepareErrors = variables.prepareErrors(r); return; }
  if (['release.create', 'release.edit'].includes(r.type)) {
    const op = r.operation!;
    r.prepareErrors = op.draft['verify-tag'] === true && !op.snapshot.tag ? ['The remote tag does not exist; verify-tag prevents creating it.'] : [];
    if (op.snapshot.release?.immutable && (op.draft.tag !== undefined || op.draft.target !== undefined)) r.prepareErrors.push('Immutable releases cannot change their tag or target.');
    return;
  }
  if (r.type === 'repo.read') { assertReadIntent(r); return; }
  if (r.type === 'repo.fetch' || r.type === 'project.read') {
    if (!isDeepStrictEqual(r.operation!.original, r.operation!.draft)) throw new Error(`${r.type === 'repo.fetch' ? 'fetch refs' : 'read options'} cannot be edited; submit a new request`);
    return;
  }
  if (isProject(r.type)) {
    r.prepareErrors = projects.prepareErrors(r.type, r.operation!.snapshot);
    return;
  }
  if (isRepoCreate(r.type)) {
    // The gate snapshots every saved draft, so the saved snapshot always describes op.draft.
    r.prepareErrors = repoCreates.prepareErrors(r);
    return;
  }
  if (isRepoEdit(r.type)) {
    // The reviewed snapshot binds the plan; description and topic edits reuse it, a new default branch reads it afresh.
    const op = r.operation!;
    r.prepareErrors = repoEdits.prepareErrors(r);
    const { labels, displayLabels } = repoEdits.steps(op.snapshot, op.draft);
    if (labels.length) { op.steps = labels.map((label) => ({ label, status: 'waiting' })); op.displayLabels = displayLabels; }
    else { delete op.steps; delete op.displayLabels; }
    return;
  }
  if (isFileViewed(r.type)) {
    const op = r.operation!;
    if (op.draft.commit !== op.original.commit) throw new Error('the submitted review commit cannot be changed; submit a new request');
    if (op.snapshot.fileViewed?.path !== op.draft.path) {
      op.snapshot = await fileViewed.snapshot(r.type, r.repo, op.target, op.draft, beforeRead);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    return;
  }
  if (isReviewCommentReaction(r.type)) {
    const op = r.operation!, saved = op.snapshot.reviewCommentReaction;
    if (op.draft.commit !== op.original.commit) throw new Error('the submitted review commit cannot be changed; submit a new request');
    if (String(saved?.comment?.rest?.id) !== op.draft.comment || saved?.content !== op.draft.content) {
      op.snapshot = await reviewCommentReactions.snapshot(r.type, r.repo, op.target, op.draft, beforeRead);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    return;
  }
  if (isCommentPin(r.type)) return; // Empty fields retain the exact saved pin evidence.
  if (isNativeStack(r.type)) {
    const op = r.operation!, saved = op.snapshot.nativeStack;
    if (!saved) throw new Error('saved GitHub stack context is missing; refresh and review again');
    const listed = saved?.mode === 'unstack' ? [] : saved.pulls.map((p: any) => String(p.number));
    if (r.type === 'stack.link' && !isDeepStrictEqual(listed, op.draft.pulls)) {
      await beforeRead();
      op.snapshot = await nativeStacks.snapshot(r.type, r.repo, op.target, op.draft);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    op.steps = [{ label: nativeStacks.stepLabel(r), status: 'waiting' }];
    return;
  }
  if (isIssueDuplicate(r.type)) {
    const op = r.operation!;
    if (op.snapshot.issueDuplicate?.canonical?.rest?.number !== op.draft.canonical) {
      op.snapshot = await issueDuplicates.snapshot(r.type, r.repo, op.target, op.draft, beforeRead);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    return;
  }
  if (isActions(r.type)) {
    const op = r.operation!;
    if (!isDeepStrictEqual(op.snapshot.actions?.intent, op.draft)) {
      op.snapshot = await actions.snapshot(r.type, r.repo, op.target, op.draft, beforeRead);
      op.revision = revision(op.snapshot);
    }
    return;
  }
  if (isBranchRename(r.type)) {
    const op = r.operation!;
    if (op.snapshot.branchRename?.destination?.name !== op.draft['new-name']) {
      op.snapshot = await branchRenames.snapshot(r.type, r.repo, op.target, op.draft, beforeRead);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    return;
  }
  if (isReleaseAssetEdit(r.type)) {
    const op = r.operation!;
    if (op.snapshot.releaseAssetEdit?.asset?.name !== op.draft.name) {
      op.snapshot = await releaseAssetEdits.snapshot(r.type, r.repo, op.target, op.draft, beforeRead);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    return;
  }
  if (isFileReview(r.type)) {
    const op = r.operation!;
    if (op.draft.commit !== op.original.commit) throw new Error('the submitted review commit cannot be changed; submit a new request');
    if (op.snapshot.fileReview?.path !== op.draft.path) {
      op.snapshot = await fileReviews.snapshot(r.type, r.repo, op.target, op.draft, beforeRead);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    return;
  }
  if (isPendingReview(r.type)) {
    const op = r.operation!;
    if (r.type === 'pr.review-start') {
      if (op.draft.commit !== op.original.commit) throw new Error('the submitted review commit cannot be changed; submit a new request');
      const proposed = op.snapshot.pendingReview?.proposed;
      if (!proposed) throw new Error('Refresh this private review request to load its complete proposed comment evidence');
      if (samePendingReviewCommentAnchors(JSON.stringify(proposed.comments.map(pendingReviewCommentInput)), op.draft.comments as string | undefined)) {
        op.snapshot = pendingReviews.withPendingReviewStartContent(op.snapshot, op.draft);
      } else {
        op.snapshot = await pendingReviews.snapshot(r.type, r.repo, op.target, op.draft, beforeRead);
      }
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
      op.spec = operationSpec(r.type);
    } else if (op.draft.review !== String(op.snapshot.pendingReview?.review?.id)) {
      op.snapshot = await pendingReviews.snapshot(r.type, r.repo, op.target, op.draft, beforeRead);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    pendingReviews.assertReviewDecision(op.snapshot, op.draft);
    if (r.type === 'pr.review-discard') return;
  }
  if (isSubIssueOrder(r.type)) {
    const op = r.operation!, saved = op.snapshot.subIssueOrder;
    const position = op.draft.before === undefined ? 'after' : 'before';
    if (saved?.child?.number !== op.draft.child || saved?.position !== position || saved?.anchor?.number !== op.draft[position]) {
      op.snapshot = await subIssueOrder.snapshot(r.type, r.repo, op.target, op.draft);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    return;
  }
  if (isReaction(r.type)) {
    const op = r.operation!;
    if (op.snapshot.reaction?.content !== op.draft.content) {
      op.snapshot = await reactions.snapshot(r.type, r.repo, op.target, op.draft);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    return;
  }
  if (isReviewThread(r.type)) {
    if (r.operation!.draft.commit !== r.operation!.original.commit || r.operation!.draft.thread !== r.operation!.original.thread) throw new Error('submitted thread and commit cannot be changed; submit a new request');
    return;
  }
  if (isReviewLifecycle(r.type)) {
    const op = r.operation!;
    if (op.draft.review !== String(op.snapshot.reviewLifecycle?.review?.id)) {
      op.snapshot = await reviewLifecycle.snapshot(r.type, r.repo, op.target, op.draft);
      op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) });
    }
    return;
  }
  if (isInlineReview(r.type)) {
    const op = r.operation!;
    if (op.draft.commit !== op.original.commit) throw new Error('the submitted review commit cannot be changed; submit a new request');
    // The gate calls enrich after saving fields. Retargeting a line or comment needs fresh
    // visible context; body-only edits preserve the reviewed snapshot and its stale guard.
    const expected: Record<string, unknown> = r.type === 'pr.review-comment' ? { ...inlineTarget(op.draft) } : { comment: Number(op.draft.comment) };
    const before = op.snapshot.inline;
    const changed = Object.entries(expected).some(([key, value]) => (key === 'comment' ? before.comment?.id : before[key]) !== value)
      || (r.type === 'pr.review-comment' && (before.start_line !== expected.start_line || before.start_side !== expected.start_side));
    if (changed) { op.snapshot = await inlineReviews.snapshot(r.type, r.repo, op.target, op.draft, beforeRead); op.revision = revision(op.snapshot, { ignoreMergeability: ignoresMergeability(r.type) }); }
    return;
  }
  if (r.type === 'issue.edit' || r.type === 'pr.edit') {
    const f = r.operation!.draft;
    const labels = [] as string[];
    if (['title', 'body', 'add-label', 'remove-label', 'add-assignee', 'remove-assignee', 'milestone', 'type'].some((k) => f[k] !== undefined) || f['remove-milestone'] || f['remove-type']) labels.push('Update title, description and issue metadata');
    if (f.base !== undefined) labels.push(`Change base to ${f.base}`);
    if ((f['add-reviewer'] as string[] | undefined)?.length) labels.push('Request reviews');
    if ((f['remove-reviewer'] as string[] | undefined)?.length) labels.push('Remove review requests');
    if (r.type === 'issue.edit') {
      // Step labels (returned to the agent) use only the titles the agent typed. The richer labels
      // with owner and number come from the human-read snapshot and stay in displayLabels.
      const project = r.operation!.snapshot.project, owner = project?.owner?.login;
      const addTitles = (f['add-project'] as string[] | undefined) ?? [], removeTitles = (f['remove-project'] as string[] | undefined) ?? [];
      if ((f.field as string[] | undefined)?.length) labels.push('Set issue fields');
      if ((f['clear-field'] as string[] | undefined)?.length) labels.push('Clear issue fields');
      labels.push(...addTitles.map((t) => `Add to project: ${t}`), ...removeTitles.map((t) => `Remove from project: ${t}`));
      r.operation!.displayLabels = [
        ...labels.slice(0, labels.length - addTitles.length - removeTitles.length),
        ...addTitles.map((t, i) => { const entry = project?.add?.[i]; return entry ? `Add to project: ${projectLabel(entry.project, owner)}` : `Add to project: ${t}`; }),
        ...removeTitles.map((t, i) => { const entry = project?.remove?.[i]; return entry ? `Remove from project: ${projectLabel(entry.project ?? { title: entry.title }, owner)}` : `Remove from project: ${t}`; }),
      ];
      r.prepareErrors = projects.prepareErrors(r.type, r.operation!.snapshot);
    }
    r.operation!.steps = labels.map((label) => ({ label, status: 'waiting' }));
  }
  if (r.type === 'issue.create') {
    const op = r.operation!, project = op.snapshot.project;
    r.prepareErrors = projects.prepareErrors(r.type, op.snapshot);
    // Without projects the creation stays a single write with no steps. Labels come from the agent's titles only.
    const addTitles = (op.draft.project as string[] | undefined) ?? [];
    // A type or field value is checked after the create, so the created issue is recorded as a step for recovery.
    if (addTitles.length || op.snapshot.issueType || op.snapshot.issueFields?.set.length) {
      op.steps = ['Create issue', ...addTitles.map((t) => `Add to project: ${t}`)].map((label) => ({ label, status: 'waiting' }));
      op.displayLabels = ['Create issue', ...addTitles.map((t, i) => { const entry = project?.add?.[i]; return entry ? `Add to project: ${projectLabel(entry.project, project.owner?.login)}` : `Add to project: ${t}`; })];
    } else { delete op.steps; delete op.displayLabels; }
    return;
  }
  if (['issue.close', 'pr.close', 'issue.reopen', 'pr.reopen'].includes(r.type)) {
    // gh posts the comment first, then closes. Two writes need checkpoints so recovery
    // never re-posts a comment that already landed. Without a comment nothing changes.
    const op = r.operation!, isPr = r.type.startsWith('pr.'), reopen = r.type.endsWith('.reopen');
    const action = reopen ? 'Reopen' : 'Close', requiredState = reopen ? 'closed' : 'open';
    if (op.draft.comment === undefined) { delete op.steps; r.prepareErrors = []; return; }
    op.steps = [{ label: 'Post comment', status: 'waiting' }, { label: `${action} ${isPr ? 'pull request' : 'issue'}`, status: 'waiting' }];
    const before = op.snapshot, errors: string[] = [];
    if (before.issue?.state !== requiredState || (isPr && before.pr?.state !== requiredState)) errors.push(`the ${isPr ? 'pull request' : 'issue'} is not ${requiredState}; a comment would be posted without changing state`);
    if (isPr && before.pr?.merged !== false) errors.push('the pull request is merged or its merge state is unknown; its state cannot be changed');
    r.prepareErrors = errors;
    return;
  }
  if (!['pr.edit', 'pr.merge', 'pr.review', 'pr.review-start', 'pr.review-submit', 'pr.update-branch'].includes(r.type)) return;
  const before = r.operation!.snapshot;
  if (r.type === 'pr.merge' && r.operation!.draft['match-head-commit'] !== undefined && r.operation!.draft['match-head-commit'] !== before.pr.head.sha) throw new Error('PR head does not match --match-head-commit; refresh and review again');
  const base = before.next_base ?? before.pr.base;
  await git.withMirror(r.repo, async () => {
    await git.ensureMirror(r.repo);
    await beforeRead();
    await git.fetchPull(r.repo, r.operation!.target, before.pr.head.sha);
    await beforeRead();
    await git.fetchPullBase(r.repo, base.ref, base.sha);
    const d = await git.diffBetween(r.repo, base.sha, before.pr.head.sha);
    r.diff = d.diff;
    r.diffMark = git.diffMark(d.diff);
    r.commits = await git.commitsBetween(r.repo, base.sha, before.pr.head.sha);
    if (r.type === 'pr.update-branch') {
      // The update merges the live base branch, which can be ahead of base.sha. Show exactly the
      // approved tip (part of the revision), never whatever a later fetch returned.
      const tip = before.live_base;
      if (!tip || tip.ref !== base.ref) throw new Error(STALE_UPDATE_BRANCH);
      await beforeRead();
      await git.fetchRef(r.repo, `refs/heads/${tip.ref}`, tip.sha);
      if (tip.sha !== base.sha && !await git.isAncestor(r.repo, base.sha, tip.sha)) throw new Error(`base branch ${tip.ref} no longer contains the PR base commit; refresh and review again`);
      r.incoming = { baseSha: tip.sha, commits: await git.commitsBetween(r.repo, before.pr.head.sha, tip.sha) };
    }
    r.prepareErrors = [];
    if (d.truncated) r.prepareErrors.push('PR diff exceeds 8 MiB; split the change');
    // Scoped to the saved draft: only a merge that relies on a missing generated title is blocked.
    const mergeProblem = r.type === 'pr.merge' ? mergeCommitProblem(r.operation!.draft, before) : null;
    if (mergeProblem) r.prepareErrors.push(mergeProblem);
  });
}
