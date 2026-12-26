// Fixed repository-scoped linked branch creation. No privileged gh passthrough.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { developRepository, developBranch } from '../shared/issue-develop.ts';
import { validateOperation, type OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { SHA_RE } from '../shared/validate.ts';
import { StaleStateError } from '../shared/verification.ts';
import { apiIdentity, issueIdentity, positiveId, repositoryIdentity } from './github-identity.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import * as github from './github.ts';

type Api = typeof github.api;
const REPOSITORY = 'id nameWithOwner url';
const ISSUE = `id databaseId number url title body state repository { ${REPOSITORY} }`;
const REF = `id name prefix repository { ${REPOSITORY} } target { __typename oid }`;
const READ = `query GateIssueDevelop($owner:String!,$repo:String!,$number:Int!,$branchOwner:String!,$branchRepo:String!,$base:String!,$name:String!){ viewer { id login } source:repository(owner:$owner,name:$repo){ ${REPOSITORY} issue(number:$number){ ${ISSUE} linkedBranches(first:100){ totalCount nodes { id } pageInfo { hasNextPage } } } } destination:repository(owner:$branchOwner,name:$branchRepo){ ${REPOSITORY} base:ref(qualifiedName:$base){ ${REF} } branch:ref(qualifiedName:$name){ ${REF} } } }`;
const CREATE = `mutation GateCreateLinkedBranch($input:CreateLinkedBranchInput!){ createLinkedBranch(input:$input){ clientMutationId issue { ${ISSUE} } linkedBranch { id ref { ${REF} } } } }`;
const uncertain = 'Issue development branch may already have been created and linked. Inspect the saved issue and destination on GitHub before a separate request; no automatic replay or recovery.';
function same(a: unknown, b: unknown): void { if (!isDeepStrictEqual(a, b)) throw new StaleStateError('issue develop identity, account, base, branch or state changed; refresh and review again'); }
function node(v: unknown): string { if (typeof v !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(v)) throw new Error('issue develop node identity is unavailable'); return v; }
function text(v: unknown, max = 65536): string { if (typeof v !== 'string' || v.includes('\0') || Buffer.byteLength(v) > max) throw new Error('invalid issue develop text'); return v; }
function bounded(v: unknown): void { if (Buffer.byteLength(JSON.stringify(v) ?? '') > 1024 * 1024) throw new Error('issue develop evidence exceeds 1 MiB'); }
function graph(v: any): any { bounded(v); if (!v?.data || v.errors !== undefined && (!Array.isArray(v.errors) || v.errors.length)) throw new Error('issue develop GraphQL evidence is incomplete'); return v.data; }
function account(v: any) {
  positiveId(v?.id);
  if (typeof v.login !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(v.login)) throw new Error('invalid issue develop account');
  return { id: v.id as number, node_id: node(v.node_id), login: v.login as string };
}
function repository(v: any, name: string, source: boolean) {
  repositoryIdentity(v, name); apiIdentity(v.url, name, '');
  if (v.html_url !== `https://github.com/${v.full_name}` || v.archived !== false || v.disabled !== false
    || v.permissions?.pull !== true || (source ? v.has_issues !== true || !(v.permissions.push === true || v.permissions.triage === true) : v.permissions.push !== true))
    throw new Error('issue develop requires active readable repositories, issue triage/push and destination push permission');
  developBranch(v.default_branch);
  return { id: v.id as number, node_id: node(v.node_id), full_name: name, html_url: v.html_url as string,
    default_branch: v.default_branch as string, permissions: { pull: true, push: v.permissions.push === true, triage: v.permissions.triage === true } };
}
function graphRepository(v: any, repo: ReturnType<typeof repository>) {
  if (v?.id !== repo.node_id || v.nameWithOwner?.toLowerCase() !== repo.full_name || v.url !== repo.html_url) throw new Error('issue develop GraphQL repository identity differs');
}
function graphIssue(v: any, repo: ReturnType<typeof repository>, number: number) {
  positiveId(v?.databaseId); node(v.id); graphRepository(v.repository, repo);
  if (v.number !== number || v.url !== `${repo.html_url}/issues/${number}` || !['OPEN', 'CLOSED'].includes(v.state)) throw new Error('issue develop requires the exact issue and canonical URL');
  return { id: v.databaseId as number, node_id: v.id as string, number, html_url: v.url as string,
    title: text(v.title, 4096), body: text(v.body), state: v.state.toLowerCase() as string };
}
function branchRef(v: any, repo: ReturnType<typeof repository>, name: string) {
  graphRepository(v?.repository, repo);
  if (v.name !== name || v.prefix !== 'refs/heads/' || v.target?.__typename !== 'Commit' || typeof v.target.oid !== 'string' || !SHA_RE.test(v.target.oid)) throw new Error('issue develop requires the exact existing base/created branch and commit');
  return { node_id: node(v.id), name, oid: v.target.oid as string };
}
/** Refresh/edit may change intent and evidence, never replace the selected issue. */
export function assertIssueDevelopPins(before: Record<string, any>, after: Record<string, any>): void {
  if (!before.issueDevelop) return;
  const identity = (s: any) => { const e = s.issueDevelop?.evidence; return [e?.actor, e?.source.id, e?.source.node_id, e?.issue.id, e?.issue.node_id, e?.issue.number, e?.issue.html_url]; };
  same(identity(before), identity(after));
}
/** Guard Gate's final success/failure save, after the executor has returned. */
export async function persistTerminal(r: GateRequest, save: () => Promise<void>): Promise<void> {
  const capture = () => { const { updatedAt, log, ...state } = r; return state; };
  const expected = structuredClone(capture());
  try { await save(); } finally {
    if (!isDeepStrictEqual(capture(), expected)) {
      for (const key of Object.keys(r)) if (key !== 'updatedAt' && key !== 'log') delete (r as any)[key];
      Object.assign(r, structuredClone(expected));
      // Repair must never reinstate an approval, even if called before terminalization.
      if (r.status === 'approved') r.status = 'failed';
      throw new Error('issue develop terminal persistence changed the request; local completion failed');
    }
  }
}

export function createIssueDevelop(deps: { api: Api; withCredential?: CredentialScope<Api> }) {
  const scoped = credentialScope(deps.api, deps.withCredential), busy = new Set<string>(), attempted = new Set<string>();
  async function read(api: Api, path: string, guard: () => Promise<void>, data?: unknown) {
    await guard(); let checked = false;
    const out = await api(path, data === undefined ? 'GET' : 'POST', data, async () => { await guard(); checked = true; });
    await guard(); if (!checked) throw new Error('issue develop read dispatch guard was not invoked'); bounded(out); return out;
  }
  function intent(repo: string, target: string, fields: OperationFields) {
    const valid = validateOperation('issue.develop', target, fields);
    return { repo: developRepository(repo), target: valid.target, fields: valid.fields, destination: developRepository(valid.fields['branch-repo']) };
  }
  async function observe(api: Api, plan: ReturnType<typeof intent>, guard: () => Promise<void>, created?: { id: string; ref: ReturnType<typeof branchRef> }) {
    const actor = account(await read(api, 'user', guard));
    const source = repository(await read(api, `repos/${plan.repo}`, guard), plan.repo, true);
    const destination = repository(await read(api, `repos/${plan.destination}`, guard), plan.destination, false);
    const raw = await read(api, `repos/${plan.repo}/issues/${plan.target}`, guard);
    issueIdentity(raw, plan.repo, Number(plan.target)); apiIdentity(raw.url, plan.repo, `/issues/${plan.target}`); apiIdentity(raw.repository_url, plan.repo, '');
    const issue = { id: raw.id as number, node_id: node(raw.node_id), number: Number(plan.target), html_url: raw.html_url as string,
      title: text(raw.title, 4096), body: text(raw.body ?? ''), state: text(raw.state, 20) };
    const baseName = (plan.fields.base ?? destination.default_branch) as string;
    const [owner, repo] = plan.repo.split('/'), [branchOwner, branchRepo] = plan.destination.split('/');
    const data = graph(await read(api, 'graphql', guard, { query: READ, variables: {
      owner, repo, number: Number(plan.target), branchOwner, branchRepo, base: `refs/heads/${baseName}`, name: `refs/heads/${plan.fields.name}`,
    } }));
    same(data.viewer, { id: actor.node_id, login: actor.login }); graphRepository(data.source, source); graphRepository(data.destination, destination);
    same(graphIssue(data.source.issue, source, Number(plan.target)), issue);
    const connection = data.source.issue.linkedBranches;
    if (!Array.isArray(connection?.nodes) || connection.nodes.length > 100 || connection.totalCount !== connection.nodes.length || connection.pageInfo?.hasNextPage !== false) throw new Error('issue develop requires complete linked branch evidence (maximum 100)');
    const links: string[] = connection.nodes.map((v: any) => node(v?.id)).sort();
    if (new Set(links).size !== links.length) throw new Error('duplicate linked branch identity');
    if (!created && links.length >= 100) throw new Error('issue develop supports at most 99 existing links so the created link can be verified');
    const base = branchRef(data.destination.base, destination, baseName);
    if (created) { same(branchRef(data.destination.branch, destination, plan.fields.name as string), created.ref); if (!links.includes(created.id)) throw new Error('created link is absent from the pinned issue'); }
    else if (data.destination.branch !== null) throw new Error('branch already exists or absence evidence is missing; existing linked branches are not adopted');
    const commit = await read(api, `repos/${plan.destination}/git/commits/${base.oid}`, guard);
    if (commit?.sha !== base.oid || typeof commit.tree?.sha !== 'string' || !SHA_RE.test(commit.tree.sha)) throw new Error('base commit evidence differs');
    apiIdentity(commit.url, plan.destination, `/git/commits/${base.oid}`);
    return { actor, source, destination, issue, base, tree: commit.tree.sha as string, links, absent: !created };
  }
  async function snapshotBound(api: Api, plan: ReturnType<typeof intent>, guard: () => Promise<void>) {
    const evidence = await observe(api, plan, guard); same(evidence, await observe(api, plan, guard));
    return { issueDevelop: { version: 1, intent: plan, evidence } };
  }
  async function snapshot(repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}) {
    const plan = intent(repo, target, fields);
    const guard = async () => { await beforeRead(); same(intent(repo, target, fields), plan); };
    return scoped(api => snapshotBound(api, plan, guard), guard);
  }
  function enrich(r: GateRequest): void {
    const op = r.operation!, saved = op.snapshot.issueDevelop;
    if (!saved) { r.prepareErrors = ['Refresh GitHub state and review the issue development branch before approving.']; return; }
    same(saved.intent, intent(r.repo, op.target, op.draft));
    op.steps ??= [{ label: 'Create branch and link issue (never replay)', status: 'waiting' }]; r.prepareErrors = [];
  }
  async function execute(r: GateRequest, save: (message: string) => Promise<void>, beforeWrite: () => Promise<void> = async () => {}, beforeRead: () => Promise<void> = async () => {}): Promise<string> {
    if (r.status !== 'approved' || r.type !== 'issue.develop' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) throw new Error('issue develop requires Gate approval');
    if (busy.has(r.id) || attempted.has(r.id) || r.operation.steps?.length !== 1 || r.operation.steps[0].status !== 'waiting') throw new Error('issue develop cannot replay an attempted request');
    // Store owns only audit timestamps/log entries. Pin every other request field,
    // including identity, approval and intent; progress/results have private expected copies.
    const capture = () => {
      const { updatedAt, log, result, operation, ...identity } = r;
      const { steps, ...operationIntent } = operation ?? ({} as NonNullable<GateRequest['operation']>);
      return { ...identity, operation: operationIntent };
    };
    const pinned = structuredClone(capture()), plan = intent(pinned.repo, pinned.operation.target!, pinned.operation.draft!), saved = pinned.operation.snapshot!.issueDevelop;
    const progress = structuredClone(r.operation.steps!);
    let result = structuredClone(r.result), corrupted = false;
    if (result != null || progress[0].url !== undefined || progress[0].error !== undefined) throw new Error('issue develop has unexpected prior results; refresh and review again');
    same(saved?.intent, plan);
    if (pinned.operation.revision !== createHash('sha256').update(JSON.stringify(pinned.operation.snapshot)).digest('hex')) throw new Error('invalid issue develop review revision');
    const assertPinned = () => {
      if (!isDeepStrictEqual(capture(), pinned) || !isDeepStrictEqual(r.operation?.steps, progress) || !isDeepStrictEqual(r.result, result)) {
        corrupted = true;
        // Do not pass poisoned identity/results to Gate's terminal failure persistence.
        // This repairs only in-memory state; no further executor save is allowed.
        for (const key of Object.keys(r)) if (key !== 'updatedAt' && key !== 'log') delete (r as any)[key];
        Object.assign(r, structuredClone(pinned));
        r.operation!.steps = structuredClone(progress); r.result = structuredClone(result);
        // Invalidate the pinned approval too: a later invocation (or reload) must
        // not dispatch a repaired waiting request without a fresh review/approval.
        r.status = 'failed';
      }
      if (corrupted) throw new StaleStateError(`issue develop approval, identity, progress or result changed; execution stopped. ${dispatched && progress[0].status !== 'done' ? uncertain : progress[0].status === 'done' ? 'Branch creation was confirmed; local completion failed.' : 'Branch creation was not dispatched.'}`);
    };
    const callback = async (fn: () => Promise<void>) => {
      assertPinned();
      try { await fn(); } finally { assertPinned(); }
    };
    const persist = (message: string) => callback(() => save(message));
    const writeGuard = () => callback(beforeWrite);
    const guard = () => callback(beforeRead);
    let boundary = false, dispatched = false;
    busy.add(pinned.id);
    try { const url = await scoped(async api => {
      const current = async () => { same(await snapshotBound(api, plan, guard), pinned.operation.snapshot); assertPinned(); };
      await current();
      const response = await api('graphql', 'POST', { query: CREATE, variables: { input: {
        issueId: saved.evidence.issue.node_id, repositoryId: saved.evidence.destination.node_id,
        oid: saved.evidence.base.oid, name: plan.fields.name, clientMutationId: pinned.id,
      } } }, async () => {
        if (boundary || attempted.has(pinned.id)) throw new Error('issue develop was already attempted');
        await writeGuard(); await current(); await writeGuard();
        attempted.add(pinned.id); boundary = true;
        progress[0].status = 'running'; r.operation!.steps = structuredClone(progress);
        await persist('issue develop dispatch intent saved; never replay');
        // Policy and approval may be revoked while persistence was awaited.
        await writeGuard(); await guard(); dispatched = true;
      });
      assertPinned();
      if (!dispatched) throw new Error('issue develop transport skipped the dispatch guard');
      const created = graph(response).createLinkedBranch;
      if (created?.clientMutationId !== pinned.id) throw new Error('issue develop mutation marker mismatch');
      same(graphIssue(created.issue, saved.evidence.source, Number(plan.target)), saved.evidence.issue);
      const linkedId = node(created.linkedBranch?.id);
      const ref = branchRef(created.linkedBranch?.ref, saved.evidence.destination, plan.fields.name as string);
      if (ref.oid !== saved.evidence.base.oid) throw new Error('created branch commit differs');
      const url = `https://github.com/${plan.destination}/tree/${encodeURIComponent(plan.fields.name as string)}`;
      // The fixed mutation confirms the issue link and exact branch. Retain that
      // identity even if subsequent readback fails; caller local actions require done.
      result = { url, edited: !isDeepStrictEqual(pinned.operation.original, pinned.operation.draft) };
      r.result = structuredClone(result); progress[0].url = url; r.operation!.steps = structuredClone(progress);
      await persist('retained created branch URL; verification pending');
      const after = await observe(api, plan, guard, { id: linkedId, ref });
      const expected = structuredClone(saved.evidence);
      expected.links = [...expected.links, linkedId].sort(); expected.absent = false;
      same(after, expected);
      result = { ...result, issueDevelop: { repository: plan.destination, name: plan.fields.name as string,
        base: saved.evidence.base.name, oid: ref.oid, issue: saved.evidence.issue.html_url,
        configureBase: plan.fields.base !== undefined } };
      r.result = structuredClone(result);
      assertPinned();
      progress[0].status = 'done'; r.operation!.steps = structuredClone(progress); await persist('confirmed issue development branch and link');
      return url;
    }, guard);
      assertPinned(); same(url, progress[0].url); same(progress[0].status, 'done'); return url;
    } catch (error) {
      // Also check rejecting callbacks and credential-scope teardown. Never save a
      // mutated request, nor treat injected progress/URLs as GitHub confirmation.
      assertPinned();
      if (!boundary) throw error;
      if (progress[0].status !== 'done') {
        progress[0].status = 'failed'; progress[0].error = uncertain;
        r.operation!.steps = structuredClone(progress);
        await persist('issue develop stopped; inspect outcome; never replay');
        throw new Error(uncertain);
      }
      throw error;
    } finally { busy.delete(pinned.id); }
  }
  return { snapshot, enrich, execute };
}
const service = createIssueDevelop({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const { snapshot, enrich, execute } = service;
