import { SECRET_SET_UNAVAILABLE } from '../shared/secret-input.ts';
import { readRest } from './secret-upload.ts';
import { checkedOldAsset } from './release-upload.ts';
// Human-facing review UI on 127.0.0.1 only.
//
// Auth: a single-use login token (from a notification or `gh-gate open`) is exchanged at
// POST /api/login for a bearer session token that the page keeps in sessionStorage. No cookies:
// cookies are shared across all ports of 127.0.0.1, so a server an agent runs on another port
// could collect them. Mutations also need the CSRF header and a same-origin Origin.

import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Gate, HttpError } from './gate.ts';
import { limitConnections } from '../shared/connections.ts';
import { CSP, readJson, requestUrl, sendError, sendJson } from './http.ts';
import { checkedAsset } from './assets.ts';
import * as github from './github.ts';
import { projectMeta } from './projects.ts';
import { REPO_RE } from '../shared/validate.ts';
import { checkLoginToken, helloResponse, safeEqual } from '../shared/auth.ts';
import { inboxSummary } from '../shared/inbox.ts';
import { PAGE_BODY_LIMIT } from '../shared/page-limits.ts';
import { HistoryRetention, historyFacets, historyPage, inboxRows, parseHistoryQuery } from './history.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const UI_DIR = join(ROOT, 'ui');
const MODULES = join(ROOT, 'node_modules');
const SESSION_TTL_MS = 12 * 3600_000;
/** Longest wait of one companion read, in seconds. */
const MAX_WAIT_S = 30;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export interface UiServerOptions {
  /** 0 = let the kernel pick a free port (the default; see main.ts). */
  port: number;
  secret: string;
  /** History retention behind /api/settings; the daemon passes the one it started. */
  history?: HistoryRetention;
}

export async function startUiServer(gate: Gate, opts: UiServerOptions): Promise<{ server: Server; port: number }> {
  // token -> expiry. A read-only session (the companion bridges' pending feed) may only GET or HEAD.
  const sessions = new Map<string, { exp: number; readOnly: boolean }>();
  const usedNonces = new Map<string, number>(); // login nonce -> when used
  const csrf = randomBytes(24).toString('hex');
  const history = opts.history ?? new HistoryRetention(gate);
  let host = '';
  let origin = '';
  // Counts saved request changes and ended holds (a rule that did not approve after all), so a companion
  // bridge can wait for the next one instead of polling.
  let changes = 1;
  const waiting = new Set<() => void>();
  const changed = () => { changes++; for (const wake of [...waiting]) wake(); };
  const watched = [gate.store.onChange(changed), gate.onHoldEnd(changed)], stopWatching = () => { for (const stop of watched) stop(); };

  /** Resolves when `changes` moves past `seen`, after `seconds`, or when the client goes away. */
  async function nextChange(res: ServerResponse, seen: number, seconds: number): Promise<void> {
    if (seen !== changes) return;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); waiting.delete(done); res.off('close', done); resolve(); };
      const timer = setTimeout(done, seconds * 1000);
      waiting.add(done);
      res.once('close', done);
    });
  }

  function authed(req: IncomingMessage): { token: string; readOnly: boolean } | null {
    const m = /^Bearer ([0-9a-f]{64})$/.exec(String(req.headers.authorization ?? ''));
    if (!m) return null;
    const entry = sessions.get(m[1]);
    if (!entry) return null;
    if (entry.exp < Date.now()) { sessions.delete(m[1]); return null; }
    return { token: m[1], readOnly: entry.readOnly };
  }

  async function sendFile(res: any, file: string) {
    const ext = file.slice(file.lastIndexOf('.'));
    const data = await readFile(file).catch(() => null);
    if (!data) throw new HttpError(404, 'not found');
    res.writeHead(200, {
      'Content-Type': TYPES[ext] ?? 'application/octet-stream',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  }

  const server = createServer(async (req, res) => {
    try {
      // DNS rebinding guard, and only ever 127.0.0.1 (never "localhost", which may be ::1).
      if (req.headers.host !== host) throw new HttpError(421, 'bad host');
      const url = requestUrl(req, origin);
      const p = url.pathname;

      if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin !== origin) {
        throw new HttpError(403, 'bad origin');
      }

      // Public: the app shell and static assets (no request data in them).
      if (req.method === 'GET') {
        if (p === '/' || p === '/index.html') return await sendFile(res, join(UI_DIR, 'index.html'));
        if (p.startsWith('/ui/')) {
          const f = normalize(join(UI_DIR, p.slice(4)));
          if (!f.startsWith(UI_DIR + '/')) throw new HttpError(404, 'not found');
          return await sendFile(res, f);
        }
        // Review links are hash routes (#/r/<id>); a plain path redirects there and still needs sign-in.
        const review = /^\/r\/([A-Za-z0-9_-]+)$/.exec(p);
        if (review) {
          res.writeHead(302, { Location: `/#/r/${review[1]}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
          return res.end();
        }
        if (p === '/vendor/primer.css') return await sendFile(res, join(MODULES, '@primer/css/dist/primer.css'));
        if (p === '/vendor/purify.mjs') return await sendFile(res, join(MODULES, 'dompurify/dist/purify.es.mjs'));
        const icon = /^\/vendor\/octicons\/([a-z0-9-]+\.svg)$/.exec(p);
        if (icon) return await sendFile(res, join(MODULES, '@primer/octicons/build/svg', icon[1]));
        // Lets `gh-gate open` check it is talking to the real daemon before handing over a token.
        if (p === '/api/hello') {
          const c = url.searchParams.get('c') ?? '';
          if (!/^[0-9a-f]{32,64}$/.test(c)) throw new HttpError(400, 'bad challenge');
          return sendJson(res, 200, { mac: helloResponse(opts.secret, c) });
        }
      }

      if (p === '/api/login' && req.method === 'POST') {
        const body = await readJson(req, 4096);
        if (body.readOnly !== undefined && typeof body.readOnly !== 'boolean') throw new HttpError(400, 'readOnly must be true or false');
        const nonce = typeof body.token === 'string' ? checkLoginToken(opts.secret, body.token) : null;
        if (!nonce || usedNonces.has(nonce)) throw new HttpError(401, 'login link is invalid, expired or already used');
        const now = Date.now();
        usedNonces.set(nonce, now);
        for (const [n, at] of usedNonces) if (now - at > 48 * 3600_000) usedNonces.delete(n);
        for (const [t, entry] of sessions) if (entry.exp < now) sessions.delete(t);
        const session = randomBytes(32).toString('hex');
        sessions.set(session, { exp: now + SESSION_TTL_MS, readOnly: body.readOnly === true });
        return sendJson(res, 200, { session, csrf });
      }

      const signedIn = authed(req);
      if (!signedIn) throw new HttpError(401, 'not signed in: open the link from a gh-gate notification, or run `gh-gate open`');
      signedInAnswer(res);
      // Ends only the presenting session, so it needs no CSRF token; a read-only session may end itself.
      if (p === '/api/logout' && req.method === 'POST') { sessions.delete(signedIn.token); return sendJson(res, 200, {}); }
      if (signedIn.readOnly && req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(403, 'this session can only read');
      if (req.method !== 'GET' && req.method !== 'HEAD' && !safeEqual(String(req.headers['x-gate-csrf'] ?? ''), csrf)) {
        throw new HttpError(403, 'bad csrf token');
      }

      const secretEdit = /^\/api\/requests\/([0-9a-f]{12})\/secret-input$/.exec(p);
      if (secretEdit && req.method === 'PUT') {
        res.setHeader('Connection', 'close');
        try {
          if (!gate.secretInputEnabled) throw new HttpError(503, SECRET_SET_UNAVAILABLE);
          const r = await gate.secretUploads.receive(req, res, 'edit', (metadata, bytes, signal) => gate.editSecret(secretEdit[1], metadata, bytes, signal));
          return sendJson(res, 200, r);
        } catch (e) { await readRest(req); throw e; }
      }
      if (req.method === 'GET') {
        if (p === '/api/session') return sendJson(res, 200, { csrf });
        if (p === '/api/automatic-approvals') return sendJson(res, 200, await gate.automaticApprovalRules());
        // Only what needs the human or is executing; resolved requests are paged from /api/history.
        if (p === '/api/inbox') return sendJson(res, 200, inboxRows(gate.store));
        if (p === '/api/history') return sendJson(res, 200, historyPage(gate.store, parseHistoryQuery(url.searchParams)));
        if (p === '/api/history/facets') return sendJson(res, 200, historyFacets(gate.store));
        if (p === '/api/settings') return sendJson(res, 200, await history.current());
        // A count only: new requests still being prepared, before they reach the inbox. Never shown to agents.
        if (p === '/api/inbox/preparing') return sendJson(res, 200, { preparing: gate.preparingSubmissions() });
        // Authenticated companion polling must not transfer an ever-growing history. The app notifies about every
        // new row, so a request a standing rule is about to approve is left out.
        if (p === '/api/companion/pending') {
          const rows = () => gate.waitingForHuman().map(inboxSummary);
          const after = url.searchParams.get('after');
          if (after === null) return sendJson(res, 200, rows());
          const wait = url.searchParams.get('wait') ?? '';
          if (!/^\d{1,15}$/.test(after) || !/^\d{1,2}$/.test(wait) || Number(wait) > MAX_WAIT_S) throw new HttpError(400, 'bad wait');
          await nextChange(res, Number(after), Number(wait));
          if (res.destroyed) return;
          // The session may have ended during the wait.
          if (!authed(req)) throw new HttpError(401, 'not signed in');
          return sendJson(res, 200, { change: changes, pending: rows() });
        }
        const context = /^\/api\/requests\/([0-9a-f]{12})\/context$/.exec(p);
        if (context) return sendJson(res, 200, await gate.reviewContext(context[1]));
        const recovery = /^\/api\/requests\/([0-9a-f]{12})\/recovery$/.exec(p);
        if (recovery) return sendJson(res, 200, await gate.inspectRecovery(recovery[1], 'human'));
        const asset = /^\/api\/requests\/([0-9a-f]{12})\/(assets|old-assets)\/(\d+)$/.exec(p);
        if (asset) {
          const r = gate.store.get(asset[1]);
          if (!r) throw new HttpError(404, 'no such request');
          const index = Number(asset[3]);
          if (r.type !== 'release.upload' || !Number.isSafeInteger(index) || index < 0 || !r.operation?.assets?.[index]) throw new HttpError(404, 'no such release asset');
          if (asset[2] === 'old-assets' && !r.operation.releaseUpload?.items?.[index]?.oldContent.available) throw new HttpError(404, 'old asset content unavailable');
          const { bytes, asset: a } = await (asset[2] === 'old-assets' ? checkedOldAsset : checkedAsset)(r, index);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}`, 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
          return res.end(bytes);
        }
        const templateList = /^\/api\/requests\/([0-9a-f]{12})\/templates$/.exec(p);
        if (templateList) {
          const r = gate.store.get(templateList[1]);
          if (!r) throw new HttpError(404, 'no such request');
          return sendJson(res, 200, await gate.repositoryTemplates(r.repo, r.type === 'pr.create' ? 'pr' : r.type === 'issue.create' ? 'issue' : '' as any, r.headRepo));
        }
        const one = /^\/api\/requests\/([0-9a-f]{12})$/.exec(p);
        if (one) {
          const r = gate.store.get(one[1]);
          if (!r) throw new HttpError(404, 'no such request');
          return sendJson(res, 200, r.type === 'secret.set' && gate.secretInputEnabled ? await gate.secretReview(r.id) : r);
        }
        // Read every time: the page compares it with the account a request was prepared for.
        if (p === '/api/viewer') {
          const id = url.searchParams.get('requestId');
          return sendJson(res, 200, await github.viewer(id === null ? undefined : gate.reviewReadPolicy(id)));
        }
        if (p === '/api/repo-meta') {
          const repo = url.searchParams.get('repo') ?? '';
          if (!REPO_RE.test(repo)) throw new HttpError(400, 'bad repo');
          const id = url.searchParams.get('requestId');
          return sendJson(res, 200, await github.repoMeta(repo, id === null ? undefined : gate.reviewReadPolicy(id, repo)));
        }
        if (p === '/api/project-meta') {
          const repo = url.searchParams.get('repo') ?? '';
          if (!REPO_RE.test(repo)) throw new HttpError(400, 'bad repo');
          return sendJson(res, 200, await projectMeta(repo));
        }
      }

      if (p === '/api/settings' && req.method === 'PUT') return sendJson(res, 200, await history.update(await readJson(req, 4096)));
      if (p === '/api/automatic-approvals' && req.method === 'PUT') {
        return sendJson(res, 200, await gate.updateAutomaticApprovalRules(await readJson(req, 1024 * 1024)));
      }
      if (p === '/api/automatic-approvals/reads' && req.method === 'PUT') {
        return sendJson(res, 200, await gate.updateReadSettings(await readJson(req, 4096)));
      }
      const feedbackAction = /^\/api\/requests\/([0-9a-f]{12})\/context-actions$/.exec(p);
      if (feedbackAction && req.method === 'POST') {
        const prepared = await gate.prepareFeedbackAction(feedbackAction[1], await readJson(req, 128 * 1024));
        return sendJson(res, 201, { id: prepared.id, type: prepared.type, status: prepared.status });
      }
      const uploadEdit = /^\/api\/requests\/([0-9a-f]{12})\/release-upload$/.exec(p);
      if (uploadEdit && req.method === 'POST') {
        const body = await readJson(req, PAGE_BODY_LIMIT);
        return sendJson(res, 200, await gate.reprepareReleaseUpload(uploadEdit[1], body));
      }
      const action = /^\/api\/requests\/([0-9a-f]{12})\/(draft|approve|reject|cancel|refresh|template|recover|release-notes|release-delete)$/.exec(p);
      if (action) {
        const body = await readJson(req, 1024 * 1024);
        const [, id, what] = action;
        if (what === 'recover' && req.method === 'POST') return sendJson(res, 201, await gate.recover(id, body, 'human'));
        if (what === 'template' && req.method === 'PUT') return sendJson(res, 200, await gate.selectTemplate(id, body));
        if (what === 'release-delete' && req.method === 'POST') return sendJson(res, 200, await gate.reprepareReleaseDelete(id, body));
        if (what === 'release-notes' && req.method === 'POST') return sendJson(res, 200, await gate.regenerateReleaseNotes(id, body));
        if (what === 'refresh' && req.method === 'POST') return sendJson(res, 200, await gate.refresh(id));
        if (what === 'draft' && req.method === 'PUT') return sendJson(res, 200, await gate.updateDraft(id, body));
        if (what === 'approve' && req.method === 'POST') return sendJson(res, 200, await gate.approve(id, body));
        if (what === 'reject' && req.method === 'POST') return sendJson(res, 200, await gate.reject(id, body));
        if (what === 'cancel' && req.method === 'POST') return sendJson(res, 200, await gate.cancel(id, 'human'));
      }
      if (p === '/api/markdown' && req.method === 'POST') {
        const body = await readJson(req, 1024 * 1024);
        if (typeof body.text !== 'string' || typeof body.repo !== 'string' || !REPO_RE.test(body.repo)) {
          throw new HttpError(400, 'want {text, repo}');
        }
        if (body.requestId !== undefined && typeof body.requestId !== 'string') throw new HttpError(400, 'invalid requestId');
        return sendJson(res, 200, { html: await github.renderMarkdown(body.text, body.repo, body.requestId === undefined ? undefined : gate.reviewReadPolicy(body.requestId, body.repo)) });
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      sendError(res, e);
    }
  });

  // Longer than the companion's wait of 30 seconds.
  const signedInAnswer = limitConnections(server);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => resolve());
  });
  server.once('close', stopWatching);
  const port = (server.address() as { port: number }).port;
  host = `127.0.0.1:${port}`;
  origin = `http://${host}`;
  return { server, port };
}
