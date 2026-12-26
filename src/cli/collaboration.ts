import { REPO_RE } from '../shared/validate.ts';

/** URLs select a canonical object; they never override an explicit different repository. */
export function collaborationSelector(type: string, target: string, explicitRepo?: string): { target: string; repo?: string } {
  const kind = type.split('.')[0];
  if (!['issue', 'pr', 'discussion'].includes(kind) || !target.includes('://')) return { target, repo: explicitRepo };
  let url: URL;
  try { url = new URL(target); } catch { throw new Error('invalid GitHub object URL'); }
  const match = /^\/([^/]+\/[^/]+)\/(issues|pull|discussions)\/([1-9]\d{0,9})$/.exec(url.pathname);
  const expected = kind === 'issue' ? 'issues' : kind === 'pr' ? 'pull' : 'discussions';
  if (url.origin !== 'https://github.com' || target !== url.href || url.username || url.password || url.search || url.hash || !match || match[2] !== expected || !REPO_RE.test(match[1])) throw new Error(`expected a canonical https://github.com/owner/repo/${expected}/number URL without query or fragment`);
  if (explicitRepo && explicitRepo.toLowerCase() !== match[1].toLowerCase()) throw new Error('GitHub object URL repository does not match --repo');
  return { target: match[3], repo: match[1].toLowerCase() };
}
