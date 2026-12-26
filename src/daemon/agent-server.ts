// Agent-facing API on a Unix socket. Deliberately has no approve/reject/edit routes.

import { createServer, type Server } from 'node:http';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { paths } from '../shared/paths.ts';
import { Gate, HttpError, MAX_WAITERS } from './gate.ts';
import { readJson, requestUrl, sendError, sendJson } from './http.ts';
import { daemonCapabilityCatalog } from '../shared/capabilities.ts';
import { LfsStoreError, receiveLfsObject, touchLfsObject } from './lfs-store.ts';
import { LFS_OID_RE } from '../shared/lfs.ts';
import { REPO_RE } from '../shared/validate.ts';
import { SECRET_SET_UNAVAILABLE } from '../shared/secret-input.ts';
import { readRest } from './secret-upload.ts';
import { signedIn } from './github.ts';

const MAX_SUBMISSION = 46 * 1024 * 1024; // bounded git bundles (32 MiB binary), fields and context
const MAX_WAIT_MS = 5 * 60_000;
const MAX_CONCURRENT_UPLOADS = 3;
const LFS_UPLOAD_DEADLINE_MS = 60 * 60_000;

export async function startAgentServer(gate: Gate): Promise<Server> {
  await mkdir(paths.agentDir, { recursive: true, mode: 0o700 });
  await rm(paths.socket, { force: true });

  let uploads = 0;
  const server = createServer(async (req, res) => {
    try {
      const url = requestUrl(req, 'http://agent');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/capabilities') return sendJson(res, 200, daemonCapabilityCatalog());
      // For `gh-gate doctor`: only yes or no, never which account.
      if (req.method === 'GET' && url.pathname === '/signed-in') return sendJson(res, 200, { signedIn: await signedIn().catch((e) => { throw new HttpError(503, e.message); }) });
      if (req.method === 'GET' && url.pathname === '/approvals') {
        if (url.searchParams.getAll('repo').length !== 1 || [...url.searchParams.keys()].some(key => key !== 'repo')) throw new HttpError(400, 'supply exactly one repo query parameter');
        return sendJson(res, 200, await gate.repositoryApprovals(url.searchParams.get('repo')));
      }
      if (req.method === 'GET' && url.pathname === '/requests') {
        if (url.searchParams.getAll('repo').length !== 1 || [...url.searchParams.keys()].some(key => key !== 'repo')) throw new HttpError(400, 'supply exactly one repo query parameter');
        return sendJson(res, 200, await gate.repositoryRequests(url.searchParams.get('repo')));
      }
      if (req.method === 'GET' && url.pathname === '/templates') return sendJson(res, 200, await gate.repositoryTemplates(url.searchParams.get('repo') ?? '', url.searchParams.get('kind') as any, url.searchParams.get('headRepo') ?? undefined));
      if (req.method === 'GET' && url.pathname === '/pr-fork-pins') {
        return sendJson(res, 200, await gate.forkHeadPins(url.searchParams.get('repo') ?? '', url.searchParams.get('headRepo') ?? '', url.searchParams.get('head') ?? '', url.searchParams.get('base') ?? ''));
      }
      if (req.method === 'POST' && url.pathname === '/secret-input') {
        res.setHeader('Connection', 'close'); // Rejected/incomplete frames cannot leave a reusable body stream.
        try {
          if (!gate.secretInputEnabled) throw new HttpError(503, SECRET_SET_UNAVAILABLE);
          const r = await gate.secretUploads.receive(req, res, 'submit', (metadata, bytes, signal) => gate.submitSecret(metadata, bytes!, signal));
          return sendJson(res, 201, gate.waitResult(r));
        } catch (e) { await readRest(req); throw e; }
      }
      if (req.method === 'POST' && url.pathname === '/requests') {
        // Cap bodies being buffered at once, before reading any of them (memory exhaustion).
        if (uploads >= MAX_CONCURRENT_UPLOADS) throw new HttpError(429, 'gh-gate is busy receiving other requests; retry in a minute');
        uploads++;
        let body: any;
        // Absolute deadline: a client trickling bytes must not hold an upload slot forever.
        const deadline = setTimeout(() => req.destroy(new Error('upload took too long')), 120_000);
        try { body = await readJson(req, MAX_SUBMISSION); } finally { uploads--; clearTimeout(deadline); }
        const r = await gate.submit(body);
        return sendJson(res, 201, { ...gate.waitResult(r), base: r.draft.base });
      }
      if (parts[0] === 'lfs' && parts.length === 2 && (req.method === 'GET' || req.method === 'PUT')) {
        // Git LFS objects for a later push to one repository: content-addressed, so a stored object is exactly its oid's bytes.
        const repo = url.searchParams.get('repo') ?? '', oid = parts[1], size = Number(url.searchParams.get('size'));
        if (!LFS_OID_RE.test(oid) || !/^\d{1,16}$/.test(url.searchParams.get('size') ?? '')) throw new HttpError(400, 'supply a sha256 oid and its size');
        if (repo.length > 200 || !REPO_RE.test(repo)) throw new HttpError(400, 'name the repository of the push; this gh-gate command is older than the approval service, so use its installed version');
        const repositoryId = await gate.lfsRepository(repo);
        // A present object is marked as used, so cleanup cannot remove it between this check and the push.
        if (req.method === 'GET') return sendJson(res, 200, { oid, size, present: await touchLfsObject(oid, size, repositoryId) });
        if (uploads >= MAX_CONCURRENT_UPLOADS) throw new HttpError(429, 'gh-gate is busy receiving other requests; retry in a minute');
        uploads++;
        const deadline = setTimeout(() => req.destroy(new Error('upload took too long')), LFS_UPLOAD_DEADLINE_MS);
        try {
          const { stored } = await receiveLfsObject(oid, size, req, repositoryId);
          return sendJson(res, stored ? 201 : 200, { oid, size, present: true });
        } catch (e) { throw e instanceof LfsStoreError ? new HttpError(e.status, e.message) : e; }
        finally { uploads--; clearTimeout(deadline); }
      }
      if (parts[0] === 'requests' && parts.length >= 2 && /^[0-9a-f]{12}$/.test(parts[1])) {
        const id = parts[1];
        if (parts.length === 3 && parts[2] === 'recovery' && req.method === 'GET') return sendJson(res, 200, await gate.inspectRecovery(id, 'agent'));
        if (parts.length === 3 && parts[2] === 'recover' && req.method === 'POST') return sendJson(res, 201, gate.waitResult(await gate.recover(id, await readJson(req, 4096), 'agent')));
        if (req.method === 'GET' && parts.length === 3 && parts[2] === 'bundle') {
          // Gated fetch transfer: stream the daemon-built bundle; no size cap from the JSON paths.
          const { file, size } = await gate.fetchBundle(id);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size });
          const stream = createReadStream(file);
          stream.on('error', () => res.destroy());
          res.on('close', () => stream.destroy());
          stream.pipe(res);
          return;
        }
        if (req.method === 'GET' && parts.length === 4 && parts[2] === 'lfs' && LFS_OID_RE.test(parts[3])) {
          // A Git LFS object a completed fetch listed: downloaded from GitHub on first request, then streamed.
          const { file, size } = await gate.fetchLfsObject(id, parts[3]);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size });
          const stream = createReadStream(file);
          stream.on('error', () => res.destroy());
          res.on('close', () => stream.destroy());
          stream.pipe(res);
          return;
        }
        if (req.method === 'GET' && parts.length === 2) {
          return sendJson(res, 200, await gate.wait(id, 0));
        }
        if (req.method === 'GET' && parts[2] === 'wait') {
          const ms = Math.min(Math.max(Number(url.searchParams.get('timeout') ?? 60) * 1000 || 0, 0), MAX_WAIT_MS);
          const ac = new AbortController();
          res.on('close', () => ac.abort()); // client went away: drop the listener now
          return sendJson(res, 200, await gate.wait(id, ms, ac.signal));
        }
        if (req.method === 'POST' && parts[2] === 'cancel') {
          return sendJson(res, 200, gate.waitResult(await gate.cancel(id)));
        }
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      sendError(res, e);
    }
  });
  server.requestTimeout = 0; // long polls
  // Well above the waiters, so that one too many is told so (429) instead of being cut off.
  server.maxConnections = 4 * MAX_WAITERS;
  server.headersTimeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.socket, () => resolve());
  });
  await chmod(paths.socket, 0o600);
  return server;
}
