import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import type { OperationFields } from '../shared/operations.ts';
import { validateRepoSync } from '../shared/repo-sync.ts';
import { isSafeBranch, SHA_RE } from '../shared/validate.ts';
import * as identity from './github-identity.ts';
import * as github from './github.ts';

export const SYNC_LIMITS = { treeEntries: 5000, changedFiles: 100, blobBytes: 65536, contentBytes: 1024 * 1024, commits: 100, evidenceBytes: 3 * 1024 * 1024, subjectChars: 200, authorChars: 100 };
export const SYNC_MUTATION = 'mutation RepoSync($input:UpdateRefsInput!){updateRefs(input:$input){clientMutationId}}';
type Api = typeof github.api;
type Guard = () => Promise<void>;
type Repo = { id: number; node_id: string; full_name: string; default_branch: string; network: string };
type Ref = { ref: string; node_id: string; sha: string };
type State = { actor: { id: number; login: string }; source: Repo; destination: Repo; sourceRef: Ref; destinationRef: Ref };
type Entry = { path: string; mode: string; type: string; sha: string };
type Content = Entry & { encoding: 'utf8' | 'base64' | 'gitlink'; content: string; bytes: number };
type Change = { path: string; before: Content | null; after: Content | null };
/** What the page shows for one listed commit. Git data, immutable for its id, but written by whoever made the commit: untrusted. */
export type CommitDetail = { sha: string; subject: string; author: string | null; date: string | null };
const fail = (message: string): never => { throw new Error(`repo sync: ${message}`); };
export class RepoSyncApprovalChangedError extends Error {
  constructor(outcome: string) { super(`repo sync approval or progress changed (identity or result may have changed); execution stopped. ${outcome}`); }
}
const stale = () => fail('account, repository, ref or intent changed; save fresh evidence and review again');
const oid = (raw: any): string => typeof raw === 'string' && SHA_RE.test(raw) ? raw : fail('invalid Git object identity');
const node = (raw: any): string => typeof raw === 'string' && /^[\x21-\x7e]{1,256}$/.test(raw) ? raw : fail('missing node identity');
const hash = (raw: unknown) => createHash('sha256').update(JSON.stringify(raw)).digest('hex');
/** At most `max` characters (code points), with an ellipsis when cut. */
const clip = (value: string, max: number): string => { const chars = [...value]; return chars.length > max ? `${chars.slice(0, max - 1).join('')}\u2026` : value; };
const DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
/** Subject line, git author name and author date of one compare entry. Missing parts stay empty, never guessed. */
export function commitDetail(raw: any): CommitDetail {
  const message = typeof raw?.commit?.message === 'string' ? raw.commit.message : '';
  const subject = clip((message.split('\n')[0] ?? '').replace(/\r$/, '').trim(), SYNC_LIMITS.subjectChars);
  const name = raw?.commit?.author?.name, date = raw?.commit?.author?.date;
  return { sha: oid(raw?.sha), subject, author: typeof name === 'string' && name.trim() ? clip(name.trim(), SYNC_LIMITS.authorChars) : null,
    date: typeof date === 'string' && date.length <= 40 && DATE_RE.test(date) && !Number.isNaN(Date.parse(date)) ? date : null };
}

function restore(r: GateRequest, trusted: Omit<GateRequest, 'updatedAt' | 'log'>): void {
  for (const key of Object.keys(r)) if (key !== 'updatedAt' && key !== 'log') delete (r as any)[key];
  Object.assign(r, structuredClone(trusted));
  // Repair is never a new approval, including for an undispatched/no-op request.
  r.status = 'failed';
}

/** Protect Gate's terminal saves after the executor has handed back trusted state. */
export async function persistTerminal(r: GateRequest, save: () => Promise<void>): Promise<void> {
  const capture = () => { const { updatedAt, log, ...state } = r; return state; };
  const trusted = structuredClone(capture());
  try { await save(); } finally {
    if (!isDeepStrictEqual(capture(), trusted)) {
      restore(r, trusted);
      throw new Error('repo sync terminal persistence changed the request; local completion failed; inspect retained progress before a new request');
    }
  }
}

function repository(raw: any, name: string, write: boolean): Repo {
  identity.repositoryIdentity(raw, name); identity.apiIdentity(raw.url, name, '');
  if (raw.permissions?.pull !== true || (write && raw.permissions?.push !== true) || raw.archived === true || raw.disabled === true) fail('requires readable source and writable, active destination');
  if (typeof raw.default_branch !== 'string' || !isSafeBranch(raw.default_branch) || typeof raw.fork !== 'boolean') fail('missing default branch or fork identity');
  const root = raw.fork ? raw.source : raw;
  identity.positiveId(root?.id);
  return { id: raw.id, node_id: node(raw.node_id), full_name: name, default_branch: raw.default_branch, network: `${root.id}:${node(root.node_id)}` };
}
function reference(raw: any, repo: string, branch: string): Ref {
  if (raw?.ref !== `refs/heads/${branch}` || raw.object?.type !== 'commit') fail('requires an existing exact branch ref in both repositories');
  // Accept only canonical encodings of the exact branch, including slash names.
  const suffixes = [...new Set([branch, encodeURIComponent(branch), branch.split('/').map(encodeURIComponent).join('/')])];
  if (!suffixes.some(suffix => { try { identity.apiIdentity(raw.url, repo, `/git/refs/heads/${suffix}`); return true; } catch { return false; } })) fail('ref URL does not identify the exact branch');
  return { ref: raw.ref, node_id: node(raw.node_id), sha: oid(raw.object.sha) };
}

export function createRepoSync(withCredential: typeof github.withCredential = github.withCredential) {
  const attempted = new Set<string>();
  const reader = (api: Api, guard: Guard) => async (path: string) => {
    await guard(); const result = await api(path, 'GET', undefined, guard); await guard(); return result;
  };
  async function state(fields: OperationFields, api: Api, guard: Guard): Promise<State> {
    const read = reader(api, guard), actor = await read('user');
    identity.positiveId(actor?.id);
    if (typeof actor.login !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(actor.login)) fail('missing account identity');
    const sourceName = fields.source as string, destinationName = fields.destination as string;
    const source = repository(await read(`repos/${sourceName}`), sourceName, false);
    const destination = repository(await read(`repos/${destinationName}`), destinationName, true);
    if (source.id === destination.id || source.node_id === destination.node_id || source.network !== destination.network) fail('requires distinct repositories in the same fork network; cross-network object transfer is not implemented');
    const branch = (fields.branch ?? source.default_branch) as string;
    const sourceRef = reference(await read(`repos/${sourceName}/git/ref/heads/${encodeURIComponent(branch)}`), sourceName, branch);
    const destinationRef = reference(await read(`repos/${destinationName}/git/ref/heads/${encodeURIComponent(branch)}`), destinationName, branch);
    return { actor: { id: actor.id, login: actor.login }, source, destination, sourceRef, destinationRef };
  }

  async function preview(saved: State, fields: OperationFields, api: Api, guard: Guard) {
    const read = reader(api, guard), root = `repos/${saved.destination.full_name}`;
    const before = saved.destinationRef.sha, after = saved.sourceRef.sha;
    // Both pinned objects must already be addressable in the destination network.
    const tree = async (sha: string): Promise<{ sha: string; entries: Entry[] }> => {
      const commit = await read(`${root}/git/commits/${sha}`);
      if (commit?.sha !== sha) fail('commit identity mismatch');
      const treeSha = oid(commit.tree?.sha), raw = await read(`${root}/git/trees/${treeSha}?recursive=1`);
      if (raw?.sha !== treeSha || raw.truncated !== false || !Array.isArray(raw.tree) || raw.tree.length > SYNC_LIMITS.treeEntries) fail('complete bounded tree evidence is unavailable');
      const seen = new Set<string>(), entries: Entry[] = [];
      for (const row of raw.tree) {
        if (typeof row.path !== 'string' || !row.path || row.path.length > 4096 || row.path.split('/').some(p => !p || p === '.' || p === '..') || /[\x00-\x1f\x7f]/.test(row.path) || seen.has(row.path)) fail('invalid or duplicate tree path');
        seen.add(row.path); oid(row.sha);
        if (row.type === 'tree' && row.mode === '040000') continue;
        if (!(row.type === 'blob' && ['100644', '100755', '120000'].includes(row.mode)) && !(row.type === 'commit' && row.mode === '160000')) fail('unsupported tree entry');
        entries.push({ path: row.path, mode: row.mode, type: row.type, sha: row.sha });
      }
      return { sha: treeSha, entries };
    };
    const oldTree = await tree(before), newTree = before === after ? oldTree : await tree(after);
    const compare = async (base: string, head: string) => {
      if (base === head) return { status: 'identical', ahead: 0, behind: 0, commits: [] as string[], details: [] as CommitDetail[] };
      const raw = await read(`${root}/compare/${base}...${head}?per_page=100&page=1`);
      if (raw?.base_commit?.sha !== base || !['ahead', 'behind', 'diverged', 'identical'].includes(raw.status)
        || !Number.isSafeInteger(raw.ahead_by) || raw.ahead_by < 0 || !Number.isSafeInteger(raw.behind_by) || raw.behind_by < 0
        || raw.ahead_by > SYNC_LIMITS.commits || raw.behind_by > SYNC_LIMITS.commits || raw.total_commits !== raw.ahead_by
        || !Array.isArray(raw.commits) || raw.commits.length !== raw.ahead_by) fail('complete bounded commit comparison is unavailable');
      // The same response carries each commit's message and author: no extra read.
      const details: CommitDetail[] = raw.commits.map(commitDetail), commits = details.map(c => c.sha);
      if (new Set(commits).size !== commits.length || (commits.length && commits.at(-1) !== head)) fail('commit comparison identity mismatch');
      const merge = oid(raw.merge_base_commit?.sha);
      const expectedStatus = raw.ahead_by ? raw.behind_by ? 'diverged' : 'ahead' : raw.behind_by ? 'behind' : 'identical';
      if (raw.status !== expectedStatus || (!raw.behind_by && merge !== base) || (!raw.ahead_by && merge !== head)) fail('inconsistent comparison ancestry');
      return { status: raw.status as string, ahead: raw.ahead_by as number, behind: raw.behind_by as number, commits, details };
    };
    const forward = await compare(before, after), reverse = await compare(after, before);
    if (forward.ahead !== reverse.behind || forward.behind !== reverse.ahead) fail('inconsistent forward/reverse comparison');
    if (forward.behind && fields.force !== true) fail('destination has commits absent from source; enable force and review the exact reset');
    const old = new Map(oldTree.entries.map(e => [e.path, e])), next = new Map(newTree.entries.map(e => [e.path, e]));
    const changed = [...new Set([...old.keys(), ...next.keys()])].sort().filter(path => !isDeepStrictEqual(old.get(path), next.get(path)));
    if (changed.length > SYNC_LIMITS.changedFiles) fail('more than 100 changed files; exact review bound exceeded');
    let totalBytes = 0;
    const content = async (entry: Entry | undefined): Promise<Content | null> => {
      if (!entry) return null;
      if (entry.type === 'commit') return { ...entry, encoding: 'gitlink', content: entry.sha, bytes: 0 };
      const blob = await read(`${root}/git/blobs/${entry.sha}`);
      if (blob?.sha !== entry.sha || blob.encoding !== 'base64' || typeof blob.content !== 'string' || !Number.isSafeInteger(blob.size) || blob.size < 0 || blob.size > SYNC_LIMITS.blobBytes || blob.content.length > 100000) fail('complete blob exceeds review bounds or is unavailable');
      const b64 = blob.content.replace(/[\r\n]/g, ''), bytes = Buffer.from(b64, 'base64');
      if (bytes.toString('base64') !== b64 || bytes.length !== blob.size || createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== entry.sha) fail('blob content does not match its pinned Git object');
      totalBytes += bytes.length;
      if (totalBytes > SYNC_LIMITS.contentBytes) fail('combined before/after contents exceed 1 MiB');
      const text = bytes.toString('utf8');
      if (text.startsWith('version https://git-lfs.github.com/spec/v1')) fail('changed LFS pointers require destination object availability verification, not yet implemented');
      const utf8 = Buffer.from(text).equals(bytes) && !text.includes('\0');
      return { ...entry, encoding: utf8 ? 'utf8' : 'base64', content: utf8 ? text : b64, bytes: bytes.length };
    };
    const changes: Change[] = [];
    for (const path of changed) changes.push({ path, before: await content(old.get(path)), after: await content(next.get(path)) });
    // commitDetails (added, then removed) is page text for the listed ids, bounded by SYNC_LIMITS.commits per side.
    return { beforeTree: oldTree.sha, afterTree: newTree.sha, addedCommits: forward.commits, removedCommits: reverse.commits, commitDetails: [...forward.details, ...reverse.details], fastForward: forward.behind === 0, changes };
  }

  async function prepare(fields: OperationFields, api: Api, guard: Guard) {
    const evidence = await state(fields, api, guard), comparison = await preview(evidence, fields, api, guard);
    if (!isDeepStrictEqual(evidence, await state(fields, api, guard))) stale();
    const result = { intent: structuredClone(fields), evidence, comparison };
    if (Buffer.byteLength(JSON.stringify(result)) > SYNC_LIMITS.evidenceBytes) fail('review evidence exceeds 3 MiB');
    return result;
  }
  async function snapshot(fields: OperationFields, beforeRead: Guard = async () => {}): Promise<Record<string, any>> {
    const pinned = structuredClone(fields); validateRepoSync(pinned);
    const guard = async () => { await beforeRead(); if (!isDeepStrictEqual(fields, pinned)) stale(); };
    return withCredential(async api => ({ repoSync: await prepare(pinned, api, guard) }), guard);
  }
  function enrich(r: GateRequest): void {
    const op = r.operation!, saved = op.snapshot.repoSync;
    if (!saved) {
      delete op.steps;
      r.prepareErrors = ['Refresh GitHub state and review the exact repository sync comparison before approving.'];
      return;
    }
    if (!isDeepStrictEqual(saved.intent, op.draft)) fail('refresh required');
    // Enrichment during execution/persistence must not erase a trusted checkpoint.
    if (r.status !== 'pending' && op.steps !== undefined) return;
    op.steps = saved.evidence.sourceRef.sha === saved.evidence.destinationRef.sha ? [] : [{ label: 'Sync reviewed branch with an exact lease', status: 'waiting' }];
    r.prepareErrors = [];
  }
  async function execute(r: GateRequest, save: (message: string) => Promise<void> = async () => {}, beforeWrite: Guard = async () => {}, beforeRead: Guard = beforeWrite): Promise<string> {
    if (r.type !== 'repo.sync' || r.status !== 'approved' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) fail('requires normal human approval');
    // Store may change only audit fields. All identity/intent fields and the
    // executor-owned progress/result are private copies, never callback authority.
    const capture = () => {
      const { updatedAt, log, result, operation, ...identity } = r;
      const { steps, ...intent } = operation ?? ({} as NonNullable<GateRequest['operation']>);
      return { ...identity, operation: intent };
    };
    const pinned = structuredClone(capture()), saved = pinned.operation.snapshot!.repoSync;
    const progress = structuredClone(r.operation!.steps ?? []);
    let result = structuredClone(r.result), corrupted = false, dispatched = false;
    const fields = structuredClone(pinned.operation.draft!); validateRepoSync(fields);
    if (!saved || pinned.operation.target !== '' || !isDeepStrictEqual(saved.intent, fields) || pinned.operation.revision !== hash(pinned.operation.snapshot)) fail('invalid saved approval evidence');
    const writes = saved.evidence.sourceRef.sha !== saved.evidence.destinationRef.sha;
    if (attempted.has(r.id) || !r.operation?.steps || progress.length !== (writes ? 1 : 0) || progress.some(s => s.status !== 'waiting')) fail('attempted sync cannot be replayed; inspect GitHub before a new request');
    if (result != null || progress.some(s => s.url !== undefined || s.error !== undefined)) fail('unexpected prior sync results; refresh and review again');
    const outcome = () => progress[0]?.status === 'done' ? 'Sync was confirmed; local completion failed.'
      : !writes && result != null ? 'Branches were confirmed equal; no write was needed; local completion failed.'
      : dispatched ? 'Outcome may be uncertain. Inspect GitHub; no automatic replay or recovery.' : 'Dispatch blocked. Save and review a new request.';
    const assertPinned = () => {
      if (!isDeepStrictEqual(capture(), pinned) || !isDeepStrictEqual(r.operation?.steps, progress) || !isDeepStrictEqual(r.result, result)) {
        corrupted = true;
        if (progress[0] && progress[0].status !== 'done') {
          progress[0].status = 'failed'; progress[0].error = outcome();
        }
        restore(r, { ...pinned, operation: { ...pinned.operation, steps: progress }, result } as Omit<GateRequest, 'updatedAt' | 'log'>);
      }
      if (corrupted) throw new RepoSyncApprovalChangedError(outcome());
    };
    const callback = async (fn: Guard) => {
      assertPinned();
      try { await fn(); } finally { assertPinned(); }
    };
    const guard = () => callback(beforeRead);
    const writeGuard = () => callback(beforeWrite);
    const checkpoint = async (status: 'running' | 'done' | 'failed', message: string, error?: string) => {
      assertPinned();
      progress[0].status = status;
      if (error) progress[0].error = error;
      r.operation!.steps = structuredClone(progress);
      await callback(() => save(message));
    };
    // Reserve this execution before any callback/credential await. Persisted progress
    // remains the restart barrier once a dispatch is possible.
    attempted.add(pinned.id);
    try {
      const url = await withCredential(async api => {
        assertPinned();
        if (!isDeepStrictEqual(saved, await prepare(fields, api, guard))) stale();
        assertPinned();
        const url = `https://github.com/${fields.destination}/tree/${encodeURIComponent(saved.evidence.sourceRef.ref.slice('refs/heads/'.length))}`;
        const retainResult = () => {
          result = { url, edited: !isDeepStrictEqual(pinned.operation.original, pinned.operation.draft) };
          r.result = structuredClone(result);
        };
        if (!writes) { retainResult(); return url; }
        try {
          const response = await api('graphql', 'POST', { query: SYNC_MUTATION, variables: { input: {
            repositoryId: saved.evidence.destination.node_id, clientMutationId: pinned.id,
            refUpdates: [{ name: saved.evidence.destinationRef.ref, beforeOid: saved.evidence.destinationRef.sha, afterOid: saved.evidence.sourceRef.sha, force: fields.force === true }],
          } } }, async () => {
            if (dispatched) fail('already attempted');
            await guard(); await writeGuard();
            if (!isDeepStrictEqual(saved.evidence, await state(fields, api, guard))) stale();
            await checkpoint('running', 'Attempting exact-lease sync; inspect GitHub if confirmation is interrupted');
            await writeGuard();
            if (dispatched) fail('already attempted');
            dispatched = true;
          });
          assertPinned();
          if (!dispatched || response?.errors || response?.data?.updateRefs?.clientMutationId !== pinned.id) fail('GitHub did not confirm the conditional update');
          const expected: State = structuredClone(saved.evidence); expected.destinationRef.sha = expected.sourceRef.sha;
          if (!isDeepStrictEqual(expected, await state(fields, api, guard))) fail('post-write identities or refs were not confirmed');
          retainResult();
          await checkpoint('done', 'Confirmed exact-lease repository sync');
          return url;
        } catch (error) {
          // Do not persist a changed identity, original intent or tampered progress.
          assertPinned();
          // A failed terminal save must retain the already confirmed write evidence.
          if (progress[0].status !== 'done') {
            const message = dispatched ? 'Outcome may be uncertain. Inspect GitHub; no automatic replay or recovery.' : 'Dispatch blocked. Save and review a new request.';
            await checkpoint('failed', message, message);
          }
          throw error;
        }
      }, guard);
      assertPinned();
      if (url !== result?.url) fail('credential scope did not return the confirmed sync result');
      return url;
    } catch (error) {
      // Credential/read callbacks can throw after changing the request too.
      assertPinned();
      throw error;
    }
  }

  return { snapshot, enrich, execute };
}
export const { snapshot, enrich, execute } = createRepoSync();
