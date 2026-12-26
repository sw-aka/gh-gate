// Content-addressed store of Git LFS objects that agents stage for their pushes. An object is
// accepted only when its bytes hash to its oid, so an agent can add data but never substitute it.
// Approved publications upload the objects they need from here (git lfs push with lfs.storage).

import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { gateHome } from '../shared/paths.ts';
import { LFS_OID_RE, MAX_LFS_OBJECT_BYTES, MAX_LFS_STORE_BYTES, lfsObjectPath } from '../shared/lfs.ts';

/** Unused staged objects older than this are removed; objects pending requests need are kept. */
export const LFS_STAGE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export class LfsStoreError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** The lfs.storage directory handed to git-lfs: objects live in <root>/objects/aa/bb/<oid>. */
export const lfsStorage = () => join(gateHome(), 'lfs');
const objectsDir = () => join(lfsStorage(), 'objects');
const tmpDir = () => join(lfsStorage(), 'incoming');
const sentDir = (oid: string) => join(lfsStorage(), 'sent', oid);
/** By GitHub's repository ID: a name can be given to another repository. */
const sentMark = (oid: string, repositoryId: number) => join(sentDir(oid), String(repositoryId));
export const lfsObjectFile = (oid: string) => join(objectsDir(), lfsObjectPath(oid));

/** True when the store holds the object with exactly this size. */
export async function hasLfsObject(oid: string, size: number): Promise<boolean> {
  if (!LFS_OID_RE.test(oid)) return false;
  try { const s = await stat(lfsObjectFile(oid)); return s.isFile() && s.size === size; } catch { return false; }
}

/**
 * True when the store holds the object and an agent sent its bytes for a push to this repository. The store also
 * holds what fetches downloaded: a push that merely names such an object must not publish it elsewhere.
 */
export async function sentLfsObject(oid: string, size: number, repositoryId: number): Promise<boolean> {
  return await hasLfsObject(oid, size) && (await stat(sentMark(oid, repositoryId)).catch(() => null))?.isFile() === true;
}

/** Stages an object that an agent sends for a push to that repository, and records that on disk. */
export async function receiveLfsObject(oid: string, size: number, body: AsyncIterable<Buffer>, repositoryId: number): Promise<{ stored: boolean }> {
  const result = await stageLfsObject(oid, size, body);
  await mkdir(sentDir(oid), { recursive: true, mode: 0o700 });
  await writeFile(sentMark(oid, repositoryId), '', { mode: 0o600 });
  return result;
}

/** Like sentLfsObject, and marks a present object as recently used. */
export async function touchLfsObject(oid: string, size: number, repositoryId: number): Promise<boolean> {
  if (!await sentLfsObject(oid, size, repositoryId)) return false;
  const t = new Date(); await utimes(lfsObjectFile(oid), t, t).catch(() => {});
  return true;
}

async function storedObjects(): Promise<{ oid: string; file: string; size: number; mtimeMs: number }[]> {
  const out: { oid: string; file: string; size: number; mtimeMs: number }[] = [];
  const list = async (path: string) => { try { return await readdir(path); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; } };
  for (const a of await list(objectsDir())) {
    for (const b of await list(join(objectsDir(), a))) {
      for (const oid of await list(join(objectsDir(), a, b))) {
        const file = join(objectsDir(), a, b, oid);
        const s = await stat(file).catch(() => null);
        if (s?.isFile()) out.push({ oid, file, size: s.size, mtimeMs: s.mtimeMs });
      }
    }
  }
  return out;
}

/**
 * Remove staged objects older than maxAgeMs that no pending or approved request needs, and any
 * partial uploads a crashed daemon left. Returns the bytes still stored.
 */
export async function pruneLfsStore(keep: Set<string>, maxAgeMs = LFS_STAGE_MAX_AGE_MS, now = Date.now()): Promise<number> {
  let total = 0;
  for (const o of await storedObjects()) {
    if (!keep.has(o.oid) && now - o.mtimeMs > maxAgeMs) {
      await rm(sentDir(o.oid), { recursive: true, force: true });
      await rm(o.file, { force: true });
    } else total += o.size;
  }
  return total;
}

/** Mutable only so tests can use a small store. publicShare: how full downloads nobody approved may make it. */
export const lfsStoreLimits = { bytes: MAX_LFS_STORE_BYTES, publicShare: 0.5 };

/** Bytes reserved by uploads in progress, so concurrent uploads cannot overrun the store limit together. */
let reserved = 0;

/** Objects that requests still need, which pruning keeps; the gate installs its own at startup. */
export const lfsKeep = { inUse: (): Set<string> => new Set() };

/** Reads the whole body and throws unless it is exactly the object. */
async function checkedBytes(oid: string, size: number, body: AsyncIterable<Buffer>, write: (chunk: Buffer) => Promise<void> = async () => {}): Promise<void> {
  const hash = createHash('sha256');
  let read = 0;
  for await (const chunk of body) {
    read += chunk.length;
    if (read > size) throw new LfsStoreError(400, 'LFS object is larger than its declared size');
    hash.update(chunk);
    await write(chunk);
  }
  if (read !== size) throw new LfsStoreError(400, 'LFS object is smaller than its declared size');
  if (hash.digest('hex') !== oid) throw new LfsStoreError(400, 'LFS object content does not match its oid');
}

/**
 * Stage one object from a byte stream. The stream must carry exactly `size` bytes hashing to `oid`;
 * anything else is discarded. That holds for an object already stored too: only who has the bytes can send them.
 */
export async function stageLfsObject(oid: string, size: number, body: AsyncIterable<Buffer>, keep: Set<string> = lfsKeep.inUse(), limit = lfsStoreLimits.bytes): Promise<{ stored: boolean }> {
  if (!LFS_OID_RE.test(oid)) throw new LfsStoreError(400, 'invalid LFS object id');
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_LFS_OBJECT_BYTES) throw new LfsStoreError(413, `LFS objects are limited to ${MAX_LFS_OBJECT_BYTES / 1024 ** 3} GiB each`);
  const target = lfsObjectFile(oid);
  if (await hasLfsObject(oid, size)) {
    await checkedBytes(oid, size, body);
    const t = new Date(); await utimes(target, t, t);
    return { stored: false };
  }
  const used = await pruneLfsStore(keep);
  if (limit < lfsStoreLimits.bytes && used + reserved + size > limit) throw new LfsStoreError(507, 'gh-gate has no room for Git LFS files of public repositories now; the rest of its LFS storage is kept for approved work. Ask the human to allow reading this repository (gh-gate approvals request --allow repo.fetch)');
  if (used + reserved + size > lfsStoreLimits.bytes) throw new LfsStoreError(507, `the gate's LFS staging area is full (${MAX_LFS_STORE_BYTES / 1024 ** 3} GiB); objects unused for ${LFS_STAGE_MAX_AGE_MS / 86_400_000} days are removed, so wait for pending pushes to finish or push fewer LFS files`);
  const temp = join(tmpDir(), `${oid}-${randomBytes(6).toString('hex')}`);
  let out: ReturnType<typeof createWriteStream> | null = null;
  reserved += size;
  try {
    await mkdir(tmpDir(), { recursive: true, mode: 0o700 });
    out = createWriteStream(temp, { flags: 'wx', mode: 0o600 });
    const failed = new Promise<never>((_, reject) => out!.once('error', reject));
    failed.catch(() => {});
    await checkedBytes(oid, size, body, async (chunk) => {
      if (!out!.write(chunk)) await Promise.race([new Promise((r) => out!.once('drain', r)), failed]);
    });
    await Promise.race([new Promise<void>((r) => out!.end(() => r())), failed]);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await rename(temp, target);
    return { stored: true };
  } finally {
    reserved -= size;
    // A failed or aborted upload must not keep its file open: an unlinked open file still holds its disk space.
    if (out && !out.closed) await new Promise<void>((r) => { out!.once('close', () => r()); out!.destroy(); });
    await rm(temp, { force: true });
  }
}

/** Remove partial uploads left by an earlier daemon process (called at startup). */
export async function sweepLfsIncoming(): Promise<void> { await rm(tmpDir(), { recursive: true, force: true }); }
