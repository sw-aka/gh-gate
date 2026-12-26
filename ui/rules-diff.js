// Compares automatic approval rules for display: what one set allows that another does not. Pure
// functions with no imports, shared by ui/risk.js and the rule pages. The daemon alone decides what
// a rule covers (src/shared/push-grants.ts); this only chooses colours and warnings, so anything not
// provably narrower counts as wider.

/** Same matching as the daemon's: `*` is any run of characters, nothing else is special. */
export function rulesGlob(pattern, name) {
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

const rulesSorted = (list) => [...list ?? []].sort();
const rulesSelectorKey = (s) => [s.all, rulesSorted(s.include), rulesSorted(s.exclude), s.excludeDefault];

/** A push rule's content as one string, ignoring its id and the order of its lists. */
export function rulesRuleKey(rule) {
  return JSON.stringify([rule.create, rule.update, rulesSelectorKey(rule.branches), rule.force.mode,
    rule.force.mode === 'custom' ? rulesSelectorKey(rule.force.branches) : null, rule.expiresAt]);
}

// Every name `pattern` matches is matched by one of `list`. Branch names cannot hold `*`, so a `*`
// of `pattern` can only be absorbed by a `*` of the covering pattern.
const rulesWithinList = (pattern, list) => list.some((other) => rulesGlob(other, pattern));

/**
 * Why a custom force list does not build on the push branches, or null: the same rule and the same
 * words as forceOutsidePush in src/shared/push-grants.ts, which explains it. For pages that show the
 * reason before the daemon refuses the save. `quote` shows a branch name.
 */
export function rulesForceOutsidePush(branches, force, quote = (name) => JSON.stringify(name), update = true) {
  if (force.mode !== 'off' && !update) return 'this rule allows new branches only, and a force push needs an existing one; allow existing branches or turn force push off';
  if (force.mode !== 'custom') return null;
  const { all, include, exclude } = force.branches;
  const containing = (list, pattern) => list.find((other) => rulesGlob(other, pattern));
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
    : `every force push entry is also excluded from force pushes (${quote(include[0])} by ${quote(containing(exclude, include[0]))}), so nothing could be force pushed`;
}

/** Every branch selector `a` selects is selected by `b`. */
function rulesSelectorWithin(a, b) {
  if (!b.all && (a.all || !a.include.every((p) => rulesWithinList(p, b.include)))) return false;
  const literalOnly = !a.all && a.include.every((p) => !p.includes('*'));
  if (!b.exclude.every((e) => rulesWithinList(e, a.exclude) || (literalOnly && !a.include.some((p) => rulesGlob(e, p))))) return false;
  return !b.excludeDefault || a.excludeDefault;
}

const rulesForce = (rule) => !rule.update || rule.force.mode === 'off' ? [] : rule.force.mode === 'same' ? [rule.branches] : [rule.branches, rule.force.branches];

/** Rule `a` allows no push that rule `b` does not allow. */
export function rulesCovered(a, b) {
  if (b.expiresAt !== null && (a.expiresAt === null || Date.parse(a.expiresAt) > Date.parse(b.expiresAt))) return false;
  if ((a.create && !b.create) || (a.update && !b.update) || !rulesSelectorWithin(a.branches, b.branches)) return false;
  const mine = rulesForce(a), theirs = rulesForce(b);
  if (!mine.length) return true;
  if (!theirs.length || !theirs.every((x) => mine.some((y) => rulesSelectorWithin(y, x)))) return false;
  // The default branch is force pushed only when written out in the list that governs force pushes.
  if (mine.some((selector) => selector.excludeDefault)) return true;
  return mine.at(-1).include.every((name) => name.includes('*') || theirs.at(-1).include.includes(name));
}

/**
 * What differs between the current rules and a draft: operations added or removed, and push rules
 * added, removed or changed. `widens` is true where the draft allows something it did not before.
 */
export function rulesDiff(current, draft) {
  const out = [];
  const before = current?.operations ?? [], after = draft?.operations ?? [];
  for (const type of after) if (!before.includes(type)) out.push({ kind: 'operation', change: 'added', type, widens: true });
  for (const type of before) if (!after.includes(type)) out.push({ kind: 'operation', change: 'removed', type, widens: false });
  const old = current?.pushGrants ?? [], next = draft?.pushGrants ?? [];
  const covered = (rule) => old.some((other) => rulesCovered(rule, other));
  const kept = new Set();
  for (const rule of next) {
    const same = old.find((other) => !kept.has(other) && rulesRuleKey(other) === rulesRuleKey(rule));
    if (same) { kept.add(same); continue; }
    const prior = rule.id ? old.find((other) => other.id === rule.id) : null;
    if (prior) { kept.add(prior); out.push({ kind: 'push', change: 'changed', before: prior, after: rule, widens: !covered(rule) }); }
    else out.push({ kind: 'push', change: 'added', after: rule, widens: !covered(rule) });
  }
  for (const rule of old) if (!kept.has(rule)) out.push({ kind: 'push', change: 'removed', before: rule, widens: false });
  return out;
}

export const rulesWiden = (current, draft) => rulesDiff(current, draft).some((change) => change.widens);
