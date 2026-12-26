import * as git from './git.ts';
import * as github from './github.ts';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { GateRequest, PassingChanges } from '../shared/types.ts';
import { operationSpec, validateOperation, type OperationFields } from '../shared/operations.ts';
import { ignoresMergeability, revision } from './operations.ts';
import { StaleStateError } from '../shared/verification.ts';
import { MAX_LFS_OBJECTS } from '../shared/lfs.ts';
import { sentLfsObject, lfsObjectFile } from './lfs-store.ts';
import { lfsMissingOnRemote } from './lfs-remote.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { branchAutoMerge, forkParent, settleAutoMerge } from './auto-merge.ts';

export { forkParent };
export const isPublication = (type: string) => ['git.push', 'tag.push', 'branch.delete', 'tag.delete'].includes(type);
/**
 * Reads the remote ref and the comparison base. A publication GitHub no longer accepts as reviewed
 * (a missing ref to delete, a ref already at the object, an existing tag, a non-fast-forward) throws,
 * unless `refusals` is given: Refresh then records the new remote state, with the reason, so the page
 * shows the comparison against what is on GitHub now and approval stays blocked until it is resolved.
 * A branch deletion also lists the open pull requests of this repository that use the branch
 * (branchPulls). `opts.branchPulls` is false only for a request saved before that list existed, so
 * its reviewed snapshot keeps its shape.
 * A push to an existing branch records the open pull requests from it that have auto-merge on
 * (autoMerge): GitHub can merge the pushed commits by itself. A new branch has none, so it costs no read.
 */
export async function snapshot(repo: string, target: string, fields: OperationFields, publication: { ref: string; sha: string | null }, refusals?: string[], opts: { branchPulls?: boolean } = {}): Promise<Record<string, any>> {
  const refuse = (message: string) => { if (!refusals) throw new Error(message); refusals.push(message); };
  // The repository as GitHub reports it: the default branch read already carries `fork` and `parent`.
  let info: any;
  const before: Record<string, any> = await git.withMirror(repo, async () => {
    await git.ensureMirror(repo);
    const repository = await github.repositoryWithDefaultBranch(repo), defaultBranch = repository.defaultBranch;
    info = repository.info;
    const oldSha = await git.remoteRefSha(repo, publication.ref);
    // A repository with no branches yet has no default branch to compare against: its first push
    // creates it. Only a failed base fetch is checked, so the usual push costs no extra round trip.
    let baseSha: string | null = null, emptyRepository = false;
    try { baseSha = await git.fetchBase(repo, defaultBranch); } catch (e) {
      // A network or auth failure makes the listing throw too; only a successful, empty one counts.
      const branches = await git.remoteBranchNames(repo);
      if (branches.length) throw branches.includes(`refs/heads/${defaultBranch}`) ? e : new Error(`default branch ${defaultBranch} does not exist on GitHub; push it first, then retry`);
      emptyRepository = true;
    }
    const oldCommit = oldSha ? await git.fetchRef(repo, publication.ref, oldSha) : baseSha;
    if (!publication.sha && (!oldSha || publication.ref === `refs/heads/${defaultBranch}`)) refuse('cannot delete a missing ref or the default branch');
    if (publication.sha && publication.sha === oldSha) refuse('remote already points at the submitted object; nothing to push');
    const newCommit = publication.sha ? await git.peelCommit(repo, publication.sha) : null;
    const fastForward = !oldSha || !newCommit || await git.isAncestor(repo, oldCommit as string, newCommit);
    if (publication.sha && oldSha && publication.ref.startsWith('refs/tags/')) refuse('refusing to replace an existing tag; delete it in a separate approval first');
    if (!fastForward && !fields['force-with-lease']) {
      // At submission the agent rebases; on Refresh the remote moved under a pending request, so the human is told what changed.
      refuse(refusals ? `${target} on GitHub was rewritten or gained commits since review (now at ${oldSha!.slice(0, 7)}): the pinned commit ${newCommit!.slice(0, 7)} does not contain it, so this push is no longer a fast-forward. The comparison below is against the new tip, and the commits it would remove from GitHub are listed. To replace that tip, set force-with-lease to Yes on this page, save, review the removed commits and press Refresh; otherwise reject and ask the agent to rebase onto it`
        : 'non-fast-forward update; rebase locally or explicitly request --force-with-lease');
    }
    // What an annotated tag says is pushed with it: its message, tagger and signature. Empty for a lightweight tag.
    const tag = publication.sha && publication.ref.startsWith('refs/tags/') ? { tag: await git.tagObjects(repo, publication.sha) } : {};
    // empty_repository is recorded only when true, so revisions of existing requests do not change.
    return { ref: publication.ref, old_sha: oldSha, new_sha: publication.sha, old_commit: oldCommit, new_commit: newCommit, default_branch: defaultBranch, default_sha: baseSha, fast_forward: fastForward, force_with_lease: Boolean(fields['force-with-lease']), target, ...(emptyRepository ? { empty_repository: true } : {}), ...tag };
  });
  // Outside the mirror lock: two GitHub reads must not hold up other requests for this repository.
  if (opts.branchPulls !== false && !publication.sha && publication.ref.startsWith('refs/heads/')) before.branchPulls = await branchPulls(repo, publication.ref.slice('refs/heads/'.length), info);
  if (publication.sha && before.old_sha && publication.ref.startsWith('refs/heads/')) Object.assign(before, await branchAutoMerge(repo, publication.ref.slice('refs/heads/'.length), info));
  return before;
}

/** At most this many open pull requests are listed for each role (head, base) of a branch being deleted. */
export const BRANCH_PULL_LIMIT = 20;
/** The byte cap other snapshots put on issue and pull request titles. */
const PULL_TITLE_BYTES = 4096;
/**
 * `truncated` is true when the lists are only a lower bound: a list was cut at the limit, or the
 * repository is a fork. `fork` is set only for a fork and names its parent: pull requests opened
 * from the branch in the parent (or elsewhere in the fork network) are NOT in `head`, and GitHub
 * closes them too.
 */
export interface BranchPulls { head: { number: number; title: string }[]; base: { number: number; title: string }[]; truncated: boolean; fork?: string }

/**
 * The open pull requests of THIS repository that use a branch about to be deleted: those it is the
 * head of (GitHub closes them) and those that target it (GitHub closes them, or moves them to
 * another base when the branch's own pull request was merged). The list is bounded and part of the
 * reviewed revision, so a pull request opened, closed or retitled between review and approval makes
 * the request stale. Titles are GitHub text: stored as plain strings, shown only through the page's
 * text helpers.
 *
 * Only this repository is read. When it is a fork (`info` is the repository as GitHub reports it),
 * the usual pull request from the branch lives in the parent and is closed with the branch as well:
 * it is not listed, so `fork` records the parent's name and `truncated` is true: a page that knows
 * only `truncated` already presents the lists as a lower bound, never as a checked "none". Reading
 * the parent would use the human's login on a repository the request does not name, which the
 * repository allow-list does not cover.
 *
 * Null means the list is unknown: GitHub refused the read (HTTP 403 or 404), or the repository is
 * a fork whose parent GitHub does not name. Preparation goes on and the page says the list is
 * unknown. A rate limit (which GitHub also answers with HTTP 403), a timeout or a malformed list
 * fails the read instead.
 */
export async function branchPulls(repo: string, branch: string, info: any): Promise<BranchPulls | null> {
  const parent = forkParent(info);
  if (parent === null) return null;
  const invalid = () => new Error('GitHub returned an invalid list of open pull requests for this branch');
  const sameRepo = (full: unknown) => typeof full === 'string' && full.toLowerCase() === repo.toLowerCase();
  const list = async (filter: string, role: 'head' | 'base') => {
    const raw = await github.api(`repos/${repo}/pulls?state=open&${filter}&per_page=${BRANCH_PULL_LIMIT + 1}`);
    if (!Array.isArray(raw) || raw.length > BRANCH_PULL_LIMIT + 1) throw invalid();
    const seen = new Set<number>(), pulls: { number: number; title: string }[] = [];
    raw.forEach((pr: any, index: number) => {
      // GitHub ignores a filter it does not understand and answers with every open pull request,
      // so each entry must itself be open and name this branch in its role.
      if (!Number.isSafeInteger(pr?.number) || pr.number < 1 || seen.has(pr.number) || pr.state !== 'open' || typeof pr.title !== 'string' || Buffer.byteLength(pr.title) > PULL_TITLE_BYTES || pr[role]?.ref !== branch) throw invalid();
      seen.add(pr.number);
      // Every pull request of this repository has it as base repository.
      if (!sameRepo(pr.base?.repo?.full_name) || pr.base.repo.id !== info.id) throw invalid();
      // head=<owner>:<branch> matches the owner and the branch name, not the repository: it also
      // returns a pull request from the same-named branch of another repository of that owner (a
      // fork inside one organization), or one whose head repository was deleted. Deleting this
      // repository's branch does not close those, so they are left out instead of failing the read.
      if (role === 'head' && (pr.head?.repo?.id !== info.id || !sameRepo(pr.head?.repo?.full_name))) return;
      if (index < BRANCH_PULL_LIMIT) pulls.push({ number: pr.number, title: pr.title });
    });
    // Sorted so the same pull requests always give the same revision. `truncated` comes from the
    // page GitHub sent, so entries left out above cannot hide a cut.
    return { pulls: pulls.sort((a, b) => a.number - b.number), truncated: raw.length > BRANCH_PULL_LIMIT };
  };
  try {
    const head = await list(`head=${encodeURIComponent(`${repo.split('/')[0]}:${branch}`)}`, 'head');
    const base = await list(`base=${encodeURIComponent(branch)}`, 'base');
    return { head: head.pulls, base: base.pulls, truncated: head.truncated || base.truncated || parent !== undefined, ...(parent ? { fork: parent } : {}) };
  } catch (e) {
    // GitHub answers a primary or secondary rate limit with HTTP 403 too: that is a failed read,
    // not a missing permission, and must not be reviewed (or approved) as "unknown".
    if ([403, 404].includes(httpStatus(e) ?? 0) && !/rate limit|abuse/i.test(String((e as Error)?.message ?? e))) return null;
    throw e;
  }
}

type UnreviewedFile = NonNullable<GateRequest['unreviewed']>['files'][number];
/**
 * Identifies the exact listed files: sha256 of a canonical JSON array with a fixed field order.
 */
export function unreviewedDigest(files: UnreviewedFile[]): string {
  const canonical = files.map((f) => [f.path, f.pathHex, f.status, f.oldMode, f.newMode, f.oldSha, f.newSha, f.size, f.binary, f.linkTarget]);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * The blocking notice for a force-with-lease push whose remote moved since the human last saw it:
 * the lease now names the new tip, so the commits it adds would be discarded unseen. The next
 * Refresh or save that finds the remote where this one did clears it, so the human always sees the
 * removed list once before approving against a new lease.
 */
export function leaseMovedNotice(target: string, from: string | null, to: string | null): string {
  return `${target} on GitHub moved since review (from ${from?.slice(0, 7) ?? 'absent'} to ${to?.slice(0, 7) ?? 'absent'}): this force-with-lease push would now replace the new tip and remove the commits listed as removed from GitHub. Review them, then press Refresh again to approve against this tip, or reject`;
}

/**
 * A pending branch rewrite saved before removed commits were listed: the human has not seen what it
 * discards, so it cannot be approved until Refresh loads the list.
 */
export function removedListMissing(r: GateRequest): string | null {
  const s = r.operation?.publication ? r.operation.snapshot : null;
  if (!s || s.fast_forward !== false || !s.new_commit || !s.old_commit || !String(s.ref ?? '').startsWith('refs/heads/') || Array.isArray(r.removedCommits)) return null;
  return r.prepareErrors?.length ? null : 'press Refresh to load the commits this push removes from GitHub before approving';
}

/** A waiting change whose diff was saved before each diff was compared with git's list of files: one could be missing there. */
export function uncheckedDiff(r: GateRequest): string | null {
  if (!r.diff && !r.operation?.publication?.sha) return null;
  return r.prepareErrors?.length || r.diffMark === git.diffMark(r.diff ?? '') ? null : 'press Refresh to load the changed files again before approving: an older gh-gate did not check that all of them are shown';
}

/**
 * The Git LFS objects a change needs on GitHub: those named by pointer blobs that `include` brings
 * in and the excluded commits (already on GitHub) lack. An object an agent sent for this repository is uploaded after
 * approval; any other must already be on GitHub. One that is neither, or a host without git-lfs
 * when something must be uploaded, blocks approval instead of publishing pointers to nothing.
 */
export async function lfsReview(repo: string, include: string[], exclude: string[]): Promise<{ lfs?: NonNullable<GateRequest['lfs']>; prepareErrors: string[] }> {
  const found = await git.lfsPointers(repo, include, [...new Set(exclude)]);
  if (!found.length) return { prepareErrors: [] };
  if (found.length > MAX_LFS_OBJECTS) return { lfs: { objects: found.map((o) => ({ ...o, upload: false })), totalBytes: 0 }, prepareErrors: [`this push names ${found.length} Git LFS objects (at most ${MAX_LFS_OBJECTS}); split it`] };
  const objects: NonNullable<GateRequest['lfs']>['objects'] = [];
  const id = await github.repositoryId(repo);
  for (const o of found) objects.push({ ...o, upload: await sentLfsObject(o.oid, o.size, id) });
  const errors: string[] = [];
  const unsent = objects.filter((o) => !o.upload);
  const absent = unsent.length ? await lfsMissingOnRemote(repo, unsent) : new Set<string>();
  const missing = unsent.filter((o) => absent.has(o.oid)).map((o) => `${o.paths[0] ?? '(unknown path)'} (${o.oid.slice(0, 12)}, ${o.size} bytes)`);
  if (missing.length) errors.push(`${missing.length} Git LFS object(s) are neither sent with this push nor on GitHub: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ', ...' : ''}. Push again with gh-gate from a clone whose LFS store holds them`);
  if (objects.some((o) => o.upload) && !await git.lfsAvailable()) errors.push('git-lfs is not installed for the gh-gate daemon; install it (brew install git-lfs) to publish Git LFS files');
  return { lfs: { objects, totalBytes: objects.filter((o) => o.upload).reduce((sum, o) => sum + o.size, 0) }, prepareErrors: errors };
}

/** An object that a push must upload is not here. */
export class LfsNotStoredError extends Error {}
/** Fails when an object this push must upload is not stored as sent for its repository, so the agent must send it again. */
export async function ensureLfsStored(r: GateRequest): Promise<void> {
  const objects = (r.lfs?.objects ?? []).filter((o) => o.upload);
  if (!objects.length) return;
  const id = await github.repositoryId(r.repo);
  for (const o of objects) if (!await sentLfsObject(o.oid, o.size, id)) throw new LfsNotStoredError(`Git LFS object ${o.oid.slice(0, 12)} (${o.paths[0] ?? 'unknown path'}) is not stored as sent for ${r.repo}: it was removed since, or sent before an update of gh-gate. Nothing was pushed; ask the agent to push again`);
}

/**
 * Before the refs move: upload the reviewed request's staged LFS objects (git-lfs skips any GitHub
 * already has) and confirm the others are still on GitHub, so no pushed pointer resolves to nothing.
 */
export async function uploadReviewedLfs(r: GateRequest, beforeWrite?: () => Promise<void>): Promise<void> {
  const objects = r.lfs?.objects ?? [];
  if (!objects.length) return;
  await ensureLfsStored(r);
  const expected = objects.filter((o) => !o.upload);
  const absent = expected.length ? await lfsMissingOnRemote(r.repo, expected) : new Set<string>();
  if (absent.size) throw new Error(`Git LFS object(s) ${[...absent].map((oid) => oid.slice(0, 12)).join(', ')} are no longer on GitHub; nothing was pushed`);
  const upload = objects.filter((o) => o.upload).map((o) => ({ oid: o.oid, file: lfsObjectFile(o.oid) }));
  if (!upload.length) return;
  await beforeWrite?.();
  await git.uploadLfs(r.repo, upload);
}

export async function comparison(repo: string, before: Record<string, any>, limits: { files: number; bytes: number } = git.CHANGE_MANIFEST_LIMITS, opts: { lfs?: boolean } = {}): Promise<{ commits: GateRequest['commits']; diff: string; prepareErrors: string[]; unreviewed?: NonNullable<GateRequest['unreviewed']>; diffMark?: string; removedCommits?: GateRequest['removedCommits']; lfs?: NonNullable<GateRequest['lfs']>; passing?: PassingChanges }> {
  if (!before.new_commit) return { commits: [], diff: '', prepareErrors: [] };
  // A null base is the first push to an empty repository (every commit and the whole tree are new).
  // Any other missing base means a malformed snapshot, which must not be compared against the empty tree.
  const emptyRepository = before.empty_repository === true && before.default_sha === null;
  if ((before.old_commit === undefined || before.old_commit === null) && !emptyRepository) throw new Error('malformed publication snapshot: comparison base is missing');
  return git.withMirror(repo, async () => {
    const oldCommit: string | null = before.old_commit ?? null;
    const commits = await git.commitsBetween(repo, oldCommit, before.new_commit);
    // A non-fast-forward of a branch discards the remote commits the pushed commit lacks; they are listed like the
    // pushed ones. Only publication snapshots record fast_forward, so stack layer comparisons never list any.
    let removed: GateRequest['removedCommits'];
    let removedError: string | null = null;
    if (before.fast_forward === false && oldCommit && String(before.ref ?? '').startsWith('refs/heads/')) {
      try { removed = await git.commitsBetween(repo, before.new_commit, oldCommit); }
      catch (e) {
        // Over the byte budget the list would be partial: refuse instead of showing part of what is removed.
        if (!/stdout (and stderr )?truncated/.test(String((e as Error)?.message))) throw e;
        removedError = 'the history this push removes from GitHub is too large to review; split the rewrite or ask the agent to rebase';
      }
    }
    const result = await reviewedChanges(repo, oldCommit, before, commits, limits);
    // Commits already on GitHub (the remote ref and the default branch) have their LFS objects there.
    // A failed LFS check (too large to scan, GitHub's LFS API unreachable) blocks approval like any other prepare error.
    const lfs = opts.lfs === false ? { prepareErrors: [] } : await lfsReview(repo, [before.new_commit], [oldCommit, before.default_sha, ...(Array.isArray(before.lfs_known) ? before.lfs_known : [])].filter((sha): sha is string => typeof sha === 'string'))
      .catch((e): Awaited<ReturnType<typeof lfsReview>> => ({ prepareErrors: [`could not check the Git LFS files of this push: ${(e as Error).message}; press Refresh to retry`] }));
    // Set even when undefined: the caller assigns this result, which then clears an earlier list.
    const passing = await passingChanges(repo, before);
    const prepareErrors = [...(removedError ? [removedError] : []), ...result.prepareErrors, ...lfs.prepareErrors];
    return { ...result, prepareErrors, passing, ...(removed ? { removedCommits: removed } : {}), ...(lfs.lfs ? { lfs: lfs.lfs } : {}) };
  });
}

/** Changes inside the pushed history that the comparison's diff does not show; see git.passingChanges. Call it within the mirror lock. */
async function passingChanges(repo: string, before: Record<string, any>): Promise<PassingChanges | undefined> {
  const known = [before.default_sha, ...(Array.isArray(before.lfs_known) ? before.lfs_known : [])].filter((sha): sha is string => typeof sha === 'string');
  return git.passingChanges(repo, before.old_commit ?? await git.ensureEmptyTree(repo), before.new_commit, known);
}

/** Refuses a request whose saved list is not the one the reviewed commits give, such as one saved before the list existed. */
export async function ensurePassingShown(r: GateRequest, comparisons: Record<string, any>[]): Promise<void> {
  const live = await git.withMirror(r.repo, async () => {
    const lists: (PassingChanges | undefined)[] = [];
    for (const before of comparisons) if (before.new_commit) lists.push(await passingChanges(r.repo, before));
    return mergePassing(lists);
  });
  if (!isDeepStrictEqual(live, r.passing)) throw new StaleStateError('this push also publishes files that later commits remove or change back, and the page does not list them yet; refresh and review before approving');
}

/** One list for several comparisons (the layers of a stack). */
export function mergePassing(lists: (PassingChanges | undefined)[]): PassingChanges | undefined {
  const found = lists.filter((list) => list !== undefined);
  return found.length ? { files: found.flatMap((list) => list.files), more: found.reduce((sum, list) => sum + list.more, 0), incomplete: found.some((list) => list.incomplete) } : undefined;
}

/** Commits, diff and (over the render budget) the unreviewed manifest for a publication comparison. */
async function reviewedChanges(...args: Parameters<typeof readChanges>): Promise<Awaited<ReturnType<typeof readChanges>> & { diffMark: string }> {
  const changes = await readChanges(...args);
  return { ...changes, diffMark: git.diffMark(changes.diff) };
}
async function readChanges(repo: string, oldCommit: string | null, before: Record<string, any>, commits: GateRequest['commits'], limits: { files: number; bytes: number }): Promise<{ commits: GateRequest['commits']; diff: string; prepareErrors: string[]; unreviewed?: NonNullable<GateRequest['unreviewed']> }> {
  const base = oldCommit ?? await git.ensureEmptyTree(repo);
  const d = await git.directDiff(repo, base, before.new_commit);
  if (!d.truncated) return { commits, diff: d.diff, prepareErrors: [] };
  // Over the render budget: every changed path is still listed; files that fit are rendered whole.
  const files = await git.changeManifest(repo, base, before.new_commit, limits);
  if (!files) return { commits, diff: '', prepareErrors: ['diff exceeds 8 MiB; split this push'] };
  const { diff, rendered } = await git.renderWithinBudget(repo, base, before.new_commit, files, git.DIFF_RENDER_BYTES);
  // Every manifest path is rendered exactly once or listed as unreviewed. The rendered patches must
  // be exactly the rendered files: any other count means the diff cannot be trusted, so refuse.
  const headers = git.countPatchHeaders(Buffer.from(diff));
  if (headers !== rendered.size || rendered.size > files.length) return { commits, diff: '', prepareErrors: ['could not prepare a reviewable diff; split this push'] };
  const unrendered = files.filter((f) => !rendered.has(git.pathKey(f.pathBytes)));
  if (!unrendered.length) return { commits, diff, prepareErrors: [] };
  // Binary files that fit are listed too, so the human sees them in a large push.
  // A listed symlink shows its target: the new blob, or the old one when the link is removed or replaced.
  const linkSha = (f: git.ManifestFile): string | null => (f.newMode === '120000' && f.newSha ? f.newSha : f.oldMode === '120000' && f.oldSha ? f.oldSha : null);
  const listedFiles = files.filter((f) => !rendered.has(git.pathKey(f.pathBytes)) || f.binary);
  const targets = await git.symlinkTargets(repo, listedFiles.flatMap((f) => linkSha(f) ?? []));
  const listed = listedFiles.map((f) => ({ path: f.path, pathHex: f.pathBytes.toString('hex'), status: f.status, oldMode: f.oldMode, newMode: f.newMode, oldSha: f.oldSha, newSha: f.newSha, size: f.size, binary: f.binary, linkTarget: linkSha(f) ? targets.get(linkSha(f)!)! : null }));
  const unreviewed = { files: listed, totalBytes: listed.reduce((sum, f) => sum + (f.size ?? 0), 0), digest: unreviewedDigest(listed) };
  return { commits, diff, prepareErrors: [], unreviewed };
}

export async function prepare(raw: any, id: string): Promise<NonNullable<GateRequest['operation']>> {
  const { target, fields } = validateOperation(raw.type, raw.target, raw.fields);
  const ref = `refs/${raw.type.startsWith('tag.') ? 'tags' : 'heads'}/${target}`;
  if (!git.safePublicationRef(ref)) throw new Error('invalid branch or tag');
  const deleting = raw.type.endsWith('.delete');
  if (deleting && (raw.bundle !== undefined || raw.headSha !== undefined)) throw new Error('deletes cannot carry a bundle or new commit');
  const publication = { ref, sha: deleting ? null : String(raw.headSha ?? '') };
  if (!deleting) await git.withMirror(raw.repo, () => git.importBundle(raw.repo, id, raw.bundle, [{ ref, sha: publication.sha! }], raw.prerequisite));
  const before = await snapshot(raw.repo, target, fields, publication);
  return { target, spec: operationSpec(raw.type), original: structuredClone(fields), draft: fields, snapshot: before, revision: revision(before, { ignoreMergeability: ignoresMergeability(raw.type) }), publication };
}

/** Only Gate's trusted recovery preparation supplies retained publication objects. */
export async function prepareRetained(raw: any, id: string, publication: { ref: string; sha: string | null }): Promise<NonNullable<GateRequest['operation']>> {
  if (!isPublication(raw.type)) throw new Error('unsupported retained publication');
  const { target, fields } = validateOperation(raw.type, raw.target, raw.fields);
  const ref = `refs/${raw.type.startsWith('tag.') ? 'tags' : 'heads'}/${target}`;
  if (ref !== publication.ref || raw.type.endsWith('.delete') !== (publication.sha === null)) throw new Error('retained publication does not match the reviewed operation');
  if (publication.sha) await git.withMirror(raw.repo, () => git.retainObjects(raw.repo, id, [{ ref, sha: publication.sha! }]));
  const before = await snapshot(raw.repo, target, fields, publication);
  return { target, spec: operationSpec(raw.type), original: structuredClone(fields), draft: fields, snapshot: before, revision: revision(before, { ignoreMergeability: ignoresMergeability(raw.type) }), publication: structuredClone(publication) };
}

export async function ensureCurrent(r: GateRequest): Promise<void> {
  const op = r.operation!;
  // A deletion saved before open pull requests were listed is checked against the shape it was
  // reviewed with (no list is read), so it stays approvable exactly as it was. Refresh adds the list.
  const live = await snapshot(r.repo, op.target, op.draft, op.publication!, undefined, { branchPulls: Object.hasOwn(op.snapshot, 'branchPulls') });
  // A tag push saved before the tag text was: a lightweight tag has none, any other has to be shown first.
  if (live.tag && !Object.hasOwn(op.snapshot, 'tag')) {
    if (live.tag.length) throw new StaleStateError('the message of this tag is not on the page yet; refresh and review before approving');
    delete live.tag;
  }
  if (!isDeepStrictEqual(live.branchPulls, op.snapshot.branchPulls)) throw new StaleStateError('the open pull requests that use this branch changed or could not be read since review; refresh and review before approving');
  const approved = r.status !== 'pending';
  settleAutoMerge(live, op.snapshot, approved);
  const current = (state: Record<string, any>) => revision(state, { ignoreMergeability: ignoresMergeability(r.type) }) === op.revision;
  if (!current(live)) {
    // Named only when it is the one difference: a branch that moved matters more. Only the human reads a refused
    // approval. The error of an approved push goes to the agent, so that one stays general.
    const { autoMerge: _now, ...rest } = live, same = op.snapshot.autoMerge === undefined ? rest : { ...rest, autoMerge: op.snapshot.autoMerge };
    if (!approved && current(same)) throw new StaleStateError('auto-merge of a pull request from this branch was turned on or off, or could not be checked, since review; refresh and review before approving');
    throw new StaleStateError('remote ref or comparison base changed; refresh and review before approving');
  }
  // The unreviewed manifest (paths, modes, blob shas, sizes) and the rendered diff must be what the human saw.
  if (r.unreviewed) {
    const now = await comparison(r.repo, live, undefined, { lfs: false });
    if (!isDeepStrictEqual(now.unreviewed, r.unreviewed) || now.diff !== r.diff) throw new StaleStateError('remote ref or comparison base changed; refresh and review before approving');
  }
  await ensurePassingShown(r, [live]);
}
export async function execute(r: GateRequest, beforeWrite?: () => Promise<void>): Promise<string> {
  const op = r.operation!;
  // Outside the mirror lock: a large upload must not hold up other requests for this repository.
  if (op.publication!.sha) await uploadReviewedLfs(r, beforeWrite);
  await git.withMirror(r.repo, () => git.publishRef(r.repo, op.publication!.ref, op.publication!.sha, op.snapshot.old_sha, beforeWrite));
  return `https://github.com/${r.repo}${op.publication!.sha ? `/tree/${encodeURIComponent(op.target)}` : '/branches'}`;
}
