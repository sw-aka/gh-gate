import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import { operationSpec, validateOperation, type OperationFields } from '../shared/operations.ts';
import { isLastComment } from '../shared/last-comment.ts';
import { StaleStateError } from '../shared/verification.ts';
import * as identity from './github-identity.ts';
import * as github from './github.ts';

type Api = typeof github.api;
const noop = async () => {};
const pick = (o: any, keys: string[]) => Object.fromEntries(keys.map(key => [key, o[key] ?? null]));
function immutable<T>(value: T): T {
  const result = structuredClone(value);
  const freeze = (v: any) => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } };
  freeze(result); return result;
}
function node(value: any) { if (typeof value !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value)) throw new Error('invalid last-comment node identity'); return value; }
function actor(raw: any) {
  identity.positiveId(raw?.id); node(raw.node_id);
  if (typeof raw.login !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/.test(raw.login)) throw new Error('invalid last-comment actor');
  return { id: raw.id, node_id: raw.node_id, login: raw.login };
}
function timestamp(raw: any) {
  if (typeof raw !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(raw) || !Number.isFinite(Date.parse(raw))) throw new Error('invalid last-comment timestamp');
  return raw;
}
function body(raw: any) { if (typeof raw !== 'string' || raw.includes('\0') || Buffer.byteLength(raw) > 65536) throw new Error('invalid or oversized last-comment body'); return raw; }
function comment(raw: any, repo: string, target: string) {
  identity.commentIdentity(raw, repo, raw?.id);
  identity.apiIdentity(raw.url, repo, `/issues/comments/${raw.id}`);
  identity.apiIdentity(raw.issue_url, repo, `/issues/${target}`);
  node(raw.node_id); body(raw.body); timestamp(raw.created_at); timestamp(raw.updated_at);
  if (Date.parse(raw.updated_at) < Date.parse(raw.created_at)) throw new Error('invalid last-comment timestamp order');
  return { id: raw.id as number, node_id: raw.node_id as string, url: raw.url as string, html_url: raw.html_url as string, issue_url: raw.issue_url as string, body: raw.body as string, created_at: raw.created_at as string, updated_at: raw.updated_at as string, user: raw.user === null ? null : actor(raw.user) };
}
function same(a: unknown, b: unknown) { if (!isDeepStrictEqual(a, b)) throw new StaleStateError('Last-comment context or acting account changed. Refresh and review again.'); }
/** Refresh may replace body/context evidence, never silently select a new object. */
export function assertPins(previous: any, next: any) {
  if (!previous?.lastComment) return;
  const pins = (s: any) => ({ repository: pick(s.lastComment.repository, ['id', 'node_id', 'full_name']), viewer: s.lastComment.viewer,
    issue: pick(s.issue, ['id', 'node_id', 'number', 'html_url']), pr: s.pr ? pick(s.pr, ['id', 'node_id', 'number', 'html_url']) : null,
    comment: s.lastComment.comment ? { ...pick(s.lastComment.comment, ['id', 'node_id', 'url', 'issue_url', 'html_url']), user: s.lastComment.comment.user } : null });
  if (!isDeepStrictEqual(pins(previous), pins(next))) throw new StaleStateError('The pinned account, repository, object or last comment changed. Submit a new request to select a different target.');
}
export function effect(snapshot: any, fields: OperationFields): 'create' | 'edit' | 'delete' | 'blocked' {
  if (!snapshot?.lastComment) return 'blocked';
  if (snapshot.lastComment.comment) return fields.mode as 'edit' | 'delete';
  return fields.mode === 'edit' && fields['create-if-none'] === true ? 'create' : 'blocked';
}
export function prepareErrors(r: GateRequest): string[] {
  const op = r.operation!, e = op.snapshot.lastComment;
  if (!e) return ['Refresh to resolve the daemon account and its last conversation comment.'];
  if (e.repository.archived || e.repository.disabled) return ['The repository is archived or disabled.'];
  const action = effect(op.snapshot, op.draft);
  if (action === 'blocked') return ['This daemon account has no eligible comment. Creation requires edit mode and create-if-none.'];
  if (e.comment && e.permissions?.[action === 'delete' ? 'viewerCanDelete' : 'viewerCanUpdate'] !== true) return [`The daemon account cannot ${action} this comment.`];
  return [];
}
export function enrich(r: GateRequest) {
  const op = r.operation!; op.spec = operationSpec(r.type);
  r.prepareErrors = prepareErrors(r);
  // Never clear an attempted checkpoint, even if called again during recovery.
  if (!op.steps || op.steps.every(s => s.status === 'waiting')) op.steps = [{ label: `${effect(op.snapshot, op.draft)} last conversation comment`, status: 'waiting' }];
}
const PERMISSIONS = 'query GateLastComment($id:ID!){node(id:$id){... on IssueComment{id viewerCanUpdate viewerCanDelete}}}';
export function createLastComment(scoped: typeof github.withLastCommentCredential) {
  const busy = new Set<string>(), attempted = new Set<string>();
  async function observe(api: Api, type: string, repo: string, target: string, guard: () => Promise<void>) {
    const read = async (path: string, data?: unknown) => {
      await guard(); let checked = false;
      const raw = await api(path, data === undefined ? 'GET' : 'POST', data, async () => { await guard(); checked = true; });
      await guard(); if (!checked) throw new Error('last-comment read guard was not invoked');
      if (Buffer.byteLength(JSON.stringify(raw)) > 8 * 1024 * 1024) throw new Error('last-comment response exceeds bound');
      return raw;
    };
    const root = `repos/${repo}`, repository = await read(root), viewer = actor(await read('user'));
    identity.repositoryIdentity(repository, repo); node(repository.node_id);
    if (typeof repository.archived !== 'boolean' || typeof repository.disabled !== 'boolean') throw new Error('incomplete last-comment repository');
    const isPr = type === 'pr.comment-last', issue = await read(`${root}/issues/${target}`);
    identity.issueIdentity(issue, repo, Number(target), isPr ? 'pr' : 'issue'); node(issue.node_id); timestamp(issue.updated_at);
    const result: Record<string, any> = { issue: pick(issue, ['id', 'node_id', 'number', 'title', 'body', 'state', 'locked', 'updated_at', 'html_url']) };
    if (isPr) {
      const pr = await read(`${root}/pulls/${target}`); identity.pullIdentity(pr, repo, Number(target)); node(pr.node_id); timestamp(pr.updated_at);
      result.pr = { ...pick(pr, ['id', 'node_id', 'number', 'title', 'body', 'state', 'draft', 'merged', 'updated_at', 'html_url']), head: pick(pr.head, ['sha', 'ref']), base: pick(pr.base, ['sha', 'ref']) };
    }
    const seen = new Set<number>(), eligible: ReturnType<typeof comment>[] = [];
    let complete = false, bytes = 0;
    // Explicit bounded pagination. Deleted authors are ineligible, never inferred from login alone.
    for (let page = 1; page <= 11; page++) {
      const values = await read(`${root}/issues/${target}/comments?per_page=100&page=${page}`);
      if (!Array.isArray(values) || values.length > 100) throw new Error('invalid last-comment page');
      bytes += Buffer.byteLength(JSON.stringify(values));
      if (bytes > 16 * 1024 * 1024) throw new Error('last-comment evidence exceeds bound');
      for (const raw of values) {
        const c = comment(raw, repo, target);
        same(c.html_url, `${issue.html_url}#issuecomment-${c.id}`);
        if (seen.has(c.id) || seen.size >= 1000) throw new Error('last-comment pagination is duplicate or exceeds 1000 comments');
        seen.add(c.id);
        if (c.user?.id === viewer.id) { same(c.user, viewer); eligible.push(c); }
      }
      if (values.length < 100) { complete = true; break; }
    }
    if (!complete) throw new Error('last-comment pagination is incomplete');
    eligible.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
    const selected = eligible.at(-1) ?? null;
    let permissions: { id: string; viewerCanUpdate: boolean; viewerCanDelete: boolean } | null = null;
    if (selected) {
      // A separate exact lookup detects edits/deletions while paginating.
      same(comment(await read(`${root}/issues/comments/${selected.id}`), repo, target), selected);
      const graph = await read('graphql', { query: PERMISSIONS, variables: { id: selected.node_id } });
      permissions = graph?.data?.node;
      if (graph?.errors?.length || !permissions || permissions.id !== selected.node_id || typeof permissions.viewerCanUpdate !== 'boolean' || typeof permissions.viewerCanDelete !== 'boolean') throw new Error('last-comment permissions are unavailable');
    }
    result.lastComment = { version: 1, repository: pick(repository, ['id', 'node_id', 'full_name', 'archived', 'disabled']), viewer, comment: selected, permissions,
      eligibleCount: eligible.length, scannedCount: seen.size };
    return result;
  }
  async function stable(api: Api, type: string, repo: string, target: string, guard: () => Promise<void>) {
    const first = await observe(api, type, repo, target, guard), second = await observe(api, type, repo, target, guard);
    same(first, second); return second;
  }
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, guard = noop) {
    validateOperation(type, target, fields);
    return scoped(async api => immutable(await stable(api, type, repo, target, guard)), guard);
  }
  async function execute(r: GateRequest, save: (message: string) => Promise<void>, beforeWrite: () => Promise<void>, beforeRead = noop) {
    if (r.status !== 'approved' || !r.operation || !isLastComment(r.type)) throw new Error('last-comment requires approval');
    const op = r.operation; validateOperation(r.type, op.target, op.draft);
    const errors = prepareErrors(r); if (errors.length) throw new Error(errors.join(' '));
    if (busy.has(r.id) || attempted.has(r.id) || op.steps?.length !== 1 || op.steps[0].status !== 'waiting') throw new Error('last-comment already attempted; inspect GitHub, never replay');
    const capture = () => ({ type: r.type, repo: r.repo, target: op.target, draft: op.draft, snapshot: op.snapshot, revision: op.revision });
    const pinned = immutable(capture()), step = op.steps[0];
    const guard = async () => {
      await beforeRead();
      if (r.status !== 'approved') throw new Error('last-comment approval revoked');
      if (r.operation !== op || op.steps?.[0] !== step) throw new StaleStateError('Last-comment request changed during execution');
      same(capture(), pinned);
    };
    busy.add(r.id);
    try { return await scoped(async (api, deleteComment) => {
      const action = effect(pinned.snapshot, pinned.draft), selected = pinned.snapshot.lastComment.comment;
      const path = action === 'create' ? `repos/${pinned.repo}/issues/${pinned.target}/comments` : `repos/${pinned.repo}/issues/comments/${selected.id}`;
      step.status = 'running'; attempted.add(r.id); await save(`Attempt ${action} last conversation comment; never replay`);
      let dispatched = false;
      try {
        const beforeDispatch = async () => {
          await beforeWrite(); await guard();
          same(await stable(api, pinned.type, pinned.repo, pinned.target, guard), pinned.snapshot);
          await beforeWrite(); await guard(); dispatched = true;
        };
        const response = action === 'delete' ? await deleteComment(path, beforeDispatch)
          : await api(path, action === 'edit' ? 'PATCH' : 'POST', { body: pinned.draft.body }, beforeDispatch);
        if (!dispatched) throw new Error('last-comment write guard was not invoked');
        if (action === 'delete' && (response?.status !== 204 || response.body !== '')) throw new Error('Unexpected GitHub comment deletion acknowledgement; expected empty HTTP 204. Inspect the pinned target; never replay.');
        let url = pinned.snapshot.issue.html_url;
        if (action !== 'delete') {
          const c = comment(response, pinned.repo, pinned.target);
          same(c.html_url, `${pinned.snapshot.issue.html_url}#issuecomment-${c.id}`);
          same(c.user, pinned.snapshot.lastComment.viewer); same(c.body, pinned.draft.body);
          if (selected) { same(c.id, selected.id); same(c.node_id, selected.node_id); }
          url = c.html_url;
        }
        step.url = url; step.status = 'done'; await save(`Completed ${action} last conversation comment`); return url;
      } catch (error) {
        step.status = 'failed'; step.error = dispatched ? 'Mutation outcome is uncertain. Inspect the pinned target; no replay or recovery write is available.' : 'Mutation was not dispatched. Submit a new request after inspecting the failure.';
        await save(step.error); throw error;
      }
    }, guard); } finally { busy.delete(r.id); }
  }
  return { snapshot, execute };
}
const production = createLastComment(github.withLastCommentCredential);
export const snapshot = production.snapshot;
export const execute = production.execute;
