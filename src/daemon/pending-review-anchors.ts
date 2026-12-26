/** Strict private review anchor evidence. Fixed read-only GraphQL queries, not advisory context.
 * Schema: https://docs.github.com/en/graphql/reference/pulls#pullrequestreviewcomment
 * This helper does not fetch REST, authorize writes, retry, or select another transport.
 */
import { isDeepStrictEqual } from 'node:util';
import { REPO_RE, SHA_RE } from '../shared/validate.ts';
import { apiIdentity, positiveId } from './github-identity.ts';
import type { PendingReviewApi } from './pending-review-comments.ts';

export const PENDING_REVIEW_ANCHOR_LIMITS = Object.freeze({
  pageSize: 100, threadPageSize: 20, comments: 200, threads: 1000,
  commentsPerThread: 500, threadComments: 5000, requests: 120,
  pageBytes: 2 * 1024 * 1024, aggregateBytes: 16 * 1024 * 1024,
  evidenceBytes: 2 * 1024 * 1024, bodyBytes: 65536, hunkBytes: 256 * 1024,
});

interface UserIdentity { id: number; node_id: string; login: string; type: string }
export interface PendingReviewAnchorContext {
  repo: string;
  target: string;
  pr: {
    id: number; node_id: string; number: number; html_url: string;
    repository: { id: number; full_name: string };
    head: { sha: string }; base: { sha: string };
  };
  review: {
    id: number; node_id: string; user: UserIdentity; state: string;
    body: string; commit_id: string | null; submitted_at: string | null;
    html_url: string; pull_request_url: string; updated_at?: string | null;
  };
  viewer: UserIdentity;
}
export interface PendingReviewAnchorEvidence {
  version: 1;
  /** Explicit field presence: absent REST fields are not historical nulls. */
  rest: Record<string, { present: false } | { present: true; value: unknown }>;
  comment: Record<string, any>;
  thread: Record<string, any>;
}

const repositoryFields = 'id databaseId nameWithOwner url';
const prFields = `id fullDatabaseId number url headRefOid baseRefOid repository { ${repositoryFields} }`;
const actorFields = '__typename login ... on User { id } ... on Bot { id }';
const commentFragment = `fragment AnchorComment on PullRequestReviewComment {
  id fullDatabaseId body path url state subjectType line startLine originalLine originalStartLine
  diffHunk outdated createdAt updatedAt viewerDidAuthor author { ${actorFields} }
  commit { oid } originalCommit { oid } replyTo { id fullDatabaseId }
  pullRequestReview { id fullDatabaseId } pullRequest { ${prFields} }
  repository { ${repositoryFields} }
}`;
const connectionFields = 'totalCount pageInfo { hasNextPage endCursor }';
const threadFields = `id path subjectType diffSide startDiffSide line startLine originalLine originalStartLine isOutdated
  repository { ${repositoryFields} } pullRequest { ${prFields} }`;
const reviewQuery = `query PendingReviewAnchorReview($id: ID!, $after: String) {
  viewer { id login }
  node(id: $id) { __typename ... on PullRequestReview {
    id fullDatabaseId state body submittedAt updatedAt url viewerDidAuthor author { ${actorFields} }
    commit { oid } repository { ${repositoryFields} } pullRequest { ${prFields} }
    comments(first: 100, after: $after) { ${connectionFields} nodes { ...AnchorComment } }
  } }
} ${commentFragment}`;
const threadsQuery = `query PendingReviewAnchorThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
  viewer { id login }
  repository(owner: $owner, name: $name, followRenames: false) {
    ${repositoryFields}
    pullRequest(number: $number) { ${prFields}
      reviewThreads(first: 20, after: $after) { ${connectionFields} nodes {
        ${threadFields} comments(first: 100) { ${connectionFields} nodes { ...AnchorComment } }
      } }
    }
  }
} ${commentFragment}`;
const threadQuery = `query PendingReviewAnchorThreadComments($id: ID!, $after: String) {
  viewer { id login }
  node(id: $id) { __typename ... on PullRequestReviewThread {
    ${threadFields}
    comments(first: 100, after: $after) { ${connectionFields} nodes { ...AnchorComment } }
  } }
} ${commentFragment}`;

function fail(reason: string): never { throw new Error(`pending review anchor evidence: ${reason}`); }
function object(value: any): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('missing or invalid object');
  return value;
}
function text(value: any, maximum = 1024): string {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > maximum) fail('invalid or oversized string');
  return value;
}
function opaque(value: any): string {
  const id = text(value, 512);
  if (!/^[\x21-\x7e]+$/.test(id)) fail('invalid opaque node ID');
  return id;
}
/** Never round GraphQL BigInt or decode opaque node IDs. */
function decimal(value: any): string {
  if (typeof value === 'number') { positiveId(value); return String(value); }
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n) fail('invalid canonical database ID');
  return value;
}
function sha(value: any): string {
  if (typeof value !== 'string' || !SHA_RE.test(value)) fail('invalid commit');
  return value;
}
function line(value: any): number | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) fail('missing or invalid modern line');
  return value;
}
function side(value: any, nullable = false): 'LEFT' | 'RIGHT' | null {
  if (nullable && value === null) return null;
  if (value !== 'LEFT' && value !== 'RIGHT') fail('missing or invalid diff side');
  return value;
}
function bool(value: any): boolean {
  if (typeof value !== 'boolean') fail('missing or invalid boolean');
  return value;
}
function date(value: any): string {
  const result = text(value, 64);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(result) || !Number.isFinite(Date.parse(result)) || new Date(result).toISOString() !== result.replace('Z', '.000Z')) fail('invalid timestamp');
  return result;
}
function web(value: any, repo: string, suffix: string, hashes = ['']): string {
  const raw = text(value, 2048);
  let u: URL;
  try { u = new URL(raw); } catch { return fail('invalid canonical web URL'); }
  const prefix = `/${repo}`;
  if (raw !== u.href || u.origin !== 'https://github.com' || u.username || u.password || u.search
    || u.pathname.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()
    || u.pathname.slice(prefix.length) !== suffix || !hashes.includes(u.hash)) fail('canonical web identity mismatch');
  return `https://github.com/${repo.toLowerCase()}${suffix}${u.hash}`;
}
function same(actual: unknown, expected: unknown, label: string): void {
  if (!isDeepStrictEqual(actual, expected)) fail(`${label} mismatch or changed context`);
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
const modernKeys = ['line', 'side', 'start_line', 'start_side', 'original_line', 'original_start_line', 'subject_type'];
const restKeys = ['id', 'node_id', 'pull_request_review_id', 'user', 'body', 'path', 'url', 'html_url', 'pull_request_url',
  'commit_id', 'original_commit_id', 'in_reply_to_id', 'diff_hunk', 'position', 'original_position', 'created_at', 'updated_at', ...modernKeys];

/** Redundant explicit singleton starts need the same joined evidence as omitted anchors. */
export function needsPendingReviewAnchorEvidence(comments: readonly Record<string, any>[]): boolean {
  return comments.some(c => !Object.hasOwn(c, 'line') || !Object.hasOwn(c, 'side') ||
    Number.isSafeInteger(c.line) && c.line > 0 && c.start_side === null &&
    (c.start_line === c.line || c.original_start_line != null && c.original_start_line === c.original_line));
}

/** Preapproval/private evidence remains strictly viewer-owned PENDING. */
export function enrichPendingReviewAnchors<T extends Record<string, any>>(
  api: PendingReviewApi, context: PendingReviewAnchorContext,
  normalizedRestComments: readonly T[], rawRestComments: readonly Record<string, any>[], beforeRead?: () => Promise<void>,
): Promise<(T & { anchorEvidence: PendingReviewAnchorEvidence })[]> {
  return enrichReviewAnchors(api, context, normalizedRestComments, rawRestComments, 'PENDING', beforeRead);
}

/** Separate postpublication observation: bind the exact expected state/body/timestamp.
 * Never use this as a fallback for a refused private approval or dispatch check.
 */
export function enrichPublishedReviewAnchors<T extends Record<string, any>>(
  api: PendingReviewApi, context: PendingReviewAnchorContext,
  normalizedRestComments: readonly T[], rawRestComments: readonly Record<string, any>[], beforeRead?: () => Promise<void>,
): Promise<(T & { anchorEvidence: PendingReviewAnchorEvidence })[]> {
  return enrichReviewAnchors(api, context, normalizedRestComments, rawRestComments, 'SUBMITTED', beforeRead);
}

/**
 * Inputs are the existing pending-review normalized records plus their complete raw REST set.
 * Invoke for omitted fields or redundant singleton starts. Explicit null is never absence.
 * The caller owns REST completeness, two-pass snapshot stability and write-time revalidation.
 */
async function enrichReviewAnchors<T extends Record<string, any>>(
  api: PendingReviewApi, context: PendingReviewAnchorContext,
  normalizedRestComments: readonly T[], rawRestComments: readonly Record<string, any>[],
  expectedCommentState: 'PENDING' | 'SUBMITTED',
  beforeRead: () => Promise<void> = async () => {},
): Promise<(T & { anchorEvidence: PendingReviewAnchorEvidence })[]> {
  await beforeRead();
  const ctx = structuredClone(context), normalized = structuredClone(normalizedRestComments), raw = structuredClone(rawRestComments);
  if (!REPO_RE.test(ctx.repo) || ctx.repo.length > 255 || !/^[1-9]\d{0,9}$/.test(ctx.target)) fail('invalid repository or PR');
  ctx.repo = ctx.repo.toLowerCase();
  const { repo, target, pr, review, viewer } = ctx, L = PENDING_REVIEW_ANCHOR_LIMITS;
  for (const value of [pr.id, pr.repository.id, review.id, viewer.id, review.user.id]) positiveId(value);
  for (const value of [pr.node_id, review.node_id, viewer.node_id, review.user.node_id]) opaque(value);
  if (pr.number !== Number(target) || pr.repository.full_name.toLowerCase() !== repo) fail('input PR identity mismatch');
  sha(pr.head.sha); sha(pr.base.sha);
  if (review.commit_id !== null) sha(review.commit_id);
  web(pr.html_url, repo, `/pull/${target}`);
  web(review.html_url, repo, `/pull/${target}`, [`#pullrequestreview-${review.id}`]);
  apiIdentity(review.pull_request_url, repo, `/pulls/${target}`);
  if (expectedCommentState === 'PENDING' ? review.state !== 'PENDING' || review.submitted_at !== null
    : !['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state) || review.submitted_at === null) fail('review state does not match the bound observation path');
  if (expectedCommentState === 'SUBMITTED') date(review.submitted_at);
  if (review.user.id !== viewer.id
    || review.user.node_id !== viewer.node_id || review.user.login !== viewer.login || review.user.type !== viewer.type) fail('selected review is not viewer-owned');
  text(review.body, L.bodyBytes);
  if (!Array.isArray(normalized) || !Array.isArray(raw) || normalized.length !== raw.length || normalized.length > L.comments) fail('incomplete or oversized REST collection');
  if (!needsPendingReviewAnchorEvidence(raw)) fail('REST supplied every line and side; no omitted anchors or redundant singletons to enrich');
  if (Buffer.byteLength(JSON.stringify([normalized, raw])) > L.aggregateBytes) fail('REST input exceeds aggregate byte limit');
  const rawByNode = new Map<string, any>(), selected = new Map<string, T>();
  const rawIds = new Set<string>();
  for (const c of raw) {
    object(c); const id = opaque(c.node_id), numeric = decimal(c.id);
    if (rawByNode.has(id) || rawIds.has(numeric)) fail('duplicate REST comment');
    rawByNode.set(id, c); rawIds.add(numeric);
  }
  for (const c of normalized) {
    object(c); const id = opaque(c.node_id), r = rawByNode.get(id);
    if (selected.has(id) || !r) fail('normalized/raw REST membership mismatch');
    positiveId(c.id);
    for (const key of ['id', 'node_id', 'pull_request_review_id', 'user', 'body', 'path', 'url', 'html_url', 'pull_request_url', 'commit_id', 'original_commit_id', 'diff_hunk', 'created_at', 'updated_at']) {
      if (!Object.hasOwn(r, key) || !Object.hasOwn(c, key)) fail('missing REST comment identity or content');
    }
    for (const key of modernKeys) if (Object.hasOwn(r, key)) same(c[key], r[key], `explicit REST ${key} normalized/raw`);
    for (const k of restKeys.filter(k => !modernKeys.includes(k) && Object.hasOwn(c, k) && Object.hasOwn(r, k))) {
      if (['user'].includes(k)) continue; // REST has more user fields than the normalized record.
      // GitHub returns canonical owner/repo case while normalized records use the
      // lowercased repository; these URLs are bound by apiIdentity/web below.
      if (['url', 'html_url', 'pull_request_url'].includes(k)) continue;
      same(c[k], r[k], `REST ${k}`);
    }
    if (c.pull_request_review_id !== review.id || r.pull_request_review_id !== review.id) fail('REST review ID mismatch');
    for (const u of [c.user, r.user]) {
      if (!u || u.id !== viewer.id || u.node_id !== viewer.node_id || u.login !== viewer.login || u.type !== viewer.type) fail('REST comment author mismatch');
    }
    apiIdentity(r.url, repo, `/pulls/comments/${c.id}`); apiIdentity(r.pull_request_url, repo, `/pulls/${target}`);
    apiIdentity(c.url, repo, `/pulls/comments/${c.id}`); apiIdentity(c.pull_request_url, repo, `/pulls/${target}`);
    same(web(r.html_url, repo, `/pull/${target}`, [`#discussion_r${c.id}`, `#discussion-diff-${c.id}`]),
      web(c.html_url, repo, `/pull/${target}`, [`#discussion_r${c.id}`, `#discussion-diff-${c.id}`]), 'REST comment URL');
    text(c.body, L.bodyBytes); text(c.diff_hunk, L.hunkBytes); text(c.path);
    sha(c.commit_id); sha(c.original_commit_id);
    selected.set(id, c);
  }

  let requests = 0, bytes = 0, threadCommentCount = 0;
  async function query(document: string, variables: Record<string, any>): Promise<any> {
    await beforeRead();
    if (++requests > L.requests) fail('request limit exceeded');
    const response = await api('graphql', 'POST', { query: document, variables }, beforeRead);
    await beforeRead();
    const size = Buffer.byteLength(JSON.stringify(response) ?? ''); bytes += size;
    if (size > L.pageBytes || bytes > L.aggregateBytes) fail('page or aggregate byte limit exceeded');
    object(response);
    if (Object.hasOwn(response, 'errors') && (!Array.isArray(response.errors) || response.errors.length)) fail('GraphQL returned errors or partial data');
    const data = object(response.data);
    const currentViewer = object(data.viewer);
    same(currentViewer.id, viewer.node_id, 'credential viewer node'); same(currentViewer.login, viewer.login, 'credential viewer login');
    return data;
  }
  function repository(value: any) {
    object(value); opaque(value.id); positiveId(value.databaseId);
    if (value.databaseId !== pr.repository.id || text(value.nameWithOwner).toLowerCase() !== repo) fail('GraphQL repository identity mismatch');
    return { id: value.id, databaseId: value.databaseId, nameWithOwner: repo, url: web(value.url, repo, '') };
  }
  let repoNode: string | undefined;
  function boundRepository(value: any) {
    const result = repository(value);
    if (repoNode !== undefined) same(result.id, repoNode, 'repository node');
    repoNode = result.id;
    return result;
  }
  function pull(value: any) {
    object(value);
    same(value.id, pr.node_id, 'PR node'); same(decimal(value.fullDatabaseId), decimal(pr.id), 'PR database ID');
    same(value.number, Number(target), 'PR number'); same(value.headRefOid, pr.head.sha, 'PR head'); same(value.baseRefOid, pr.base.sha, 'PR base');
    return { id: value.id, fullDatabaseId: decimal(value.fullDatabaseId), number: value.number,
      url: web(value.url, repo, `/pull/${target}`), headRefOid: sha(value.headRefOid), baseRefOid: sha(value.baseRefOid), repository: boundRepository(value.repository) };
  }
  function actor(value: any) {
    object(value);
    if (!['User', 'Bot'].includes(value.__typename)) fail('unknown author type');
    return { __typename: value.__typename, id: opaque(value.id), login: text(value.login, 256) };
  }
  const expectedActor = { __typename: viewer.type, id: viewer.node_id, login: viewer.login };
  function graphComment(value: any) {
    object(value); opaque(value.id);
    if (!['LINE', 'FILE'].includes(value.subjectType) || !['PENDING', 'SUBMITTED'].includes(value.state)) fail('unknown comment state or subject');
    object(value.pullRequestReview);
    const result = {
      id: value.id, fullDatabaseId: decimal(value.fullDatabaseId), body: text(value.body, L.bodyBytes), path: text(value.path),
      state: value.state as string, subjectType: value.subjectType as string,
      line: line(value.line), startLine: line(value.startLine), originalLine: line(value.originalLine), originalStartLine: line(value.originalStartLine),
      diffHunk: text(value.diffHunk, L.hunkBytes), outdated: bool(value.outdated),
      commit: { oid: sha(value.commit?.oid) }, originalCommit: { oid: sha(value.originalCommit?.oid) },
      replyTo: value.replyTo === null ? null : { id: opaque(value.replyTo?.id), fullDatabaseId: decimal(value.replyTo?.fullDatabaseId) },
      author: actor(value.author), viewerDidAuthor: bool(value.viewerDidAuthor),
      createdAt: date(value.createdAt), updatedAt: date(value.updatedAt),
      pullRequestReview: { id: opaque(value.pullRequestReview.id), fullDatabaseId: decimal(value.pullRequestReview.fullDatabaseId) },
      repository: boundRepository(value.repository), pullRequest: pull(value.pullRequest),
      url: web(value.url, repo, `/pull/${target}`, [`#discussion_r${decimal(value.fullDatabaseId)}`, `#discussion-diff-${decimal(value.fullDatabaseId)}`]),
    };
    const c = selected.get(result.id);
    if (c) {
      same(result.fullDatabaseId, decimal(c.id), 'comment database ID');
      same(result.pullRequestReview, { id: review.node_id, fullDatabaseId: decimal(review.id) }, 'comment review');
      same(result.author, expectedActor, 'comment author'); same(result.viewerDidAuthor, true, 'comment ownership');
      same(result.state, expectedCommentState, 'comment state');
      for (const [g, r] of [['body', 'body'], ['path', 'path'], ['diffHunk', 'diff_hunk'], ['createdAt', 'created_at'], ['updatedAt', 'updated_at']] as const) same(result[g], c[r], `comment ${r}`);
      same(result.commit.oid, c.commit_id, 'comment commit'); same(result.originalCommit.oid, c.original_commit_id, 'comment original commit');
      same(result.url, web(c.html_url, repo, `/pull/${target}`, [`#discussion_r${c.id}`, `#discussion-diff-${c.id}`]), 'comment URL');
      same(result.replyTo?.fullDatabaseId ?? null, c.in_reply_to_id == null ? null : decimal(c.in_reply_to_id), 'comment reply parent');
    } else if (result.pullRequestReview.id === review.node_id || result.pullRequestReview.fullDatabaseId === decimal(review.id)) fail('extra selected-review comment in thread');
    return result;
  }
  type GraphComment = ReturnType<typeof graphComment>;
  function reviewState(value: any) {
    object(value); same(value.__typename, 'PullRequestReview', 'review type');
    same(value.id, review.node_id, 'review node'); same(decimal(value.fullDatabaseId), decimal(review.id), 'review database ID');
    same(value.state, review.state, 'review state'); same(value.submittedAt, review.submitted_at, 'review submission');
    same(value.body, review.body, 'review summary'); same(actor(value.author), expectedActor, 'review author'); same(value.viewerDidAuthor, true, 'review ownership');
    same(value.commit === null ? null : sha(value.commit?.oid), review.commit_id, 'review commit');
    const updatedAt = date(value.updatedAt);
    if (review.updated_at != null) same(updatedAt, review.updated_at, 'review updated timestamp');
    return { id: value.id, updatedAt, repository: boundRepository(value.repository), pullRequest: pull(value.pullRequest),
      url: web(value.url, repo, `/pull/${target}`, [`#pullrequestreview-${review.id}`]) };
  }
  /** Every connection has its own total, IDs and advancing end-cursor set. */
  async function collection(first: any, maximum: number, pageSize: number,
    next: (after: string) => Promise<any>, consume: (entry: any) => Promise<void> | void) {
    let page = first, count = 0, total: number | undefined;
    const ids = new Set<string>(), cursors = new Set<string>();
    for (;;) {
      object(page); object(page.pageInfo);
      if (!Number.isSafeInteger(page.totalCount) || page.totalCount < 0 || page.totalCount > maximum) fail('connection total exceeds limit or is invalid');
      if (total !== undefined && total !== page.totalCount) fail('connection total changed');
      const pageTotal: number = page.totalCount;
      total = pageTotal;
      if (!Array.isArray(page.nodes) || page.nodes.length > pageSize) fail('invalid connection nodes');
      for (const entry of page.nodes) {
        object(entry); const id = opaque(entry.id);
        if (ids.has(id)) fail('duplicate connection node');
        ids.add(id); count++;
        if (count > pageTotal || count > maximum) fail('connection count exceeds total or limit');
        await consume(entry);
      }
      const hasNext = bool(page.pageInfo.hasNextPage), cursor = page.pageInfo.endCursor;
      if (count && (typeof cursor !== 'string' || !cursor || text(cursor, 1024) !== cursor)) fail('invalid pagination cursor');
      if (!count && cursor !== null) fail('empty connection has a cursor');
      if (cursor !== null && cursors.has(cursor)) fail('repeated pagination cursor');
      if (cursor !== null) cursors.add(cursor);
      if (!hasNext) { if (count !== pageTotal) fail('incomplete connection'); return; }
      if (!page.nodes.length || count >= pageTotal || count >= maximum || cursor === null) fail('invalid or incomplete pagination');
      page = await next(cursor);
    }
  }

  const reviewComments = new Map<string, GraphComment>();
  let firstReview: any;
  const readReview = async (after: string | null) => {
    const data = await query(reviewQuery, { id: review.node_id, after });
    const state = reviewState(data.node);
    if (firstReview) same(state, firstReview, 'review during pagination'); else firstReview = state;
    return data.node.comments;
  };
  await collection(await readReview(null), L.comments, L.pageSize, readReview, value => {
    if (!selected.has(value.id)) fail('extra exact-review GraphQL comment');
    const comment = graphComment(value); reviewComments.set(comment.id, comment);
  });
  same([...reviewComments.keys()].sort(), [...selected.keys()].sort(), 'complete REST/GraphQL comment set');

  const memberships = new Map<string, Record<string, any>>(), allThreadCommentIds = new Set<string>();
  function threadState(value: any) {
    object(value); opaque(value.id);
    if (!['LINE', 'FILE'].includes(value.subjectType)) fail('unknown thread subject');
    return { id: value.id, path: text(value.path), subjectType: value.subjectType as string,
      diffSide: side(value.diffSide), startDiffSide: side(value.startDiffSide, true),
      line: line(value.line), startLine: line(value.startLine), originalLine: line(value.originalLine), originalStartLine: line(value.originalStartLine),
      isOutdated: bool(value.isOutdated), repository: boundRepository(value.repository), pullRequest: pull(value.pullRequest) };
  }
  const [owner, name] = repo.split('/');
  const readThreads = async (after: string | null) => {
    const data = await query(threadsQuery, { owner, name, number: Number(target), after });
    boundRepository(data.repository); pull(data.repository.pullRequest);
    return data.repository.pullRequest.reviewThreads;
  };
  await collection(await readThreads(null), L.threads, L.threadPageSize, readThreads, async value => {
    const thread = threadState(value), comments: GraphComment[] = [];
    const next = async (after: string) => {
      const data = await query(threadQuery, { id: thread.id, after });
      same(data.node?.__typename, 'PullRequestReviewThread', 'thread type');
      same(threadState(data.node), thread, 'thread during pagination');
      return data.node.comments;
    };
    await collection(value.comments, L.commentsPerThread, L.pageSize, next, entry => {
      if (++threadCommentCount > L.threadComments) fail('aggregate thread comment limit exceeded');
      const c = graphComment(entry);
      if (allThreadCommentIds.has(c.id)) fail('duplicate comment thread membership');
      allThreadCommentIds.add(c.id); comments.push(c);
    });
    if (!comments.length) fail('empty review thread');
    const byId = new Map(comments.map(c => [c.id, c]));
    if (comments.filter(c => c.replyTo === null).length !== 1) fail('thread must have exactly one root');
    for (const c of comments) if (c.replyTo !== null) {
      const parent = byId.get(c.replyTo.id);
      if (!parent || parent.replyTo !== null || c.replyTo.fullDatabaseId !== parent.fullDatabaseId) fail('thread reply parent is missing or inconsistent');
    }
    comments.sort((a, b) => a.id.localeCompare(b.id, 'en'));
    for (const c of comments) if (selected.has(c.id)) {
      same(c, reviewComments.get(c.id), 'review/thread comment');
      memberships.set(c.id, { ...thread, comments });
    }
  });
  same([...memberships.keys()].sort(), [...selected.keys()].sort(), 'complete thread membership');

  const result = normalized.map(c => {
    const comment = reviewComments.get(c.node_id)!, thread = memberships.get(c.node_id)!, r = rawByNode.get(c.node_id)!;
    for (const key of ['path', 'subjectType', 'line', 'originalLine']) same(comment[key as keyof GraphComment], thread[key], `comment/thread ${key}`);
    same(comment.outdated, thread.isOutdated, 'comment/thread outdated status');
    const isFile = comment.subjectType === 'FILE';
    // GitHub can expose null starts on a comment but redundant end-line starts
    // on its thread. Canonicalize each record independently, leaving both raw
    // records intact. All fields were explicitly validated above: undefined is
    // never substituted for null. A true range cannot enter the singleton case.
    const canonicalAnchor = (value: { line: number | null; startLine: number | null; originalLine: number | null; originalStartLine: number | null }) => {
      let start = value.startLine, originalStart = value.originalStartLine;
      const startSide = thread.startDiffSide;
      if (isFile) {
        if ([value.line, start, value.originalLine, originalStart, startSide].some(v => v !== null)) fail('file subject has line anchors');
      } else {
        if (value.line === null && !thread.isOutdated || value.originalLine === null && !thread.isOutdated) fail('current LINE root is missing modern anchors');
        if (startSide === null && (start === null || start === value.line) && (originalStart === null || originalStart === value.originalLine)) {
          start = null; originalStart = null;
        } else {
          if (startSide === null || startSide !== thread.diffSide || start !== null && (value.line === null || start >= value.line)
            || originalStart !== null && (value.originalLine === null || originalStart >= value.originalLine)
            || start === null && !thread.isOutdated || originalStart === null && !thread.isOutdated) fail('ambiguous or invalid modern range');
        }
      }
      return { line: value.line, side: isFile ? null : thread.diffSide, start_line: start,
        start_side: isFile ? null : startSide, original_line: value.originalLine, original_start_line: originalStart,
        subject_type: isFile ? 'file' : 'line' };
    };
    const anchor = canonicalAnchor(comment);
    same(canonicalAnchor(thread as Parameters<typeof canonicalAnchor>[0]), anchor, 'comment/thread canonical anchors');
    for (const key of modernKeys) if (Object.hasOwn(r, key)) {
      // A historical null stays unknown, never a replacement current coordinate.
      // Current LINE roots cannot enter this branch or acquire a synthetic anchor.
      if (comment.line === null && thread.isOutdated && r[key] === null) {
        (anchor as Record<string, unknown>)[key] = null;
        continue;
      }
      // Equal start/end with no start side is the same singleton representation,
      // whether REST supplies its redundant start or omits it. Keep both raw forms.
      const redundantStart = thread.startDiffSide === null &&
        (key === 'start_line' && anchor.start_line === null && r[key] === anchor.line
          || key === 'original_start_line' && anchor.original_start_line === null && r[key] === anchor.original_line);
      if (!redundantStart) same(r[key], anchor[key as keyof typeof anchor], `explicit REST ${key}`);
    }
    const evidence: PendingReviewAnchorEvidence = { version: 1,
      rest: Object.fromEntries(restKeys.map(key => [key, Object.hasOwn(r, key) ? { present: true, value: structuredClone(r[key]) } : { present: false }])),
      comment, thread };
    return { ...c, ...anchor, anchorEvidence: evidence };
  });
  if (Buffer.byteLength(JSON.stringify(result)) > L.evidenceBytes) fail('enriched evidence exceeds byte limit');
  await beforeRead();
  return freeze(result);
}
