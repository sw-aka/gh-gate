// Fixed GraphQL mutations only. No gh/shell fallback, opaque agent-supplied query, or write retry.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isCollaboration } from '../shared/collaboration.ts';
import { validateOperation, type OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE } from '../shared/validate.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { apiIdentity, commentIdentity, issueIdentity, positiveId, repositoryIdentity } from './github-identity.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import * as github from './github.ts';

export type CollaborationApi = typeof github.api;
const REPOSITORY = 'id nameWithOwner url isArchived isDisabled';
const CATEGORY = 'id name slug';
const DISCUSSION = `id number url title body updatedAt closed locked category { ${CATEGORY} } labels(first:100) { nodes { id name } pageInfo { hasNextPage } } repository { ${REPOSITORY} }`;
const VIEWER = 'id login';
const CATEGORIES = `discussionCategories(first:100) { nodes { ${CATEGORY} } pageInfo { hasNextPage } }`;
const DISCUSSION_READ = `query GateDiscussion($owner:String!,$name:String!,$number:Int!){ viewer { ${VIEWER} } repository(owner:$owner,name:$name){ ${REPOSITORY} hasDiscussionsEnabled ${CATEGORIES} discussion(number:$number){ ${DISCUSSION} } } }`;
const DISCUSSION_CREATE_READ = `query GateDiscussionCreate($owner:String!,$name:String!){ viewer { ${VIEWER} } repository(owner:$owner,name:$name){ ${REPOSITORY} hasDiscussionsEnabled ${CATEGORIES} } }`;
const ISSUE_READ = `query GateIssueDelete($owner:String!,$name:String!,$number:Int!){ viewer { ${VIEWER} } repository(owner:$owner,name:$name){ ${REPOSITORY} issue(number:$number){ id number url title body updatedAt repository { ${REPOSITORY} } } } }`;
const DELETE_ISSUE = `mutation GateDeleteIssue($input:DeleteIssueInput!){ deleteIssue(input:$input){ clientMutationId repository { ${REPOSITORY} } } }`;
const CREATE_DISCUSSION = `mutation GateCreateDiscussion($input:CreateDiscussionInput!){ createDiscussion(input:$input){ clientMutationId discussion { ${DISCUSSION} } } }`;
const EDIT_DISCUSSION = `mutation GateEditDiscussion($input:UpdateDiscussionInput!){ updateDiscussion(input:$input){ clientMutationId discussion { ${DISCUSSION} } } }`;
const ADD_COMMENT = `mutation GateDiscussionComment($input:AddDiscussionCommentInput!){ addDiscussionComment(input:$input){ clientMutationId comment { id databaseId url body author { login } replyTo { id } discussion { ${DISCUSSION} } } } }`;
const NODE_COMMENT = `query GateDiscussionCommentResult($id:ID!){ viewer { ${VIEWER} } node(id:$id){ ... on DiscussionComment { id databaseId url body author { login } replyTo { id } discussion { ${DISCUSSION} } } } }`;

function same(a: unknown, b: unknown, message: string) { if (!isDeepStrictEqual(a, b)) throw new Error(message); }
function immutable<T>(raw: T): T {
  const copy = structuredClone(raw);
  const freeze = (v: any) => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } };
  freeze(copy); return copy;
}
function bounded(value: unknown) { if (Buffer.byteLength(JSON.stringify(value) ?? '') > 4 * 1024 * 1024) throw new Error('collaboration evidence exceeds 4 MiB'); }
function text(raw: unknown, max = 65536): string { if (typeof raw !== 'string' || raw.includes('\0') || Buffer.byteLength(raw) > max) throw new Error('invalid collaboration text'); return raw; }
function node(raw: unknown): string { const value = text(raw, 512); if (!/^[\x21-\x7e]+$/.test(value)) throw new Error('invalid collaboration node identity'); return value; }
function date(raw: unknown): string { const v = text(raw, 64); if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v) || !Number.isFinite(Date.parse(v))) throw new Error('invalid collaboration timestamp'); return v; }
function web(raw: unknown, repo: string, suffix: string, hash = ''): string {
  const value = text(raw, 2048), url = new URL(value), prefix = `/${repo}`;
  if (value !== url.href || url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash !== hash || url.pathname.slice(0, prefix.length).toLowerCase() !== prefix || url.pathname.slice(prefix.length) !== suffix) throw new Error('collaboration canonical URL mismatch');
  return value;
}
function graph(raw: any): any { bounded(raw); if (!raw?.data || raw.errors !== undefined && (!Array.isArray(raw.errors) || raw.errors.length)) throw new Error('collaboration GraphQL returned errors or incomplete data'); return raw.data; }
// Only used after a confirmed deleteIssue response and repository identity check.
// GitHub reports a deleted node as null with a field-specific NOT_FOUND error.
function deletedIssueObservation(raw: any): any {
  bounded(raw);
  if (raw?.data?.node === null && Array.isArray(raw.errors) && raw.errors.length > 0
    && raw.errors.every((error: any) => error?.type === 'NOT_FOUND' && isDeepStrictEqual(error.path, ['node']))) return raw.data;
  return graph(raw);
}
function repository(raw: any, repo: string) {
  if (raw?.nameWithOwner?.toLowerCase() !== repo || raw.isArchived !== false || raw.isDisabled !== false) throw new Error('collaboration requires the exact active repository');
  return { id: node(raw.id), nameWithOwner: text(raw.nameWithOwner, 255), url: web(raw.url, repo, ''), isArchived: false, isDisabled: false };
}
function viewer(raw: any) { const login = text(raw?.login, 100); if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(login)) throw new Error('invalid collaboration viewer'); return { id: node(raw.id), login }; }
function category(raw: any) { return { id: node(raw?.id), name: text(raw.name, 1024), slug: text(raw.slug, 1024) }; }
function label(raw: any) { return { id: node(raw?.id), name: text(raw.name, 1024) }; }
function labelConnection(raw: any) {
  if (!Array.isArray(raw?.nodes) || raw.nodes.length > 100 || raw.pageInfo?.hasNextPage !== false) throw new Error('discussion labels are incomplete');
  const labels = raw.nodes.map(label).sort((a: any, b: any) => a.id.localeCompare(b.id));
  if (new Set(labels.map((entry: any) => entry.id)).size !== labels.length) throw new Error('duplicate discussion label identities');
  return labels;
}
function discussion(raw: any, repo: string, info: ReturnType<typeof repository>, number?: number) {
  positiveId(raw?.number); if (raw.number > 2147483647 || number !== undefined && raw.number !== number) throw new Error('discussion number mismatch');
  same(repository(raw.repository, repo), info, 'discussion belongs to a different repository');
  if (typeof raw.closed !== 'boolean' || typeof raw.locked !== 'boolean') throw new Error('discussion state is missing');
  return { id: node(raw.id), number: raw.number as number, url: web(raw.url, repo, `/discussions/${raw.number}`), title: text(raw.title, 4096), body: text(raw.body), updatedAt: date(raw.updatedAt), closed: raw.closed as boolean, locked: raw.locked as boolean, category: category(raw.category), labels: labelConnection(raw.labels), repository: info };
}
function validate(type: string, repo: string, target: string, fields: OperationFields) {
  if (!isCollaboration(type) || !REPO_RE.test(repo) || repo.length > 255) throw new Error('invalid collaboration operation or repository');
  validateOperation(type, target, fields);
  if (target && Number(target) > 2147483647) throw new Error('collaboration target exceeds GraphQL Int');
}
export class CollaborationWriteError extends Error {
  readonly code = 'COLLABORATION_WRITE_UNCERTAIN';
  readonly dispatched = true;
  readonly retryable = false;
  constructor() { super('collaboration write outcome is uncertain; inspect the saved target and any retained result on GitHub before submitting another request (no automatic retry)'); }
}

export function createCollaboration(deps: { api: CollaborationApi; withCredential?: CredentialScope<CollaborationApi> }) {
  const scoped = credentialScope(deps.api, deps.withCredential), busy = new Set<string>(), attempted = new Set<string>();
  async function read(api: CollaborationApi, path: string, guard: () => Promise<void>, data?: unknown) {
    await guard(); let checked = false;
    const out = await api(path, data === undefined ? 'GET' : 'POST', data, async () => { await guard(); checked = true; });
    await guard(); if (!checked) throw new Error('collaboration read dispatch guard was not invoked'); bounded(out); return out;
  }
  async function resolveLabels(api: CollaborationApi, repo: string, names: string[], info: ReturnType<typeof repository>, guard: () => Promise<void>) {
    const [owner, name] = repo.split('/'), resolved: { id: string; name: string }[] = [];
    for (const selected of names) {
      const data = graph(await read(api, 'graphql', guard, { query: `query GateDiscussionLabel($owner:String!,$name:String!,$label:String!){repository(owner:$owner,name:$name){ ${REPOSITORY} label(name:$label){id name} }}`, variables: { owner, name, label: selected } }));
      same(repository(data.repository, repo), info, 'label repository mismatch');
      const found = label(data.repository.label);
      if (found.name.toLowerCase() !== selected.toLowerCase()) throw new Error('discussion label name mismatch');
      if (!resolved.some(entry => entry.id === found.id)) resolved.push(found);
    }
    return resolved;
  }
  async function observe(api: CollaborationApi, type: string, repo: string, target: string, fields: OperationFields, guard: () => Promise<void>) {
    const [owner, name] = repo.split('/'), variables = { owner, name, ...(target ? { number: Number(target) } : {}) };
    const data = graph(await read(api, 'graphql', guard, { query: type === 'issue.delete' ? ISSUE_READ : target ? DISCUSSION_READ : DISCUSSION_CREATE_READ, variables }));
    const info = repository(data.repository, repo), actor = viewer(data.viewer);
    if (type === 'issue.delete') {
      const root = `repos/${repo}`, restRepo = await read(api, root, guard), issue = await read(api, `${root}/issues/${target}`, guard);
      repositoryIdentity(restRepo, repo); issueIdentity(issue, repo, Number(target));
      if (restRepo.node_id !== info.id || restRepo.archived !== false || restRepo.disabled !== false || restRepo.has_issues !== true) throw new Error('REST and GraphQL repository identity or state differs');
      const selected = data.repository.issue;
      same(repository(selected?.repository, repo), info, 'issue repository mismatch');
      if (node(selected?.id) !== node(issue.node_id) || selected.number !== Number(target) || web(selected.url, repo, `/issues/${target}`) !== issue.html_url || selected.title !== issue.title || selected.body !== (issue.body ?? '') || Date.parse(date(selected.updatedAt)) !== Date.parse(date(issue.updated_at))) throw new Error('REST and GraphQL issue evidence differs');
      if (!['open', 'closed'].includes(issue.state) || !Number.isSafeInteger(issue.comments) || issue.comments < 0) throw new Error('invalid issue state or comment count');
      const comments: any[] = [];
      for (let page = 1; ; page++) {
        if (page > 10) throw new Error('issue deletion review exceeds 1000 comments');
        const items = await read(api, `${root}/issues/${target}/comments?per_page=100&page=${page}`, guard);
        if (!Array.isArray(items) || items.length > 100) throw new Error('invalid issue deletion comments');
        for (const item of items) {
          commentIdentity(item, repo, item.id); apiIdentity(item.issue_url, repo, `/issues/${target}`);
          comments.push({ id: item.id, node_id: node(item.node_id), body: text(item.body), updated_at: date(item.updated_at), html_url: item.html_url });
        }
        bounded(comments); if (items.length < 100 || comments.length === issue.comments) break;
      }
      if (comments.length !== issue.comments || new Set(comments.map(c => c.id)).size !== comments.length) throw new Error('issue comments changed or listing is incomplete');
      const current = { id: issue.id as number, node_id: node(issue.node_id), number: Number(target), title: text(issue.title, 4096), body: text(issue.body ?? ''), state: issue.state as string, updated_at: date(issue.updated_at), html_url: issue.html_url as string, comments: comments.length };
      return { issue: current, collaboration: { version: 1, repository: info, viewer: actor, kind: type, comments } };
    }
    if (data.repository.hasDiscussionsEnabled !== true) throw new Error('Discussions are disabled for this repository');
    const connection = data.repository.discussionCategories;
    if (!Array.isArray(connection?.nodes) || connection.nodes.length > 100 || connection.pageInfo?.hasNextPage !== false) throw new Error('discussion category catalog is incomplete');
    const categories = connection.nodes.map(category);
    if (new Set(categories.map((c: any) => c.id)).size !== categories.length) throw new Error('duplicate discussion category identities');
    const matches = fields.category === undefined ? [] : categories.filter((c: any) => c.name === fields.category || c.slug === fields.category);
    if (fields.category !== undefined && matches.length !== 1) throw new Error('category must match exactly one name or slug in this repository');
    const current = target ? discussion(data.repository.discussion, repo, info, Number(target)) : null;
    if (current && !categories.some((c: any) => isDeepStrictEqual(c, current.category))) throw new Error('discussion category not in repository catalog');
    if (type === 'discussion.comment' && current?.locked) throw new Error('discussion is locked; unlock it before requesting a comment');
    const addLabels = await resolveLabels(api, repo, (fields.label ?? fields['add-label'] ?? []) as string[], info, guard);
    const removeLabels = await resolveLabels(api, repo, (fields['remove-label'] ?? []) as string[], info, guard);
    if (addLabels.some(entry => removeLabels.some(other => other.id === entry.id))) throw new Error('a discussion label cannot be both added and removed');
    return { discussion: current, collaboration: { version: 1, repository: info, viewer: actor, kind: type,
      category: matches[0] ?? null, categorySelector: fields.category ?? null, addLabels, removeLabels, labelSelectors: { label: fields.label ?? [], add: fields['add-label'] ?? [], remove: fields['remove-label'] ?? [] } } };
  }
  async function snapshotBound(api: CollaborationApi, type: string, repo: string, target: string, fields: OperationFields, guard: () => Promise<void>) {
    const first = await observe(api, type, repo, target, fields, guard), second = await observe(api, type, repo, target, fields, guard);
    same(first, second, 'collaboration state changed while preparing; refresh and review again'); bounded(second); return immutable(second);
  }
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}) {
    validate(type, repo, target, fields); const pinned = immutable(fields);
    const guard = async () => { await beforeRead(); same(fields, pinned, 'collaboration draft changed while loading'); };
    return scoped(api => snapshotBound(api, type, repo.toLowerCase(), target, pinned, guard), guard);
  }
  async function execute(r: GateRequest, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void>, save: (message: string) => Promise<void> = async () => {}) {
    if (r.status !== 'approved' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) throw new Error('collaboration execution requires Gate approval');
    validate(r.type, r.repo, r.operation.target, r.operation.draft);
    if (busy.has(r.id) || attempted.has(r.id)) throw new Error('collaboration write already reserved or attempted');
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation!.target, draft: r.operation!.draft, original: r.operation!.original, snapshot: r.operation!.snapshot, revision: r.operation!.revision });
    const pinned = immutable(capture()), repo = pinned.repo.toLowerCase(), context = pinned.snapshot.collaboration, current = pinned.snapshot.discussion;
    if (pinned.revision !== createHash('sha256').update(JSON.stringify(pinned.snapshot)).digest('hex')) throw new Error('invalid saved collaboration revision');
    const assertPinned = () => { if (r.status !== 'approved') throw new Error('collaboration approval revoked'); same(capture(), pinned, 'collaboration approved request changed'); };
    const guard = async () => { assertPinned(); await beforeRead(); assertPinned(); };
    busy.add(pinned.id);
    try { return await scoped(async api => {
      const verifyCurrent = async () => { same(await snapshotBound(api, pinned.type, repo, pinned.target, pinned.draft, guard), pinned.snapshot, 'collaboration state changed; refresh and review again'); assertPinned(); };
      await verifyCurrent();
      const input: Record<string, unknown> = { clientMutationId: pinned.id };
      let query: string, resultKey: string;
      if (pinned.type === 'issue.delete') { query = DELETE_ISSUE; resultKey = 'deleteIssue'; input.issueId = pinned.snapshot.issue.node_id; }
      else if (pinned.type === 'discussion.create') { query = CREATE_DISCUSSION; resultKey = 'createDiscussion'; Object.assign(input, { repositoryId: context.repository.id, categoryId: context.category.id, title: pinned.draft.title, body: pinned.draft.body }); }
      else if (pinned.type === 'discussion.edit') { query = EDIT_DISCUSSION; resultKey = 'updateDiscussion'; input.discussionId = current.id; for (const key of ['title', 'body']) if (pinned.draft[key] !== undefined) input[key] = pinned.draft[key]; if (context.category) input.categoryId = context.category.id; }
      else { query = ADD_COMMENT; resultKey = 'addDiscussionComment'; input.discussionId = current.id; input.body = pinned.draft.body; }
      let dispatched = false, response: any;
      try {
        response = graph(await api('graphql', 'POST', { query, variables: { input } }, async () => {
          assertPinned(); await beforeWrite(); await verifyCurrent(); await beforeWrite(); assertPinned();
          if (attempted.has(pinned.id)) throw new Error('collaboration write already attempted');
          attempted.add(pinned.id); dispatched = true;
        }))[resultKey];
      } catch (e) { if (!dispatched) throw e; throw new CollaborationWriteError(); }
      if (!dispatched) { attempted.add(pinned.id); throw new CollaborationWriteError(); }
      try {
        if (response?.clientMutationId !== pinned.id) throw new Error('mutation response marker mismatch');
        if (pinned.type === 'issue.delete') {
          same(repository(response.repository, repo), context.repository, 'deleted issue repository mismatch');
          const info = await read(api, `repos/${repo}`, guard); repositoryIdentity(info, repo); if (info.node_id !== context.repository.id) throw new Error('repository changed after deletion');
          let absent = false;
          try { await read(api, `repos/${repo}/issues/${pinned.target}`, guard); } catch (e) { await guard(); if (![404, 410].includes(httpStatus(e) ?? 0)) throw e; absent = true; }
          if (!absent) throw new Error('issue remains visible after deletion');
          const observed = deletedIssueObservation(await read(api, 'graphql', guard, { query: `query GateDeletedIssue($id:ID!){ viewer { ${VIEWER} } node(id:$id){ id } }`, variables: { id: pinned.snapshot.issue.node_id } }));
          same(viewer(observed.viewer), context.viewer, 'viewer changed after deletion'); if (observed.node !== null) throw new Error('deleted issue node still exists');
          return context.repository.url;
        }
        if (pinned.type === 'discussion.comment') {
          const comment = response.comment;
          const parent = discussion(comment?.discussion, repo, context.repository, Number(pinned.target));
          if (parent.id !== current.id || node(comment.id) === current.id || !Number.isSafeInteger(comment.databaseId) || comment.databaseId < 1) throw new Error('comment identity mismatch');
          const url = web(comment.url, repo, `/discussions/${pinned.target}`, `#discussioncomment-${comment.databaseId}`);
          r.result = { url, edited: !isDeepStrictEqual(pinned.draft, pinned.original) }; await save('retained created discussion comment');
          if (comment.body !== pinned.draft.body || comment.author?.login !== context.viewer.login || comment.replyTo !== null) throw new Error('created comment does not match approved body, actor or top-level placement');
          const observed = graph(await read(api, 'graphql', guard, { query: NODE_COMMENT, variables: { id: comment.id } }));
          same(viewer(observed.viewer), context.viewer, 'comment verification viewer mismatch'); same(observed.node, comment, 'discussion comment readback differs');
          return url;
        }
        const result = discussion(response.discussion, repo, context.repository, pinned.type === 'discussion.edit' ? Number(pinned.target) : undefined);
        r.result = { url: result.url, edited: !isDeepStrictEqual(pinned.draft, pinned.original) }; await save('retained discussion mutation result');
        if (pinned.type === 'discussion.edit' && (result.id !== current.id || result.closed !== current.closed || result.locked !== current.locked || Date.parse(result.updatedAt) < Date.parse(current.updatedAt) || !isDeepStrictEqual(result.labels, current.labels))) throw new Error('edited discussion identity, state or existing labels changed');
        if (pinned.type === 'discussion.create' && (result.closed || result.locked || result.labels.length)) throw new Error('created discussion has unexpected state or labels');
        if (result.title !== (pinned.draft.title ?? current?.title) || result.body !== (pinned.draft.body ?? current?.body) || result.category.id !== (context.category?.id ?? current?.category.id)) throw new Error('discussion result does not match approved contents');
        const observed = await observe(api, 'discussion.edit', repo, String(result.number), {}, guard);
        same(observed.discussion, result, 'discussion readback differs'); same(observed.collaboration.viewer, context.viewer, 'discussion verification viewer mismatch');
        let expected = result;
        for (const [key, verb, inputType] of [['addLabels', 'addLabelsToLabelable', 'AddLabelsToLabelableInput'], ['removeLabels', 'removeLabelsFromLabelable', 'RemoveLabelsFromLabelableInput']]) {
          const selected = context[key] as { id: string; name: string }[];
          if (!selected.length) continue;
          const desired = key === 'addLabels' ? [...new Map([...expected.labels, ...selected].map(entry => [entry.id, entry])).values()].sort((a, b) => a.id.localeCompare(b.id)) : expected.labels.filter((entry: any) => !selected.some(other => other.id === entry.id));
          if (isDeepStrictEqual(expected.labels, desired)) continue;
          const check = async () => {
            const live = await observe(api, 'discussion.edit', repo, String(expected.number), {}, guard);
            same(live.discussion, expected, 'discussion changed before label step');
            same(live.collaboration.viewer, context.viewer, 'viewer changed before label step');
            same(await resolveLabels(api, repo, selected.map(entry => entry.name), context.repository, guard), selected, 'label definitions changed');
          };
          const labelQuery = `mutation GateDiscussionLabels($input:${inputType}!){ ${verb}(input:$input){ clientMutationId labelable { ... on Discussion { ${DISCUSSION} } } } }`;
          const stepId = `${pinned.id}:${key}`;
          await save(`preparing discussion label step: ${key}`);
          let labelDispatched = false;
          const resultLabels = graph(await api('graphql', 'POST', { query: labelQuery, variables: { input: { clientMutationId: stepId, labelableId: expected.id, labelIds: selected.map(entry => entry.id) } } }, async () => {
            assertPinned(); await beforeWrite(); await check(); await beforeWrite(); assertPinned();
            if (attempted.has(stepId)) throw new Error('label step was already attempted');
            attempted.add(stepId); labelDispatched = true;
          }))[verb];
          if (!labelDispatched || resultLabels?.clientMutationId !== stepId) throw new Error('label dispatch or response was not confirmed');
          const after = discussion(resultLabels.labelable, repo, context.repository, expected.number);
          const { labels: _labels, updatedAt: _updated, ...beforeContent } = expected;
          const { labels: _newLabels, updatedAt: _newUpdated, ...afterContent } = after;
          same(afterContent, beforeContent, 'discussion contents changed during label step'); same(after.labels, desired, 'discussion label step did not apply exactly');
          if (Date.parse(after.updatedAt) < Date.parse(expected.updatedAt)) throw new Error('discussion label timestamp moved backwards');
          const verified = await observe(api, 'discussion.edit', repo, String(after.number), {}, guard);
          same(verified.discussion, after, 'discussion label readback differs'); same(verified.collaboration.viewer, context.viewer, 'label readback viewer differs');
          expected = after; await save(`completed discussion label step: ${key}`);
        }
        return result.url;
      } catch { throw new CollaborationWriteError(); }
    }, guard); } finally { busy.delete(pinned.id); }
  }
  return { snapshot, execute };
}
const production = createCollaboration({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const snapshot = production.snapshot;
export const execute = production.execute;
