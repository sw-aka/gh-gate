/** Advisory GitHub feedback only. Callers must authenticate and resolve a stored request.
 * Never include this result in an approval snapshot/revision or accept routes from clients.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import type { GateRequest } from '../shared/types.ts';
import { markedLines } from '../shared/hidden-text.ts';
import { paths } from '../shared/paths.ts';
import { ghBin } from './github.ts';

export const REVIEW_CONTEXT_LIMITS = Object.freeze({
  pages: 3, pageSize: 30, threadPageSize: 10, commentsPerThread: 10,
  bodyChars: 4096, sectionBodyChars: 32768, threadBodyChars: 65536,
  responseBytes: 1024 * 1024, stderrBytes: 8192, timeoutMs: 5000,
});
export type ContextStatus = 'complete' | 'partial' | 'unavailable' | 'not-applicable';
export interface ContextSection<T> { status: ContextStatus; items: T[]; notices: string[] }
export interface ContextComment {
  id: string; author: string; body: string; bodyTruncated: boolean;
  /** Explicit API identities; null means invalid/missing, never inferred from URLs. */
  databaseId?: number | null; replyToDatabaseId?: number | null;
  nodeId?: string | null; authorId?: number | null; authorNodeId?: string | null;
  /** Present only when GET user and the comment author have exact matching identities. */
  canEdit?: boolean;
  url: string | null; createdAt: string | null; updatedAt: string | null;
}
export interface ContextReview extends ContextComment {
  state: string; submittedAt: string | null; commit: string | null;
}
export interface ContextThread {
  id: string; path: string; line: number | null; startLine: number | null;
  originalLine: number | null; originalStartLine: number | null; side: string | null; startSide: string | null;
  resolved: boolean | null; outdated: boolean | null; resolvedBy: string | null;
  comments: ContextSection<ContextComment>;
}
export interface ReviewContext {
  requestId: string; repo: string;
  target: { kind: 'issue' | 'pr'; number: number; url: string } | null;
  fetchedAt: string;
  /** Advisory content hash, deliberately independent of GateRequest.operation.revision. */
  contextRevision: string;
  conversation: ContextSection<ContextComment>;
  reviews: ContextSection<ContextReview>;
  threads: ContextSection<ContextThread>;
}
export interface ContextCommandResult { code: number; stdout: string; stderr?: string; truncated?: boolean }
export interface ReviewContextOptions {
  /** Dependency injection for daemon-owned tests, never a browser/agent option. */
  run?: (args: string[]) => Promise<ContextCommandResult>;
  now?: () => Date;
  /** Current daemon repository policy, checked around every individual read. */
  beforeRead?: () => Promise<void>;
}

const L = REVIEW_CONTEXT_LIMITS;
const READ_HEADERS = ['-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28'];
// Schema: https://docs.github.com/en/graphql/reference/pulls#pullrequestreviewthread
const THREAD_QUERY = `query ReviewContext($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    reviewThreads(first:${L.threadPageSize},after:$after){
      pageInfo{hasNextPage endCursor}
      nodes{id path line startLine originalLine originalStartLine diffSide startDiffSide isResolved isOutdated resolvedBy{login}
        comments(first:${L.commentsPerThread}){pageInfo{hasNextPage} nodes{id fullDatabaseId replyTo{fullDatabaseId} body url createdAt updatedAt author{login}}}
      }
    }
  }}
}`;

/** Capture stdout AND stderr with hard caps, kill excess output and enforce a short deadline.
 * gh credentials stay in its config; neither token env overrides nor stderr leave this module.
 */
async function readCommand(args: string[]): Promise<ContextCommandResult> {
  await mkdir(paths.tmp, { recursive: true, mode: 0o700 });
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_HOST', 'GH_REPO']) delete (env as NodeJS.ProcessEnv)[key];
  return new Promise((resolve) => {
    const child = spawn(ghBin(), args, { cwd: paths.tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let outputBytes = 0, errorBytes = 0, truncated = false, timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, L.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      const remaining = L.responseBytes - outputBytes;
      if (remaining > 0) out.push(chunk.subarray(0, remaining));
      outputBytes += chunk.length;
      if (outputBytes > L.responseBytes) { truncated = true; child.kill('SIGKILL'); }
    });
    // Do not retain CLI diagnostics: they may contain credentials or untrusted response data.
    child.stderr.on('data', (chunk: Buffer) => {
      errorBytes += chunk.length;
      if (errorBytes > L.stderrBytes) { truncated = true; child.kill('SIGKILL'); }
    });
    child.once('error', () => { clearTimeout(timer); resolve({ code: 127, stdout: '', truncated }); });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : code ?? 1, stdout: Buffer.concat(out).toString('utf8'), truncated });
    });
  });
}

function text(value: unknown, max = 255): string {
  // Keep markup literal; expose bidi/zero-width control characters instead of hiding them.
  return markedLines((typeof value === 'string' ? value : '').slice(0, max)).slice(0, max);
}
/** Only explicit HTTPS links to github.com; never accept credentials or custom ports. */
export function safeContextUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\\x00-\x1f\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password && !url.port ? url.href : null;
  } catch { return null; }
}
/** GraphQL BigInt is a decimal string; reject rounding, signs, padding and overflow. */
export function contextDatabaseId(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && String(number) === value ? number : null;
}
const nodeId = (v: unknown): string | null => typeof v === 'string' && /^[\x21-\x7e]{1,512}$/.test(v) ? v : null;
const date = (v: unknown): string | null => typeof v === 'string' && v.length <= 64 && /^\d{4}-\d\d-\d\dT/.test(v) && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const line = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
const bool = (v: unknown): boolean | null => typeof v === 'boolean' ? v : null;
const object = (v: any): boolean => !!v && typeof v === 'object' && !Array.isArray(v);
const section = <T>(status: ContextStatus = 'complete', notice?: string): ContextSection<T> => ({ status, items: [], notices: notice ? [notice] : [] });
function partial<T>(s: ContextSection<T>, notice: string): void {
  s.status = 'partial';
  if (!s.notices.includes(notice)) s.notices.push(notice);
}
const READ_FAILURE = 'GitHub context could not be fully read. Access, token permissions, rate limits, or a network failure may be responsible; feedback may be missing.';
const LIMIT_NOTICE = 'Display limit reached. More feedback may be available on GitHub.';
const INVALID_NOTICE = 'GitHub returned incomplete or invalid context; feedback may be missing.';

async function json(run: NonNullable<ReviewContextOptions['run']>, args: string[], graphql = false): Promise<any> {
  const result = await run(args);
  if (result.truncated || Buffer.byteLength(result.stdout) > L.responseBytes) throw new Error('bounded response exceeded');
  const raw = JSON.parse(result.stdout);
  // gh api prints GraphQL data plus errors before exiting 1. Retain only that
  // envelope; timeouts, other exit codes and REST failures remain unavailable.
  if (result.code !== 0 && !(graphql && result.code === 1 && object(raw?.data)
    && Array.isArray(raw.errors) && raw.errors.length > 0
    && raw.errors.every((error: any) => object(error) && typeof error.message === 'string'))) throw new Error('read failed');
  return raw;
}
interface Budget { left: number }
function comment(raw: any, budget: Budget, graphql = false): ContextComment {
  const rawBody = typeof raw.body === 'string' ? raw.body : '';
  const body = text(rawBody, L.bodyChars + 1);
  const cap = Math.min(budget.left, L.bodyChars);
  budget.left -= Math.min(body.length, cap);
  return {
    id: graphql && nodeId(raw.id) ? raw.id : text(typeof raw.id === 'number' ? String(raw.id) : raw.id),
    author: text(graphql ? raw.author?.login : raw.user?.login) || 'Deleted or unknown user',
    databaseId: graphql ? contextDatabaseId(raw.fullDatabaseId) : typeof raw.id === 'number' ? contextDatabaseId(raw.id) : null,
    // Absence is unknown; only explicit null establishes a GraphQL root.
    ...(graphql && raw.replyTo === null ? { replyToDatabaseId: null }
      : graphql && contextDatabaseId(raw.replyTo?.fullDatabaseId) !== null ? { replyToDatabaseId: contextDatabaseId(raw.replyTo.fullDatabaseId) } : {}),
    nodeId: nodeId(graphql ? raw.id : raw.node_id),
    authorId: graphql ? null : typeof raw.user?.id === 'number' ? contextDatabaseId(raw.user.id) : null,
    authorNodeId: graphql ? null : nodeId(raw.user?.node_id),
    body: body.slice(0, cap), bodyTruncated: rawBody.length > L.bodyChars || body.length > cap,
    url: safeContextUrl(graphql ? raw.url : raw.html_url),
    createdAt: date(graphql ? raw.createdAt : raw.created_at), updatedAt: date(graphql ? raw.updatedAt : raw.updated_at),
  };
}
function validComment(raw: any): boolean {
  return object(raw) && (typeof raw.id === 'string' && raw.id.length > 0 || typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0) && typeof raw.body === 'string';
}
async function restList<T extends ContextComment>(run: NonNullable<ReviewContextOptions['run']>, route: string, map: (raw: any, budget: Budget) => T): Promise<ContextSection<T>> {
  const result = section<T>(), budget = { left: L.sectionBodyChars }, seen = new Set<string>();
  for (let page = 1; page <= L.pages; page++) {
    try {
      const raw = await json(run, ['api', '--hostname', 'github.com', '-X', 'GET', ...READ_HEADERS, `${route}?per_page=${L.pageSize}&page=${page}`]);
      if (!Array.isArray(raw)) throw new Error('invalid list');
      for (const entry of raw.slice(0, L.pageSize)) {
        if (!validComment(entry)) { partial(result, INVALID_NOTICE); continue; }
        const item = map(entry, budget);
        if (seen.has(item.id)) { partial(result, INVALID_NOTICE); continue; }
        seen.add(item.id); result.items.push(item);
        if (item.bodyTruncated) partial(result, LIMIT_NOTICE);
      }
      if (raw.length > L.pageSize) { partial(result, LIMIT_NOTICE); break; }
      if (raw.length < L.pageSize) break;
      if (page === L.pages) partial(result, LIMIT_NOTICE);
    } catch {
      result.status = result.items.length ? 'partial' : 'unavailable';
      result.notices.push(READ_FAILURE); break;
    }
  }
  return result;
}

async function threads(run: NonNullable<ReviewContextOptions['run']>, repo: string, number: number): Promise<ContextSection<ContextThread>> {
  const result = section<ContextThread>(), budget = { left: L.threadBodyChars };
  const seen = new Set<string>(), cursors = new Set<string>();
  const [owner, name] = repo.split('/');
  let after: string | null = null;
  for (let page = 1; page <= L.pages; page++) {
    try {
      const args = ['api', '--hostname', 'github.com', 'graphql', '-f', `query=${THREAD_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
      if (after !== null) args.push('-f', `after=${after}`);
      const raw = await json(run, args, true);
      const connection = raw?.data?.repository?.pullRequest?.reviewThreads;
      if (!object(connection) || !Array.isArray(connection.nodes)) throw new Error('missing connection');
      if (raw.errors !== undefined && (!Array.isArray(raw.errors) || raw.errors.length)) partial(result, READ_FAILURE);
      for (const entry of connection.nodes.slice(0, L.threadPageSize)) {
        if (!object(entry) || !nodeId(entry.id) || typeof entry.path !== 'string') { partial(result, INVALID_NOTICE); continue; }
        const id: string = entry.id;
        if (seen.has(id)) { partial(result, INVALID_NOTICE); continue; }
        seen.add(id);
        const comments = section<ContextComment>(), commentIds = new Set<string>();
        if (!Array.isArray(entry.comments?.nodes)) {
          comments.status = 'unavailable'; comments.notices.push(READ_FAILURE);
        } else {
          for (const c of entry.comments.nodes.slice(0, L.commentsPerThread)) {
            if (!validComment(c) || !nodeId(c.id)) { partial(comments, INVALID_NOTICE); continue; }
            const item = comment(c, budget, true);
            if (commentIds.has(item.id)) { partial(comments, INVALID_NOTICE); continue; }
            commentIds.add(item.id); comments.items.push(item);
            if (item.bodyTruncated) partial(comments, LIMIT_NOTICE);
          }
          if (entry.comments.nodes.length > L.commentsPerThread || entry.comments.pageInfo?.hasNextPage === true) partial(comments, LIMIT_NOTICE);
          if (typeof entry.comments.pageInfo?.hasNextPage !== 'boolean') partial(comments, INVALID_NOTICE);
        }
        if (comments.status !== 'complete') partial(result, 'Some review thread comments are incomplete. Open the thread on GitHub for more context.');
        if (typeof entry.isResolved !== 'boolean' || typeof entry.isOutdated !== 'boolean') partial(result, INVALID_NOTICE);
        result.items.push({ id, path: text(entry.path, 1024),
          line: line(entry.line), startLine: line(entry.startLine), originalLine: line(entry.originalLine), originalStartLine: line(entry.originalStartLine),
          side: ['LEFT', 'RIGHT'].includes(entry.diffSide) ? entry.diffSide : null,
          startSide: ['LEFT', 'RIGHT'].includes(entry.startDiffSide) ? entry.startDiffSide : null,
          resolved: bool(entry.isResolved), outdated: bool(entry.isOutdated), resolvedBy: entry.resolvedBy ? text(entry.resolvedBy.login) || null : null, comments });
      }
      if (connection.nodes.length > L.threadPageSize) { partial(result, LIMIT_NOTICE); break; }
      const next = connection.pageInfo;
      if (typeof next?.hasNextPage !== 'boolean') { partial(result, INVALID_NOTICE); break; }
      if (!next.hasNextPage) break;
      if (page === L.pages) { partial(result, LIMIT_NOTICE); break; }
      if (typeof next.endCursor !== 'string' || !next.endCursor || next.endCursor.length > 1024 || /[\x00-\x1f\x7f]/.test(next.endCursor) || cursors.has(next.endCursor)) { partial(result, INVALID_NOTICE); break; }
      const cursor: string = next.endCursor;
      after = cursor; cursors.add(cursor);
    } catch {
      result.status = result.items.length ? 'partial' : 'unavailable'; result.notices.push(READ_FAILURE); break;
    }
  }
  return result;
}

/** No I/O for creations without an existing stored target or unrelated operations.
 * The stored target, never URL text or a draft field, selects an issue/PR.
 */
export async function loadReviewContext(request: GateRequest, options: ReviewContextOptions = {}): Promise<ReviewContext> {
  const fetchedAt = (options.now ?? (() => new Date()))().toISOString();
  const group = request.type.split('.')[0];
  const target = request.operation?.target;
  const applicable = (group === 'issue' || group === 'pr') && request.type !== 'issue.create' && request.type !== 'pr.create' && typeof target === 'string' && /^[1-9]\d{0,9}$/.test(target);
  let reason = 'This operation has no single existing issue or pull request to load feedback from.';
  if (request.type === 'pr.create' || request.type === 'issue.create') reason = 'Creation has no existing GitHub conversation or reviews. Context becomes available on requests targeting an existing issue or pull request.';
  const result: Omit<ReviewContext, 'contextRevision'> = {
    requestId: request.id, repo: text(request.repo), target: null, fetchedAt,
    conversation: section('not-applicable', reason), reviews: section('not-applicable', reason), threads: section('not-applicable', reason),
  };
  // Defense in depth even though GateRequest is trusted. Reject path traversal/URL targets.
  if (applicable && (!/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(request.repo) || ['.', '..'].includes(request.repo.split('/')[1]!))) {
    result.conversation = section('unavailable', 'The stored repository is invalid; no GitHub context was requested.');
    result.reviews = section('unavailable', 'The stored repository is invalid; no GitHub context was requested.');
    result.threads = section('unavailable', 'The stored repository is invalid; no GitHub context was requested.');
  } else if (applicable) {
    const kind = group as 'issue' | 'pr', number = Number(target);
    result.target = { kind, number, url: `https://github.com/${request.repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}` };
    const backend = options.run ?? readCommand;
    const run: NonNullable<ReviewContextOptions['run']> = async (args) => {
      await options.beforeRead?.();
      try { return await backend(args); }
      finally { await options.beforeRead?.(); }
    };
    const root = `repos/${request.repo}`;
    const viewerRead = json(run, ['api', '--hostname', 'github.com', '-X', 'GET', ...READ_HEADERS, 'user']).catch(() => null);
    [result.conversation, result.reviews, result.threads] = await Promise.all([
      restList(run, `${root}/issues/${number}/comments`, comment),
      kind === 'pr' ? restList<ContextReview>(run, `${root}/pulls/${number}/reviews`, (raw, budget) => ({
        ...comment(raw, budget), state: ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'].includes(raw.state) ? raw.state : 'UNKNOWN',
        submittedAt: date(raw.submitted_at), commit: typeof raw.commit_id === 'string' && /^[a-f0-9]{40,64}$/.test(raw.commit_id) ? raw.commit_id : null,
      })) : Promise.resolve(section<ContextReview>('not-applicable', 'Issues do not have pull request reviews.')),
      kind === 'pr' ? threads(run, request.repo, number) : Promise.resolve(section<ContextThread>('not-applicable', 'Issues do not have code review threads.')),
    ]);
    const viewer = await viewerRead;
    if (typeof viewer?.id === 'number' && contextDatabaseId(viewer.id) !== null && nodeId(viewer.node_id)
      && typeof viewer.login === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(viewer.login)) {
      for (const item of result.conversation.items) {
        if (item.authorId && item.authorNodeId) item.canEdit = item.authorId === viewer.id
          && item.authorNodeId === viewer.node_id && item.author === viewer.login;
      }
    }
  }
  // Timestamp describes the fetch. Equal advisory contents retain their contextRevision.
  const { fetchedAt: _timestamp, ...content } = result;
  return { ...result, contextRevision: createHash('sha256').update(JSON.stringify(content)).digest('hex') };
}
