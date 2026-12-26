// One fixed REST reaction write on a published PR review comment; no mutation fallback.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateReviewCommentReaction, type ReviewCommentReactionFields, type ReviewCommentReactionObservedTarget } from '../shared/review-comment-reactions.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { ReactionContent } from '../shared/reactions.ts';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE } from '../shared/validate.ts';
import { apiIdentity, positiveId, pullIdentity, repositoryIdentity } from './github-identity.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import * as github from './github.ts';
export type { ReviewCommentReactionObservedTarget } from '../shared/review-comment-reactions.ts';
export type ReviewCommentReactionApi = (path: string, method?: string, data?: unknown, beforeDispatch?: () => Promise<void>) => Promise<any>;
export const REVIEW_COMMENT_REACTION_LIMITS = Object.freeze({ reactions: 500, pageSize: 100, pageBytes: 512 * 1024, responseBytes: 2 * 1024 * 1024, evidenceBytes: 8 * 1024 * 1024, bodyBytes: 65536, hunkBytes: 1024 * 1024 });
const ENUM: Record<ReactionContent, string> = { '+1': 'THUMBS_UP', '-1': 'THUMBS_DOWN', laugh: 'LAUGH', hooray: 'HOORAY', confused: 'CONFUSED', heart: 'HEART', rocket: 'ROCKET', eyes: 'EYES' };
export class ReviewCommentReactionWriteError extends Error {
  readonly code = 'REVIEW_COMMENT_REACTION_WRITE_UNCERTAIN'; readonly dispatched = true; readonly retryable = false;
  readonly observedTarget?: ReviewCommentReactionObservedTarget;
  constructor(target?: ReviewCommentReactionObservedTarget) {
    super('review comment reaction was not confirmed; inspect the retained comment before a new approval (no automatic retry)');
    this.name = 'ReviewCommentReactionWriteError'; if (target) this.observedTarget = freeze(target);
  }
}
function freeze<T>(raw: T): T { const value = structuredClone(raw); const visit = (v: any) => { if (v && typeof v === 'object') { Object.values(v).forEach(visit); Object.freeze(v); } }; visit(value); return value; }
function same(a: any, b: any, what: string): void { if (!isDeepStrictEqual(a, b)) throw new Error(`review comment reaction ${what} changed or mismatched`); }
function json(raw: any, maximum: number) {
  const visit = (v: any, depth = 0) => {
    if (depth > 32) throw new Error('review comment reaction evidence exceeds depth bound');
    if (v === null || ['string', 'boolean'].includes(typeof v) || typeof v === 'number' && Number.isFinite(v)) return;
    if (!v || typeof v !== 'object' || !Array.isArray(v) && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw new Error('review comment reaction evidence must be JSON');
    for (const key of Reflect.ownKeys(v)) {
      if (Array.isArray(v) && key === 'length') continue;
      const d = Object.getOwnPropertyDescriptor(v, key)!;
      if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key) || !d.enumerable || !Object.hasOwn(d, 'value')) throw new Error('invalid review comment reaction evidence property');
      visit(d.value, depth + 1);
    }
  }; visit(raw); if (Buffer.byteLength(JSON.stringify(raw)) > maximum) throw new Error('review comment reaction evidence exceeds byte bound');
}
function text(value: unknown, label: string, max = 512): string { if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > max) throw new Error(`invalid review comment reaction ${label}`); return value; }
function node(value: unknown): string { const id = text(value, 'node ID'); if (!/^[\x21-\x7e]+$/.test(id)) throw new Error('invalid review comment reaction node ID'); return id; }
function numeric(value: unknown): number { if (typeof value !== 'number' && (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value))) throw new Error('invalid review comment reaction database ID'); const id = Number(value); positiveId(id); return id; }
function sha(value: unknown): string { if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value)) throw new Error('invalid review comment reaction commit'); return value; }
function date(value: unknown): string { const s = text(value, 'timestamp', 64); if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(s) || !Number.isFinite(Date.parse(s))) throw new Error('invalid review comment reaction timestamp'); return s; }
function web(value: unknown, repo: string, suffix: string, hashes = ['']): string {
  const raw = text(value, 'web URL', 4096), u = new URL(raw), prefix = `/${repo}`;
  if (raw !== u.href || u.origin !== 'https://github.com' || u.username || u.password || u.search || u.pathname.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase() || u.pathname.slice(prefix.length) !== suffix || !hashes.includes(u.hash)) throw new Error('review comment reaction canonical web identity mismatch'); return raw;
}
function user(raw: any) {
  positiveId(raw?.id); node(raw.node_id); const login = text(raw.login, 'login', 100), bot = raw.type === 'Bot' && login.endsWith('[bot]') ? login.slice(0, -5) : null;
  if (!['User', 'Bot'].includes(raw.type) || !/^[A-Za-z0-9][A-Za-z0-9_-]*(?:\[bot\])?$/.test(login)
    || ![`https://api.github.com/users/${login}`, `https://api.github.com/users/${encodeURIComponent(login)}`].includes(raw.url)
    || ![`https://github.com/${login}`, ...(bot ? [`https://github.com/apps/${bot}`] : [])].includes(raw.html_url)) throw new Error('invalid review comment reaction user');
  return { id: raw.id as number, node_id: raw.node_id as string, login, type: raw.type as string, url: raw.url as string, html_url: raw.html_url as string };
}
function repository(raw: any, repo: string) {
  repositoryIdentity(raw, repo); apiIdentity(raw.url, repo, ''); web(raw.html_url, repo, ''); node(raw.node_id);
  if (raw.archived !== false || raw.disabled !== false) throw new Error('review comment reaction requires an active repository');
  return { id: raw.id as number, node_id: raw.node_id as string, full_name: raw.full_name as string, url: raw.url as string, html_url: raw.html_url as string, archived: false, disabled: false };
}
type Repo = ReturnType<typeof repository>;
function pull(raw: any, repo: string, target: string, info: Repo, commit: string) {
  pullIdentity(raw, repo, Number(target)); apiIdentity(raw.url, repo, `/pulls/${target}`); node(raw.node_id);
  same(repository(raw.base.repo, repo), info, 'PR base repository');
  if (!['open', 'closed'].includes(raw.state) || typeof raw.merged !== 'boolean' || typeof raw.draft !== 'boolean') throw new Error('invalid review comment reaction PR state');
  if (sha(raw.head.sha) !== commit) throw new Error('reviewed commit is no longer the PR head; submit a new reaction request');
  if (raw.merged && raw.state !== 'closed') throw new Error('inconsistent merged PR state');
  return { id: raw.id as number, node_id: raw.node_id as string, number: Number(target), title: text(raw.title, 'PR title', 4096), state: raw.state as string, merged: raw.merged as boolean, draft: raw.draft as boolean,
    head: { sha: commit, ref: text(raw.head.ref, 'head ref', 1024) }, base: { sha: sha(raw.base.sha), ref: text(raw.base.ref, 'base ref', 1024) }, html_url: raw.html_url as string, url: raw.url as string };
}
function links(raw: any, repo: string, target: string, id: number) {
  if (raw === undefined) return;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid review comment links');
  if (raw.self !== undefined) apiIdentity(raw.self?.href, repo, `/pulls/comments/${id}`);
  if (raw.pull_request !== undefined) apiIdentity(raw.pull_request?.href, repo, `/pulls/${target}`);
  if (raw.html !== undefined) web(raw.html?.href, repo, `/pull/${target}`, [`#discussion_r${id}`, `#discussion-diff-${id}`]);
}
function restComment(raw: any, repo: string, target: string, id: string) {
  positiveId(raw?.id); if (raw.id !== Number(id)) throw new Error('review comment reaction returned a different comment'); node(raw.node_id);
  apiIdentity(raw.url, repo, `/pulls/comments/${id}`); apiIdentity(raw.pull_request_url, repo, `/pulls/${target}`);
  web(raw.html_url, repo, `/pull/${target}`, [`#discussion_r${id}`, `#discussion-diff-${id}`]); links(raw._links, repo, target, raw.id);
  positiveId(raw.pull_request_review_id); text(raw.body, 'comment body', REVIEW_COMMENT_REACTION_LIMITS.bodyBytes); text(raw.diff_hunk, 'diff hunk', REVIEW_COMMENT_REACTION_LIMITS.hunkBytes);
  if (!text(raw.path, 'file path', 1024)) throw new Error('empty review comment file path');
  if (raw.user !== null) user(raw.user); date(raw.created_at); date(raw.updated_at); sha(raw.commit_id); sha(raw.original_commit_id);
  if (Date.parse(raw.updated_at) < Date.parse(raw.created_at)) throw new Error('comment timestamp precedes creation');
  for (const key of ['line', 'original_line', 'start_line', 'original_start_line', 'position', 'original_position', 'in_reply_to_id']) if (raw[key] != null) positiveId(raw[key]);
  for (const key of ['side', 'start_side']) if (raw[key] != null && !['LEFT', 'RIGHT'].includes(raw[key])) throw new Error('invalid review comment side');
  if (Object.hasOwn(raw, 'subject_type') && !['line', 'file'].includes(raw.subject_type)) throw new Error('unknown explicit review comment subject type');
  return structuredClone(raw);
}
function review(raw: any, repo: string, target: string, id: number) {
  positiveId(raw?.id); if (raw.id !== id) throw new Error('review comment parent review identity mismatch'); node(raw.node_id);
  apiIdentity(raw.pull_request_url, repo, `/pulls/${target}`); if (raw.url !== undefined) apiIdentity(raw.url, repo, `/pulls/${target}/reviews/${id}`);
  web(raw.html_url, repo, `/pull/${target}`, [`#pullrequestreview-${id}`]);
  if (!['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(raw.state)) throw new Error('review comment reactions require a submitted parent review');
  return { id, node_id: raw.node_id as string, user: raw.user === null ? null : user(raw.user), state: raw.state as string, body: text(raw.body, 'review body', REVIEW_COMMENT_REACTION_LIMITS.bodyBytes),
    commit_id: raw.commit_id === null ? null : sha(raw.commit_id), submitted_at: date(raw.submitted_at), html_url: raw.html_url as string, pull_request_url: raw.pull_request_url as string };
}
function reaction(raw: any, content: ReactionContent) {
  positiveId(raw?.id); node(raw.node_id); if (raw.content !== content) throw new Error('review comment reaction content mismatch');
  return { id: raw.id as number, node_id: raw.node_id as string, content, created_at: date(raw.created_at), user: raw.user === null ? null : user(raw.user) };
}
const G_REPO = 'id fullDatabaseId nameWithOwner url isArchived';
const G_ACTOR = '__typename login url ... on User { id databaseId } ... on Bot { id databaseId }';
const G_PULL = `id fullDatabaseId number url state headRefOid baseRefOid headRefName baseRefName repository { ${G_REPO} }`;
const READ = `query GateReviewCommentReaction($comment:ID!,$content:ReactionContent!){ viewer { __typename id databaseId login url }
 node(id:$comment){ __typename ... on PullRequestReviewComment { id fullDatabaseId url body author { ${G_ACTOR} } createdAt updatedAt
 repository { ${G_REPO} } pullRequest { ${G_PULL} }
 pullRequestReview { id fullDatabaseId body state url commit { oid } submittedAt author { ${G_ACTOR} } pullRequest { ${G_PULL} } }
 path diffHunk line originalLine startLine originalStartLine subjectType outdated commit { oid } originalCommit { oid } replyTo { id fullDatabaseId }
 state isMinimized minimizedReason viewerCanReact reactions(content:$content,first:1){ totalCount viewerHasReacted nodes { id content } }
 } } }`;
function graphRepo(raw: any, info: Repo) { if (raw?.id !== info.node_id || numeric(raw.fullDatabaseId) !== info.id || raw.nameWithOwner?.toLowerCase() !== info.full_name.toLowerCase() || raw.url !== info.html_url || raw.isArchived !== false) throw new Error('GraphQL reaction repository mismatch'); }
function graphActor(raw: any, expected: ReturnType<typeof user> | null) {
  if (expected === null) { if (raw !== null) throw new Error('reaction author nullability mismatch'); return null; }
  if (raw?.__typename !== expected.type || raw.id !== expected.node_id || numeric(raw.databaseId) !== expected.id || raw.login !== expected.login || raw.url !== expected.html_url) throw new Error('REST and GraphQL reaction actor mismatch'); return expected;
}
function graphPull(raw: any, expected: ReturnType<typeof pull>, info: Repo) {
  graphRepo(raw?.repository, info);
  if (raw.id !== expected.node_id || numeric(raw.fullDatabaseId) !== expected.id || raw.number !== expected.number || raw.url !== expected.html_url || raw.headRefOid !== expected.head.sha || raw.baseRefOid !== expected.base.sha
    || raw.headRefName !== expected.head.ref || raw.baseRefName !== expected.base.ref || raw.state !== (expected.merged ? 'MERGED' : expected.state.toUpperCase())) throw new Error('REST and GraphQL reaction PR mismatch');
}
function without(raw: any, keys: string[]) { return Object.fromEntries(Object.entries(raw).filter(([key]) => !keys.includes(key))); }

export function createReviewCommentReactions(deps: { api: ReviewCommentReactionApi; withCredential?: CredentialScope<ReviewCommentReactionApi> }) {
  const scoped = credentialScope(deps.api, deps.withCredential), busy = new Set<string>(), attempted = new Set<string>();
  async function readApi(api: ReviewCommentReactionApi, path: string, guard: () => Promise<void>, data?: any, maximum = REVIEW_COMMENT_REACTION_LIMITS.responseBytes) {
    await guard(); let checked = false, result: any;
    try { result = await api(path, data === undefined ? 'GET' : 'POST', data, async () => { await guard(); checked = true; }); }
    catch { await guard(); throw new Error('review comment reaction context could not be read'); }
    await guard(); if (!checked) throw new Error('review comment reaction read dispatch guard missing'); json(result, maximum); return result;
  }
  async function read(api: ReviewCommentReactionApi, repo: string, target: string, f: ReviewCommentReactionFields, guard: () => Promise<void>) {
    const root = `repos/${repo}`, info = repository(await readApi(api, root, guard), repo), viewer = user(await readApi(api, 'user', guard));
    if (viewer.type !== 'User') throw new Error('review comment reaction requires an authenticated user');
    const pr = pull(await readApi(api, `${root}/pulls/${target}`, guard), repo, target, info, f.commit);
    const comment = restComment(await readApi(api, `${root}/pulls/comments/${f.comment}`, guard), repo, target, f.comment);
    const parent = review(await readApi(api, `${root}/pulls/${target}/reviews/${comment.pull_request_review_id}`, guard), repo, target, comment.pull_request_review_id);
    const reactions: ReturnType<typeof reaction>[] = [], ids = new Set<number>(), nodes = new Set<string>(), users = new Set<number>(), logins = new Set<string>();
    for (let page = 1; page <= 6; page++) {
      const rows = await readApi(api, `${root}/pulls/comments/${f.comment}/reactions?content=${encodeURIComponent(f.content)}&per_page=100&page=${page}`, guard, undefined, REVIEW_COMMENT_REACTION_LIMITS.pageBytes);
      if (!Array.isArray(rows) || rows.length > 100 || reactions.length + rows.length > 500) throw new Error('review comment reaction list exceeds complete 500-entry bound');
      for (const raw of rows) {
        const r = reaction(raw, f.content), login = r.user?.login.toLowerCase();
        if ([info.node_id, viewer.node_id, pr.node_id, comment.node_id, parent.node_id].includes(r.node_id)) throw new Error('reaction node identity collides with its context');
        if (ids.has(r.id) || nodes.has(r.node_id) || r.user && (users.has(r.user.id) || logins.has(login!))) throw new Error('duplicate review comment reaction identity');
        ids.add(r.id); nodes.add(r.node_id); if (r.user) { users.add(r.user.id); logins.add(login!); } reactions.push(r);
      }
      if (rows.length < 100) break;
      if (page === 6) throw new Error('incomplete review comment reaction list');
    }
    reactions.sort((a, b) => a.id - b.id);
    const own = reactions.find(r => r.user?.id === viewer.id) ?? null;
    if (own && !isDeepStrictEqual(own.user, viewer) || reactions.some(r => r.user?.login.toLowerCase() === viewer.login.toLowerCase() && r.user.id !== viewer.id)) throw new Error('review comment reaction viewer identity mismatch');
    const graph = await readApi(api, 'graphql', guard, { query: READ, variables: { comment: comment.node_id, content: ENUM[f.content] } });
    if (!graph || graph.errors !== undefined && (!Array.isArray(graph.errors) || graph.errors.length) || !graph.data) throw new Error('review comment reaction GraphQL failed or returned partial data');
    graphActor(graph.data.viewer, viewer); const g = graph.data.node;
    if (g?.__typename !== 'PullRequestReviewComment' || g.id !== comment.node_id || numeric(g.fullDatabaseId) !== comment.id || g.url !== comment.html_url || g.body !== comment.body || g.path !== comment.path || g.diffHunk !== comment.diff_hunk) throw new Error('GraphQL review comment identity, contents or anchors mismatch');
    graphRepo(g.repository, info); graphPull(g.pullRequest, pr, info); graphActor(g.author, comment.user === null ? null : user(comment.user));
    same(Date.parse(date(g.createdAt)), Date.parse(comment.created_at), 'comment creation time'); same(Date.parse(date(g.updatedAt)), Date.parse(comment.updated_at), 'comment update time');
    if (g.state !== 'SUBMITTED' || g.isMinimized !== false || g.minimizedReason !== null) throw new Error('review comment reaction requires a published non-minimized comment');
    if (g.viewerCanReact !== true) throw new Error('current viewer cannot react or reaction permission is unknown');
    const gr = g.pullRequestReview;
    if (gr?.id !== parent.node_id || numeric(gr.fullDatabaseId) !== parent.id || gr.state !== parent.state || gr.body !== parent.body || gr.url !== parent.html_url || (gr.commit?.oid ?? null) !== parent.commit_id) throw new Error('GraphQL parent review identity or state mismatch');
    graphActor(gr.author, parent.user); graphPull(gr.pullRequest, pr, info); same(Date.parse(date(gr.submittedAt)), Date.parse(parent.submitted_at), 'review submission time');
    if (new Set([info.node_id, pr.node_id, comment.node_id, parent.node_id]).size !== 4) throw new Error('review comment reaction node identities collide');
    if (!['LINE', 'FILE'].includes(g.subjectType) || typeof g.outdated !== 'boolean') throw new Error('unknown GraphQL review comment subject');
    if (Object.hasOwn(comment, 'subject_type') && comment.subject_type !== g.subjectType.toLowerCase()) throw new Error('REST and GraphQL comment subject disagree');
    for (const key of ['line', 'originalLine', 'startLine', 'originalStartLine']) if (g[key] !== null) { positiveId(g[key]); if (g[key] > 2147483647) throw new Error('review comment line exceeds GraphQL Int bounds'); }
    const bookkeeping = g.subjectType === 'FILE' && ['line', 'original_line', 'position', 'original_position'].every(key => comment[key] === 1) && comment.side === 'RIGHT'
      && ['start_line', 'original_start_line', 'start_side', 'in_reply_to_id'].every(key => comment[key] == null);
    if (g.subjectType === 'FILE' && ['line', 'originalLine', 'startLine', 'originalStartLine'].some(key => g[key] !== null)) throw new Error('file comment has GraphQL line anchors');
    for (const [rest, gql] of [['line', 'line'], ['original_line', 'originalLine'], ['start_line', 'startLine'], ['original_start_line', 'originalStartLine']]) {
      // APIs can represent a singleton's redundant start as its end or null.
      // This never permits a true range, mixed side or invented current line.
      const end = rest === 'start_line' ? 'line' : rest === 'original_start_line' ? 'original_line' : null;
      const graphEnd = rest === 'start_line' ? 'line' : 'originalLine';
      const redundant = end !== null && comment.start_side == null
        && (comment[rest] === comment[end] && g[gql] === null || comment[rest] === null && g[gql] === g[graphEnd]);
      if (Object.hasOwn(comment, rest) && !bookkeeping && !redundant) same(comment[rest], g[gql], 'explicit REST/GraphQL anchor');
    }
    if (g.commit?.oid !== comment.commit_id || g.originalCommit?.oid !== comment.original_commit_id) throw new Error('review comment historical commit association mismatch');
    if (comment.in_reply_to_id == null ? g.replyTo !== null : numeric(g.replyTo?.fullDatabaseId) !== comment.in_reply_to_id) throw new Error('review comment reply association mismatch');
    if (g.replyTo !== null) node(g.replyTo.id);
    const summary = g.reactions;
    if (summary?.totalCount !== reactions.length || summary.viewerHasReacted !== Boolean(own) || !Array.isArray(summary.nodes) || summary.nodes.length !== Math.min(1, reactions.length)
      || summary.nodes.some((r: any) => r.content !== ENUM[f.content] || !reactions.some(saved => saved.node_id === r.id))) throw new Error('REST and GraphQL reaction collection disagree');
    if (Object.hasOwn(comment, 'reactions') && (!comment.reactions || comment.reactions[f.content] !== reactions.length)) throw new Error('REST comment reaction summary disagrees');
    const normalized = { id: g.id as string, databaseId: comment.id as number, url: g.url as string, state: 'SUBMITTED', isMinimized: false, minimizedReason: null, viewerCanReact: true,
      subjectType: g.subjectType as string, outdated: g.outdated as boolean, line: g.line as number | null, originalLine: g.originalLine as number | null, startLine: g.startLine as number | null, originalStartLine: g.originalStartLine as number | null,
      replyTo: g.replyTo === null ? null : { id: g.replyTo.id as string, databaseId: comment.in_reply_to_id as number }, fileBookkeeping: bookkeeping };
    const result = { repository: info, viewer, pr, review: parent, comment: { rest: comment, graphql: normalized }, reactions, own }; json(result, REVIEW_COMMENT_REACTION_LIMITS.evidenceBytes); return result;
  }
  function validate(type: string, repo: string, target: string, fields: OperationFields) { const valid = validateReviewCommentReaction(type, target, fields); if (!REPO_RE.test(repo) || repo.length > 255) throw new Error('invalid review comment reaction repository'); return valid.fields; }
  async function snapshotBound(api: ReviewCommentReactionApi, type: string, repo: string, target: string, fields: OperationFields, guard: () => Promise<void>) {
    const f = validate(type, repo, target, fields), first = await read(api, repo.toLowerCase(), target, f, guard), current = await read(api, repo.toLowerCase(), target, f, guard);
    same(first, current, 'context while loading'); const remove = type === 'pr.review-comment-unreact';
    if (remove ? !current.own : current.own) throw new Error(remove ? 'viewer has no matching review comment reaction to remove' : 'viewer already has this review comment reaction');
    // Keep the entire expected postwrite collection within the same proof bound.
    // A remove can start at 500; an add must leave room for its own new entry.
    if (!remove && current.reactions.length >= REVIEW_COMMENT_REACTION_LIMITS.reactions) throw new Error('cannot add a review comment reaction at the 500-entry selected-content limit');
    const result = { pr: current.pr, reviewCommentReaction: { version: 1, kind: remove ? 'remove' : 'add', content: f.content, ...current } }; json(result, REVIEW_COMMENT_REACTION_LIMITS.evidenceBytes); return freeze(result);
  }
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}) {
    validate(type, repo, target, fields); const pinned = freeze(fields), guard = async () => { await beforeRead(); same(fields, pinned, 'selectors'); };
    return scoped(api => snapshotBound(api, type, repo, target, pinned, guard), guard);
  }
  async function execute(r: GateRequest, beforeWrite?: () => Promise<void>, beforeRead?: () => Promise<void>): Promise<string> {
    if (r.status !== 'approved' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) throw new Error('review comment reaction execution requires normal Gate human approval');
    validate(r.type, r.repo, r.operation.target, r.operation.draft);
    if (r.operation.draft.commit !== r.operation.original.commit) throw new Error('submitted review commit cannot be changed; submit a new request');
    if (busy.has(r.id) || attempted.has(r.id)) throw new Error('review comment reaction is already reserved or attempted; inspect the existing comment');
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, original: r.operation?.original, draft: r.operation?.draft, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
    json(capture(), REVIEW_COMMENT_REACTION_LIMITS.evidenceBytes); const pinned = freeze(capture());
    if (pinned.revision !== createHash('sha256').update(JSON.stringify(pinned.snapshot)).digest('hex')) throw new Error('invalid saved review comment reaction revision');
    const assertPinned = () => { if (r.status !== 'approved') throw new Error('review comment reaction approval changed'); same(capture(), pinned, 'saved request'); };
    const guard = async () => { assertPinned(); await (beforeRead ?? beforeWrite)?.(); assertPinned(); }, writeGuard = async () => { assertPinned(); await beforeWrite?.(); assertPinned(); };
    busy.add(pinned.id);
    try { return await scoped(async api => {
      const current = async () => { const live = await snapshotBound(api, pinned.type, pinned.repo, pinned.target!, pinned.draft!, guard); assertPinned(); same(live, pinned.snapshot, 'approved context'); };
      await current(); const saved = pinned.snapshot!.reviewCommentReaction, f = pinned.draft as ReviewCommentReactionFields, c = saved.comment.rest;
      const retained: ReviewCommentReactionObservedTarget = { repository: pinned.repo.toLowerCase(), repositoryId: saved.repository.id, repositoryNodeId: saved.repository.node_id,
        id: c.id, node_id: c.node_id, url: c.url, html_url: c.html_url, pull_request_url: c.pull_request_url, prId: saved.pr.id, prNodeId: saved.pr.node_id, prNumber: saved.pr.number, reviewId: saved.review.id, reviewNodeId: saved.review.node_id };
      const remove = saved.kind === 'remove', route = `repos/${pinned.repo.toLowerCase()}/pulls/comments/${f.comment}/reactions`; let dispatched = false, response: any;
      try { response = await api(remove ? `${route}/${saved.own.id}` : route, remove ? 'DELETE' : 'POST', remove ? undefined : { content: f.content }, async () => {
        await writeGuard(); await current(); await writeGuard(); if (attempted.has(pinned.id)) throw new Error('reaction write already attempted'); attempted.add(pinned.id); dispatched = true;
      }); } catch { if (!dispatched) throw new Error('review comment reaction dispatch blocked before send'); throw new ReviewCommentReactionWriteError(retained); }
      if (!dispatched) { attempted.add(pinned.id); throw new ReviewCommentReactionWriteError(retained); }
      try {
        let created: ReturnType<typeof reaction> | undefined;
        if (remove) { if (response !== null) throw new Error('reaction delete response was not empty'); }
        else { json(response, REVIEW_COMMENT_REACTION_LIMITS.responseBytes); created = reaction(response, f.content); same(created.user, saved.viewer, 'created reaction owner'); if (saved.reactions.some((r: any) => r.id === created!.id || r.node_id === created!.node_id)) throw new Error('created reaction collides with an existing identity'); }
        const expected = (remove ? saved.reactions.filter((r: any) => r.id !== saved.own.id) : [...saved.reactions, created]).sort((a: any, b: any) => a.id - b.id);
        let previous: any;
        for (let pass = 0; pass < 2; pass++) {
          const post = await read(api, pinned.repo.toLowerCase(), pinned.target!, f, guard);
          for (const key of ['repository', 'viewer', 'pr', 'review']) same(post[key as keyof typeof post], saved[key], `postwrite ${key}`);
          same(post.comment.graphql, saved.comment.graphql, 'postwrite comment anchors');
          same(without(post.comment.rest, ['reactions', 'updated_at']), without(c, ['reactions', 'updated_at']), 'postwrite comment');
          if (Date.parse(post.comment.rest.updated_at) < Date.parse(c.updated_at)) throw new Error('comment update timestamp moved backwards');
          same(post.reactions, expected, 'postwrite selected reactions'); if (remove ? post.own !== null : !post.own || post.own.id !== created!.id) throw new Error('own reaction effect not confirmed');
          if (previous) same(post, previous, 'postwrite observations'); previous = post;
        }
        return c.html_url as string;
      } catch { throw new ReviewCommentReactionWriteError(retained); }
    }, guard); } finally { busy.delete(pinned.id); }
  }
  return { snapshot, execute };
}
const production = createReviewCommentReactions({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const snapshot = production.snapshot;
export const execute = production.execute;
