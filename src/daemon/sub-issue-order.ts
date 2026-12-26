// Fixed same-repository sub-issue priority route. No implicit issue moves or retries.
import { isDeepStrictEqual } from 'node:util';
import { validateSubIssueOrderOperation, type SubIssueOrderFields } from '../shared/sub-issue-order.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE } from '../shared/validate.ts';
import * as identity from './github-identity.ts';
import * as github from './github.ts';

export const SUB_ISSUE_ORDER_LIMITS = Object.freeze({ pageSize: 100, children: 500, pageBytes: 1024 * 1024 });
interface Issue { id: number; number: number; title: string; state: string; html_url: string; updated_at: string }
function issue(value: any, repo: string, number: number): Issue {
  identity.issueIdentity(value, repo, number);
  if (number > 9999999999 || typeof value.title !== 'string' || Buffer.byteLength(value.title) > 4096 || value.title.includes('\0') ||
      !['open', 'closed'].includes(value.state) || typeof value.updated_at !== 'string' || value.updated_at.length > 64 ||
      !/^\d{4}-\d\d-\d\dT/.test(value.updated_at) || !Number.isFinite(Date.parse(value.updated_at))) throw new Error('invalid or oversized sub-issue context');
  return { id: value.id, number, title: value.title, state: value.state, html_url: value.html_url, updated_at: value.updated_at };
}
async function read(repo: string, target: string): Promise<{ parent: Issue; children: Issue[] }> {
  const route = `repos/${repo}/issues/${target}`;
  const parent = issue(await github.api(route), repo, Number(target));
  const children: Issue[] = [], ids = new Set<number>(), numbers = new Set<number>();
  const limits = SUB_ISSUE_ORDER_LIMITS;
  // The last empty page proves completeness when exactly the maximum is present.
  for (let page = 1; page <= limits.children / limits.pageSize + 1; page++) {
    const raw = await github.api(`${route}/sub_issues?per_page=${limits.pageSize}&page=${page}`);
    if (!Array.isArray(raw) || raw.length > limits.pageSize || Buffer.byteLength(JSON.stringify(raw)) > limits.pageBytes) throw new Error('invalid or oversized sub-issue collection page');
    if (children.length + raw.length > limits.children) throw new Error('sub-issue listing incomplete: exceeds the 500 child limit');
    for (const value of raw) {
      const child = issue(value, repo, value?.number);
      if (ids.has(child.id) || numbers.has(child.number) || child.id === parent.id || child.number === parent.number) throw new Error('sub-issue listing contains duplicate or parent identities');
      ids.add(child.id); numbers.add(child.number); children.push(child);
    }
    if (raw.length < limits.pageSize) return { parent, children };
  }
  throw new Error('sub-issue listing incomplete: bounded pagination limit');
}
const membership = (entries: Issue[]) => entries.map(({ id, number }) => ({ id, number }));
async function consistentRead(repo: string, target: string, outcomeOnly = false) {
  const before = await read(repo, target), current = await read(repo, target);
  const checked = (value: typeof before) => outcomeOnly ? { parent: value.parent.id, children: membership(value.children) } : value;
  if (!isDeepStrictEqual(checked(before), checked(current))) throw new Error('sub-issue context changed while loading; refresh and review again');
  return current;
}
function ordered(context: Awaited<ReturnType<typeof read>>, fields: SubIssueOrderFields) {
  const position = fields.before === undefined ? 'after' : 'before';
  const child = context.children.find((entry) => entry.number === fields.child);
  const anchor = context.children.find((entry) => entry.number === fields[position]);
  if (!child || !anchor) throw new Error('child and sibling anchor must both belong to the selected parent');
  const after = context.children.filter((entry) => entry.id !== child.id);
  after.splice(after.findIndex((entry) => entry.id === anchor.id) + Number(position === 'after'), 0, child);
  if (after.every((entry, index) => entry.id === context.children[index].id)) throw new Error('sub-issue is already in the requested position; no mutation was sent');
  return { parent: context.parent, child, anchor, position, before: context.children, after };
}

/** Ordered sibling state participates in the normal approval revision and stale guard. */
export async function snapshot(type: string, repo: string, target: string, fields: OperationFields): Promise<Record<string, any>> {
  if (!REPO_RE.test(repo) || repo.length > 255) throw new Error('invalid repository');
  const valid = validateSubIssueOrderOperation(type, target, fields);
  const context = await consistentRead(repo, target);
  return { issue: context.parent, subIssueOrder: ordered(context, valid.fields) };
}

/** One approved mutation followed by observation. Uncertain outcomes are never replayed. */
export async function execute(r: GateRequest, beforeWrite: () => Promise<void> = async () => {}): Promise<string> {
  if (r.status !== 'approved') throw new Error('sub-issue ordering execution requires normal Gate human approval');
  const op = r.operation!;
  const { fields } = validateSubIssueOrderOperation(r.type, op.target, op.draft);
  const live = await snapshot(r.type, r.repo, op.target, fields);
  if (!isDeepStrictEqual(live, op.snapshot)) throw new Error('sub-issue context changed; refresh and review again before approving');
  const saved = live.subIssueOrder;
  const data = { sub_issue_id: saved.child.id, [`${saved.position}_id`]: saved.anchor.id };
  await beforeWrite();
  const result = await github.api(`repos/${r.repo}/issues/${op.target}/sub_issues/priority`, 'PATCH', data, beforeWrite);
  try {
    // REST describes an issue response without specifying its role. Accept only
    // one of the two directly mutated, already approved issue identities. The
    // complete post-read below, not this response, proves the requested order.
    const expected = [saved.parent, saved.child].find((entry) => entry.number === result?.number && entry.id === result?.id);
    if (!expected) throw new Error('unexpected result identity');
    identity.issueIdentity(result, r.repo, expected.number);
    const current = await consistentRead(r.repo, op.target, true);
    if (current.parent.id !== saved.parent.id || !isDeepStrictEqual(membership(current.children), membership(saved.after))) throw new Error('result order or membership changed');
  } catch (e) {
    throw new Error('sub-issue ordering outcome could not be confirmed; inspect GitHub before submitting a new request (no automatic retry)', { cause: e });
  }
  return saved.parent.html_url;
}
