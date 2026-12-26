// Stage the Git LFS objects of a push with the daemon before submitting it. git bundles carry
// only git objects; LFS file contents live in the local LFS store (.git/lfs/objects). The daemon
// decides from the pushed commits which objects it needs; this sends every local one the pushed
// range names, and the daemon accepts each only if its bytes hash to its oid.

import { request } from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { run } from '../shared/exec.ts';
import { paths } from '../shared/paths.ts';
import { unreachable } from './unreachable.ts';
import { MAX_LFS_OBJECTS, MAX_LFS_OBJECT_BYTES, MAX_POINTER_BYTES, lfsObjectPath, parseLfsPointer, type LfsPointer } from '../shared/lfs.ts';

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

async function gitText(args: string[], input?: string, maxStdout: number | null = 8 * 1024 * 1024, cwd?: string): Promise<{ code: number; stdout: string; stdoutBytes: Buffer; stderr: string; truncated: boolean }> {
  return run('git', args, { input, maxStdout, cwd });
}

/** LFS pointers in the objects `refs` bring in beyond `exclude`, sorted by oid. */
export async function localLfsPointers(refs: string[], exclude: string[]): Promise<LfsPointer[]> {
  const listed = await gitText(['rev-list', '--objects', '--no-object-names', ...refs, ...exclude.map((sha) => `^${sha}`), '--'], undefined, null);
  if (listed.code !== 0) throw new Error(`cannot list pushed objects: ${listed.stderr.trim()}`);
  const shas = listed.stdout.split('\n').filter((line) => SHA_RE.test(line));
  if (!shas.length) return [];
  const checked = await gitText(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], shas.join('\n') + '\n', null);
  if (checked.code !== 0) throw new Error(`cannot inspect pushed objects: ${checked.stderr.trim()}`);
  const small = checked.stdout.split('\n').map((l) => l.split(' ')).filter(([sha, type, size]) => SHA_RE.test(sha) && type === 'blob' && Number(size) <= MAX_POINTER_BYTES).map(([sha]) => sha);
  if (!small.length) return [];
  const blobs = await gitText(['cat-file', '--batch'], small.join('\n') + '\n', null);
  if (blobs.code !== 0) throw new Error(`cannot read pushed objects: ${blobs.stderr.trim()}`);
  const out = new Map<string, LfsPointer>();
  const bytes = blobs.stdoutBytes;
  for (let pos = 0; pos < bytes.length;) {
    const eol = bytes.indexOf(0x0a, pos);
    if (eol < 0) break;
    const [, type, size] = bytes.subarray(pos, eol).toString('latin1').split(' ');
    // A "<sha> missing" line (partial clone) has no content and no trailing newline.
    if (type !== 'blob') { pos = eol + 1; continue; }
    const length = Number(size);
    const pointer = parseLfsPointer(bytes.subarray(eol + 1, eol + 1 + length));
    if (pointer) out.set(pointer.oid, pointer);
    pos = eol + 1 + length + 1;
  }
  return [...out.values()].sort((a, b) => a.oid < b.oid ? -1 : 1);
}

/** The local LFS objects directory: lfs.storage if configured (relative to the git dir), else <common dir>/lfs. */
async function localLfsRoot(cwd?: string): Promise<string> {
  const common = (await gitText(['rev-parse', '--path-format=absolute', '--git-common-dir'], undefined, undefined, cwd)).stdout.trim();
  if (!common) throw new Error('not in a git repository');
  const configured = (await gitText(['config', '--get', 'lfs.storage'], undefined, undefined, cwd)).stdout.trim();
  return configured ? (isAbsolute(configured) ? configured : resolve(common, configured)) : join(common, 'lfs');
}

function daemon(method: 'GET' | 'PUT', repo: string, oid: string, size: number, file?: string): Promise<{ status: number; json: any }> {
  return new Promise((done, fail) => {
    const req = request({ socketPath: paths.socket, method, path: `/lfs/${oid}?size=${size}&repo=${encodeURIComponent(repo)}`, headers: file ? { 'Content-Type': 'application/octet-stream', 'Content-Length': size } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => { if (chunks.length < 64) chunks.push(c); });
      res.on('error', fail);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { done({ status: res.statusCode ?? 0, json: JSON.parse(text) }); } catch { done({ status: res.statusCode ?? 0, json: { error: text } }); }
      });
    });
    req.on('error', (e: NodeJS.ErrnoException) => fail(unreachable(e)));
    if (!file) { req.end(); return; }
    const stream = createReadStream(file);
    stream.on('error', (e) => req.destroy(e));
    stream.pipe(req);
  });
}

const mib = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MiB`;

/**
 * Send the daemon every local LFS object that the pushed range names and that no push to `repo` sent it yet.
 * Objects missing locally are skipped: the daemon accepts them only if GitHub already has them.
 */
export async function stageLfs(repo: string, refs: string[], exclude: string[], note: (text: string) => void): Promise<void> {
  const pointers = await localLfsPointers(refs, exclude);
  if (!pointers.length) return;
  if (pointers.length > MAX_LFS_OBJECTS) throw new Error(`this push names ${pointers.length} Git LFS objects (at most ${MAX_LFS_OBJECTS}); split it`);
  const dir = join(await localLfsRoot(), 'objects');
  const local: { pointer: LfsPointer; file: string }[] = [];
  for (const pointer of pointers) {
    const file = join(dir, lfsObjectPath(pointer.oid));
    const s = await stat(file).catch(() => null);
    if (s?.isFile() && s.size === pointer.size) local.push({ pointer, file });
  }
  const send: typeof local = [];
  for (const entry of local) {
    if (entry.pointer.size > MAX_LFS_OBJECT_BYTES) throw new Error(`Git LFS object ${entry.pointer.oid.slice(0, 12)} is larger than ${MAX_LFS_OBJECT_BYTES / 1024 ** 3} GiB`);
    const { status, json } = await daemon('GET', repo, entry.pointer.oid, entry.pointer.size);
    if (status !== 200) throw new Error(`gh-gate refused the Git LFS check: ${json.error ?? `HTTP ${status}`}`);
    if (!json.present) send.push(entry);
  }
  const skipped = pointers.length - local.length;
  if (skipped) note(`gh-gate: ${skipped} Git LFS object(s) are not in the local LFS store; the push is approved only if GitHub already has them.\n`);
  if (!send.length) return;
  note(`gh-gate: sending ${send.length} Git LFS object(s) (${mib(send.reduce((sum, e) => sum + e.pointer.size, 0))}) to gh-gate...\n`);
  for (const entry of send) {
    for (let attempt = 0; ; attempt++) {
      const { status, json } = await daemon('PUT', repo, entry.pointer.oid, entry.pointer.size, entry.file);
      if (status === 200 || status === 201) break;
      // Only the "busy" refusal happens before anything is read; retry it for a few minutes.
      if (status === 429 && attempt < 30) { await new Promise((r) => setTimeout(r, 10_000)); continue; }
      throw new Error(`gh-gate refused Git LFS object ${entry.pointer.oid.slice(0, 12)}: ${json.error ?? `HTTP ${status}`}`);
    }
  }
}

/** Download one listed object of a completed gated fetch into `temp`, checking its size and hash. */
function downloadLfs(id: string, object: LfsPointer, temp: string): Promise<void> {
  return new Promise((done, fail) => {
    const req = request({ socketPath: paths.socket, method: 'GET', path: `/requests/${id}/lfs/${object.oid}` }, (res) => {
      if (res.statusCode !== 200) {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => { if (chunks.length < 64) chunks.push(c); });
        res.on('end', () => {
          let message = `HTTP ${res.statusCode}`;
          try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')).error ?? message; } catch {}
          fail(new Error(message));
        });
        return;
      }
      const hash = createHash('sha256'), out = createWriteStream(temp, { flags: 'wx', mode: 0o644 });
      let size = 0, failed = false;
      const stop = (e: Error) => { if (failed) return; failed = true; res.destroy(); out.destroy(); fail(e); };
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > object.size) return stop(new Error('larger than announced'));
        hash.update(c);
        if (!out.write(c)) { res.pause(); out.once('drain', () => res.resume()); }
      });
      res.on('aborted', () => stop(new Error('download interrupted')));
      res.on('error', stop);
      out.on('error', stop);
      res.on('end', () => {
        if (failed) return;
        out.end(() => size === object.size && hash.digest('hex') === object.oid ? done() : fail(new Error('incomplete or corrupt download')));
      });
    });
    req.on('error', fail);
    req.end();
  });
}

/**
 * After an approved gated fetch: put the Git LFS objects of the fetched tips that the local LFS
 * store lacks into it, so checkout, merge and rebase find them without network access. Failures
 * are reported, not fatal: the git objects are already applied. Returns how many were added.
 */
export async function receiveLfs(cwd: string, id: string, lfs: { objects: LfsPointer[]; truncated: boolean } | undefined, note: (text: string) => void): Promise<number> {
  if (!lfs) return 0;
  if (lfs.truncated) note(`gh-gate: the fetched branch has too many Git LFS files to transfer through gh-gate (more than the per-fetch limit); fetch fewer refs or ask the human.\n`);
  if (!lfs.objects.length) return 0;
  const root = await localLfsRoot(cwd);
  const wanted: LfsPointer[] = [];
  for (const o of lfs.objects) {
    const s = await stat(join(root, 'objects', lfsObjectPath(o.oid))).catch(() => null);
    if (!s?.isFile() || s.size !== o.size) wanted.push(o);
  }
  if (!wanted.length) return 0;
  note(`gh-gate: downloading ${wanted.length} Git LFS object(s) (${mib(wanted.reduce((sum, o) => sum + o.size, 0))}) through gh-gate...\n`);
  await mkdir(join(root, 'tmp'), { recursive: true });
  const failures: string[] = [];
  for (const o of wanted) {
    const temp = join(root, 'tmp', `gh-gate-${o.oid}-${randomBytes(6).toString('hex')}`);
    try {
      await downloadLfs(id, o, temp);
      const target = join(root, 'objects', lfsObjectPath(o.oid));
      await mkdir(join(target, '..'), { recursive: true });
      await rename(temp, target);
    } catch (e) {
      failures.push(`${o.oid.slice(0, 12)}: ${(e as Error).message}`);
    } finally { await rm(temp, { force: true }); }
  }
  if (failures.length) note(`gh-gate: ${failures.length} Git LFS object(s) could not be downloaded (${failures.slice(0, 3).join('; ')}); files that use them stay LFS pointers until they are fetched.\n`);
  return wanted.length - failures.length;
}
