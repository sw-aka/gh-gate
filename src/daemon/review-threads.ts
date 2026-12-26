// The only writes in this module are the two fixed, documented thread mutations.
// https://docs.github.com/en/graphql/reference/pulls#resolvereviewthread
import { isDeepStrictEqual } from 'node:util';
import { isThreadNodeId, validateThreadOperation, type ReviewThreadFields } from '../shared/review-threads.ts';
import { REPO_RE, SHA_RE } from '../shared/validate.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import * as github from './github.ts';
import { armedAutoMerge } from './auto-merge.ts';

export type ReviewThreadApi = (path: string, method?: string, data?: unknown, beforeDispatch?: () => Promise<void>) => Promise<any>;

const MAX_COMMENTS = 500, PAGE_SIZE = 100, MAX_CONTEXT = 2 * 1024 * 1024;
const PR_FIELDS = 'id number title state url headRefOid baseRefOid repository { nameWithOwner } autoMergeRequest { mergeMethod enabledBy { login } }';
const IDENTITY = '__typename id isResolved repository { nameWithOwner } pullRequest { id number headRefOid repository { nameWithOwner } }';
// All interpolated fragments are module constants. User input is exclusively variables.
const READ_THREAD = `query GateReviewThread($thread:ID!,$after:String) {
  node(id:$thread) { __typename ... on PullRequestReviewThread {
    id isResolved isOutdated viewerCanResolve viewerCanUnresolve resolvedBy { login }
    path line originalLine startLine originalStartLine diffSide startDiffSide subjectType
    repository { nameWithOwner } pullRequest { ${PR_FIELDS} }
    comments(first:100,after:$after) { totalCount pageInfo { hasNextPage endCursor } nodes {
      __typename id body updatedAt url author { login } path diffHunk
      commit { oid } originalCommit { oid } replyTo { id }
      line originalLine startLine originalStartLine state
      pullRequest { id number repository { nameWithOwner } }
    } }
  } }
}`;
const MUTATIONS = {
  'pr.thread-resolve': `mutation GateResolveReviewThread($thread:ID!) { resolveReviewThread(input:{threadId:$thread}) { thread { ${IDENTITY} } } }`,
  'pr.thread-unresolve': `mutation GateUnresolveReviewThread($thread:ID!) { unresolveReviewThread(input:{threadId:$thread}) { thread { ${IDENTITY} } } }`,
} as const;

function boundedString(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > max) throw new Error(`invalid or oversized ${what}`);
  return value;
}
function nodeId(value: unknown): string {
  if (!isThreadNodeId(value)) throw new Error('GitHub returned an invalid node ID');
  return value;
}
function sha(value: unknown): string {
  if (typeof value !== 'string' || !SHA_RE.test(value)) throw new Error('GitHub returned invalid PR commit information');
  return value;
}
function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('GitHub returned invalid review thread state');
  return value;
}
function line(value: unknown): number | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 2147483647) throw new Error('GitHub returned invalid review line information');
  return Number(value);
}
function side(value: unknown, nullable = false): 'LEFT' | 'RIGHT' | null {
  if (nullable && value === null) return null;
  if (value !== 'LEFT' && value !== 'RIGHT') throw new Error('GitHub returned invalid review diff side');
  return value;
}
function repository(value: any, repo: string): string {
  if (typeof value?.nameWithOwner !== 'string' || value.nameWithOwner.toLowerCase() !== repo.toLowerCase()) throw new Error('review thread does not belong to the exact repository and PR');
  return value.nameWithOwner.toLowerCase();
}
function prIdentity(value: any, repo: string, target: string): string {
  repository(value?.repository, repo);
  if (value?.number !== Number(target)) throw new Error('review thread does not belong to the exact repository and PR');
  return nodeId(value.id);
}
/** Recorded like the REST reads do (armedAutoMerge), so every request has the same shape. */
function autoMerge(value: any) {
  if (value === null || value === undefined) return {};
  return armedAutoMerge({ auto_merge: { merge_method: boundedString(value.mergeMethod, 'merge method', 32).toLowerCase(), enabled_by: value.enabledBy ? { login: boundedString(value.enabledBy.login, 'auto-merge account', 256) } : null } });
}
function prState(value: any, repo: string, target: string, commit: string) {
  const id = prIdentity(value, repo, target);
  const head = sha(value.headRefOid);
  if (head !== commit) throw new Error('reviewed commit is no longer the PR head; inspect the new code and submit a new request');
  if (!['OPEN', 'CLOSED', 'MERGED'].includes(value.state)) throw new Error('GitHub returned invalid PR state');
  // Construct trusted navigation from verified identity, never from an API-provided URL.
  return { id, number: Number(target), repository: repo.toLowerCase(), title: boundedString(value.title, 'PR title', 4096),
    state: value.state.toLowerCase(), head: { sha: head }, base: { sha: sha(value.baseRefOid) }, html_url: `https://github.com/${repo.toLowerCase()}/pull/${target}`, ...autoMerge(value.autoMergeRequest) };
}
function metadata(n: any, repo: string, target: string, f: ReviewThreadFields) {
  if (n?.__typename !== 'PullRequestReviewThread' || n.id !== f.thread) throw new Error('node is not the requested PullRequestReviewThread');
  repository(n.repository, repo);
  const pr = prState(n.pullRequest, repo, target, f.commit);
  if (n.subjectType !== 'LINE' && n.subjectType !== 'FILE') throw new Error('GitHub returned invalid review subject type');
  const thread = { id: nodeId(n.id), repository: repo.toLowerCase(), pullRequestId: pr.id,
    isResolved: bool(n.isResolved), isOutdated: bool(n.isOutdated), viewerCanResolve: bool(n.viewerCanResolve), viewerCanUnresolve: bool(n.viewerCanUnresolve),
    resolvedBy: n.resolvedBy === null ? null : boundedString(n.resolvedBy?.login, 'resolver', 256),
    path: boundedString(n.path, 'review file path', 4096), line: line(n.line), originalLine: line(n.originalLine),
    startLine: line(n.startLine), originalStartLine: line(n.originalStartLine), diffSide: side(n.diffSide), startDiffSide: side(n.startDiffSide, true), subjectType: n.subjectType };
  return { pr, thread };
}
type ThreadMetadata = ReturnType<typeof metadata>;

function commentState(c: any, repo: string, target: string, meta: ThreadMetadata) {
  if (c?.__typename !== 'PullRequestReviewComment' || prIdentity(c.pullRequest, repo, target) !== meta.pr.id || c.path !== meta.thread.path) throw new Error('invalid review comment identity');
  if (c.state !== 'PENDING' && c.state !== 'SUBMITTED') throw new Error('GitHub returned invalid review comment state');
  return { id: nodeId(c.id), body: boundedString(c.body, 'review comment body', 65536), updatedAt: boundedString(c.updatedAt, 'comment timestamp', 128),
    url: boundedString(c.url, 'comment URL', 4096), author: c.author === null ? null : boundedString(c.author?.login, 'comment author', 256),
    path: c.path, diffHunk: boundedString(c.diffHunk, 'review diff context', 1024 * 1024),
    commit: c.commit === null ? null : sha(c.commit?.oid), originalCommit: c.originalCommit === null ? null : sha(c.originalCommit?.oid),
    replyTo: c.replyTo === null ? null : nodeId(c.replyTo?.id), line: line(c.line), originalLine: line(c.originalLine),
    startLine: line(c.startLine), originalStartLine: line(c.originalStartLine), state: c.state };
}
type ThreadComment = ReturnType<typeof commentState>;

async function graphql(api: ReviewThreadApi, query: string, variables: Record<string, unknown>, beforeWrite?: () => Promise<void>): Promise<any> {
  const result = await api('graphql', 'POST', { query, variables }, beforeWrite);
  if (!result || !Array.isArray(result.errors ?? []) || result.errors?.length || !result.data) throw new Error('GitHub GraphQL failed or returned partial data; review thread state was not confirmed');
  return result.data;
}

async function readThread(api: ReviewThreadApi, repo: string, target: string, f: ReviewThreadFields, beforeRead: () => Promise<void>) {
  const comments: ThreadComment[] = [], ids = new Set<string>(), cursors = new Set<string>();
  let after: string | null = null, first: ThreadMetadata | undefined, total: number | undefined, bytes = 0;
  for (let page = 0; page < MAX_COMMENTS / PAGE_SIZE; page++) {
    await beforeRead();
    let data: any;
    try { data = await graphql(api, READ_THREAD, { thread: f.thread, after }, beforeRead); }
    finally { await beforeRead(); }
    const n = data.node;
    const meta = metadata(n, repo, target, f), connection = n.comments;
    if (first && !isDeepStrictEqual(first, meta)) throw new Error('review thread changed while loading; refresh and review again');
    first ??= meta;
    if (!Number.isSafeInteger(connection?.totalCount) || connection.totalCount < 1 || connection.totalCount > MAX_COMMENTS) throw new Error('review thread must contain 1–500 complete comments');
    if (total !== undefined && total !== connection.totalCount) throw new Error('review comments changed while loading; refresh and review again');
    total = connection.totalCount;
    if (!Array.isArray(connection.nodes) || !connection.nodes.length || connection.nodes.length > PAGE_SIZE) throw new Error('invalid review comment page');
    for (const entry of connection.nodes) {
      const c = commentState(entry, repo, target, meta);
      if (ids.has(c.id)) throw new Error('duplicate review comment in paginated thread');
      ids.add(c.id); comments.push(c);
      bytes += Buffer.byteLength(JSON.stringify(c));
      if (bytes > MAX_CONTEXT) throw new Error('review thread context exceeds 2 MiB');
    }
    if (comments.length > total!) throw new Error('review thread comment count is inconsistent');
    if (!bool(connection.pageInfo?.hasNextPage)) {
      if (comments.length !== total) throw new Error('review thread is incomplete');
      // Every reply must reach the single root, without cycles or missing parents.
      if (comments.filter((c) => c.replyTo === null).length !== 1) throw new Error('review thread has invalid reply relationships');
      const byId = new Map(comments.map((c) => [c.id, c]));
      for (const c of comments) {
        let current: ThreadComment | undefined = c;
        const seen = new Set<string>();
        while (current?.replyTo !== null) {
          if (!current || seen.has(current.id)) throw new Error('review thread has invalid reply relationships');
          seen.add(current.id); current = byId.get(current.replyTo);
        }
      }
      return { ...first, thread: { ...first.thread, comments } };
    }
    after = boundedString(connection.pageInfo.endCursor, 'review comment cursor', 2048);
    if (!after || cursors.has(after)) throw new Error('invalid or repeated review comment cursor');
    cursors.add(after);
  }
  throw new Error('review thread exceeds the bounded pagination limit');
}

/** Read-only. Complete context is read twice so pagination never silently blends revisions. */
async function snapshotBound(api: ReviewThreadApi, type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void>): Promise<Record<string, any>> {
  const valid = validateThreadOperation(type, target, fields);
  if (!REPO_RE.test(repo) || repo.length > 256) throw new Error('invalid repository');
  const before = await readThread(api, repo, valid.target, valid.fields, beforeRead);
  const current = await readThread(api, repo, valid.target, valid.fields, beforeRead);
  if (!isDeepStrictEqual(before, current)) throw new Error('review thread changed while loading; refresh and review again');
  const desired = type === 'pr.thread-resolve';
  if (current.thread.isResolved === desired) throw new Error(`review thread is already ${desired ? 'resolved' : 'unresolved'}; no mutation was sent`);
  if (!(desired ? current.thread.viewerCanResolve : current.thread.viewerCanUnresolve)) throw new Error('current GitHub credential cannot change this review thread resolution');
  // A resolved conversation can be what an armed auto-merge waits for; opening one again cannot.
  if (!desired) delete current.pr.auto_merge;
  return { pr: current.pr, reviewThread: { kind: desired ? 'resolve' : 'unresolve', commit: valid.fields.commit, thread: current.thread } };
}

/** A provided credential scope is authoritative; no nested capture or fallback. */
export function createReviewThreads(deps: { api: ReviewThreadApi; withCredential?: CredentialScope<ReviewThreadApi> }) {
  const scoped = credentialScope(deps.api, deps.withCredential);
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}): Promise<Record<string, any>> {
    validateThreadOperation(type, target, fields);
    if (!REPO_RE.test(repo) || repo.length > 256) throw new Error('invalid repository');
    const saved = structuredClone(fields);
    const check = async () => {
      await beforeRead();
      if (!isDeepStrictEqual(fields, saved)) throw new Error('review thread selectors changed while loading; submit or save the intended request');
    };
    return scoped(api => snapshotBound(api, type, repo, target, saved, check), check);
  }
  /** Internal daemon executor: call only from the normal Gate human-approval hook. */
  async function execute(r: GateRequest, beforeWrite?: () => Promise<void>, beforeRead?: () => Promise<void>): Promise<string> {
    if (r.status !== 'approved') throw new Error('review thread execution requires normal Gate human approval');
    const op = r.operation;
    if (!op) throw new Error('missing review thread operation');
    const { fields: f } = validateThreadOperation(r.type, op.target, op.draft);
    if (f.commit !== op.original.commit || f.thread !== op.original.thread) throw new Error('submitted review thread and commit cannot be changed; submit a new request');
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, original: r.operation?.original, draft: r.operation?.draft, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
    const saved = structuredClone(capture());
    const assertSaved = () => { if (r.status !== 'approved' || !isDeepStrictEqual(capture(), saved)) throw new Error('review thread approval or saved request changed'); };
    const checkRead = async () => { assertSaved(); await (beforeRead ?? beforeWrite)?.(); assertSaved(); };
    const checkWrite = async () => { assertSaved(); await beforeWrite?.(); assertSaved(); };
    return scoped(async api => {
      const live = await snapshotBound(api, saved.type, saved.repo, saved.target!, f, checkRead);
      if (!isDeepStrictEqual(live, saved.snapshot)) throw new Error('review thread context changed; refresh and review again before approving');
      const type = saved.type as keyof typeof MUTATIONS;
      // The schema has no expectedHeadOid or expected resolution precondition. This is the
      // last read before the sole mutation; validate its response and never retry a write.
      let data: any;
      let blockedBeforeDispatch = false;
      const check = async () => {
        try { await checkWrite(); }
        catch (e) { blockedBeforeDispatch = true; throw e; }
      };
      try { data = await graphql(api, MUTATIONS[type], { thread: f.thread }, check); }
      catch (e) {
        // A local policy denial means no mutation was dispatched. Preserve its actionable
        // diagnostic; only an attempted transport operation has an uncertain outcome.
        if (blockedBeforeDispatch) throw e;
        throw new Error('review thread mutation was not confirmed; inspect GitHub before submitting another request (no automatic retry)', { cause: e });
      }
      const returned = data[type === 'pr.thread-resolve' ? 'resolveReviewThread' : 'unresolveReviewThread']?.thread;
      try {
        if (returned?.__typename !== 'PullRequestReviewThread' || returned.id !== f.thread || prIdentity(returned.pullRequest, saved.repo, saved.target!) !== live.pr.id) throw new Error('wrong mutation identity');
        repository(returned.repository, saved.repo);
        if (returned.isResolved !== (type === 'pr.thread-resolve') || returned.pullRequest.headRefOid !== f.commit) throw new Error('racing resolution or PR head change');
      } catch (e) { throw new Error('review thread mutation response did not confirm the approved state; inspect GitHub before retrying', { cause: e }); }
      return live.pr.html_url;
    }, checkRead);
  }
  return { snapshot, execute };
}
const production = createReviewThreads({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const snapshot = production.snapshot;
export const execute = production.execute;
