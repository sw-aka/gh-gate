import { readFileSync } from 'node:fs';
import { paths } from '../shared/paths.ts';

/**
 * Synchronous secret-dispatch adapter matching Gate's allowedRepos/repoAllowed.
 * Explicitly wire this as authorizeDispatch; never cache the earlier async read.
 * External processes can still change the file after this read; this is not a lock.
 */
export function authorizeSecretRepoDispatch(repo: string): true {
  let text: string;
  try {
    text = readFileSync(paths.allowedRepos, 'utf8');
  } catch (error) {
    // Same policy as Gate: missing list allows all, every other read error denies.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw new Error('secret repository policy unavailable');
  }
  const allowed = text.split('\n').map(line => line.replace(/#.*/, '').trim().toLowerCase()).filter(Boolean);
  const selected = repo.toLowerCase();
  if (!allowed.some(pattern => pattern === selected || (pattern.endsWith('/*') && selected.startsWith(pattern.slice(0, -1))))) {
    throw new Error('secret repository is not allowed');
  }
  return true;
}
