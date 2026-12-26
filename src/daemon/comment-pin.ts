// Fixed 2022-11-28 issue-comment pin routes; no implicit replacement or replay.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateCommentPin, type CommentPinObservedTarget } from '../shared/comment-pin.ts';
export type { CommentPinObservedTarget } from '../shared/comment-pin.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE } from '../shared/validate.ts';
import { apiIdentity, commentIdentity, issueIdentity, positiveId, repositoryIdentity } from './github-identity.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import * as github from './github.ts';

export type CommentPinApi = (path: string, method?: string, data?: unknown, beforeDispatch?: () => Promise<void>) => Promise<any>;
export const COMMENT_PIN_LIMITS = Object.freeze({ responseBytes: 1024 * 1024, evidenceBytes: 4 * 1024 * 1024, bodyBytes: 65536, titleBytes: 4096 });
export class CommentPinWriteError extends Error {
  readonly code = 'COMMENT_PIN_WRITE_UNCERTAIN';
  readonly dispatched = true;
  readonly retryable = false;
  readonly observedTarget?: CommentPinObservedTarget;
  constructor(target?: CommentPinObservedTarget) {
    super('comment pin outcome could not be confirmed; inspect the retained comment before another approval (no automatic retry)');
    this.name = 'CommentPinWriteError'; if (target) this.observedTarget = immutable(target);
  }
}
function immutable<T>(raw: T): T {
  const value = structuredClone(raw);
  const freeze = (v: any) => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } };
  freeze(value); return value;
}
function json(raw: any, maximum: number): void {
  const visit = (v: any, depth = 0) => {
    if (depth > 32) throw new Error('comment pin evidence exceeds depth bound');
    if (v === null || ['string', 'boolean'].includes(typeof v) || typeof v === 'number' && Number.isFinite(v)) return;
    if (!v || typeof v !== 'object' || !Array.isArray(v) && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw new Error('comment pin evidence must be JSON');
    for (const key of Reflect.ownKeys(v)) {
      if (Array.isArray(v) && key === 'length') continue;
      if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('invalid comment pin evidence key');
      const d = Object.getOwnPropertyDescriptor(v, key)!;
      if (!d.enumerable || !Object.hasOwn(d, 'value')) throw new Error('invalid comment pin evidence property');
      visit(d.value, depth + 1);
    }
  };
  visit(raw); if (Buffer.byteLength(JSON.stringify(raw)) > maximum) throw new Error('comment pin evidence exceeds byte bound');
}
function text(value: unknown, name: string, maximum = 512): string {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > maximum) throw new Error(`invalid comment pin ${name}`);
  return value;
}
function node(value: unknown): string { const id = text(value, 'node ID'); if (!/^[\x21-\x7e]+$/.test(id)) throw new Error('invalid comment pin node ID'); return id; }
function databaseId(value: unknown): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value))) throw new Error('invalid comment pin database ID');
  const id = Number(value); positiveId(id); return id;
}
function date(value: unknown): string {
  const v = text(value, 'timestamp', 64);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v) || !Number.isFinite(Date.parse(v))) throw new Error('invalid comment pin timestamp');
  return v;
}
function sameDate(g: unknown, r: unknown) { if (Date.parse(date(g)) !== Date.parse(date(r))) throw new Error('REST and GraphQL comment pin timestamps disagree'); }
function web(value: unknown, repo: string, suffix = '', hash = ''): string {
  if (typeof value !== 'string') throw new Error('missing comment pin canonical URL');
  const u = new URL(value), prefix = `/${repo}`;
  if (value !== u.href || u.origin !== 'https://github.com' || u.username || u.password || u.search || u.hash !== hash || u.pathname.slice(0, prefix.length).toLowerCase() !== prefix || u.pathname.slice(prefix.length) !== suffix) throw new Error('comment pin canonical URL mismatch');
  return value;
}
function user(raw: any) {
  positiveId(raw?.id); node(raw.node_id);
  const login = text(raw.login, 'login', 100), bot = raw.type === 'Bot' && login.endsWith('[bot]') ? login.slice(0, -5) : null;
  if (!['User', 'Bot'].includes(raw.type) || !/^[A-Za-z0-9][A-Za-z0-9_-]*(?:\[bot\])?$/.test(login)
    || ![`https://api.github.com/users/${login}`, `https://api.github.com/users/${encodeURIComponent(login)}`].includes(raw.url)
    || ![`https://github.com/${login}`, ...(bot ? [`https://github.com/apps/${bot}`] : [])].includes(raw.html_url)) throw new Error('invalid comment pin user identity');
  return { id: raw.id as number, node_id: raw.node_id as string, login, type: raw.type as string, url: raw.url as string, html_url: raw.html_url as string };
}
function repository(raw: any, repo: string) {
  repositoryIdentity(raw, repo); apiIdentity(raw.url, repo, ''); web(raw.html_url, repo); node(raw.node_id);
  if (raw.archived !== false || raw.disabled !== false || raw.has_issues !== true) throw new Error('comment pin requires an active issues repository');
  return { id: raw.id as number, node_id: raw.node_id as string, full_name: raw.full_name as string, url: raw.url as string, html_url: raw.html_url as string, archived: false, disabled: false, has_issues: true };
}
function restComment(raw: any, repo: string, target: string) {
  commentIdentity(raw, repo, Number(target)); apiIdentity(raw.url, repo, `/issues/comments/${target}`); node(raw.node_id);
  const number = Number(new URL(raw.issue_url).pathname.split('/').at(-1));
  if (number > 2147483647) throw new Error('parent issue number exceeds GraphQL Int');
  if (new URL(raw.html_url).pathname.endsWith(`/pull/${number}`)) throw new Error('comment pin excludes pull requests');
  web(raw.html_url, repo, `/issues/${number}`, `#issuecomment-${target}`);
  text(raw.body, 'comment body', COMMENT_PIN_LIMITS.bodyBytes); date(raw.created_at); date(raw.updated_at); user(raw.user);
  if (Date.parse(raw.updated_at) < Date.parse(raw.created_at)) throw new Error('comment timestamp precedes its creation');
  if (Object.hasOwn(raw, 'pin') && raw.pin !== null) { date(raw.pin?.pinned_at); if (!Object.hasOwn(raw.pin, 'pinned_by')) throw new Error('incomplete REST pin'); if (raw.pin.pinned_by !== null) user(raw.pin.pinned_by); }
  return { rest: structuredClone(raw), number };
}
function restIssue(raw: any, repo: string, number: number) {
  if (Object.hasOwn(raw ?? {}, 'pull_request')) throw new Error('comment pin excludes pull requests');
  issueIdentity(raw, repo, number); apiIdentity(raw.url, repo, `/issues/${number}`); node(raw.node_id);
  text(raw.title, 'issue title', COMMENT_PIN_LIMITS.titleBytes); if (raw.body !== null) text(raw.body, 'issue body', COMMENT_PIN_LIMITS.bodyBytes);
  if (!['open', 'closed'].includes(raw.state) || ![null, 'completed', 'not_planned', 'reopened', 'duplicate'].includes(raw.state_reason)
    || typeof raw.locked !== 'boolean' || !Array.isArray(raw.labels) || !Array.isArray(raw.assignees) || !Object.hasOwn(raw, 'milestone')) throw new Error('incomplete comment pin parent issue');
  date(raw.created_at); date(raw.updated_at); user(raw.user);
  if (!Object.hasOwn(raw, 'closed_at') || Date.parse(raw.updated_at) < Date.parse(raw.created_at)) throw new Error('invalid parent issue close or update timestamp');
  if (raw.closed_at !== null) date(raw.closed_at);
  if (raw.state === 'open' ? raw.closed_at !== null : raw.closed_at === null) throw new Error('parent issue state and close timestamp disagree');
  return structuredClone(raw);
}
const GRAPH_REPO = 'id fullDatabaseId nameWithOwner url isArchived';
const GRAPH_USER = '__typename id databaseId login url';
const GRAPH_ACTOR = '__typename login url ... on User { id databaseId } ... on Bot { id databaseId }';
const GRAPH_ISSUE_ID = `__typename id fullDatabaseId number url repository { ${GRAPH_REPO} }`;
const READ = `query GateCommentPin($owner:String!,$name:String!,$number:Int!,$comment:ID!){
 viewer { ${GRAPH_USER} }
 repository(owner:$owner,name:$name){ ${GRAPH_REPO}
 issue(number:$number){ ${GRAPH_ISSUE_ID} title body state stateReason createdAt updatedAt closedAt author { ${GRAPH_ACTOR} }
 pinnedIssueComment { __typename id fullDatabaseId pinnedAt pinnedBy { ${GRAPH_ACTOR} } issue { ${GRAPH_ISSUE_ID} }
 issueComment { __typename id fullDatabaseId url body author { ${GRAPH_ACTOR} } issue { ${GRAPH_ISSUE_ID} } repository { ${GRAPH_REPO} } pullRequest { id } } }
 } }
 node(id:$comment){ __typename ... on IssueComment { id fullDatabaseId url body createdAt updatedAt author { ${GRAPH_ACTOR} }
 repository { ${GRAPH_REPO} } issue { ${GRAPH_ISSUE_ID} } pullRequest { id }
 isPinned pinnedAt pinnedBy { ${GRAPH_USER} } viewerCanPin viewerCanUnpin isMinimized minimizedReason } }
}`;
type Repo = ReturnType<typeof repository>;
function graphRepo(raw: any, saved: Repo) {
  if (raw?.id !== saved.node_id || databaseId(raw.fullDatabaseId) !== saved.id || raw.nameWithOwner?.toLowerCase() !== saved.full_name.toLowerCase() || raw.url !== saved.html_url || raw.isArchived !== false) throw new Error('GraphQL comment pin repository mismatch');
  return { id: raw.id as string, databaseId: saved.id, nameWithOwner: raw.nameWithOwner as string, url: raw.url as string, isArchived: false };
}
function graphUser(raw: any, saved: ReturnType<typeof user>) {
  if (raw?.__typename !== saved.type || raw.id !== saved.node_id || databaseId(raw.databaseId) !== saved.id || raw.login !== saved.login || raw.url !== saved.html_url) throw new Error('REST and GraphQL comment pin actor mismatch');
  return { id: raw.id as string, databaseId: saved.id, login: raw.login as string, type: raw.__typename as string, url: raw.url as string };
}
function issueRef(raw: any, rest: any, info: Repo) {
  if (raw?.__typename !== 'Issue' || raw.id !== rest.node_id || databaseId(raw.fullDatabaseId) !== rest.id || raw.number !== rest.number || raw.url !== rest.html_url) throw new Error('GraphQL comment pin issue identity mismatch');
  return { id: raw.id as string, databaseId: rest.id as number, number: rest.number as number, url: rest.html_url as string, repository: graphRepo(raw.repository, info) };
}
function same(raw: any, expected: any, message: string) { if (!isDeepStrictEqual(raw, expected)) throw new Error(message); }
function without(raw: Record<string, any>, keys: readonly string[]) { return Object.fromEntries(Object.entries(raw).filter(([key]) => !keys.includes(key))); }

/** Dependency injection is private; all production contexts share one captured client. */
export function createCommentPins(deps: { api: CommentPinApi; withCredential?: CredentialScope<CommentPinApi> }) {
  const scoped = credentialScope(deps.api, deps.withCredential), busy = new Set<string>(), attempted = new Set<string>();
  async function guarded(api: CommentPinApi, path: string, guard: () => Promise<void>, data?: any) {
    await guard(); let raw: any, checked = false;
    try { raw = await api(path, data === undefined ? 'GET' : 'POST', data, async () => { await guard(); checked = true; }); }
    catch { await guard(); throw new Error('comment pin context could not be read'); }
    await guard(); if (!checked) throw new Error('comment pin read dispatch guard was not invoked'); json(raw, COMMENT_PIN_LIMITS.responseBytes); return raw;
  }
  async function read(api: CommentPinApi, repo: string, target: string, guard: () => Promise<void>) {
    const root = `repos/${repo}`, info = repository(await guarded(api, root, guard), repo), viewer = user(await guarded(api, 'user', guard));
    if (viewer.type !== 'User') throw new Error('comment pin requires an authenticated user');
    const selected = restComment(await guarded(api, `${root}/issues/comments/${target}`, guard), repo, target);
    const issue = restIssue(await guarded(api, `${root}/issues/${selected.number}`, guard), repo, selected.number);
    const [owner, name] = repo.split('/'), graph = await guarded(api, 'graphql', guard, { query: READ, variables: { owner, name, number: selected.number, comment: selected.rest.node_id } });
    if (!graph || graph.errors !== undefined && (!Array.isArray(graph.errors) || graph.errors.length) || !graph.data) throw new Error('comment pin GraphQL error or partial response');
    const result = graph.data, gIssue = result.repository?.issue, gComment = result.node;
    graphRepo(result.repository, info); graphUser(result.viewer, viewer);
    const issueIdentity = issueRef(gIssue, issue, info);
    if (gIssue.title !== issue.title || gIssue.body !== (issue.body ?? '') || gIssue.state !== issue.state.toUpperCase() || gIssue.stateReason !== (issue.state_reason?.toUpperCase() ?? null)) throw new Error('REST and GraphQL parent issue contents disagree');
    sameDate(gIssue.createdAt, issue.created_at); sameDate(gIssue.updatedAt, issue.updated_at);
    if (issue.closed_at === null) { if (gIssue.closedAt !== null) throw new Error('parent issue close timestamps disagree'); }
    else sameDate(gIssue.closedAt, issue.closed_at);
    if (new Set([info.node_id, issue.node_id, selected.rest.node_id]).size !== 3) throw new Error('repository, issue and comment node IDs collide');
    graphUser(gIssue.author, user(issue.user));
    if (gComment?.pullRequest != null) throw new Error('comment pin excludes pull requests');
    if (gComment?.__typename !== 'IssueComment' || gComment.id !== selected.rest.node_id || databaseId(gComment.fullDatabaseId) !== selected.rest.id
      || gComment.url !== selected.rest.html_url || gComment.body !== selected.rest.body || gComment.pullRequest !== null) throw new Error('GraphQL selected comment identity, body or issue-only scope mismatch');
    graphRepo(gComment.repository, info); same(issueRef(gComment.issue, issue, info), issueIdentity, 'selected comment parent mismatch');
    sameDate(gComment.createdAt, selected.rest.created_at); sameDate(gComment.updatedAt, selected.rest.updated_at);
    const author = graphUser(gComment.author, user(selected.rest.user));
    if (typeof gComment.isPinned !== 'boolean' || typeof gComment.viewerCanPin !== 'boolean' || typeof gComment.viewerCanUnpin !== 'boolean'
      || gComment.isMinimized !== false || gComment.minimizedReason !== null) throw new Error('unknown pin state, permission or minimized comment');
    let currentPin: any = null;
    if (!Object.hasOwn(gIssue, 'pinnedIssueComment')) throw new Error('missing current issue pin slot');
    const slot = gIssue.pinnedIssueComment;
    let pinnedBy: ReturnType<typeof graphUser> | null = null;
    if (gComment.isPinned) {
      if (!slot || slot.__typename !== 'PinnedIssueComment' || slot.issueComment?.id !== gComment.id) throw new Error('selected comment is not the exact current issue pin');
      const pinner = slot.pinnedBy;
      // IssueComment.pinnedBy is User; require a complete join rather than invent
      // an actor for a null/deleted or otherwise unrepresentable pin owner.
      if (pinner?.__typename !== 'User') throw new Error('current pin owner cannot be fully joined');
      const restPinner = { id: databaseId(pinner.databaseId), node_id: node(pinner.id), login: text(pinner.login, 'pin actor', 100), type: 'User', url: `https://api.github.com/users/${pinner.login}`, html_url: pinner.url };
      const normalized = user(restPinner); pinnedBy = graphUser(gComment.pinnedBy, normalized); graphUser(pinner, normalized);
      const pinComment = slot.issueComment;
      if (pinComment.__typename !== 'IssueComment' || databaseId(pinComment.fullDatabaseId) !== selected.rest.id || pinComment.url !== selected.rest.html_url
        || pinComment.body !== selected.rest.body || pinComment.pullRequest !== null) throw new Error('current pin comment identity or body mismatch');
      graphUser(pinComment.author, user(selected.rest.user)); graphRepo(pinComment.repository, info);
      same(issueRef(pinComment.issue, issue, info), issueIdentity, 'pinned comment parent mismatch'); same(issueRef(slot.issue, issue, info), issueIdentity, 'current pin issue mismatch');
      sameDate(slot.pinnedAt, gComment.pinnedAt);
      if ([info.node_id, issue.node_id, selected.rest.node_id].includes(slot.id) || Date.parse(date(slot.pinnedAt)) < Date.parse(selected.rest.created_at)) throw new Error('current pin record identity or timestamp is invalid');
      currentPin = { id: databaseId(slot.fullDatabaseId), node_id: node(slot.id), issue: issueIdentity,
        comment: { id: selected.rest.id as number, node_id: gComment.id as string, url: gComment.url as string, body: gComment.body as string, author },
        pinnedAt: date(slot.pinnedAt), pinnedBy };
    } else {
      if (gComment.pinnedAt !== null || gComment.pinnedBy !== null) throw new Error('unpinned comment has contradictory pin metadata');
      if (slot !== null) throw new Error('issue already has another pinned comment; deliberate replacement is deferred');
    }
    const selectedGraph = { __typename: 'IssueComment', id: gComment.id as string, databaseId: selected.rest.id as number, url: gComment.url as string,
      body: gComment.body as string, author, issue: issueIdentity, repository: graphRepo(gComment.repository, info), pullRequest: null,
      createdAt: date(gComment.createdAt), updatedAt: date(gComment.updatedAt), isPinned: gComment.isPinned as boolean,
      pinnedAt: gComment.pinnedAt === null ? null : date(gComment.pinnedAt), pinnedBy, viewerCanPin: gComment.viewerCanPin as boolean, viewerCanUnpin: gComment.viewerCanUnpin as boolean,
      isMinimized: false, minimizedReason: null };
    const issueGraph = { ...issueIdentity, title: gIssue.title as string, body: gIssue.body as string, state: gIssue.state as string, stateReason: gIssue.stateReason as string | null,
      createdAt: date(gIssue.createdAt), updatedAt: date(gIssue.updatedAt), closedAt: gIssue.closedAt === null ? null : date(gIssue.closedAt), author: graphUser(gIssue.author, user(issue.user)) };
    checkRestPin(selected.rest, selectedGraph);
    // The issue endpoint projects its current pin as a complete comment. Missing
    // is unknown; an explicit projection must join the exact selected comment
    // and the authoritative singleton, rather than being ignored as metadata.
    if (Object.hasOwn(issue, 'pinned_comment')) {
      if (currentPin === null) {
        if (issue.pinned_comment !== null) throw new Error('REST parent pinned comment contradicts the empty issue slot');
      } else {
        const projection = restComment(issue.pinned_comment, repo, target);
        same(without(projection.rest, ['pin']), without(selected.rest, ['pin']), 'REST parent pinned comment differs from selected comment');
        checkRestPin(projection.rest, selectedGraph);
      }
    }
    const context = { repository: info, viewer, issue: { rest: issue, graphql: issueGraph }, comment: { rest: selected.rest, graphql: selectedGraph }, currentPin };
    json(context, COMMENT_PIN_LIMITS.evidenceBytes); return context;
  }
  function checkRestPin(raw: any, selected: any) {
    if (!Object.hasOwn(raw, 'pin')) return; // Missing REST metadata remains unknown, never false.
    if (!selected.isPinned) { if (raw.pin !== null) throw new Error('REST and GraphQL unpinned states disagree'); return; }
    if (!raw.pin) throw new Error('REST and GraphQL pinned states disagree');
    sameDate(raw.pin.pinned_at, selected.pinnedAt);
    const actor = user(raw.pin.pinned_by);
    same({ id: actor.node_id, databaseId: actor.id, login: actor.login, type: actor.type, url: actor.html_url }, selected.pinnedBy, 'REST pin actor differs from GraphQL');
  }
  function eligible(type: string, context: Awaited<ReturnType<typeof read>>) {
    const graph = context.comment.graphql;
    if (type === 'comment.pin' ? graph.isPinned || context.currentPin !== null : !graph.isPinned || context.currentPin === null) throw new Error('comment pin operation is already in the desired state');
    if (!(type === 'comment.pin' ? graph.viewerCanPin : graph.viewerCanUnpin)) throw new Error('current credential viewer cannot change this comment pin');
  }
  function validate(type: string, repo: string, target: string, fields: OperationFields) {
    validateCommentPin(type, target, fields); if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo.length > 255) throw new Error('invalid comment pin repository');
  }
  async function snapshotBound(api: CommentPinApi, type: string, repo: string, target: string, fields: OperationFields, guard: () => Promise<void>) {
    validate(type, repo, target, fields);
    const first = await read(api, repo.toLowerCase(), target, guard), second = await read(api, repo.toLowerCase(), target, guard);
    same(first, second, 'comment pin context changed while loading; refresh and review again'); eligible(type, second);
    const snapshot = { issue: second.issue.rest, comment: second.comment.rest, commentPin: { version: 1, kind: type === 'comment.pin' ? 'pin' : 'unpin',
      effect: type === 'comment.pin' ? 'Pin the selected comment at the top of its issue' : 'Remove the selected comment from the pinned issue slot', ...second } };
    json(snapshot, COMMENT_PIN_LIMITS.evidenceBytes); return immutable(snapshot);
  }
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}) {
    validate(type, repo, target, fields); const pinned = immutable(fields);
    const guard = async () => { await beforeRead(); same(fields, pinned, 'comment pin fields changed while loading credentials'); };
    return scoped(api => snapshotBound(api, type, repo, target, pinned, guard), guard);
  }
  async function execute(r: GateRequest, beforeWrite?: () => Promise<void>, beforeRead?: () => Promise<void>): Promise<string> {
    if (r.status !== 'approved' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) throw new Error('comment pin execution requires normal Gate human approval');
    validate(r.type, r.repo, r.operation.target, r.operation.draft);
    if (busy.has(r.id) || attempted.has(r.id)) throw new Error('comment pin write is already reserved or attempted; inspect the existing comment');
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, original: r.operation?.original, draft: r.operation?.draft, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
    json(capture(), COMMENT_PIN_LIMITS.evidenceBytes); const pinned = immutable(capture());
    if (pinned.revision !== createHash('sha256').update(JSON.stringify(pinned.snapshot)).digest('hex')) throw new Error('invalid saved comment pin revision');
    const assertPinned = () => { if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) throw new Error('comment pin approval or saved request changed'); };
    const guard = async () => { assertPinned(); await (beforeRead ?? beforeWrite)?.(); assertPinned(); };
    const writeGuard = async () => { assertPinned(); await beforeWrite?.(); assertPinned(); };
    busy.add(pinned.id);
    try { return await scoped(async api => {
      const current = async () => { const live = await snapshotBound(api, pinned.type, pinned.repo, pinned.target!, pinned.draft!, guard); assertPinned(); same(live, pinned.snapshot, 'comment pin context changed; refresh and review again'); };
      await current();
      const saved = pinned.snapshot!.commentPin, source = saved.comment.rest, parent = saved.issue.rest;
      const retained: CommentPinObservedTarget = { repository: pinned.repo.toLowerCase(), repositoryId: saved.repository.id, repositoryNodeId: saved.repository.node_id,
        id: source.id, node_id: source.node_id, url: source.url, html_url: source.html_url, issueId: parent.id, issueNodeId: parent.node_id, issueNumber: parent.number, issueUrl: parent.html_url };
      let dispatched = false, response: any;
      try {
        response = await api(`repos/${pinned.repo.toLowerCase()}/issues/comments/${pinned.target}/pin`, pinned.type === 'comment.pin' ? 'PUT' : 'DELETE', undefined, async () => {
          await writeGuard(); await current(); await writeGuard();
          if (attempted.has(pinned.id)) throw new Error('comment pin write was already attempted');
          attempted.add(pinned.id); dispatched = true;
        });
      } catch { if (!dispatched) throw new Error('comment pin dispatch was blocked before send'); throw new CommentPinWriteError(retained); }
      if (!dispatched) { attempted.add(pinned.id); throw new CommentPinWriteError(retained); }
      try {
        const desired = pinned.type === 'comment.pin';
        if (!desired && response !== null) throw new Error('unpin response was not empty');
        if (desired) { json(response, COMMENT_PIN_LIMITS.responseBytes); restComment(response, pinned.repo.toLowerCase(), pinned.target!); same(without(response, ['pin', 'updated_at']), without(source, ['pin', 'updated_at']), 'pin response changed approved comment'); }
        let previous: Awaited<ReturnType<typeof read>> | undefined;
        for (let pass = 0; pass < 2; pass++) {
          const observed = await read(api, pinned.repo.toLowerCase(), pinned.target!, guard), graph = observed.comment.graphql;
          same(observed.repository, saved.repository, 'repository changed after pin'); same(observed.viewer, saved.viewer, 'viewer changed after pin');
          same(without(observed.issue.rest, ['updated_at', 'pinned_comment']), without(saved.issue.rest, ['updated_at', 'pinned_comment']), 'parent contents changed after pin');
          same(without(observed.issue.graphql, ['updatedAt']), without(saved.issue.graphql, ['updatedAt']), 'parent GraphQL context changed after pin');
          same(without(observed.comment.rest, ['pin', 'updated_at']), without(source, ['pin', 'updated_at']), 'comment contents changed after pin');
          same(without(graph, ['updatedAt', 'isPinned', 'pinnedAt', 'pinnedBy', 'viewerCanPin', 'viewerCanUnpin']), without(saved.comment.graphql, ['updatedAt', 'isPinned', 'pinnedAt', 'pinnedBy', 'viewerCanPin', 'viewerCanUnpin']), 'comment GraphQL context changed after pin');
          if (graph.isPinned !== desired || (observed.currentPin !== null) !== desired || Date.parse(observed.issue.rest.updated_at) < Date.parse(parent.updated_at)
            || Date.parse(observed.comment.rest.updated_at) < Date.parse(source.updated_at)) throw new Error('pin desired state or timestamps not confirmed');
          if (desired) {
            const pinner = graph.pinnedBy!;
            if (pinner.databaseId !== saved.viewer.id || pinner.id !== saved.viewer.node_id || pinner.login !== saved.viewer.login) throw new Error('pin actor does not match the scoped viewer');
            checkRestPin(response, graph); if (Date.parse(response.updated_at) < Date.parse(source.updated_at)) throw new Error('pin response timestamp moved backwards');
          }
          if (previous) same(observed, previous, 'postwrite pin observations differ'); previous = observed;
        }
        return source.html_url as string;
      } catch { throw new CommentPinWriteError(retained); }
    }, guard); } finally { busy.delete(pinned.id); }
  }
  return { snapshot, execute };
}
const production = createCommentPins({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const snapshot = production.snapshot;
export const execute = production.execute;
