// Optional local follow-up to an approved push. Never contacts a remote or runs in the daemon.
import { run } from '../shared/exec.ts';

async function git(args: string[]): Promise<string> {
  const result = await run('git', args);
  if (result.code !== 0) throw new Error(`local git ${args[0]} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  return result.stdout.trim();
}

async function values(key: string): Promise<string[]> {
  const result = await run('git', ['config', '--null', '--get-all', key]);
  if (result.code === 1) return [];
  if (result.code !== 0) throw new Error(`cannot read local git config: ${key}`);
  return result.stdout.split('\0').slice(0, -1);
}

/** Deliberately narrower than general remote inference: no lookalike hosts, URLs with
 * credentials, ports, query strings, custom transports, or extra path components. */
export function upstreamRepo(url: string): string | null {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
  if (!match || match[0] !== url || ['.', '..'].includes(match[2])) return null;
  return `${match[1]}/${match[2]}`.toLowerCase();
}

async function origin(repo: string): Promise<string> {
  const config = await Promise.all(['url', 'pushurl', 'fetch'].map((key) => values(`remote.origin.${key}`)));
  const [urls, pushUrls, fetch] = config;
  if (urls.length !== 1 || pushUrls.length > 1 || [...urls, ...pushUrls].some((url) => upstreamRepo(url) !== repo)) {
    throw new Error('--set-upstream requires origin to identify exactly the approved GitHub.com repository');
  }
  // Git's branch command must resolve origin/<branch> to that same branch on origin.
  if (fetch.length !== 1 || fetch[0] !== '+refs/heads/*:refs/remotes/origin/*') {
    throw new Error('--set-upstream requires the standard origin fetch mapping (+refs/heads/*:refs/remotes/origin/*)');
  }
  const effective = await Promise.all([
    git(['remote', 'get-url', '--all', 'origin']),
    git(['remote', 'get-url', '--push', '--all', 'origin']),
  ]);
  if (effective.some((url) => upstreamRepo(url) !== repo)) {
    throw new Error('--set-upstream refuses an origin URL rewrite to a different repository or transport');
  }
  return JSON.stringify({ config, effective });
}

async function trackingRef(ref: string): Promise<string | null> {
  if ((await run('git', ['symbolic-ref', '--quiet', ref])).code === 0) {
    throw new Error('origin tracking ref must not be symbolic');
  }
  const result = await run('git', ['show-ref', '--verify', '--hash', ref]);
  if (result.code === 0 && /^[0-9a-f]{40,64}$/.test(result.stdout.trim())) return result.stdout.trim();
  // Distinguish a missing ref from other show-ref errors without depending on newer Git.
  const exists = await run('git', ['rev-parse', '--verify', '--quiet', ref]);
  if (exists.code === 1 && !result.stdout) return null;
  throw new Error('cannot read origin tracking ref');
}

export interface UpstreamPlan {
  repo: string;
  branch: string;
  sha: string;
  head: string;
  headSha: string;
  origin: string;
  tracking: string | null;
  config: string;
}

async function branchConfig(branch: string): Promise<string> {
  return JSON.stringify(await Promise.all(['remote', 'merge', 'rebase'].map((key) => values(`branch.${branch}.${key}`))));
}

export async function prepareUpstream(repo: string, branch: string, sha: string): Promise<UpstreamPlan> {
  const plan = {
    repo, branch, sha,
    head: await git(['symbolic-ref', '--quiet', 'HEAD']),
    headSha: await git(['rev-parse', '--verify', 'HEAD']),
    origin: await origin(repo),
    tracking: await trackingRef(`refs/remotes/origin/${branch}`),
    config: await branchConfig(branch),
  };
  if (await git(['rev-parse', '--verify', `refs/heads/${branch}`]) !== sha) throw new Error('local branch moved before submission');
  return plan;
}

async function unchanged(plan: UpstreamPlan): Promise<void> {
  if (await git(['symbolic-ref', '--quiet', 'HEAD']) !== plan.head ||
      await git(['rev-parse', '--verify', 'HEAD']) !== plan.headSha ||
      await git(['rev-parse', '--verify', `refs/heads/${plan.branch}`]) !== plan.sha) {
    throw new Error('local branch or checkout moved while waiting; upstream was not configured');
  }
  if (await origin(plan.repo) !== plan.origin || await branchConfig(plan.branch) !== plan.config) {
    throw new Error('origin or branch configuration changed while waiting; upstream was not configured');
  }
}

export async function finishUpstream(plan: UpstreamPlan): Promise<void> {
  await unchanged(plan);
  const ref = `refs/remotes/origin/${plan.branch}`;
  if (await trackingRef(ref) !== plan.tracking) throw new Error('origin tracking ref changed while waiting; upstream was not configured');
  // No fetch or credentials: the approved commit is already in the agent's object database.
  // The expected old value protects concurrent fetches, including creation of a missing ref.
  await git(['update-ref', '--no-deref', ref, plan.sha, plan.tracking ?? '0'.repeat(plan.sha.length)]);
  await unchanged(plan);
  if (await trackingRef(ref) !== plan.sha) throw new Error('origin tracking ref changed during setup; upstream was not configured');
  // Setting tracking must preserve the user's pull/rebase preference, including
  // an explicit false when branch.autoSetupRebase would otherwise overwrite it.
  await git(['-c', 'branch.autoSetupRebase=never', 'branch', `--set-upstream-to=${ref}`, '--', plan.branch]);
}
