// Agent side of gated fetch, pull and clone. Runs as the agent, inside its sandbox, on the
// agent's own repository. The daemon never touches this repository: it only serves refs
// and a bundle, which this module applies with ordinary local git commands.

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { run } from '../shared/exec.ts';
import { paths } from '../shared/paths.ts';
import { unreachable } from './unreachable.ts';
import { REPO_RE, SHA_RE } from '../shared/validate.ts';
import { FETCH_ALL_BRANCHES, FETCH_ALL_TAGS, MAX_FETCH_HAVES, parseFetchResult, safeFetchRef, safeRemoteName, type RepositoryFetchResult } from '../shared/repository-fetch.ts';
import type { WaitResult } from '../shared/types.ts';

export class UsageError extends Error {}

export interface FetchPlan {
  cwd: string;
  remote: string;
  /** GitHub owner/repo for a gated fallback; null when the remote URL does not name one. */
  repo: string | null;
  /** Why repo is null. */
  unknown: string;
  /** The repo.fetch request's refs field. */
  refs: string[];
  /** Local refspecs applied from the staging repository: branches (pruned) and tags (never pruned). */
  heads: string[];
  tags: string[];
  prune: boolean;
  /** Arguments for the direct-first plain git attempt. */
  directArgs: string[];
  /** Arguments that rebuild this plan for `gh-gate fetch ... --apply <id>`. */
  applyArgs: string[];
}

/** The server and path of a remote, as git reads them; null for a folder on this computer. */
function remoteParts(url: string): { ssh: boolean; host: string; path: string } | null {
  const address = url.trim(), full = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/is.exec(address);
  // `user@host:path` is SSH too, also with a port as `[user@host:22]:path`. With a slash before the first colon it is a folder.
  const short = full ? null : /^((?:[^/:[\]]*@)?\[[^/[\]]*\]):(?!:)(.*)$/s.exec(address) ?? /^([^/:[\]]+):(?!:)(.*)$/s.exec(address);
  if (!full && !short || full?.[1].toLowerCase() === 'file') return null;
  const ssh = !full || /ssh/i.test(full[1]);
  // Everything up to the last @ is a user name and password. Git takes a backslash there as part of the name too.
  const server = (text: string) => { const host = text.slice(text.lastIndexOf('@') + 1); return host.replace(/^([^:]*):\d*$/, '$1'); };
  const outer = full?.[2] ?? short![1];
  // With brackets in the user name, git and this page would not agree on where the server name is.
  if (ssh && /[[\]].*@/s.test(outer.replace(/^\[([^[\]]*)\](?::\d*)?$/s, '$1'))) return null;
  const inner = ssh ? /^(?:.*@)?\[([^[\]]*)\](?::\d*)?$/s.exec(outer)?.[1] : undefined;
  const host = server(inner ?? outer.replace(/(?<=\]):\d*$/, ''));
  return host ? { ssh, host: host.toLowerCase().replace(/\.$/, ''), path: full ? full[3] : short![2] } : null;
}

export function repoFromRemoteUrl(url: string): string | null {
  const parts = remoteParts(url);
  if (!parts || !['github.com', 'www.github.com'].includes(parts.host)) return null;
  const m = /^\/*([^/]+)\/+([^/]+?)(?:\.git)?\/*$/.exec(parts.path);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Why no repository on github.com belongs to this remote, and what helps. */
export function unknownRemote(remote: string, url: string | null, flag = '-R owner/repo'): string {
  const parts = url ? remoteParts(url) : null, host = parts?.host ?? '';
  // With SSH a name without a dot, or one such as github.com-work, can be an alias from ~/.ssh/config for github.com itself.
  const alias = !host.includes('.') || parts!.ssh && /^github\.com(?![a-z0-9])/.test(host);
  if (host && !alias && !/(?:^|\.)github\.com$/.test(host)) return `${remote} is not on github.com but on ${host}. gh-gate does not support GitHub Enterprise Server or other servers`;
  return `cannot tell the GitHub repository from remote "${remote}"; pass ${flag}`;
}

/** owner/repo, github.com/owner/repo or https://github.com/owner/repo(.git). */
export function normalizeRepo(value: string): string {
  const repo = value.trim().replace(/^https:\/\/github\.com\//, '').replace(/^github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  if (!REPO_RE.test(repo) || repo.length > 200) throw new UsageError(`invalid repository: ${value} (want owner/repo)`);
  return repo.toLowerCase();
}

async function gitOut(args: string[], cwd: string): Promise<string | null> {
  const r = await run('git', args, { cwd });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function gitOk(args: string[], cwd: string, input?: string): Promise<string> {
  const r = await run('git', args, { cwd, input, maxStdout: null, timeoutMs: 0 });
  if (r.code !== 0) throw new Error(`git ${args[0] === stageFlag ? args.slice(2, 4).join(' ') : args[0]} failed: ${r.stderr.trim().split('\n').at(-1) ?? ''}`);
  return r.stdout.trim();
}
const stageFlag = '-C';

/** Local git with the agent's terminal: output passes straight through. */
export function gitPass(args: string[], cwd: string): Promise<number> {
  return new Promise((done) => {
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', () => done(127));
    child.on('close', (code) => done(code ?? 1));
  });
}

/** `main`, `refs/heads/main`, `refs/tags/v1`, `tag v1`, each optionally with a leading `+`. */
export function parseRefspecs(args: string[]): { ref: string; force: boolean }[] {
  const out: { ref: string; force: boolean }[] = [];
  for (let i = 0; i < args.length; i++) {
    let arg = args[i];
    if (arg === 'tag') {
      if (i + 1 >= args.length) throw new UsageError('"tag" needs a tag name');
      arg = `refs/tags/${args[++i]}`;
    }
    const force = arg.startsWith('+');
    if (force) arg = arg.slice(1);
    if (/[:*^~?[\\\s]/.test(arg) || arg.startsWith('-')) {
      throw new UsageError(`unsupported refspec "${args[i]}": use branch names, refs/heads/<branch>, refs/tags/<tag> or "tag <name>". Destinations and patterns are not accepted; gh-gate fetch updates refs/remotes/<remote>/* and refs/tags/*`);
    }
    const ref = arg.startsWith('refs/') ? arg : `refs/heads/${arg}`;
    if (!safeFetchRef(ref)) throw new UsageError(`invalid ref: ${arg} (only refs/heads/* and refs/tags/* with safe names)`);
    if (!out.some((x) => x.ref === ref)) out.push({ ref, force });
  }
  return out;
}

export async function planFetch(opts: { cwd: string; remote?: string; refspecs: string[]; tags?: boolean; noTags?: boolean; prune?: boolean; repo?: string }): Promise<FetchPlan> {
  const remote = opts.remote ?? 'origin';
  if (!safeRemoteName(remote)) throw new UsageError(`invalid remote name: ${remote}`);
  if (opts.tags && opts.noTags) throw new UsageError('use only one of --tags and --no-tags');
  // The configured URL, not get-url: insteadOf rewrites must not hide which GitHub repository this is.
  const url = await gitOut(['config', '--get', `remote.${remote}.url`], opts.cwd);
  if (url === null) throw new UsageError(`no remote named "${remote}" in this repository (run inside a git repository; add the remote first)`);
  const repo = opts.repo !== undefined ? normalizeRepo(opts.repo) : repoFromRemoteUrl(url)?.toLowerCase() ?? null;
  const explicit = parseRefspecs(opts.refspecs);
  const refs = explicit.length
    ? [...explicit.map((x) => x.ref), ...(opts.tags ? [FETCH_ALL_TAGS] : [])]
    : [FETCH_ALL_BRANCHES, ...(opts.noTags ? [] : [FETCH_ALL_TAGS])];
  const unique = [...new Set(refs)];
  const allHeads = unique.includes(FETCH_ALL_BRANCHES), allTags = unique.includes(FETCH_ALL_TAGS);
  const heads = [
    ...(allHeads ? [`+refs/heads/*:refs/remotes/${remote}/*`] : []),
    ...explicit.filter((x) => !allHeads && x.ref.startsWith('refs/heads/')).map((x) => `+${x.ref}:refs/remotes/${remote}/${x.ref.slice('refs/heads/'.length)}`),
  ];
  // Like git fetch --tags: existing tags are not replaced unless forced with a leading +.
  const tags = [
    ...(allTags ? ['refs/tags/*:refs/tags/*'] : []),
    ...explicit.filter((x) => !allTags && x.ref.startsWith('refs/tags/')).map((x) => `${x.force ? '+' : ''}${x.ref}:${x.ref}`),
  ];
  const flags = [...(opts.prune ? ['--prune'] : []), ...(opts.tags ? ['--tags'] : []), ...(opts.noTags ? ['--no-tags'] : [])];
  return {
    cwd: opts.cwd, remote, repo, unknown: unknownRemote(remote, url), refs: unique, heads, tags, prune: Boolean(opts.prune),
    directArgs: ['fetch', ...flags, remote, ...opts.refspecs],
    applyArgs: [remote, ...opts.refspecs, ...flags, ...(opts.repo !== undefined && repo ? ['-R', repo] : [])],
  };
}

/**
 * Failures that more access could fix: authentication or authorization refusals, a
 * repository GitHub hides (not found), and network access blocked by the sandbox or a proxy.
 * Missing refs, local repository problems, rejected ref updates and anything unrecognized
 * are not access failures and never request the gate.
 */
const ACCESS_PATTERNS = [
  /repository (?:'[^']*' )?not found/i,
  /authentication failed/i,
  /could not read (?:username|password)/i,
  /terminal prompts disabled/i,
  /invalid username or (?:password|token)/i,
  /permission denied \(publickey/i,
  /the requested url returned error: (?:401|403|404)/i,
  /could not read from remote repository/i,
  /could not resolve (?:host|proxy)/i,
  /failed to connect to/i,
  /(?:couldn't|could not) connect to server/i,
  /connection refused/i,
  /network is unreachable/i,
  /no route to host/i,
  // A sandbox blocking the network to a remote URL, not a local file error such as
  // FETCH_HEAD EPERM or git's "warning: unable to access '<config file>'".
  /unable to access '(?:https?|ssh|git):\/\/[^']*': .*operation not permitted/i,
  // A proxy that lets only some hosts through, in the words of older and current curl versions.
  /received http code \d+ from proxy/i,
  /connect tunnel failed, response \d+/i,
  /proxy connect aborted/i,
  /cannot complete socks[45] connection/i,
  /ssh: connect to host/i,
];
const NOT_ACCESS = [/couldn't find remote ref/i, /not a git repository/i, /cannot lock ref/i, /\[rejected\]/, /invalid refspec/i];
export function isAccessFailure(stderr: string): boolean {
  return !NOT_ACCESS.some((re) => re.test(stderr)) && ACCESS_PATTERNS.some((re) => re.test(stderr));
}

/** The agent's own git and environment, with prompts off and parseable messages. */
export function directEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', LANGUAGE: '',
    // No SSH passphrase or host-key prompt either, unless the agent chose its own SSH command.
    ...(env.GIT_SSH_COMMAND === undefined && env.GIT_SSH === undefined ? { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' } : {}),
  };
}

/**
 * A hung direct transfer must not block the agent forever, but a large one that is still
 * moving must not be cut off: with --progress git reports at least every few seconds while
 * it transfers, so only this long a silence stops the attempt (a timeout, not an access
 * failure: no gate fallback is requested). There is no overall cap.
 */
export const DIRECT_IDLE_TIMEOUT_MS = 5 * 60_000;

/** Render progress like a terminal would: each line keeps only its last carriage-return update. */
export function collapseProgress(stderr: string): string {
  return stderr.split('\n').map((line) => line.split('\r').filter(Boolean).at(-1) ?? '').join('\n');
}

/** Lock files a killed git may have left in the repository at `cwd` (at most a few names). */
export async function leftoverLocks(cwd: string): Promise<string[]> {
  const gitDir = await gitOut(['rev-parse', '--absolute-git-dir'], cwd);
  if (!gitDir) return [];
  const found: string[] = [];
  for (const [base, recursive] of [[gitDir, false], [join(gitDir, 'refs'), true]] as const) {
    let names: string[];
    try { names = await readdir(base, { recursive }); } catch { continue; }
    for (const name of names) if (name.endsWith('.lock') && found.length < 10) found.push(join(base, name));
  }
  return found;
}

export type DirectOutcome = 'ok' | 'access' | 'failed' | 'timeout';

export async function directGit(args: string[], cwd: string, idleTimeoutMs = DIRECT_IDLE_TIMEOUT_MS): Promise<DirectOutcome> {
  // Keep the end of stderr: progress can exceed the budget and the final fatal line decides.
  const r = await run('git', [args[0], '--progress', ...args.slice(1)], { cwd, env: directEnv(), timeoutMs: 0, idleTimeoutMs, maxStdout: 1024 * 1024, maxStderr: 1024 * 1024, stderrTail: true });
  r.stderr = collapseProgress(r.stderr);
  process.stdout.write(r.stdout);
  if (r.code === 0) { process.stderr.write(r.stderr); return 'ok'; }
  if (r.code === 124) {
    process.stderr.write(r.stderr.replace(/\n?\[killed after [^\]]*\]$/, '').replace(/\n*$/, '\n'));
    const command = args[0] === 'clone' ? 'clone' : 'fetch';
    let leftovers = '';
    if (args[0] === 'clone') {
      leftovers = ` The partly cloned directory ${resolve(cwd, args.at(-1)!)} may remain; remove it before cloning again.`;
    } else {
      const locks = await leftoverLocks(cwd);
      if (locks.length) leftovers = ` git left lock files that block the next fetch; remove them once no git process runs in this repository: ${locks.join(', ')}.`;
    }
    process.stderr.write(`gh-gate: direct git ${args[0]} made no progress for ${Math.round(idleTimeoutMs / 1000)} s and was stopped (timeout, not an access failure; no gate fallback was requested). `
      + `Retry, or run the gh-gate ${command} command again.${leftovers}\n`);
    return 'timeout';
  }
  if (isAccessFailure(r.stderr)) {
    const reason = r.stderr.split('\n').find((line) => ACCESS_PATTERNS.some((re) => re.test(line))) ?? '';
    process.stderr.write(`gh-gate: direct git ${args[0]} could not access the repository: ${reason.trim()}\n`);
    return 'access';
  }
  process.stderr.write(r.stderr);
  return 'failed';
}

/** HEAD, remote-tracking tips, then local branch tips: commits the bundle can leave out. */
export async function localHaves(cwd: string, remote: string): Promise<string[]> {
  const out: string[] = [];
  const add = (sha: string | null | undefined) => { if (sha && SHA_RE.test(sha) && !out.includes(sha) && out.length < MAX_FETCH_HAVES) out.push(sha); };
  add(await gitOut(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], cwd));
  for (const prefix of [`refs/remotes/${remote}/`, 'refs/heads/']) {
    const listed = await gitOut(['for-each-ref', '--sort=-committerdate', '--format=%(objectname) %(objecttype)', prefix], cwd);
    for (const line of (listed ?? '').split('\n')) {
      const [sha, type] = line.split(' ');
      if (type === 'commit') add(sha);
    }
  }
  return out;
}

export function fetchPayload(plan: FetchPlan, haves: string[], argv: string[]) {
  return { type: 'repo.fetch', repo: plan.repo, target: '', fields: { refs: plan.refs, haves },
    agent: { cwd: plan.cwd, argv: ['gh-gate', ...argv], pid: process.ppid, env: {} } };
}

/** Stream a completed fetch's bundle from the agent socket, checking size and hash. */
export function downloadBundle(id: string, file: string, expected: { size: number; sha256: string }): Promise<void> {
  return new Promise((done, fail) => {
    const req = request({ socketPath: paths.socket, method: 'GET', path: `/requests/${id}/bundle` }, (res) => {
      if (res.statusCode !== 200) {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => { if (chunks.length < 64) chunks.push(c); });
        res.on('end', () => {
          let message = `HTTP ${res.statusCode}`;
          try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')).error ?? message; } catch {}
          fail(new Error(`cannot download the fetch bundle: ${message}`));
        });
        return;
      }
      const hash = createHash('sha256'), out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
      let size = 0, failed = false;
      const stop = (e: Error) => { if (failed) return; failed = true; res.destroy(); out.destroy(); fail(e); };
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > expected.size) return stop(new Error('the fetch bundle is larger than announced; retry gh-gate fetch'));
        hash.update(c);
        if (!out.write(c)) { res.pause(); out.once('drain', () => res.resume()); }
      });
      res.on('aborted', () => stop(new Error('the fetch bundle download was interrupted; retry gh-gate fetch')));
      res.on('error', stop);
      out.on('error', stop);
      res.on('end', () => {
        if (failed) return;
        out.end(() => {
          if (size !== expected.size || hash.digest('hex') !== expected.sha256) return fail(new Error('the fetch bundle is incomplete or corrupt; retry gh-gate fetch'));
          done();
        });
      });
    });
    req.on('error', (e: NodeJS.ErrnoException) => fail(unreachable(e)));
    req.end();
  });
}

/**
 * Apply an approved fetch exactly like git fetch: objects go into a private staging repository
 * that borrows this repository's objects (alternates), refs are set there from the daemon's
 * list, then plain `git fetch <staging>` updates refs/remotes/<remote>/*, tags and FETCH_HEAD
 * with git's own forced-update, prune and tag-clobber rules.
 */
export async function applyFetch(plan: FetchPlan, w: WaitResult, download = downloadBundle): Promise<{ code: number; result: RepositoryFetchResult }> {
  if (plan.repo === null) throw new UsageError(plan.unknown);
  if (w.type !== 'repo.fetch' || typeof w.repo !== 'string' || w.repo.toLowerCase() !== plan.repo.toLowerCase()) throw new Error(`request ${w.id} is not a fetch of ${plan.repo}`);
  const result = parseFetchResult(w.fetchResult, plan.refs);
  const stage = await mkdtemp(join(tmpdir(), 'gh-gate-fetch-'));
  try {
    await gitOk(['init', '--bare', '-q', stage], plan.cwd);
    const objects = resolve(plan.cwd, await gitOk(['rev-parse', '--git-path', 'objects'], plan.cwd));
    await writeFile(join(stage, 'objects', 'info', 'alternates'), `${objects}\n`);
    if (result.bundle) {
      const file = join(stage, 'fetch.bundle');
      await download(w.id, file, result.bundle);
      await gitOk([stageFlag, stage, 'bundle', 'verify', '--quiet', file], plan.cwd);
      const shas = new Set(result.refs.map((r) => r.sha));
      const listed = (await gitOk([stageFlag, stage, 'bundle', 'list-heads', file], plan.cwd)).split('\n').filter(Boolean);
      if (listed.some((line) => !shas.has(line.split(' ')[0]))) throw new Error('the fetch bundle contains objects that were not announced; retry gh-gate fetch');
      await gitOk([stageFlag, stage, 'bundle', 'unbundle', file], plan.cwd);
      await rm(file, { force: true });
    }
    if (result.refs.length) {
      const update = await run('git', [stageFlag, stage, 'update-ref', '--stdin'], { cwd: plan.cwd, input: result.refs.map((r) => `create ${r.ref} ${r.sha}\n`).join('') });
      if (update.code !== 0) throw new Error(`fetched objects are incomplete (${update.stderr.trim().split('\n').at(-1) ?? ''}); retry gh-gate fetch`);
    }
    // Pruning against an incomplete ref list would delete remote-tracking refs for the skipped names.
    const prune = plan.prune && !result.skipped;
    if (result.skipped) process.stderr.write(`gh-gate: ${result.skipped} remote ref(s) with unusual names were not transferred${plan.prune ? '; --prune was skipped so their remote-tracking refs are kept' : ''}.\n`);
    let code = 0;
    if (plan.heads.length) code = await gitPass(['fetch', '--no-tags', ...(prune ? ['--prune'] : []), stage, ...plan.heads], plan.cwd);
    if (code === 0 && plan.tags.length) code = await gitPass(['fetch', '--no-tags', ...(plan.heads.length ? ['--append'] : []), stage, ...plan.tags], plan.cwd);
    return { code, result };
  } finally { await rm(stage, { recursive: true, force: true }); }
}
