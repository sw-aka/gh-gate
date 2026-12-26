// Human-only SSH stdio bridge. Never exposed through the agent socket.
import { plainLine } from '../shared/hidden-text.ts';
import { createServer, request, type Server, type ServerResponse } from 'node:http';
import { limitConnections } from '../shared/connections.ts';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { paths } from '../shared/paths.ts';
import { PAGE_BODY_LIMIT } from '../shared/page-limits.ts';
import { summaryRepository } from '../shared/history.ts';
import { helloResponse, mintLoginToken, safeEqual } from '../shared/auth.ts';

const LIMIT = 4 * 1024 * 1024;
/** Seconds between snapshots while nothing changes. An app from before heartbeats gives up after 10. */
const QUIET_S = 5;
/** What an app may ask for instead, once `ready` offered it. */
const MAX_QUIET_S = 25;
/** The daemon answers these two, and everything outside /api/, without a login. It reads the path without its dots, so this does too. */
const needsLogin = (url: string): boolean => { const { pathname } = new URL(url, 'http://127.0.0.1'); return pathname.startsWith('/api/') && !['/api/hello', '/api/login'].includes(pathname); };
const fail = () => new Error('Companion disconnected. Check SSH and the gh-gate daemon, then reconnect.');
const exact = (v: any, keys: string[]) => v && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
// The app accepts only this shape (at most 40 characters), so anything else is left out.
const timestamp = (s: unknown): s is string => typeof s === 'string' && s.length <= 40
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(s) && Number.isFinite(Date.parse(s));

export async function* companionMessages(input: Readable): AsyncGenerator<any> {
  let buffer = Buffer.alloc(0);
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    // Bound before concatenating an untrusted chunk; several small lines per chunk are OK.
    for (let start = 0; start < bytes.length;) {
      const end = bytes.indexOf(10, start), stop = end < 0 ? bytes.length : end;
      if (buffer.length + stop - start > 4096) throw fail();
      buffer = Buffer.concat([buffer, bytes.subarray(start, stop)]);
      start = stop + 1;
      if (end >= 0) {
        try { yield JSON.parse(buffer.toString('utf8')); } catch { throw fail(); }
        buffer = Buffer.alloc(0);
      }
    }
  }
  if (buffer.length) throw fail();
}

/** Project only pending display fields; no bodies, credentials or agent commands. */
export function companionPending(value: any): any[] {
  if (!Array.isArray(value) || value.length > 10000) throw fail();
  const seen = new Set<string>();
  return value.filter(r => r?.status === 'pending').map(r => {
    // The repository that is written to: a fork's or a sync's destination, as in the inbox.
    const repo: unknown = summaryRepository(r);
    if (!/^[0-9a-f]{12}$/.test(r.id) || seen.has(r.id) || typeof repo !== 'string'
      || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo) || repo.length > 200) throw fail();
    seen.add(r.id);
    const prAction = r.draft?.draft === true ? 'Create draft pull request' : 'Create pull request';
    const operation = r.type === 'pr.create' && r.headRepo && r.head
      ? `${prAction} from ${r.headRepo}:${r.head}`
      : r.operation?.spec?.title || (r.type === 'pr.create' ? prAction : r.type);
    return { id: r.id, repo, title: plainLine(r.draft?.title || r.operation?.draft?.title, 160),
      operation: plainLine(operation, 100),
      ...(timestamp(r.createdAt) ? { createdAt: r.createdAt } : {}) };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

export async function runCompanionBridge(input: Readable, output: Writable, options: { pollMs?: number; quietS?: number; readTimeoutMs?: number } = {}): Promise<void> {
  const pollMs = options.pollMs ?? 2000;
  const messages = companionMessages(input)[Symbol.asyncIterator]();
  const abort = new AbortController();
  let proxy: Server | undefined;
  const active = new Set<ReturnType<typeof request>>();
  const emit = (body: unknown) => new Promise<void>((resolve, reject) => {
    output.write(JSON.stringify(body) + '\n', e => e ? reject(fail()) : resolve());
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let logout: (() => Promise<unknown>) | undefined;
  const ended = new Promise<never>((_, reject) => {
    abort.signal.addEventListener('abort', () => reject(fail()), { once: true });
  });
  ended.catch(() => {});
  try {
    const first = await Promise.race([messages.next(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(fail()), 10000);
    })]);
    clearTimeout(timer);
    const init = first.value;
    if (first.done || !exact(init, ['type', 'version', 'localPort', 'challenge']) || init.type !== 'init' || init.version !== 1
      || !Number.isSafeInteger(init.localPort) || init.localPort < 1024 || init.localPort > 65535
      || !/^[0-9a-f]{32}$/.test(init.challenge)) throw fail();
    // The secret before the port: see writeLoginFiles.
    const secret = (await readFile(paths.uiSecret, 'utf8')).trim();
    const portText = (await readFile(paths.uiPort, 'utf8')).trim(), port = Number(portText);
    if (!/^[a-f0-9]{64}$/.test(secret) || !/^\d{1,5}$/.test(portText) || port < 1 || port > 65535) throw fail();
    const remoteHost = `127.0.0.1:${port}`, remoteOrigin = `http://${remoteHost}`;
    const localHost = `127.0.0.1:${init.localPort}`, localOrigin = `http://${localHost}`;
    const unchanged = async () => {
      if ((await readFile(paths.uiSecret, 'utf8')).trim() !== secret || (await readFile(paths.uiPort, 'utf8')).trim() !== portText) throw fail();
    };
    const json = (method: string, path: string, body?: unknown, session?: string, waitS = 0): Promise<any> => new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = request({ host: '127.0.0.1', port, method, path, signal: abort.signal, timeout: 5000 + waitS * 1000,
        headers: { Host: remoteHost, Origin: remoteOrigin, ...(session ? { Authorization: `Bearer ${session}` } : {}),
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
        let length = 0; const chunks: Buffer[] = [];
        res.on('data', c => { length += c.length; if (length > LIMIT) req.destroy(fail()); else chunks.push(c); });
        res.on('error', () => reject(fail()));
        res.on('end', () => {
          try { if (res.statusCode !== 200) throw fail(); resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(fail()); }
        });
      });
      active.add(req); req.on('close', () => active.delete(req));
      // Waking from sleep ends both timers of a wait at once: the answer gets a moment to arrive.
      let grace = waitS > 0;
      req.on('timeout', () => { if (grace) { grace = false; req.setTimeout(5000); } else req.destroy(fail()); });
      req.on('error', () => reject(fail())); req.end(data);
    });
    const prove = async () => {
      await unchanged();
      const challenge = randomBytes(16).toString('hex');
      const r = await json('GET', `/api/hello?c=${challenge}`);
      if (typeof r.mac !== 'string' || !safeEqual(r.mac, helloResponse(secret, challenge))) throw fail();
    };
    await prove();
    // This session only reads the inbox: the daemon refuses it any write. It never leaves this helper
    // and is ended when the helper stops.
    const login = await json('POST', '/api/login', { token: mintLoginToken(secret, 60000), readOnly: true });
    if (!/^[a-f0-9]{64}$/.test(login.session)) throw fail();
    // Prove the daemon first, as every other use of the session does: never hand it to whatever took a stale port.
    logout = async () => { await prove(); return json('POST', '/api/logout', {}, login.session); };
    // Logins that the daemon accepted: their requests keep their connection when others take all places.
    const accepted = new Set<string>();
    let signedInAnswer = (_res: ServerResponse) => {};
    proxy = createServer(async (req, res) => {
      req.on('error', () => res.destroy());
      try {
        if (req.headers.host !== localHost || !req.url?.startsWith('/') || req.url.startsWith('//')
          || (req.headers.origin !== undefined && req.headers.origin !== localOrigin)
          || (!['GET', 'HEAD'].includes(req.method ?? '') && req.headers.origin !== localOrigin)) {
          res.writeHead(403); res.end('Invalid companion origin'); return;
        }
        // A refused body is read to its end and dropped, so the page can receive the answer.
        const tooLarge = () => { res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ error: 'request body too large' })); };
        if (Number(req.headers['content-length']) > PAGE_BODY_LIMIT) { req.resume().once('end', tooLarge); return; }
        const login = String(req.headers.authorization ?? '');
        if (accepted.has(login)) signedInAnswer(res);
        await prove();
        // Only translate the validated browser origin. Preserve normal session/CSRF checks.
        const headers = { ...req.headers, host: remoteHost, ...(req.headers.origin ? { origin: remoteOrigin } : {}) };
        for (const name of ['connection', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']) delete headers[name];
        // Only a read may time out. An approval checks GitHub before it answers, which can take minutes, and
        // the daemon finishes it anyway: giving up here would show an accepted approval as failed.
        const timeout = ['GET', 'HEAD'].includes(req.method ?? '') ? options.readTimeoutMs ?? 30000 : 0;
        let count = 0, refused = false;
        const upstream = request({ host: '127.0.0.1', port, path: req.url, method: req.method,
          headers, signal: abort.signal, timeout }, reply => {
          if (login && reply.statusCode === 200 && needsLogin(req.url!)) {
            accepted.add(login);
            if (accepted.size > 64) accepted.delete(accepted.values().next().value!);
          }
          const headers = { ...reply.headers }; delete headers['set-cookie']; delete headers.connection;
          res.writeHead(reply.statusCode ?? 502, headers); reply.pipe(res);
          reply.on('error', () => res.destroy());
        });
        active.add(upstream); upstream.on('close', () => active.delete(upstream));
        upstream.on('timeout', () => upstream.destroy(fail()));
        upstream.on('error', () => { if (refused) return; if (!res.headersSent) { res.writeHead(502); res.end('Companion upstream unavailable'); } else res.destroy(); });
        res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
        req.on('aborted', () => upstream.destroy());
        req.on('data', c => {
          count += c.length;
          if (refused || count <= PAGE_BODY_LIMIT) return;
          refused = true;
          req.unpipe(upstream); upstream.destroy();
          if (res.headersSent) res.destroy(); else tooLarge();
          req.resume();
        });
        req.pipe(upstream);
      } catch { if (!res.headersSent) { res.writeHead(502); res.end('Reconnect the companion'); } else res.destroy(); }
    });
    signedInAnswer = limitConnections(proxy);
    proxy.on('upgrade', (_req, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => { proxy!.once('error', reject); proxy!.listen(0, '127.0.0.1', resolve); });
    await emit({ type: 'ready', version: 1, remotePort: (proxy.address() as any).port,
      challenge: init.challenge, proof: helloResponse(secret, init.challenge), heartbeat: MAX_QUIET_S });
    let ids = new Set<string>(), quietS = options.quietS ?? QUIET_S;
    const poll = async () => {
      let change = 0, sent = '', sentAt = 0;
      for (;;) {
        await prove();
        const left = sentAt + quietS * 1000 - performance.now(), waitS = sent ? Math.max(0, Math.ceil(left / 1000)) : 0;
        const answer = await json('GET', `/api/companion/pending?after=${change}&wait=${waitS}`, undefined, login.session, waitS);
        // A daemon from before the wait ignores it and answers at once with the bare list.
        const waited = !Array.isArray(answer);
        if (waited && !Number.isSafeInteger(answer?.change)) throw fail();
        if (waited) change = answer.change;
        const rows = companionPending(waited ? answer.pending : answer), text = JSON.stringify(rows);
        ids = new Set(rows.map(r => r.id));
        if (text !== sent || performance.now() - sentAt >= quietS * 1000) {
          await emit({ type: 'snapshot', pending: rows });
          sent = text; sentAt = performance.now();
        }
        // The short pause joins the many saves of one request being prepared.
        await Promise.race([new Promise(r => { timer = setTimeout(r, waited ? Math.min(200, pollMs) : pollMs); }), ended]);
      }
    };
    const commands = async () => {
      for (;;) {
        const next = await messages.next(); if (next.done) return;
        const cmd = next.value;
        if (exact(cmd, ['type', 'seconds']) && cmd.type === 'heartbeat' && Number.isSafeInteger(cmd.seconds) && cmd.seconds >= 1 && cmd.seconds <= MAX_QUIET_S) {
          quietS = cmd.seconds; continue;
        }
        if (!exact(cmd, ['type', 'id', 'nonce']) || cmd.type !== 'open' || !/^[a-f0-9]{32}$/.test(cmd.nonce)
          || (cmd.id !== null && (typeof cmd.id !== 'string' || !/^[a-f0-9]{12}$/.test(cmd.id)))) throw fail();
        await prove();
        // A clicked notification may already have been resolved on the Pro. Open
        // its request page anyway; the UI shows current status, never auto-approves.
        if (cmd.id !== null && !ids.has(cmd.id)) {
          const current = await json('GET', `/api/requests/${cmd.id}`, undefined, login.session);
          if (current.id !== cmd.id) throw fail();
        }
        await unchanged();
        await emit({ type: 'open', nonce: cmd.nonce, token: mintLoginToken(secret, 60000), route: cmd.id ? `/r/${cmd.id}` : '/' });
      }
    };
    await Promise.race([poll(), commands()]);
  } catch { throw fail(); }
  finally {
    clearTimeout(timer);
    await logout?.().catch(() => {});
    abort.abort();
    input.destroy();
    for (const req of active) req.destroy();
    proxy?.closeAllConnections();
    if (proxy?.listening) await new Promise<void>(r => proxy!.close(() => r()));
  }
}
