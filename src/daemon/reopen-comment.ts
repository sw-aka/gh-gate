import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import { validateOperation, type OperationFields } from '../shared/operations.ts';
import { StaleStateError } from '../shared/verification.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import * as identity from './github-identity.ts';
import * as github from './github.ts';

type Api = typeof github.api;
const pick = (o: any, keys: string[]) => Object.fromEntries(keys.map(key => [key, o[key] ?? null]));
export const applies = (type: string, fields: OperationFields) => ['issue.reopen', 'pr.reopen'].includes(type) && fields.comment !== undefined;
function immutable<T>(value: T): T {
  const result = structuredClone(value);
  const freeze = (v: any) => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } };
  freeze(result); return result;
}
function actor(raw: any) {
  identity.positiveId(raw?.id);
  if (typeof raw.node_id !== 'string' || !raw.node_id || typeof raw.login !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(raw.login)) throw new Error('invalid reopen comment account identity');
  return { id: raw.id, node_id: raw.node_id, login: raw.login };
}
function timestamp(raw: any): string {
  if (typeof raw !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(raw) || !Number.isFinite(Date.parse(raw))) throw new Error('invalid reopen comment timestamp');
  return raw;
}
const same = (a: unknown, b: unknown) => { if (!isDeepStrictEqual(a, b)) throw new StaleStateError('Reopen target or acting account changed. Refresh and review again.'); };

export function createReopenComment(deps: { api: Api; withCredential?: CredentialScope<Api> }) {
  const scoped = credentialScope(deps.api, deps.withCredential), busy = new Set<string>();
  async function observe(api: Api, type: string, repo: string, target: string, guard: () => Promise<void>) {
    const read = async (path: string) => { await guard(); const value = await api(path, 'GET', undefined, guard); await guard(); return value; };
    const viewer = actor(await read('user')), isPr = type === 'pr.reopen';
    const issue = await read(`repos/${repo}/issues/${target}`);
    identity.issueIdentity(issue, repo, Number(target), isPr ? 'pr' : 'issue');
    const result: Record<string, any> = { reopenComment: { version: 1, viewer }, issue: pick(issue, ['id', 'node_id', 'number', 'title', 'body', 'state', 'state_reason', 'locked', 'active_lock_reason', 'html_url']) };
    result.issue.updated_at = timestamp(issue.updated_at);
    result.issue.labels = (issue.labels ?? []).map((l: any) => typeof l === 'string' ? l : l.name).sort();
    result.issue.assignees = (issue.assignees ?? []).map((u: any) => u.login).sort();
    result.issue.milestone = issue.milestone ? pick(issue.milestone, ['number', 'title']) : null;
    if (isPr) {
      const pr = await read(`repos/${repo}/pulls/${target}`);
      identity.pullIdentity(pr, repo, Number(target));
      result.pr = pick(pr, ['id', 'node_id', 'number', 'title', 'body', 'state', 'draft', 'merged', 'html_url']);
      result.pr.updated_at = timestamp(pr.updated_at);
      result.pr.head = { sha: pr.head.sha, ref: pr.head.ref, repo: pr.head.repo?.full_name?.toLowerCase() ?? null };
      result.pr.base = { sha: pr.base.sha, ref: pr.base.ref, repo: pr.base.repo.full_name.toLowerCase() };
    }
    return result;
  }
  async function stable(api: Api, type: string, repo: string, target: string, guard: () => Promise<void>) {
    const first = await observe(api, type, repo, target, guard), second = await observe(api, type, repo, target, guard);
    same(first, second); return second;
  }
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, guard: () => Promise<void> = async () => {}) {
    validateOperation(type, target, fields);
    return scoped(async api => immutable(await stable(api, type, repo, target, guard)), guard);
  }
  async function execute(r: GateRequest, save: (message: string) => Promise<void>, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void>) {
    if (r.status !== 'approved' || !r.operation || !applies(r.type, r.operation.draft)) throw new Error('reopen comment requires approval');
    validateOperation(r.type, r.operation.target, r.operation.draft);
    const capture = () => ({ type: r.type, repo: r.repo, target: r.operation!.target, draft: r.operation!.draft, snapshot: r.operation!.snapshot, revision: r.operation!.revision });
    const pinned = immutable(capture()), op = r.operation;
    if (!pinned.snapshot.reopenComment?.viewer) throw new StaleStateError('Reopen comment has no saved acting account. Refresh and review again.');
    if (busy.has(r.id) || op.steps?.length !== 2 || op.steps.some(step => step.status !== 'waiting')) throw new Error('reopen comment already attempted; inspect recovery instead of replaying');
    const guard = async () => { await beforeRead(); if (r.status !== 'approved') throw new Error('reopen comment approval revoked'); same(capture(), pinned); };
    busy.add(r.id);
    try { return await scoped(async api => {
      let commentTime: string | undefined;
      const verify = async () => {
        const live = await stable(api, pinned.type, pinned.repo, pinned.target, guard);
        // Only the timestamp reported by our acknowledged comment is an expected delta.
        // Other edits, state changes, identities and PR heads must still match exactly.
        if (commentTime) for (const key of ['issue', 'pr']) {
          if (live[key] && Date.parse(live[key].updated_at) === Date.parse(commentTime)) live[key].updated_at = pinned.snapshot[key].updated_at;
        }
        same(live, pinned.snapshot);
        if (live.issue.state !== 'closed' || live.pr && (live.pr.state !== 'closed' || live.pr.merged !== false)) throw new StaleStateError('Reopen requires an unmerged, closed target; refresh and review again.');
        await guard();
      };
      const dispatch = async (index: number, path: string, method: string, data: unknown, accept: (value: any) => void = () => {}) => {
        const step = op.steps![index];
        step.status = 'running'; await save(step.label);
        let dispatched = false;
        try {
          const response = await api(path, method, data, async () => {
            await beforeWrite(); await verify(); await beforeWrite(); await guard(); dispatched = true;
          });
          if (!dispatched) throw new Error('reopen comment dispatch guard was not invoked');
          accept(response); step.status = 'done'; await save(`completed: ${step.label}`);
        } catch (error) {
          step.status = 'failed'; step.error = (error as Error).message.slice(0, 2000); await save(`failed: ${step.label}`); throw error;
        }
      };
      const root = `repos/${pinned.repo}`, isPr = pinned.type === 'pr.reopen';
      await dispatch(0, `${root}/issues/${pinned.target}/comments`, 'POST', { body: pinned.draft.comment }, response => {
        identity.commentIdentity(response, pinned.repo, response?.id);
        identity.apiIdentity(response.issue_url, pinned.repo, `/issues/${pinned.target}`);
        same(actor(response.user), pinned.snapshot.reopenComment.viewer); same(response.body, pinned.draft.comment);
        commentTime = timestamp(response.created_at);
        op.steps![0].url = response.html_url;
      });
      await dispatch(1, `${root}/${isPr ? 'pulls' : 'issues'}/${pinned.target}`, 'PATCH', { state: 'open', ...(!isPr ? { state_reason: 'reopened' } : {}) });
      return pinned.snapshot.issue.html_url;
    }, guard); } finally { busy.delete(r.id); }
  }
  return { snapshot, execute };
}
const production = createReopenComment({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const snapshot = production.snapshot;
export const execute = production.execute;
