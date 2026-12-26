import { REPO_RE } from './validate.ts';
import { linkedIssuesRead } from './linked-issues.ts';

/** `scopes` is the X-OAuth-Scopes header: null when absent (fine-grained tokens and fake transports). */
export interface RepositoryReadPage { data: unknown; link: string | null; scopes?: string | null }
// Closed repository GET routes. No account, secret, download/redirect, or arbitrary URL routes,
// except one job's plain-text log, which the daemon follows through a fixed, host-checked redirect.
const ROUTES = [
  /^$/,
  /^(?:issues|pulls|labels|milestones|branches|tags|commits|contributors|collaborators|assignees|languages|releases|topics)$/,
  /^collaborators\/[^/]+\/permission$/,
  /^issues\/[1-9]\d*(?:\/(?:comments|events|timeline|sub_issues|dependencies\/(?:blocked_by|blocking)))?$/,
  /^issues\/comments(?:\/[1-9]\d*)?$/,
  /^pulls\/[1-9]\d*(?:\/(?:files|commits|comments|reviews|requested_reviewers))?$/,
  // Not a GitHub route: gh-gate answers it with one fixed GraphQL query (linked-issues.ts).
  /^pulls\/[1-9]\d*\/linked-issues$/,
  /^pulls\/[1-9]\d*\/reviews\/[1-9]\d*(?:\/comments)?$/,
  /^pulls\/comments(?:\/[1-9]\d*)?$/,
  /^stacks(?:\/[1-9]\d*)?$/,
  /^(?:commits|branches|labels|milestones)\/[^/]+(?:\/status)?$/,
  /^commits\/[^/]+\/(?:comments|statuses|pulls)$/,
  /^commits\/[^/]+\/(?:check-runs|check-suites)$/,
  /^check-runs\/[1-9]\d*(?:\/annotations)?$/,
  /^check-suites\/[1-9]\d*(?:\/check-runs)?$/,
  /^compare\/[^/]+$/,
  /^contents(?:\/.+)?$/,
  /^git\/(?:trees|blobs)\/[^/]+$/,
  /^git\/(?:ref|matching-refs)\/.+$/,
  /^releases\/(?:latest|[1-9]\d*|tags\/[^/]+)$/,
  /^actions\/(?:runs|workflows)$/,
  /^actions\/(?:runs|workflows)\/[1-9]\d*(?:\/(?:jobs|runs))?$/,
  /^actions\/jobs\/[1-9]\d*(?:\/logs)?$/,
  /^actions\/caches$/,
  /^actions\/artifacts(?:\/[1-9]\d*)?$/,
  /^actions\/runs\/[1-9]\d*\/(?:artifacts|attempts\/[1-9]\d*(?:\/jobs)?)$/,
];
const QUERY_KEYS = new Set(['state', 'sort', 'direction', 'per_page', 'page', 'after', 'before', 'since', 'until', 'ref', 'sha', 'path', 'base', 'head', 'labels', 'milestone', 'assignee', 'creator', 'mentioned', 'author', 'committer', 'recursive', 'filter', 'status', 'event', 'branch', 'affiliation', 'permission', 'pull_request', 'check_name', 'app_id', 'actor', 'head_sha', 'created', 'exclude_pull_requests', 'check_suite_id', 'key', 'name']);

// The same form elsewhere. A pull request list may still be filtered by head=OWNER:BRANCH, and a tree named by REF:path.
const OWNER_REF = 'a read must stay inside the requested repository: name the branch, tag or commit without OWNER:';

const ONLY_REPOSITORIES = 'gh-gate reads only paths that start with repos/OWNER/REPO';

/** Validate once on the agent and again at the private daemon's dispatch boundary. */
export function repositoryRead(path: unknown, expectedRepo?: string): { repo: string; path: string } {
  if (typeof path !== 'string' || path.length > 2048 || /[\s\\#\x00-\x1f\x7f]/.test(path)) throw new Error('use a repository API path: repos/owner/repository[/resource]');
  if (!/^repos\/[^/]+\/[^/]/.test(path)) throw new Error(ONLY_REPOSITORIES);
  const [pathname, query, ...extra] = path.split('?');
  if (extra.length) throw new Error('invalid read query');
  const parts = pathname.split('/');
  const repo = `${parts[1]}/${parts[2]}`.toLowerCase();
  if (parts.length < 3 || parts[0] !== 'repos' || !REPO_RE.test(repo) || (expectedRepo !== undefined && repo !== expectedRepo.toLowerCase())) throw new Error('read path must stay inside the requested repository');
  // A branch name may hold slashes. GitHub takes them encoded where the name is one segment, and never as further
  // segments, so branches/x%2Fprotection stays the branch of that name.
  const named = /^(?:branches|commits|compare)$/.test(parts[3] ?? '') ? 4 : -1;
  for (const [i, part] of parts.entries()) {
    if (!i) continue;
    let decoded: string;
    try { decoded = decodeURIComponent(part); } catch { throw new Error('invalid path encoding'); }
    const names = i === named ? decoded.split('/') : [decoded];
    if (names.some(name => !name || name === '.' || name === '..' || /[%/\\?#\x00-\x1f\x7f]/.test(name))) throw new Error('invalid repository read path segment');
  }
  const resource = parts.slice(3).join('/');
  if (!ROUTES.some(route => route.test(resource))) throw new Error(`this repository read endpoint is not supported${named > 0 && parts.length > 5 ? '; write a slash inside a branch name as %2F' : ''}`);
  // In a comparison GitHub reads OWNER:BRANCH as another repository of the fork network, also with the
  // same owner, who can fork a repository of their own. Branch names cannot hold a colon.
  if (resource.startsWith('compare/') && decodeURIComponent(parts[4]).includes(':')) throw new Error('a comparison must stay inside the requested repository: name both branches without OWNER:');
  if (resource.startsWith('commits/') && decodeURIComponent(parts[4]).includes(':')) throw new Error(OWNER_REF);
  if (query !== undefined && /^pulls\/[1-9]\d*\/linked-issues$/.test(resource)) throw new Error('a linked issues read takes no query parameters');
  if (query !== undefined && /^actions\/jobs\/[1-9]\d*\/logs$/.test(resource)) throw new Error('a job log read takes no query parameters');
  const params = new URLSearchParams(query);
  const seen = new Set<string>();
  for (const [key, value] of params) {
    if (!QUERY_KEYS.has(key) || seen.has(key) || !value || value.length > 300 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('unsupported or repeated repository read query parameter');
    seen.add(key);
    if ((key === 'sha' || key === 'ref') && value.includes(':')) throw new Error(OWNER_REF);
    if (['page', 'per_page'].includes(key) && !/^[1-9]\d*$/.test(value)) throw new Error('invalid pagination parameter');
  }
  const canonical = `repos/${repo}${resource ? `/${parts.slice(3).join('/')}` : ''}${query === undefined ? '' : `?${params}`}`;
  return { repo, path: canonical };
}

/** A job log is plain text, not JSON: read whole (never paginated) and printed as is. */
export const JOB_LOG_LIMIT = 4 * 1024 * 1024;
export const JOB_LOG_MARKER = `[gh-gate: log longer than ${JOB_LOG_LIMIT / 1024 / 1024} MiB; showing its end]\n`;
export function isJobLogRead(path: string): boolean { return /^repos\/[^/?]+\/[^/?]+\/actions\/jobs\/[1-9]\d*\/logs$/.test(path); }
export function assertReadOptions(path: string, paginate: boolean): void {
  if (paginate && isJobLogRead(repositoryRead(path).path)) throw new Error('job logs are plain text and cannot be paginated');
  if (paginate && linkedIssuesRead(repositoryRead(path).path)) throw new Error('linked issues come in one answer and cannot be paginated');
}
/** Keep the end of an oversized log, where failures are reported. */
export function logTail(bytes: Buffer): string {
  if (bytes.length <= JOB_LOG_LIMIT) return bytes.toString('utf8');
  return JOB_LOG_MARKER + bytes.subarray(bytes.length - JOB_LOG_LIMIT).toString('utf8').replace(/^[\s\S]*?\n/, '');
}

export function readFields(raw: unknown): { paginate?: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => key !== 'paginate')
    || ('paginate' in raw && typeof raw.paginate !== 'boolean')) throw new Error('read fields accept only a paginate boolean');
  return raw as { paginate?: boolean };
}

/** Follow GitHub pagination, keeping every next link inside the approved GET/query. */
export async function readPages(path: string, paginate: boolean, fetchPage: (path: string) => Promise<RepositoryReadPage>): Promise<unknown> {
  assertReadOptions(path, paginate);
  const url = new URL(repositoryRead(path).path, 'https://api.github.com');
  // gh api --paginate requests 100 entries unless the caller supplied per_page.
  if (paginate && !url.searchParams.has('per_page')) url.searchParams.set('per_page', '100');
  const initial = repositoryRead(url.pathname.slice(1) + url.search);
  const pages: unknown[] = [];
  let next: string | null = initial.path;
  const seen = new Set<string>();
  while (next !== null) {
    if (seen.has(next)) throw new Error('GitHub pagination repeated a page');
    seen.add(next);
    const page = await fetchPage(next);
    if (!paginate) return page.data;
    pages.push(page.data);
    next = nextReadPage(initial.path, page.link);
  }
  return pages;
}

function nextReadPage(initial: string, link: string | null): string | null {
  const matches = [...(link ?? '').matchAll(/<([^>]+)>\s*;\s*rel="([^"]+)"/g)].filter(match => match[2].split(/\s+/).includes('next'));
  if (!matches.length) return null;
  if (matches.length !== 1) throw new Error('invalid GitHub pagination link');
  const url = new URL(matches[0][1], 'https://api.github.com');
  if (url.origin !== 'https://api.github.com' || url.username || url.password || url.hash) throw new Error('GitHub pagination left the approved endpoint');
  const approved = new URL(initial, 'https://api.github.com');
  // GitHub issue links use /repositories/ID and cursor parameters. Rebuild the
  // named repository path rather than dispatching a numeric or arbitrary URL.
  if (/^\/repositories\/[1-9]\d*(?:\/|$)/.test(url.pathname)) {
    url.pathname = url.pathname.replace(/^\/repositories\/[1-9]\d*/, approved.pathname.split('/').slice(0, 4).join('/'));
  }
  const candidate = repositoryRead(url.pathname.slice(1) + url.search);
  const fixedQuery = (params: URLSearchParams) => [...params].filter(([key]) => !['page', 'per_page', 'after', 'before'].includes(key)).sort(([a], [b]) => a.localeCompare(b));
  if (url.pathname !== approved.pathname || JSON.stringify(fixedQuery(url.searchParams)) !== JSON.stringify(fixedQuery(approved.searchParams))) {
    throw new Error('GitHub pagination changed the approved endpoint or query');
  }
  return candidate.path;
}

/** gh api combines array pages; object pages remain separate JSON values. */
export function readOutput(data: unknown, paginate: boolean): string {
  // Only a job log is a bare string; GitHub's JSON API returns objects and arrays.
  if (!paginate && typeof data === 'string') return data.endsWith('\n') || !data ? data : `${data}\n`;
  const pages = paginate ? data as unknown[] : [data];
  if (paginate && pages.every(Array.isArray)) return JSON.stringify(pages.flat(), null, 2) + '\n';
  return pages.map(page => JSON.stringify(page, null, 2) + '\n').join('');
}
