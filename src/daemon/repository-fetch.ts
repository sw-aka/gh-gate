// repo.fetch: approved read-only git transfer. The daemon fetches into its own mirror with
// the human login and serves a bundle over the agent socket. It never runs git in, reads
// from or writes to the agent's repository.

import { mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { paths } from '../shared/paths.ts';
import { FETCH_BUNDLE_TTL_MS, FETCH_RESULT_EXPIRED, MAX_FETCH_BUNDLE_BYTES, MAX_FETCH_LFS_OBJECTS, MAX_FETCH_BUNDLE_STORE_BYTES, MAX_FETCH_RESULT_REFS, fetchFields } from '../shared/repository-fetch.ts';
import { stoppedFetch } from './public-read.ts';
import type { GateRequest } from '../shared/types.ts';
import * as git from './git.ts';
import { hasLfsObject, lfsObjectFile } from './lfs-store.ts';
import { downloadLfsObject } from './lfs-remote.ts';
import { isSlim, type Store, type StoredRequest } from './store.ts';

const bundleDir = () => join(paths.tmp, 'fetch-bundles');
export const fetchBundlePath = (id: string) => {
  if (!/^[0-9a-f]{12}$/.test(id)) throw new Error('invalid request id');
  return join(bundleDir(), `${id}.bundle`);
};

/** Pure function of the request fields: approval binds exactly these refs and haves. */
export function fetchSnapshot(repo: string, target: string, fields: unknown) {
  if (target !== '') throw new Error('fetch requests take no target');
  const { refs, haves } = fetchFields(fields);
  return { repositoryFetch: { repo, refs, haves: haves.length } };
}

/** Request ids whose bundle is being written right now; their partial files are never expired. */
const writing = new Set<string>();
/** Bytes written so far for each of them: two bundles at once (see queues) count each other. */
const written = new Map<string, number>();
/**
 * Fetches that were approved, by the human or by their rule, run one at a time across all repositories. Fetches of
 * public repositories nobody was asked about have a slot of their own, so they never hold up the others.
 */
const queues = { approved: Promise.resolve() as Promise<unknown>, public: Promise.resolve() as Promise<unknown> };
function oneAtATime<T>(queue: keyof typeof queues, fn: () => Promise<T>): Promise<T> {
  const next = queues[queue].catch(() => {}).then(fn);
  queues[queue] = next;
  return next;
}

/** Size caps; mutable only so tests can exercise them with small repositories. */
export const fetchBundleLimits = { bundle: MAX_FETCH_BUNDLE_BYTES, store: MAX_FETCH_BUNDLE_STORE_BYTES };
const size = (n: number) => n >= 1024 ** 3 ? `${n / 1024 ** 3} GiB` : `${n} bytes`;
const storeFull = () => new Error(`gh-gate fetch bundle storage is full (${size(fetchBundleLimits.store)} of bundles waiting for download); `
  + `completed bundles expire ${FETCH_BUNDLE_TTL_MS / 60_000} minutes after they are built. Try again later or fetch fewer refs`);

/**
 * Remove completed bundles past their download window and stale partial files. Fetches are
 * repeatable. With `partials`, every partial file not being written right now is removed
 * (daemon startup: no bundle is in progress).
 */
export async function expireFetchBundles(now = Date.now(), opts: { partials?: boolean } = {}): Promise<void> {
  let names: string[];
  try { names = await readdir(bundleDir()); } catch { return; }
  for (const name of names) {
    const match = /^([0-9a-f]{12})\.bundle(\.tmp)?$/.exec(name);
    if (!match || (match[2] && writing.has(match[1]))) continue;
    const file = join(bundleDir(), name);
    try { if ((match[2] && opts.partials) || now - (await stat(file)).mtimeMs > FETCH_BUNDLE_TTL_MS) await rm(file, { force: true }); } catch {}
  }
}

/** Bytes held by complete bundles, by partial ones nobody writes, and by the ones being written. */
async function bundleStoreBytes(): Promise<number> {
  let names: string[];
  try { names = await readdir(bundleDir()); } catch { return 0; }
  let total = 0;
  for (const name of names) {
    const match = /^([0-9a-f]{12})\.bundle(\.tmp)?$/.exec(name);
    if (!match || (match[2] && writing.has(match[1]))) continue;
    try { total += (await stat(join(bundleDir(), name))).size; } catch {}
  }
  return total + inProgress();
}
const inProgress = () => [...written.values()].reduce((a, b) => a + b, 0);

/**
 * Drop a terminal fetch's ref list once its download window has passed (older requests
 * without completedAt use their last update). Never mutate or save an executing
 * request, including the approved snapshot held during terminal publication.
 * Returns whether the request changed.
 */
export function compactFetchResult(r: GateRequest, now = Date.now()): boolean {
  if (!fetchResultCompactable(r, now)) return false;
  const f = r.fetchResult!;
  const { refs, ...rest } = f;
  r.fetchResult = { ...rest, refCount: refs?.length ?? f.refCount ?? 0, expired: true };
  return true;
}

/** Whether compactFetchResult would change `r`; reads list fields only, so a slim request qualifies too. */
function fetchResultCompactable(r: StoredRequest, now: number): boolean {
  const f = r.fetchResult;
  if (r.type !== 'repo.fetch' || r.status === 'pending' || r.status === 'approved' || !f || f.expired) return false;
  const completed = Date.parse(f.completedAt ?? r.updatedAt);
  return !(Number.isFinite(completed) && now - completed <= FETCH_BUNDLE_TTL_MS);
}

/** Compact every expired terminal fetch result in memory and in its request file. */
export async function compactFetchResults(store: Store, now = Date.now()): Promise<void> {
  for (const { id } of store.list()) {
    // An earlier save can yield across terminal publication. Re-read the visible
    // request rather than mutating a detached executor object from the old list.
    // No await separates this lookup, the status check and queuing the save.
    // The check runs on the stored form first, so only requests that change are read in full.
    const seen = store.peek(id);
    if (!seen || !fetchResultCompactable(seen, now)) continue;
    let r: GateRequest | undefined;
    try { r = store.get(id); }
    catch (e) { console.error(`fetch result compaction ${id}:`, (e as Error).message); continue; }
    if (r && compactFetchResult(r, now)) await store.save(r);
  }
}

/** The content of reads nobody was asked about is kept as long as a fetch's: enough for the agent to pick it up. */
export async function compactReadResults(store: Store, now = Date.now()): Promise<void> {
  const due = (r: StoredRequest) => {
    const until = isSlim(r) ? r.summary.readResultUntil : r.readResultUntil;
    return until !== undefined && r.status !== 'pending' && r.status !== 'approved' && !store.isHeld(r.id) && !(now < Date.parse(until));
  };
  for (const { id } of store.listWhere(due)) {
    // Looked up again after each save: the request may be gone or changed.
    const seen = store.peek(id);
    if (!seen || !due(seen)) continue;
    let r: GateRequest | undefined;
    try { r = store.get(id); } catch (e) { console.error(`read result compaction ${id}:`, (e as Error).message); continue; }
    if (!r) continue;
    const { readResult: _content, readResultUntil: _until, ...rest } = r;
    await store.save({ ...rest, ...(Object.hasOwn(r, 'readResult') ? { readResultExpired: true as const } : {}) }, undefined, { quiet: true });
  }
}

/** Daemon startup and a periodic sweep: expiry must not depend on new fetches arriving. */
export function startFetchBundleCleanup(store?: Store, intervalMs = 10 * 60_000): NodeJS.Timeout {
  const sweep = async (partials: boolean) => {
    await expireFetchBundles(Date.now(), { partials });
    void git.sweepPublicMirrors().catch((e) => console.error('public mirror cleanup:', e));
    if (store) { await compactFetchResults(store); await compactReadResults(store); }
  };
  sweep(true).catch((e) => console.error('fetch bundle cleanup:', e));
  const timer = setInterval(() => { sweep(false).catch((e) => console.error('fetch bundle cleanup:', e)); }, intervalMs);
  timer.unref();
  return timer;
}

/** A fetch allowed only because the repository is public uses no login, for its LFS files either. */
const withoutLogin = (r: GateRequest) => r.automaticApproval?.source === 'public';

export async function executeFetch(r: GateRequest, guard: () => Promise<void>): Promise<string> {
  const op = r.operation!;
  if (r.status !== 'approved' || !isDeepStrictEqual(op.original, op.draft)
    || !isDeepStrictEqual(op.snapshot, fetchSnapshot(r.repo, op.target, op.draft))) throw new Error('fetch request changed; submit and approve a new request');
  const { refs, haves } = fetchFields(op.draft);
  await guard();
  await mkdir(bundleDir(), { recursive: true, mode: 0o700 });
  await expireFetchBundles();
  // Refuse early, before contacting GitHub; the exact check runs again before bundling.
  // Without approval at most half of the storage: approved fetches always find room.
  const open = withoutLogin(r), storeLimit = open ? fetchBundleLimits.store / 2 : fetchBundleLimits.store;
  const full = () => open ? new git.PublicLimitError('too many other downloads are waiting to be picked up', false) : storeFull();
  if (await bundleStoreBytes() >= storeLimit) throw full();
  const mirror = open ? git.publicMirror(r.repo) : r.repo;
  let refused: Error | undefined;
  const file = fetchBundlePath(r.id), partial = `${file}.tmp`;
  writing.add(r.id);
  try {
    await rm(partial, { force: true });
    // Runs on its own fetch:<repo> execution chain (not the repository write chain), so
    // approved writes do not queue behind it while it waits for the slot. Once it holds the
    // repository mirror lock (withMirror), writes that need the mirror wait for it.
    // A public fetch has its own slot and its own mirror, so it shares neither.
    // Lock order: the global slot, then the repository mirror. The slot is taken
    // first so no mirror lock is held while waiting behind another repository's bundle;
    // nothing takes the slot while holding a mirror lock, so the order cannot deadlock.
    const result = await oneAtATime(open ? 'public' : 'approved', async () => {
      // The request may have been revoked while it waited for the slot, or an earlier fetch in the queue may
      // have found this repository too large: then nothing is downloaded, and the hour does not start anew.
      await guard();
      const earlier = open ? stoppedFetch(r.repo) : null;
      if (earlier) throw new git.PublicLimitError(earlier, false);
      return git.withMirror(mirror, async () => {
        await git.ensureMirror(mirror);
        await guard();
        const fetched = await git.fetchForAgent(mirror, refs, MAX_FETCH_RESULT_REFS);
        await guard();
        await expireFetchBundles();
        const room = open ? await git.publicDiskRoom() : Infinity, stored = await bundleStoreBytes();
        if (stored >= storeLimit) throw full();
        const complete = stored - inProgress(), maxBundle = open ? Math.min(fetchBundleLimits.bundle, git.publicLimits.download) : fetchBundleLimits.bundle;
        const bundle = await git.bundleForAgent(mirror, partial, fetched.refs.map((x) => x.local), haves, (bytes) => {
          written.set(r.id, bytes);
          if (bytes > maxBundle) refused = open ? new git.PublicLimitError(`it is larger than ${size(maxBundle)}`) : new Error(`the fetch bundle exceeds ${size(maxBundle)}; fetch fewer refs (for example one branch)`);
          else if (bytes > room) refused = new git.PublicLimitError('this Mac has too little free disk space', false);
          else if (complete + inProgress() > storeLimit) refused = full();
          return refused?.message ?? null;
        });
        // The LFS files of what the agent will check out: each explicit ref's tip, or the default
        // branch for a wildcard. Objects are downloaded from GitHub only when the agent asks for one.
        const tips = fetched.refs.filter((x) => refs.includes(x.ref) || (fetched.head !== null && x.ref === `refs/heads/${fetched.head}`));
        const commits: string[] = [];
        for (const tip of tips) { const c = await git.peelCommit(mirror, tip.sha).catch(() => null); if (c) commits.push(c); }
        const lfs = await git.lfsPointersInTrees(mirror, [...new Set(commits)], MAX_FETCH_LFS_OBJECTS);
        return { fetched, bundle, lfs };
      });
    });
    await guard();
    if (result.bundle) await rename(partial, file);
    r.fetchResult = {
      requested: refs,
      refs: result.fetched.refs.map(({ ref, sha }) => ({ ref, sha })),
      head: result.fetched.head,
      bundle: result.bundle,
      skipped: result.fetched.skipped,
      ...(result.lfs.objects.length || result.lfs.truncated ? { lfs: result.lfs } : {}),
      completedAt: new Date().toISOString(),
    };
    return `https://github.com/${r.repo}`;
  } catch (e) {
    throw open && e instanceof git.FetchBundleLimitError ? refused ?? e : e;
  } finally {
    await rm(partial, { force: true });
    writing.delete(r.id); written.delete(r.id);
    // Not awaited: it can wait for the next fetch, and this one is finished.
    if (open) void git.sweepPublicMirrors().catch((e) => console.error('public mirror cleanup:', e));
  }
}

/**
 * Agent download of one Git LFS object a completed, unexpired fetch listed. Read from GitHub with
 * the human login into the daemon's content-addressed store (hash-checked) on first request.
 */
export async function fetchLfsObject(r: GateRequest, oid: string): Promise<{ file: string; size: number }> {
  if (r.type !== 'repo.fetch' || r.status !== 'done' || !r.fetchResult) throw Object.assign(new Error('no fetch result for this request'), { status: 404 });
  if (r.fetchResult.expired || !Number.isFinite(Date.parse(r.fetchResult.completedAt ?? '')) || Date.now() - Date.parse(r.fetchResult.completedAt!) > FETCH_BUNDLE_TTL_MS) throw Object.assign(new Error(FETCH_RESULT_EXPIRED), { status: 410 });
  const object = r.fetchResult.lfs?.objects.find((o) => o.oid === oid);
  if (!object) throw Object.assign(new Error('this fetch did not list that Git LFS object'), { status: 404 });
  const open = withoutLogin(r), stored = () => hasLfsObject(object.oid, object.size);
  if (open) countPublicLfs(r.id, object);
  // The store is shared, and anybody can commit a pointer that names another repository's object: GitHub must
  // offer it for this repository every time, so only fetches of the same one can share an answer.
  await lfsDownloads(`${open ? 'public ' : ''}${r.repo} ${object.oid}`, async () => {
    const have = await stored();
    if (!open) return downloadLfsObject(r.repo, object, { stored: have });
    if (have) return downloadLfsObject(r.repo, object, { login: false, stored: true });
    // Files on their way count in full, so several at once cannot use the same free space.
    publicLfsRunning += object.size;
    try {
      if (await git.publicDiskRoom() < publicLfsRunning) throw new Error('this Mac has too little free disk space for this Git LFS file');
      await downloadLfsObject(r.repo, object, { login: false });
    } finally { publicLfsRunning -= object.size; }
  });
  const file = lfsObjectFile(object.oid);
  const now = new Date(); await utimes(file, now, now).catch(() => {});
  return { file, size: object.size };
}

/** Bytes of the Git LFS downloads without a login that run right now. */
let publicLfsRunning = 0;
/** The LFS files each public fetch asked for. Nobody approved them, so together they have the limit of a fetch. */
const publicLfs = new Map<string, { since: number; files: Map<string, number> }>();
function countPublicLfs(id: string, object: { oid: string; size: number }): void {
  for (const [other, entry] of publicLfs) if (Date.now() - entry.since > FETCH_BUNDLE_TTL_MS) publicLfs.delete(other);
  const entry = publicLfs.get(id) ?? { since: Date.now(), files: new Map<string, number>() };
  if (entry.files.has(object.oid)) return;
  const total = [...entry.files.values()].reduce((a, b) => a + b, object.size);
  if (total > git.publicLimits.download) throw Object.assign(new Error(`without asking, one fetch gets at most ${size(git.publicLimits.download)} of Git LFS files. Ask the human to allow reading this repository (gh-gate approvals request --allow repo.fetch), then fetch again`), { status: 413 });
  entry.files.set(object.oid, object.size);
  publicLfs.set(id, entry);
}

/** One download per object at a time: concurrent requests for it wait for the first. */
const downloading = new Map<string, Promise<void>>();
function lfsDownloads(key: string, fn: () => Promise<void>): Promise<void> {
  const running = downloading.get(key);
  if (running) return running;
  const next = fn().finally(() => downloading.delete(key));
  downloading.set(key, next);
  return next;
}

/** Delete a completed fetch's bundle (its download is no longer allowed). */
export async function discardFetchBundle(id: string): Promise<void> {
  await rm(fetchBundlePath(id), { force: true });
}

/** Agent download: only a completed fetch's own, unexpired bundle. */
export async function fetchBundle(r: GateRequest): Promise<{ file: string; size: number }> {
  if (r.type !== 'repo.fetch' || r.status !== 'done' || !r.fetchResult) throw Object.assign(new Error('no fetch bundle for this request'), { status: 404 });
  if (r.fetchResult.expired) throw Object.assign(new Error(FETCH_RESULT_EXPIRED), { status: 410 });
  if (!r.fetchResult.bundle) throw Object.assign(new Error('this fetch needs no bundle'), { status: 404 });
  await expireFetchBundles();
  const file = fetchBundlePath(r.id);
  let size: number;
  try { size = (await stat(file)).size; } catch { throw Object.assign(new Error('the fetch bundle expired; run the gh-gate fetch command again'), { status: 410 }); }
  if (size !== r.fetchResult.bundle.size) throw Object.assign(new Error('the fetch bundle is incomplete; run the gh-gate fetch command again'), { status: 410 });
  return { file, size };
}
