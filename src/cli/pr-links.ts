import { run } from '../shared/exec.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { PR_LINKS_QUERY } from '../shared/linked-issues.ts';
import { hasNoLogin } from './own-login.ts';

/** GraphQL error types that mean "not visible to this login": only these allow the gated-fallback hint. */
const ACCESS_ERROR_TYPES = new Set(['FORBIDDEN', 'NOT_FOUND', 'INSUFFICIENT_SCOPES']);

export type PrLinksRead = { kind: 'access' } | { kind: 'no-login' } | { kind: 'data'; data: any; gated?: true };

/**
 * The agent's own direct read through `gh api graphql`, with the agent's environment (no daemon).
 * Access-type GraphQL errors, or HTTP 403/404 from gh, return kind "access"; a missing or dead login
 * "no-login". Other failures throw.
 */
export async function readPrLinks(repo: string, n: number): Promise<PrLinksRead> {
  const [owner, name] = repo.split('/');
  const result = await run('gh', ['api', '--hostname', 'github.com', '-H', 'Accept: application/vnd.github+json', 'graphql', '--input', '-'], {
    input: JSON.stringify({ query: PR_LINKS_QUERY, variables: { owner, name, number: n } }), timeoutMs: 0, maxStdout: null, maxStderr: 16 * 1024,
  });
  if (hasNoLogin(result)) return { kind: 'no-login' };
  // gh exits non-zero for GraphQL errors but still prints the response body on stdout.
  let body: any;
  try { body = JSON.parse(result.stdout); } catch { body = undefined; }
  if (body && typeof body === 'object' && !Array.isArray(body) && ('data' in body || 'errors' in body)) {
    const errors: any[] = Array.isArray(body.errors) ? body.errors : [];
    if (errors.some((e) => ACCESS_ERROR_TYPES.has(e?.type))) return { kind: 'access' };
    if (errors.length) throw new Error('GitHub GraphQL request failed');
    return { kind: 'data', data: body.data };
  }
  const status = httpStatus(result.stderr);
  if (status === 403 || status === 404) return { kind: 'access' };
  throw new Error(`GitHub request failed (${status !== null ? `HTTP ${status}` : `exit ${result.code}`})`);
}
