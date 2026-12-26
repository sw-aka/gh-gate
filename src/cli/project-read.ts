import { run } from '../shared/exec.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { hasNoLogin } from './own-login.ts';
import type { OperationFields } from '../shared/operations.ts';
import { ProjectAccessError, runProjectRead } from '../shared/project-read.ts';

class NoLogin extends ProjectAccessError {}

/**
 * The agent's own direct attempt at a project read, through `gh api graphql` with the agent's
 * environment. Only FORBIDDEN, NOT_FOUND and INSUFFICIENT_SCOPES GraphQL errors,
 * and a missing or dead login, report "not accessible" (the gated fallback). Any other failure throws and is not escalated.
 */
export async function directProjectRead(fields: OperationFields, repo?: string): Promise<{ accessible: true; data: unknown } | { accessible: false; noLogin: boolean }> {
  try {
    const data = await runProjectRead(fields, async (query, variables) => {
      const result = await run('gh', ['api', '--hostname', 'github.com', '-H', 'Accept: application/vnd.github+json', 'graphql', '--input', '-'], {
        input: JSON.stringify({ query, variables }), timeoutMs: 0, maxStdout: null, maxStderr: 16 * 1024,
      });
      if (hasNoLogin(result)) throw new NoLogin('no GitHub login here');
      // gh exits non-zero for GraphQL errors but still prints the response body on stdout.
      let body: unknown;
      try { body = JSON.parse(result.stdout); } catch { body = undefined; }
      if (body && typeof body === 'object' && !Array.isArray(body) && ('data' in body || 'errors' in body)) return body;
      const status = httpStatus(result.stderr);
      throw new Error(`direct GitHub read failed (${status !== null ? `HTTP ${status}` : `exit ${result.code}`}); no gate fallback was requested`);
    }, { repo, agent: true });
    return { accessible: true, data };
  } catch (error) {
    if (error instanceof ProjectAccessError) return { accessible: false, noLogin: error instanceof NoLogin };
    throw error;
  }
}
