import { isSafeBranch } from './validate.ts';
import { hasHiddenCharacters } from './merge-commit.ts';
export interface StackPlan { base: string; branches: { head: string; title: string; body: string; draft: boolean; number?: number }[] }
export function parseStack(text: string, sync: boolean): StackPlan {
  let plan: any;
  try { plan = JSON.parse(text); } catch { throw new Error('stack plan must be valid JSON'); }
  if (!plan || typeof plan.base !== 'string' || !isSafeBranch(plan.base) || !Array.isArray(plan.branches) || plan.branches.length < 1 || plan.branches.length > 10) throw new Error('stack plan needs a base and 1-10 branches');
  const seen = new Set([plan.base]);
  const numbers = new Set<number>();
  const branches = plan.branches.map((b: any) => {
    if (!b || typeof b.head !== 'string' || !isSafeBranch(b.head) || seen.has(b.head)) throw new Error('stack heads must be distinct valid local branches, different from base');
    if (typeof b.title !== 'string' || !b.title.trim() || b.title.length > 1024 || typeof b.body !== 'string' || b.body.length > 65536) throw new Error('each stack branch needs a title and body');
    if (b.draft !== undefined && typeof b.draft !== 'boolean') throw new Error('draft must be a boolean');
    if (sync && (!Number.isSafeInteger(b.number) || b.number < 1 || numbers.has(b.number))) throw new Error('stack sync needs a distinct PR number for every branch');
    if (!sync && b.number !== undefined) throw new Error('create plans cannot contain PR numbers; use stack sync');
    seen.add(b.head); if (b.number) numbers.add(b.number);
    return { head: b.head, title: b.title, body: b.body, draft: Boolean(b.draft), ...(sync ? { number: b.number } : {}) };
  });
  return { base: plan.base, branches };
}

/**
 * A plan that is submitted now. The page shows each title in one line and only the known keys, so anything else is
 * refused instead of being dropped or hidden. Plans saved earlier are read with parseStack.
 */
export function parseNewStack(text: string, sync: boolean): StackPlan {
  const plan = parseStack(text, sync), raw = JSON.parse(text);
  const unknown = (value: object, known: string[], where: string) => {
    const key = Object.keys(value).find((k) => !known.includes(k));
    if (key !== undefined) throw new Error(`unsupported key in ${where}: ${JSON.stringify(key.slice(0, 60))}`);
  };
  unknown(raw, ['base', 'branches'], 'the stack plan');
  plan.branches.forEach((branch, i) => {
    const layer = `layer ${i + 1} (${branch.head})`;
    unknown(raw.branches[i], ['head', 'title', 'body', 'draft', 'number'], layer);
    if (/[\x00-\x1f\x7f]/.test(branch.title)) throw new Error(`${layer}: title must be one line without control characters`);
  });
  return plan;
}

export interface StackMergeMessage { pull: number; subject: string; body: string }
/**
 * Merge commit messages for stack merge layers: [{"pull":90,"subject":"...","body":"..."}].
 * A PR without an entry keeps GitHub's default merge commit message.
 */
export function parseMergeMessages(text: unknown, pulls: unknown): StackMergeMessage[] {
  if (text === undefined) return [];
  let value: any;
  try { value = JSON.parse(String(text)); } catch { throw new Error('merge messages must be valid JSON: [{"pull":90,"subject":"...","body":"..."}]'); }
  const listed = Array.isArray(pulls) ? pulls.map(Number) : [];
  if (!Array.isArray(value) || value.length > 10) throw new Error('merge messages must be a JSON array of at most 10 {"pull","subject","body"} entries');
  const seen = new Set<number>();
  return value.map((m: any) => {
    if (!m || typeof m !== 'object' || Array.isArray(m) || Object.keys(m).some((k) => !['pull', 'subject', 'body'].includes(k))) throw new Error('each merge message takes only pull, subject and body');
    if (!Number.isSafeInteger(m.pull) || !listed.includes(m.pull) || seen.has(m.pull)) throw new Error('each merge message needs a distinct pull from --pulls');
    seen.add(m.pull);
    if (typeof m.subject !== 'string' || !m.subject.trim() || m.subject.length > 1024) throw new Error(`merge message for PR #${m.pull} needs a subject`);
    if (/[\r\n]/.test(m.subject)) throw new Error(`merge message subject for PR #${m.pull} must be a single line; put the rest in body`);
    if (hasHiddenCharacters(m.subject)) throw new Error(`merge message subject for PR #${m.pull} contains hidden or control characters`);
    if (m.body !== undefined && (typeof m.body !== 'string' || m.body.length > 65536 || m.body.includes('\0'))) throw new Error(`merge message body for PR #${m.pull} must be text`);
    return { pull: m.pull, subject: m.subject, body: m.body ?? '' };
  });
}
