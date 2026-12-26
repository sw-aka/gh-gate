/** Read-only preparation. Advisory context selects an existing catalog operation;
 * it never substitutes for that operation's canonical approval snapshot. */
import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import type { OperationFields } from '../shared/operations.ts';
import { REPO_RE, SHA_RE } from '../shared/validate.ts';
import { isThreadNodeId } from '../shared/review-threads.ts';
import type { ContextComment, ContextSection, ReviewContext } from './review-context.ts';
import * as identity from './github-identity.ts';
import * as github from './github.ts';

export type ContextActionSelection =
  | { action: 'resolve-thread'; threadId: string }
  | { action: 'unresolve-thread'; threadId: string }
  | { action: 'reply-thread'; threadId: string; commentId: string; body: string }
  | { action: 'edit-comment'; commentId: string };
export interface ContextActionSubmission {
  type: 'pr.thread-resolve' | 'pr.thread-unresolve' | 'pr.review-reply' | 'comment.edit';
  repo: string;
  target: string;
  fields: OperationFields;
  /** Private handoff evidence, generated only by this helper. Never accept from a client. */
  expectedPreparation: ContextActionPreparationEvidence;
}
interface CommentEditEvidence {
  id: number; node_id: string; body: string; updated_at: unknown;
  html_url: string; issue_url: string;
}
interface ReplyRootEvidence {
  id: number; html_url: string; pull_request_url: string; path: string;
  line: number; commit_id: string; in_reply_to_id: null; subject_type: 'line';
}
export type ContextActionPreparationEvidence =
  | { kind: 'comment-edit'; comment: CommentEditEvidence }
  | { kind: 'thread-toggle'; prId: string; number: number; commit: string;
      threadId: string; path: string; resolved: boolean }
  | { kind: 'review-reply'; prId: number; number: number; commit: string; root: ReplyRootEvidence };

export type ContextActionRefusal = 'invalid-selection' | 'context-mismatch' | 'incomplete-context'
  | 'selection-missing' | 'state-mismatch' | 'identity-mismatch' | 'not-owner'
  | 'read-failed' | 'policy-denied' | 'body-too-large';
const MESSAGES: Record<ContextActionRefusal, string> = {
  'invalid-selection': 'Invalid feedback action selection.',
  'context-mismatch': 'Feedback does not match this source request. Reload feedback.',
  'incomplete-context': 'Complete feedback is required for this action. Open GitHub or reload feedback.',
  'selection-missing': 'Selected feedback is missing or ambiguous. Reload feedback.',
  'state-mismatch': 'Feedback or the pull request changed. Reload feedback.',
  'identity-mismatch': 'GitHub returned a different or incomplete canonical target. Reload feedback.',
  'not-owner': 'Only your own conversation comments can be prepared for editing.',
  'read-failed': 'GitHub feedback could not be verified. Retry after checking access.',
  'policy-denied': 'Repository access changed. This feedback action was refused.',
  'body-too-large': 'The complete comment body exceeds the supported 64 KiB limit.',
};
export class ContextActionError extends Error {
  readonly code: ContextActionRefusal;
  constructor(code: ContextActionRefusal) {
    super(MESSAGES[code]); this.name = 'ContextActionError'; this.code = code;
  }
}
const refuse = (code: ContextActionRefusal): never => { throw new ContextActionError(code); };
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const node = (v: unknown): v is string => typeof v === 'string' && /^[\x21-\x7e]{1,512}$/.test(v);
const login = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(v);
function restId(v: unknown): number {
  if (typeof v !== 'string' || !/^[1-9]\d{0,15}$/.test(v) || !positive(Number(v)) || String(Number(v)) !== v) return refuse('invalid-selection');
  return Number(v);
}
function selection(raw: unknown): ContextActionSelection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) return refuse('invalid-selection');
  const s = raw as Record<string, unknown>;
  const ownKeys = Reflect.ownKeys(s);
  if (ownKeys.length > 4 || ownKeys.some(k => typeof k !== 'string' || !('value' in Object.getOwnPropertyDescriptor(s, k)!))) return refuse('invalid-selection');
  const keys = s.action === 'edit-comment' ? ['action', 'commentId']
    : s.action === 'reply-thread' ? ['action', 'threadId', 'commentId', 'body']
    : s.action === 'resolve-thread' || s.action === 'unresolve-thread' ? ['action', 'threadId'] : null;
  if (!keys || Reflect.ownKeys(s).length !== keys.length || keys.some(k => !Object.hasOwn(s, k))
    || Reflect.ownKeys(s).some(k => typeof k !== 'string' || !keys.includes(k))
    || keys.some(k => !('value' in Object.getOwnPropertyDescriptor(s, k)!))) return refuse('invalid-selection');
  if (s.action === 'edit-comment') restId(s.commentId);
  else {
    if (!isThreadNodeId(s.threadId)) return refuse('invalid-selection');
    if (s.action === 'reply-thread' && (!node(s.commentId) || typeof s.body !== 'string' || !s.body.trim()
      || s.body.includes('\0') || Buffer.byteLength(s.body) > 65536)) return refuse('invalid-selection');
  }
  return { ...s } as ContextActionSelection;
}
function complete<T extends { bodyTruncated?: boolean }>(section: ContextSection<T>): void {
  if (section?.status !== 'complete' || !Array.isArray(section.items) || section.items.some(i => i.bodyTruncated)) refuse('incomplete-context');
}
function selected<T>(items: T[], predicate: (item: T) => boolean): T {
  const matches = items.filter(predicate);
  if (matches.length !== 1) return refuse('selection-missing');
  return matches[0];
}
function canonical(check: () => void): void {
  try { check(); } catch { refuse('identity-mismatch'); }
}

/** Fold only the bounded repository component of a canonical API/web URL.
 * Paths, resource numbers, query absence and comment hashes remain exact. */
function evidenceUrl(raw: unknown, repo: string): string {
  if (typeof raw !== 'string' || raw.length > 2048) return refuse('identity-mismatch');
  let url: URL;
  try { url = new URL(raw); } catch { return refuse('identity-mismatch'); }
  if (!['https://github.com', 'https://api.github.com'].includes(url.origin)
    || url.username || url.password || url.port || url.search || raw !== url.href) return refuse('identity-mismatch');
  const routePrefix = url.hostname === 'api.github.com' ? '/repos/' : '/';
  const prefix = `${routePrefix}${repo}`;
  if (!url.pathname.startsWith(routePrefix)
    || url.pathname.slice(routePrefix.length, prefix.length).toLowerCase() !== repo.toLowerCase()
    || url.pathname[prefix.length] !== '/') return refuse('identity-mismatch');
  return `${url.origin}${routePrefix}${repo.toLowerCase()}${url.pathname.slice(prefix.length)}${url.hash}`;
}
function webTarget(raw: unknown, repo: string, suffix: string, hash: string): void {
  if (evidenceUrl(raw, repo) !== `https://github.com/${repo.toLowerCase()}${suffix}${hash}`) refuse('identity-mismatch');
}
function evidenceMatches(actual: any, expected: object, repo: string): boolean {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
  return Object.entries(expected).every(([key, value]) => {
    if (['html_url', 'issue_url', 'pull_request_url'].includes(key)) return evidenceUrl(actual[key], repo) === evidenceUrl(value, repo);
    return isDeepStrictEqual(actual[key], value);
  });
}

/** Pure daemon-only handoff guard. Call after operations.prepare/enrich and before
 * persistence, closing over the original helper result rather than submitted raw JSON. */
export function assertContextActionPrepared(plan: ContextActionSubmission, prepared: GateRequest): void {
  const op = prepared.operation, expected = plan.expectedPreparation;
  if (!REPO_RE.test(prepared.repo) || prepared.repo.length > 200 || prepared.repo.toLowerCase() !== plan.repo.toLowerCase()
    || prepared.type !== plan.type || !op || op.target !== plan.target
    || !isDeepStrictEqual(op.original, plan.fields) || !isDeepStrictEqual(op.draft, plan.fields)) return refuse('state-mismatch');
  const snapshot = op.snapshot;
  if (expected.kind === 'comment-edit') {
    if (plan.type !== 'comment.edit' || !evidenceMatches(snapshot?.comment, expected.comment, plan.repo)) refuse('state-mismatch');
    return;
  }
  const pr = snapshot?.pr;
  if (pr?.id !== expected.prId || pr?.number !== expected.number || pr?.head?.sha !== expected.commit) return refuse('state-mismatch');
  webTarget(pr.html_url, plan.repo, `/pull/${expected.number}`, '');
  if (expected.kind === 'thread-toggle') {
    const thread = snapshot?.reviewThread?.thread;
    if (!['pr.thread-resolve', 'pr.thread-unresolve'].includes(plan.type)
      || snapshot.reviewThread?.kind !== (plan.type === 'pr.thread-resolve' ? 'resolve' : 'unresolve')
      || snapshot.reviewThread?.commit !== expected.commit
      || pr.repository !== plan.repo.toLowerCase()
      || !evidenceMatches(thread, { id: expected.threadId, repository: plan.repo.toLowerCase(), pullRequestId: expected.prId,
        path: expected.path, isResolved: expected.resolved }, plan.repo)) refuse('state-mismatch');
    return;
  }
  if (plan.type !== 'pr.review-reply' || snapshot?.inline?.kind !== 'reply' || snapshot.inline.commit !== expected.commit
    || !evidenceMatches(snapshot.inline.comment, expected.root, plan.repo)) refuse('state-mismatch');
}

export interface ContextActionsDependencies {
  /** Daemon-only seam: every invocation is an explicit GET to a fixed route. */
  api: (path: string, method: 'GET', data?: undefined, beforeRead?: () => Promise<void>) => Promise<any>;
}
export function createContextActions({ api }: ContextActionsDependencies) {
  async function prepareContextAction(source: GateRequest, freshContext: ReviewContext, raw: unknown,
    beforeRead?: () => Promise<void>): Promise<ContextActionSubmission> {
    const s = selection(raw);
    const target = source.operation?.target, group = source.type.split('.')[0];
    if (!['issue', 'pr'].includes(group) || source.type.endsWith('.create') || typeof target !== 'string'
      || !/^[1-9]\d{0,9}$/.test(target) || Number(target) > 2147483647
      || source.repo.length > 200 || !REPO_RE.test(source.repo)) return refuse('context-mismatch');
    const kind = group as 'issue' | 'pr', repo = source.repo;
    if (freshContext.requestId !== source.id || freshContext.repo !== repo || freshContext.target?.kind !== kind
      || freshContext.target.number !== Number(target)
      || freshContext.target.url !== `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${target}`
      || !/^[a-f0-9]{64}$/.test(freshContext.contextRevision)) return refuse('context-mismatch');
    const guard = async () => {
      try { await beforeRead?.(); } catch { refuse('policy-denied'); }
    };
    const read = async (path: string): Promise<any> => {
      await guard();
      let value: any;
      try { value = await api(path, 'GET', undefined, guard); }
      catch (e) {
        if (e instanceof ContextActionError) throw e;
        refuse('read-failed');
      } finally { await guard(); }
      return value;
    };
    const root = `repos/${repo}`;
    const currentPull = async () => {
      const pr = await read(`${root}/pulls/${target}`);
      canonical(() => {
        identity.pullIdentity(pr, repo, Number(target));
        identity.apiIdentity(pr.url, repo, `/pulls/${target}`);
        identity.apiIdentity(pr.issue_url, repo, `/issues/${target}`);
      });
      if (!node(pr.node_id) || !SHA_RE.test(pr.head?.sha ?? '')) return refuse('identity-mismatch');
      return { id: pr.id, nodeId: pr.node_id, commit: pr.head.sha };
    };

    if (s.action === 'edit-comment') {
      complete(freshContext.conversation);
      const id = restId(s.commentId);
      if (id > 9999999999) return refuse('invalid-selection');
      const displayed = selected(freshContext.conversation.items, item => item.id === s.commentId);
      if (displayed.databaseId !== id || !node(displayed.nodeId)) return refuse('identity-mismatch');
      const comment = await read(`${root}/issues/comments/${id}`);
      canonical(() => {
        identity.commentIdentity(comment, repo, id);
        identity.apiIdentity(comment.url, repo, `/issues/comments/${id}`);
        identity.apiIdentity(comment.issue_url, repo, `/issues/${target}`);
      });
      webTarget(comment.html_url, repo, `/${kind === 'pr' ? 'pull' : 'issues'}/${target}`, `#issuecomment-${id}`);
      if (comment.node_id !== displayed.nodeId) return refuse('identity-mismatch');
      // Verify parent kind too, rather than relying on the comment's URL spelling alone.
      const parent = await read(`${root}/issues/${target}`);
      canonical(() => {
        identity.issueIdentity(parent, repo, Number(target), kind);
        identity.apiIdentity(parent.url, repo, `/issues/${target}`);
      });
      if ((kind === 'pr') !== !!parent.pull_request) return refuse('identity-mismatch');
      const viewer = await read('user'), author = comment.user;
      if (!positive(viewer?.id) || !node(viewer?.node_id) || !login(viewer?.login)
        || !positive(author?.id) || !node(author?.node_id) || !login(author?.login)
        || viewer.id !== author.id || viewer.node_id !== author.node_id || viewer.login !== author.login) return refuse('not-owner');
      if (displayed.authorId !== author.id || displayed.authorNodeId !== author.node_id || displayed.author !== author.login) return refuse('state-mismatch');
      if (typeof comment.body !== 'string' || comment.body.includes('\0') || !comment.body.trim()) return refuse('identity-mismatch');
      if (Buffer.byteLength(comment.body) > 65536) return refuse('body-too-large');
      return { type: 'comment.edit', repo, target: String(id), fields: { body: comment.body },
        expectedPreparation: { kind: 'comment-edit', comment: { id: comment.id, node_id: comment.node_id,
          body: comment.body, updated_at: comment.updated_at ?? null, html_url: comment.html_url, issue_url: comment.issue_url } } };
    }

    if (kind !== 'pr') return refuse('context-mismatch');
    // The selected thread and its comments must be completely displayed, even for a toggle.
    if (freshContext.threads.status !== 'complete') return refuse('incomplete-context');
    const thread = selected(freshContext.threads.items, item => item.id === s.threadId);
    complete(thread.comments);
    if (typeof thread.resolved !== 'boolean' || typeof thread.outdated !== 'boolean') return refuse('incomplete-context');
    if (s.action === 'resolve-thread' || s.action === 'unresolve-thread') {
      if (thread.resolved !== (s.action === 'unresolve-thread')) return refuse('state-mismatch');
      const pr = await currentPull();
      return { type: s.action === 'resolve-thread' ? 'pr.thread-resolve' : 'pr.thread-unresolve',
        repo, target, fields: { thread: thread.id, commit: pr.commit },
        expectedPreparation: { kind: 'thread-toggle', prId: pr.nodeId, number: Number(target), commit: pr.commit,
          threadId: thread.id, path: thread.path, resolved: thread.resolved } };
    }

    const chosen = selected(thread.comments.items, item => item.id === s.commentId);
    // Require explicit evidence for the complete list. Unknown roots, duplicate numeric IDs,
    // and reply chains cannot be resolved by order, URL fragments or decoding opaque IDs.
    const ids = new Set<number>();
    for (const item of thread.comments.items) {
      if (!positive(item.databaseId) || ids.has(item.databaseId) || !node(item.id)
        || !Object.hasOwn(item, 'replyToDatabaseId')
        || item.replyToDatabaseId !== null && !positive(item.replyToDatabaseId)) return refuse('incomplete-context');
      ids.add(item.databaseId);
    }
    for (const item of thread.comments.items) {
      if (item.replyToDatabaseId !== null) {
        const parent = selected(thread.comments.items, c => c.databaseId === item.replyToDatabaseId);
        if (parent.replyToDatabaseId !== null) return refuse('incomplete-context');
      }
    }
    const parentId = chosen.replyToDatabaseId === null ? chosen.databaseId : chosen.replyToDatabaseId;
    if (!positive(parentId) || parentId > 9999999999) return refuse('incomplete-context');
    const displayedRoot: ContextComment = selected(thread.comments.items, item => item.databaseId === parentId);
    if (displayedRoot.replyToDatabaseId !== null) return refuse('incomplete-context');
    const pr = await currentPull();
    const comment = await read(`${root}/pulls/comments/${parentId}`);
    canonical(() => {
      identity.positiveId(comment?.id);
      identity.apiIdentity(comment?.url, repo, `/pulls/comments/${parentId}`);
      identity.apiIdentity(comment?.pull_request_url, repo, `/pulls/${target}`);
    });
    if (comment.id !== parentId || comment.node_id !== displayedRoot.id || comment.subject_type !== 'line'
      || comment.in_reply_to_id != null || comment.path !== thread.path || !positive(thread.line)
      || comment.line !== thread.line || comment.commit_id !== pr.commit) return refuse('identity-mismatch');
    webTarget(comment.html_url, repo, `/pull/${target}`, `#discussion_r${parentId}`);
    const after = await currentPull();
    if (after.id !== pr.id || after.nodeId !== pr.nodeId || after.commit !== pr.commit) return refuse('state-mismatch');
    return { type: 'pr.review-reply', repo, target, fields: { comment: parentId, commit: pr.commit, body: s.body },
      expectedPreparation: { kind: 'review-reply', prId: pr.id, number: Number(target), commit: pr.commit,
        root: { id: comment.id, html_url: comment.html_url, pull_request_url: comment.pull_request_url,
          path: comment.path, line: comment.line, commit_id: comment.commit_id, in_reply_to_id: null, subject_type: 'line' } } };
  }
  return { prepareContextAction };
}

export const prepareContextAction = createContextActions({ api: github.api }).prepareContextAction;
