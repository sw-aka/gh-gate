// One REST rename, followed only by bounded read-only settlement. No fallback or replay.
import { httpStatus } from '../shared/github-errors.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import type { OperationFields } from '../shared/operations.ts';
import { validateBranchRename, isBranchRenameName, type BranchRenameObservedTarget } from '../shared/branch-rename.ts';
import { REPO_RE, SHA_RE, isSafeBranch } from '../shared/validate.ts';
import { apiIdentity, repositoryIdentity, pullIdentity } from './github-identity.ts';
import * as github from './github.ts';

export type { BranchRenameObservedTarget } from '../shared/branch-rename.ts';
export type BranchRenameApi = (path: string, method?: string, data?: unknown, beforeWrite?: () => Promise<void>) => Promise<any>;
// forkCount covers the whole network; an empty viewer-visible PR connection alone does not.
// https://docs.github.com/en/graphql/reference/repos#repository
// https://docs.github.com/en/graphql/reference/git#ref
export const BRANCH_RENAME_NETWORK_QUERY = 'query BranchRenameNetwork($owner:String!,$name:String!,$qualifiedName:String!){repository(owner:$owner,name:$name){id fullDatabaseId nameWithOwner url isFork forkCount parent{id} ref(qualifiedName:$qualifiedName){id name prefix repository{id fullDatabaseId nameWithOwner url} target{__typename oid ... on Commit{id}} associatedPullRequests(first:1,states:[OPEN]){totalCount nodes{id} pageInfo{hasNextPage endCursor}}}}}';
export const BRANCH_RENAME_LIMITS = Object.freeze({ pulls: 1000, pageSize: 100, pageBytes: 1024 * 1024, scanBytes: 8 * 1024 * 1024, evidenceBytes: 2 * 1024 * 1024, settlementReads: 8, settlementDelayMs: 250 });
function immutable<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (v: any) => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } };
  freeze(copy); return copy;
}
export class BranchRenameWriteError extends Error {
  readonly code = 'BRANCH_RENAME_WRITE_UNCERTAIN';
  readonly dispatched = true;
  readonly retryable = false;
  readonly observedTarget?: BranchRenameObservedTarget;
  constructor(target?: BranchRenameObservedTarget) {
    super('remote branch rename was not confirmed; inspect both names on GitHub before a new request (no automatic retry)');
    this.name = 'BranchRenameWriteError';
    if (target) this.observedTarget = immutable(target);
  }
}
function fail(message: string): never { throw new Error(`branch rename ${message}`); }
function node(value: unknown): string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value)) return fail('has an invalid node identity');
  return value;
}
function sha(value: unknown): string {
  if (typeof value !== 'string' || !SHA_RE.test(value)) return fail('requires a full canonical commit SHA');
  return value;
}
function web(raw: unknown, repo: string, suffix: string): string {
  if (typeof raw !== 'string') return fail('has an invalid web identity');
  const url = new URL(raw), prefix = `/${repo}`;
  if (url.origin !== 'https://github.com' || raw !== url.href || url.username || url.password || url.hash || url.search
      || url.pathname.slice(0, prefix.length).toLowerCase() !== prefix || url.pathname.slice(prefix.length) !== suffix) return fail('web identity differs from its repository and branch');
  return `https://github.com/${repo}${suffix}`;
}
function repoIdentity(raw: any, repo: string) {
  repositoryIdentity(raw, repo); apiIdentity(raw.url, repo, ''); web(raw.html_url, repo, '');
  return { id: raw.id as number, node_id: node(raw.node_id), full_name: repo };
}
function repository(raw: any, repo: string) {
  const identity = repoIdentity(raw, repo);
  if (raw.archived !== false || raw.disabled !== false || typeof raw.default_branch !== 'string' || !isSafeBranch(raw.default_branch)) return fail('requires a known active repository and valid default branch');
  if (raw.fork !== false) return fail('is unsupported for forks or unknown fork-network identity');
  return { ...identity, url: `https://api.github.com/repos/${repo}`, html_url: `https://github.com/${repo}`, default_branch: raw.default_branch as string, archived: false, disabled: false, fork: false };
}
function branchUrl(raw: unknown, repo: string, prefix: string, name: string, api: boolean): string {
  const suffixes = [...new Set([`${prefix}${name}`, `${prefix}${encodeURIComponent(name)}`])];
  for (const suffix of suffixes) {
    try { if (api) apiIdentity(raw, repo, suffix); else web(raw, repo, suffix); return `${api ? 'https://api.github.com/repos' : 'https://github.com'}/${repo}${prefix}${name}`; }
    catch { /* Accept only an exact branch spelling, never arbitrary URL decoding. */ }
  }
  return fail('URL does not identify the exact branch');
}
function branch(raw: any, repo: string, name: string) {
  if (!raw || raw.name !== name || !isBranchRenameName(raw.name) || raw.protected !== false) return fail('requires the exact unprotected development branch');
  if (Buffer.byteLength(JSON.stringify(raw)) > BRANCH_RENAME_LIMITS.pageBytes) return fail('branch response is oversized');
  const commit = sha(raw.commit?.sha);
  apiIdentity(raw.commit?.url, repo, `/commits/${commit}`);
  return { name, sha: commit, commitNodeId: node(raw.commit?.node_id),
    url: branchUrl(raw._links?.self, repo, '/branches/', name, true), html_url: branchUrl(raw._links?.html, repo, '/tree/', name, false), protected: false };
}
function reference(raw: any, repo: string, name: string) {
  if (!raw || raw.ref !== `refs/heads/${name}` || raw.object?.type !== 'commit') return fail('Git ref does not identify the exact branch');
  const commit = sha(raw.object.sha);
  apiIdentity(raw.object.url, repo, `/git/commits/${commit}`);
  return { ref: raw.ref as string, node_id: node(raw.node_id), url: branchUrl(raw.url, repo, '/git/refs/heads/', name, true), object: { type: 'commit', sha: commit, url: `https://api.github.com/repos/${repo}/git/commits/${commit}` } };
}
function validate(type: string, repo: string, target: string, fields: OperationFields) {
  validateBranchRename(type, target, fields);
  if (typeof repo !== 'string' || repo.length > 256 || !REPO_RE.test(repo)) fail('requires a canonical repository name');
}
type Repo = ReturnType<typeof repository>;
type Source = ReturnType<typeof branch> & { ref: ReturnType<typeof reference> };
interface NetworkProof {
  isFork: false; parent: null; forkCount: 0;
  ref: null | { id: string; name: string; prefix: 'refs/heads/'; oid: string; commitNodeId: string; repository: { id: number; node_id: string; full_name: string } };
  associatedPullRequests: null | { totalCount: 0; nodes: never[]; pageInfo: { hasNextPage: false; endCursor: null } };
}
export interface BranchRenameEvidence { branchRename: {
  kind: 'branch-rename'; repository: Repo; source: Source;
  destination: { name: string; url: string; html_url: string; branchAbsent: true; refAbsent: true };
  network: NetworkProof;
  openPulls: Record<string, any>[];
} }

/** Private dependency injection for offline tests. Never selected by agent requests. */
export function createBranchRenames({ api, sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)) }: { api: BranchRenameApi; sleep?: (ms: number) => Promise<void> }) {
  const attempted = new Set<string>();
  const notFound = (error: unknown) => error instanceof Error && httpStatus(error) === 404;
  async function read(path: string, guard: () => Promise<void>, missing = false, query?: { query: string; variables: Record<string, string> }): Promise<any | null> {
    await guard();
    let value: any;
    try { value = await api(path, query ? 'POST' : 'GET', query, guard); }
    catch (error) { await guard(); if (missing && notFound(error)) return null; return fail('context could not be read without redirects'); }
    await guard(); if (value == null) return fail('read returned no canonical resource instead of a confirmed HTTP 404'); return value;
  }
  function graphRepository(raw: any, info: Repo, repo: string) {
    const databaseId = typeof raw?.fullDatabaseId === 'string' && /^[1-9]\d{0,15}$/.test(raw.fullDatabaseId) ? Number(raw.fullDatabaseId) : raw?.fullDatabaseId;
    if (!Number.isSafeInteger(databaseId) || databaseId !== info.id || node(raw?.id) !== info.node_id || typeof raw?.nameWithOwner !== 'string'
      || raw.nameWithOwner.toLowerCase() !== repo || web(raw.url, repo, '') !== info.html_url) return fail('GraphQL repository identity differs from the approved repository');
    return { id: info.id, node_id: info.node_id, full_name: repo };
  }
  async function network(repo: string, info: Repo, expected: { name: string; sha: string; commitNodeId: string; refNodeId?: string }, guard: () => Promise<void>, allowMissingRef = false): Promise<NetworkProof> {
    const [owner, name] = repo.split('/');
    const raw = await read('graphql', guard, false, { query: BRANCH_RENAME_NETWORK_QUERY, variables: { owner, name, qualifiedName: `refs/heads/${expected.name}` } });
    if (Buffer.byteLength(JSON.stringify(raw)) > BRANCH_RENAME_LIMITS.pageBytes || !raw?.data || (Object.hasOwn(raw, 'errors') && (!Array.isArray(raw.errors) || raw.errors.length))) return fail('fork-network proof is oversized, inaccessible or partial');
    const selected = raw.data.repository; graphRepository(selected, info, repo);
    // This aggregate is documented as the whole network, unlike viewer-filtered connections.
    // A root repository can send PRs to downstream forks too, so isFork:false alone is insufficient.
    if (selected.isFork !== false || selected.parent !== null || selected.forkCount !== 0) return fail('is unsupported for a nonempty or unknown fork network, even when visible PR lists are empty');
    if (selected.ref === null && allowMissingRef) return { isFork: false, parent: null, forkCount: 0, ref: null, associatedPullRequests: null };
    const ref = selected.ref;
    if (!ref || ref.name !== expected.name || ref.prefix !== 'refs/heads/' || node(ref.id) !== (expected.refNodeId ?? ref.id)
      || ref.target?.__typename !== 'Commit' || sha(ref.target.oid) !== expected.sha || node(ref.target.id) !== expected.commitNodeId) return fail('GraphQL head ref is missing or differs from its canonical Git ref and commit');
    const refRepo = graphRepository(ref.repository, info, repo), associated = ref.associatedPullRequests;
    // One item suffices: any open association refuses the operation. Zero must be explicit,
    // complete and well formed; never infer global absence from permission-filtered results.
    if (!associated || associated.totalCount !== 0 || !Array.isArray(associated.nodes) || associated.nodes.length || !associated.pageInfo
      || associated.pageInfo.hasNextPage !== false || associated.pageInfo.endCursor !== null) return fail('head-associated open PR evidence is nonempty, inaccessible or incomplete');
    return { isFork: false, parent: null, forkCount: 0, ref: { id: ref.id, name: expected.name, prefix: 'refs/heads/', oid: expected.sha, commitNodeId: expected.commitNodeId, repository: refRepo },
      associatedPullRequests: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
  }
  async function pulls(repo: string, info: Repo, names: string[], guard: () => Promise<void>) {
    const L = BRANCH_RENAME_LIMITS, values: Record<string, any>[] = [], ids = new Set<number>(), nodes = new Set<string>(); let bytes = 0;
    for (let page = 1; page <= L.pulls / L.pageSize + 1; page++) {
      const batch = await read(`repos/${repo}/pulls?state=open&per_page=${L.pageSize}&page=${page}`, guard), size = Buffer.byteLength(JSON.stringify(batch) ?? ''); bytes += size;
      if (!Array.isArray(batch) || batch.length > L.pageSize || size > L.pageBytes || bytes > L.scanBytes) return fail('open PR scan is invalid or oversized');
      for (const raw of batch) {
        if (values.length >= L.pulls) return fail('complete open PR scan exceeds its count bound');
        pullIdentity(raw, repo, raw.number); apiIdentity(raw.url, repo, `/pulls/${raw.number}`);
        if (raw.state !== 'open' || typeof raw.head?.ref !== 'string' || typeof raw.base?.ref !== 'string' || !isSafeBranch(raw.head.ref) || !isSafeBranch(raw.base.ref)) return fail('open PR context is malformed');
        const opaque = node(raw.node_id);
        if (ids.has(raw.id) || nodes.has(opaque)) return fail('open PR scan contains duplicate identities');
        ids.add(raw.id); nodes.add(opaque);
        const baseRepo = repoIdentity(raw.base.repo, repo);
        if (baseRepo.id !== info.id || baseRepo.node_id !== info.node_id) return fail('open PR base repository identity changed');
        const headRepoName = raw.head.repo?.full_name;
        if (typeof headRepoName !== 'string' || headRepoName.length > 256 || !REPO_RE.test(headRepoName)) return fail('open PR head repository is missing or malformed');
        const headRepo = repoIdentity(raw.head.repo, headRepoName.toLowerCase());
        if ((headRepo.full_name === repo && (headRepo.id !== info.id || headRepo.node_id !== info.node_id)) || (headRepo.id === info.id && headRepo.full_name !== repo)
          || (headRepo.node_id === info.node_id && (headRepo.id !== info.id || headRepo.full_name !== repo))) return fail('open PR head repository identity is ambiguous');
        if (headRepo.id !== info.id || headRepo.full_name !== repo) return fail('cross-repository PR is incompatible with the required singleton fork network');
        if (names.includes(raw.base.ref) || (headRepo.id === info.id && names.includes(raw.head.ref))) return fail('is unavailable while an open PR uses the source or destination as its head or base');
        values.push({ id: raw.id, node_id: opaque, number: raw.number, url: `https://api.github.com/repos/${repo}/pulls/${raw.number}`, html_url: web(raw.html_url, repo, `/pull/${raw.number}`),
          head: { ref: raw.head.ref, sha: sha(raw.head.sha), repository: headRepo }, base: { ref: raw.base.ref, sha: sha(raw.base.sha), repository: baseRepo } });
      }
      if (batch.length < L.pageSize) return values.sort((a, b) => a.id - b.id);
    }
    return fail('complete open PR pagination could not be established');
  }
  async function observe(repo: string, source: string, destination: string, guard: () => Promise<void>): Promise<BranchRenameEvidence> {
    const root = `repos/${repo}`, info = repository(await read(root, guard), repo);
    if ([source, destination].includes(info.default_branch)) return fail('cannot rename the default branch or reuse its name');
    const selected = branch(await read(`${root}/branches/${encodeURIComponent(source)}`, guard), repo, source);
    const ref = reference(await read(`${root}/git/ref/heads/${encodeURIComponent(source)}`, guard), repo, source);
    if (ref.object.sha !== selected.sha) return fail('branch and exact Git ref disagree');
    if (await read(`${root}/branches/${encodeURIComponent(destination)}`, guard, true) !== null || await read(`${root}/git/ref/heads/${encodeURIComponent(destination)}`, guard, true) !== null) return fail('destination branch already exists');
    const result: BranchRenameEvidence = { branchRename: { kind: 'branch-rename', repository: info, source: { ...selected, ref },
      destination: { name: destination, url: `https://api.github.com/${root}/branches/${destination}`, html_url: `https://github.com/${repo}/tree/${destination}`, branchAbsent: true, refAbsent: true },
      network: await network(repo, info, { name: source, sha: selected.sha, commitNodeId: selected.commitNodeId, refNodeId: ref.node_id }, guard), openPulls: await pulls(repo, info, [source, destination], guard) } };
    if (Buffer.byteLength(JSON.stringify(result)) > BRANCH_RENAME_LIMITS.evidenceBytes) return fail('complete evidence exceeds its snapshot bound');
    return result;
  }
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}): Promise<BranchRenameEvidence> {
    validate(type, repo, target, fields); const pinned = immutable(fields);
    const guard = async () => { await beforeRead(); if (!isDeepStrictEqual(fields, pinned)) fail('selector changed during lookup'); };
    const first = await observe(repo.toLowerCase(), target, pinned['new-name'] as string, guard), second = await observe(repo.toLowerCase(), target, pinned['new-name'] as string, guard);
    if (!isDeepStrictEqual(first, second)) fail('context changed during lookup; save fresh evidence and review again');
    return immutable(second);
  }
  async function execute(r: GateRequest, beforeWrite?: () => Promise<void>, beforeRead?: () => Promise<void>): Promise<string> {
    if (r.status !== 'approved' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) return fail('requires normal Gate human approval');
    validate(r.type, r.repo, r.operation.target, r.operation.draft);
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, draft: r.operation?.draft, original: r.operation?.original, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
    const pinned = immutable(capture()), repo = pinned.repo.toLowerCase(), source = pinned.target!, fields = pinned.draft!, destination = fields['new-name'] as string;
    if (attempted.has(pinned.id)) return fail('was already attempted; inspect both names before a new request');
    const assertPinned = () => { if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) fail('approval or saved selectors changed before dispatch'); };
    const guard = async () => { assertPinned(); await (beforeRead ?? beforeWrite)?.(); assertPinned(); };
    const current = async () => {
      const live = await snapshot(pinned.type, repo, source, fields, guard);
      if (pinned.revision !== createHash('sha256').update(JSON.stringify(pinned.snapshot)).digest('hex') || !isDeepStrictEqual(live, pinned.snapshot)) fail('saved context changed; review a fresh snapshot');
    };
    await current();
    const saved = (pinned.snapshot as unknown as BranchRenameEvidence).branchRename;
    let dispatched = false, raw: any, observedTarget: BranchRenameObservedTarget | undefined;
    try {
      raw = await api(`repos/${repo}/branches/${encodeURIComponent(source)}/rename`, 'POST', { new_name: destination }, async () => {
        assertPinned(); await beforeWrite?.(); assertPinned();
        await current(); // Runs after credentials; every constituent read is guarded too.
        await beforeWrite?.(); assertPinned();
        if (attempted.has(pinned.id)) fail('was already attempted');
        attempted.add(pinned.id); dispatched = true;
      });
    } catch (error) { if (!dispatched) throw new Error('branch rename dispatch was blocked before send'); throw new BranchRenameWriteError(); }
    if (!dispatched) { attempted.add(pinned.id); throw new BranchRenameWriteError(); }
    try {
      const returned = branch(raw, repo, destination);
      if (returned.sha !== saved.source.sha || returned.commitNodeId !== saved.source.commitNodeId) fail('response changed the approved commit identity');
      if (!isDeepStrictEqual(repository(await read(`repos/${repo}`, guard), repo), saved.repository)) fail('response repository identity was not confirmed');
      observedTarget = { repo, repositoryId: saved.repository.id, repositoryNodeId: saved.repository.node_id, oldName: source, newName: destination, sha: saved.source.sha, url: returned.html_url };
      let previous: unknown = null;
      for (let pass = 0; pass < BRANCH_RENAME_LIMITS.settlementReads; pass++) {
        const root = `repos/${repo}`, info = repository(await read(root, guard), repo);
        if (!isDeepStrictEqual(info, saved.repository)) fail('repository identity or default branch changed after dispatch');
        const oldRaw = await read(`${root}/git/ref/heads/${encodeURIComponent(source)}`, guard, true);
        if (oldRaw !== null && !isDeepStrictEqual(reference(oldRaw, repo, source), saved.source.ref)) fail('old ref was changed or replaced after dispatch');
        const newRaw = await read(`${root}/git/ref/heads/${encodeURIComponent(destination)}`, guard, true);
        const newRef = newRaw === null ? null : reference(newRaw, repo, destination);
        if (newRef && newRef.object.sha !== saved.source.sha) fail('new ref does not retain the approved commit');
        const branchRaw = await read(`${root}/branches/${encodeURIComponent(destination)}`, guard, true);
        const newBranch = branchRaw === null ? null : branch(branchRaw, repo, destination);
        if (newBranch && !isDeepStrictEqual(newBranch, returned)) fail('renamed branch differs from its canonical response');
        const openPulls = await pulls(repo, info, [source, destination], guard);
        if (!isDeepStrictEqual(openPulls, saved.openPulls)) fail('open PR identities or pinned refs changed after dispatch');
        const proof = await network(repo, info, { name: destination, sha: saved.source.sha, commitNodeId: saved.source.commitNodeId, ...(newRef ? { refNodeId: newRef.node_id } : {}) }, guard, !newRef || !newBranch);
        const settled = oldRaw === null && newRef !== null && newBranch !== null && proof.ref !== null ? { repository: info, ref: newRef, branch: newBranch, openPulls, network: proof } : null;
        if (previous) {
          if (!settled || !isDeepStrictEqual(settled, previous)) fail('settled ref identity changed between confirmation observations');
          return returned.html_url;
        }
        previous = settled;
        if (pass + 1 < BRANCH_RENAME_LIMITS.settlementReads) { await guard(); await sleep(BRANCH_RENAME_LIMITS.settlementDelayMs); await guard(); }
      }
      fail('asynchronous settlement could not be confirmed twice within the read bound');
    } catch { throw new BranchRenameWriteError(observedTarget); }
  }
  return { snapshot, execute };
}
const production = createBranchRenames({ api: (...args) => github.api(...args) });
export const snapshot = production.snapshot;
export const execute = production.execute;
