import { HIDDEN_NAME_PATTERN } from './hidden-text.ts';

/** Characters of names and one-line messages that cannot be seen (see hidden-text.ts). For a global replace. */
export const HIDDEN_CHARACTERS_RE = new RegExp(HIDDEN_NAME_PATTERN, 'gu');

/**
 * HTTP status of a failed GitHub request. The transport's own errors start with
 * "GitHub API failed (HTTP nnn)" and may carry ": <GitHub message>" after it; the first
 * (HTTP nnn) right after that prefix is authoritative, so text inside the message
 * (for example "(HTTP 404)" in a 403 body) cannot spoof the status. Other errors (gh CLI
 * stderr such as "gh: Not Found (HTTP 404)") use the first line that ends with (HTTP nnn).
 */
export function httpStatus(error: unknown): number | null {
  const text = String((error as Error)?.message ?? error);
  const transport = /^GitHub API (?:failed|redirect rejected) \(HTTP (\d{3})\)/.exec(text);
  if (transport) return Number(transport[1]);
  if (text.startsWith('GitHub API ')) return null;
  // gh prints "gh: <message> (HTTP nnn)", or "gh: HTTP nnn" when the error body is not JSON.
  const cli = /(?:\(HTTP (\d{3})\)|(?:^|\s)gh: HTTP (\d{3}))\s*$/m.exec(text);
  return cli ? Number(cli[1] ?? cli[2]) : null;
}

/**
 * Said after every 5xx answer to a write: GitHub's front end can give up on a change that its
 * servers still make, so such an answer never means that nothing happened.
 */
export const MAY_HAVE_APPLIED = 'GitHub may have made this change, inspect GitHub before retrying';

/** Said when a request failed after GitHub had accepted something of it, or without a clear answer to it. */
export const MAY_BE_PARTLY_MADE = 'GitHub may already have made this change or a part of it, check GitHub before repeating it';

/**
 * True when the error of a failed request says that its change may be on GitHub all the same. Goes by
 * the daemon's own wordings; an unknown wording gives false, so callers must still show the error.
 */
export function mayHaveApplied(error: string): boolean {
  // First, so that text GitHub adds to a server error cannot take the warning away.
  if (/\bmay (?:or may not |already )?have (?:made|reached|applied)\b/i.test(error)) return true;
  if (/\bnothing was (?:merged|written|changed)\b/i.test(error)) return false;
  return /\b(?:not|could not be) confirmed\b|\buncertain\b|\b(?:inspect|check) GitHub before (?:retrying|repeating)\b/i.test(error);
}
