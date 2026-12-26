import type { ExecResult } from '../shared/exec.ts';
import { httpStatus } from '../shared/github-errors.ts';

/** gh could not even open its settings, as in a sandbox that hides ~/.config/gh. It then stops before any request. */
const SETTINGS_HIDDEN = /\bopen [^\n]*\/(?:config|hosts)\.yml: (?:permission denied|operation not permitted)/i;

/** GitHub's own words in a 403 or 429, only for a request that carried no login. GraphQL always answers one so. */
const SENT_WITHOUT_LOGIN = /API rate limit exceeded for [^\n]{1,200}Authenticated requests get a higher rate limit/i;

/**
 * Whether the caller's own gh has no login that works, so a read must go through gh-gate. Only gh or GitHub
 * itself can say so. When gh cannot reach its login (a hidden Keychain) it asks GitHub without one, and
 * GitHub's rate limit answer then says that requests with a login get more. Otherwise: gh ends with 4 before any request ("If a command requires authentication, the exit code
 * will be 4", gh help exit-codes), or GitHub answers 401 with its JSON message. A network error, a rate
 * limit, a 5xx and a 401 page of some proxy say nothing about the login.
 */
export function hasNoLogin(result: Pick<ExecResult, 'code' | 'stdout' | 'stderr'>): boolean {
  if (result.code === 0) return false;
  if (SENT_WITHOUT_LOGIN.test(result.stdout) || SENT_WITHOUT_LOGIN.test(result.stderr)) return true;
  const answered = /^HTTP\/\S+ (\d{3})[\s\S]*?\r?\n\r?\n([\s\S]*)$/.exec(result.stdout);
  if (answered) return answered[1] === '401' && jsonMessage(answered[2]);
  if (result.code === 4) return true;
  if (result.code === 127 && /ENOENT/.test(result.stderr)) return true; // no gh here at all
  if (SETTINGS_HIDDEN.test(result.stderr)) return true;
  // gh prints "gh: <GitHub's message> (HTTP 401)", but "gh: HTTP 401" for an answer that is not GitHub's JSON.
  return httpStatus(result.stderr) === 401 && /\(HTTP 401\)/.test(result.stderr);
}

function jsonMessage(body: string): boolean {
  try { return typeof JSON.parse(body)?.message === 'string'; } catch { return false; }
}
