import { deleteTagName } from '../shared/release-delete.ts';
// Private daemon transport. Never expose its dependencies as agent request options.
import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { isJobLogRead, JOB_LOG_LIMIT, logTail, type RepositoryReadPage } from '../shared/repository-read.ts';
import { HIDDEN_CHARACTERS_RE, MAY_HAVE_APPLIED } from '../shared/github-errors.ts';
import { abortable } from './abortable.ts';
import { noteWrite, refusedMutation, refusedStatus } from './write-ledger.ts';

const API_ORIGIN = 'https://api.github.com';
const UPLOAD_ORIGIN = 'https://uploads.github.com';
/**
 * GitHub answers a job log GET with a short-lived signed redirect to its log storage.
 * Only these hosts are followed, without the GitHub credential; anything else fails closed.
 */
export function jobLogLocation(location: string | null): URL {
  let url: URL;
  try { url = new URL(location ?? ''); } catch { throw new Error('GitHub job log redirect is invalid'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !(/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.actions\.githubusercontent\.com$/.test(host) || /^productionresultssa\d{1,3}\.blob\.core\.windows\.net$/.test(host))) {
    throw new Error('GitHub job log redirect points outside GitHub log storage');
  }
  return url;
}
/** A read got more than its budget. */
export class AnswerTooLargeError extends Error { constructor() { super('GitHub API response exceeds the size limit'); } }
const METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);
/** gh answered that it has no login, or could not run at all: Setup in the app shows which. */
export const SIGNED_OUT = 'gh-gate is not signed in to GitHub. Ask the human to open the gh-gate app, choose Setup and sign in.';
/** gh has a login, but GitHub turns it away: it was revoked, or its password or organization changed. */
export const LOGIN_REFUSED = "GitHub no longer accepts gh-gate's login. Ask the human to open the gh-gate app, choose Setup and sign in again.";
/** Only for reads, and for writes that were certainly not sent. */
export const UNREACHABLE = 'gh-gate could not reach GitHub. Check the internet connection and try again.';
/** GitHub takes a change of these files only from a login that was given access to them. */
export const WORKFLOW_SCOPE = "gh-gate's GitHub login may not change files in .github/workflows. Ask the human to run this in Terminal and try again: gh auth refresh -h github.com -s workflow";
export const missesWorkflowScope = (text: string) => /without [`'"]?workflow[`'"]? scope/.test(text);
/** No answer from gh, which says nothing about the login itself. */
export const LOGIN_UNREAD = 'gh-gate could not read its GitHub login just now. Try again in a minute; if it keeps failing, ask the human to look at Setup in the gh-gate app.';
// Process-wide, including across transport/service instances. Cancellation may
// release their request slots before SIGKILL is reaped; only close releases this
// independent bound. Reject excess work rather than accumulating a wait queue.
const MAX_CREDENTIAL_PROCESSES = 16;
let credentialProcesses = 0;

/** Read only into daemon memory; never put the token in argv, env, files or errors. */
export function readGitHubToken(binary: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 10_000, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || credentialProcesses >= MAX_CREDENTIAL_PROCESSES) { reject(new Error(LOGIN_UNREAD)); return; }
    credentialProcesses++;
    let child: ChildProcessByStdio<null, Readable, null>;
    try {
      child = spawn(binary, ['auth', 'token', '--hostname', 'github.com'], {
        cwd, env, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      credentialProcesses--;
      reject(new Error(SIGNED_OUT));
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0, failed = false, missing = false;
    const wipe = () => { for (const chunk of chunks) chunk.fill(0); chunks.length = 0; };
    const stop = () => {
      if (failed) return;
      failed = true;
      wipe();
      // gh auth token is one process. Do not detach a process group or signal
      // unrelated processes. A failed kill must NOT free the slot before close.
      try { child.kill('SIGKILL'); } catch { /* never expose child diagnostics */ }
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    child.stdout.on('data', (chunk: Buffer) => {
      if (failed) { chunk.fill(0); return; }
      bytes += chunk.length;
      if (bytes > 16 * 1024) { chunk.fill(0); stop(); }
      else chunks.push(chunk);
    });
    child.stdout.on('error', stop);
    // Without a pid gh never started, for example because it is not installed.
    child.on('error', () => { missing = child.pid === undefined; stop(); });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      credentialProcesses--;
      // Never decode cancelled/failed output into an immutable token string.
      if (failed || signal?.aborted || code !== 0) { wipe(); reject(new Error((failed && !missing) || signal?.aborted ? LOGIN_UNREAD : SIGNED_OUT)); return; }
      const output = Buffer.concat(chunks);
      const token = output.toString('utf8').trim();
      output.fill(0); wipe();
      if (!token || !/^[\x21-\x7e]+$/.test(token)) reject(new Error(SIGNED_OUT));
      else resolve(token);
    });
  });
}

const ERROR_BODY_BYTES = 16 * 1024, ERROR_MESSAGE_CHARS = 300, ERROR_BODY_TIMEOUT_MS = 5_000;

/**
 * GitHub's JSON `message` for a failed response: one line, hidden characters removed, bounded.
 * Empty when absent, unreadable, oversized, or not delivered within its own deadline (the
 * error body is read even when the success body is not time-limited, so it needs one).
 */
async function githubErrorMessage(response: Response, timeoutMs: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs); });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next === 'timeout') { reader.cancel().catch(() => {}); return ''; }
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > ERROR_BODY_BYTES) { reader.cancel().catch(() => {}); return ''; }
      chunks.push(next.value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof body?.message !== 'string') return '';
    return body.message.replace(new RegExp('[\\x00-\\x1F\\x7F-\\x9F\\u2028\\u2029]', 'g'), ' ').replace(/\p{Zs}/gu, ' ').replace(HIDDEN_CHARACTERS_RE, '').replace(/\s+/g, ' ').trim().slice(0, ERROR_MESSAGE_CHARS).trim();
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

interface TransportDependencies {
  token: (signal?: AbortSignal) => Promise<string>;
  // Test injection only: production always uses Node fetch and the fixed origin.
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  // Test injection only: deadline for reading a failed response's error message.
  errorBodyTimeoutMs?: number;
  // Test injection only: waits between read attempts, and where gateway failures are noted.
  retryDelaysMs?: readonly number[];
  log?: (line: string) => void;
}
export interface GitHubTransportClient {
  compareDiff(path: string, beforeDispatch: () => Promise<void>): Promise<string>;
  releaseAssetBytes(path: string, beforeDispatch?: () => Promise<void>): Promise<Uint8Array>;
  deleteReleaseResource(path: string, beforeDispatch?: () => Promise<void>): Promise<void>;
  deleteReleaseAsset(path: string, beforeDispatch?: () => Promise<void>): Promise<void>;
  /** Exact conversation-comment DELETE; retain status and raw body, never infer acknowledgement from parsed JSON. */
  deleteComment(path: string, beforeDispatch?: () => Promise<void>): Promise<{ status: number; body: string }>;
  /** Fixed release-assets route; same credential and redirect policy as JSON writes. */
  upload(path: string, bytes: Uint8Array, beforeDispatch?: () => Promise<void>): Promise<any>;
  text(path: string, method?: string, data?: unknown, beforeDispatch?: () => Promise<void>): Promise<string>;
  json(path: string, method?: string, data?: unknown, beforeDispatch?: () => Promise<void>): Promise<any>;
  /**
   * Preserve response status. atDispatch is synchronous and runs after all awaited
   * hooks with no yield before fetch; security-sensitive callers must supply it.
   */
  jsonResponse(path: string, method?: string, data?: unknown, beforeDispatch?: () => Promise<void>, atDispatch?: () => void): Promise<{ status: number; data: any }>;
  read(path: string, beforeDispatch?: () => Promise<void>): Promise<RepositoryReadPage>;
  /** Timed, size-capped GET that also returns the X-OAuth-Scopes header (null when absent). */
  probe(path: string, beforeDispatch?: () => Promise<void>): Promise<{ data: any; scopes: string | null }>;
}

/** Default per-request timeout; the daemon's production transport uses it for every write. */
export const TRANSPORT_TIMEOUT_MS = 30_000;

export function assertCompareDiffRoute(path: string): void {
  if (!/^repos\/[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?\/)[A-Za-z0-9_.-]+\/compare\/[a-f0-9]{40}\.\.\.[A-Za-z0-9][A-Za-z0-9-]*:[a-f0-9]{40}$/.test(path)) {
    throw new Error('invalid fixed compare diff route');
  }
}

export function assertCommentDeleteRoute(path: string): void {
  if (!/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/comments\/[1-9]\d*$/.test(path) || path.split('/').some(part => part === '.' || part === '..')) throw new Error('invalid fixed comment deletion route');
}

export function assertReleaseAssetRoute(path: string): void {
  if (!/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/assets\/[1-9]\d*$/.test(path) || path.split('/').some(p => p === '.' || p === '..')) throw new Error('invalid fixed release asset route');
}

/** Only exact owned release IDs or encoded tag names. No arbitrary DELETE route. */
export function assertReleaseDeleteRoute(path: string): void {
  const match = /^repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:releases\/([1-9]\d*)|git\/refs\/tags\/([^/?#]+))$/.exec(path);
  if (!match || match.slice(1, 3).some(p => p === '.' || p === '..')) throw new Error('invalid fixed release deletion route');
  if (match[4]) {
    const tag = decodeURIComponent(match[4]);
    deleteTagName(tag);
    if (encodeURIComponent(tag) !== match[4]) throw new Error('noncanonical tag deletion route');
  }
}

/** GitHub's own front end gave up: the same read usually succeeds a moment later. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);
/** Two more attempts for a read, so three in all. */
const READ_RETRY_DELAYS_MS = [1_000, 3_000] as const;

/**
 * A request that changes nothing: a GET, or a GraphQL document without any mutation. A mutation must
 * be written with the `mutation` keyword, so a document that merely mentions the word is treated as
 * one and sent once.
 */
function isRead(path: string, method: string, data: unknown): boolean {
  if (method === 'GET') return true;
  const query = (data as { query?: unknown } | undefined)?.query;
  return path === 'graphql' && method === 'POST' && typeof query === 'string' && /^\s*(query\b|\{)/.test(query) && !/\bmutation\b/.test(query);
}

/** POST routes that only compute an answer from what they are sent. They are still sent once. */
const COMPUTES_ONLY = /^(?:markdown|repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/generate-notes)$/;
const computesOnly = (path: string, method: string): boolean => method === 'POST' && COMPUTES_ONLY.test(path);
/** False for a call that cannot change anything on GitHub. */
export const mayWrite = (path: string, method: string, data?: unknown): boolean => !isRead(path, method, data) && !computesOnly(path, method);
/** The call as a log line names it: method, route without its query string, and a GraphQL query's name. */
function callName(path: string, method: string, data: unknown): string {
  const query = (data as { query?: unknown } | undefined)?.query;
  const operation = path === 'graphql' && typeof query === 'string' ? /^\s*(?:query|mutation)\s+([A-Za-z_]\w*)/.exec(query)?.[1] : undefined;
  return `${method} ${path.split('?')[0]}${operation ? ` (${operation})` : ''}`;
}

/** Resolves after `ms`, or at once when the credential scope is cancelled. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * No CLI fallback, and no retry, on auth, network, timeout or redirect failure. A write is sent once,
 * whatever happens. Only a read that GitHub answers with a gateway error (502, 503, 504) is sent again.
 */
export function createGitHubTransport(deps: TransportDependencies) {
  const fetch = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? TRANSPORT_TIMEOUT_MS;
  const maxResponseBytes = deps.maxResponseBytes ?? 8 * 1024 * 1024;
  const errorBodyTimeoutMs = deps.errorBodyTimeoutMs ?? ERROR_BODY_TIMEOUT_MS;
  const retryDelaysMs = deps.retryDelaysMs ?? READ_RETRY_DELAYS_MS;
  const log = deps.log ?? ((line: string) => console.error(line));

  async function credential(signal?: AbortSignal): Promise<string> {
    let token: string;
    try { token = await deps.token(signal); }
    // Only the two fixed texts pass; anything else could carry private diagnostics.
    catch (e) { throw new Error((e as Error)?.message === SIGNED_OUT ? SIGNED_OUT : LOGIN_UNREAD); }
    if (!token || token.length > 16 * 1024 || !/^[\x21-\x7e]+$/.test(token)) throw new Error(SIGNED_OUT);
    return token;
  }
  /** `credentials` gives null only for the client without a login: then no Authorization header is sent. */
  function client(credentials: () => Promise<string | null>, assertActive = () => {}, signal?: AbortSignal, answered?: (headers: Headers, status: number) => void, budget?: { bytes: number }): GitHubTransportClient {
    async function response(path: string, method = 'GET', data?: unknown, beforeWrite?: () => Promise<void>, completeRead = false, binary?: Uint8Array, atDispatch?: () => void, accept = 'application/vnd.github+json'): Promise<{ status: number; text: string; link: string | null; scopes: string | null }> {
      assertActive();
      // Paths/methods are assembled by daemon operations, never arbitrary URLs. Reject
      // URL normalization as well, so a segment cannot silently retarget a request.
      if (!METHODS.has(method) || !path || path.length > 8192 || !/^[a-z][a-z0-9-]*(?:[/?]|$)/.test(path) || /[\s\\#\x00-\x1f\x7f]/.test(path)) {
        throw new Error('invalid fixed GitHub API route or method');
      }
      const origin = binary === undefined ? API_ORIGIN : UPLOAD_ORIGIN;
      if (binary !== undefined && (method !== 'POST' || !/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/[1-9]\d*\/assets\?name=[^&?#]+(?:&label=[^&?#]*)?$/.test(path))) throw new Error('invalid fixed release upload route');
      const url = new URL(`${origin}/${path}`);
      if (url.origin !== origin || url.pathname !== `/${path.split('?')[0]}`) throw new Error('invalid fixed GitHub API route');
      const body = binary === undefined ? (data === undefined ? undefined : JSON.stringify(data)) : new Uint8Array(binary);
      const token = await credentials();
      const read = binary === undefined && isRead(path, method, data);
      const attempts = read ? retryDelaysMs.length + 1 : 1;
      const mayChange = !read && !computesOnly(path, method);
      const again = mayChange ? '; inspect GitHub before retrying' : '; try again';

      // One send. Returns null when a read hit a gateway error and has an attempt left.
      const send = async (attempt: number): Promise<{ status: number; text: string; link: string | null; scopes: string | null } | null> => {
        // The credential lookup, and a pause between attempts, may wait while repository policy is
        // revoked. Keep policy errors outside transport sanitization and check at every dispatch.
        await beforeWrite?.();
        assertActive();
        const controller = new AbortController();
        const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
        const timer = completeRead ? undefined : setTimeout(() => controller.abort(), timeoutMs);
        try {
          // No await between synchronous dispatch validation and fetch. An async hook
          // alone leaves a continuation where policy revocation/cancellation can win.
          atDispatch?.();
          assertActive();
          const settle = mayChange ? noteWrite() : undefined;
          let response: Response;
          try {
            response = await fetch(url, {
              method, body, redirect: 'error', signal: requestSignal,
              headers: {
                Accept: accept,
                'X-GitHub-Api-Version': '2022-11-28',
                'User-Agent': 'gh-gate',
                ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
                ...(body === undefined ? {} : { 'Content-Type': binary === undefined ? 'application/json' : 'application/octet-stream' }),
              },
            });
          } catch (e) {
            // Fetch errors/causes can contain headers or redirect URLs. Never forward
            // those diagnostics into persisted requests, UI errors or agent responses.
            // Only an error of the connection itself has a code; a forbidden redirect has none.
            if (!mayChange && !controller.signal.aborted && typeof (e as any)?.cause?.code === 'string') throw new Error(UNREACHABLE);
            throw new Error(`${controller.signal.aborted ? 'GitHub API request timed out' : 'GitHub API request failed (redirects are forbidden)'}${again}`);
          }
          if (response.ok) settle?.('accepted'); else if (refusedStatus(response.status)) settle?.('refused');
          answered?.(response.headers, response.status);
          assertActive();
          // Includes redirects without Location (and 304), which fetch may return.
          if (response.status >= 300 && response.status < 400) throw new Error(`GitHub API redirect rejected (HTTP ${response.status})`);
          if (!response.ok) {
            const said = await githubErrorMessage(response, errorBodyTimeoutMs);
            const detail = response.status === 401 && token !== null ? LOGIN_REFUSED : missesWorkflowScope(said ?? '') ? WORKFLOW_SCOPE : said;
            const gateway = GATEWAY_STATUSES.has(response.status);
            if (gateway) log(`github: ${callName(path, method, data)} answered HTTP ${response.status} (attempt ${attempt} of ${attempts})`);
            if (gateway && attempt < attempts) return null;
            throw new Error(`GitHub API failed (HTTP ${response.status})${gateway && attempts > 1 ? ` after ${attempts} attempts` : ''}${detail ? `: ${detail}` : ''}${mayChange && response.status >= 500 ? `; ${MAY_HAVE_APPLIED}` : ''}`);
          }
          const reader = response.body?.getReader();
          if (!reader) return { status: response.status, text: '', link: response.headers.get('link'), scopes: response.headers.get('x-oauth-scopes') };
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              bytes += value.byteLength;
              if (budget && (budget.bytes -= value.byteLength) < 0) throw new AnswerTooLargeError();
              if (!completeRead && bytes > maxResponseBytes) throw new Error('GitHub API response exceeds the size limit');
              chunks.push(value);
            }
          } catch (e) {
            if (e instanceof AnswerTooLargeError) throw e;
            throw new Error(`${controller.signal.aborted ? 'GitHub API response timed out' : completeRead ? 'GitHub API response failed' : 'GitHub API response failed or exceeds the size limit'}${again}`);
          } finally { reader.releaseLock(); }
          const text = Buffer.concat(chunks).toString('utf8');
          if (settle && path === 'graphql' && refusedMutation(text)) settle('refused');
          return { status: response.status, text, link: response.headers.get('link'), scopes: response.headers.get('x-oauth-scopes') };
        } finally {
          clearTimeout(timer);
          controller.abort();
        }
      };
      for (let attempt = 1; ; attempt++) {
        const result = await send(attempt);
        if (result) return result;
        await pause(retryDelaysMs[attempt - 1], signal);
        assertActive();
      }
    }

    async function text(path: string, method = 'GET', data?: unknown, beforeWrite?: () => Promise<void>): Promise<string> {
      return (await response(path, method, data, beforeWrite)).text;
    }
    function parse(output: string): any {
      if (!output) return null;
      try { return JSON.parse(output); }
      catch { throw new Error('invalid GitHub API JSON response; inspect GitHub before retrying'); }
    }
    // One job's log: a fixed API GET, then one host-checked redirect fetched without the credential.
    async function jobLog(path: string, beforeDispatch?: () => Promise<void>): Promise<RepositoryReadPage> {
      assertActive();
      if (!/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/jobs\/[1-9]\d*\/logs$/.test(path) || path.split('/').some(part => part === '.' || part === '..')
        || new URL(`${API_ORIGIN}/${path}`).pathname !== `/${path}`) throw new Error('invalid fixed job log route');
      const token = await credentials();
      if (token === null) throw new Error('GitHub gives job logs only to a login');
      await beforeDispatch?.(); assertActive();
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs * 4);
      const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      try {
        let first: Response;
        try {
          first = await fetch(`${API_ORIGIN}/${path}`, { method: 'GET', redirect: 'manual', signal: requestSignal,
            headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'gh-gate', Authorization: `Bearer ${token}` } });
        } catch (e) { throw new Error(controller.signal.aborted ? 'GitHub job log request timed out' : typeof (e as any)?.cause?.code === 'string' ? UNREACHABLE : 'GitHub job log request failed'); }
        assertActive();
        if (first.status !== 302) {
          const detail = first.ok ? '' : first.status === 401 ? LOGIN_REFUSED : await githubErrorMessage(first, errorBodyTimeoutMs);
          throw new Error(`GitHub API failed (HTTP ${first.status})${detail ? `: ${detail}` : ''}`);
        }
        const location = jobLogLocation(first.headers.get('location'));
        await first.body?.cancel().catch(() => {});
        let second: Response;
        // The signed URL is never logged or returned: errors name only the step that failed.
        try { second = await fetch(location, { method: 'GET', redirect: 'error', signal: requestSignal, headers: { 'User-Agent': 'gh-gate' } }); }
        catch { throw new Error(controller.signal.aborted ? 'GitHub job log download timed out' : 'GitHub job log download failed'); }
        assertActive();
        if (second.status !== 200) throw new Error(`GitHub job log download failed (HTTP ${second.status})`);
        // Keep only the end of an oversized log: a sliding window twice the limit, trimmed as it fills.
        const reader = second.body?.getReader(); let chunks: Buffer[] = [], size = 0;
        if (reader) {
          try {
            for (;;) {
              const { done, value } = await reader.read(); assertActive(); if (done) break;
              chunks.push(Buffer.from(value)); size += value.byteLength;
              if (size > 2 * JOB_LOG_LIMIT) { const kept = Buffer.concat(chunks).subarray(size - JOB_LOG_LIMIT - 1); chunks = [kept]; size = kept.length; }
            }
          } catch { throw new Error(controller.signal.aborted ? 'GitHub job log download timed out' : 'GitHub job log download failed'); }
          finally { reader.releaseLock(); }
        }
        return { data: logTail(Buffer.concat(chunks)), link: null, scopes: null };
      } finally { clearTimeout(timer); controller.abort(); }
    }
    return {
      text,
      async deleteReleaseResource(path, beforeDispatch) {
        assertReleaseDeleteRoute(path);
        const result = await response(path, 'DELETE', undefined, beforeDispatch);
        if (result.status !== 204 || result.text !== '') throw new Error('release deletion acknowledgement is uncertain');
      },
      async deleteReleaseAsset(path, beforeDispatch) {
        assertReleaseAssetRoute(path);
        const result = await response(path, 'DELETE', undefined, beforeDispatch);
        if (result.status !== 204 || result.text !== '') throw new Error('release asset deletion acknowledgement is uncertain');
      },
      async releaseAssetBytes(path, beforeDispatch) {
        assertActive(); assertReleaseAssetRoute(path);
        const token = await credentials();
        await beforeDispatch?.(); assertActive();
        const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const result = await fetch(`${API_ORIGIN}/${path}`, { method: 'GET', redirect: 'error', signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
            headers: { Accept: 'application/octet-stream', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'gh-gate' } });
          assertActive();
          if (result.status !== 200) throw new Error('old asset content unavailable');
          const reader = result.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
          if (!reader) return new Uint8Array();
          try {
            for (;;) {
              const { done, value } = await reader.read(); assertActive(); if (done) break;
              size += value.length; if (size > 32 * 1024 * 1024) throw new Error('old asset content exceeds review limit');
              chunks.push(value);
            }
          } finally { reader.releaseLock(); }
          return Buffer.concat(chunks);
        } catch { throw new Error('old asset content unavailable (download failed, redirected or exceeded 32 MiB)'); }
        finally { clearTimeout(timer); controller.abort(); }
      },
      async deleteComment(path: string, beforeDispatch?: () => Promise<void>) {
        assertCommentDeleteRoute(path);
        const result = await response(path, 'DELETE', undefined, beforeDispatch);
        return { status: result.status, body: result.text };
      },
      async upload(path: string, bytes: Uint8Array, beforeDispatch?: () => Promise<void>): Promise<any> {
        return parse((await response(path, 'POST', undefined, beforeDispatch, false, bytes)).text);
      },
      async compareDiff(path: string, beforeDispatch: () => Promise<void>): Promise<string> {
        assertCompareDiffRoute(path);
        return (await response(path, 'GET', undefined, beforeDispatch, false, undefined, undefined, 'application/vnd.github.diff')).text;
      },
      async json(path: string, method = 'GET', data?: unknown, beforeWrite?: () => Promise<void>): Promise<any> {
        return parse(await text(path, method, data, beforeWrite));
      },
      async jsonResponse(path: string, method = 'GET', data?: unknown, beforeWrite?: () => Promise<void>, atDispatch?: () => void): Promise<{ status: number; data: any }> {
        const result = await response(path, method, data, beforeWrite, false, undefined, atDispatch);
        return { status: result.status, data: parse(result.text) };
      },
      async read(path: string, beforeDispatch?: () => Promise<void>): Promise<RepositoryReadPage> {
        if (isJobLogRead(path)) return jobLog(path, beforeDispatch);
        const result = await response(path, 'GET', undefined, beforeDispatch, true);
        return { data: parse(result.text), link: result.link, scopes: result.scopes };
      },
      async probe(path: string, beforeDispatch?: () => Promise<void>): Promise<{ data: any; scopes: string | null }> {
        const result = await response(path, 'GET', undefined, beforeDispatch, false);
        return { data: parse(result.text), scopes: result.scopes };
      },
    };
  }
  return {
    ...client(credential),
    /**
     * One GET without any login: the answer is what every visitor of GitHub gets. It never asks for the
     * token, so nothing here can send it. `answered` sees each answer's headers, for GitHub's rate limit. The
     * bytes received are taken from `budget`, which pages of one read share; AnswerTooLargeError when it is empty.
     */
    readWithoutLogin(path: string, beforeDispatch: () => Promise<void>, signal: AbortSignal, answered?: (headers: Headers, status: number) => void, budget?: { bytes: number }): Promise<RepositoryReadPage> {
      return client(async () => null, () => { if (signal.aborted) throw new Error('GitHub API request timed out'); }, signal, answered, budget).read(path, beforeDispatch);
    },
    /**
     * One private credential for one awaited operation. No reusable client escapes.
     * Cancellation closes the scope, aborts active fetches and observes late work.
     * Arbitrary hooks/token providers cannot be forcibly interrupted, so liveness
     * is checked again after each await and immediately before every dispatch.
     */
    async withCredential<T>(work: (bound: GitHubTransportClient) => Promise<T>, beforeCredential?: () => Promise<void>, signal?: AbortSignal, budget?: { bytes: number }): Promise<T> {
      let captured: string | undefined;
      let active = true;
      const assertActive = () => { if (!active || signal?.aborted) throw new Error('GitHub credential scope is closed'); };
      try {
        return await abortable(signal, async () => {
          assertActive();
          await beforeCredential?.();
          assertActive();
          const token = await credential(signal);
          assertActive();
          captured = token;
          await beforeCredential?.();
          assertActive();
          const bound = Object.freeze(client(async () => { assertActive(); return captured!; }, assertActive, signal, undefined, budget));
          return await work(bound);
        });
      } finally { active = false; captured = undefined; }
    },
  };
}
