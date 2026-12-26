// Exactly one documented own file-progress mutation; no review or comment writes.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateFileViewed, type FileViewedFields, type FileViewedObservedTarget, type FileViewedState } from '../shared/file-viewed.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE, isSafeBranch } from '../shared/validate.ts';
import { apiIdentity, positiveId, pullIdentity, repositoryIdentity } from './github-identity.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';
import { parseReviewPatch } from './inline-reviews.ts';
import * as github from './github.ts';
export type { FileViewedObservedTarget } from '../shared/file-viewed.ts';
export type FileViewedApi = (path: string, method?: string, data?: unknown, beforeDispatch?: () => Promise<void>) => Promise<any>;
export const FILE_VIEWED_LIMITS = Object.freeze({ pages: 30, pageSize: 100, pageBytes: 2 * 1024 * 1024, scanBytes: 8 * 1024 * 1024, patchBytes: 1024 * 1024, evidenceBytes: 4 * 1024 * 1024, rows: 20000 });
export class FileViewedWriteError extends Error {
  readonly code = 'FILE_VIEWED_WRITE_UNCERTAIN'; readonly dispatched = true; readonly retryable = false;
  readonly observedTarget?: FileViewedObservedTarget;
  constructor(target?: FileViewedObservedTarget) {
    super('file viewing state was not confirmed; inspect the retained PR before a new approval (no automatic retry)');
    this.name = 'FileViewedWriteError'; if (target) this.observedTarget = freeze(target);
  }
}
function freeze<T>(raw: T): T { const value = structuredClone(raw); const visit = (v: any) => { if (v && typeof v === 'object') { Object.values(v).forEach(visit); Object.freeze(v); } }; visit(value); return value; }
function same(a: any, b: any, label: string): void { if (!isDeepStrictEqual(a, b)) throw new Error(`file viewed ${label} changed or mismatched`); }
function json(raw: any, max: number): number {
  const visit = (v: any, depth = 0) => {
    if (depth > 32) throw new Error('file viewed evidence exceeds depth bound');
    if (v === null || ['string', 'boolean'].includes(typeof v) || typeof v === 'number' && Number.isFinite(v)) return;
    if (!v || typeof v !== 'object' || !Array.isArray(v) && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw new Error('file viewed evidence must be JSON');
    for (const key of Reflect.ownKeys(v)) {
      if (Array.isArray(v) && key === 'length') continue;
      const d = Object.getOwnPropertyDescriptor(v, key)!;
      if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(key) || !d.enumerable || !Object.hasOwn(d, 'value')) throw new Error('invalid file viewed evidence property');
      visit(d.value, depth + 1);
    }
  }; visit(raw); const size = Buffer.byteLength(JSON.stringify(raw)); if (size > max) throw new Error('file viewed evidence exceeds byte bound'); return size;
}
function text(raw: unknown, label: string, max = 512): string { if (typeof raw !== 'string' || raw.includes('\0') || Buffer.byteLength(raw) > max) throw new Error(`invalid file viewed ${label}`); return raw; }
function node(raw: unknown): string { const value = text(raw, 'node ID'); if (!/^[\x21-\x7e]+$/.test(value)) throw new Error('invalid file viewed node ID'); return value; }
function numeric(raw: unknown): number { if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^[1-9]\d{0,15}$/.test(raw))) throw new Error('invalid file viewed database ID'); const value = Number(raw); positiveId(value); return value; }
function count(raw: unknown): number { if (!Number.isSafeInteger(raw) || Number(raw) < 0 || Number(raw) > 2147483647) throw new Error('invalid file viewed count'); return raw as number; }
function sha(raw: unknown): string { if (typeof raw !== 'string' || !/^[0-9a-f]{40}$/.test(raw)) throw new Error('invalid file viewed SHA'); return raw; }
function path(raw: unknown): string { return validateFileViewed('pr.file-viewed', '1', { commit: 'a'.repeat(40), path: raw }).fields.path; }
function web(raw: unknown, repo: string, suffix: string): string {
  const value = text(raw, 'web URL', 4096), u = new URL(value), prefix = `/${repo}`;
  if (u.href !== value || u.origin !== 'https://github.com' || u.username || u.password || u.search || u.hash || u.pathname.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase() || u.pathname.slice(prefix.length) !== suffix) throw new Error('file viewed canonical web identity mismatch'); return value;
}
function repository(raw: any, repo: string) {
  repositoryIdentity(raw, repo); apiIdentity(raw.url, repo, ''); web(raw.html_url, repo, ''); node(raw.node_id);
  if (raw.archived !== false || raw.disabled !== false) throw new Error('file viewed requires an active repository');
  return { id: raw.id as number, node_id: raw.node_id as string, full_name: raw.full_name as string, url: raw.url as string, html_url: raw.html_url as string, archived: false, disabled: false };
}
type Repo = ReturnType<typeof repository>;
function viewer(raw: any) {
  positiveId(raw?.id); node(raw.node_id); const login = text(raw.login, 'viewer login', 100);
  if (raw.type !== 'User' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(login) || raw.url !== `https://api.github.com/users/${login}` || raw.html_url !== `https://github.com/${login}`) throw new Error('file viewed requires a canonical authenticated user');
  return { id: raw.id as number, node_id: raw.node_id as string, login, type: 'User', url: raw.url as string, html_url: raw.html_url as string };
}
function pull(raw: any, repo: string, target: string, info: Repo, commit: string) {
  pullIdentity(raw, repo, Number(target)); apiIdentity(raw.url, repo, `/pulls/${target}`); web(raw.html_url, repo, `/pull/${target}`); node(raw.node_id);
  if (raw.issue_url !== undefined) apiIdentity(raw.issue_url, repo, `/issues/${target}`);
  same(repository(raw.base.repo, repo), info, 'base repository'); same(repository(raw.head.repo, repo), info, 'head repository');
  if (raw.state !== 'open' || raw.merged !== false || typeof raw.draft !== 'boolean' || !isSafeBranch(raw.head.ref) || !isSafeBranch(raw.base.ref)) throw new Error('file viewed requires an open unmerged same-repository PR');
  if (sha(raw.head.sha) !== commit) throw new Error('reviewed commit is no longer the PR head; submit a new request');
  return { id: raw.id as number, node_id: raw.node_id as string, number: Number(target), title: text(raw.title, 'PR title', 4096), state: 'open', merged: false, draft: raw.draft as boolean,
    head: { sha: commit, ref: raw.head.ref as string }, base: { sha: sha(raw.base.sha), ref: raw.base.ref as string }, changed_files: count(raw.changed_files), url: raw.url as string, html_url: raw.html_url as string };
}
type Pull = ReturnType<typeof pull>;
const G_REPO = 'id fullDatabaseId nameWithOwner url isArchived';
const G_PULL = `__typename id fullDatabaseId number title url state isDraft headRefOid baseRefOid headRefName baseRefName changedFiles isCrossRepository repository { ${G_REPO} } headRepository { ${G_REPO} }`;
const G_VIEWER = '__typename id databaseId login url';
export const FILE_VIEWED_READ_QUERY = `query GateFileViewed($pullRequestId:ID!,$after:String){viewer{${G_VIEWER}} node(id:$pullRequestId){__typename ...on PullRequest{${G_PULL} files(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{path additions deletions changeType viewerViewedState}}}}}`;
export const FILE_VIEWED_MARK_MUTATION = `mutation GateMarkFileViewed($pullRequestId:ID!,$path:String!){markFileAsViewed(input:{pullRequestId:$pullRequestId,path:$path}){pullRequest{${G_PULL}}}}`;
export const FILE_VIEWED_UNMARK_MUTATION = `mutation GateUnmarkFileViewed($pullRequestId:ID!,$path:String!){unmarkFileAsViewed(input:{pullRequestId:$pullRequestId,path:$path}){pullRequest{${G_PULL}}}}`;
const MUTATIONS = {
  'pr.file-viewed': FILE_VIEWED_MARK_MUTATION,
  'pr.file-unviewed': FILE_VIEWED_UNMARK_MUTATION,
} as const;
function graphRepo(raw: any, info: Repo): void { if (raw?.id !== info.node_id || numeric(raw.fullDatabaseId) !== info.id || raw.nameWithOwner?.toLowerCase() !== info.full_name.toLowerCase() || raw.url !== info.html_url || raw.isArchived !== false) throw new Error('file viewed GraphQL repository identity mismatch'); }
function graphViewer(raw: any, expected: ReturnType<typeof viewer>): void { if (raw?.__typename !== 'User' || raw.id !== expected.node_id || numeric(raw.databaseId) !== expected.id || raw.login !== expected.login || raw.url !== expected.html_url) throw new Error('file viewed REST/GraphQL viewer identity mismatch'); }
function graphPull(raw: any, expected: Pull, info: Repo): void {
  graphRepo(raw?.repository, info); graphRepo(raw.headRepository, info);
  if (raw.__typename !== 'PullRequest' || raw.id !== expected.node_id || numeric(raw.fullDatabaseId) !== expected.id || raw.number !== expected.number || raw.url !== expected.html_url || raw.title !== expected.title || raw.state !== 'OPEN' || raw.isDraft !== expected.draft || raw.isCrossRepository !== false || raw.headRefOid !== expected.head.sha || raw.baseRefOid !== expected.base.sha || raw.headRefName !== expected.head.ref || raw.baseRefName !== expected.base.ref || raw.changedFiles !== expected.changed_files) throw new Error('file viewed REST/GraphQL PR identity or head mismatch');
}
function graphData(raw: any): any { if (!raw || raw.errors !== undefined || !raw.data || typeof raw.data !== 'object' || Array.isArray(raw.data)) throw new Error('file viewed GraphQL proof is incomplete'); return raw.data; }
const STATUS: Record<string, string> = { added: 'ADDED', modified: 'MODIFIED', renamed: 'RENAMED', removed: 'DELETED', copied: 'COPIED', changed: 'CHANGED' };
const hash = (value: any) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const sorted = <T extends { path: string }>(values: T[]) => values.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
function validate(type: string, repo: string, target: string, fields: OperationFields): FileViewedFields { const f = validateFileViewed(type, target, fields).fields; if (typeof repo !== 'string' || repo.length > 255 || !REPO_RE.test(repo)) throw new Error('invalid file viewed repository'); return f; }

export function createFileViewed(deps: { api: FileViewedApi; withCredential?: CredentialScope<FileViewedApi> }) {
  const scoped = credentialScope(deps.api, deps.withCredential), busy = new Set<string>(), attempted = new Set<string>();
  async function readApi(api: FileViewedApi, route: string, guard: () => Promise<void>, data?: any) {
    await guard(); let checked = false, raw: any;
    try { raw = await api(route, data === undefined ? 'GET' : 'POST', data, async () => { await guard(); checked = true; }); }
    catch { await guard(); throw new Error('file viewed context could not be read'); }
    await guard(); if (!checked) throw new Error('file viewed read dispatch guard missing'); json(raw, FILE_VIEWED_LIMITS.pageBytes); return raw;
  }
  async function restFiles(api: FileViewedApi, repo: string, target: string, selectedPath: string, expected: number, guard: () => Promise<void>) {
    const L = FILE_VIEWED_LIMITS, seen = new Set<string>(), inventory: any[] = []; let selected: any, done = false, bytes = 0;
    for (let page = 1; page <= L.pages; page++) {
      const values = await readApi(api, `repos/${repo}/pulls/${target}/files?per_page=100&page=${page}`, guard); bytes += json(values, L.pageBytes);
      if (!Array.isArray(values) || values.length > L.pageSize || bytes > L.scanBytes) throw new Error('file viewed complete file inventory exceeds bounds');
      for (const raw of values) {
        const filename = path(raw?.filename); if (seen.has(filename)) throw new Error('duplicate file viewed REST path'); seen.add(filename);
        const status = text(raw.status, 'file status'); if (!STATUS[status]) throw new Error('unknown file viewed file status');
        const file = { filename, previous_filename: raw.previous_filename == null ? null : path(raw.previous_filename), sha: sha(raw.sha), status, additions: count(raw.additions), deletions: count(raw.deletions), changes: count(raw.changes) };
        if (file.changes !== file.additions + file.deletions || status === 'renamed' && (!file.previous_filename || file.previous_filename === filename) || status !== 'renamed' && file.previous_filename !== null) throw new Error('file viewed file statistics or rename evidence mismatch');
        const patch = raw.patch === undefined ? null : text(raw.patch, 'file patch', L.patchBytes), patchFingerprint = patch === null ? null : hash(patch);
        inventory.push({ ...file, patchFingerprint });
        if (filename !== selectedPath) continue;
        if (!['added', 'modified', 'renamed'].includes(status) || !patch || !file.changes) throw new Error('file viewed supports complete added, modified or text-renamed changed patches only');
        const rows = parseReviewPatch(patch);
        if (rows.length > L.rows || rows.filter(r => r.kind === 'addition').length !== file.additions || rows.filter(r => r.kind === 'deletion').length !== file.deletions) throw new Error('file viewed patch is incomplete or exceeds row bounds');
        selected = { ...file, patch, patchFingerprint, rows };
      }
      if (values.length < L.pageSize) { done = true; break; }
    }
    if (!done || seen.size !== expected || !selected) throw new Error('complete file viewed inventory or selected file cannot be proved');
    inventory.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
    return { file: selected, inventory, filesFingerprint: hash(inventory) };
  }
  async function read(api: FileViewedApi, repo: string, target: string, f: FileViewedFields, guard: () => Promise<void>) {
    const info = repository(await readApi(api, `repos/${repo}`, guard), repo), acting = viewer(await readApi(api, 'user', guard));
    const pr = pull(await readApi(api, `repos/${repo}/pulls/${target}`, guard), repo, target, info, f.commit);
    const rest = await restFiles(api, repo, target, f.path, pr.changed_files, guard), files: { path: string; additions: number; deletions: number; changeType: string; viewerViewedState: FileViewedState }[] = [];
    const seen = new Set<string>(), cursors = new Set<string>(); let after: string | null = null, done = false, bytes = 0;
    for (let page = 1; page <= FILE_VIEWED_LIMITS.pages; page++) {
      const raw = await readApi(api, 'graphql', guard, { query: FILE_VIEWED_READ_QUERY, variables: { pullRequestId: pr.node_id, after } }); bytes += json(raw, FILE_VIEWED_LIMITS.pageBytes);
      if (bytes > FILE_VIEWED_LIMITS.scanBytes) throw new Error('file viewed GraphQL file inventory exceeds bounds');
      const data = graphData(raw); graphViewer(data.viewer, acting); graphPull(data.node, pr, info);
      const connection = data.node.files;
      if (connection?.totalCount !== pr.changed_files || !Array.isArray(connection.nodes) || connection.nodes.length > 100 || typeof connection.pageInfo?.hasNextPage !== 'boolean') throw new Error('invalid complete file viewed GraphQL connection');
      for (const rawFile of connection.nodes) {
        const filename = path(rawFile?.path); if (seen.has(filename)) throw new Error('duplicate file viewed GraphQL path'); seen.add(filename);
        if (!Object.values(STATUS).includes(rawFile.changeType) || !['VIEWED', 'UNVIEWED', 'DISMISSED'].includes(rawFile.viewerViewedState)) throw new Error('unknown file viewed GraphQL state');
        files.push({ path: filename, additions: count(rawFile.additions), deletions: count(rawFile.deletions), changeType: rawFile.changeType, viewerViewedState: rawFile.viewerViewedState });
      }
      if (!connection.pageInfo.hasNextPage) { if (connection.pageInfo.endCursor !== null) node(connection.pageInfo.endCursor); done = true; break; }
      const cursor = node(connection.pageInfo.endCursor); if (!connection.nodes.length || cursors.has(cursor)) throw new Error('file viewed pagination cursor repeated or empty'); cursors.add(cursor); after = cursor;
    }
    if (!done || files.length !== pr.changed_files) throw new Error('complete file viewed GraphQL inventory cannot be proved');
    sorted(files);
    same(files.map(({ viewerViewedState, ...file }) => file), rest.inventory.map((file: any) => ({ path: file.filename, additions: file.additions, deletions: file.deletions, changeType: STATUS[file.status] })), 'REST/GraphQL file inventory');
    return { pr, repository: info, viewer: acting, commit: f.commit, path: f.path, file: rest.file, files, filesFingerprint: rest.filesFingerprint };
  }
  async function snapshotBound(api: FileViewedApi, type: string, repo: string, target: string, fields: OperationFields, guard: () => Promise<void>) {
    const f = validate(type, repo, target, fields), first = await read(api, repo.toLowerCase(), target, f, guard), current = await read(api, repo.toLowerCase(), target, f, guard); same(first, current, 'context while loading');
    const before = current.files.find(file => file.path === f.path)!.viewerViewedState, after = type === 'pr.file-viewed' ? 'VIEWED' : 'UNVIEWED';
    if (type === 'pr.file-viewed' ? before === 'VIEWED' : before !== 'VIEWED') throw new Error('file is already in the requested viewing state; no mutation was sent');
    const { pr, ...evidence } = current, result = { pr, fileViewed: { version: 1, kind: type === 'pr.file-viewed' ? 'viewed' : 'unviewed', before, after, ...evidence } }; json(result, FILE_VIEWED_LIMITS.evidenceBytes); return freeze(result);
  }
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}): Promise<Record<string, any>> {
    validate(type, repo, target, fields); const pinned = freeze(fields), guard = async () => { await beforeRead(); same(fields, pinned, 'selectors'); };
    return scoped(api => snapshotBound(api, type, repo, target, pinned, guard), guard);
  }
  async function execute(r: GateRequest, beforeWrite?: () => Promise<void>, beforeRead?: () => Promise<void>): Promise<string> {
    if (r.status !== 'approved' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) throw new Error('file viewed execution requires normal Gate human approval');
    validate(r.type, r.repo, r.operation.target, r.operation.draft);
    if (r.operation.draft.commit !== r.operation.original.commit) throw new Error('reviewed commit is immutable; submit a new request');
    if (busy.has(r.id) || attempted.has(r.id)) throw new Error('file viewed request is already reserved or attempted; inspect GitHub');
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, original: r.operation?.original, draft: r.operation?.draft, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
    json(capture(), FILE_VIEWED_LIMITS.evidenceBytes); const pinned = freeze(capture());
    if (pinned.revision !== hash(pinned.snapshot)) throw new Error('invalid saved file viewed revision');
    const assertPinned = () => { if (r.status !== 'approved') throw new Error('file viewed approval changed'); same(capture(), pinned, 'saved request'); };
    const guard = async () => { assertPinned(); await (beforeRead ?? beforeWrite)?.(); assertPinned(); }, writeGuard = async () => { assertPinned(); await beforeWrite?.(); assertPinned(); };
    busy.add(pinned.id);
    try { return await scoped(async api => {
      const current = async () => { const live = await snapshotBound(api, pinned.type, pinned.repo, pinned.target!, pinned.draft!, guard); assertPinned(); same(live, pinned.snapshot, 'approved context'); };
      await current(); const saved = pinned.snapshot!.fileViewed, approvedPr = pinned.snapshot!.pr, f = pinned.draft as FileViewedFields;
      const retained: FileViewedObservedTarget = { repository: pinned.repo.toLowerCase(), repositoryId: saved.repository.id, repositoryNodeId: saved.repository.node_id,
        prId: approvedPr.id, prNodeId: approvedPr.node_id, prNumber: approvedPr.number, url: approvedPr.html_url, viewerId: saved.viewer.id, viewerNodeId: saved.viewer.node_id, path: f.path, commit: f.commit };
      let dispatched = false, response: any, observed: FileViewedObservedTarget | undefined;
      try { response = await api('graphql', 'POST', { query: MUTATIONS[pinned.type as keyof typeof MUTATIONS], variables: { pullRequestId: approvedPr.node_id, path: f.path } }, async () => {
        await writeGuard(); await current(); await writeGuard(); if (attempted.has(pinned.id)) throw new Error('file viewed write already attempted'); attempted.add(pinned.id); dispatched = true;
      }); } catch { if (!dispatched) throw new Error('file viewed dispatch blocked before send'); throw new FileViewedWriteError(); }
      if (!dispatched) { attempted.add(pinned.id); throw new FileViewedWriteError(); }
      try {
        json(response, FILE_VIEWED_LIMITS.pageBytes); const data = graphData(response), result = data[pinned.type === 'pr.file-viewed' ? 'markFileAsViewed' : 'unmarkFileAsViewed'];
        graphPull(result?.pullRequest, approvedPr, saved.repository); observed = retained;
        const { version, kind, before, after, ...baseEvidence } = saved;
        const expected = { pr: approvedPr, ...baseEvidence, files: saved.files.map((file: any) => file.path === f.path ? { ...file, viewerViewedState: after } : file) };
        let previous: any;
        for (let pass = 0; pass < 2; pass++) {
          const post = await read(api, pinned.repo.toLowerCase(), pinned.target!, f, guard);
          same(post, expected, 'postwrite file and peer evidence'); if (previous) same(post, previous, 'postwrite observations'); previous = post;
        }
        return approvedPr.html_url as string;
      } catch { throw new FileViewedWriteError(observed); }
    }, guard); } finally { busy.delete(pinned.id); }
  }
  return { snapshot, execute };
}
const production = createFileViewed({ api: (...args) => github.api(...args), withCredential: github.withCredential });
export const snapshot = production.snapshot;
export const execute = production.execute;
