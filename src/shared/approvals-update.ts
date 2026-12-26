// An agent's request to change one repository's automatic approval rule. Only a proposal: the daemon
// computes the current and resulting rule itself, and only the human can save it.
import { forceOutsidePush, parseGrantContent, type PushGrant, type PushGrantContent } from './push-grants.ts';

export const APPROVALS_UPDATE = 'approvals.update';
export const APPROVALS_UPDATE_TITLE = 'Change automatic approval rules';
export const APPROVALS_REASON_LIMIT = 2000;
/** How long a proposed push grant lasts, counted from when the daemon prepares the request. */
export const PROPOSED_EXPIRIES = { '1h': 3600_000, '24h': 24 * 3600_000, '7d': 7 * 24 * 3600_000, never: null } as const;
export type ProposedExpiry = keyof typeof PROPOSED_EXPIRIES;

export type ProposedPushGrant = Omit<PushGrantContent, 'expiresAt'> & { expires: ProposedExpiry };
export interface ApprovalsProposal { allow: string[]; revoke: string[]; allowPush: ProposedPushGrant[]; revokePush: string[] }

export function parseProposedGrant(raw: unknown): ProposedPushGrant {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('a proposed push grant must be an object');
  const { expires, ...rest } = raw as Record<string, unknown>;
  if (typeof expires !== 'string' || !Object.hasOwn(PROPOSED_EXPIRIES, expires) || Object.hasOwn(rest, 'expiresAt')) throw new Error('a proposed push grant expires after 1h, 24h, 7d or never');
  const { expiresAt: _, ...content } = parseGrantContent({ ...rest, expiresAt: null });
  // An agent's names are plain ASCII: a letter that only looks like another one (a Cyrillic "a" in
  // "main") would make a proposed exception read as protection and protect nothing.
  const selectors = [content.branches, ...(content.force.mode === 'custom' ? [content.force.branches] : [])];
  // Nor punctuation that reads as a list or a negation, nor a remote or ref prefix: `origin/main` or
  // `{main,master}` among the exceptions reads as protection and matches no branch.
  const names = selectors.flatMap((s) => [...s.include, ...s.exclude]);
  if (names.some((name) => !/^[A-Za-z0-9._/*-]+$/.test(name))) {
    throw new Error('a proposed push grant may only name branches with letters, digits, ".", "_", "-", "/" and "*"; the human can add other names');
  }
  // No branch can be called HEAD, so "except HEAD" would read as "except the default branch".
  if (names.some((name) => /^head$/i.test(name))) throw new Error('a proposed push grant cannot name HEAD; use no-default to leave out the default branch');
  if (names.some((name) => /^[*/]*(refs|heads|remotes|origin|upstream)\//i.test(name))) {
    throw new Error('a proposed push grant names branches without a ref or remote prefix such as refs/, heads/ or origin/');
  }
  const outside = forceOutsidePush(content.branches, content.force, undefined, content.update);
  if (outside) throw new Error(`force push rules only narrow the push rule: ${outside}`);
  return { ...content, expires: expires as ProposedExpiry };
}

/** The resulting rules an agent is told once the human saved them. */
export interface SavedRules { operations: string[]; pushGrants: PushGrant[] }
