// Fixed REST routes for editing and dismissing submitted reviews.
import { isDeepStrictEqual } from 'node:util';
import { REVIEW_BODY_LIMIT, validateReviewLifecycleOperation, type ReviewLifecycleFields } from '../shared/review-lifecycle.ts';
import { REPO_RE, SHA_RE, isSafeBranch } from '../shared/validate.ts';
import { httpStatus } from '../shared/github-errors.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { apiIdentity, positiveId, pullIdentity, repositoryIdentity } from './github-identity.ts';
import * as github from './github.ts';
import { armedAutoMerge } from './auto-merge.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';

function bounded(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > max) throw new Error(`invalid or oversized ${label}`);
  return value;
}
function nodeId(value: unknown): string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value)) throw new Error('invalid review lifecycle node ID');
  return value;
}
function sha(value: unknown): string {
  if (typeof value !== 'string' || !SHA_RE.test(value)) throw new Error('invalid full PR or review commit SHA');
  return value;
}
function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value.replace('Z', '.000Z')) throw new Error('invalid review lifecycle timestamp');
  return value;
}
function user(value: any) {
  positiveId(value?.id);
  // Enterprise managed usernames contain underscores; app bot logins end in [bot].
  // Treat logins as display identity, never as route fragments or ownership proof.
  if (typeof value.login !== 'string' || value.login.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9_-]*(?:\[bot\])?$/.test(value.login) || !['User', 'Bot'].includes(value.type)) throw new Error('invalid reviewer user identity');
  const botSlug = value.type === 'Bot' && value.login.endsWith('[bot]') ? value.login.slice(0, -5) : null;
  if (value.url !== undefined && ![`https://api.github.com/users/${value.login}`, `https://api.github.com/users/${encodeURIComponent(value.login)}`].includes(value.url)) throw new Error('invalid reviewer canonical identity');
  if (value.html_url !== undefined && value.html_url !== `https://github.com/${value.login}` && !(botSlug && value.html_url === `https://github.com/apps/${botSlug}`)) throw new Error('invalid reviewer canonical identity');
  return { id: value.id as number, node_id: nodeId(value.node_id), login: value.login as string, type: value.type as 'User' | 'Bot' };
}
function webIdentity(raw: unknown, expected: string): void {
  // Compare the full string as well as the parsed URL: reject credentials, query,
  // escapes, dot segments, alternate ports and silently normalized poisoned URLs.
  const split = expected.lastIndexOf('/pull/');
  if (typeof raw !== 'string' || raw.slice(0, split).toLowerCase() !== expected.slice(0, split).toLowerCase() || raw.slice(split) !== expected.slice(split) || new URL(raw).href !== raw) throw new Error('review canonical identity does not match the exact repository, PR and review');
}
function reviewState(value: any, repo: string, target: string, review: string) {
  positiveId(value?.id);
  if (String(value.id) !== review) throw new Error('review canonical ID does not match the selected review');
  const prUrl = `https://github.com/${repo}/pull/${target}`, html_url = `${prUrl}#pullrequestreview-${review}`;
  apiIdentity(value.pull_request_url, repo, `/pulls/${target}`);
  webIdentity(value.html_url, html_url);
  if (value.url !== undefined) apiIdentity(value.url, repo, `/pulls/${target}/reviews/${review}`);
  if (value._links !== undefined) {
    if (!value._links || typeof value._links !== 'object') throw new Error('invalid review canonical links');
    if (value._links.html !== undefined) webIdentity(value._links.html?.href, html_url);
    if (value._links.pull_request !== undefined) apiIdentity(value._links.pull_request?.href, repo, `/pulls/${target}`);
    if (value._links.self !== undefined) apiIdentity(value._links.self?.href, repo, `/pulls/${target}/reviews/${review}`);
  }
  if (!['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED'].includes(value.state)) throw new Error('only submitted reviews are supported; pending lifecycle is deferred');
  return { id: value.id as number, node_id: nodeId(value.node_id), user: user(value.user), state: value.state as string,
    body: bounded(value.body, 'review body', REVIEW_BODY_LIMIT), commit_id: sha(value.commit_id), submitted_at: timestamp(value.submitted_at),
    created_at: value.created_at === undefined ? null : timestamp(value.created_at), updated_at: value.updated_at === undefined ? null : timestamp(value.updated_at),
    html_url, pull_request_url: `https://api.github.com/repos/${repo}/pulls/${target}` };
}
function prState(value: any, repo: string, target: string) {
  pullIdentity(value, repo, Number(target));
  // Require explicit API identities even on the test CLI compatibility backend.
  apiIdentity(value.url, repo, `/pulls/${target}`);
  repositoryIdentity(value.base.repo, repo);
  if (!['open', 'closed'].includes(value.state) || typeof value.merged !== 'boolean' || typeof value.draft !== 'boolean') throw new Error('invalid PR lifecycle state');
  if (typeof value.head?.ref !== 'string' || !isSafeBranch(value.head.ref) || typeof value.base?.ref !== 'string' || !isSafeBranch(value.base.ref)) throw new Error('invalid PR head or base branch');
  return { id: value.id as number, node_id: nodeId(value.node_id), number: Number(target), repository: { id: value.base.repo.id as number, full_name: repo },
    title: bounded(value.title, 'PR title', 4096), state: value.state as string, merged: value.merged as boolean, draft: value.draft as boolean,
    head: { sha: sha(value.head.sha), ref: value.head.ref as string }, base: { sha: sha(value.base.sha), ref: value.base.ref as string }, updated_at: timestamp(value.updated_at), html_url: `https://github.com/${repo}/pull/${target}` };
}

export function createReviewLifecycle(deps: { api: typeof github.api; withCredential?: CredentialScope<typeof github.api> }) {
  const scoped = credentialScope(deps.api, deps.withCredential);
  function context(api: typeof github.api) {
    async function read(type: string, repo: string, target: string, f: ReviewLifecycleFields) {
      // The exact review route avoids ambiguous/truncated lists or author selection.
      const viewer = user(await api('user'));
      const rawPr = await api(`repos/${repo}/pulls/${target}`), pr = prState(rawPr, repo, target);
      const review = reviewState(await api(`repos/${repo}/pulls/${target}/reviews/${f.review}`), repo, target, f.review);
      // Requested changes can be all that an armed auto-merge waits for; a dismissed approval never helps it.
      const armed = type === 'pr.review-dismiss' && review.state === 'CHANGES_REQUESTED' ? armedAutoMerge(rawPr) : {};
      return { viewer, pr: { ...pr, ...armed }, review };
    }

    /** Read-only, bounded and stable. No credential or mutation is exposed to the UI. */
    async function snapshot(type: string, repo: string, target: string, fields: OperationFields): Promise<Record<string, any>> {
      const valid = validateReviewLifecycleOperation(type, target, fields);
      if (!REPO_RE.test(repo) || repo.length > 256) throw new Error('invalid repository');
      repo = repo.toLowerCase();
      const first = await read(type, repo, valid.target, valid.fields), current = await read(type, repo, valid.target, valid.fields);
      if (!isDeepStrictEqual(first, current)) throw new Error('review or PR changed while loading; refresh and review again');
      if (type === 'pr.review-edit' && current.review.user.id !== current.viewer.id) throw new Error('only the current credential viewer can edit their own review');
      if (type === 'pr.review-dismiss' && !['APPROVED', 'CHANGES_REQUESTED'].includes(current.review.state)) throw new Error('dismissal requires an APPROVED or CHANGES_REQUESTED review');
      return { pr: current.pr, reviewLifecycle: { kind: type === 'pr.review-edit' ? 'edit' : 'dismiss', viewer: current.viewer, review: current.review } };
    }

    /** Internal executor, exclusively reached through the normal Gate human approval. */
    async function execute(r: GateRequest, beforeWrite?: () => Promise<void>): Promise<string> {
      if (r.status !== 'approved') throw new Error('review lifecycle execution requires normal Gate human approval');
      const op = r.operation;
      if (!op) throw new Error('missing review lifecycle operation');
      const { fields: f } = validateReviewLifecycleOperation(r.type, op.target, op.draft);
      if (f.review !== String(op.snapshot.reviewLifecycle?.review?.id)) throw new Error('selected review requires a fresh snapshot before approval');
      const live = await snapshot(r.type, r.repo, op.target, f);
      if (!isDeepStrictEqual(live, op.snapshot)) throw new Error('review or PR context changed; refresh and review again before approving');
      const dismiss = r.type === 'pr.review-dismiss', before = live.reviewLifecycle.review;
      const path = `repos/${r.repo.toLowerCase()}/pulls/${op.target}/reviews/${f.review}${dismiss ? '/dismissals' : ''}`;
      let blockedBeforeDispatch = false, result: any;
      const check = async () => {
        try {
          if (r.status !== 'approved') throw new Error('review lifecycle approval was revoked before dispatch');
          await beforeWrite?.();
          if (r.status !== 'approved') throw new Error('review lifecycle approval was revoked before dispatch');
        } catch (e) { blockedBeforeDispatch = true; throw e; }
      };
      // REST has no conditional head/review precondition. Pass the guard through
      // github.api so policy is checked after credential lookup at actual dispatch.
      try { result = await api(path, 'PUT', dismiss ? { message: f.body, event: 'DISMISS' } : { body: f.body }, check); }
      catch (e) {
        if (blockedBeforeDispatch) throw e;
        const status = httpStatus(e);
        // GitHub refused it: nothing was changed. A timeout (408) and a server error say nothing like that.
        if (status !== null && status >= 400 && status < 500 && status !== 408) throw new Error(`GitHub refused the review change (HTTP ${status}); nothing was changed`, { cause: e });
        throw new Error(`review write was not confirmed${status ? ` (HTTP ${status})` : ''}; inspect GitHub before submitting another request (no automatic retry)`, { cause: e });
      }
      try {
        const returned = reviewState(result, r.repo.toLowerCase(), op.target, f.review);
        const expected = { ...before, body: dismiss ? before.body : f.body, state: dismiss ? 'DISMISSED' : before.state };
        if (before.updated_at !== null && (returned.updated_at === null || Date.parse(returned.updated_at) < Date.parse(before.updated_at))) throw new Error('response review update timestamp disappeared or moved backwards');
        // Some responses include updated_at for the write itself. Validate its shape
        // without requiring it to equal the pre-write timestamp.
        expected.updated_at = returned.updated_at;
        if (!isDeepStrictEqual(returned, expected)) throw new Error('response review identity, state, commit or body mismatch');
      } catch (e) { throw new Error('review write response did not confirm the approved review/state/commit/body; inspect GitHub before retrying (no automatic retry)', { cause: e }); }
      return before.html_url;
    }
    return { snapshot, execute };
  }
  return {
    snapshot: (...args: Parameters<ReturnType<typeof context>['snapshot']>) => scoped(api => context(api).snapshot(...args)),
    execute: (r: GateRequest, beforeWrite?: () => Promise<void>) => scoped(api => context(api).execute(r, beforeWrite), async () => {
      if (r.status !== 'approved') throw new Error('review lifecycle execution requires normal Gate human approval');
      await beforeWrite?.();
      if (r.status !== 'approved') throw new Error('review lifecycle approval was revoked before credential capture');
    }),
  };
}
const production = createReviewLifecycle({ api: (...args) => github.api(...args), withCredential: (...args) => github.withCredential(...args) });
export const snapshot = production.snapshot;
export const execute = production.execute;
