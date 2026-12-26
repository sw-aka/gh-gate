// Read-only check of which Git LFS objects a repository's LFS server already holds, through the
// LFS batch API (download operation, no transfer). The request goes only to the fixed github.com
// origin with the credential git-lfs itself would send (gh's helper: x-access-token + token).

import { stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LFS_OID_RE, lfsObjectPath, type LfsPointer } from '../shared/lfs.ts';
import { remoteUrl } from './git.ts';
import { githubToken } from './github.ts';
import { lfsStoreLimits, stageLfsObject } from './lfs-store.ts';

const BATCH_SIZE = 100;
const BATCH_TIMEOUT_MS = 60_000;
const MAX_BATCH_RESPONSE = 4 * 1024 * 1024;
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** Test seam: the token source (production reads the stored login). */
export const lfsRemoteDeps = { token: githubToken, fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) };

/** One LFS batch API call for up to BATCH_SIZE objects; returns the server's answer per oid. */
async function batch(repo: string, operation: 'download', objects: LfsPointer[], login = true): Promise<Map<string, any>> {
  const token = login ? await lfsRemoteDeps.token() : null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BATCH_TIMEOUT_MS);
  let body: any;
  try {
    let response: Response;
    try {
      response = await lfsRemoteDeps.fetch(`https://github.com/${repo}.git/info/lfs/objects/batch`, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: {
          Accept: 'application/vnd.git-lfs+json', 'Content-Type': 'application/vnd.git-lfs+json', 'User-Agent': 'gh-gate',
          ...(token === null ? {} : { Authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` }),
        },
        body: JSON.stringify({ operation, transfers: ['basic'], objects: objects.map((o) => ({ oid: o.oid, size: o.size })) }),
      });
    } catch {
      // Fetch errors can carry request details; never forward them.
      throw new Error(controller.signal.aborted ? 'GitHub LFS request timed out' : 'GitHub LFS request failed (redirects are forbidden)');
    }
    if (!response.ok) throw new Error(`GitHub LFS request failed (HTTP ${response.status})`);
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    const reader = response.body?.getReader();
    for (;;) {
      const next = reader ? await reader.read().catch(() => { throw new Error('GitHub LFS response failed'); }) : { done: true as const, value: undefined };
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_BATCH_RESPONSE) throw new Error('GitHub LFS response exceeds the size limit');
      chunks.push(next.value);
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (e) {
    throw e instanceof SyntaxError ? new Error('GitHub LFS returned invalid JSON') : e;
  } finally { clearTimeout(timer); controller.abort(); }
  const answered = new Map<string, any>();
  for (const o of Array.isArray(body?.objects) ? body.objects : []) if (typeof o?.oid === 'string') answered.set(o.oid, o);
  return answered;
}

const fileRemote = (repo: string) => { const url = remoteUrl(repo); return url.startsWith('file://') ? fileURLToPath(url) : null; };
function checkRepo(repo: string, objects: LfsPointer[]) {
  if (!REPO_RE.test(repo) || objects.some((o) => !LFS_OID_RE.test(o.oid) || !Number.isSafeInteger(o.size) || o.size < 0)) throw new Error('invalid LFS request');
  if (!fileRemote(repo) && remoteUrl(repo) !== `https://github.com/${repo}.git`) throw new Error('unexpected remote URL for an LFS request');
}

/** The oids of `objects` that the repository's LFS server does not have. */
export async function lfsMissingOnRemote(repo: string, objects: LfsPointer[]): Promise<Set<string>> {
  checkRepo(repo, objects);
  const missing = new Set<string>();
  const local = fileRemote(repo);
  if (local) {
    // Test remotes (GH_GATE_REMOTE_TEMPLATE): git-lfs's file transfer keeps objects in <remote>/lfs/objects.
    for (const o of objects) {
      const s = await stat(join(local, 'lfs', 'objects', lfsObjectPath(o.oid))).catch(() => null);
      if (!s?.isFile() || s.size !== o.size) missing.add(o.oid);
    }
    return missing;
  }
  for (let i = 0; i < objects.length; i += BATCH_SIZE) {
    const chunk = objects.slice(i, i + BATCH_SIZE);
    const answered = await batch(repo, 'download', chunk);
    for (const o of chunk) {
      const a = answered.get(o.oid);
      // Present: the server offers a download. A 404 (or 410/422 for a size mismatch) means it lacks this object.
      if (a?.actions?.download && !a.error) continue;
      if (a?.error && [404, 410, 422].includes(a.error.code)) { missing.add(o.oid); continue; }
      throw new Error(`GitHub LFS gave no answer for object ${o.oid.slice(0, 12)}`);
    }
  }
  return missing;
}

/**
 * Download one object from the repository's LFS server into the daemon's store. The store keeps
 * it only if its bytes hash to the oid, so a wrong or tampered download is discarded.
 * GitHub is asked also when the store has the object (`stored`): a repository can name an object that
 * only another, private one holds. With `login: false` it is asked without a login.
 */
export async function downloadLfsObject(repo: string, object: LfsPointer, { login = true, stored = false } = {}): Promise<void> {
  checkRepo(repo, [object]);
  const local = fileRemote(repo);
  if (local) {
    const file = join(local, 'lfs', 'objects', lfsObjectPath(object.oid));
    // Opened only when it is read: a stream that fails before anybody listens ends the process.
    await stageLfsObject(object.oid, object.size, (async function* () { yield* createReadStream(file) as AsyncIterable<Buffer>; })());
    return;
  }
  const answer = (await batch(repo, 'download', [object], login)).get(object.oid);
  const action = answer?.actions?.download;
  if (answer?.error || typeof action?.href !== 'string' || !action.href.startsWith('https://')) throw new Error(`GitHub LFS has no download for object ${object.oid.slice(0, 12)}${answer?.error?.code ? ` (code ${answer.error.code})` : ''}`);
  if (stored) return;
  const headers: Record<string, string> = { 'User-Agent': 'gh-gate' };
  for (const [k, v] of Object.entries(action.header ?? {})) if (typeof v === 'string' && /^[A-Za-z0-9-]+$/.test(k)) headers[k] = v;
  const controller = new AbortController();
  // A stalled transfer is cut off; a moving one may take as long as it needs.
  let timer = setTimeout(() => controller.abort(), BATCH_TIMEOUT_MS);
  try {
    let response: Response;
    try { response = await lfsRemoteDeps.fetch(action.href, { headers, redirect: 'error', signal: controller.signal }); }
    catch { throw new Error(controller.signal.aborted ? 'Git LFS download timed out' : 'Git LFS download failed (redirects are forbidden)'); }
    if (!response.ok || !response.body) throw new Error(`Git LFS download failed (HTTP ${response.status})`);
    const body = response.body;
    async function* chunks() {
      for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(timer); timer = setTimeout(() => controller.abort(), BATCH_TIMEOUT_MS);
        yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      }
    }
    await stageLfsObject(object.oid, object.size, chunks(), undefined, login ? undefined : lfsStoreLimits.bytes * lfsStoreLimits.publicShare);
  } finally { clearTimeout(timer); controller.abort(); }
}
