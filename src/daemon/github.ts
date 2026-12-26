// Only the private daemon uses the human's credentials and mutation transport.

import { isJobLogRead, logTail } from '../shared/repository-read.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { run, runOk } from '../shared/exec.ts';
import { paths } from '../shared/paths.ts';
import { repositoryIdentity } from './github-identity.ts';
import { isSafeBranch } from '../shared/validate.ts';
import { AnswerTooLargeError, assertCompareDiffRoute, assertReleaseDeleteRoute, assertCommentDeleteRoute, createGitHubTransport, LOGIN_UNREAD, mayWrite, readGitHubToken, SIGNED_OUT } from './github-transport.ts';
import type { GitHubTransportClient } from './github-transport.ts';
import { noteWrite, refusedMutation } from './write-ledger.ts';

export function ghBin(): string {
  if (process.env.GH_GATE_GH_BIN) return process.env.GH_GATE_GH_BIN;
  // A daemon with a state folder of its own is a test or a trial, and so is everything under node --test. Only
  // the gh on its PATH counts there: the installed one, with the human's login, would make a stand-in useless.
  if (process.env.GH_GATE_HOME || process.env.NODE_TEST_CONTEXT) return 'gh';
  for (const p of ['/opt/homebrew/bin/gh', '/usr/local/bin/gh']) if (existsSync(p)) return p;
  return 'gh';
}

function ghEnv(): NodeJS.ProcessEnv {
  // Drop any token from the environment so gh uses the human's stored login, and never
  // a read-only agent token that might have leaked into the daemon's environment.
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GH_ENTERPRISE_TOKEN;
  delete env.GITHUB_ENTERPRISE_TOKEN;
  delete env.GH_HOST;
  delete env.GH_DEBUG;
  delete env.GH_REPO;
  return env;
}

/** The human's stored github.com token, read into daemon memory only (see github-transport.ts). */
export async function githubToken(signal?: AbortSignal): Promise<string> {
  await mkdir(paths.tmp, { recursive: true });
  return readGitHubToken(ghBin(), paths.tmp, ghEnv(), undefined, signal);
}
const transport = createGitHubTransport({ token: githubToken });

/** See readWithoutLogin in github-transport.ts. The fake gh of tests has no such mode, so there it always fails. */
export const readWithoutLogin: typeof transport.readWithoutLogin = async (...args) => {
  if (process.env.GH_GATE_GH_BIN) throw new Error('no read without a login in the CLI test backend');
  return transport.readWithoutLogin(...args);
};

let loginCheck: Promise<boolean> | undefined;
/**
 * Whether gh has a stored github.com login for this service. Rejects when gh did not answer. It asks
 * gh on this Mac, never GitHub, and says nothing else about the login. Callers at the same time share
 * one check, so agents cannot use up the credential processes that approved changes need.
 */
export function signedIn(): Promise<boolean> {
  return loginCheck ??= githubToken().then(() => true, (e) => { if ((e as Error).message === SIGNED_OUT) return false; throw new Error(LOGIN_UNREAD); })
    .finally(() => { loginCheck = undefined; });
}

async function gh(args: string[], input?: string | Buffer, beforeWrite?: () => Promise<void>, binary?: string, writes = false): Promise<string> {
  await mkdir(paths.tmp, { recursive: true });
  await beforeWrite?.();
  const settle = writes ? noteWrite() : undefined;
  try {
    // cwd is a plain directory, so gh never reads an agent-controlled git config.
    const output = await runOk(binary ?? ghBin(), args, { env: ghEnv(), input, cwd: paths.tmp });
    settle?.(refusedMutation(output) ? 'refused' : 'accepted');
    return output;
  } catch (e) {
    if (refusedByGitHub(String((e as Error).message))) settle?.('refused');
    throw e;
  }
}

/** One gh run reads and then writes, so only an error that names a refusal proves that nothing changed. */
export function refusedByGitHub(message: string): boolean {
  const refusal = /\bHTTP 4(?!08)\d\d\b/.test(message) || /\bGraphQL: /.test(message) && !/went wrong|in time\b|time(?:d )?out/i.test(message);
  return refusal && !/\bHTTP (?:5\d\d|408)\b/.test(message);
}

async function ghJson<T>(path: string): Promise<T> {
  return JSON.parse(await gh(['api', '-H', 'Accept: application/vnd.github+json', path])) as T;
}

export async function renderMarkdown(text: string, repo: string, beforeRead?: () => Promise<void>): Promise<string> {
  if (!process.env.GH_GATE_GH_BIN) return transport.text('markdown', 'POST', { text, mode: 'gfm', context: repo }, beforeRead);
  await beforeRead?.();
  return run(ghBin(), ['api', '-X', 'POST', 'markdown', '--input', '-'], {
    env: ghEnv(),
    cwd: paths.tmp,
    input: JSON.stringify({ text, mode: 'gfm', context: repo }),
  }).then((r) => {
    if (r.code !== 0) throw new Error(`markdown render failed: ${r.stderr.trim()}`);
    return r.stdout;
  });
}

export interface RepoMeta {
  viewer: { login: string; avatarUrl: string };
  assignable: { login: string; avatarUrl: string }[];
  labels: { name: string; color: string; description: string }[];
  milestones: { number: number; title: string }[];
  defaultBranch: string;
  warnings?: string[];
}

export function invalidateMeta(repo: string): void { metaCache.delete(repo); }
/** The signed-in account, never cached. */
export async function viewer(beforeRead?: () => Promise<void>): Promise<{ login: string; id: number; avatarUrl: string }> {
  const user = beforeRead ? await api('user', 'GET', undefined, beforeRead) : await ghJson<any>('user');
  return { login: user.login, id: user.id, avatarUrl: user.avatar_url };
}
const metaCache = new Map<string, { at: number; value: RepoMeta }>();

export async function repoMeta(repo: string, beforeRead?: () => Promise<void>): Promise<RepoMeta> {
  await beforeRead?.();
  const hit = metaCache.get(repo);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.value;
  const warnings: string[] = [];
  const optionalList = (name: string, path: string) => allPages(path, beforeRead).catch(() => { warnings.push(`${name} could not be loaded; typed values are still available`); return []; });
  const [viewer, info, assignees, labels, milestones] = await Promise.all([
    beforeRead ? api('user', 'GET', undefined, beforeRead) : ghJson<any>('user'),
    repository(repo, beforeRead),
    optionalList('Assignees', `repos/${repo}/assignees`),
    optionalList('Labels', `repos/${repo}/labels`),
    optionalList('Milestones', `repos/${repo}/milestones?state=open`),
  ]);
  const value: RepoMeta = {
    viewer: { login: viewer.login, avatarUrl: viewer.avatar_url },
    assignable: assignees.map((u) => ({ login: u.login, avatarUrl: u.avatar_url })),
    labels: labels.map((l) => ({ name: l.name, color: l.color, description: l.description ?? '' })),
    milestones: milestones.map((m) => ({ number: m.number, title: m.title })),
    defaultBranch: info.default_branch,
    warnings,
  };
  metaCache.set(repo, { at: Date.now(), value });
  return value;
}

/** A root lookup must identify the requested repo even on the trusted CLI backend. */
async function repository(repo: string, beforeRead?: () => Promise<void>): Promise<any> {
  const info = await api(`repos/${repo}`, 'GET', undefined, beforeRead);
  repositoryIdentity(info, repo);
  return info;
}

export async function defaultBranch(repo: string): Promise<string> {
  return (await repositoryWithDefaultBranch(repo)).defaultBranch;
}

/** The identified repository as GitHub reports it, with its checked default branch: one read for both. */
export async function repositoryWithDefaultBranch(repo: string): Promise<{ info: any; defaultBranch: string }> {
  const info = await repository(repo), branch = info.default_branch;
  if (typeof branch !== 'string' || !isSafeBranch(branch)) throw new Error('GitHub returned an invalid default branch');
  return { info, defaultBranch: branch };
}

/** GitHub's own number of a repository: it stays when the repository is renamed, and a new one of the same name has another. */
export async function repositoryId(repo: string): Promise<number> {
  const id = (await api(`repos/${repo}`))?.id;
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`GitHub did not report the ID of ${repo}`);
  return id;
}

/** Fixed-route API helpers for the operation executor, never exposed as an agent API. */
export async function api(path: string, method = 'GET', data?: unknown, beforeWrite?: () => Promise<void>): Promise<any> {
  // GH_GATE_GH_BIN is a trusted test-only arbitrary executable override. Never
  // select this compatibility backend automatically after a production failure.
  if (!process.env.GH_GATE_GH_BIN) return transport.json(path, method, data, beforeWrite);
  return cliApi(path, method, data, beforeWrite);
}
async function cliApi(path: string, method = 'GET', data?: unknown, beforeWrite?: () => Promise<void>, binary?: string): Promise<any> {
  const args = ['api', '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28', '-X', method, path];
  if (data !== undefined) args.push('--input', '-');
  const output = await gh(args, data === undefined ? undefined : JSON.stringify(data), beforeWrite, binary, mayWrite(path, method, data));
  return output ? JSON.parse(output) : null;
}
/** Private operation-scoped credential; unrelated api callers still load per request. */
export async function withCredential<T>(work: (boundApi: typeof api) => Promise<T>, beforeCredential?: () => Promise<void>): Promise<T> {
  return withRepositoryReadCredential(api => work(api), beforeCredential);
}

/** JSON and raw diff from the same credential, for a pinned fork comparison only. */
export async function withCompareCredential<T>(work: (boundApi: typeof api, diff: GitHubTransportClient['compareDiff']) => Promise<T>, beforeCredential: () => Promise<void>): Promise<T> {
  if (!process.env.GH_GATE_GH_BIN) return transport.withCredential(bound => work(bound.json, bound.compareDiff), beforeCredential);
  const binary = process.env.GH_GATE_GH_BIN;
  return withCredential(async api => {
    let active = true;
    try {
      return await work(api, async (path, beforeDispatch) => {
        assertCompareDiffRoute(path);
        await mkdir(paths.tmp, { recursive: true });
        await beforeDispatch();
        if (!active) throw new Error('GitHub credential scope is closed');
        const result = await run(binary, ['api', '-H', 'Accept: application/vnd.github.diff', '-X', 'GET', path], {
          env: ghEnv(), cwd: paths.tmp, maxStdout: 8 * 1024 * 1024, timeoutMs: 30_000,
        });
        if (result.code !== 0 || result.truncated) throw new Error('could not load the full GitHub fork diff');
        return result.stdout;
      });
    } finally { active = false; }
  }, beforeCredential);
}

/** Comment evidence and its status-aware DELETE share one captured private credential. */
export async function withLastCommentCredential<T>(work: (boundApi: typeof api, deleteComment: GitHubTransportClient['deleteComment']) => Promise<T>, beforeCredential?: () => Promise<void>): Promise<T> {
  if (!process.env.GH_GATE_GH_BIN) return transport.withCredential(bound => work(bound.json, bound.deleteComment), beforeCredential);
  // Explicit trusted test backend only. Capture its executable once, as for the JSON client.
  const binary = process.env.GH_GATE_GH_BIN;
  return withCredential(async bound => {
    let active = true;
    const assertActive = () => { if (!active) throw new Error('GitHub credential scope is closed'); };
    try {
      return await work(bound, async (path, beforeDispatch) => {
        assertActive(); assertCommentDeleteRoute(path);
        await mkdir(paths.tmp, { recursive: true });
        await beforeDispatch?.(); assertActive();
        // runOk trims stdout, which would erase the empty-body delimiter and hide
        // whitespace bodies. Keep the exact framed response on this narrow path.
        const settle = noteWrite();
        const result = await run(binary, ['api', '--include', '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28', '-X', 'DELETE', path], { env: ghEnv(), cwd: paths.tmp, timeoutMs: 30_000 });
        if (result.code === 0) settle('accepted'); else if (refusedByGitHub(result.stderr)) settle('refused');
        assertActive();
        if (result.code !== 0 || result.truncated) throw new Error('GitHub comment deletion request failed; inspect GitHub before retrying');
        const match = /^HTTP\/\d+(?:\.\d+)? ([1-5]\d{2})(?: [^\r\n]*)?\r?\n(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+:[^\r\n]*\r?\n)*\r?\n([\s\S]*)$/.exec(result.stdout);
        if (!match) throw new Error('invalid GitHub comment deletion response; inspect GitHub before retrying');
        return { status: Number(match[1]), body: match[2] };
      });
    } finally { active = false; }
  }, beforeCredential);
}

/** Release bytes and metadata share a single private credential through final dispatch. */
export async function withReleaseCredential<T>(work: (boundApi: typeof api, upload: GitHubTransportClient['upload']) => Promise<T>, beforeCredential?: () => Promise<void>): Promise<T> {
  if (!process.env.GH_GATE_GH_BIN) return transport.withCredential(bound => work(bound.json, bound.upload), beforeCredential);
  const binary = process.env.GH_GATE_GH_BIN;
  return withCredential(async bound => {
    let active = true;
    try {
      return await work(bound, async (path, bytes, beforeDispatch) => {
        if (!active) throw new Error('GitHub credential scope is closed');
        const output = await gh(['api', '-X', 'POST', '-H', 'Content-Type: application/octet-stream', `https://uploads.github.com/${path}`, '--input', '-'], Buffer.from(bytes), async () => {
          await beforeDispatch?.();
          if (!active) throw new Error('GitHub credential scope is closed');
        }, binary, true);
        return output ? JSON.parse(output) : null;
      });
    } finally { active = false; }
  }, beforeCredential);
}

/** Repository reads need complete response bodies and pagination headers. */
export async function withRepositoryReadCredential<T>(work: (boundApi: typeof api, read: GitHubTransportClient['read'], probe: GitHubTransportClient['probe']) => Promise<T>, beforeCredential?: () => Promise<void>, limits?: { signal: AbortSignal; budget: { bytes: number } }): Promise<T> {
  if (process.env.GH_GATE_GH_BIN) {
    // Explicit trusted fake-CLI compatibility only; never reached as production fallback.
    const binary = process.env.GH_GATE_GH_BIN;
    let active = true;
    const assertActive = () => { if (!active || limits?.signal.aborted) throw new Error('GitHub credential scope is closed'); };
    try {
      await beforeCredential?.();
      return await work((path, method, data, beforeDispatch) => {
        assertActive();
        return cliApi(path, method, data, async () => { await beforeDispatch?.(); assertActive(); }, binary);
      }, async (path, beforeDispatch) => {
        assertActive();
        await beforeDispatch?.(); assertActive();
        await mkdir(paths.tmp, { recursive: true });
        // A job log is plain text; the CLI follows its redirect.
        if (isJobLogRead(path)) return { data: logTail(Buffer.from(await runOk(binary, ['api', '-X', 'GET', path], { env: ghEnv(), cwd: paths.tmp, maxStdout: null, timeoutMs: 0 }), 'utf8')), link: null, scopes: null };
        const output = await runOk(binary, ['api', '--include', '-H', 'Accept: application/vnd.github+json', '-X', 'GET', path], {
          env: ghEnv(), cwd: paths.tmp, maxStdout: null, timeoutMs: 0,
        });
        if (limits && (limits.budget.bytes -= Buffer.byteLength(output)) < 0) throw new AnswerTooLargeError();
        const match = /^HTTP\/\S+ \d{3}[^\r\n]*\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(output);
        if (!match) throw new Error('invalid GitHub API response');
        return { data: JSON.parse(match[2]), link: /^link:\s*(.*)$/im.exec(match[1])?.[1].trim() ?? null, scopes: /^x-oauth-scopes:[ \t]*(.*)$/im.exec(match[1])?.[1].trim() ?? null };
      }, async (path, beforeDispatch) => {
        // Trusted compatibility path: same read, but bounded by the transport's 30 s limit.
        assertActive();
        await beforeDispatch?.(); assertActive();
        await mkdir(paths.tmp, { recursive: true });
        const output = await runOk(binary, ['api', '--include', '-H', 'Accept: application/vnd.github+json', '-X', 'GET', path], {
          env: ghEnv(), cwd: paths.tmp, maxStdout: 1024 * 1024, timeoutMs: 30_000,
        });
        const match = /^HTTP\/\S+ \d{3}[^\r\n]*\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(output);
        if (!match) throw new Error('invalid GitHub API response');
        return { data: JSON.parse(match[2]), scopes: /^x-oauth-scopes:[ \t]*(.*)$/im.exec(match[1])?.[1].trim() ?? null };
      });
    } finally { active = false; }
  }
  return transport.withCredential(bound => work(bound.json, bound.read, bound.probe), beforeCredential, limits?.signal, limits?.budget);
}
/** The X-OAuth-Scopes header from one cheap authenticated read; null when GitHub sends none (fine-grained tokens). */
export async function oauthScopes(beforeRead: () => Promise<void>): Promise<string | null> {
  return withRepositoryReadCredential(async (_api, _read, probe) => (await probe('user', beforeRead)).scopes, beforeRead);
}
export async function command(args: string[], beforeWrite?: () => Promise<void>): Promise<string> { return gh(args, undefined, beforeWrite, undefined, true); }
export async function allPages(path: string, beforeRead?: () => Promise<void>): Promise<any[]> {
  const route = `${path}${path.includes('?') ? '&' : '?'}per_page=100`;
  if (beforeRead) {
    const values: any[] = [];
    for (let page = 1; page <= 10; page++) {
      const current = await api(`${route}&page=${page}`, 'GET', undefined, beforeRead);
      if (!Array.isArray(current) || current.length > 100) throw new Error('invalid GitHub metadata page');
      values.push(...current);
      if (current.length < 100) return values;
    }
    throw new Error('GitHub metadata exceeds the 10-page limit');
  }
  const output = await gh(['api', '--paginate', '--slurp', '-H', 'Accept: application/vnd.github+json', route]);
  return JSON.parse(output).flat();
}

/** Bounded GET used only by fixed-route template discovery. Missing paths are normal. */
export async function templateRead(path: string, beforeRead?: () => Promise<void>): Promise<any | null> {
  await mkdir(paths.tmp, { recursive: true });
  await beforeRead?.();
  const r = await run(ghBin(), ['api', '-H', 'Accept: application/vnd.github+json', '-X', 'GET', path], {
    env: ghEnv(), cwd: paths.tmp, maxStdout: 1024 * 1024, timeoutMs: 30_000,
  });
  if (r.truncated) throw new Error('repository template response exceeds 1 MiB');
  if (r.code !== 0) {
    if (httpStatus(r.stderr) === 404) return null;
    throw new Error('could not load repository templates (GitHub read failed)');
  }
  try { return JSON.parse(r.stdout); } catch { throw new Error('invalid GitHub template response'); }
}

/** Narrow replacement adapter: deletion status and retained content never cross the caller API. */
export async function withReleaseUploadCredential<T>(work: (boundApi: typeof api, upload: GitHubTransportClient['upload'], remove: GitHubTransportClient['deleteReleaseAsset'], download: GitHubTransportClient['releaseAssetBytes']) => Promise<T>, beforeCredential?: () => Promise<void>): Promise<T> {
  if (!process.env.GH_GATE_GH_BIN) return transport.withCredential(c => work(c.json, c.upload, c.deleteReleaseAsset, c.releaseAssetBytes), beforeCredential);
  // Explicit test backend. One captured executable, with status-framed DELETE acknowledgement.
  const binary = process.env.GH_GATE_GH_BIN;
  return withReleaseCredential(async (api, upload) => {
    let active = true;
    try { return await work(api, upload, async (path, guard) => {
      if (!active) throw new Error('GitHub credential scope is closed');
      if (!/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/assets\/[1-9]\d*$/.test(path)) throw new Error('invalid fixed release asset route');
      await guard?.(); if (!active) throw new Error('GitHub credential scope is closed');
      const settle = noteWrite();
      const result = await run(binary, ['api', '--include', '-X', 'DELETE', path], { env: ghEnv(), cwd: paths.tmp, timeoutMs: 30_000 });
      if (result.code === 0) settle('accepted'); else if (refusedByGitHub(result.stderr)) settle('refused');
      if (result.code !== 0 || result.truncated || !/^HTTP\/\d+(?:\.\d+)? 204[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n$/.test(result.stdout)) throw new Error('release asset deletion acknowledgement is uncertain');
    }, async () => { throw new Error('old asset content unavailable in CLI test backend'); }); }
    finally { active = false; }
  }, beforeCredential);
}

/** Fixed release/tag deletion, using the same captured credential as its evidence. */
export async function withReleaseDeleteCredential<T>(work: (boundApi: typeof api, remove: GitHubTransportClient['deleteReleaseResource']) => Promise<T>, beforeCredential?: () => Promise<void>): Promise<T> {
  if (!process.env.GH_GATE_GH_BIN) return transport.withCredential(c => work(c.json, c.deleteReleaseResource), beforeCredential);
  const binary = process.env.GH_GATE_GH_BIN;
  return withCredential(async bound => {
    let active = true;
    try { return await work(bound, async (path, guard) => {
      if (!active) throw new Error('GitHub credential scope is closed');
      assertReleaseDeleteRoute(path);
      await guard?.(); if (!active) throw new Error('GitHub credential scope is closed');
      const settle = noteWrite();
      const result = await run(binary, ['api', '--include', '-X', 'DELETE', path], { env: ghEnv(), cwd: paths.tmp, timeoutMs: 30_000 });
      if (result.code === 0) settle('accepted'); else if (refusedByGitHub(result.stderr)) settle('refused');
      if (result.code !== 0 || result.truncated || !/^HTTP\/\d+(?:\.\d+)? 204[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n$/.test(result.stdout)) throw new Error('release deletion acknowledgement is uncertain');
    }); } finally { active = false; }
  }, beforeCredential);
}
