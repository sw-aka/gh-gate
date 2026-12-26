// One owned mutation; no arbitrary queries, privileged CLI fallback, retries or inferred recovery.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { transferRepository } from '../shared/issue-transfer.ts';
import { validateOperation, type OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { StaleStateError } from '../shared/verification.ts';
import { apiIdentity, issueIdentity, labelIdentity, milestoneIdentity, positiveId, repositoryIdentity } from './github-identity.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import * as github from './github.ts';

type Api = typeof github.api;
const REPOSITORY = 'id nameWithOwner url';
const ISSUE = `id databaseId number url title body state updatedAt repository { ${REPOSITORY} }`;
const READ = `query GateIssueTransfer($owner:String!,$name:String!,$number:Int!){ viewer { id login } repository(owner:$owner,name:$name){ ${REPOSITORY} issue(number:$number){ ${ISSUE} labels(first:100){ totalCount nodes { id name } pageInfo { hasNextPage } } assignees(first:100){ totalCount nodes { id login } pageInfo { hasNextPage } } } } }`;
const TRANSFER = `mutation GateTransferIssue($input:TransferIssueInput!){ transferIssue(input:$input){ clientMutationId issue { ${ISSUE} } } }`;
const RESULT = `query GateTransferredIssue($id:ID!){ viewer { id login } node(id:$id){ ... on Issue { ${ISSUE} } } }`;
const uncertain = 'Issue transfer may already have applied. Inspect the saved source and destination on GitHub before a separate request; no automatic replay or recovery.';
function same(a: unknown, b: unknown): void { if (!isDeepStrictEqual(a, b)) throw new StaleStateError('issue transfer identity, account or state changed; refresh and review again'); }
function node(v: unknown): string { if (typeof v !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(v)) throw new Error('issue transfer node identity is unavailable'); return v; }
function text(v: unknown, max = 65536): string { if (typeof v !== 'string' || v.includes('\0') || Buffer.byteLength(v) > max) throw new Error('invalid issue transfer text'); return v; }
function date(v: unknown): string { const s = text(v, 64); if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(s) || !Number.isFinite(Date.parse(s))) throw new Error('invalid issue transfer timestamp'); return s; }
function bounded(v: unknown): void { if (Buffer.byteLength(JSON.stringify(v) ?? '') > 4 * 1024 * 1024) throw new Error('issue transfer evidence exceeds 4 MiB'); }
function graph(v: any): any { bounded(v); if (!v?.data || v.errors !== undefined && (!Array.isArray(v.errors) || v.errors.length)) throw new Error('issue transfer GraphQL evidence is incomplete'); return v.data; }
function account(v: any) { positiveId(v?.id); if (typeof v.login !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(v.login)) throw new Error('invalid issue transfer account'); return { id: v.id as number, node_id: node(v.node_id), login: v.login as string }; }
function repoEvidence(v: any, name: string) {
  repositoryIdentity(v, name); apiIdentity(v.url, name, '');
  if (v.html_url !== `https://github.com/${v.full_name}` || v.archived !== false || v.disabled !== false || v.has_issues !== true
    || !['public', 'private', 'internal'].includes(v.visibility) || typeof v.private !== 'boolean'
    || v.private !== (v.visibility !== 'public')) throw new Error('issue transfer requires active repositories with issues enabled and known visibility');
  if (v.permissions?.push !== true && v.permissions?.triage !== true && v.permissions?.admin !== true) throw new Error('issue transfer requires at least triage permission in both repositories');
  const owner = account(v.owner);
  if (owner.login.toLowerCase() !== name.split('/')[0]) throw new Error('repository owner mismatch');
  return { id: v.id as number, node_id: node(v.node_id), full_name: v.full_name.toLowerCase() as string, html_url: v.html_url as string,
    owner, visibility: v.visibility as string, private: v.private as boolean,
    permissions: { push: v.permissions.push === true, triage: v.permissions.triage === true, admin: v.permissions.admin === true } };
}
function graphRepository(v: any, repo: ReturnType<typeof repoEvidence>) {
  if (v?.id !== repo.node_id || v.nameWithOwner?.toLowerCase() !== repo.full_name || v.url !== repo.html_url) throw new Error('issue transfer GraphQL repository identity differs');
}
function label(v: any, repo: string) {
  labelIdentity(v, repo, v.name);
  if (!/^[a-fA-F0-9]{6}$/.test(v.color) || v.description !== null && typeof v.description !== 'string') throw new Error('invalid transfer label evidence');
  return { id: v.id as number, node_id: node(v.node_id), name: text(v.name, 1024), color: v.color.toLowerCase() as string, description: v.description as string | null };
}
function milestone(v: any, repo: string) {
  milestoneIdentity(v, repo, v.number); positiveId(v.id);
  return { id: v.id as number, node_id: node(v.node_id), number: v.number as number, title: text(v.title, 4096), due_on: v.due_on === null ? null : date(v.due_on) };
}
function unique<T extends { id: number }>(rows: T[]): T[] {
  if (new Set(rows.map(r => r.id)).size !== rows.length) throw new Error('duplicate issue transfer evidence');
  return rows.sort((a, b) => a.id - b.id);
}
function connection(raw: any, expected: { id: string; [key: string]: string }[]) {
  if (!Array.isArray(raw?.nodes) || raw.nodes.length > 100 || raw.totalCount !== raw.nodes.length || raw.pageInfo?.hasNextPage !== false) throw new Error('issue transfer metadata is incomplete (maximum 100 labels/assignees)');
  same([...raw.nodes].sort((a, b) => a.id.localeCompare(b.id)), [...expected].sort((a, b) => a.id.localeCompare(b.id)));
}
function graphIssue(v: any, repo: ReturnType<typeof repoEvidence>, expectedId?: string, expectedNumber?: number) {
  positiveId(v?.number); positiveId(v?.databaseId); node(v.id); graphRepository(v.repository, repo);
  if (v.number > 2147483647 || expectedNumber !== undefined && v.number !== expectedNumber || expectedId !== undefined && v.id !== expectedId
    || v.url !== `${repo.html_url}/issues/${v.number}` || v.state !== 'OPEN') throw new Error('issue transfer requires the exact open issue and canonical URL');
  return { id: v.databaseId as number, node_id: v.id as string, number: v.number as number, html_url: v.url as string,
    title: text(v.title, 4096), body: text(v.body), state: 'open', updated_at: date(v.updatedAt) };
}
function effects(issue: any, labels: ReturnType<typeof label>[], milestones: ReturnType<typeof milestone>[]) {
  const matchingMilestones = issue.milestone === null ? [] : milestones.filter(m => m.title === issue.milestone.title && m.due_on === issue.milestone.due_on);
  if (matchingMilestones.length > 1) throw new Error('ambiguous matching destination milestone');
  return { labels: issue.labels.map((source: ReturnType<typeof label>) => {
    const matches = labels.filter(l => l.name.toLowerCase() === source.name.toLowerCase());
    if (matches.length > 1) throw new Error('ambiguous destination label name');
    return { source, destination: matches[0] ?? null };
  }), milestone: issue.milestone === null ? null : { source: issue.milestone, destination: matchingMilestones[0] ?? null } };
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
      throw new Error('issue transfer terminal persistence changed the request; local completion failed');
    }
  }
}

export function createIssueTransfers(deps: { api: Api; withCredential?: CredentialScope<Api> }) {
  const scoped = credentialScope(deps.api, deps.withCredential), busy = new Set<string>(), attempted = new Set<string>();
  async function read(api: Api, path: string, guard: () => Promise<void>, data?: unknown) {
    await guard(); let checked = false;
    const out = await api(path, data === undefined ? 'GET' : 'POST', data, async () => { await guard(); checked = true; });
    await guard(); if (!checked) throw new Error('issue transfer read dispatch guard was not invoked'); bounded(out); return out;
  }
  async function observe(api: Api, repo: string, target: string, destination: string, guard: () => Promise<void>) {
    const actor = account(await read(api, 'user', guard));
    const source = repoEvidence(await read(api, `repos/${repo}`, guard), repo);
    const dest = repoEvidence(await read(api, `repos/${destination}`, guard), destination);
    if (source.id === dest.id || source.node_id === dest.node_id) throw new Error('issue transfer requires distinct repository identities');
    same(source.owner, dest.owner);
    if (source.private && !dest.private) throw new Error('cannot transfer a private issue into a public repository');
    const raw = await read(api, `repos/${repo}/issues/${target}`, guard); issueIdentity(raw, repo, Number(target));
    apiIdentity(raw.url, repo, `/issues/${target}`); apiIdentity(raw.repository_url, repo, '');
    if (raw.state !== 'open' || typeof raw.locked !== 'boolean' || !Number.isSafeInteger(raw.comments) || raw.comments < 0
      || !Array.isArray(raw.labels) || !Array.isArray(raw.assignees) || raw.labels.length > 100 || raw.assignees.length > 100
      || raw.milestone === undefined) throw new Error('issue transfer requires complete open issue metadata');
    const issue = { id: raw.id as number, node_id: node(raw.node_id), number: raw.number as number, html_url: raw.html_url as string,
      title: text(raw.title, 4096), body: text(raw.body ?? ''), state: raw.state as string, updated_at: date(raw.updated_at),
      locked: raw.locked as boolean, comments: raw.comments as number,
      labels: unique(raw.labels.map((v: any) => label(v, repo))), assignees: unique(raw.assignees.map(account)),
      milestone: raw.milestone === null ? null : milestone(raw.milestone, repo) };
    const [owner, name] = repo.split('/');
    const gql = graph(await read(api, 'graphql', guard, { query: READ, variables: { owner, name, number: Number(target) } }));
    same(gql.viewer, { id: actor.node_id, login: actor.login }); graphRepository(gql.repository, source);
    const selected = gql.repository.issue;
    same(graphIssue(selected, source, issue.node_id, issue.number), Object.fromEntries(['id', 'node_id', 'number', 'html_url', 'title', 'body', 'state', 'updated_at'].map(k => [k, (issue as any)[k]])));
    connection(selected.labels, issue.labels.map((l: any) => ({ id: l.node_id, name: l.name })));
    connection(selected.assignees, issue.assignees.map((a: any) => ({ id: a.node_id, login: a.login })));
    async function list<T extends { id: number }>(kind: string, check: (v: any) => T): Promise<T[]> {
      const rows: T[] = [];
      for (let page = 1; page <= 6; page++) {
        const batch = await read(api, `repos/${destination}/${kind}${kind === 'milestones' ? '?state=all&' : '?'}per_page=100&page=${page}`, guard);
        if (!Array.isArray(batch) || batch.length > 100 || rows.length + batch.length > 500) throw new Error('issue transfer requires complete destination metadata (maximum 500 entries)');
        rows.push(...batch.map(check)); if (batch.length < 100) return unique(rows);
      }
      throw new Error('incomplete issue transfer destination metadata');
    }
    const labels = await list('labels', v => label(v, destination));
    const milestones = issue.milestone === null ? [] : await list('milestones', v => milestone(v, destination));
    return { actor, source, destination: dest, issue, destinationLabels: labels, destinationMilestones: milestones, effects: effects(issue, labels, milestones) };
  }
  function intent(repo: string, target: string, fields: OperationFields) {
    const valid = validateOperation('issue.transfer', target, fields), source = transferRepository(repo), destination = transferRepository(valid.fields.destination);
    if (source === destination) throw new Error('issue transfer requires distinct repositories');
    return { repo: source, target: valid.target, fields: valid.fields, destination };
  }
  async function snapshotBound(api: Api, plan: ReturnType<typeof intent>, guard: () => Promise<void>) {
    const first = await observe(api, plan.repo, plan.target, plan.destination, guard);
    same(first, await observe(api, plan.repo, plan.target, plan.destination, guard));
    return { issueTransfer: { version: 1, intent: plan, evidence: first } };
  }
  async function snapshot(repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}) {
    const plan = intent(repo, target, fields);
    const guard = async () => { await beforeRead(); same(intent(repo, target, fields), plan); };
    return scoped(api => snapshotBound(api, plan, guard), guard);
  }
  function enrich(r: GateRequest): void {
    const op = r.operation!, saved = op.snapshot.issueTransfer;
    if (!saved) { r.prepareErrors = ['Refresh GitHub state and review the issue transfer before approving.']; return; }
    same(saved.intent, intent(r.repo, op.target, op.draft));
    // Never erase a persisted attempted boundary, including when loading failed requests.
    op.steps ??= [{ label: 'Transfer issue (never replay)', status: 'waiting' }];
    r.prepareErrors = [];
  }
  async function execute(r: GateRequest, save: (message: string) => Promise<void>, beforeWrite: () => Promise<void> = async () => {}, beforeRead: () => Promise<void> = async () => {}): Promise<string> {
    if (r.status !== 'approved' || r.type !== 'issue.transfer' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) throw new Error('issue transfer requires Gate approval');
    if (busy.has(r.id) || attempted.has(r.id) || r.operation.steps?.length !== 1 || r.operation.steps[0].status !== 'waiting') throw new Error('issue transfer cannot replay an attempted request');
    // Store owns only audit timestamps/log entries. Pin every other request field,
    // including identity, approval and intent; progress/results have private expected copies.
    const capture = () => {
      const { updatedAt, log, result, operation, ...identity } = r;
      const { steps, ...operationIntent } = operation ?? ({} as NonNullable<GateRequest['operation']>);
      return { ...identity, operation: operationIntent };
    };
    const pinned = structuredClone(capture()), plan = intent(pinned.repo, pinned.operation.target!, pinned.operation.draft!), saved = pinned.operation.snapshot!.issueTransfer;
    const progress = structuredClone(r.operation.steps!);
    let result = structuredClone(r.result), corrupted = false;
    if (result != null || progress[0].url !== undefined || progress[0].error !== undefined) throw new Error('issue transfer has unexpected prior results; refresh and review again');
    same(saved?.intent, plan);
    if (pinned.operation.revision !== createHash('sha256').update(JSON.stringify(pinned.operation.snapshot)).digest('hex')) throw new Error('invalid issue transfer review revision');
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
      if (corrupted) throw new StaleStateError(`issue transfer approval, identity, progress or result changed; execution stopped. ${dispatched && progress[0].status !== 'done' ? uncertain : progress[0].status === 'done' ? 'Transfer was confirmed; local completion failed.' : 'Transfer was not dispatched.'}`);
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
      const response = await api('graphql', 'POST', { query: TRANSFER, variables: { input: {
        issueId: saved.evidence.issue.node_id, repositoryId: saved.evidence.destination.node_id,
        createLabelsIfMissing: false, clientMutationId: pinned.id,
      } } }, async () => {
        if (boundary || attempted.has(pinned.id)) throw new Error('issue transfer was already attempted');
        await writeGuard(); await current(); await writeGuard();
        attempted.add(pinned.id); boundary = true;
        progress[0].status = 'running'; r.operation!.steps = structuredClone(progress);
        await persist('issue transfer dispatch intent saved; never replay');
        // Policy and approval may be revoked while persistence was awaited.
        await writeGuard(); await guard(); dispatched = true;
      });
      assertPinned();
      if (!dispatched) throw new Error('issue transfer transport skipped the dispatch guard');
      const transferred = graph(response).transferIssue;
      if (transferred?.clientMutationId !== pinned.id) throw new Error('issue transfer mutation marker mismatch');
      const moved = graphIssue(transferred.issue, saved.evidence.destination, saved.evidence.issue.node_id);
      if (moved.id !== saved.evidence.issue.id) throw new Error('transferred issue numeric identity differs');
      result = { url: moved.html_url, edited: !isDeepStrictEqual(pinned.operation.original, pinned.operation.draft) };
      r.result = structuredClone(result);
      progress[0].url = moved.html_url; r.operation!.steps = structuredClone(progress);
      await persist('retained transferred issue URL; verification pending');
      // Never follow the old source URL: it can redirect after a successful transfer.
      const rest = await read(api, `repos/${plan.destination}/issues/${moved.number}`, guard);
      issueIdentity(rest, plan.destination, moved.number); apiIdentity(rest.repository_url, plan.destination, '');
      if (rest.id !== moved.id || rest.node_id !== moved.node_id || rest.title !== moved.title || (rest.body ?? '') !== moved.body || rest.state !== moved.state) throw new Error('transferred issue readback differs');
      if (!Array.isArray(rest.labels) || !Array.isArray(rest.assignees) || rest.milestone === undefined) throw new Error('transferred issue metadata readback is incomplete');
      same(unique(rest.labels.map((v: any) => label(v, plan.destination))), unique(saved.evidence.effects.labels.flatMap((e: any) => e.destination ? [e.destination] : [])));
      same(unique(rest.assignees.map(account)), saved.evidence.issue.assignees);
      same(rest.milestone === null ? null : milestone(rest.milestone, plan.destination), saved.evidence.effects.milestone?.destination ?? null);
      const observed = graph(await read(api, 'graphql', guard, { query: RESULT, variables: { id: moved.node_id } }));
      same(observed.viewer, { id: saved.evidence.actor.node_id, login: saved.evidence.actor.login });
      same(graphIssue(observed.node, saved.evidence.destination, moved.node_id, moved.number), moved);
      same(repoEvidence(await read(api, `repos/${plan.repo}`, guard), plan.repo), saved.evidence.source);
      same(repoEvidence(await read(api, `repos/${plan.destination}`, guard), plan.destination), saved.evidence.destination);
      if (moved.title !== saved.evidence.issue.title || moved.body !== saved.evidence.issue.body || Date.parse(moved.updated_at) < Date.parse(saved.evidence.issue.updated_at)) throw new Error('transferred issue content changed');
      assertPinned();
      progress[0].status = 'done'; r.operation!.steps = structuredClone(progress); await persist('confirmed transferred issue identity and destination URL');
      return moved.html_url;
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
        await persist('issue transfer stopped; inspect outcome; never replay');
        throw new Error(uncertain);
      }
      throw error;
    } finally { busy.delete(pinned.id); }
  }
  return { snapshot, enrich, execute };
}
const service = createIssueTransfers({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const { snapshot, enrich, execute } = service;
