import type { PrCreationPlan } from '../shared/pr-creation.ts';
import type { GateRequest } from '../shared/types.ts';
import { operationSpec, validateOperation, type OperationFields } from '../shared/operations.ts';
import { parseMergeMessages, parseNewStack, parseStack } from '../shared/stack.ts';
import * as git from './git.ts';
import * as github from './github.ts';
import * as operations from './operations.ts';
import { CLOSES_NOTHING, closingIssues } from './closing-issues.ts';
import { branchAutoMerge, settleAutoMerge } from './auto-merge.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { refusedStatus } from './write-ledger.ts';
import { comparison, ensurePassingShown, mergePassing, uploadReviewedLfs } from './publish.ts';
import * as prCreation from './pr-creation.ts';
import * as nativeStacks from './native-stack.ts';
import { isDeepStrictEqual } from 'node:util';
import { revealHiddenText, SHA_RE } from '../shared/validate.ts';
import { apiIdentity, positiveId, pullIdentity, repositoryIdentity, samePullBranchRepository } from './github-identity.ts';
import { StaleStateError } from '../shared/verification.ts';

// Stack-local proofs retain canonical identities independently of display snapshots.
const contextError = () => new Error('stack execution context changed; refresh and review again');
function repositoryContext(value: any, repo: string) {
  repositoryIdentity(value, repo);
  apiIdentity(value.url, repo, '');
  return { id: value.id, full_name: value.full_name, url: value.url, html_url: value.html_url };
}
function pullContext(value: any, repo: string, number: number) {
  pullIdentity(value, repo, number);
  if (!samePullBranchRepository(value, repo)) throw new Error(`PR #${number} head repository failed the canonical identity check. Cross-repository stacks are unsupported.`);
  positiveId(value.id);
  if (typeof value.node_id !== 'string' || !value.node_id) throw contextError();
  apiIdentity(value.url, repo, `/pulls/${number}`);
  apiIdentity(value.issue_url, repo, `/issues/${number}`);
  return { id: value.id, node_id: value.node_id, number: value.number, url: value.url, issue_url: value.issue_url, html_url: value.html_url,
    head: { ref: value.head?.ref, sha: value.head?.sha, repo: repositoryContext(value.head?.repo, repo) },
    base: { ref: value.base?.ref, sha: value.base?.sha, repo: repositoryContext(value.base?.repo, repo) } };
}
async function retainPullContext(before: Record<string, any>, repo: string, number: number, repository: ReturnType<typeof repositoryContext>) {
  const raw = await github.api(`repos/${repo}/pulls/${number}`);
  const proof = pullContext(raw, repo, number), p = before.pr;
  if (proof.id !== p.id || proof.node_id !== p.node_id || proof.html_url !== p.html_url
    || proof.head.ref !== p.head.ref || proof.head.sha !== p.head.sha || proof.base.ref !== p.base.ref || proof.base.sha !== p.base.sha
    || !isDeepStrictEqual(proof.head.repo, repository) || !isDeepStrictEqual(proof.base.repo, repository)) throw contextError();
  before.stackContext = proof;
  // Membership of one of GitHub's own stacks; absent for plain chained PRs.
  const member = nativeStacks.membership(raw);
  if (member) before.githubStack = member;
}

/** Read a commit by sha; the requested and the reported sha must both be the same exact commit id. */
async function readCommit(api: (path: string) => Promise<any>, repo: string, sha: string, unverified: () => Error): Promise<{ tree: unknown; parents: unknown[] | null }> {
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw unverified();
  let commit: any;
  try { commit = await api(`repos/${repo}/git/commits/${sha}`); } catch { throw unverified(); }
  if (typeof commit?.sha !== 'string' || !SHA_RE.test(commit.sha) || commit.sha !== sha) throw unverified();
  return { tree: commit.tree?.sha, parents: Array.isArray(commit.parents) ? commit.parents.map((parent: any) => parent?.sha) : null };
}
const sameParents = (got: unknown[] | null, parents: string[]) => !!got && got.length === parents.length && got.every((parent, i) => parent === parents[i]);

/** A stack merge commit GitHub reports must be exactly the reviewed merge: parents and simulated tree. */
export async function landedMerge(api: (path: string) => Promise<any>, repo: string, sha: string, parents: string[], tree: string, index: number): Promise<void> {
  const shown = typeof sha === 'string' && SHA_RE.test(sha) ? sha : JSON.stringify(String(sha).slice(0, 80));
  const commit = await readCommit(api, repo, sha, () => new Error(`stack layer ${index + 1} merge commit ${shown} could not be verified; inspect GitHub before retrying`));
  if (commit.tree !== tree || !sameParents(commit.parents, parents)) throw new Error(`stack layer ${index + 1} landed as merge commit ${sha}, which is not the reviewed merge; inspect GitHub before retrying`);
}

type Comparison = { status?: unknown; total_commits?: unknown; commits?: { sha?: unknown; parents?: ({ sha?: unknown } | null)[] }[] };
async function compareCommits(api: (path: string) => Promise<any>, repo: string, base: string, head: string): Promise<Comparison> {
  const c: Comparison = await api(`repos/${repo}/compare/${base}...${head}`);
  if (typeof c?.status !== 'string' || !Array.isArray(c.commits)) throw new Error(`comparison ${base}...${head} is unreadable`);
  return c;
}

/** Whether a branch tip contains sha: GitHub reports the tip as ahead of (or identical to) sha. */
export async function containsCommit(api: (path: string) => Promise<any>, repo: string, sha: string, tip: string): Promise<boolean> {
  const c = await compareCommits(api, repo, sha, tip);
  return c.status === 'ahead' || c.status === 'identical';
}

/**
 * Recovery's check for a stack layer whose PR GitHub does not report merged. The reviewed head is
 * 'absent' when the base tip does not contain it. When it is contained, only a verifiable merge
 * commit counts as 'complete': one reachable from the base tip, with parents exactly
 * [expectedBase, head] and the reviewed tree. Every other case is 'uncertain'. expectedBase is
 * omitted for layers after an unresolved one, so no merge can be verified for them.
 */
export async function unmergedLanding(api: (path: string) => Promise<any>, repo: string, tip: string | null, head: string, expectedBase: string | undefined, tree: string | undefined, index: number): Promise<{ state: 'complete' | 'absent' | 'uncertain'; sha?: string }> {
  if (!tip) return { state: 'absent' };
  let contained: boolean;
  try { contained = await containsCommit(api, repo, head, tip); } catch { return { state: 'uncertain' }; }
  if (!contained) return { state: 'absent' };
  if (!expectedBase || !tree) return { state: 'uncertain' };
  try {
    // Commits in the base tip but not in expectedBase; a truncated list cannot prove the merge is absent.
    const c = await compareCommits(api, repo, expectedBase, tip);
    if (c.status !== 'ahead' || !Array.isArray(c.commits) || c.total_commits !== c.commits.length) return { state: 'uncertain' };
    for (const commit of c.commits) {
      if (typeof commit?.sha !== 'string' || !sameParents((commit.parents ?? []).map((parent) => parent?.sha), [expectedBase, head])) continue;
      try { await landedMerge(api, repo, commit.sha, [expectedBase, head], tree, index); return { state: 'complete', sha: commit.sha }; } catch { /* not the reviewed merge */ }
    }
  } catch { /* fall through */ }
  return { state: 'uncertain' };
}

/**
 * How long execution waits for GitHub to finish computing a layer's mergeability (mergeable null
 * or false, or no test merge commit yet). Tests shorten it.
 */
export const testMergeWait = { attempts: 8, delayMs: 2000 };

/**
 * Compare GitHub's own test merge for a layer (the PR's merge_commit_sha while it is open) with
 * the simulated tree before the merge is requested, so a disagreement stops before anything
 * lands. Only a test merge whose parents are exactly [expected base tip, reviewed head] counts.
 * Returns whether the test merge was compared; false means GitHub did not provide a current one,
 * and the post-merge landedMerge check remains the guard.
 *
 * GitHub computes the test merge when a PR is opened or its head changes, against the base tip
 * of that moment, and keeps it: observed on github.com (2026-10-19), neither retargeting a PR
 * with PATCH base nor pushing to its base branch replaced merge_commit_sha within minutes, while
 * mergeable went back to true (clean). So a retargeted upper layer, or a bottom layer whose base
 * advanced since its last head push, always has a settled test merge against an older base.
 * Waiting rarely makes it current, so a settled test merge with other parents gets one more reading
 * after one delay and then falls back; only a computation still in progress (mergeable not true,
 * no commit yet, unreadable) is waited out in the loop.
 */
export async function checkTestMerge(readPull: () => Promise<any>, api: (path: string) => Promise<any>, repo: string, parents: string[], tree: string, index: number): Promise<boolean> {
  const unverified = () => new Error(`stack layer ${index + 1} test merge could not be verified; nothing was merged, inspect GitHub before retrying`);
  // mergeable false can be stale right after a retarget, and the test merge commit may not be
  // readable yet: both are waited out. Only a current test merge with another tree refuses
  // at once; a PR GitHub still reports as conflicting after the wait refuses too.
  // conflicting reflects only the last read: an earlier false that cleared does not refuse, and
  // a real conflict GitHub has not reported yet is still stopped by the merge PUT's 405.
  let conflicting = false;
  for (let attempt = 0; attempt < testMergeWait.attempts; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, testMergeWait.delayMs));
    const live = await readPull();
    conflicting = live?.mergeable === false;
    let sha = live?.merge_commit_sha;
    if (live?.mergeable !== true || typeof sha !== 'string' || !SHA_RE.test(sha)) continue;
    let commit: Awaited<ReturnType<typeof readCommit>>;
    try { commit = await readCommit(api, repo, sha, unverified); } catch { continue; }
    // A settled test merge against another base is usually not recomputed by GitHub (see above),
    // so one more reading after the same delay may still show the expected parents; otherwise fall back.
    if (!sameParents(commit.parents, parents)) {
      await new Promise((resolve) => setTimeout(resolve, testMergeWait.delayMs));
      const again = await readPull();
      const againSha = again?.merge_commit_sha;
      if (again?.mergeable !== true || typeof againSha !== 'string' || !SHA_RE.test(againSha)) return false;
      try { commit = await readCommit(api, repo, againSha, unverified); sha = againSha; } catch { return false; }
      if (!sameParents(commit.parents, parents)) return false;
    }
    if (commit.tree !== tree) throw new Error(`GitHub's test merge for stack layer ${index + 1} (${sha}) has a different tree than the reviewed merge; nothing was merged, refresh and review again`);
    return true;
  }
  if (conflicting) throw new Error(`GitHub reports that stack layer ${index + 1} does not merge cleanly; nothing was merged, inspect GitHub before retrying`);
  return false;
}

const uncontainedLayer = (i: number, p: { number: number; head: { sha: string } }, below: { number: number; head: { sha: string } }) =>
  `stack layer ${i + 1} (PR #${p.number}, head ${p.head.sha.slice(0, 7)}) does not contain the head of layer ${i} (PR #${below.number}, ${below.head.sha.slice(0, 7)}); rebase PR #${p.number} onto PR #${below.number} and push it, or merge the PRs separately`;

/**
 * Execution's check, through GitHub's compare API with the acting credential, that layer i's head
 * contains the head of layer i - 1. Preparation checks the same pinned commits in the mirror. Every
 * pair is checked before the first write, and each again before the first write to its upper layer;
 * a comparison GitHub cannot answer fails closed. `unwritten` says what is still untouched.
 */
async function assertLayerContained(api: (path: string) => Promise<any>, repo: string, i: number, p: { number: number; head: { sha: string } }, below: { number: number; head: { sha: string } }, unwritten: string): Promise<void> {
  let contained: boolean;
  try { contained = await containsCommit(api, repo, below.head.sha, p.head.sha); }
  catch { throw new Error(`could not verify on GitHub that stack layer ${i + 1} (PR #${p.number}) contains the head of layer ${i} (PR #${below.number}); ${unwritten}, inspect GitHub before retrying`); }
  if (!contained) throw new Error(`${uncontainedLayer(i, p, below)}; ${unwritten}`);
}

/**
 * A merge of PRs in one of GitHub's own stacks. GitHub refuses the plain merge endpoint for them and
 * merges from the bottom up to the requested PR, so the request must be the stack's lowest open PRs.
 */
async function nativeMergeContext(repo: string, pulls: Record<string, any>[], base: string): Promise<{ id: number; number: number; base: string; pulls: { number: number; state: string; merged: boolean }[]; tree?: string | null } | null> {
  const members = pulls.map((p) => p.githubStack as { id: number; number: number } | undefined);
  if (!members.some(Boolean)) return null;
  if (members.some((m) => !m || m.id !== members[0]!.id)) throw new Error('every PR in the merge must belong to the same GitHub stack');
  const stack = await nativeStacks.readStack(github.api, repo, members[0]!.number);
  if (!stack || stack.id !== members[0]!.id) throw new Error('GitHub stack changed while loading; refresh and review again');
  const open = stack.pulls.filter((p) => p.state === 'open' && !p.merged).map((p) => p.number);
  const requested = pulls.map((p) => p.pr.number);
  if (!isDeepStrictEqual(requested, open.slice(0, requested.length))) {
    throw new Error(`GitHub stack #${stack.number} merges from its lowest open PR upward; its open PRs are ${open.map((n) => `#${n}`).join(', ')}, so list them from #${open[0]} up to the PR to merge`);
  }
  // GitHub merges into the stack's base: it must be the base the review simulates and proves.
  if (!stack.open) throw new Error(`GitHub stack #${stack.number} is closed; refresh and review again`);
  if (stack.base !== base) throw new Error(`GitHub stack #${stack.number} merges into ${stack.base}, but PR #${pulls[0].pr.number} targets ${base}; wait for GitHub to retarget it, then refresh`);
  return { id: stack.id, number: stack.number, base: stack.base, pulls: stack.pulls.map((p) => ({ number: p.number, state: p.state, merged: p.merged })) };
}

/** How long execution waits for GitHub's background stack merge. Tests shorten it. */
export const asyncMergeWait = { attempts: 90, delayMs: 2000 };

/** Follows GitHub's asynchronous merge until it reports a merge commit; anything else stops for a human. */
async function asyncMergeResult(api: (path: string) => Promise<any>, route: string, submitted: any): Promise<string> {
  const uuid = submitted?.details?.uuid;
  let result = submitted;
  for (let attempt = 0; ; attempt++) {
    if (result?.status === 'merged') {
      if (typeof result.details?.sha !== 'string' || !SHA_RE.test(result.details.sha)) throw new Error('GitHub reported the stack merged without a valid merge commit; inspect GitHub before retrying');
      return result.details.sha;
    }
    if (result?.status === 'failed') throw new Error(`GitHub did not merge the stack: ${revealHiddenText(String(result.details?.message ?? 'no reason given').slice(0, 300))}; inspect GitHub before retrying`);
    if (result?.status !== 'pending' || typeof uuid !== 'string' || !/^[0-9a-f-]{36}$/i.test(uuid)) throw new Error('GitHub returned an unexpected stack merge result; inspect GitHub before retrying');
    if (attempt >= asyncMergeWait.attempts) throw new Error(`GitHub is still merging the stack (merge request ${uuid}); inspect GitHub before retrying`);
    await new Promise((resolve) => setTimeout(resolve, asyncMergeWait.delayMs));
    result = await api(`${route}/merge-async/${uuid}`);
  }
}

export const isStack = (type: string) => ['stack.create', 'stack.sync', 'stack.merge'].includes(type);

/**
 * The commit_title and commit_message for each stack merge layer; {} keeps GitHub's default text.
 * A GitHub stack lands as one merge commit of its top PR, so it takes at most one message, for that PR.
 */
export function mergeMessagePayloads(draft: OperationFields, snapshot: Record<string, any>): { commit_title?: string; commit_message?: string }[] {
  const pulls: number[] = snapshot.pulls.map((p: any) => p.pr.number);
  const messages = parseMergeMessages(draft.messages, pulls.map(String));
  if (snapshot.native && messages.some((m) => m.pull !== pulls.at(-1))) {
    throw new Error(`GitHub stack #${snapshot.native.number} merges as one merge commit, so it takes one message, for its top PR #${pulls.at(-1)}. To give each PR its own merge commit, unstack the PRs first (gh-gate stack unstack ${snapshot.native.number}) and merge them with gh-gate stack merge`);
  }
  return pulls.map((n) => {
    const m = messages.find((x) => x.pull === n);
    return m ? { commit_title: m.subject, commit_message: m.body } : {};
  });
}

/** Legacy layer plans must be refreshed before any credential-bearing preflight. */
export function assertCreationAccounts(r: GateRequest): void {
  if (r.type !== 'stack.create') return;
  const branches = r.operation?.snapshot.branches, retained = r.operation?.prCreations;
  const pinned = (plan: any) => Number.isSafeInteger(plan?.viewer?.id) && plan.viewer.id > 0;
  if (!Array.isArray(branches) || !branches.length || branches.some(branch => !pinned(branch.creationPlan))
    || !Array.isArray(retained) || retained.length !== branches.length || retained.some(entry => !pinned(entry.plan))) {
    throw new Error('Refresh GitHub state and review the acting account for every stack layer before approving');
  }
}

/** Content saves retain the exact reviewed remote objects, identities and leases. */
export function contentSnapshot(r: GateRequest, fields: OperationFields): Record<string, any> | null {
  if (!['stack.create', 'stack.sync'].includes(r.type) || !r.operation?.stack) return null;
  const op = r.operation, sync = r.type === 'stack.sync';
  const old = parseStack(String(op.draft.plan), sync), next = parseStack(String(fields.plan), sync);
  const keys = new Set([...Object.keys(op.draft), ...Object.keys(fields)]);
  if ([...keys].some((key) => key !== 'plan' && !isDeepStrictEqual(op.draft[key], fields[key]))
    || old.base !== next.base || old.branches.length !== next.branches.length
    || old.branches.some((branch, i) => branch.head !== next.branches[i].head || branch.number !== next.branches[i].number)) return null;
  const snapshot = structuredClone(op.snapshot);
  if (snapshot.base !== old.base || snapshot.branches?.length !== old.branches.length) throw new Error('saved stack context is missing; refresh and review before saving content');
  for (let i = 0; i < old.branches.length; i++) {
    const branch = snapshot.branches[i], pin = op.stack!.refs[i];
    if (!pin || branch.head !== old.branches[i].head || branch.ref !== pin.ref || branch.new_sha !== pin.sha) throw new Error('saved stack pins changed; submit a new plan');
    if (r.type === 'stack.create') {
      const plan = branch.creationPlan;
      if (!plan || plan.repo !== r.repo || plan.head !== branch.head || plan.headSha !== branch.new_sha || plan.fields.base !== branch.base || plan.baseSha !== branch.base_sha) throw new Error('saved stack creation identities are missing; refresh and review before saving content');
      branch.creationPlan = prCreation.withFields(plan, { ...plan.fields, title: next.branches[i].title, body: next.branches[i].body, draft: next.branches[i].draft });
    }
  }
  return snapshot;
}

export async function snapshot(type: string, repo: string, fields: OperationFields, refs: { ref: string; sha: string }[]): Promise<Record<string, any>> {
  if (type === 'stack.merge') {
    if (!Array.isArray(fields.pulls) || fields.pulls.length < 1 || fields.pulls.length > 10 || fields.pulls.some((n) => !/^[1-9]\d{0,9}$/.test(n)) || new Set(fields.pulls).size !== fields.pulls.length) throw new Error('provide 1-10 distinct PR numbers in bottom-to-top order');
    const info = await github.api(`repos/${repo}`);
    const repository = repositoryContext(info, repo);
    const pulls: Record<string, any>[] = [];
    let base = '';
    for (const n of fields.pulls) {
      const before = await operations.snapshot('pr.merge', repo, n, { method: 'merge' }, undefined, true, false);
      if (before.pr.state !== 'open' || before.pr.draft) throw new Error('stack merges need open, ready PRs from this repository');
      await retainPullContext(before, repo, Number(n), repository);
      if (!base) base = before.pr.base.ref;
      // GitHub stack members are checked against the stack itself below, with a message naming its open PRs.
      else if (before.pr.base.ref !== pulls.at(-1)!.pr.head.ref && !(before.githubStack && pulls[0].githubStack)) throw new Error('PRs must form a continuous stack, bottom first');
      pulls.push(before);
    }
    const native = await nativeMergeContext(repo, pulls, base);
    // GitHub's base.sha stays at the base tip of the bottom PR's last head push. Pin the live
    // base tip instead, provided it still contains that commit: the approval, the reviewed diff
    // and execution's exact branch checks then all describe the commit the merges will land on.
    // The ordered merges are simulated here, so each layer's result tree is part of the revision:
    // approval and execution recompute it from the pinned commits through ensureCurrent, and
    // execution requires every landed merge commit to have exactly that tree and those parents.
    const { baseSha, merges } = await git.withMirror(repo, async () => {
      await git.ensureMirror(repo);
      // One short-deadline fetch for the base and every head; ensureCurrent repeats it, with the
      // same exact checks, at approval and execution.
      const baseSha = await git.fetchStackMergeRefs(repo, { branch: base, sha: pulls[0].pr.base.sha }, pulls.map((p) => ({ ref: `refs/heads/${p.pr.head.ref}`, sha: p.pr.head.sha })));
      const merges = (await git.simulateMerges(repo, baseSha, pulls.map((p) => p.pr.head.sha))).map((m) => m && ('tree' in m ? { tree: m.tree } : { conflicts: m.conflicts }));
      // GitHub merges one of its own stacks as a single merge commit of the top head into the base.
      if (native) {
        const [single] = await git.simulateMerges(repo, baseSha, [pulls.at(-1)!.pr.head.sha]);
        native.tree = single && 'tree' in single ? single.tree : null;
      }
      return { baseSha, merges };
    });
    // comparison: 3 marks snapshots whose reviewed diff simulates the ordered merges and whose
    // merges carry the simulated trees. Older requests no longer match their revision, so
    // approval forces a refresh.
    // deleteBranchOnMerge: the repository setting "Automatically delete head branches", recorded as
    // read. With it on, GitHub is expected to delete a head branch after its merge; that is not
    // verified for this ordered merge (GitHub retargets pull requests based on a deleted branch,
    // while the next layer here must still report its reviewed base) nor for a native stack merge.
    // Every layer lands on the base, so its issues close when that is the default branch.
    const closing = base === info.default_branch ? await Promise.all(pulls.map((p) => closingIssues(repo, p.pr, p.pr.base.ref === base))) : [];
    const closesIssues = base !== info.default_branch ? { ...CLOSES_NOTHING } : closing.some((c) => c === null) ? null : { issues: [...new Map(closing.flatMap((c) => c!.issues).reverse().map((i) => [`${i.repo}#${i.number}`, i])).values()].reverse(), more: closing.reduce((sum, c) => sum + c!.more, 0) };
    return { comparison: 3, base, base_sha: baseSha, repository, pulls, merges, ...(native ? { native } : {}), deleteBranchOnMerge: operations.deleteBranchOnMerge(info), closesIssues,
      // Merging into the branch of another pull request adds commits to that one, like a push.
      ...(base === info.default_branch ? {} : await branchAutoMerge(repo, base, info)) };
  }
  // A custom stack base still requires the canonical repository identity. No rule pushes the default branch.
  const defaultBranch = await github.defaultBranch(repo);
  const repository = type === 'stack.sync' ? repositoryContext(await github.api(`repos/${repo}`), repo) : undefined;
  const plan = parseStack(String(fields.plan), type === 'stack.sync');
  // A new stack of two or more PRs is also linked as a GitHub stack where the repository has them.
  // Linking is an extra step: a failed probe only leaves it out of the review.
  const link = type === 'stack.create' && plan.branches.length >= 2 && await nativeStacks.enabled(github.api, repo, true);
  if (plan.branches.length !== refs.length || plan.branches.some((b, i) => refs[i].ref !== `refs/heads/${b.head}`)) throw new Error('branch heads are pinned; submit a new request to change the stack branches');
  return git.withMirror(repo, async () => {
    const rootSha = await git.fetchBase(repo, plan.base);
    const branches: Record<string, any>[] = [];
    let previous = rootSha;
    let base = plan.base;
    for (let i = 0; i < plan.branches.length; i++) {
      const b = plan.branches[i]; const pin = refs[i];
      if (!await git.isAncestor(repo, previous, pin.sha)) throw new Error(`${b.head} does not contain the preceding stack layer; rebase locally first`);
      const old = await git.remoteRefSha(repo, pin.ref);
      if (old) await git.fetchRef(repo, pin.ref, old);
      const fastForward = !old || await git.isAncestor(repo, old, pin.sha);
      if (!fastForward && !fields['force-with-lease']) throw new Error(`${b.head} needs --force-with-lease`);
      let pr: Record<string, any> | null = null;
      if (b.number) {
        pr = await operations.snapshot('pr.edit', repo, String(b.number), {});
        await retainPullContext(pr, repo, b.number, repository!);
        if (pr.pr.head.ref !== b.head || pr.pr.head.repo !== repo || pr.pr.state !== 'open') throw new Error(`PR #${b.number} does not match open branch ${b.head}`);
        if (pr.githubStack && pr.pr.base.ref !== base) throw new Error(`PR #${b.number} is in GitHub stack #${pr.githubStack.number}, which does not allow base changes; run gh-gate stack unstack ${pr.githubStack.number} first`);
      } else {
        const existing = await github.allPages(`repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${repo.split('/')[0]}:${b.head}`)}`);
        if (existing.length) throw new Error(`${b.head} already has an open PR; use stack sync`);
      }
      const creationPlan = type === 'stack.create' ? await prCreation.prepare(repo, b.head,
        { title: b.title, body: b.body, base, draft: b.draft, reviewers: [], assignees: [], labels: [], projects: [], milestone: null },
        { headSha: pin.sha, baseSha: previous }) : undefined;
      branches.push({ head: b.head, ref: pin.ref, new_sha: pin.sha, old_sha: old, base, base_sha: previous, fast_forward: fastForward, pr,
        ...(creationPlan ? { creationPlan } : {}) });
      previous = pin.sha; base = b.head;
    }
    return { base: plan.base, base_sha: rootSha, default_branch: defaultBranch, ...(repository ? { repository } : {}), branches, ...(link ? { githubStack: true } : {}) };
  });
}

export async function prepare(raw: any, id: string): Promise<NonNullable<GateRequest['operation']>> {
  const { fields } = validateOperation(raw.type, '', raw.fields);
  let refs: { ref: string; sha: string }[] = [];
  if (raw.type !== 'stack.merge') {
    const plan = parseNewStack(String(fields.plan), raw.type === 'stack.sync');
    if (!Array.isArray(raw.refs) || raw.refs.length !== plan.branches.length || raw.refs.some((r: any, i: number) => r?.ref !== `refs/heads/${plan.branches[i].head}`)) throw new Error('invalid stack refs');
    refs = raw.refs.map((r: any) => ({ ref: r.ref, sha: r.sha }));
    await git.withMirror(raw.repo, () => git.importBundle(raw.repo, id, raw.bundle, refs, raw.prerequisite));
  } else if (raw.bundle !== undefined || raw.refs !== undefined) throw new Error('stack merge cannot carry git objects');
  const before = await snapshot(raw.type, raw.repo, fields, refs);
  return { target: '', spec: operationSpec(raw.type), original: structuredClone(fields), draft: fields, snapshot: before, revision: operations.revision(before, { ignoreMergeability: operations.ignoresMergeability(raw.type) }), stack: { refs }, steps: [] };
}

/** Retain an earlier failed request's verified objects without touching the agent workspace. */
export async function prepareRetained(raw: any, id: string, refs: { ref: string; sha: string }[]): Promise<NonNullable<GateRequest['operation']>> {
  if (!['stack.create', 'stack.sync'].includes(raw.type)) throw new Error('unsupported retained stack');
  const { fields } = validateOperation(raw.type, '', raw.fields);
  const plan = parseStack(String(fields.plan), raw.type === 'stack.sync');
  if (refs.length !== plan.branches.length || refs.some((ref, i) => ref.ref !== `refs/heads/${plan.branches[i].head}`)) throw new Error('retained refs do not match the reviewed stack');
  await git.withMirror(raw.repo, () => git.retainObjects(raw.repo, id, refs));
  const before = await snapshot(raw.type, raw.repo, fields, refs);
  return { target: '', spec: operationSpec(raw.type), original: structuredClone(fields), draft: fields, snapshot: before, revision: operations.revision(before, { ignoreMergeability: operations.ignoresMergeability(raw.type) }), stack: { refs: structuredClone(refs) }, steps: [] };
}

/** What each layer of a stack publication is compared with. */
function layerComparisons(before: Record<string, any>): Record<string, any>[] {
  // LFS objects are needed only for pointers that neither the root base nor any branch's current GitHub tip has.
  const known = [before.base_sha, ...before.branches.map((x: any) => x.old_sha).filter(Boolean)];
  return before.branches.map((b: any) => ({ old_commit: b.base_sha, new_commit: b.new_sha, lfs_known: known }));
}

export async function enrich(r: GateRequest): Promise<void> {
  const op = r.operation!; const before = op.snapshot;
  const comparisons: Awaited<ReturnType<typeof comparison>>[] = [];
  if (r.type === 'stack.merge') {
    // The aggregate comparison includes every commit that the ordered merges will introduce.
    // The merges are simulated in order with git's ort merge, as GitHub's merge method performs
    // them: layer i is merged into the result of the merges below it (the pinned base tip for the
    // bottom PR). Each layer's diff is the tree change its merge makes, so a layer that reverts a
    // base change is shown as such; a conflict blocks approval. Each layer lists the commits its
    // merge brings in: its head's history minus the pinned base tip and every head below it.
    await git.withMirror(r.repo, async () => {
      await git.ensureMirror(r.repo);
      await git.fetchStackMergeRefs(r.repo, { branch: before.base, sha: before.base_sha, exact: true }, before.pulls.map((p: any) => ({ ref: `refs/heads/${p.pr.head.ref}`, sha: p.pr.head.sha })));
      const heads: string[] = before.pulls.map((p: any) => p.pr.head.sha);
      const merges = await git.simulateMerges(r.repo, before.base_sha, heads, { diffs: true });
      if (!Array.isArray(before.merges) || merges.length !== heads.length || merges.some((m, i) => {
        const saved = before.merges[i];
        return m === null ? saved !== null : 'tree' in m ? saved?.tree !== m.tree : !isDeepStrictEqual(saved?.conflicts, m.conflicts);
      })) throw new Error('stack merge simulation changed; refresh and review again');
      for (let i = 0; i < heads.length; i++) {
        const commits = await git.commitsBetween(r.repo, before.base_sha, heads[i], heads.slice(0, i));
        const merged = merges[i];
        if (!merged) comparisons.push({ commits, diff: '', prepareErrors: [`stack layer ${i + 1} cannot be previewed after a conflicting layer`] });
        else if ('conflicts' in merged) comparisons.push({ commits, diff: '', prepareErrors: [`stack layer ${i + 1} conflicts with the merges below it (${merged.conflicts.slice(0, 20).map((name) => revealHiddenText(JSON.stringify(name))).join(', ')}); resolve and review again`] });
        else comparisons.push({ commits, diff: merged.diff!.diff, prepareErrors: merged.diff!.truncated ? [`stack layer ${i + 1} diff exceeds 8 MiB; split the stack`] : [] });
        // A head the base tip already contains has nothing to merge; GitHub may still list its PR as open.
        if (await git.isAncestor(r.repo, heads[i], before.base_sha)) comparisons[i].prepareErrors.push(`PR #${before.pulls[i].pr.number}'s head is already in ${before.base}; nothing to merge (GitHub may not have marked the PR merged yet)`);
        // Chained bases are not enough: each layer must build on the reviewed head of the layer below.
        if (i && !await git.isAncestor(r.repo, heads[i - 1], heads[i])) comparisons[i].prepareErrors.push(uncontainedLayer(i, before.pulls[i].pr, before.pulls[i - 1].pr));
      }
    });
  } else {
    for (const [i, layer] of layerComparisons(before).entries()) {
      const c = await comparison(r.repo, layer);
      // Stacks do not list files that are not rendered in full: a layer that has one is refused.
      if (c.unreviewed?.files.length) c.prepareErrors.push(`stack layer ${i + 1} diff exceeds 8 MiB; split the stack`);
      comparisons.push(c);
    }
  }
  r.commits = [...new Map(comparisons.flatMap((c) => c.commits).map((c) => [c.sha, c])).values()];
  // Nothing between the layers: the page refuses every line that is not part of a diff.
  r.diff = comparisons.map((c) => c.diff).join('');
  r.diffMark = git.diffMark(r.diff);
  r.diffLayers = comparisons.map((c) => c.diff.length);
  r.prepareErrors = comparisons.flatMap((c) => c.prepareErrors);
  // Each layer lists the LFS objects its own commits bring in; together they are what the stack uploads.
  const lfs = new Map(comparisons.flatMap((c) => c.lfs?.objects ?? []).map((o) => [o.oid, o]));
  if (lfs.size) r.lfs = { objects: [...lfs.values()].sort((a, b) => a.oid < b.oid ? -1 : 1), totalBytes: [...lfs.values()].filter((o) => o.upload).reduce((sum, o) => sum + o.size, 0) };
  else delete r.lfs;
  r.passing = mergePassing(comparisons.map((c) => c.passing)); // assigned even when empty, so a copy of r clears an earlier list
  if (r.type === 'stack.create') op.prCreations = before.branches.map((branch: any) => {
    if (!branch.creationPlan) throw new Error('stack creation plan is missing; refresh before approving');
    return { plan: branch.creationPlan, progress: prCreation.initialProgress(branch.creationPlan) };
  });
  if (Buffer.byteLength(r.diff) > 8 * 1024 * 1024) r.prepareErrors.push('combined stack diff exceeds 8 MiB; split the stack');
  const native = r.type === 'stack.merge' ? before.native : null;
  let titles: (string | undefined)[] = [];
  if (r.type === 'stack.merge') { try { titles = mergeMessagePayloads(op.draft, before).map((m) => m.commit_title); } catch (e) { r.prepareErrors.push((e as Error).message); } }
  const titled = (i: number) => titles[i] === undefined ? ' (GitHub\'s default message)' : `: ${JSON.stringify(titles[i])}`;
  if (native) {
    // GitHub lands the stack as one merge of the top head; it must give the same result as the layer-by-layer preview.
    if (typeof native.tree !== 'string') r.prepareErrors.push(`GitHub stack #${native.number} merges as one merge commit of PR #${before.pulls.at(-1).pr.number}, which conflicts with ${before.base}`);
    else if (before.merges.at(-1)?.tree !== native.tree) r.prepareErrors.push(`GitHub stack #${native.number} merges as one merge commit, whose result differs from the layer-by-layer preview; unstack the PRs to merge them in order`);
    const above = native.pulls.filter((p: any) => p.state === 'open' && !p.merged && !before.pulls.some((q: any) => q.pr.number === p.number)).map((p: any) => `#${p.number}`);
    op.steps = [{ label: `Merge ${before.pulls.map((p: any) => `#${p.pr.number}`).join(', ')} as GitHub stack #${native.number} with one merge commit${titled(before.pulls.length - 1)}${above.length ? `; GitHub then rebases ${above.join(', ')}` : ''}`, status: 'waiting' }];
  } else if (r.type === 'stack.merge') op.steps = before.pulls.flatMap((p: any, i: number) => [...(i ? [{ label: `Retarget #${p.pr.number} to ${before.base}`, status: 'waiting' as const }] : []), { label: `Merge #${p.pr.number} with a merge commit${titled(i)}`, status: 'waiting' as const }]);
  else op.steps = [{ label: 'Publish all branches atomically with exact leases', status: 'waiting' }, ...before.branches.map((b: any) => ({ label: `${r.type === 'stack.create' ? 'Create' : 'Update'} PR: ${b.head} → ${b.base}`, status: 'waiting' as const })),
    ...(r.type === 'stack.create' && before.githubStack ? [{ label: 'Link the PRs as a GitHub stack', status: 'waiting' as const }] : [])];
}

export async function ensureCurrent(r: GateRequest): Promise<void> {
  assertCreationAccounts(r);
  const op = r.operation!;
  const live = await snapshot(r.type, r.repo, op.draft, op.stack!.refs);
  // A stack merge saved before the head branch setting was recorded is checked against the shape
  // it was reviewed with, so it stays approvable exactly as it was. Refresh adds the setting.
  if (!Object.hasOwn(op.snapshot, 'deleteBranchOnMerge')) delete live.deleteBranchOnMerge;
  if (!Object.hasOwn(op.snapshot, 'closesIssues')) delete live.closesIssues;
  settleAutoMerge(live, op.snapshot, r.status !== 'pending');
  if (operations.revision(live, { ignoreMergeability: operations.ignoresMergeability(r.type) }) !== op.revision) throw new StaleStateError('stack branches or PRs changed; refresh and review again');
  if (r.type !== 'stack.merge') await ensurePassingShown(r, layerComparisons(live));
}

export async function execute(r: GateRequest, save: (msg: string) => Promise<void>, beforeWrite?: () => Promise<void>, beforeCreate?: (plan: PrCreationPlan) => Promise<void>): Promise<string> {
  assertCreationAccounts(r);
  const op = r.operation!; let index = 0; let lastUrl = `https://github.com/${r.repo}/pulls`;
  const step = async (fn: () => Promise<string | void>) => {
    const item = op.steps![index++]; item.status = 'running'; await save(item.label);
    try { const url = await fn(); item.status = 'done'; if (url) { item.url = url; lastUrl = url; } await save(`completed: ${item.label}`); }
    catch (e) { item.status = 'failed'; item.error = String((e as Error).message).slice(0, 2000); await save(`failed: ${item.label}`); throw e; }
  };
  // Execution never adopts a new saved plan across credential, proof or store awaits.
  const intent = () => ({ repo: r.repo, type: r.type, draft: op.draft, original: op.original, snapshot: op.snapshot, revision: op.revision, refs: op.stack?.refs });
  const approved = structuredClone(intent()), repo = approved.repo, root = `repos/${repo}`;
  if (approved.type !== 'stack.create') {
    const repository = approved.snapshot.repository;
    if (!repository) throw contextError();
    repositoryContext(repository, repo);
    const layers = approved.type === 'stack.merge' ? approved.snapshot.pulls : approved.snapshot.branches?.map((b: any) => b.pr);
    if (!Array.isArray(layers) || !layers.length) throw contextError();
    for (const layer of layers) {
      const p = layer?.pr, saved = layer?.stackContext;
      if (!p?.head || !p.base || !saved?.head || !saved.base || saved.number !== p.number || saved.id !== p.id || saved.node_id !== p.node_id || saved.html_url !== p.html_url
        || saved.head.ref !== p.head.ref || saved.head.sha !== p.head.sha || saved.base.ref !== p.base.ref || saved.base.sha !== p.base.sha
        || !/^[0-9a-f]{40}$/.test(saved.head.sha) || !/^[0-9a-f]{40}$/.test(saved.base.sha)
        || !isDeepStrictEqual(saved.head.repo, repository) || !isDeepStrictEqual(saved.base.repo, repository)) throw contextError();
      // Validate canonical routes in retained evidence before any publication or credential read.
      pullContext(saved, repo, p.number);
    }
  }
  const assertIntent = async () => { if (r.operation !== op || !isDeepStrictEqual(intent(), approved)) throw contextError(); };
  const policy = async () => { await assertIntent(); await beforeWrite?.(); await assertIntent(); };
  const branch = async (api: typeof github.api, ref: string, sha: string) => {
    const live = await api(`${root}/branches/${encodeURIComponent(ref)}`);
    if (live?.name !== ref || live?.commit?.sha !== sha) throw contextError();
  };
  const prove = async (api: typeof github.api, saved: any, headSha: string, baseRef: string, baseSha: string, refs: { ref: string; sha: string }[] = []) => {
    await assertIntent();
    if (!saved || !approved.snapshot.repository) throw contextError();
    const live = await api(`${root}/pulls/${saved.number}`);
    const expected = structuredClone(saved); expected.head.sha = headSha; expected.base.ref = baseRef; expected.base.sha = baseSha;
    if (live?.state !== 'open' || !isDeepStrictEqual(pullContext(live, repo, saved.number), expected)) throw contextError();
    for (const ref of refs) await branch(api, ref.ref, ref.sha);
    const repository = repositoryContext(await api(root), repo);
    if (!isDeepStrictEqual(repository, approved.snapshot.repository)
      || !isDeepStrictEqual(expected.head.repo, repository) || !isDeepStrictEqual(expected.base.repo, repository)) throw contextError();
    await assertIntent();
    return live;
  };
  if (r.type === 'stack.merge' && approved.snapshot.native) {
    const native = approved.snapshot.native, pulls = approved.snapshot.pulls, top = pulls.at(-1);
    // The landed tree must be the reviewed layer-by-layer result, whatever happened to prepareErrors.
    if (approved.snapshot.comparison !== 3 || typeof native.tree !== 'string' || !SHA_RE.test(native.tree) || approved.snapshot.merges?.at(-1)?.tree !== native.tree) throw contextError();
    const message = mergeMessagePayloads(approved.draft, approved.snapshot).at(-1)!;
    await step(async () => github.withCredential(async api => {
      // GitHub merges only the top head, so every layer must contain the one below or its PR would close without its commits.
      for (let j = 1; j < pulls.length; j++) await assertLayerContained(api, repo, j, pulls[j].pr, pulls[j - 1].pr, 'nothing was merged');
      const verify = async () => {
        for (const [i, layer] of pulls.entries()) {
          const live = await prove(api, layer.stackContext, layer.pr.head.sha, layer.pr.base.ref, layer.pr.base.sha, i ? [] : [{ ref: approved.snapshot.base, sha: approved.snapshot.base_sha }]);
          if (live.draft !== false || nativeStacks.membership(live)?.id !== native.id) throw contextError();
        }
        const stack = await nativeStacks.readStack(api, repo, native.number);
        if (!stack || stack.id !== native.id || !stack.open || stack.base !== native.base || native.base !== approved.snapshot.base || !isDeepStrictEqual(stack.pulls.map((p) => ({ number: p.number, state: p.state, merged: p.merged })), native.pulls)) throw contextError();
      };
      await verify();
      // The sha lease covers the top head; verify() pins every lower head immediately before dispatch.
      const route = `${root}/pulls/${top.pr.number}`;
      let sent = false;
      const submitted = await api(`${route}/merge-async`, 'PUT', { sha: top.pr.head.sha, merge_method: 'merge', merge_action: 'direct_merge', ...message }, async () => {
        // Saved before it is sent: a lost answer or a restart must not look as if nothing had been asked.
        op.asyncMerge = { pull: top.pr.number };
        await save('sending the stack merge to GitHub');
        await verify(); await policy(); sent = true;
      }).catch(async (error: unknown) => {
        const status = httpStatus(error);
        if (!sent || status !== null && refusedStatus(status)) { delete op.asyncMerge; await save('GitHub was not asked to merge the stack, or refused it'); }
        throw error;
      });
      if (submitted?.status === 'pending' && typeof submitted.details?.uuid === 'string') {
        op.asyncMerge = { pull: top.pr.number, uuid: submitted.details.uuid };
        await save(`GitHub accepted the stack merge (merge request ${submitted.details.uuid})`);
      }
      if (submitted?.status === 'failed') { delete op.asyncMerge; await save('GitHub did not merge the stack'); }
      const sha = await asyncMergeResult(api, route, submitted);
      await landedMerge(api, repo, sha, [approved.snapshot.base_sha, top.pr.head.sha], native.tree, pulls.length - 1);
      for (const layer of pulls) {
        const live = await api(`${root}/pulls/${layer.pr.number}`);
        // The lease covers only the top head: each PR must report the reviewed head merged by this commit.
        if (live?.merged !== true || live.id !== layer.pr.id || live.merge_commit_sha !== sha || live.head?.sha !== layer.pr.head.sha) throw new Error(`GitHub merged the stack as ${sha} but does not report PR #${layer.pr.number} merged at its reviewed head; inspect GitHub before retrying`);
      }
      return top.pr.html_url;
    }, assertIntent));
  } else if (r.type === 'stack.merge') {
    // base_sha is the live base tip pinned at preparation (it contains the bottom PR's reported
    // base.sha). The base branch must still be exactly that commit, then each confirmed merge.
    let expectedBase = approved.snapshot.base_sha;
    // Each layer's simulated merge tree is covered by the approved revision and was recomputed
    // from the pinned commits by ensureCurrent; a request without them cannot be executed.
    const trees: string[] = approved.snapshot.pulls.map((_: any, i: number) => approved.snapshot.merges?.[i]?.tree);
    const messages = mergeMessagePayloads(approved.draft, approved.snapshot);
    if (approved.snapshot.comparison !== 3 || !Array.isArray(approved.snapshot.merges) || approved.snapshot.merges.length !== trees.length
      || trees.some((tree) => typeof tree !== 'string' || !/^[0-9a-f]{40}$/.test(tree))) throw contextError();
    for (let i = 0; i < approved.snapshot.pulls.length; i++) {
      const layer = approved.snapshot.pulls[i], p = layer.pr, saved = layer.stackContext;
      const verify = async (api: typeof github.api, retargeted: boolean) => {
        // The bottom PR is never retargeted, so GitHub keeps reporting its reviewed base.sha.
        const live = await prove(api, saved, p.head.sha, retargeted ? approved.snapshot.base : p.base.ref,
          retargeted && i ? expectedBase : p.base.sha, [{ ref: approved.snapshot.base, sha: expectedBase }]);
        if (live.draft !== false) throw contextError();
        return live;
      };
      // A second guard: every upper layer is retargeted before it is merged, so containment is checked again there, before any write to it.
      if (i) await step(async () => {
        await github.withCredential(async api => {
          await assertLayerContained(api, repo, i, p, approved.snapshot.pulls[i - 1].pr, 'nothing was written for this layer');
          const changed = await api(`${root}/pulls/${p.number}`, 'PATCH', { base: approved.snapshot.base }, async () => { await verify(api, false); await policy(); });
          const expected = structuredClone(saved); expected.base.ref = approved.snapshot.base; expected.base.sha = expectedBase;
          if (changed?.state !== 'open' || changed.draft !== false || !isDeepStrictEqual(pullContext(changed, repo, p.number), expected)) throw contextError();
          await verify(api, true);
        }, assertIntent);
      });
      await step(async () => github.withCredential(async api => {
        // Both heads of every pair are pinned, so the whole stack is checked before the first write:
        // an uncontained or unverifiable upper layer must not leave a partially merged stack.
        if (!i) for (let j = 1; j < approved.snapshot.pulls.length; j++) await assertLayerContained(api, repo, j, approved.snapshot.pulls[j].pr, approved.snapshot.pulls[j - 1].pr, 'nothing was merged');
        // Compare GitHub's test merge with the reviewed tree first: a disagreement refuses here,
        // before the merge write, instead of after landedMerge finds an unreviewed commit.
        if (!await checkTestMerge(() => verify(api, true), api, repo, [expectedBase, p.head.sha], trees[i], i)) {
          await save(`stack layer ${i + 1}: GitHub had no current test merge to compare before merging; the landed merge commit is verified instead`);
        }
        const merged = await api(`${root}/pulls/${p.number}/merge`, 'PUT', { sha: p.head.sha, merge_method: 'merge', ...messages[i] }, async () => { await verify(api, true); await policy(); });
        if (merged?.merged !== true || typeof merged.sha !== 'string' || !/^[0-9a-f]{40}$/.test(merged.sha) || merged.sha === expectedBase) throw new Error('stack merge result was not confirmed; inspect GitHub before retrying');
        // GitHub's merge endpoint has no base lease, and the reviewed diff is the daemon's own
        // simulation. Only a landed commit with the reviewed parents and simulated tree lets the
        // next layer proceed; anything else stops here for a human to inspect.
        await landedMerge(api, repo, merged.sha, [expectedBase, p.head.sha], trees[i], i);
        expectedBase = merged.sha;
        return p.html_url;
      }, assertIntent));
    }
  } else {
    const plan = parseStack(String(op.draft.plan), r.type === 'stack.sync');
    await step(async () => {
      const changed = op.snapshot.branches.filter((b: any) => b.old_sha !== b.new_sha);
      if (changed.length) await uploadReviewedLfs(r, r.type === 'stack.sync' ? policy : beforeWrite);
      if (changed.length) await git.withMirror(r.repo, () => git.publishAtomic(r.repo, changed.map((b: any) => ({ ref: b.ref, sha: b.new_sha, expected: b.old_sha })), r.type === 'stack.sync' ? policy : beforeWrite));
      else for (const b of op.snapshot.branches) if (await git.remoteRefSha(r.repo, b.ref) !== b.new_sha) throw new Error('published stack branch changed');
    });
    for (let i = 0; i < plan.branches.length; i++) {
      const b = plan.branches[i]; const pinned = op.snapshot.branches[i];
      await step(async () => {
        if (await git.remoteBranchSha(r.repo, b.head) !== pinned.new_sha || await git.remoteBranchSha(r.repo, pinned.base) !== pinned.base_sha) throw new Error('stack branch changed after publication; stopping before the next PR');
        if (r.type === 'stack.create') {
          const creation = op.prCreations?.[i];
          if (!creation || !prCreation.matchesFields(creation.plan, { title: b.title, body: b.body, base: pinned.base, draft: b.draft, reviewers: [], assignees: [], labels: [], projects: [], milestone: null })) throw new Error('saved stack PR creation plan is missing or changed');
          const retain = (progress: typeof creation.progress) => {
            creation.progress = structuredClone(progress);
            if (progress.created) {
              op.steps![index - 1].url = progress.created.url;
              const urls = [...new Set(op.steps!.flatMap((item) => item.url ? [item.url] : []))];
              r.result = { url: progress.created.url, urls, edited: JSON.stringify(op.draft) !== JSON.stringify(op.original) };
            }
          };
          try {
            return await prCreation.execute(creation.plan, { beforeCreate: async () => { await beforeCreate?.(creation.plan); }, beforeWrite: beforeWrite ?? (async () => {}), checkpoint: async (progress) => {
              retain(progress); await save(`saved PR creation progress for stack layer ${i + 1}`);
            } });
          } catch (error) {
            if (error instanceof prCreation.PrCreationError) retain(error.progress);
            throw error;
          }
        }
        return github.withCredential(async api => {
          const source = pinned.pr?.stackContext;
          const sourceBase = approved.snapshot.branches.find((item: any) => item.head === source?.base.ref);
          const sourceBaseSha = sourceBase?.new_sha ?? source?.base.sha;
          const verify = async () => {
            const live = await prove(api, source, pinned.new_sha, source?.base.ref, sourceBaseSha,
              [{ ref: b.head, sha: pinned.new_sha }, { ref: pinned.base, sha: pinned.base_sha }]);
            if (live.draft !== b.draft) throw new Error('change PR draft status in a separate ready/draft approval');
            if (live.title !== pinned.pr.pr.title || (live.body ?? '') !== (pinned.pr.pr.body ?? '')) throw contextError();
            return live;
          };
          const live = await verify();
          if (live.base.ref === pinned.base && live.title === b.title && (live.body ?? '') === b.body) return live.html_url;
          // GitHub refuses any base field for a PR in one of its own stacks, so an unchanged base is not sent.
          const changed = await api(`${root}/pulls/${b.number}`, 'PATCH', { ...(live.base.ref === pinned.base ? {} : { base: pinned.base }), title: b.title, body: b.body }, async () => { await verify(); await policy(); });
          const expected = structuredClone(source); expected.head.sha = pinned.new_sha; expected.base.ref = pinned.base; expected.base.sha = pinned.base_sha;
          if (changed?.state !== 'open' || changed.draft !== b.draft || changed.title !== b.title || (changed.body ?? '') !== b.body
            || !isDeepStrictEqual(pullContext(changed, repo, b.number!), expected)) throw contextError();
          return changed.html_url;
        }, assertIntent);
      });
    }
    if (r.type === 'stack.create' && approved.snapshot.githubStack) await step(async () => github.withCredential(async api => {
      const created = op.prCreations?.map((entry) => entry.progress.created) ?? [];
      if (created.length !== approved.snapshot.branches.length || created.some((c) => !c)) throw new Error('not every stack PR was created; nothing was linked');
      const numbers = created.map((c) => c!.number);
      const verify = async () => {
        for (const [i, c] of created.entries()) {
          const pinned = approved.snapshot.branches[i], live = await api(`${root}/pulls/${c!.number}`);
          pullIdentity(live, repo, c!.number);
          if (!samePullBranchRepository(live, repo) || live.base.repo.id !== c!.repositoryId || live.id !== c!.id
            || live.state !== 'open' || live.head?.ref !== pinned.head || live.head?.sha !== pinned.new_sha || live.base?.ref !== pinned.base || nativeStacks.membership(live)) throw contextError();
        }
      };
      await verify();
      try {
        return (await nativeStacks.create(api, repo, numbers, async () => { await verify(); await policy(); })).pulls.at(-1)!.html_url;
      } catch (e) {
        throw new Error(`${(e as Error).message}; the PRs exist, so link them with gh-gate stack link --pulls ${numbers.join(',')}`, { cause: e });
      }
    }, assertIntent));
  }
  return lastUrl;
}
