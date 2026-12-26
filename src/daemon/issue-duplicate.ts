// One fixed REST close-as-duplicate. Direct association proof, no timeline inference.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateIssueDuplicate, type IssueDuplicateObservedTarget } from '../shared/issue-duplicate.ts';
export type { IssueDuplicateObservedTarget } from '../shared/issue-duplicate.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE } from '../shared/validate.ts';
import { apiIdentity, issueIdentity, positiveId, repositoryIdentity } from './github-identity.ts';
import * as github from './github.ts';

export type IssueDuplicateApi = (path: string, method?: string, data?: unknown, beforeDispatch?: () => Promise<void>) => Promise<any>;
export type IssueDuplicateCredentialScope = <T>(work: (boundApi: IssueDuplicateApi) => Promise<T>, beforeCredential?: () => Promise<void>) => Promise<T>;
export const ISSUE_DUPLICATE_LIMITS = Object.freeze({ responseBytes: 1024 * 1024, evidenceBytes: 4 * 1024 * 1024, bodyBytes: 65536, titleBytes: 4096 });
/** The existing issue is trusted; this error makes no claim that a close succeeded. */
export class IssueDuplicateWriteError extends Error {
  readonly code = 'ISSUE_DUPLICATE_WRITE_UNCERTAIN';
  readonly dispatched = true;
  readonly retryable = false;
  readonly observedTarget: IssueDuplicateObservedTarget;
  constructor(target: IssueDuplicateObservedTarget) {
    super('close-as-duplicate outcome could not be confirmed; inspect GitHub before a new approval (no automatic retry)');
    this.name = 'IssueDuplicateWriteError'; this.observedTarget = immutable(target);
  }
}
function immutable<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (entry: any) => { if (entry && typeof entry === 'object') { Object.values(entry).forEach(freeze); Object.freeze(entry); } };
  freeze(copy); return copy;
}
function text(value: unknown, label: string, max = 512): string {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > max) throw new Error(`invalid or oversized issue duplicate ${label}`);
  return value;
}
function node(value: unknown): string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value)) throw new Error('invalid issue duplicate node identity');
  return value;
}
function date(value: unknown): string {
  const v = text(value, 'timestamp', 64);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v) || !Number.isFinite(Date.parse(v))) throw new Error('invalid issue duplicate timestamp');
  return v;
}
function bool(value: unknown): boolean { if (typeof value !== 'boolean') throw new Error('invalid issue duplicate boolean'); return value; }
function web(raw: unknown, repo: string, suffix = ''): string {
  if (typeof raw !== 'string') throw new Error('missing canonical issue duplicate web URL');
  const u = new URL(raw);
  if (raw !== u.href || u.origin !== 'https://github.com' || u.username || u.password || u.search || u.hash || u.pathname.toLowerCase() !== `/${repo}${suffix}`.toLowerCase()) throw new Error('issue duplicate canonical web identity mismatch');
  return raw;
}
/** Reject non-JSON evidence before cloning or hashing, including oversized unknown fields. */
function json(value: any, max: number) {
  function valid(v: any, depth: number): void {
    if (depth > 32) throw new Error('issue duplicate evidence exceeds depth bound');
    if (v === null || typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return;
    if (!v || typeof v !== 'object' || !Array.isArray(v) && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw new Error('issue duplicate evidence must be JSON');
    for (const key of Reflect.ownKeys(v)) {
      if (Array.isArray(v) && key === 'length') continue;
      if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('invalid issue duplicate evidence key');
      const d = Object.getOwnPropertyDescriptor(v, key)!;
      if (!Object.hasOwn(d, 'value') || !d.enumerable) throw new Error('invalid issue duplicate evidence property');
      valid(d.value, depth + 1);
    }
  }
  valid(value, 0);
  if (Buffer.byteLength(JSON.stringify(value)) > max) throw new Error('issue duplicate evidence exceeds byte bound');
}
function user(value: any) {
  positiveId(value?.id);
  const login = text(value.login, 'viewer login', 100);
  if (value.type !== 'User' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(login) || value.url !== `https://api.github.com/users/${login}` || value.html_url !== `https://github.com/${login}`) throw new Error('invalid issue duplicate viewer identity');
  return { id: value.id as number, node_id: node(value.node_id), login, url: value.url as string, html_url: value.html_url as string };
}
function repository(value: any, repo: string) {
  repositoryIdentity(value, repo); apiIdentity(value.url, repo, ''); web(value.html_url, repo);
  if (value.archived !== false || value.disabled !== false) throw new Error('issue duplicate requires an active repository');
  return { id: value.id as number, node_id: node(value.node_id), full_name: value.full_name as string, url: value.url as string, html_url: value.html_url as string, archived: false, disabled: false };
}
function restIssue(value: any, repo: string, number: number): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('missing issue duplicate REST issue');
  issueIdentity(value, repo, number); apiIdentity(value.url, repo, `/issues/${number}`); node(value.node_id);
  if (Object.hasOwn(value, 'pull_request')) throw new Error('issue duplicate excludes pull requests');
  apiIdentity(value.repository_url, repo, '');
  text(value.title, 'title', ISSUE_DUPLICATE_LIMITS.titleBytes);
  if (value.body !== null) text(value.body, 'body', ISSUE_DUPLICATE_LIMITS.bodyBytes);
  if (!['open', 'closed'].includes(value.state) || ![null, 'completed', 'not_planned', 'reopened', 'duplicate'].includes(value.state_reason)) throw new Error('invalid issue duplicate state or reason');
  if (value.state === 'open' && value.state_reason !== null && value.state_reason !== 'reopened') throw new Error('open issue has contradictory close reason');
  date(value.created_at); date(value.updated_at);
  if (value.closed_at !== null) date(value.closed_at);
  if (!Object.hasOwn(value, 'closed_by') || value.closed_by !== null && (!value.closed_by || typeof value.closed_by !== 'object' || !Number.isSafeInteger(value.closed_by.id) || value.closed_by.id < 1)) throw new Error('invalid issue duplicate close metadata');
  if (value.state === 'open' && (value.closed_at !== null || value.closed_by !== null)) throw new Error('open issue has contradictory close metadata');
  if (value.state === 'closed' && value.closed_at === null) throw new Error('closed issue lacks close timestamp');
  if (!Array.isArray(value.labels) || !Array.isArray(value.assignees) || !Object.hasOwn(value, 'milestone') || !Object.hasOwn(value, 'user')) throw new Error('incomplete issue duplicate metadata');
  bool(value.locked);
  if (!Number.isSafeInteger(value.comments) || value.comments < 0) throw new Error('invalid issue duplicate comment count');
  return structuredClone(value);
}
// Issue database IDs can exceed GraphQL Int; join the documented BigInt field.
const REPOSITORY = 'id fullDatabaseId nameWithOwner url isArchived viewerPermission';
const ISSUE = `__typename id fullDatabaseId number url title body createdAt updatedAt closedAt state stateReason repository { ${REPOSITORY} } duplicateOf { __typename id fullDatabaseId number url repository { ${REPOSITORY} } }`;
const READ = `query GateIssueDuplicate($owner:String!,$name:String!,$source:Int!,$canonical:Int!){ viewer { __typename id databaseId login url } repository(owner:$owner,name:$name){ ${REPOSITORY} source:issue(number:$source){ ${ISSUE} } canonical:issue(number:$canonical){ ${ISSUE} } } }`;
type Repo = ReturnType<typeof repository>;
function databaseId(value: unknown): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value))) throw new Error('invalid issue duplicate full database ID');
  const number = Number(value); positiveId(number); return number;
}
function gqlRepository(value: any, saved: Repo, repo: string) {
  if (!value || value.id !== saved.node_id || databaseId(value.fullDatabaseId) !== saved.id || value.nameWithOwner?.toLowerCase() !== repo || value.url !== saved.html_url || value.isArchived !== false || !['TRIAGE', 'WRITE', 'MAINTAIN', 'ADMIN'].includes(value.viewerPermission)) throw new Error('GraphQL repository identity, activity or actor permission mismatch');
  return { id: value.id as string, databaseId: saved.id, nameWithOwner: value.nameWithOwner as string, url: value.url as string, isArchived: false, viewerPermission: value.viewerPermission as string };
}
function gqlIssue(value: any, rest: Record<string, any>, info: Repo, repo: string) {
  if (value?.__typename !== 'Issue' || value.id !== rest.node_id || databaseId(value.fullDatabaseId) !== rest.id || value.number !== rest.number || value.url !== rest.html_url || value.title !== rest.title || value.body !== (rest.body ?? '') || value.state !== rest.state.toUpperCase() || value.stateReason !== (rest.state_reason === null ? null : rest.state_reason.toUpperCase())) throw new Error('REST and GraphQL Issue identity or context mismatch');
  for (const [g, r] of [['createdAt', 'created_at'], ['updatedAt', 'updated_at'], ['closedAt', 'closed_at']]) {
    if (rest[r] === null ? value[g] !== null : Date.parse(date(value[g])) !== Date.parse(rest[r])) throw new Error('REST and GraphQL issue timestamps disagree');
  }
  const repository = gqlRepository(value.repository, info, repo);
  if (!Object.hasOwn(value, 'duplicateOf')) throw new Error('missing direct duplicate association');
  let duplicateOf: { __typename: string; id: string; databaseId: number; number: number; url: string; repository: ReturnType<typeof gqlRepository> } | null = null;
  if (value.duplicateOf !== null) {
    const d = value.duplicateOf; const numeric = databaseId(d?.fullDatabaseId); positiveId(d.number);
    if (d.__typename !== 'Issue') throw new Error('duplicate association must identify an Issue');
    duplicateOf = { __typename: 'Issue', id: node(d.id), databaseId: numeric, number: d.number as number, url: web(d.url, repo, `/issues/${d.number}`), repository: gqlRepository(d.repository, info, repo) };
  }
  return { __typename: 'Issue', id: value.id as string, databaseId: rest.id as number, number: value.number as number, url: value.url as string,
    title: value.title as string, body: value.body as string, createdAt: value.createdAt as string, updatedAt: value.updatedAt as string, closedAt: value.closedAt as string | null,
    state: value.state as string, stateReason: value.stateReason as string | null, repository, duplicateOf };
}
const EFFECT = 'Close the source issue as a duplicate of the canonical issue';
type Context = { repository: Repo; viewer: ReturnType<typeof user>; source: { rest: Record<string, any>; graphql: ReturnType<typeof gqlIssue> }; canonical: { rest: Record<string, any>; graphql: ReturnType<typeof gqlIssue> } };
function eligible(context: Context) {
  for (const entry of [context.source, context.canonical]) if (entry.rest.state !== 'open' || entry.graphql.duplicateOf !== null) throw new Error('source and canonical must be open issues without an existing duplicate association');
  if (context.source.rest.id === context.canonical.rest.id || context.source.rest.node_id === context.canonical.rest.node_id) throw new Error('source and canonical must be distinct issues');
}
function without(value: Record<string, any>, keys: string[]) { return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key))); }
function sourceStable(entry: Context['source']) {
  return { rest: without(entry.rest, ['state', 'state_reason', 'updated_at', 'closed_at', 'closed_by']),
    graphql: without(entry.graphql, ['state', 'stateReason', 'updatedAt', 'closedAt', 'duplicateOf']) };
}

/** Internal offline seam: transport must call every guard after credentials, before send. */
export function createIssueDuplicates({ api, withCredential }: { api: IssueDuplicateApi; withCredential?: IssueDuplicateCredentialScope }) {
  const attempted = new Set<string>();
  const scoped: IssueDuplicateCredentialScope = withCredential ?? (async (work, beforeCredential) => { await beforeCredential?.(); return work(api); });
  async function guarded(api: IssueDuplicateApi, path: string, guard: () => Promise<void>, data?: unknown) {
    await guard(); let result: any, checked = false;
    try { result = await api(path, data === undefined ? 'GET' : 'POST', data, async () => { await guard(); checked = true; }); }
    catch { await guard(); throw new Error('issue duplicate context could not be read'); }
    await guard();
    if (!checked) throw new Error('issue duplicate read dispatch guard was not invoked');
    json(result, ISSUE_DUPLICATE_LIMITS.responseBytes); return result;
  }
  async function read(api: IssueDuplicateApi, repo: string, target: string, canonical: number, guard: () => Promise<void>): Promise<Context> {
    const root = `repos/${repo}`, info = repository(await guarded(api, root, guard), repo), viewer = user(await guarded(api, 'user', guard));
    const source = restIssue(await guarded(api, `${root}/issues/${target}`, guard), repo, Number(target));
    const destination = restIssue(await guarded(api, `${root}/issues/${canonical}`, guard), repo, canonical);
    const [owner, name] = repo.split('/');
    const result = await guarded(api, 'graphql', guard, { query: READ, variables: { owner, name, source: Number(target), canonical } });
    if (!result || result.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length) || !result.data) throw new Error('issue duplicate GraphQL error or partial response');
    const v = result.data.viewer;
    if (v?.__typename !== 'User' || v.id !== viewer.node_id || v.databaseId !== viewer.id || v.login !== viewer.login || v.url !== viewer.html_url) throw new Error('REST and GraphQL viewer identity mismatch');
    const graph = result.data.repository; gqlRepository(graph, info, repo);
    const context = { repository: info, viewer, source: { rest: source, graphql: gqlIssue(graph.source, source, info, repo) }, canonical: { rest: destination, graphql: gqlIssue(graph.canonical, destination, info, repo) } };
    if (source.id === destination.id || source.node_id === destination.node_id) throw new Error('source and canonical issue identity collision');
    json(context, ISSUE_DUPLICATE_LIMITS.evidenceBytes); return context;
  }
  async function snapshotBound(api: IssueDuplicateApi, type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}) {
    const valid = validateIssueDuplicate(type, target, fields);
    if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo.length > 255) throw new Error('invalid issue duplicate repository');
    const pinned = immutable(fields), guard = async () => { await beforeRead(); if (!isDeepStrictEqual(fields, pinned)) throw new Error('issue duplicate selector changed while reading'); };
    const first = await read(api, repo.toLowerCase(), target, valid.fields.canonical, guard), second = await read(api, repo.toLowerCase(), target, valid.fields.canonical, guard);
    if (!isDeepStrictEqual(first, second)) throw new Error('issue duplicate context changed while loading; refresh and review again');
    eligible(second);
    return immutable({ issue: second.source.rest, issueDuplicate: { version: 1, kind: 'close-duplicate', effect: EFFECT, ...second } });
  }
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}) {
    validateIssueDuplicate(type, target, fields);
    if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo.length > 255) throw new Error('invalid issue duplicate repository');
    const pinned = immutable(fields), guard = async () => { await beforeRead(); if (!isDeepStrictEqual(fields, pinned)) throw new Error('issue duplicate selector changed while loading credentials'); };
    return scoped(bound => snapshotBound(bound, type, repo, target, pinned, guard), guard);
  }
  async function execute(r: GateRequest, beforeWrite?: () => Promise<void>, beforeRead?: () => Promise<void>): Promise<string> {
    if (r.status !== 'approved' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) throw new Error('issue duplicate execution requires normal Gate human approval');
    validateIssueDuplicate(r.type, r.operation.target, r.operation.draft);
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, original: r.operation?.original, draft: r.operation?.draft, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
    json(capture(), ISSUE_DUPLICATE_LIMITS.evidenceBytes);
    const pinned = immutable(capture()), repo = pinned.repo.toLowerCase(), target = pinned.target!, fields = pinned.draft!;
    if (attempted.has(pinned.id)) throw new Error('issue duplicate write was already attempted; inspect the retained issue');
    if (pinned.revision !== createHash('sha256').update(JSON.stringify(pinned.snapshot)).digest('hex')) throw new Error('invalid issue duplicate saved snapshot revision');
    const assertPinned = () => { if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) throw new Error('issue duplicate approval or pinned request changed'); };
    const guard = async () => { assertPinned(); await (beforeRead ?? beforeWrite)?.(); assertPinned(); };
    return scoped(async api => {
      const current = async () => {
        const live = await snapshotBound(api, pinned.type, repo, target, fields, guard); assertPinned();
        if (!isDeepStrictEqual(live, pinned.snapshot)) throw new Error('issue duplicate context changed; refresh and review again');
      };
      await current();
      const saved = pinned.snapshot!.issueDuplicate as Context, source = saved.source.rest, canonical = saved.canonical.rest;
      const retained: IssueDuplicateObservedTarget = { id: source.id, node_id: source.node_id, number: source.number, url: source.url, html_url: source.html_url,
        repository: repo, repositoryId: saved.repository.id, repositoryNodeId: saved.repository.node_id, canonicalId: canonical.id, canonicalNodeId: canonical.node_id, canonicalNumber: canonical.number };
      let dispatched = false, raw: any;
      try {
        raw = await api(`repos/${repo}/issues/${target}`, 'PATCH', { state: 'closed', state_reason: 'duplicate', duplicate_issue_id: canonical.id }, async () => {
          assertPinned(); await beforeWrite?.(); assertPinned();
          await current(); // Final complete proof uses the operation's captured credential.
          await beforeWrite?.(); assertPinned();
          if (attempted.has(pinned.id)) throw new Error('issue duplicate write was already attempted');
          attempted.add(pinned.id); dispatched = true;
        });
      } catch { if (!dispatched) throw new Error('issue duplicate dispatch was blocked before send'); throw new IssueDuplicateWriteError(retained); }
      if (!dispatched) { attempted.add(pinned.id); throw new IssueDuplicateWriteError(retained); }
      try {
        json(raw, ISSUE_DUPLICATE_LIMITS.responseBytes);
        const returned = restIssue(raw, repo, Number(target));
        if (!isDeepStrictEqual(user(returned.closed_by), saved.viewer)) throw new Error('close actor contradicts the approved viewer');
        const restStable = (v: Record<string, any>) => without(v, ['state', 'state_reason', 'updated_at', 'closed_at', 'closed_by']);
        if (returned.state !== 'closed' || returned.state_reason !== 'duplicate' || !isDeepStrictEqual(restStable(returned), restStable(source)) || Date.parse(returned.updated_at) < Date.parse(source.updated_at)) throw new Error('PATCH response differs from the approved source');
        let previous: Context | undefined;
        for (let pass = 0; pass < 2; pass++) {
          const observed = await read(api, repo, target, fields.canonical as number, guard), s = observed.source;
          if (!isDeepStrictEqual(observed.repository, saved.repository) || !isDeepStrictEqual(observed.viewer, saved.viewer) || !isDeepStrictEqual(observed.canonical, saved.canonical) ||
              !isDeepStrictEqual(sourceStable(s), sourceStable(saved.source)) || s.rest.state !== 'closed' || s.rest.state_reason !== 'duplicate' || s.graphql.state !== 'CLOSED' || s.graphql.stateReason !== 'DUPLICATE' ||
              !s.graphql.duplicateOf || s.graphql.duplicateOf.id !== canonical.node_id || s.graphql.duplicateOf.databaseId !== canonical.id || s.graphql.duplicateOf.number !== canonical.number || s.graphql.duplicateOf.url !== canonical.html_url ||
              !isDeepStrictEqual(s.rest, returned) || previous && !isDeepStrictEqual(previous, observed)) throw new Error('close-as-duplicate state and exact canonical association were not confirmed');
          previous = observed;
        }
        return source.html_url;
      } catch { throw new IssueDuplicateWriteError(retained); }
    }, guard);
  }
  return { snapshot, execute };
}
const production = createIssueDuplicates({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const snapshot = production.snapshot;
export const execute = production.execute;
