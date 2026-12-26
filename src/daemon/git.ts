// All credentialed git work happens in daemon-owned bare mirrors, never in the agent's repo.
// Pushes publish only pinned objects after approval, with an exact remote ref lease.
// The agent controls its repo's hooks and config; running git there with the human's
// credentials would let a planted hook or config entry execute unsandboxed.

import { link, lstat, mkdir, mkdtemp, readdir, stat, statfs, writeFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { gateHome, paths } from '../shared/paths.ts';
import { run, runOk, TERM_GRACE_MS } from '../shared/exec.ts';
import type { CommitInfo, PassingChanges } from '../shared/types.ts';
import { isSafeBranch, REPO_RE, SHA_RE } from '../shared/validate.ts';
import { safeFetchRef } from '../shared/repository-fetch.ts';
import { parseDiff } from '../../ui/diff-parse.js';
import { LFS_OID_RE, MAX_LFS_OBJECT_BYTES, MAX_POINTER_BYTES, lfsObjectPath, parseLfsPointer, type LfsPointer } from '../shared/lfs.ts';
import { ghBin, signedIn } from './github.ts';
import { LOGIN_REFUSED, missesWorkflowScope, SIGNED_OUT, UNREACHABLE, WORKFLOW_SCOPE } from './github-transport.ts';
import { noteWrite } from './write-ledger.ts';

const MAX_DIFF_BYTES = 8 * 1024 * 1024;

/** Serialize git work per mirror (concurrent fetches race on ref locks). */
const mirrorLocks = new Map<string, Promise<unknown>>();
export function withMirror<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  repo = repo.toLowerCase();
  const prev = mirrorLocks.get(repo) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  mirrorLocks.set(repo, next);
  return next;
}

/** Remote URL for a repo. GH_GATE_REMOTE_TEMPLATE (e.g. file:///tmp/remotes/{repo}.git) is for tests. */
/**
 * The name that `repo` has here for a fetch nobody was asked about. Such a fetch has its own mirror, so it never
 * waits for or holds up other work on the repository and never meets objects that came with a login. Every git
 * command in such a mirror runs without a login: the name decides it, not an option a caller could forget.
 */
const PUBLIC = 'public:';
export const publicMirror = (repo: string) => `${PUBLIC}${repo}`;
const isPublic = (repo: string) => repo.startsWith(PUBLIC);

export function remoteUrl(repo: string): string {
  if (isPublic(repo)) repo = repo.slice(PUBLIC.length);
  const tpl = process.env.GH_GATE_REMOTE_TEMPLATE;
  return tpl ? tpl.replace('{repo}', repo) : `https://github.com/${repo}.git`;
}

function gitEnv(login = true): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    // git's HTTP library also takes a login from ~/.netrc. /var/empty exists on every Mac and has no files.
    HOME: login ? process.env.HOME : '/var/empty',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    LANG: 'C',
  };
}

/**
 * `login: false` leaves out the only credential helper, for reads that must show what every visitor sees.
 * With gitEnv(false) git then has no login from anywhere.
 */
function baseArgs(mirror: string, login = true): string[] {
  return [
    // --git-dir names the mirror itself (after -C). With -C alone, git that finds the mirror broken
    // searches the folders above it and works in any repository there, such as a home folder kept in git.
    '-C', mirror, '--git-dir=.',
    '-c', 'core.hooksPath=/dev/null',
    // ~/.config/git/attributes could mark text as binary, which hides its changes from the review.
    '-c', 'core.attributesFile=/dev/null',
    '-c', 'credential.helper=',
    ...(login ? ['-c', `credential.helper=!${ghBin()} auth git-credential`] : []),
    '-c', 'protocol.ext.allow=never',
    '-c', 'http.followRedirects=false',
  ];
}

export function mirrorPath(repo: string): string {
  const [owner, name] = (isPublic(repo) ? repo.slice(PUBLIC.length) : repo).split('/');
  return join(isPublic(repo) ? paths.publicMirrors : paths.mirrors, owner, `${name}.git`);
}

const mirrorArgs = (repo: string) => baseArgs(mirrorPath(repo), !isPublic(repo));

/** objects: a scratch object directory that receives new objects; the mirror's objects stay readable. */
type ObjectScope = { objects?: string };
/**
 * One GIT_ALTERNATE_OBJECT_DIRECTORIES entry. The variable is colon-separated, so a path with ':'
 * (or one starting with '"') is written C-style quoted, which git unquotes; other paths stay as is.
 */
export function alternateEntry(path: string): string {
  if (!path.includes(':') && !path.startsWith('"')) return path;
  return `"${path.replace(/[\\"]/g, (c) => `\\${c}`).replace(/[\x00-\x1f\x7f]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`)}"`;
}
function scopedEnv(repo: string, scope: ObjectScope): NodeJS.ProcessEnv {
  const env = gitEnv(!isPublic(repo));
  return scope.objects ? { ...env, GIT_OBJECT_DIRECTORY: scope.objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateEntry(join(mirrorPath(repo), 'objects')) } : env;
}

async function git(repo: string, args: string[], opts: { maxStdout?: number; stopAtMaxStdout?: boolean } & ObjectScope = {}) {
  return run('git', [...mirrorArgs(repo), ...args], { env: scopedEnv(repo, opts), maxStdout: opts.maxStdout, stopAtMaxStdout: opts.stopAtMaxStdout });
}

async function gitOk(repo: string, args: string[], scope: ObjectScope & { timeoutMs?: number } = {}): Promise<string> {
  try { return await runOk('git', [...mirrorArgs(repo), ...args], { env: scopedEnv(repo, scope), timeoutMs: scope.timeoutMs }); }
  catch (e) {
    const known = args.includes(remoteUrl(repo)) ? await remoteProblem(repo, String((e as Error).message)) : null;
    throw known ? new Error(known) : e;
  }
}

/** Why git could not read from GitHub, in words that say what to do, or null when git's own words are better. */
async function remoteProblem(repo: string, stderr: string): Promise<string | null> {
  if (/unable to access '[^'\n]*': (?:Could not resolve host|Failed to connect|Couldn't connect|Could not connect)/.test(stderr)) return UNREACHABLE;
  if (isPublic(repo) || !/could not read Username|Authentication failed for /.test(stderr)) return null;
  return await signedIn().catch(() => null) === false ? SIGNED_OUT : /Authentication failed for /.test(stderr) ? LOGIN_REFUSED : null;
}

/** Its time says when a public mirror was last used. */
const LAST_USED = 'gate-last-used';

export async function ensureMirror(repo: string): Promise<void> {
  const dir = mirrorPath(repo);
  // First, so that the sweep never sees a public mirror that is just being made without its time.
  if (isPublic(repo)) { await mkdir(dir, { recursive: true }); await writeFile(join(dir, LAST_USED), ''); }
  // Running init again completes a mirror whose creation was cut short; it changes nothing in a complete one.
  if (!['HEAD', 'objects', 'refs'].every((part) => existsSync(join(dir, part)))) {
    await mkdir(dir, { recursive: true });
    await runOk('git', ['init', '--bare', '-q', dir], { env: gitEnv() });
  }
}

/**
 * Nobody approves a public fetch, so these limits stand in for the human. Mutable only so tests can use small ones.
 * download: what one fetch may add. free: disk space it must leave. fetchMs: how long GitHub may take. ageMs and
 * bytes: when the sweep below deletes copies.
 */
export const publicLimits = { download: 2 * 1024 ** 3, free: 5 * 1024 ** 3, fetchMs: 10 * 60_000, watchMs: 500, ageMs: 24 * 3600_000, bytes: 10 * 1024 ** 3 };
/** A public fetch reached a limit: the human decides about it instead. The message is shown to them and the agent. */
export class PublicLimitError extends Error {
  /** False for a reason that has nothing to do with the repository, such as a full disk. */
  readonly lasting: boolean;
  constructor(message: string, lasting = true) { super(message); this.lasting = lasting; }
}
const gib = (bytes: number) => `${Math.round(bytes / 1024 ** 3 * 10) / 10} GiB`;

/** Bytes a public transfer may still write before the disk gets too full; tests replace it. */
export const diskSpace = { free: async (): Promise<number> => { const s = await statfs(gateHome()); return s.bavail * s.bsize; } };
/** Bytes that may still be written; refuses when nothing is left. */
export async function publicDiskRoom(): Promise<number> {
  const room = await diskSpace.free() - publicLimits.free;
  if (room <= 0) throw new PublicLimitError(`this Mac has less than ${gib(publicLimits.free)} of free disk space`, false);
  return room;
}

async function folderBytes(dir: string): Promise<number> {
  let bytes = 0;
  for (const file of await readdir(dir, { recursive: true }).catch(() => [] as string[])) bytes += (await lstat(join(dir, file)).catch(() => null))?.size ?? 0;
  return bytes;
}

/**
 * Runs one transfer into a public mirror and stops it when the mirror grows past the limit, the disk gets full or
 * the time is up. git's helpers do the download, so its whole process group is stopped; what a stopped pack left
 * behind is deleted. If the daemon itself is killed meanwhile, git runs on alone until this one transfer ends.
 */
async function watchedTransfer(repo: string, args: string[]) {
  const objects = join(mirrorPath(repo), 'objects'), before = await folderBytes(objects), stop = new AbortController(), ended = new AbortController();
  let reason: PublicLimitError | undefined, running = true;
  const check = async () => {
    await publicDiskRoom();
    if (await folderBytes(objects) - before > publicLimits.download) throw new PublicLimitError(`it is larger than ${gib(publicLimits.download)}`);
  };
  await check();
  const watch = (async () => {
    while (running) {
      await delay(publicLimits.watchMs, undefined, { signal: ended.signal }).catch(() => {});
      if (running) await check().catch((e) => { reason = e instanceof PublicLimitError ? e : new PublicLimitError('its size could not be checked'); running = false; stop.abort(); });
    }
  })();
  const timer = setTimeout(() => { reason ??= new PublicLimitError(`it takes longer than ${Math.round(publicLimits.fetchMs / 60_000)} minutes`); stop.abort(); }, publicLimits.fetchMs);
  try {
    const result = await run('git', [...mirrorArgs(repo), ...args], { env: gitEnv(false), maxStdout: 1024 * 1024, timeoutMs: 0, signal: stop.signal, processGroup: true });
    running = false;
    // A fast download can end between two looks.
    if (!reason) await check();
    if (reason) throw reason;
    // A download can be long: the sweep must not take the mirror for one that was last used at its start.
    await writeFile(join(mirrorPath(repo), LAST_USED), '');
    return result;
  } catch (e) {
    // Only this fetch uses the mirror (withMirror), so an unfinished or unwanted copy goes as a whole.
    await rm(mirrorPath(repo), { recursive: true, force: true });
    throw e;
  } finally { running = false; ended.abort(); clearTimeout(timer); await watch; }
}

/** Deletes copies of public repositories that were not used for a day, and the least recently used ones beyond the limit. */
let sweep: Promise<void> | undefined;
export function sweepPublicMirrors(now = Date.now()): Promise<void> {
  // It can wait for a running fetch, and the next fetch asks for it again: one at a time is enough.
  return sweep ??= sweepMirrors(now).finally(() => { sweep = undefined; });
}
async function sweepMirrors(now: number): Promise<void> {
  const list = (dir: string) => readdir(dir).catch(() => [] as string[]);
  const lastUsed = async (repo: string) => stat(join(mirrorPath(repo), LAST_USED)).then((s) => s.mtimeMs, () => 0);
  const found: { repo: string; used: number; bytes: number }[] = [];
  for (const owner of await list(paths.publicMirrors)) for (const name of await list(join(paths.publicMirrors, owner))) {
    const repo = publicMirror(`${owner}/${name.replace(/\.git$/, '')}`);
    found.push({ repo, used: await lastUsed(repo), bytes: await folderBytes(mirrorPath(repo)) });
  }
  let kept = 0;
  for (const { repo, used, bytes } of found.sort((a, b) => b.used - a.used)) {
    kept += bytes;
    if (now - used <= publicLimits.ageMs && kept <= publicLimits.bytes) continue;
    kept -= bytes;
    // Used again since it was listed: leave it.
    await withMirror(repo, async () => { if (await lastUsed(repo) === used) await rm(mirrorPath(repo), { recursive: true, force: true }); });
  }
}

export async function fetchBase(repo: string, base: string): Promise<string> {
  // Flat, fixed-length ref name: refs/remotes/origin/<base> could clash with a stale ref left by a
  // deleted branch (release vs release/1.0, "cannot lock ref"). The ref keeps the commit from gc.
  const ref = `refs/gate-base/${createHash('sha256').update(base).digest('hex')}`;
  await gitOk(repo, ['fetch', '--no-tags', '--quiet', remoteUrl(repo), `+refs/heads/${base}:${ref}`]);
  return gitOk(repo, ['rev-parse', `${ref}^{commit}`]);
}

/**
 * Pin the head commit into the mirror as refs/gate/<id>. The head branch must already be on
 * GitHub at headSha: the human pushes it, gh-gate only checks and fetches it.
 */
export async function pinRemoteHead(repo: string, id: string, head: string, headSha: string): Promise<void> {
  // Fetch straight into the request's own ref: a stale refs/remotes/origin/<prefix> left by a
  // deleted branch would otherwise block fetching <prefix>/<name> ("cannot lock ref").
  const ref = `refs/gate/${id}`;
  await gitOk(repo, ['fetch', '--no-tags', '--quiet', remoteUrl(repo), `+refs/heads/${head}:${ref}`]);
  const got = await gitOk(repo, ['rev-parse', `${ref}^{commit}`]);
  if (got !== headSha) {
    await git(repo, ['update-ref', '-d', ref]);
    throw new Error(`branch ${head} on GitHub moved while gh-gate was checking it; retry`);
  }
}

/**
 * History retention: remove the mirror refs that exist only for one request (refs/gate/<id> from
 * pinRemoteHead, refs/gate/<id>/<n> from importBundle and retainObjects). Shared refs (gate-base,
 * gate-remote, gate-pull, gate-fetch) and the mirror itself are kept, and no gc is run, so objects
 * another ref still names are untouched. A missing mirror has nothing to remove. Returns the count.
 */
export async function deleteRequestPins(repo: string, id: string): Promise<number> {
  if (!/^[0-9a-f]{12}$/.test(id)) throw new Error('invalid request id');
  if (!REPO_RE.test(repo)) throw new Error('invalid repository');
  if (!existsSync(join(mirrorPath(repo), 'HEAD'))) return 0;
  return withMirror(repo, async () => {
    const own = new RegExp(`^refs/gate/${id}(/\\d+)?$`);
    const refs = (await gitOk(repo, ['for-each-ref', '--format=%(refname)', `refs/gate/${id}`])).split('\n').filter((ref) => own.test(ref));
    for (const ref of refs) await gitOk(repo, ['update-ref', '-d', ref]);
    return refs.length;
  });
}

export async function countCommits(repo: string, baseSha: string, headSha: string): Promise<number> {
  return Number(await gitOk(repo, ['rev-list', '--count', `${baseSha}..${headSha}`]));
}

/** Git's well-known empty tree: the comparison base of a first commit with no parent. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Writes the empty tree into the mirror: `git diff` cannot read it from an object store that lacks it. */
export async function ensureEmptyTree(repo: string): Promise<string> {
  const sha = await gitOk(repo, ['hash-object', '-t', 'tree', '-w', '/dev/null']);
  if (sha !== EMPTY_TREE) throw new Error('unexpected empty tree hash');
  return sha;
}

/**
 * Commits oldest first. NUL-separated fields: git refuses NUL in names and messages.
 * A null baseSha lists every commit reachable from headSha (first push to an empty repository).
 */
export async function commitsBetween(repo: string, baseSha: string | null, headSha: string, exclude: string[] = []): Promise<CommitInfo[]> {
  if (exclude.some((sha) => !SHA_RE.test(sha))) throw new Error('invalid sha');
  if (baseSha !== null && !SHA_RE.test(baseSha)) throw new Error('invalid sha');
  // Do not silently shorten the reviewed history. The command's byte budget
  // still fails closed if the complete metadata cannot be retained.
  const range = baseSha === null ? [headSha] : [`${baseSha}..${headSha}`];
  const out = await gitOk(repo, ['log', '--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%aI%x00%B%x00', ...range, ...exclude.map((sha) => `^${sha}`)]);
  const fields = out.split('\0');
  const commits: CommitInfo[] = [];
  for (let i = 0; i + 6 < fields.length; i += 7) {
    const sha = fields[i].trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('unexpected git log output');
    const [author, email, name, committerEmail, date] = fields.slice(i + 1, i + 6);
    const msg = fields[i + 6].replace(/[ \t\r\n]+$/, '');
    const nl = msg.indexOf('\n');
    commits.push({
      sha,
      author,
      date,
      subject: nl < 0 ? msg : msg.slice(0, nl),
      body: nl < 0 ? '' : msg.slice(nl + 1).replace(/^[ \t\r\n]+/, ''),
      email,
      ...(name !== author || committerEmail !== email ? { committer: { name, email: committerEmail } } : {}),
    });
  }
  return commits.reverse();
}

/** Full diff, or truncated: true if it exceeds what the UI can show (approval is then blocked). */
export async function diffBetween(repo: string, baseSha: string, headSha: string): Promise<{ diff: string; truncated: boolean }> {
  const r = await readableDiff(repo, [`${baseSha}...${headSha}`], () => gitOk(repo, ['merge-base', baseSha, headSha]), headSha);
  if (r.code !== 0 && !r.truncated) throw new Error(`git diff failed: ${r.stderr.trim()}`);
  return { diff: r.truncated ? r.stdout : exactText(r.stdoutBytes), truncated: r.truncated };
}

/** The length of the UTF-8 character at byte i, or 0 when the bytes there are not one. */
function utf8Length(bytes: Buffer, i: number): number {
  const b = bytes[i];
  if (b < 0x80) return 1;
  if (b < 0xc2 || b > 0xf4) return 0;
  const next = bytes[i + 1];
  if ((next & 0xc0) !== 0x80) return 0;
  if (b < 0xe0) return 2;
  if ((bytes[i + 2] & 0xc0) !== 0x80) return 0;
  if (b < 0xf0) return (b === 0xe0 && next < 0xa0) || (b === 0xed && next > 0x9f) ? 0 : 3;
  return (bytes[i + 3] & 0xc0) !== 0x80 || (b === 0xf0 && next < 0x90) || (b === 0xf4 && next > 0x8f) ? 0 : 4;
}

/**
 * Bytes as text that keeps each byte that is not UTF-8 apart: byte XX becomes the half surrogate U+DCXX, which no
 * UTF-8 text can hold. The page marks it, so two lines that differ only in such a byte do not look the same. JSON
 * writes it as an escape, so it survives saving and sending.
 */
export function exactText(bytes: Buffer): string {
  if (isUtf8(bytes)) return bytes.toString('utf8');
  // Never more UTF-16 units than bytes. One pass, because the bytes in question can be every second one.
  const units = new Uint16Array(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i], length = utf8Length(bytes, i);
    if (length < 2) { units[n++] = length ? b : 0xdc00 + b; i++; continue; }
    const code = length === 2 ? (b & 0x1f) << 6 | bytes[i + 1] & 0x3f
      : length === 3 ? (b & 0x0f) << 12 | (bytes[i + 1] & 0x3f) << 6 | bytes[i + 2] & 0x3f
        : (b & 0x07) << 18 | (bytes[i + 1] & 0x3f) << 12 | (bytes[i + 2] & 0x3f) << 6 | bytes[i + 3] & 0x3f;
    if (code < 0x10000) units[n++] = code;
    else { units[n++] = 0xd800 + (code - 0x10000 >> 10); units[n++] = 0xdc00 + (code - 0x10000 & 0x3ff); }
    i += length;
  }
  return Buffer.from(units.buffer, 0, n * 2).toString('utf16le');
}

/** A larger file, or one with a larger share of bytes that are no text, stays "binary". */
export const MOSTLY_TEXT = Object.freeze({ bytes: 1024 * 1024, otherShare: 0.3 });
/** True for text that git calls binary, usually because of a NUL byte in it. */
export function mostlyText(bytes: Buffer): boolean {
  let other = 0;
  for (let i = 0; i < bytes.length;) {
    const length = utf8Length(bytes, i);
    // Tab, line feed, vertical tab, form feed, carriage return and escape are common in text.
    if (!length || bytes[i] < 0x09 || (bytes[i] > 0x0d && bytes[i] < 0x20 && bytes[i] !== 0x1b) || bytes[i] === 0x7f) other++;
    i += length || 1;
  }
  return other <= bytes.length * MOSTLY_TEXT.otherShare;
}

/** Of files that git calls binary, those that are text before and after, smallest first. */
async function textFiles(repo: string, files: Pick<ManifestFile, 'pathBytes' | 'oldSha' | 'newSha' | 'oldMode' | 'newMode'>[], scope: ObjectScope = {}): Promise<{ pathBytes: Buffer; bytes: number }[]> {
  const shas = (f: (typeof files)[number]) => [f.oldMode !== '160000' ? f.oldSha : null, f.newMode !== '160000' ? f.newSha : null].filter((sha) => sha !== null);
  const wanted = [...new Set(files.flatMap(shas))];
  if (!wanted.length) return [];
  const sizes = new Map<string, number>();
  const listed = await gitInput(repo, [...BYTE_EXACT, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], `${wanted.join('\n')}\n`, scope);
  if (listed.code !== 0) throw new Error(`git cat-file failed: ${listed.stderr.trim()}`);
  for (const line of listed.stdout.split('\n')) { const [sha, type, size] = line.split(' '); if (type === 'blob') sizes.set(sha, Number(size)); }
  const small = files.map((f) => ({ pathBytes: f.pathBytes, shas: shas(f), bytes: shas(f).reduce((sum, sha) => sum + (sizes.get(sha) ?? Infinity), 0) }))
    .filter((f) => f.shas.every((sha) => (sizes.get(sha) ?? Infinity) <= MOSTLY_TEXT.bytes)).sort((a, b) => a.bytes - b.bytes);
  const kept: typeof small = [];
  let total = 0;
  for (const f of small) { total += f.bytes; if (total > MAX_DIFF_BYTES) break; kept.push(f); }
  if (!kept.length) return [];
  const blobs = await blobHeads(repo, [...new Set(kept.flatMap((f) => f.shas))], MOSTLY_TEXT.bytes, undefined, scope);
  return kept.filter((f) => f.shas.every((sha) => mostlyText(blobs.get(sha)!.head)));
}

/** Git ignores a line of a gitattributes file that is longer. */
const ATTRIBUTE_LINE_BYTES = 2048;
/** A gitattributes line that makes git show exactly this file as text, or null when git would not read it. */
function textAttribute(f: ManifestFile): Buffer | null {
  // Attributes do not count for a symlink.
  if (f.oldMode === '120000' || f.newMode === '120000') return null;
  const pattern = Buffer.from(`/${f.pathBytes.toString('latin1').replace(/[*?[\]\\]/g, '\\$&')}`, 'latin1');
  const quoted = [...pattern].map((b) => (b === 0x22 || b === 0x5c ? `\\${String.fromCharCode(b)}` : b < 0x21 || b > 0x7e ? `\\${b.toString(8).padStart(3, '0')}` : String.fromCharCode(b))).join('');
  const line = `"${quoted}" diff\n`;
  return line.length < ATTRIBUTE_LINE_BYTES ? Buffer.from(line) : null;
}

/** Belongs to one diff that assertDiffComplete, or the check of a fork's diff, accepted. A higher number asks for all waiting reviews again. */
export const diffMark = (diff: string): string => `1:${createHash('sha256').update(diff).digest('hex')}`;

/** One line of git's own list of changed files (`git diff --raw`). `status` is one letter; a copy or rename has two paths. */
export interface RawChange { status: string; oldMode: string; newMode: string; oldSha: string; newSha: string; oldPath: Buffer; newPath: Buffer }
function rawChanges(bytes: Buffer): RawChange[] {
  const fields = nulFields(bytes), changes: RawChange[] = [];
  for (let i = 0; i < fields.length;) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])\d*$/.exec(fields[i++].toString('latin1')), two = m !== null && 'CR'.includes(m[5]);
    const oldPath = fields[i++], newPath = two ? fields[i++] : oldPath;
    if (!m || !oldPath?.length || !newPath?.length) throw new Error('unexpected git diff --raw output');
    changes.push({ status: m[5], oldMode: m[1], newMode: m[2], oldSha: m[3], newSha: m[4], oldPath, newPath });
  }
  return changes;
}
/** The same change in two lists. A path is in a list once, so no two changes of one list have the same key. */
const changeKey = (c: RawChange): string => [c.status, c.oldMode, c.newMode, c.oldSha, c.newSha, pathKey(c.oldPath), pathKey(c.newPath)].join(' ');

const DIFF_MISMATCH = 'the diff does not match the list of changed files that git reports, so gh-gate cannot show everything it changes; rename files with unusual names, or review the change on your own computer';
/**
 * Throws unless a diff, read as the page reads it, names exactly these changes in this order: paths, modes and blob
 * IDs, also of files whose content is not shown. The diff must have full IDs (--full-index). It does not rely on how
 * the diff was put together, so a part that got lost, doubled or swapped there is found here.
 */
export function assertDiffComplete(diff: string, changes: RawChange[]): void {
  const none = '0'.repeat(40);
  const expected = changes.flatMap((c) => {
    const paths = [displayPath(c.oldPath), displayPath(c.newPath)], [from, to] = paths;
    const added = ['added', to, to, null, c.newMode, none, c.newSha], deleted = ['deleted', from, from, c.oldMode, null, c.oldSha, none];
    // Git writes a change of type, such as a file that becomes a link, as a deletion and an addition.
    if (c.status === 'T') return [deleted, added];
    return [c.status === 'A' ? added : c.status === 'D' ? deleted : [c.status === 'R' ? 'renamed' : c.status === 'M' ? 'modified' : '?', from, to, c.oldMode, c.newMode, ...(c.oldSha === c.newSha ? [null, null] : [c.oldSha, c.newSha])]];
  });
  const shown = parseDiff(diff, { check: true }).map((f) => {
    const g = f.git!, both = g.mode ?? null;
    return [f.status, f.oldPath, f.newPath, f.status === 'added' ? null : g.oldMode ?? both, f.status === 'deleted' ? null : g.newMode ?? both, g.oldSha, g.newSha];
  });
  // A file that is only renamed has neither a mode nor IDs in the diff, and a change of mode alone no IDs.
  const same = (a: (string | null)[], b: (string | null)[]) => a.every((v, i) => v === b[i] || (a[0] === 'renamed' && a[5] === null && a[3] === a[4] && (i === 3 || i === 4) && b[i] === null));
  if (expected.length !== shown.length || !expected.every((file, i) => same(file, shown[i]))) throw new Error(DIFF_MISMATCH);
}

/**
 * The text of each change of a diff, by its place in git's own list, which has the same order. Never by the "diff --git"
 * line: two files can have the same one. Code begins with "+", "-" or a space, so it cannot hold such a line.
 */
function diffParts(diff: Buffer, changes: RawChange[]): Buffer[] {
  const starts: number[] = [], mark = Buffer.from('\ndiff --git ');
  if (diff.indexOf('diff --git ') === 0) starts.push(0);
  for (let at = diff.indexOf(mark); at >= 0; at = diff.indexOf(mark, at + 1)) starts.push(at + 1);
  let next = 0;
  const parts = changes.map((c) => { const start = starts[next]; next += c.status === 'T' ? 2 : 1; return diff.subarray(start, starts[next] ?? diff.length); });
  if (next !== starts.length || (starts.length ? starts[0] !== 0 : diff.length > 0)) throw new Error(DIFF_MISMATCH);
  return parts;
}

/**
 * `git diff` with renames, where files that are text but hold a NUL byte are shown as text: one such byte would
 * otherwise hide a whole script behind "binary". When their text makes the diff too large, the largest of them stay binary.
 */
async function readableDiff(repo: string, range: string[], oldSide: () => Promise<string>, newSide: string, scope: ObjectScope = {}) {
  /** The diff and git's own list of what it holds, both with the same settings. */
  const read = async (settings: string[], text: string[] = [], pathspecs: string[] = []) => {
    const run = (format: string[]) => git(repo, [...RENDER_FLAGS, ...settings, 'diff', ...format, '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', ...text, ...range, '--', ...pathspecs], { maxStdout: MAX_DIFF_BYTES, ...scope });
    const patch = await run(['--full-index']);
    if (patch.code !== 0 || patch.truncated) return { patch, changes: [] };
    const raw = await run(['--raw', '-z', '--no-abbrev']);
    if (raw.code !== 0 || raw.truncated) throw new Error(`git diff failed: ${raw.stderr.trim() || 'the list of changed files is too long'}`);
    return { patch, changes: rawChanges(raw.stdoutBytes) };
  };
  const { patch: plain, changes } = await read([]);
  if (plain.code !== 0 || plain.truncated) return plain;
  assertDiffComplete(exactText(plain.stdoutBytes), changes);
  // A line of code starts with "+", "-" or a space, so only git itself can write this line.
  if (!/^Binary files /m.test(plain.stdoutBytes.toString('latin1'))) return plain;
  const files = await changeManifest(repo, await oldSide(), newSide, CHANGE_MANIFEST_LIMITS, scope);
  const text = files ? files.filter((f) => f.asText).sort((a, b) => a.asText! - b.asText!) : [];
  if (!text.length) return plain;
  await mkdir(paths.tmp, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(paths.tmp, `${MERGE_PREVIEW_PREFIX}${process.pid}-`));
  /** The diff with these files as text, or null when it is too large. */
  const withText = async (shown: ManifestFile[]) => {
    const file = join(dir, 'attributes'), lines = shown.map((f) => ({ f, line: textAttribute(f) }));
    await writeFile(file, Buffer.concat(lines.flatMap(({ line }) => line ?? [])), { mode: 0o600 });
    const { patch: full, changes } = await read(['-c', `core.attributesFile=${file}`]);
    if (full.code !== 0 || full.truncated) return null;
    const rest = lines.filter(({ line, f }) => !line && isUtf8(f.pathBytes)).map(({ f }) => f);
    // What an attribute cannot name is read on its own and put in the place that git's list gives the same change.
    const own = new Map<string, Buffer>();
    for (let i = 0; i < rest.length; i += 50) {
      const part = await read([], ['--text'], rest.slice(i, i + 50).map((f) => `:(glob)${exactPathspec(f.pathBytes)}`));
      if (part.patch.code !== 0 || part.patch.truncated) return null;
      diffParts(part.patch.stdoutBytes, part.changes).forEach((bytes, at) => own.set(changeKey(part.changes[at]), bytes));
    }
    const stdoutBytes = own.size ? Buffer.concat(diffParts(full.stdoutBytes, changes).map((bytes, at) => own.get(changeKey(changes[at])) ?? bytes)) : full.stdoutBytes;
    if (stdoutBytes.length > MAX_DIFF_BYTES) return null;
    assertDiffComplete(exactText(stdoutBytes), changes);
    return { ...full, stdoutBytes, stdout: stdoutBytes.toString('utf8') };
  };
  try {
    let best = await withText(text);
    if (best) return best;
    // As many of the smallest files as fit.
    for (let fits = 0, over = text.length, tries = 0; over - fits > 1 && tries < 8; tries++) {
      const middle = fits + over >> 1, next = await withText(text.slice(0, middle));
      if (next) { best = next; fits = middle; } else over = middle;
    }
    return best ?? plain;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Scratch directories of merge previews and readableDiff: <prefix><daemon pid>-<random>. */
const MERGE_PREVIEW_PREFIX = 'merge-preview-';

/**
 * Remove merge preview scratch directories that a crashed or killed daemon left behind. A
 * directory is in use only while its owning process runs, so this one's and any other live
 * process's are kept; names without a pid come from a daemon version before this one and are
 * removed (the daemon calls this at startup, before it prepares anything). Returns the count.
 */
export async function sweepMergePreviews(): Promise<number> {
  let entries: import('node:fs').Dirent[];
  try { entries = await readdir(paths.tmp, { withFileTypes: true }); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw e; }
  const alive = (pid: number) => {
    if (pid === process.pid) return true;
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
  };
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(MERGE_PREVIEW_PREFIX)) continue;
    const owner = /^(\d+)-[^-]+$/.exec(entry.name.slice(MERGE_PREVIEW_PREFIX.length));
    if (owner && Number(owner[1]) > 0 && alive(Number(owner[1]))) continue;
    await rm(join(paths.tmp, entry.name), { recursive: true, force: true });
    removed++;
  }
  return removed;
}

/** A lock changed this recently may belong to a git process that outlived the daemon that started it. */
export const YOUNG_LOCK_MS = 10_000;

/**
 * Remove the lock files that a killed git left in the mirrors: git refuses to update a ref while its lock exists, so
 * one left on a shared base branch would block every request on it. Call it before any git work, with the data folder
 * locked. A ref name cannot end in ".lock". Young locks stay; `later` removes those that are still the same file and
 * unchanged, so call it after YOUNG_LOCK_MS. It cannot remove a lock of this daemon's own git, which is another file.
 */
export async function sweepMirrorLocks(): Promise<{ removed: number; young: number; later: () => Promise<number> }> {
  const now = Date.now(), young: { path: string; ino: number; mtimeMs: number }[] = [];
  let removed = 0;
  const entriesOf = async (dir: string) => { try { return await readdir(dir, { withFileTypes: true }); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; } };
  // `within` is the path inside the mirror. Of the objects, only two folders hold locks; the others can hold very many files.
  const walk = async (mirror: string, within: string[]): Promise<void> => {
    for (const entry of await entriesOf(join(mirror, ...within))) {
      const here = [...within, entry.name], path = join(mirror, ...here), name = here.join('/');
      if (entry.isDirectory()) { if (name !== 'lfs/objects' && (within.join('/') !== 'objects' || ['info', 'pack'].includes(entry.name))) await walk(mirror, here); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.lock')) continue;
      const found = await lstat(path).catch(() => null);
      if (!found) continue;
      if (now - found.mtimeMs < YOUNG_LOCK_MS) { young.push({ path, ino: found.ino, mtimeMs: found.mtimeMs }); continue; }
      await rm(path, { force: true }); removed++;
    }
  };
  for (const root of [paths.mirrors, paths.publicMirrors]) for (const owner of await entriesOf(root)) if (owner.isDirectory()) {
    for (const mirror of await entriesOf(join(root, owner.name))) if (mirror.isDirectory()) await walk(join(root, owner.name, mirror.name), []);
  }
  return { removed, young: young.length, later: async () => {
    let count = 0;
    for (const lock of young) {
      const found = await lstat(lock.path).catch(() => null);
      if (found?.ino === lock.ino && found.mtimeMs === lock.mtimeMs) { await rm(lock.path, { force: true }); count++; }
    }
    return count;
  } };
}

export type SimulatedMerge = { tree: string; diff?: { diff: string; truncated: boolean } } | { conflicts: string[] } | null;

/**
 * Simulate GitHub's merge-method merges of a stack in order with git's ort merge: heads[0] is
 * merged into baseSha, each later head into the previous result. Each merge result becomes a
 * synthetic merge commit (parents: previous result, head) so the next layer is merged with real
 * merge bases (criss-cross included). Returns each layer's result tree and, with diffs, the tree
 * diff its merge makes; a conflict returns the conflicted paths, and layers above it are null.
 * Trees and synthetic commits are written to a scratch object directory that is deleted before
 * returning, so nothing new persists in the mirror (an agent bundle cannot name a preview commit).
 * Needs git 2.38+.
 */
export async function simulateMerges(repo: string, baseSha: string, heads: string[], opts: { diffs?: boolean } = {}): Promise<SimulatedMerge[]> {
  if (!SHA_RE.test(baseSha) || !heads.length || heads.some((sha) => !SHA_RE.test(sha))) throw new Error('invalid sha');
  await mkdir(paths.tmp, { recursive: true, mode: 0o700 });
  const objects = await mkdtemp(join(paths.tmp, `${MERGE_PREVIEW_PREFIX}${process.pid}-`));
  try {
    const results: SimulatedMerge[] = [];
    let onto: { tree: string; commit: string } | null = { tree: await gitOk(repo, ['rev-parse', `${baseSha}^{tree}`], { objects }), commit: baseSha };
    for (const head of heads) {
      if (!onto) { results.push(null); continue; }
      const r = await git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', onto.commit, head], { objects });
      const fields = r.stdout.split('\0');
      if (r.truncated || (r.code !== 0 && r.code !== 1) || !SHA_RE.test(fields[0] ?? '')) {
        const old = /usage: git merge-tree|unknown option|write-tree/.test(r.stderr) ? ' (stack merge previews need git 2.38 or newer)' : '';
        throw new Error(`git merge-tree failed${old}: ${r.stderr.trim().slice(0, 2000)}`);
      }
      if (r.code === 1) { results.push({ conflicts: [...new Set(fields.slice(1).filter(Boolean))] }); onto = null; continue; }
      const tree = fields[0];
      const diff = opts.diffs ? await directDiff(repo, onto.tree, tree, { objects }) : undefined;
      const commit = await gitOk(repo, ['-c', 'user.name=gh-gate', '-c', 'user.email=gh-gate@localhost', 'commit-tree', tree, '-p', onto.commit, '-p', head, '-m', 'gh-gate merge preview'], { objects });
      if (!SHA_RE.test(commit)) throw new Error('git commit-tree returned an invalid sha');
      results.push(diff ? { tree, diff } : { tree });
      onto = { tree, commit };
    }
    return results;
  } finally { await rm(objects, { recursive: true, force: true }); }
}

/** Current sha of the head branch on the remote, or null if it does not exist. */
export async function remoteBranchSha(repo: string, head: string): Promise<string | null> {
  // ls-remote patterns match by name suffix (refs/heads/x/refs/heads/<head> matches too),
  // so keep only the exact ref.
  const ref = `refs/heads/${head}`;
  const ls = await gitOk(repo, ['ls-remote', '--heads', remoteUrl(repo), ref]);
  const line = ls.split('\n').map((l) => l.split('\t')).find(([, name]) => name === ref);
  return line?.[0] || null;
}


export const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
export function safePublicationRef(ref: string): boolean {
  return /^(refs\/heads\/|refs\/tags\/)/.test(ref) && isSafeBranch(ref.replace(/^refs\/(heads|tags)\//, ''));
}

/** Data-only handoff. Never follow an agent path or fetch from its working copy. */
export async function importBundle(repo: string, id: string, encoded: unknown, refs: { ref: string; sha: string }[], prerequisite?: string): Promise<void> {
  if (typeof encoded !== 'string' || encoded.length > Math.ceil(MAX_BUNDLE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('invalid bundle (maximum 32 MiB)');
  if (!/^[0-9a-f]{12}$/.test(id) || refs.length < 1 || refs.length > 20 || refs.some((r) => !safePublicationRef(r.ref) || typeof r.sha !== 'string' || !SHA_RE.test(r.sha))) throw new Error('invalid bundle refs');
  if (prerequisite !== undefined && (typeof prerequisite !== 'string' || !SHA_RE.test(prerequisite))) throw new Error('invalid bundle prerequisite');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > MAX_BUNDLE_BYTES || bytes.toString('base64') !== encoded) throw new Error('invalid bundle encoding');
  await mkdir(paths.tmp, { recursive: true, mode: 0o700 });
  const file = join(paths.tmp, `${id}.bundle`);
  await writeFile(file, bytes, { mode: 0o600 });
  try {
    await ensureMirror(repo);
    if (prerequisite !== undefined) {
      await gitOk(repo, ['fetch', '--no-tags', '--quiet', remoteUrl(repo), prerequisite]);
    }
    await gitOk(repo, ['bundle', 'verify', file]);
    const listed = (await gitOk(repo, ['bundle', 'list-heads', file])).split('\n');
    if (listed.length !== refs.length || refs.some((r) => !listed.includes(`${r.sha} ${r.ref}`))) throw new Error('bundle refs do not match the submitted commits');
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i];
      const pin = `refs/gate/${id}/${i}`;
      await gitOk(repo, ['-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', '--quiet', file, `${r.ref}:${pin}`]);
      const sha = await gitOk(repo, ['rev-parse', `${pin}^{object}`]);
      if (sha !== r.sha) throw new Error('bundle imported a different object');
      await gitOk(repo, ['rev-parse', `${pin}^{commit}`]); // tags must ultimately refer to a commit
    }
  } finally { await rm(file, { force: true }); }
}

/** Names of every branch on the remote. An empty array means the repository has no branches yet. */
export async function remoteBranchNames(repo: string): Promise<string[]> {
  // A network or auth failure throws: only a successful, empty listing means "no branches".
  const ls = await gitOk(repo, ['ls-remote', '--heads', remoteUrl(repo)]);
  return ls.split('\n').filter(Boolean).map((l) => l.split('\t')[1] ?? '');
}

export async function remoteRefSha(repo: string, ref: string): Promise<string | null> {
  if (!safePublicationRef(ref)) throw new Error('invalid remote ref');
  const ls = await gitOk(repo, ['ls-remote', '--refs', remoteUrl(repo), ref]);
  return ls.split('\n').map((l) => l.split('\t')).find(([, name]) => name === ref)?.[0] ?? null;
}

export async function fetchRef(repo: string, ref: string, expected: string): Promise<string> {
  if (!safePublicationRef(ref) || !SHA_RE.test(expected)) throw new Error('invalid ref or sha');
  const pin = `refs/gate-remote/${createHash('sha256').update(ref).digest('hex')}`;
  await gitOk(repo, ['fetch', '--no-tags', '--quiet', remoteUrl(repo), `+${ref}:${pin}`]);
  if (await gitOk(repo, ['rev-parse', pin]) !== expected) throw new Error('remote moved during preparation; refresh and review again');
  return gitOk(repo, ['rev-parse', `${pin}^{commit}`]);
}

/**
 * GitHub's pulls API keeps base.sha at the base tip of the PR's last head update, so the
 * live base branch is often ahead of it on an idle PR. Accept that, but refuse a base branch
 * that no longer contains the reported commit (force-pushed or rewritten).
 */
export async function fetchPullBase(repo: string, branch: string, expected: string): Promise<string> {
  await fetchPullBaseTip(repo, branch, expected);
  return peelCommit(repo, expected);
}

/** Same check as fetchPullBase, but returns the live base tip so callers can pin what will be merged into. */
export async function fetchPullBaseTip(repo: string, branch: string, expected: string): Promise<string> {
  const ref = `refs/heads/${branch}`;
  if (!safePublicationRef(ref) || !SHA_RE.test(expected)) throw new Error('invalid ref or sha');
  const pin = `refs/gate-remote/${createHash('sha256').update(ref).digest('hex')}`;
  await gitOk(repo, ['fetch', '--no-tags', '--quiet', remoteUrl(repo), `+${ref}:${pin}`]);
  const tip = await gitOk(repo, ['rev-parse', `${pin}^{commit}`]);
  const known = (await git(repo, ['cat-file', '-e', `${expected}^{commit}`])).code === 0;
  if (tip !== expected && (!known || !await isAncestor(repo, expected, tip))) throw new Error(`base branch ${branch} no longer contains the PR base commit; refresh and review again`);
  return tip;
}

/**
 * Stack merge preparation and review read a few branch tips while holding the mirror lock and
 * while the human waits; a stalled fetch fails closed after this instead of the 10-minute default.
 */
export const PREPARE_FETCH_TIMEOUT_MS = 2 * 60_000;
/** The first fetch into an empty mirror transfers the whole history: keep run()'s 10-minute default. */
export const INITIAL_FETCH_TIMEOUT_MS = 10 * 60_000;
const remotePin = (ref: string) => `refs/gate-remote/${createHash('sha256').update(ref).digest('hex')}`;

/**
 * Deadline for a stack merge fetch: short only once the mirror already holds the base branch's
 * pin (an earlier fetch brought its history, so this one is incremental), long otherwise.
 */
export async function stackFetchTimeout(repo: string, branch: string): Promise<number> {
  const pinned = (await git(repo, ['rev-parse', '--verify', '--quiet', `${remotePin(`refs/heads/${branch}`)}^{commit}`])).code === 0;
  return pinned ? stackFetchDeadlines.short : stackFetchDeadlines.initial;
}
/** The deadlines stackFetchTimeout chooses from (tests shorten them). */
export const stackFetchDeadlines = { short: PREPARE_FETCH_TIMEOUT_MS, initial: INITIAL_FETCH_TIMEOUT_MS };

/**
 * One fetch for a stack merge's base branch and every layer head, each into its flat pin.
 * Every head must be exactly its expected commit. With base.exact the base tip must be exactly
 * base.sha (review of a pinned request); otherwise base.sha is GitHub's reported base commit,
 * which the live tip must equal or contain (as fetchPullBaseTip). Returns the live base tip.
 */
export async function fetchStackMergeRefs(repo: string, base: { branch: string; sha: string; exact?: boolean }, heads: { ref: string; sha: string }[], timeoutMs?: number): Promise<string> {
  const baseRef = `refs/heads/${base.branch}`;
  const refs = [{ ref: baseRef, sha: base.sha }, ...heads];
  if (refs.some((r) => !safePublicationRef(r.ref) || !SHA_RE.test(r.sha)) || heads.some((h) => h.ref === baseRef)) throw new Error('invalid ref or sha');
  const pin = remotePin;
  const args = ['fetch', '--no-tags', '--quiet', remoteUrl(repo), ...[...new Set(refs.map((r) => r.ref))].map((ref) => `+${ref}:${pin(ref)}`)];
  if (timeoutMs !== undefined) await gitOk(repo, args, { timeoutMs });
  else {
    const chosen = await stackFetchTimeout(repo, base.branch);
    // A killed fetch keeps nothing, so a large incremental fetch that outlives the short deadline
    // would time out again on every attempt: retry it once with the long one, on timeout only.
    const first = await run('git', [...mirrorArgs(repo), ...args], { env: gitEnv(), timeoutMs: chosen });
    const timedOut = first.code !== 0 && first.stderr.includes(`[killed after ${chosen} ms]`);
    if (timedOut && chosen < stackFetchDeadlines.initial) await gitOk(repo, args, { timeoutMs: stackFetchDeadlines.initial });
    else if (first.code !== 0 || first.truncated) throw new Error(`git failed (${first.code}): ${first.stderr.trim() || first.stdout.trim()}`);
  }
  for (const head of heads) {
    if (await gitOk(repo, ['rev-parse', pin(head.ref)]) !== head.sha) throw new Error('remote moved during preparation; refresh and review again');
    await gitOk(repo, ['rev-parse', `${pin(head.ref)}^{commit}`]);
  }
  const tip = await gitOk(repo, ['rev-parse', `${pin(baseRef)}^{commit}`]);
  if (base.exact) {
    if (tip !== base.sha) throw new Error('remote moved during preparation; refresh and review again');
    return tip;
  }
  const known = (await git(repo, ['cat-file', '-e', `${base.sha}^{commit}`])).code === 0;
  if (tip !== base.sha && (!known || !await isAncestor(repo, base.sha, tip))) throw new Error(`base branch ${base.branch} no longer contains the PR base commit; refresh and review again`);
  return tip;
}

export async function isAncestor(repo: string, oldSha: string, newSha: string): Promise<boolean> {
  const result = await git(repo, ['merge-base', '--is-ancestor', oldSha, newSha]);
  if (result.code > 1) throw new Error(result.stderr);
  return result.code === 0;
}
export async function peelCommit(repo: string, sha: string): Promise<string> { return gitOk(repo, ['rev-parse', `${sha}^{commit}`]); }

/** Bytes of one tag object the review page can show; a larger one is refused. */
const MAX_TAG_BYTES = 256 * 1024;
/**
 * The tag objects a tag push publishes, outermost first (a tag can point at another tag). Empty for a
 * lightweight tag. `inexact`: the text has bytes that are not UTF-8, so it is not shown exactly.
 */
export async function tagObjects(repo: string, sha: string): Promise<{ sha: string; text: string; inexact?: true }[]> {
  const tags: { sha: string; text: string; inexact?: true }[] = [];
  for (let next = sha; await gitOk(repo, ['cat-file', '-t', next]) === 'tag';) {
    if (tags.length >= 5) throw new Error('the tag points at too many other tags to review');
    const r = await git(repo, ['cat-file', 'tag', next], { maxStdout: MAX_TAG_BYTES });
    if (r.truncated) throw new Error('the tag message is too large to review (at most 256 KiB)');
    if (r.code !== 0) throw new Error(`could not read the tag: ${r.stderr.trim()}`);
    tags.push({ sha: next, text: r.stdout, ...(Buffer.from(r.stdout).equals(r.stdoutBytes) ? {} : { inexact: true as const }) });
    const target = /^object ([0-9a-f]{40})\n/.exec(r.stdout)?.[1];
    if (!target) throw new Error('could not read what the tag points at');
    next = target;
  }
  return tags;
}

/** Recovery reuses verified daemon-owned objects, never an agent path or new local commit. */
export async function retainObjects(repo: string, id: string, refs: { ref: string; sha: string }[]): Promise<void> {
  if (!/^[0-9a-f]{12}$/.test(id) || refs.length < 1 || refs.length > 20 || refs.some((r) => !safePublicationRef(r.ref) || !SHA_RE.test(r.sha))) throw new Error('invalid retained refs');
  for (const [index, ref] of refs.entries()) {
    await gitOk(repo, ['rev-parse', `${ref.sha}^{commit}`]);
    await gitOk(repo, ['update-ref', `refs/gate/${id}/${index}`, ref.sha, '']);
  }
}
export async function directDiff(repo: string, oldSha: string, newSha: string, scope: ObjectScope = {}): Promise<{ diff: string; truncated: boolean }> {
  const r = await readableDiff(repo, [oldSha, newSha], async () => oldSha, newSha, scope);
  if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim()}`);
  return { diff: r.truncated ? r.stdout : exactText(r.stdoutBytes), truncated: r.truncated };
}

/** Bytes of rendered diff a push comparison may carry; the files that do not fit are listed unrendered. */
export const DIFF_RENDER_BYTES = MAX_DIFF_BYTES;
/** A change whose manifest exceeds either limit is refused outright instead of being listed. */
export const CHANGE_MANIFEST_LIMITS = Object.freeze({ files: 20000, bytes: 4 * 1024 * 1024 });
const ZERO_SHA = /^0+$/;

/**
 * Git flags that make path handling byte-exact on every platform: no NFC conversion of names
 * (macOS), no quoting of high bytes, no case folding of pathspecs.
 */
const BYTE_EXACT = ['-c', 'core.precomposeunicode=false', '-c', 'core.quotepath=false', '-c', 'core.ignorecase=false'];
/**
 * Flags for rendering one file's patch: as BYTE_EXACT, but names with bytes >= 0x80 are octal-quoted
 * in the header, so every header is ASCII and the UI can show each byte (quoteGitPath matches it).
 */
const RENDER_FLAGS = ['-c', 'core.precomposeunicode=false', '-c', 'core.quotepath=true', '-c', 'core.ignorecase=false'];

export interface ManifestFile {
  /** Display form only (see displayPath). Never passed to git: it may not be the path bytes. */
  path: string;
  /** The path exactly as the tree stores it. Every git call that names this file uses these bytes. */
  pathBytes: Buffer;
  status: 'A' | 'M' | 'D' | 'T';
  oldMode: string;
  newMode: string;
  oldSha: string | null;
  newSha: string | null;
  /** Size in bytes of the new blob; 0 for a deletion, null when the new object is not a blob. */
  size: number | null;
  /** False for a file that git calls binary but that is shown as text (asText). */
  binary: boolean;
  asText?: number;
}

/** Plain git with stdin; output is bounded by maxStdout (null keeps everything). */
async function gitInput(repo: string, args: string[], input: string, opts: { maxStdout?: number | null } & ObjectScope = {}) {
  return run('git', [...mirrorArgs(repo), ...args], { env: scopedEnv(repo, opts), input, maxStdout: opts.maxStdout === undefined ? null : opts.maxStdout });
}

/** NUL-separated fields of raw bytes (git's -z output); an empty final field is not reported. */
function nulFields(bytes: Buffer): Buffer[] {
  const fields: Buffer[] = [];
  for (let pos = 0; pos < bytes.length;) {
    let end = bytes.indexOf(0, pos);
    if (end < 0) end = bytes.length;
    fields.push(bytes.subarray(pos, end));
    pos = end + 1;
  }
  return fields;
}

/** Key for a path's exact bytes (the display string is not unique across invalid names). */
export const pathKey = (pathBytes: Buffer): string => pathBytes.toString('hex');

/**
 * Complete per-path manifest of a change (no rename detection). Returns null when the manifest
 * itself exceeds the limits, so the caller keeps refusing that change.
 */
export async function changeManifest(repo: string, oldSha: string, newSha: string, limits: { files: number; bytes: number } = CHANGE_MANIFEST_LIMITS, scope: ObjectScope = {}): Promise<ManifestFile[] | null> {
  const raw = await git(repo, [...BYTE_EXACT, 'diff', '--raw', '-z', '--no-renames', '--no-abbrev', oldSha, newSha, '--'], { maxStdout: limits.bytes, ...scope });
  if (raw.truncated) return null;
  if (raw.code !== 0) throw new Error(`git diff failed: ${raw.stderr.trim()}`);
  // Same textconv and external-diff settings as rendering; numstat keys are the raw path bytes.
  const numstat = await git(repo, [...BYTE_EXACT, 'diff', '--numstat', '-z', '--no-renames', '--no-textconv', '--no-ext-diff', oldSha, newSha, '--'], { maxStdout: limits.bytes, ...scope });
  if (numstat.truncated) return null;
  if (numstat.code !== 0) throw new Error(`git diff failed: ${numstat.stderr.trim()}`);
  // Without renames each numstat record is "added<TAB>deleted<TAB>path"; binary files show "-".
  // A type change can yield two records for one path: a binary flag from either one counts.
  const binary = new Map<string, boolean>();
  for (const record of nulFields(numstat.stdoutBytes)) {
    const first = record.indexOf(0x09), second = first < 0 ? -1 : record.indexOf(0x09, first + 1);
    if (second < 0) continue;
    const key = pathKey(record.subarray(second + 1));
    const isBinary = record.subarray(0, first).toString('latin1') === '-';
    binary.set(key, (binary.get(key) ?? false) || isBinary);
  }
  const tokens = nulFields(raw.stdoutBytes);
  if (tokens.length % 2) throw new Error('unexpected git diff --raw output');
  const files: Omit<ManifestFile, 'size'>[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < tokens.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([ADMT])$/.exec(tokens[i].toString('latin1'));
    if (!m) throw new Error('unexpected git diff --raw output');
    const pathBytes = Buffer.from(tokens[i + 1]);
    const key = pathKey(pathBytes);
    if (seen.has(key)) throw new Error('git diff --raw listed a path twice');
    seen.add(key);
    if (files.length >= limits.files) return null;
    files.push({
      path: displayPath(pathBytes), pathBytes, status: m[5] as ManifestFile['status'], oldMode: m[1], newMode: m[2],
      oldSha: ZERO_SHA.test(m[3]) ? null : m[3], newSha: ZERO_SHA.test(m[4]) ? null : m[4],
      binary: binary.get(key) ?? false,
    });
  }
  const sizes = new Map<string, number | null>();
  const lookup = [...new Set(files.flatMap((f) => f.newSha ? [f.newSha] : []))];
  if (lookup.length) {
    const out = await gitInput(repo, [...BYTE_EXACT, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], lookup.join('\n') + '\n', scope);
    if (out.code !== 0) throw new Error(`git cat-file failed: ${out.stderr.trim()}`);
    for (const line of out.stdout.split('\n')) {
      const [sha, type, size] = line.split(' ');
      if (sha) sizes.set(sha, type === 'blob' ? Number(size) : null);
    }
  }
  const text = new Map((await textFiles(repo, files.filter((f) => f.binary), scope)).map((f) => [pathKey(f.pathBytes), f.bytes]));
  return files.map((f) => ({ ...f, ...(text.has(pathKey(f.pathBytes)) ? { binary: false, asText: text.get(pathKey(f.pathBytes))! } : {}), size: f.status === 'D' ? 0 : f.newSha ? sizes.get(f.newSha) ?? null : null }));
}

/** What passingChanges reads and lists at most. Past a limit the result says that it is incomplete. */
export const PASSING_LIMITS = Object.freeze<{ commits: number; bytes: number; files: number }>({ commits: 5000, bytes: 16 * 1024 * 1024, files: 100 });

/**
 * The paths that single commits of a push touch and the diff from oldSha to newSha does not contain:
 * those commits become public with the push, so the page has to name them. `known` are commits GitHub
 * already has. A path whose touched content is the one GitHub has at oldSha adds nothing and is left out.
 */
export async function passingChanges(repo: string, oldSha: string, newSha: string, known: string[], limits: { commits: number; bytes: number; files: number } = PASSING_LIMITS): Promise<PassingChanges | undefined> {
  if ([oldSha, newSha, ...known].some((sha) => !SHA_RE.test(sha))) throw new Error('invalid sha');
  const range = [newSha, ...[...new Set(oldSha === EMPTY_TREE ? known : [oldSha, ...known])].map((sha) => `^${sha}`)];
  const commits = (await gitOk(repo, ['rev-list', `--max-count=${limits.commits + 1}`, ...range])).split('\n').filter(Boolean);
  if (!commits.length) return undefined;
  let incomplete = commits.length > limits.commits;
  // -c: a merge lists the files whose result is in none of its parents.
  const raw = await gitInput(repo, [...BYTE_EXACT, 'diff-tree', '--stdin', '--root', '-r', '-c', '--raw', '-z', '--no-renames', '--no-abbrev', '--ignore-submodules=none'], commits.slice(0, limits.commits).join('\n') + '\n', { maxStdout: limits.bytes });
  if (raw.code !== 0 && !raw.truncated) throw new Error(`git diff-tree failed: ${raw.stderr.trim()}`);
  const net = await git(repo, [...BYTE_EXACT, 'diff-tree', '-r', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', oldSha, newSha], { maxStdout: limits.bytes });
  if (net.code !== 0 && !net.truncated) throw new Error(`git diff-tree failed: ${net.stderr.trim()}`);
  const all: PassingChanges = { files: [], more: 0, incomplete: true };
  // Without the complete net diff nothing can be told apart from what the page shows.
  if (net.truncated) return all;
  const shown = new Set(nulFields(net.stdoutBytes).map(pathKey));
  const touched = new Map<string, { pathBytes: Buffer; states: { sha: string; state: string | null }[] }>();
  const tokens = nulFields(raw.stdoutBytes);
  if (raw.truncated) { incomplete = true; tokens.pop(); } // the last field can be cut
  let sha = '';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i].toString('latin1');
    if (SHA_RE.test(token)) { sha = token; continue; }
    // ":<old mode> <new mode> <old blob> <new blob> <status>"; a merge has one colon, mode and blob per parent.
    const parts = /^:+((?:\d{6} )+)((?:[0-9a-f]{40} )+)[A-Z]+$/.exec(token);
    if (!parts || !sha) throw new Error('unexpected git diff-tree output');
    const pathBytes = tokens[++i];
    if (!pathBytes) { if (raw.truncated) break; throw new Error('unexpected git diff-tree output'); }
    const key = pathKey(pathBytes);
    if (shown.has(key)) continue;
    const mode = parts[1].trim().split(' ').at(-1)!, blob = parts[2].trim().split(' ').at(-1)!;
    const entry = touched.get(key) ?? { pathBytes: Buffer.from(pathBytes), states: [] };
    entry.states.push({ sha, state: ZERO_SHA.test(blob) ? null : `${mode} ${blob}` });
    touched.set(key, entry);
  }
  if (touched.size) {
    // What each path is at the end, which is also what it is at oldSha.
    const end = new Map<string, string>();
    const tree = await git(repo, [...BYTE_EXACT, 'ls-tree', '-r', '-z', '--full-tree', newSha], { maxStdout: 4 * limits.bytes });
    if (tree.truncated) return all;
    if (tree.code !== 0) throw new Error(`git ls-tree failed: ${tree.stderr.trim()}`);
    for (const line of nulFields(tree.stdoutBytes)) {
      const tab = line.indexOf(0x09), key = pathKey(line.subarray(tab + 1));
      if (touched.has(key)) { const [mode, , blob] = line.subarray(0, tab).toString('latin1').split(' '); end.set(key, `${mode} ${blob}`); }
    }
    for (const key of [...touched.keys()].sort()) {
      const { pathBytes, states } = touched.get(key)!, last = end.get(key) ?? null;
      const other = states.filter((s) => s.state !== last);
      if (!other.length) continue;
      if (all.files.length >= limits.files) { all.more++; continue; }
      const kept = other.filter((s) => s.state !== null);
      const kind = last === null ? 'removed' : kept.length ? 'reverted' : 'restored';
      all.files.push({ path: displayPath(pathBytes), kind, commits: (kept.length ? kept : other).map((s) => s.sha).reverse() });
    }
  }
  return all.files.length || incomplete ? { ...all, incomplete } : undefined;
}

/**
 * Rendered diff of the manifest files in path order. Each file is rendered whole or not at all:
 * a file whose diff overflows the remaining budget is skipped (the caller lists it as unrendered).
 * Files that cannot fit are skipped without running git; `onSpawn` is called once per git run.
 */
export async function renderWithinBudget(repo: string, oldSha: string, newSha: string, files: ManifestFile[], budget: number, onSpawn?: () => void): Promise<{ diff: string; rendered: Set<string> }> {
  const chunks: Buffer[] = [], rendered = new Set<string>();
  let used = 0;
  for (const f of files) {
    const left = budget - used;
    if (left <= 0) break;
    // An added text file's diff carries every line of its new blob, so a blob larger than the
    // remaining budget cannot fit. Binary and modified files may render small, so they still run git.
    if (f.status === 'A' && !f.binary && f.size !== null && f.size > left) continue;
    onSpawn?.();
    // Pathspec is a glob that matches these bytes (exactPathspec); --src/--dst-prefix pin the header form.
    const r = await git(repo, [...RENDER_FLAGS, 'diff', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', ...(f.asText ? ['--text'] : []), '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', oldSha, newSha, '--', `:(glob)${exactPathspec(f.pathBytes)}`], { maxStdout: left, stopAtMaxStdout: true });
    if (r.truncated) continue;
    if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim()}`);
    // Git exits 0 with no output when a pathspec matches nothing, and a glob can match other paths
    // too. Only a patch whose one header names this file is rendered; anything else stays unrendered.
    if (!isExactPatch(r.stdoutBytes, f.pathBytes)) continue;
    chunks.push(r.stdoutBytes);
    used += r.stdoutBytes.length;
    rendered.add(pathKey(f.pathBytes));
  }
  const diff = exactText(Buffer.concat(chunks)), none = '0'.repeat(40);
  assertDiffComplete(diff, files.filter((f) => rendered.has(pathKey(f.pathBytes))).map((f) => ({ ...f, oldSha: f.oldSha ?? none, newSha: f.newSha ?? none, oldPath: f.pathBytes, newPath: f.pathBytes })));
  return { diff, rendered };
}

// ignoreBOM keeps a leading U+FEFF in the name: without it the decoder drops the BOM and the name loses a byte.
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** The UTF-8 character starting at byte i (length 1-4), or null if the bytes there are not one. */
function utf8CharAt(bytes: Buffer, i: number): { ch: string; length: number } | null {
  for (let length = 1; length <= 4 && i + length <= bytes.length; length++) {
    try { return { ch: STRICT_UTF8.decode(bytes.subarray(i, i + length)), length }; } catch {}
  }
  return null;
}

/**
 * A readable name for the UI that shows every byte: valid characters as they are, a backslash as
 * \\, and each control or invalid byte as \xHH. Injective, so two different paths never share it.
 */
export function displayPath(name: Buffer): string {
  let out = '';
  for (let i = 0; i < name.length;) {
    const c = utf8CharAt(name, i);
    if (c && c.ch !== '\\' && c.ch.codePointAt(0)! >= 0x20 && c.ch !== '\x7f') { out += c.ch; i += c.length; continue; }
    if (c && c.ch === '\\') { out += '\\\\'; i += c.length; continue; }
    out += `\\x${name[i].toString(16).padStart(2, '0')}`;
    i++;
  }
  return out;
}

/**
 * A glob pathspec that matches exactly these bytes: glob characters are escaped, and each byte of
 * an invalid UTF-8 sequence becomes "?", which matches one byte. Node cannot pass invalid bytes
 * in argv, and git diff has no --pathspec-from-file; "?" can also match other names, which
 * isExactPatch rejects.
 */
export function exactPathspec(name: Buffer): string {
  let out = '';
  for (let i = 0; i < name.length;) {
    const c = utf8CharAt(name, i);
    if (!c) { out += '?'; i++; continue; }
    out += /[*?[\]\\]/.test(c.ch) ? `\\${c.ch}` : c.ch;
    i += c.length;
  }
  return out;
}

const C_ESCAPES: Record<number, string> = { 0x07: 'a', 0x08: 'b', 0x09: 't', 0x0a: 'n', 0x0b: 'v', 0x0c: 'f', 0x0d: 'r', 0x22: '"', 0x5c: '\\' };
/**
 * A path as git writes it in a diff header with core.quotepath=true (RENDER_FLAGS): quoted when it
 * holds a control byte, DEL, a byte >= 0x80, a double quote or a backslash. Git's C escapes apply to
 * the named controls and quotes; every other unprintable byte is a three-digit octal escape.
 */
export function quoteGitPath(name: Buffer): Buffer {
  if (!name.some((b) => b < 0x20 || b >= 0x7f || b === 0x22 || b === 0x5c)) return Buffer.from(name);
  const out: number[] = [0x22];
  for (const b of name) {
    const esc = C_ESCAPES[b];
    if (esc !== undefined) out.push(0x5c, esc.charCodeAt(0));
    else if (b < 0x20 || b >= 0x7f) out.push(0x5c, ...Buffer.from(b.toString(8).padStart(3, '0')));
    else out.push(b);
  }
  out.push(0x22);
  return Buffer.from(out);
}

/** Bytes of a symlink target kept for the UI; a longer target is marked truncated. */
export const SYMLINK_TARGET_BYTES = 4096;
/**
 * The first `limit` bytes of each blob and its full size, from one `git cat-file --batch` run. git
 * writes every blob whole, so the stream is parsed as it arrives and only `limit` bytes per blob are
 * kept; the rest is discarded. Rejects if git fails, an object is missing or is not a blob.
 */
async function blobHeads(repo: string, shas: string[], limit: number, onSpawn?: () => void, scope: ObjectScope = {}): Promise<Map<string, { head: Buffer; size: number }>> {
  const heads = new Map<string, { head: Buffer; size: number }>();
  onSpawn?.();
  const child = spawn('git', [...mirrorArgs(repo), ...BYTE_EXACT, 'cat-file', '--batch'], { env: scopedEnv(repo, scope), stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  let failure: string | null = null;
  const fail = (message: string) => {
    if (!failure) failure = message;
    child.kill('SIGKILL');
  };
  child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString('utf8'); });
  child.stdin.on('error', () => {});

  // Parser state: a header line, then the blob's content, then the newline git writes after it.
  type Body = { sha: string; size: number; left: number; kept: Buffer[]; keptLength: number };
  let state: 'header' | 'body' | 'newline' = 'header';
  let headerBytes: Buffer[] = [];
  let body: Body | null = null;
  const startBody = (text: string) => {
    const [sha, type, size] = text.split(' ');
    if (type !== 'blob' || !/^\d+$/.test(size ?? '')) return fail(`unexpected cat-file output: ${text}`);
    body = { sha, size: Number(size), left: Number(size), kept: [], keptLength: 0 };
    state = body.left > 0 ? 'body' : 'newline';
  };
  child.stdout.on('data', (chunk: Buffer) => {
    let i = 0;
    while (i < chunk.length && !failure) {
      if (state === 'header') {
        const end = chunk.indexOf(0x0a, i);
        if (end < 0) { headerBytes.push(chunk.subarray(i)); return; }
        const text = Buffer.concat([...headerBytes, chunk.subarray(i, end)]).toString('utf8');
        headerBytes = [];
        i = end + 1;
        startBody(text);
      } else if (state === 'body' && body) {
        const n = Math.min(body.left, chunk.length - i);
        const keep = Math.min(limit - body.keptLength, n);
        if (keep > 0) { body.kept.push(chunk.subarray(i, i + keep)); body.keptLength += keep; }
        body.left -= n;
        i += n;
        if (body.left === 0) state = 'newline';
      } else if (body) {
        i++;
        heads.set(body.sha, { head: Buffer.concat(body.kept), size: body.size });
        body = null;
        state = 'header';
      }
    }
  });

  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => fail('timed out'), 10 * 60_000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!failure && code === 0 && state === 'header' && !headerBytes.length) resolve();
      else reject(new Error(`git cat-file failed: ${failure ?? stderr.trim()}`));
    });
  });
  child.stdin.end(`${shas.join('\n')}\n`);
  await done;
  return heads;
}

/**
 * Display text (see displayPath) of each symlink blob, read at most SYMLINK_TARGET_BYTES long, using
 * one git process for all of them. `onSpawn` is called once per git run.
 */
export async function symlinkTargets(repo: string, shas: string[], onSpawn?: () => void): Promise<Map<string, { text: string; truncated: boolean }>> {
  const out = new Map<string, { text: string; truncated: boolean }>();
  const wanted = [...new Set(shas)];
  if (!wanted.length) return out;
  const heads = await blobHeads(repo, wanted, SYMLINK_TARGET_BYTES, onSpawn);
  for (const sha of wanted) {
    const blob = heads.get(sha);
    if (!blob) throw new Error(`git cat-file failed: no blob ${sha}`);
    out.set(sha, { text: displayPath(blob.head), truncated: blob.size > SYMLINK_TARGET_BYTES });
  }
  return out;
}

/** Most `rev-list --objects` output an LFS scan reads before it refuses the change as too large. */
const LFS_SCAN_BYTES = 64 * 1024 * 1024;

export interface LfsNeed { oid: string; size: number; paths: string[] }

/**
 * Git LFS objects named by pointer blobs that `include` brings in and `exclude` (commits already
 * on GitHub) lacks: the objects a push must upload so its pointers resolve. Sorted by oid; each
 * lists up to 5 display paths.
 */
export async function lfsPointers(repo: string, include: string[], exclude: string[]): Promise<LfsNeed[]> {
  if (!include.length || [...include, ...exclude].some((sha) => !SHA_RE.test(sha))) throw new Error('invalid sha');
  const listed = await git(repo, ['rev-list', '--objects', ...include, '--not', ...exclude, '--'], { maxStdout: LFS_SCAN_BYTES });
  if (listed.truncated) throw new Error('too many objects to check for Git LFS pointers; split this push');
  if (listed.code !== 0) throw new Error(`git rev-list failed: ${listed.stderr.trim()}`);
  const paths = new Map<string, string>();
  for (const line of listed.stdout.split('\n')) {
    const sha = line.slice(0, line.indexOf(' ') < 0 ? line.length : line.indexOf(' '));
    if (SHA_RE.test(sha) && !paths.has(sha)) paths.set(sha, line.slice(sha.length + 1));
  }
  if (!paths.size) return [];
  const checked = await gitInput(repo, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], [...paths.keys()].join('\n') + '\n');
  if (checked.code !== 0) throw new Error(`git cat-file failed: ${checked.stderr.trim()}`);
  const small = checked.stdout.split('\n').map((l) => l.split(' ')).filter(([sha, type, size]) => SHA_RE.test(sha) && type === 'blob' && Number(size) <= MAX_POINTER_BYTES).map(([sha]) => sha);
  if (!small.length) return [];
  const heads = await blobHeads(repo, small, MAX_POINTER_BYTES + 1);
  const needs = new Map<string, LfsNeed>();
  for (const sha of small) {
    const pointer = parseLfsPointer(heads.get(sha)?.head ?? Buffer.alloc(0));
    if (!pointer) continue;
    const need = needs.get(pointer.oid) ?? { ...pointer, paths: [] };
    // Two pointers to one oid with different sizes cannot both be right: the larger is required.
    need.size = Math.max(need.size, pointer.size);
    const path = displayPath(Buffer.from(paths.get(sha) ?? '', 'utf8'));
    if (path && need.paths.length < 5 && !need.paths.includes(path)) need.paths.push(path);
    needs.set(pointer.oid, need);
  }
  return [...needs.values()].sort((a, b) => a.oid < b.oid ? -1 : 1);
}

/**
 * Git LFS objects named by pointer files in the trees of `commits` (their checked-out files, not
 * their history), at most `max`. truncated: the trees hold more, or are too large to list.
 */
export async function lfsPointersInTrees(repo: string, commits: string[], max: number): Promise<{ objects: LfsPointer[]; truncated: boolean }> {
  if (commits.some((sha) => !SHA_RE.test(sha))) throw new Error('invalid sha');
  const small = new Set<string>();
  for (const commit of commits) {
    const listed = await git(repo, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit], { maxStdout: LFS_SCAN_BYTES, stopAtMaxStdout: true }); // a few folders can name each other for hours
    if (listed.truncated) return { objects: [], truncated: true };
    if (listed.code !== 0) throw new Error(`git ls-tree failed: ${listed.stderr.trim()}`);
    // "<mode> blob <sha> <padded size>\t<path>": only blobs small enough to be pointers.
    for (const record of nulFields(listed.stdoutBytes)) {
      const m = /^\d{6} blob ([0-9a-f]{40,64}) +(\d+)\t/.exec(record.subarray(0, Math.min(record.length, 200)).toString('latin1'));
      if (m && Number(m[2]) <= MAX_POINTER_BYTES) small.add(m[1]);
    }
  }
  if (!small.size) return { objects: [], truncated: false };
  const heads = await blobHeads(repo, [...small], MAX_POINTER_BYTES + 1);
  const found = new Map<string, LfsPointer>();
  for (const sha of small) {
    const pointer = parseLfsPointer(heads.get(sha)?.head ?? Buffer.alloc(0));
    // A pointer-shaped file naming an impossible size (a test fixture, say) is not offered.
    if (pointer && pointer.size <= MAX_LFS_OBJECT_BYTES) found.set(pointer.oid, pointer);
    if (found.size > max) return { objects: [], truncated: true };
  }
  return { objects: [...found.values()].sort((a, b) => a.oid < b.oid ? -1 : 1), truncated: false };
}

/** True when git-lfs is installed for the daemon's git. */
export async function lfsAvailable(): Promise<boolean> {
  const r = await run('git', ['lfs', 'version'], { env: gitEnv(), timeoutMs: 30_000 }).catch(() => null);
  return r?.code === 0 && /^git-lfs\//.test(r.stdout);
}

/** LFS endpoint of the remote, pinned so an `.lfsconfig` in pushed content cannot redirect uploads. */
export function lfsUrl(repo: string): string {
  const url = remoteUrl(repo);
  return url.startsWith('https://') ? `${url}/info/lfs` : url;
}

/**
 * Upload staged LFS objects to the repository's LFS endpoint with the human's credential. Each is
 * hard-linked into the mirror's own LFS store for the upload and removed after it: lfs.storage
 * cannot be used, because git-lfs applies -c settings to a local (file://) remote as well.
 * git-lfs skips objects the server already has.
 */
export async function uploadLfs(repo: string, objects: { oid: string; file: string }[]): Promise<void> {
  if (objects.some((o) => !LFS_OID_RE.test(o.oid))) throw new Error('invalid LFS object id');
  // Its own lock, not the mirror's: uploads to one repository must not remove each other's links,
  // and a long upload must not hold up the repository's other git work.
  return withMirror(`lfs:${repo}`, () => linkedUpload(repo, objects));
}

async function linkedUpload(repo: string, objects: { oid: string; file: string }[]): Promise<void> {
  const linked: string[] = [];
  try {
    for (const o of objects) {
      const target = join(mirrorPath(repo), 'lfs', 'objects', lfsObjectPath(o.oid));
      await mkdir(dirname(target), { recursive: true });
      await rm(target, { force: true });
      await link(o.file, target);
      linked.push(target);
    }
    for (let i = 0; i < objects.length; i += 100) {
      // lfs.pushurl outranks lfs.url for uploads, and .lfsconfig may set either: pin both.
      const r = await gitLong(repo, ['-c', `lfs.url=${lfsUrl(repo)}`, '-c', `lfs.pushurl=${lfsUrl(repo)}`, '-c', 'lfs.locksverify=false', '-c', 'lfs.activitytimeout=300',
        'lfs', 'push', '--object-id', remoteUrl(repo), ...objects.slice(i, i + 100).map((o) => o.oid)], undefined, { maxStdout: 1024 * 1024 });
      if (r.code !== 0) throw new Error(`Git LFS upload failed: ${lastLine(r.stderr) || lastLine(r.stdout)}`);
    }
  } finally {
    for (const target of linked) await rm(target, { force: true });
  }
}

/** Number of patch headers in the output: lines that begin with "diff --git ". */
export function countPatchHeaders(out: Buffer): number {
  const needle = Buffer.from('diff --git ');
  let count = 0;
  for (let i = out.indexOf(needle); i >= 0; i = out.indexOf(needle, i + 1)) if (i === 0 || out[i - 1] === 0x0a) count++;
  return count;
}

/** True when out is one patch and its header names pathBytes on both sides, as git prints it. */
export function isExactPatch(out: Buffer, pathBytes: Buffer): boolean {
  if (!out.length) return false;
  const header = Buffer.concat([Buffer.from('diff --git '), quoteGitPath(Buffer.concat([Buffer.from('a/'), pathBytes])), Buffer.from(' '), quoteGitPath(Buffer.concat([Buffer.from('b/'), pathBytes])), Buffer.from('\n')]);
  if (!out.subarray(0, header.length).equals(header)) return false;
  return countPatchHeaders(out) === 1;
}

/**
 * The error for a push that did not report success. Git prints one `!` line per ref that was not
 * updated; only "[rejected]" (not sent) and "[remote rejected]" (GitHub said no) are refusals. With
 * anything else, such as a dropped connection, a timeout or "[remote failure]", GitHub may already
 * have the commits. That is said first: only the first line of an error reaches the agent.
 * One more certain refusal: GitHub turned git away at its first request, before any commit was sent,
 * as it does for a login without write access. Lines of the server start with "remote:", so only git's own count.
 */
const TURNED_AWAY_RE = /(?<![^\n])fatal: (?:unable to access '[^'\n]*': The requested URL returned error: 40[134]\b|repository '[^'\n]*' not found|Authentication failed for )/;
function pushError(what: string, result: { stdout: string; stderr: string }, settle: ReturnType<typeof noteWrite>): Error {
  const refused = (why: string) => { settle('refused'); return new Error(`${what} refused: ${why}`); };
  const refs = result.stdout.split('\n').filter((l) => l.startsWith('!'));
  if (refs.some((l) => /\[remote rejected\]/.test(l) && missesWorkflowScope(l))) return refused(`${WORKFLOW_SCOPE} (git: ${refs.join(' ')})`);
  if (refs.length && refs.every((l) => /^!\t[^\t]*\t\[(?:remote )?rejected\]/.test(l))) return refused(refs.join(' '));
  if (!refs.length && /(?<![^\n])fatal: Authentication failed for /.test(result.stderr)) return refused(LOGIN_REFUSED);
  if (!refs.length && TURNED_AWAY_RE.test(result.stderr)) return refused(result.stderr.replace(/\s+/g, ' ').trim().slice(0, 1000));
  const said = [...refs, result.stderr].join(' ').replace(/\s+/g, ' ').trim().slice(0, 1000);
  return new Error(`${what} not confirmed: it may have reached GitHub, check the branch there before pushing again${said ? ` (git: ${said})` : ''}`);
}

/** An exact lease applies to creates, updates and deletes, including normal fast-forward pushes. */
export async function publishRef(repo: string, ref: string, sha: string | null, expected: string | null, beforeWrite?: () => Promise<void>): Promise<void> {
  if (!safePublicationRef(ref) || (sha !== null && !SHA_RE.test(sha)) || (expected !== null && !SHA_RE.test(expected))) throw new Error('invalid publication');
  await beforeWrite?.();
  const settle = noteWrite();
  const result = await git(repo, ['-c', 'push.followTags=false', 'push', '--porcelain', `--force-with-lease=${ref}:${expected ?? ''}`, remoteUrl(repo), `${sha ?? ''}:${ref}`]);
  if (result.code !== 0) throw pushError('push', result, settle);
  settle('accepted');
}

export async function publishAtomic(repo: string, refs: { ref: string; sha: string; expected: string | null }[], beforeWrite?: () => Promise<void>): Promise<void> {
  if (!refs.length || refs.some((r) => !safePublicationRef(r.ref) || !SHA_RE.test(r.sha) || (r.expected !== null && !SHA_RE.test(r.expected)))) throw new Error('invalid stack publication');
  await beforeWrite?.();
  const settle = noteWrite();
  const result = await git(repo, ['-c', 'push.followTags=false', 'push', '--atomic', '--porcelain', ...refs.map((r) => `--force-with-lease=${r.ref}:${r.expected ?? ''}`), remoteUrl(repo), ...refs.map((r) => `${r.sha}:${r.ref}`)]);
  if (result.code !== 0) throw pushError('stack push', result, settle);
  settle('accepted');
}

export async function fetchPull(repo: string, number: string, expected: string): Promise<void> {
  if (!/^[1-9]\d{0,9}$/.test(number) || !SHA_RE.test(expected)) throw new Error('invalid pull request comparison');
  const pin = `refs/gate-pull/${number}`;
  await gitOk(repo, ['fetch', '--no-tags', '--quiet', remoteUrl(repo), `+refs/pull/${number}/head:${pin}`]);
  if (await gitOk(repo, ['rev-parse', `${pin}^{commit}`]) !== expected) throw new Error('PR head changed during comparison; refresh and review again');
}

// ---------- gated fetch for agents (repo.fetch) ----------

const FETCH_TIMEOUT_MS = 60 * 60_000;
/** Ref listing, object checks and the HEAD lookup: quick operations with a short deadline. */
const FETCH_QUICK_TIMEOUT_MS = 2 * 60_000;
/** One for-each-ref line: 40-64 hex digits, a space, refs/gate-fetch/all/ and a ref name of at most 255 bytes. */
const FETCH_REF_LINE_BYTES = 600;
const AGENT_FETCH_ALL = 'refs/gate-fetch/all';
const lastLine = (text: string) => text.trim().split('\n').at(-1) ?? '';

/**
 * Deliberately in the daemon's process group (not a group of its own): if the daemon crashes or
 * launchd restarts it, launchd also kills an in-flight mirror fetch, which would otherwise keep
 * running and hold the mirror's ref locks. A timeout stops git itself (SIGTERM, so it removes its
 * lock files, then SIGKILL after TERM_GRACE_MS if it is still running); its helpers
 * (git-remote-https, ssh) see their pipes to git close and exit, run() stops waiting for any
 * descendant that keeps the output pipes open, and http.lowSpeedLimit ends stalled transfers.
 */
async function gitLong(repo: string, args: string[], input?: string, opts: { maxStdout?: number | null; timeoutMs?: number } = {}) {
  return run('git', [...mirrorArgs(repo), ...args], { env: gitEnv(!isPublic(repo)), input, maxStdout: opts.maxStdout === undefined ? null : opts.maxStdout, timeoutMs: opts.timeoutMs ?? FETCH_TIMEOUT_MS, processGroup: false });
}
async function gitLongOk(repo: string, args: string[], input?: string, opts: { maxStdout?: number | null; timeoutMs?: number } = {}): Promise<string> {
  const r = await gitLong(repo, args, input, opts);
  if (r.stdoutTruncated) throw new Error(`git ${args[0]} output exceeded its limit`);
  if (r.code !== 0 || r.stderrTruncated) throw new Error(`git ${args[0]} failed (${r.code}): ${lastLine(r.stderr)}`);
  return r.stdout;
}

/**
 * Fetch the requested branch/tag refs from GitHub into daemon-owned refs of the mirror,
 * using the human login, or none in a public mirror. Wildcards use a persistent pruned namespace (incremental fetches);
 * explicit refs use flat hashed names, which cannot collide with stale prefixes.
 * Returns the resolved remote refs with their mirror-local names. Names that are not safe to
 * pass on to the agent are counted and left out.
 */
export async function fetchForAgent(repo: string, refs: string[], maxRefs: number): Promise<{ refs: { ref: string; sha: string; local: string }[]; head: string | null; skipped: number }> {
  const specs: string[] = [], single: { ref: string; local: string }[] = [];
  const all = { heads: refs.includes('refs/heads/*'), tags: refs.includes('refs/tags/*') };
  if (all.heads) specs.push(`+refs/heads/*:${AGENT_FETCH_ALL}/heads/*`);
  if (all.tags) specs.push(`+refs/tags/*:${AGENT_FETCH_ALL}/tags/*`);
  for (const ref of refs) {
    if (ref === 'refs/heads/*' || ref === 'refs/tags/*') continue;
    if (!safeFetchRef(ref)) throw new Error('invalid fetch ref');
    const local = `refs/gate-fetch/one/${createHash('sha256').update(ref).digest('hex')}`;
    specs.push(`+${ref}:${local}`);
    single.push({ ref, local });
  }
  // A transfer slower than 1000 bytes/s for 5 minutes is stalled: end it well before the
  // overall deadline so the global fetch slot is not held by a hung connection.
  const args = ['-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=300', 'fetch', '--no-tags', '--quiet', ...(all.heads || all.tags ? ['--prune'] : []), remoteUrl(repo), ...specs];
  const fetched = isPublic(repo) ? await watchedTransfer(repo, args) : await gitLong(repo, args);
  if (fetched.code !== 0) {
    const missing = /couldn't find remote ref (\S+)/.exec(fetched.stderr);
    throw new Error(missing ? `remote ref not found: ${missing[1]}` : await remoteProblem(repo, fetched.stderr) ?? `could not fetch from GitHub: ${lastLine(fetched.stderr)}`);
  }
  const out = new Map<string, { ref: string; sha: string; local: string }>();
  let skipped = 0;
  const patterns = [...(all.heads ? [`${AGENT_FETCH_ALL}/heads/`] : []), ...(all.tags ? [`${AGENT_FETCH_ALL}/tags/`] : [])];
  if (patterns.length) {
    // Bounded: one line more than the result limit is enough to refuse an oversized result.
    const listed = await gitLongOk(repo, ['for-each-ref', `--count=${maxRefs + 1}`, '--format=%(objectname) %(refname)', ...patterns], undefined,
      { maxStdout: (maxRefs + 1) * FETCH_REF_LINE_BYTES, timeoutMs: FETCH_QUICK_TIMEOUT_MS });
    const lines = listed.split('\n').filter(Boolean);
    if (lines.length > maxRefs) throw new Error(`the requested refs resolve to more than ${maxRefs} refs; request specific branches or tags`);
    for (const line of lines) {
      const [sha, local] = line.split(' ');
      const ref = `refs/${local.slice(AGENT_FETCH_ALL.length + 1)}`;
      if (!SHA_RE.test(sha) || !safeFetchRef(ref)) { skipped++; continue; }
      out.set(ref, { ref, sha, local });
    }
  }
  for (const entry of single) out.set(entry.ref, { ...entry, sha: await gitOk(repo, ['rev-parse', '--verify', entry.local]) });
  if (out.size > maxRefs) throw new Error(`the requested refs resolve to more than ${maxRefs} refs; request specific branches or tags`);
  let head: string | null = null;
  if (all.heads) {
    const symref = await gitLong(repo, ['ls-remote', '--symref', remoteUrl(repo), 'HEAD'], undefined, { maxStdout: 64 * 1024, timeoutMs: FETCH_QUICK_TIMEOUT_MS });
    const match = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(symref.stdout);
    if (symref.code === 0 && match && safeFetchRef(`refs/heads/${match[1]}`) && out.has(`refs/heads/${match[1]}`)) head = match[1];
  }
  return { refs: [...out.values()].sort((a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0), head, skipped };
}

/** How long the check below may take: an agent and a human wait for it. */
const PUBLIC_CHECK_TIMEOUT_MS = 20_000;
/**
 * Whether GitHub lets every visitor read this repository's git data, asked with no login and with the
 * settings a fetch without a login uses. False for any error, also a redirect of a renamed repository.
 * Runs outside every repository: a request for an unknown name must not create a mirror.
 */
export async function readableWithoutLogin(repo: string): Promise<boolean> {
  const url = remoteUrl(repo);
  // A local test remote says nothing about who may read it.
  if (!/^https?:\/\//.test(url)) return false;
  const [, , , ...options] = baseArgs('/', false);
  const r = await run('git', ['-C', '/', ...options, 'ls-remote', '--quiet', url, 'HEAD'], { env: { ...gitEnv(false), GIT_CEILING_DIRECTORIES: '/' }, maxStdout: 64 * 1024, timeoutMs: PUBLIC_CHECK_TIMEOUT_MS }).catch(() => null);
  return r?.code === 0;
}

export class FetchBundleLimitError extends Error {}

/**
 * Bundle the objects of mirror-local refs, excluding history reachable from the agent's
 * haves that the mirror knows. git writes the bundle to stdout, which is streamed into
 * `file` through a byte counter and hash: `limit` sees every chunk and can stop the
 * transfer (git and its pack-objects child are killed and a FetchBundleLimitError thrown) before the file
 * grows past a cap. Returns null when the agent already has every object (git refuses an
 * empty bundle). Ref names in the bundle are daemon-internal; the agent applies the
 * separately returned ref list.
 */
export async function bundleForAgent(repo: string, file: string, locals: string[], haves: string[], limit: (written: number) => string | null): Promise<{ size: number; sha256: string } | null> {
  if (!locals.length) return null;
  if (locals.some((l) => !/^refs\/gate-fetch\//.test(l)) || haves.some((h) => !SHA_RE.test(h))) throw new Error('invalid bundle request');
  const known = haves.length
    ? (await gitLongOk(repo, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], haves.join('\n') + '\n', { maxStdout: haves.length * 200, timeoutMs: FETCH_QUICK_TIMEOUT_MS })).split('\n')
      .map((l) => l.split(' ')).filter(([sha, type]) => SHA_RE.test(sha) && type === 'commit').map(([sha]) => sha)
    : [];
  const input = [...locals, ...known.map((sha) => `^${sha}`)].join('\n') + '\n';
  const out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  const hash = createHash('sha256');
  // Its own process group: git bundle runs pack-objects as a child that holds the same
  // stdout pipe, and killing only git would leave it writing the whole pack.
  // Leaving launchd's group is safe here: the daemon is the only reader of that pipe, so if
  // the daemon dies the pipe's read end closes and git and pack-objects die of SIGPIPE (or
  // EPIPE) on their next write. bundle create only reads the mirror and takes no ref locks.
  const child = spawn('git', [...mirrorArgs(repo), 'bundle', 'create', '--quiet', '-', '--stdin'], { env: gitEnv(!isPublic(repo)), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let size = 0, stderr = '', stopped: Error | null = null, exited = false;
  let termTimer: NodeJS.Timeout | undefined;
  // After git exits its pid may be reused: the group is never signalled after that. Unlike run(),
  // lingering members are not SIGKILLed on exit: pack-objects dies on SIGTERM or EPIPE.
  child.on('exit', () => { exited = true; });
  const signal = (sig: NodeJS.Signals) => {
    try { if (child.pid && !exited) process.kill(-child.pid, sig); } catch {}
    child.kill(sig);
  };
  // A timeout sends SIGTERM first so git and pack-objects exit cleanly, then SIGKILL if still running.
  const stop = (e: Error, graceful = false) => {
    if (stopped) return;
    stopped = e;
    if (graceful) {
      signal('SIGTERM');
      termTimer = setTimeout(() => { if (!exited) signal('SIGKILL'); }, TERM_GRACE_MS);
      termTimer.unref();
    }
    // Closing our pipe ends also stops any writer outside the group (EPIPE), and 'close' no
    // longer waits for their output.
    child.stdout.destroy();
    child.stderr.destroy();
    if (!graceful) signal('SIGKILL');
  };
  const timeoutMs = isPublic(repo) ? publicLimits.fetchMs : FETCH_TIMEOUT_MS;
  const timer = setTimeout(() => stop(isPublic(repo) ? new PublicLimitError(`it takes longer than ${Math.round(timeoutMs / 60_000)} minutes`) : new Error(`git bundle took longer than ${timeoutMs / 60_000} minutes`), true), timeoutMs);
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  child.stderr.on('data', (c: Buffer) => { if (stderr.length < 64 * 1024) stderr += c.toString('utf8'); });
  child.stdout.on('data', (c: Buffer) => {
    if (stopped) return;
    size += c.length;
    const refused = limit(size);
    if (refused) return stop(new FetchBundleLimitError(refused));
    hash.update(c);
    if (!out.write(c)) { child.stdout.pause(); out.once('drain', () => child.stdout.resume()); }
  });
  out.on('error', (e) => stop(e));
  const code = await new Promise<number>((done) => {
    child.on('error', (e) => { stop(e); done(-1); });
    child.on('close', (c) => done(c ?? -1));
  });
  clearTimeout(timer);
  clearTimeout(termTimer);
  await new Promise<void>((done) => out.end(() => done()));
  if (stopped) throw stopped;
  if (code !== 0) {
    if (/empty bundle/i.test(stderr)) return null;
    throw new Error(`git bundle failed (${code}): ${lastLine(stderr)}`);
  }
  return { size, sha256: hash.digest('hex') };
}
