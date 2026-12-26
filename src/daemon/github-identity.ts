/** Canonical response identities, independent of the route used to fetch them.
 * GitHub can redirect an issue lookup after an issue transfer or repository rename.
 */
function mismatch(): never { throw new Error('GitHub canonical identity does not match the requested repository or target'); }

export function positiveId(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) mismatch();
}

function canonical(raw: unknown, host: string): URL {
  if (typeof raw !== 'string') mismatch();
  let url: URL;
  try { url = new URL(raw); } catch { return mismatch(); }
  if (url.origin !== `https://${host}` || url.username || url.password || url.search || raw !== url.href) mismatch();
  return url;
}

function pathMatches(path: string, repo: string, suffix: string, api: boolean): boolean {
  const prefix = `${api ? '/repos' : ''}/${repo}`;
  return path.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase() && path.slice(prefix.length) === suffix;
}

export function apiIdentity(raw: unknown, repo: string, suffix: string): void {
  const url = canonical(raw, 'api.github.com');
  if (url.hash || !pathMatches(url.pathname, repo, suffix, true)) mismatch();
}

function webIdentity(raw: unknown, repo: string, suffix: string, hash = ''): void {
  const url = canonical(raw, 'github.com');
  if (url.hash !== hash || !pathMatches(url.pathname, repo, suffix, false)) mismatch();
}

function repositoryField(object: any, repo: string): void {
  if (object?.repository !== undefined && object.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) mismatch();
}

export function issueIdentity(object: any, repo: string, number: number, kind: 'issue' | 'pr' = 'issue'): void {
  positiveId(object?.id); positiveId(object?.number); positiveId(number);
  if (object.number !== number) mismatch();
  if (kind === 'issue' && object.pull_request) throw new Error('dependency targets must be issues, not pull requests');
  webIdentity(object.html_url, repo, `/${kind === 'pr' ? 'pull' : 'issues'}/${number}`);
  if (object.url !== undefined) apiIdentity(object.url, repo, `/issues/${number}`);
  if (object.pull_request?.url !== undefined) apiIdentity(object.pull_request.url, repo, `/pulls/${number}`);
  if (object.pull_request?.html_url !== undefined) webIdentity(object.pull_request.html_url, repo, `/pull/${number}`);
  repositoryField(object, repo);
}

export function pullIdentity(object: any, repo: string, number: number): void {
  // The pulls endpoint has its own ID and API URL; its issue ID is different.
  positiveId(object?.id); positiveId(object?.number);
  if (object.number !== number || object.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) mismatch();
  webIdentity(object.html_url, repo, `/pull/${number}`);
  if (object.url !== undefined) apiIdentity(object.url, repo, `/pulls/${number}`);
  if (object.issue_url !== undefined) apiIdentity(object.issue_url, repo, `/issues/${number}`);
  repositoryField(object, repo);
}

export function repositoryIdentity(object: any, repo: string): void {
  positiveId(object?.id);
  if (object.full_name?.toLowerCase() !== repo.toLowerCase()) mismatch();
  if (object.url !== undefined) apiIdentity(object.url, repo, '');
  if (object.html_url !== undefined) webIdentity(object.html_url, repo, '');
}

/** Operations that update the head branch need both sides to identify one repository. */
export function samePullBranchRepository(pull: any, repo: string): boolean {
  const head = pull?.head?.repo, base = pull?.base?.repo;
  return Number.isSafeInteger(base?.id) && base.id > 0 && head?.id === base.id
    && typeof base.full_name === 'string' && base.full_name.toLowerCase() === repo.toLowerCase()
    && typeof head.full_name === 'string' && head.full_name.toLowerCase() === repo.toLowerCase();
}

export function milestoneIdentity(object: any, repo: string, number: number): void {
  positiveId(object?.number); positiveId(number);
  if (object.number !== number) mismatch();
  webIdentity(object.html_url, repo, `/milestone/${number}`);
  if (object.url !== undefined) apiIdentity(object.url, repo, `/milestones/${number}`);
}

export function labelIdentity(object: any, repo: string, name: string): void {
  positiveId(object?.id);
  // GitHub resolves label names without case sensitivity and returns its stored
  // spelling in both name and URL (for example /labels/BUG resolves to bug).
  if (typeof object.name !== 'string' || object.name.toLowerCase() !== name.toLowerCase()) mismatch();
  // GitHub leaves characters such as "/", ":" and "?" in the name as they are in this URL, so the name is
  // compared decoded, without parsing the URL. The repository before it is not decoded.
  const prefix = `https://api.github.com/repos/${repo}/labels/`, url = typeof object.url === 'string' ? object.url : '';
  let named: string | null = null;
  try { named = decodeURIComponent(url.slice(prefix.length)); } catch { /* refused below */ }
  if (named !== object.name || url.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) mismatch();
}

export function releaseIdentity(object: any, repo: string, tag: string): void {
  positiveId(object?.id);
  if (object.tag_name !== tag) mismatch();
  apiIdentity(object.url, repo, `/releases/${object.id}`);
  if (object.html_url !== undefined) {
    const url = canonical(object.html_url, 'github.com');
    const prefix = `/${repo}/releases/`;
    if (url.hash || url.pathname.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase() || !/^(?:tag\/.+|[1-9]\d*)$/.test(url.pathname.slice(prefix.length))) mismatch();
  }
}

export function assetIdentity(object: any, repo: string): void {
  positiveId(object?.id);
  apiIdentity(object.url, repo, `/releases/assets/${object.id}`);
}

export function commentIdentity(object: any, repo: string, id: number): void {
  positiveId(object?.id); positiveId(id);
  if (object.id !== id) mismatch();
  const issue = canonical(object.issue_url, 'api.github.com');
  const number = /\/issues\/([1-9]\d*)$/.exec(issue.pathname)?.[1];
  if (!number) mismatch();
  apiIdentity(object.issue_url, repo, `/issues/${number}`);
  const web = canonical(object.html_url, 'github.com');
  if (!['issues', 'pull'].some((kind) => pathMatches(web.pathname, repo, `/${kind}/${number}`, false)) || web.hash !== `#issuecomment-${id}`) mismatch();
  if (object.url !== undefined) apiIdentity(object.url, repo, `/issues/comments/${id}`);
}
