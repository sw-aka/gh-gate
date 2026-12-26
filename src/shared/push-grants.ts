// Push grants: which pushes of one repository a standing rule may approve. Pure data and checks,
// shared by the daemon (matching and settings) and the CLI (inspection and requests).
import { isDeepStrictEqual } from 'node:util';
import { isSafeBranch } from './validate.ts';
import { hasHiddenInName } from './hidden-text.ts';

export const PUSH_GRANT_LIMITS = { perRepository: 20, patternsPerList: 50, patternLength: 200, maxExpiryDays: 30 } as const;
export const GRANT_ID_RE = /^[a-f0-9]{32}$/;

export interface Selector { all: boolean; include: string[]; exclude: string[]; excludeDefault: boolean }
export type ForceSpec = { mode: 'off' } | { mode: 'same' } | { mode: 'custom'; branches: Selector };
export interface PushGrantContent { create: boolean; update: boolean; branches: Selector; force: ForceSpec; expiresAt: string | null }
export interface PushGrant extends PushGrantContent { id: string }

const exact = (v: unknown, keys: string[]): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every((key) => Object.hasOwn(v, key));

/**
 * A branch name in which `*` matches any run of characters, `/` included. Nothing else is special.
 * Text that reads like a branch but never matches one is refused: a full ref name (`refs/heads/main`
 * matches nothing, so "except" it would protect nothing) and any kind of space.
 */
export function isBranchPattern(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= PUSH_GRANT_LIMITS.patternLength
    && !hasHiddenInName(value) && !/[\s\p{Z}]/u.test(value) && !value.startsWith('refs/') && isSafeBranch(value.replaceAll('*', 'x'));
}

/**
 * Case-sensitive match of a whole branch name. Pattern text is never compiled to a regular
 * expression: the literal pieces between stars are found once, left to right, without backtracking.
 */
export function globMatch(pattern: string, name: string): boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === name;
  const first = parts[0], last = parts[parts.length - 1];
  if (name.length < first.length + last.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  const end = name.length - last.length;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = name.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

function patterns(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length > PUSH_GRANT_LIMITS.patternsPerList || !value.every(isBranchPattern) || new Set(value).size !== value.length) {
    throw new Error(`${what} must be at most ${PUSH_GRANT_LIMITS.patternsPerList} distinct branch names or * patterns`);
  }
  return [...value].sort();
}

export function parseSelector(raw: unknown): Selector {
  if (!exact(raw, ['all', 'include', 'exclude', 'excludeDefault']) || typeof raw.all !== 'boolean' || typeof raw.excludeDefault !== 'boolean') {
    throw new Error('a branch selector is exactly {all, include, exclude, excludeDefault}');
  }
  const include = patterns(raw.include, 'include'), exclude = patterns(raw.exclude, 'exclude');
  if (raw.all ? include.length : !include.length) throw new Error('select all branches with an empty include list, or list at least one branch');
  return { all: raw.all, include, exclude, excludeDefault: raw.excludeDefault };
}

function parseForce(raw: unknown): ForceSpec {
  if (exact(raw, ['mode']) && (raw.mode === 'off' || raw.mode === 'same')) return { mode: raw.mode };
  if (exact(raw, ['mode', 'branches']) && raw.mode === 'custom') return { mode: 'custom', branches: parseSelector(raw.branches) };
  throw new Error('force is exactly {mode: "off"}, {mode: "same"} or {mode: "custom", branches}');
}

/** The UTC form Date#toISOString writes, so every reader reads the same instant. */
function isInstant(value: string): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

/** Every field of a grant except its id, in canonical order. */
export function parseGrantContent(raw: unknown): PushGrantContent {
  if (!exact(raw, ['create', 'update', 'branches', 'force', 'expiresAt']) || typeof raw.create !== 'boolean' || typeof raw.update !== 'boolean') {
    throw new Error('a push grant is exactly {create, update, branches, force, expiresAt}');
  }
  if (!raw.create && !raw.update) throw new Error('a push grant must allow new branches, existing branches or both');
  const expiresAt = raw.expiresAt;
  if (expiresAt !== null && (typeof expiresAt !== 'string' || !isInstant(expiresAt))) throw new Error('expiresAt must be null or an ISO 8601 UTC time such as 2030-01-01T00:00:00.000Z');
  return { create: raw.create, update: raw.update, branches: parseSelector(raw.branches), force: parseForce(raw.force), expiresAt };
}

export function parseGrant(raw: unknown): PushGrant {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('a push grant must be an object');
  const { id, ...content } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || !GRANT_ID_RE.test(id)) throw new Error('invalid push grant id');
  return { id, ...parseGrantContent(content) };
}

export function parseGrants(raw: unknown): PushGrant[] {
  if (!Array.isArray(raw) || raw.length > PUSH_GRANT_LIMITS.perRepository) throw new Error(`at most ${PUSH_GRANT_LIMITS.perRepository} push grants per repository`);
  const grants = raw.map(parseGrant);
  if (new Set(grants.map((g) => g.id)).size !== grants.length) throw new Error('duplicate push grant id');
  return grants;
}

export const sameGrantContent = (a: PushGrantContent, b: PushGrantContent): boolean => {
  const strip = ({ create, update, branches, force, expiresAt }: PushGrantContent) => ({ create, update, branches, force, expiresAt });
  return isDeepStrictEqual(strip(a), strip(b));
};

/** An unreadable expiry counts as expired. */
export const grantUnexpired = (grant: Pick<PushGrant, 'expiresAt'>, now: number): boolean => grant.expiresAt === null || Date.parse(grant.expiresAt) > now;

/**
 * Why a custom force selector does not build on the push branches, or null. Force push rules only
 * narrow. Checked wherever a grant is written, never when one is read or matched (matching already
 * requires both selectors). ui/rules-diff.js mirrors it.
 *
 * `globMatch(b, a)`, with the `*` of `a` read as an ordinary character, says that `b` matches every
 * name `a` matches: such a `*` can only be absorbed by a `*` of `b`. It also covers lists, as a name
 * with a character no pattern holds where `a` has its stars is matched only by a pattern containing `a`.
 *
 * - Every force include entry lies within one push include entry (any, when pushes allow all
 *   branches) and within no push exclude.
 * - The force excludes must leave something: not every force include entry, and with "all of the
 *   push branches" not every push include entry, may be contained in an exclude.
 * - A rule for new branches only takes no force setting: there is nothing it could force push.
 * - Leaving out the default branch never counts: its name is not known when a rule is written.
 */
export function forceOutsidePush(branches: Selector, force: ForceSpec, quote: (name: string) => string = (name) => JSON.stringify(name), update = true): string | null {
  if (force.mode !== 'off' && !update) return 'this rule allows new branches only, and a force push needs an existing one; allow existing branches or turn force push off';
  if (force.mode !== 'custom') return null;
  const { all, include, exclude } = force.branches;
  const containing = (list: string[], pattern: string) => list.find((other) => globMatch(other, pattern));
  for (const entry of include) {
    const out = containing(branches.exclude, entry);
    if (out !== undefined) return `force push entry ${quote(entry)} is excluded from pushes by ${quote(out)}`;
    if (!branches.all && containing(branches.include, entry) === undefined) return `force push entry ${quote(entry)} is not within the branches this rule allows pushes to`;
  }
  if (!exclude.length) return null;
  const wanted = !all ? include : branches.all ? ['*'] : branches.include;
  const gone = all ? [...branches.exclude, ...exclude] : exclude;
  if (!wanted.length || !wanted.every((pattern) => containing(gone, pattern) !== undefined)) return null;
  return all ? 'the force push exceptions cover every branch this rule allows pushes to, so nothing could be force pushed'
    : `every force push entry is also excluded from force pushes (${quote(include[0])} by ${quote(containing(exclude, include[0])!)}), so nothing could be force pushed`;
}

export interface PushFacts { branch: string; isNew: boolean; force: boolean; defaultBranch: string | null }

function selects(selector: Selector, branch: string, defaultBranch: string | null): boolean {
  if (selector.excludeDefault && (defaultBranch === null || branch === defaultBranch)) return false;
  if (selector.exclude.some((pattern) => globMatch(pattern, branch))) return false;
  return selector.all || selector.include.some((pattern) => globMatch(pattern, branch));
}

/** Branches, new or existing, and force must all allow the push. */
export function grantCovers(grant: PushGrant, push: PushFacts, now: number): boolean {
  const { branch, isNew, force, defaultBranch } = push;
  if (!grantUnexpired(grant, now) || !(isNew ? grant.create : grant.update) || !selects(grant.branches, branch, defaultBranch)) return false;
  if (!force) return true;
  if (isNew || grant.force.mode === 'off' || defaultBranch === null) return false;
  const selector = grant.force.mode === 'same' ? grant.branches : grant.force.branches;
  if (!selects(selector, branch, defaultBranch)) return false;
  // Never through "all" or a pattern: the default branch has to be written out.
  return branch !== defaultBranch || selector.include.includes(branch);
}

const names = (list: string[]) => list.map((name) => JSON.stringify(name)).join(', ');
function selectorWords(selector: Selector): string {
  return `${selector.all ? 'all branches' : `branches matching ${names(selector.include)}`}${selector.exclude.length ? ` except ${names(selector.exclude)}` : ''}${selector.excludeDefault ? ', default branch excluded' : ''}`;
}

/** A grant in words, for request history and CLI output. */
export function describeGrant(grant: PushGrantContent): string {
  const actions = grant.create && grant.update ? 'create and update' : grant.create ? 'create' : 'update existing';
  const force = grant.force.mode === 'off' ? 'force pushes: not allowed'
    : grant.force.mode === 'same' ? 'force pushes: allowed on the same branches (the default branch only if named exactly)'
      : `force pushes: allowed only on ${selectorWords(grant.force.branches)} (the default branch only if named exactly)`;
  return `${actions} ${selectorWords(grant.branches)}; ${force}; ${grant.expiresAt === null ? 'no expiry' : `expires ${grant.expiresAt}`}`;
}
