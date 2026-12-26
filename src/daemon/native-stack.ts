// GitHub's own stacked pull requests: fixed stacks routes, no implicit retries.
import { isDeepStrictEqual } from 'node:util';
import { stackPulls } from '../shared/native-stack.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { REPO_RE, SHA_RE } from '../shared/validate.ts';
import { apiIdentity, positiveId, pullIdentity, samePullBranchRepository } from './github-identity.ts';
import * as github from './github.ts';

type Api = typeof github.api;
const invalid = () => new Error('GitHub returned an invalid stack');

/** Stacked PRs are a per-repository GitHub feature; the stacks list answers 404 when it is off. */
export async function enabled(api: Api, repo: string, lenient = false): Promise<boolean> {
  try { await api(`repos/${repo}/stacks?per_page=1`); return true; } catch (e) { if (lenient || [403, 404, 410].includes(httpStatus(e) ?? 0)) return false; throw e; }
}

/** A PR's `stack` membership as GitHub reports it on the pull request, or null. */
export function membership(pr: any): { id: number; number: number; size: number; position: number } | null {
  const s = pr?.stack;
  if (s === undefined || s === null) return null;
  for (const key of ['id', 'number', 'size', 'position']) positiveId(s[key]);
  if (s.position > s.size) throw invalid();
  return { id: s.id, number: s.number, size: s.size, position: s.position };
}

/**
 * The open GitHub stack holding a PR, from the PR's own `stack` field or else the stacks list
 * (`?pull_request=`), so a PR GitHub has not yet marked is still found. Null where stacks are off.
 */
export async function stackFor(api: Api, repo: string, pr: any, lenient = false): Promise<{ id: number; number: number } | null> {
  const own = membership(pr);
  if (own) return { id: own.id, number: own.number };
  let list: unknown;
  try { list = await api(`repos/${repo}/stacks?pull_request=${pr.number}`); } catch (e) { if (lenient || [403, 404, 410].includes(httpStatus(e) ?? 0)) return null; throw e; }
  try {
    if (!Array.isArray(list)) throw invalid();
    const found = list.map((s) => record(s, repo)).find((s) => s.open && s.pulls.some((p) => p.number === pr.number && p.state === 'open'));
    return found ? { id: found.id, number: found.number } : null;
  } catch (e) { if (lenient) return null; throw e; }
}

export interface StackPull { id: number; number: number; title: string; state: 'open' | 'closed'; merged: boolean; draft: boolean; html_url: string; head: { ref: string; sha: string }; base: { ref: string } }
export interface StackRecord { id: number; number: number; open: boolean; base: string; pulls: StackPull[] }

/** The stack object returned by the stacks routes, bottom PR first. */
export function record(value: any, repo: string, number?: number): StackRecord {
  positiveId(value?.id); positiveId(value?.number);
  if (number !== undefined && value.number !== number) throw invalid();
  apiIdentity(value.url, repo, `/stacks/${value.number}`);
  if (typeof value.open !== 'boolean' || typeof value.base?.ref !== 'string' || !Array.isArray(value.pull_requests) || value.pull_requests.length > 100) throw invalid();
  const pulls = value.pull_requests.map((p: any): StackPull => {
    positiveId(p?.id); positiveId(p?.number);
    apiIdentity(p.url, repo, `/pulls/${p.number}`);
    if (!['open', 'closed'].includes(p.state) || typeof p.title !== 'string' || typeof p.draft !== 'boolean' || typeof p.html_url !== 'string'
      || typeof p.head?.ref !== 'string' || typeof p.head?.sha !== 'string' || !SHA_RE.test(p.head.sha) || typeof p.base?.ref !== 'string'
      || (p.merged_at !== null && typeof p.merged_at !== 'string')) throw invalid();
    if (p.html_url.toLowerCase() !== `https://github.com/${repo}/pull/${p.number}`.toLowerCase()) throw invalid();
    return { id: p.id, number: p.number, title: p.title, state: p.state, merged: typeof p.merged_at === 'string' && p.merged_at !== '', draft: p.draft, html_url: p.html_url, head: { ref: p.head.ref, sha: p.head.sha }, base: { ref: p.base.ref } };
  });
  if (new Set(pulls.map((p: StackPull) => p.number)).size !== pulls.length) throw invalid();
  return { id: value.id, number: value.number, open: value.open, base: value.base.ref, pulls };
}

export async function readStack(api: Api, repo: string, number: number): Promise<StackRecord | null> {
  try { return record(await api(`repos/${repo}/stacks/${number}`), repo, number); } catch (e) { if (httpStatus(e) === 404) return null; throw e; }
}

/** An open same-repository PR with the fields a stack link depends on. */
async function readPull(api: Api, repo: string, number: number) {
  const pr = await api(`repos/${repo}/pulls/${number}`);
  pullIdentity(pr, repo, number);
  if (pr.state !== 'open') throw new Error(`PR #${number} is not open`);
  if (!samePullBranchRepository(pr, repo)) throw new Error(`PR #${number} must have its head and base in this repository; cross-repository stacks are unsupported`);
  if (typeof pr.head.sha !== 'string' || !SHA_RE.test(pr.head.sha)) throw invalid();
  return { id: pr.id, node_id: pr.node_id, number, title: pr.title, draft: pr.draft === true, html_url: pr.html_url, head: { ref: pr.head.ref, sha: pr.head.sha }, base: { ref: pr.base.ref }, stack: membership(pr) };
}

async function linkContext(api: Api, repo: string, numbers: number[]) {
  if (!await enabled(api, repo)) throw new Error('stacked pull requests are not enabled for this repository');
  const pulls: Awaited<ReturnType<typeof readPull>>[] = [];
  for (const n of numbers) pulls.push(await readPull(api, repo, n));
  for (let i = 1; i < pulls.length; i++) {
    if (pulls[i].base.ref !== pulls[i - 1].head.ref) throw new Error(`PR #${pulls[i].number} must be based on ${pulls[i - 1].head.ref}, the head of PR #${pulls[i - 1].number}; a GitHub stack is a chain of PRs, bottom first`);
  }
  const stacked = pulls.filter((p) => p.stack);
  if (!stacked.length) return { mode: 'create' as const, pulls, stack: null, add: numbers };
  const ids = new Set(stacked.map((p) => p.stack!.id));
  if (ids.size !== 1) throw new Error('these PRs belong to different GitHub stacks; unstack one first');
  const stack = await readStack(api, repo, stacked[0].stack!.number);
  if (!stack || stack.id !== stacked[0].stack!.id) throw new Error('GitHub stack changed while loading; refresh and review again');
  const existing = stack.pulls.map((p) => p.number), k = stacked.length;
  if (pulls.slice(0, k).some((p) => !p.stack) || !isDeepStrictEqual(numbers.slice(0, k), existing.slice(-k))) {
    throw new Error(`GitHub stack #${stack.number} is ${existing.map((n) => `#${n}`).join(', ')}; list its PRs first, in order and ending at its top PR #${existing.at(-1)}, then the PRs to add`);
  }
  if (k === numbers.length) throw new Error(`these PRs are already linked as GitHub stack #${stack.number}; nothing to change`);
  return { mode: 'add' as const, pulls, stack, add: numbers.slice(k) };
}

/** The target is a stack number or a PR in the stack; both come from the repository's issue number sequence. */
async function unstackContext(api: Api, repo: string, number: number) {
  const stack = await readStack(api, repo, number);
  if (stack) return { mode: 'unstack' as const, stack };
  let pr: any;
  try { pr = await api(`repos/${repo}/pulls/${number}`); } catch (e) { if (httpStatus(e) === 404) throw new Error(`#${number} is neither a GitHub stack nor a pull request in ${repo}`); throw e; }
  pullIdentity(pr, repo, number);
  const found = await stackFor(api, repo, pr);
  if (!found) throw new Error(`PR #${number} is not in a GitHub stack`);
  const held = await readStack(api, repo, found.number);
  if (!held || held.id !== found.id || !held.pulls.some((p) => p.number === number)) throw new Error('GitHub stack changed while loading; refresh and review again');
  return { mode: 'unstack' as const, stack: held, pull: number };
}

export async function snapshot(type: string, repo: string, target: string, fields: OperationFields, api: Api = github.api): Promise<Record<string, any>> {
  if (!REPO_RE.test(repo) || repo.length > 255) throw new Error('invalid repository');
  if (type === 'stack.link') return { nativeStack: await linkContext(api, repo, stackPulls(fields.pulls, 2)) };
  if (type === 'stack.unstack') return { nativeStack: await unstackContext(api, repo, Number(target)) };
  throw new Error(`unsupported stack operation: ${type}`);
}

export function stepLabel(r: GateRequest): string {
  const s = r.operation!.snapshot.nativeStack, list = (ns: number[]) => ns.map((n) => `#${n}`).join(', ');
  if (s.mode === 'create') return `Link ${list(s.add)} as a GitHub stack`;
  if (s.mode === 'add') return `Add ${list(s.add)} to GitHub stack #${s.stack.number}`;
  return `Unstack GitHub stack #${s.stack.number}`;
}

const unconfirmed = (e: unknown) => new Error('GitHub stack outcome could not be confirmed; inspect GitHub before submitting a new request (no automatic retry)', { cause: e });

/** Creates a GitHub stack from open PRs that form a base-to-head chain, bottom first. Returns the stack. */
export async function create(api: Api, repo: string, numbers: number[], beforeDispatch: () => Promise<void>): Promise<StackRecord> {
  const result = await api(`repos/${repo}/stacks`, 'POST', { pull_requests: numbers }, beforeDispatch);
  try {
    const created = record(result, repo);
    if (!isDeepStrictEqual(created.pulls.map((p) => p.number), numbers)) throw new Error('stack membership differs');
    return created;
  } catch (e) { throw unconfirmed(e); }
}

/** One approved stacks write, re-read and compared with the reviewed context just before dispatch. */
export async function execute(r: GateRequest, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void> = async () => {}): Promise<string> {
  if (r.status !== 'approved') throw new Error('stack execution requires normal Gate human approval');
  const op = r.operation!, saved = structuredClone(op.snapshot), repo = r.repo, s = saved.nativeStack;
  // The single step mirrors the outcome so the request page does not keep showing it as waiting.
  const item = op.steps?.[0];
  if (item) item.status = 'running';
  try {
    const url = await write();
    if (item) { item.status = 'done'; item.url = url; }
    return url;
  } catch (e) {
    if (item) { item.status = 'failed'; item.error = String((e as Error).message).slice(0, 2000); }
    throw e;
  }
  async function write(): Promise<string> {
    return github.withCredential(async (api) => {
      const verify = async () => {
        if (!isDeepStrictEqual(await snapshot(r.type, repo, op.target, op.draft, api), saved)) throw new Error('GitHub stack context changed; refresh and review again');
      };
      await verify();
      const dispatch = async () => { await verify(); await beforeWrite(); };
      if (s.mode === 'create') {
        const created = await create(api, repo, s.add, dispatch);
        return created.pulls.at(-1)!.html_url;
      }
      if (s.mode === 'add') {
        const result = await api(`repos/${repo}/stacks/${s.stack.number}/add`, 'POST', { pull_requests: s.add }, dispatch);
        try {
          const updated = record(result, repo, s.stack.number);
          if (updated.id !== s.stack.id || !isDeepStrictEqual(updated.pulls.map((p) => p.number), [...s.stack.pulls.map((p: StackPull) => p.number), ...s.add])) throw new Error('stack membership differs');
          return updated.pulls.at(-1)!.html_url;
        } catch (e) { throw unconfirmed(e); }
      }
      const result = await api(`repos/${repo}/stacks/${s.stack.number}/unstack`, 'POST', undefined, dispatch);
      try {
        // 204 (no body) dissolves the stack; 200 returns the PRs GitHub kept (merged or queued).
        const remaining = result === null || result === undefined || result === '' ? null : record(result, repo, s.stack.number);
        const kept = new Set((remaining?.pulls ?? []).map((p) => p.number));
        // GitHub keeps merged (and queued) PRs; an open PR it kept is not confirmed as unstacked.
        if (remaining && (remaining.id !== s.stack.id || remaining.pulls.some((p) => p.state === 'open' && !p.merged || !s.stack.pulls.some((q: StackPull) => q.number === p.number)))) throw new Error('unexpected remaining stack');
        for (const p of s.stack.pulls as StackPull[]) {
          if (kept.has(p.number) || p.merged || p.state !== 'open') continue;
          const live = await api(`repos/${repo}/pulls/${p.number}`);
          pullIdentity(live, repo, p.number);
          if (membership(live)) throw new Error(`PR #${p.number} is still stacked`);
        }
        return s.stack.pulls[0]?.html_url ?? `https://github.com/${repo}/pulls`;
      } catch (e) { throw unconfirmed(e); }
    }, beforeRead);
  }
}
