import { run } from '../shared/exec.ts';
import { collaborationSelector } from './collaboration.ts';

// Deliberately exclude custom PR operations and numeric comment/review/thread IDs.
const SELECTOR_COMMANDS = new Set([
  'pr.close', 'pr.comment', 'pr.edit', 'pr.lock', 'pr.merge', 'pr.ready',
  'pr.reopen', 'pr.review', 'pr.unlock', 'pr.draft',
]);

export function supportsPrSelector(type: string): boolean {
  return SELECTOR_COMMANDS.has(type);
}

/** Resolve only branch/current-branch selectors, using the caller's gh and credentials. */
export async function resolveCallerPr(target: string | undefined, repo: string): Promise<string> {
  // Keep numeric validation on the existing path, including invalid numeric spellings.
  // URLs have already passed collaborationSelector and require no caller read access.
  if (target !== undefined && /^\d+$/.test(target)) return target;
  if (target !== undefined && (!target.trim() || target.length > 255 || /[\x00-\x20\x7f]/.test(target) || target.startsWith('-'))) {
    throw new Error('invalid PR branch selector');
  }
  const guidance = `Use an explicit PR number with --repo ${repo}, or a canonical https://github.com/${repo}/pull/NUMBER URL (keep your write flags). To request an approved repository read, run: gh-gate api repos/${repo}/pulls --paginate. Then retry with the matching PR number or URL. No write request was submitted.`;
  // gh requires an argument with --repo. With no selector, preserve its current-branch
  // lookup in the caller's cwd/env, then reject any result outside the intended repo.
  // A supplied branch is a single argv entry after --, never a shell expression/alias.
  const args = ['pr', 'view', '--json', 'number,url', ...(target === undefined ? [] : ['--repo', `github.com/${repo}`, '--', target])];
  const result = await run('gh', args, {
    maxStdout: 16 * 1024, maxStderr: 16 * 1024, timeoutMs: 30_000,
    stopAtMaxStdout: true, processGroup: true,
  });
  if (result.truncated || result.code !== 0) {
    throw new Error(`PR selector resolution with caller credentials failed (${result.truncated ? 'incomplete gh response' : `gh pr view exit ${result.code}`}). ${guidance}`);
  }
  try {
    const value = JSON.parse(result.stdout);
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || !Number.isSafeInteger(value.number) || !/^[1-9]\d{0,9}$/.test(String(value.number))
      || typeof value.url !== 'string' || !value.url.startsWith('https://github.com/')) throw new Error('expected a PR number and canonical URL');
    const resolved = collaborationSelector('pr.close', value.url, repo);
    if (resolved.repo !== repo.toLowerCase() || resolved.target !== String(value.number)) throw new Error('PR URL and number do not agree');
    return resolved.target;
  } catch {
    throw new Error(`PR selector resolution returned invalid or mismatched repository/number evidence. ${guidance}`);
  }
}
