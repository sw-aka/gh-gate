import { run } from '../shared/exec.ts';
import { hasNoLogin } from './own-login.ts';
import { isJobLogRead, logTail, readPages, repositoryRead } from '../shared/repository-read.ts';

class DirectAccessDenied extends Error { noLogin = false; }
class NoLogin extends DirectAccessDenied { override noLogin = true; }

/** Uses the agent's existing environment/login unchanged. No human credential access. */
export async function directRepositoryRead(path: string, paginate = false): Promise<{ accessible: true; data: unknown } | { accessible: false; noLogin: boolean }> {
  repositoryRead(path);
  try {
    const data = await readPages(path, paginate, async page => {
      const result = await run('gh', ['api', '--include', '-H', 'Accept: application/vnd.github+json', '--hostname', 'github.com', page], {
        timeoutMs: 0, maxStdout: null, maxStderr: 16 * 1024,
      });
      if (hasNoLogin(result)) throw new NoLogin();
      if (result.stdoutTruncated) throw new Error('direct GitHub response is incomplete');
      const match = /^HTTP\/\S+ (\d{3})[^\r\n]*\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(result.stdout);
      if (!match) throw new Error(`direct GitHub read failed (exit ${result.code}); no gate fallback was requested`);
      const status = Number(match[1]), headers = match[2], body = match[3];
      // Rate limits, outages and malformed responses must not prompt for broader access.
      const limited = /(?:^|\n)(?:x-ratelimit-remaining:\s*0\s*$|retry-after:)/im.test(headers) || /rate limit|abuse detection/i.test(body);
      if ([403, 404].includes(status) && !limited) throw new DirectAccessDenied();
      if (result.code !== 0 || status !== 200) throw new Error(`direct GitHub read failed (HTTP ${status}); no gate fallback was requested`);
      // gh follows the job log redirect itself; the log is plain text.
      if (isJobLogRead(repositoryRead(page).path)) return { data: logTail(Buffer.from(body, 'utf8')), link: null };
      let data: unknown;
      try { data = JSON.parse(body); } catch { throw new Error('direct GitHub response is not JSON'); }
      const link = /^link:\s*(.*)$/im.exec(headers)?.[1].trim() ?? null;
      return { data, link };
    });
    return { accessible: true, data };
  } catch (error) {
    if (error instanceof DirectAccessDenied) return { accessible: false, noLogin: error.noLogin };
    throw error;
  }
}
