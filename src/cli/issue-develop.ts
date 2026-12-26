// Caller-owned follow-up. No daemon imports, private credential lookup or mutation retry.
import { lstat, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { run, runOk } from '../shared/exec.ts';
import { developBranch, developRepository, type DevelopResult } from '../shared/issue-develop.ts';
import { SHA_RE } from '../shared/validate.ts';
import { upstreamRepo } from './upstream.ts';
import type { WaitResult } from '../shared/types.ts';

export const ISSUE_DEVELOP_HELP = `gh-gate issue develop <number|url> --name <unused-branch> [-R owner/repo]
  -n, --name NAME         Exact new branch name (required; editable in review)
  -b, --base BRANCH       Remote base; omission pins destination's default branch
      --branch-repo REPO Destination owner/repo or https://github.com/owner/repo
  -c, --checkout         Create a new caller-local branch after confirmed remote success
      --worktree PATH    Requires --checkout; new absent path and local branch only
  -l, --list             Caller gh read with original output/status; no write/local flags
  --dry-run  --no-wait  --json
Name, base and destination edits require Save and fresh review. The issue stays pinned.
Local actions use caller credentials only and never retry remote mutation. --base sets
caller-local gh-merge-base only after success. Local setup requires waiting and a Git
worktree; checkout requires a matching existing remote and refuses existing branches,
worktrees or branch config. No automatic fetch without --checkout in this unit.
Server-generated default names and reuse of existing linked branches are deferred.
`;
export function developFlags(flags: Record<string, any>): void {
  if (flags.list !== undefined) throw new Error('--list must be used alone with one issue selector and optional --repo; no write/local/gate flags');
  if (flags.worktree !== undefined && (!flags.checkout || !flags.worktree)) throw new Error('--worktree requires --checkout and a nonempty path');
  if (flags['no-wait'] && (flags.checkout || flags.worktree !== undefined || flags.base !== undefined)) throw new Error('--checkout, --worktree and --base local setup require waiting; omit --no-wait');
}
const git = (args: string[], cwd?: string) => runOk('git', args, { cwd, timeoutMs: 30000, maxStdout: 1024 * 1024 });
async function absent(path: string): Promise<void> {
  try { await lstat(path); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
  throw new Error('local worktree path already exists');
}
export interface DevelopLocal { cwd: string; common: string; head: string; symbolic: string; checkout: boolean; worktree?: string }
export async function prepareDevelopLocal(flags: Record<string, any>): Promise<DevelopLocal | undefined> {
  if (!flags.checkout && flags.base === undefined) return undefined;
  const cwd = await git(['rev-parse', '--show-toplevel']);
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  const head = await git(['rev-parse', '--verify', 'HEAD'], cwd);
  const symbolic = await git(['symbolic-ref', 'HEAD'], cwd);
  const worktree = flags.worktree === undefined ? undefined : resolve(flags.worktree);
  if (worktree) { await absent(worktree); await lstat(dirname(worktree)); }
  return { cwd, common, head, symbolic, checkout: flags.checkout === true, ...(worktree ? { worktree } : {}) };
}
async function configValues(args: string[], cwd: string): Promise<string[]> {
  const r = await run('git', ['config', ...args], { cwd });
  if (r.code === 1 && !r.truncated && !r.stdout) return [];
  if (r.code !== 0 || r.truncated) throw new Error('cannot inspect caller Git configuration');
  return r.stdout.split('\0').filter(Boolean);
}
async function emptyBranchConfig(branch: string, cwd: string): Promise<void> {
  const pattern = `^branch\\.${branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`;
  if ((await configValues(['--null', '--get-regexp', pattern], cwd)).length) throw new Error('existing branch configuration will not be changed');
}
/** Use Git's conventional config lock, preserve bytes and refuse symlinks/existing keys.
 * This adds exactly one new key; no inherited or local branch config is overwritten. */
async function configureBase(local: DevelopLocal, branch: string, base: string): Promise<void> {
  const path = resolve(local.common, 'config'), lock = `${path}.lock`;
  const st = await lstat(path);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('Git config must be a regular file');
  const fd = await open(lock, 'wx', st.mode & 0o777);
  let published = false;
  try {
    const original = await readFile(path); await fd.writeFile(original); await fd.close();
    await emptyBranchConfig(branch, local.cwd);
    await git(['config', '--file', lock, '--add', `branch.${branch}.gh-merge-base`, base], local.cwd);
    if (!(await readFile(path)).equals(original)) throw new Error('Git config changed during setup');
    await rename(lock, path);
    published = true;
  } finally {
    await fd.close().catch(() => {});
    // Successful rename consumes our lock; the path may now belong to another writer.
    if (!published) await rm(lock, { force: true });
  }
}
export function confirmedDevelop(result: WaitResult): DevelopResult {
  const d = result.result?.issueDevelop;
  if (result.status !== 'done' || result.type !== 'issue.develop' || !d || typeof d.oid !== 'string' || !SHA_RE.test(d.oid) || typeof d.configureBase !== 'boolean') throw new Error('no confirmed issue develop result for local setup');
  developBranch(d.name); developBranch(d.base);
  if (developRepository(d.repository) !== d.repository || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/[1-9]\d*$/.test(d.issue)
    || !d.issue.toLowerCase().startsWith(`https://github.com/${result.repo}/issues/`) || result.url !== `https://github.com/${d.repository}/tree/${encodeURIComponent(d.name)}` || result.result?.url !== result.url) throw new Error('confirmed issue develop result identity differs');
  return d;
}
export async function finishDevelopLocal(local: DevelopLocal, result: WaitResult): Promise<void> {
  const d = confirmedDevelop(result);
  const unchanged = async (checkedOut = false) => {
    if (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], local.cwd) !== local.common
      || await git(['rev-parse', '--verify', 'HEAD'], local.cwd) !== (checkedOut ? d.oid : local.head)
      || await git(['symbolic-ref', 'HEAD'], local.cwd) !== (checkedOut ? `refs/heads/${d.name}` : local.symbolic)) throw new Error('caller repository or checkout changed while waiting or during setup');
  };
  await unchanged();
  await emptyBranchConfig(d.name, local.cwd);
  const existing = await run('git', ['show-ref', '--verify', '--quiet', `refs/heads/${d.name}`], { cwd: local.cwd });
  if (existing.code !== 1) throw new Error('local branch exists or could not be checked; it will not be changed');
  if (local.worktree) await absent(local.worktree);
  if (local.checkout) {
    if (!local.worktree && await git(['status', '--porcelain=v1', '--untracked-files=all'], local.cwd)) throw new Error('checkout requires a clean caller worktree');
    const names = (await git(['remote'], local.cwd)).split('\n').filter(Boolean), matches: string[] = [];
    for (const name of names) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) continue;
      const urls = await configValues(['--null', '--get-all', `remote.${name}.url`], local.cwd);
      const effective = await git(['remote', 'get-url', '--all', name], local.cwd);
      if (urls.length === 1 && upstreamRepo(urls[0]) === d.repository && upstreamRepo(effective) === d.repository) matches.push(name);
    }
    if (matches.length !== 1) throw new Error('checkout requires exactly one existing remote identifying the approved destination');
    // Fetch only the approved branch objects; preserve FETCH_HEAD and tracking refs.
    await git(['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', matches[0], `refs/heads/${d.name}`], local.cwd);
    // Check the remote tip under caller credentials: do not check out a later commit.
    const remote = await git(['ls-remote', '--exit-code', '--refs', matches[0], `refs/heads/${d.name}`], local.cwd);
    if (remote !== `${d.oid}\trefs/heads/${d.name}`) throw new Error('remote development branch changed after approval');
    if (await git(['rev-parse', '--verify', `${d.oid}^{commit}`], local.cwd) !== d.oid) throw new Error('approved commit unavailable in caller repository');
    await emptyBranchConfig(d.name, local.cwd);
    await unchanged();
    if (local.worktree) await absent(local.worktree);
    // No tracking setup, forced reset, existing-branch adoption or worktree reuse.
    if (local.worktree) await git(['-c', 'branch.autoSetupMerge=false', 'worktree', 'add', '--no-track', '-b', d.name, '--', local.worktree, d.oid], local.cwd);
    else await git(['-c', 'branch.autoSetupMerge=false', 'checkout', '--no-overwrite-ignore', '--no-track', '-b', d.name, d.oid, '--'], local.cwd);
  }
  if (d.configureBase) { await unchanged(local.checkout && !local.worktree); await configureBase(local, d.name, d.base); }
}
