import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { GateRequest } from '../shared/types.ts';
import type { OperationFields } from '../shared/operations.ts';
import { forkBody, forkDestination, validateRepoFork, type ForkProgress } from '../shared/repo-fork.ts';
import { isRepoOwner } from '../shared/repo-create.ts';
import { isSafeBranch, SHA_RE } from '../shared/validate.ts';
import { httpStatus } from '../shared/github-errors.ts';
import * as identity from './github-identity.ts';
import * as github from './github.ts';

type Guard = () => Promise<void>;
type Api = typeof github.api;
type Ref = { ref: string; type: string; sha: string };
const fail = (message: string): never => { throw new Error(`repo fork: ${message}`); };
const stale = () => fail('approval, account, namespace, source or progress changed; save fresh evidence and review again');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const node = (raw: any): string => typeof raw === 'string' && /^[\x21-\x7e]{1,256}$/.test(raw) ? raw : fail('missing node identity');
const readWith = (api: Api, guard: Guard) => async (path: string) => {
  await guard();
  try { return await api(path, 'GET', undefined, guard); } finally { await guard(); }
};
function account(raw: any, login?: string) {
  identity.positiveId(raw?.id);
  if (!isRepoOwner(raw.login) || (login && raw.login.toLowerCase() !== login.toLowerCase()) || !['User', 'Organization'].includes(raw.type)) fail('unconfirmed namespace identity');
  return { id: raw.id as number, node_id: node(raw.node_id), login: raw.login.toLowerCase() as string, type: raw.type as string };
}
function repository(raw: any, name: string) {
  identity.repositoryIdentity(raw, name); identity.apiIdentity(raw.url, name, '');
  const owner = account(raw.owner, name.split('/')[0]);
  if (typeof raw.name !== 'string' || raw.name.toLowerCase() !== name.split('/')[1] || !isSafeBranch(raw.default_branch)
    || !['public', 'private'].includes(raw.visibility) || raw.private !== (raw.visibility === 'private')
    || raw.archived !== false || raw.disabled !== false || typeof raw.fork !== 'boolean'
    || ![raw.description, raw.homepage].every(value => value === null || (typeof value === 'string' && value.length <= 8192))) fail('unsupported or incomplete repository identity/visibility/lifecycle');
  return { id: raw.id as number, node_id: node(raw.node_id), full_name: name, owner, default_branch: raw.default_branch as string,
    visibility: raw.visibility as string, private: raw.private as boolean, fork: raw.fork as boolean, description: raw.description ?? '', homepage: raw.homepage ?? '' };
}
async function refs(repo: string, read: (path: string) => Promise<any>): Promise<Ref[]> {
  const result: Ref[] = [];
  for (const kind of ['heads', 'tags']) {
    // Matching-refs is an unpaginated array. Bound complete evidence; never slice it.
    const raw = await read(`repos/${repo}/git/matching-refs/${kind}/`);
    if (!Array.isArray(raw) || raw.length > 500) fail('requires at most 500 branches and 500 tags');
    const seen = new Set<string>();
    for (const row of raw) {
      if (typeof row.ref !== 'string' || !row.ref.startsWith(`refs/${kind}/`) || !isSafeBranch(row.ref.slice(`refs/${kind}/`.length))
        || seen.has(row.ref) || !SHA_RE.test(row.object?.sha ?? '') || !(kind === 'heads' ? row.object.type === 'commit' : ['commit', 'tag'].includes(row.object.type))) fail('invalid or duplicate ref evidence');
      seen.add(row.ref);
      const suffix = row.ref.slice('refs/'.length);
      if (![suffix, suffix.split('/').map(encodeURIComponent).join('/')].some(value => {
        try { identity.apiIdentity(row.url, repo, `/git/refs/${value}`); return true; } catch { return false; }
      })) fail('ref canonical identity mismatch');
      result.push({ ref: row.ref, type: row.object.type, sha: row.object.sha });
    }
  }
  return result.sort((a, b) => a.ref.localeCompare(b.ref));
}

// Store owns audit timestamps/logs only. Never retain callback-owned references.
function state(r: GateRequest) {
  const { updatedAt, log, ...value } = r;
  return value;
}
function repair(r: GateRequest, expected: ReturnType<typeof state>) {
  for (const key of Object.keys(r)) if (key !== 'updatedAt' && key !== 'log') delete (r as any)[key];
  Object.assign(r, structuredClone(expected));
  // A repaired waiting request must not become executable in a fresh executor.
  if (r.status === 'approved') r.status = 'failed';
}

/** Cover Gate's success/error persistence after executor pinning has ended. */
export async function persistTerminal(r: GateRequest, save: () => Promise<void>): Promise<void> {
  const expected = structuredClone(state(r));
  try { await save(); } finally {
    if (!equal(state(r), expected)) {
      repair(r, expected);
      throw new Error('repo fork terminal persistence changed the request; local completion failed');
    }
  }
}

export function createRepoFork(withCredential: typeof github.withCredential = github.withCredential, pause: () => Promise<void> = () => delay(1000)) {
  const attempted = new Set<string>();
  async function evidence(fields: OperationFields, api: Api, guard: Guard) {
    const read = readWith(api, guard), actor = account(await read('user'));
    if (actor.type !== 'User') fail('requires a human account');
    const sourceName = String(fields.source), destination = forkDestination(fields);
    const raw = await read(`repos/${sourceName}`), source = repository(raw, sourceName);
    if (raw.permissions?.pull !== true || raw.allow_forking === false || (raw.allow_forking !== undefined && typeof raw.allow_forking !== 'boolean')) fail('source read/fork permission is unavailable');
    let network = { id: source.id, node_id: source.node_id };
    if (source.fork) {
      identity.positiveId(raw.source?.id);
      network = { id: raw.source.id, node_id: node(raw.source.node_id) };
    }
    const owner = account(await read(`users/${fields.owner}`), String(fields.owner));
    let role = 'owner';
    if (owner.type === 'User') {
      if (!equal(owner, actor)) fail('cannot fork into another personal account');
    } else {
      const membership = await read(`user/memberships/orgs/${owner.login}`);
      if (membership?.state !== 'active' || !['admin', 'member'].includes(membership.role) || !equal(account(membership.organization, owner.login), owner)) fail('active organization membership is required');
      role = membership.role;
    }
    // A redirect, denial or transport failure never proves name availability.
    let absent = false;
    try { await read(`repos/${destination}`); } catch (error) { if (httpStatus(error) === 404) absent = true; else throw error; }
    if (!absent) fail('destination already exists; existing forks are never adopted');
    const sourceRefs = await refs(sourceName, read);
    if (!sourceRefs.some(ref => ref.ref === `refs/heads/${source.default_branch}`)) fail('source default branch is unavailable');
    if (fields['default-branch-only'] === true && sourceRefs.some(ref => ref.ref.startsWith('refs/tags/'))) fail('default-branch-only with source tags is unsupported until GitHub tag-copy behavior can be reviewed exactly');
    const copiedRefs = fields['default-branch-only'] === true ? sourceRefs.filter(ref => ref.ref === `refs/heads/${source.default_branch}`) : sourceRefs;
    return { actor, source, network, owner, role, destination, sourceRefs, copiedRefs, allowForking: raw.allow_forking ?? null, body: forkBody(fields, owner.type === 'Organization') };
  }
  async function prepare(fields: OperationFields, api: Api, guard: Guard) {
    const saved = await evidence(fields, api, guard);
    if (!equal(saved, await evidence(fields, api, guard))) stale();
    return { intent: structuredClone(fields), evidence: saved };
  }
  async function snapshot(fields: OperationFields, beforeRead: Guard = async () => {}) {
    const pinned = structuredClone(fields); validateRepoFork(pinned);
    const assertPinned = () => { if (!equal(fields, pinned)) stale(); };
    const guard = async () => { assertPinned(); try { await beforeRead(); } finally { assertPinned(); } };
    await guard();
    try {
      return await withCredential(async api => {
        await guard(); const saved = await prepare(pinned, api, guard); await guard(); return { repoFork: saved };
      }, guard);
    } finally { assertPinned(); }
  }
  function enrich(r: GateRequest) {
    const op = r.operation!, saved = op.snapshot.repoFork;
    if (!saved) { r.prepareErrors = ['Save or refresh to review repository fork creation.']; return; }
    if (!equal(saved.intent, op.draft)) stale();
    if (!op.steps && r.status === 'pending' && !r.repoFork) op.steps = [{ label: 'Create and confirm reviewed repository fork', status: 'waiting' }];
    r.prepareErrors = [];
  }
  function approval(r: GateRequest) {
    const op = r.operation, saved = op?.snapshot.repoFork;
    const fields = structuredClone(op?.draft ?? {}); validateRepoFork(fields);
    if (r.type !== 'repo.fork' || !/^[0-9a-f]{12}$/.test(r.id) || op?.target !== '' || !saved || !equal(saved.intent, fields) || op.revision !== hash(op.snapshot)) fail('invalid saved approval evidence');
    return { fields, saved: structuredClone(saved) as Awaited<ReturnType<typeof prepare>> };
  }
  function accepted(raw: any, saved: Awaited<ReturnType<typeof prepare>>, fields: OperationFields, dispatchedAt: string) {
    const e = saved.evidence, result = repository(raw, e.destination);
    if (!equal(result.owner, e.owner) || raw.name !== fields.name || !result.fork || result.id === e.source.id || result.node_id === e.source.node_id
      || result.visibility !== e.source.visibility || result.default_branch !== e.source.default_branch
      || result.description !== e.source.description || result.homepage !== e.source.homepage) fail('returned fork identity or settings differ from approval');
    const created = Date.parse(raw.created_at);
    // Conservative same-second boundary; clock skew fails closed, never guesses ownership.
    if (!Number.isFinite(created) || created < Math.floor(Date.parse(dispatchedAt) / 1000) * 1000 || created > Date.now() + 1000) fail('returned repository may be preexisting; creation attribution is uncertain');
    return { id: result.id, node_id: result.node_id, created_at: raw.created_at as string };
  }
  async function confirm(saved: Awaited<ReturnType<typeof prepare>>, fields: OperationFields, progress: ForkProgress, api: Api, guard: Guard) {
    if (!progress.accepted) fail('no returned repository ID; cannot attribute a fork from a name or timestamp');
    const read = readWith(api, guard), e = saved.evidence;
    if (!equal(account(await read('user')), e.actor) || !equal(account(await read(`users/${fields.owner}`), String(fields.owner)), e.owner)) stale();
    const liveSource = await read(`repos/${fields.source}`);
    if (!equal(repository(liveSource, String(fields.source)), e.source)) stale();
    const raw = await read(`repos/${e.destination}`);
    if (!equal(accepted(raw, saved, fields, progress.dispatchedAt), progress.accepted)) fail('returned repository ID was replaced or renamed');
    const parent = repository(raw.parent, String(fields.source));
    if (!equal(parent, e.source) || raw.source?.id !== e.network.id || raw.source?.node_id !== e.network.node_id) fail('fork parent or network does not match the reviewed source');
    if (!equal(await refs(e.destination, read), e.copiedRefs)) fail('fork refs are still pending or differ from the reviewed refs');
    const settings: Record<string, unknown> = {};
    for (const key of ['has_issues', 'has_wiki', 'has_projects', 'has_discussions', 'allow_forking']) {
      if (typeof raw[key] !== 'boolean') fail('fork default settings are not yet observable');
      settings[key] = raw[key];
    }
    return settings;
  }
  async function execute(r: GateRequest, save: (message: string) => Promise<void> = async () => {}, beforeWrite: Guard = async () => {}, beforeRead: Guard = beforeWrite): Promise<string> {
    if (r.status !== 'approved') fail('individual human approval is required; cannot replay');
    const { fields, saved } = approval(r);
    const capture = () => {
      const { result, repoFork, operation, ...identity } = state(r);
      const { steps, ...intent } = operation ?? ({} as NonNullable<GateRequest['operation']>);
      return { ...identity, operation: intent };
    };
    const pinned = structuredClone(capture());
    let progress = structuredClone(r.repoFork), steps = structuredClone(r.operation!.steps), result = structuredClone(r.result), corrupted = false;
    const assertPinned = () => {
      if (!equal(capture(), pinned) || !equal(r.repoFork, progress) || !equal(r.operation?.steps, steps) || !equal(r.result, result)) {
        corrupted = true;
        repair(r, { ...structuredClone(pinned), operation: { ...structuredClone(pinned.operation), steps: structuredClone(steps) },
          repoFork: structuredClone(progress), result: structuredClone(result) } as ReturnType<typeof state>);
      }
      if (corrupted) stale();
    };
    if (r.automaticApproval || progress || attempted.has(r.id) || steps?.length !== 1 || steps[0].status !== 'waiting') fail('fork cannot replay an attempted creation; individual human approval is required');
    if (result != null || steps![0].url !== undefined || steps![0].error !== undefined) fail('unexpected prior results; refresh and review again');
    const callback = async <T>(fn: () => Promise<T>): Promise<T> => {
      assertPinned();
      try { return await fn(); } finally { assertPinned(); }
    };
    const guard = () => callback(beforeRead);
    const writeGuard = () => callback(beforeWrite);
    const checkpoint = async (message: string) => {
      r.repoFork = structuredClone(progress); r.operation!.steps = structuredClone(steps); r.result = structuredClone(result);
      await callback(() => save(message));
    };
    attempted.add(r.id); // Reserve synchronously, including concurrent execute calls.
    try {
      await guard();
      const url = await callback(() => withCredential(async api => {
        await guard();
        if (!equal(saved, await prepare(fields, api, guard))) stale();
        let sent = false;
        const raw = await api(`repos/${fields.source}/forks`, 'POST', saved.evidence.body, async () => {
          assertPinned(); if (sent) fail('POST cannot replay');
          await writeGuard();
          if (!equal(saved.evidence, await evidence(fields, api, guard))) stale();
          assertPinned(); progress = { dispatchedAt: new Date().toISOString() }; steps![0].status = 'running';
          await checkpoint('Fork dispatch intent saved; confirmation may be asynchronous');
          await writeGuard(); assertPinned(); sent = true;
        });
        assertPinned(); if (!sent || !progress) fail('transport omitted dispatch guard');
        progress!.accepted = accepted(raw, saved, fields, progress!.dispatchedAt);
        await checkpoint('GitHub returned a fork identity; checking readiness without replay');
        let failure: unknown;
        for (let attempt = 0; attempt < 5; attempt++) {
          assertPinned();
          try { const settings = await confirm(saved, fields, progress!, api, guard); assertPinned(); progress!.settings = settings; failure = undefined; break; }
          catch (error) { assertPinned(); failure = error; }
          if (attempt < 4) { await callback(pause); await guard(); }
        }
        if (failure) throw failure;
        result = { url: `https://github.com/${saved.evidence.destination}`, edited: !equal(pinned.operation.original, pinned.operation.draft) };
        steps![0].status = 'done'; await checkpoint('Confirmed returned fork ID and exact reviewed refs');
        return `https://github.com/${saved.evidence.destination}`;
      }, guard));
      if (url !== result?.url || steps![0].status !== 'done') fail('credential scope returned an unconfirmed result');
      return url;
    } catch (error) {
      assertPinned();
      // Local save/credential failures cannot undo confirmed GitHub progress.
      if (progress && steps![0].status !== 'done') {
        steps![0].status = 'failed'; steps![0].error = 'Fork not confirmed; it may still complete. Inspect read-only recovery. Never replay the POST.';
        await checkpoint('Fork confirmation stopped; inspect GitHub before any new request');
      }
      throw error;
    }
  }
  /** Later reconciliation never sends a write and never creates a recovery candidate. */
  async function inspect(r: GateRequest, beforeRead: Guard = async () => {}) {
    const { fields, saved } = approval(r), progress = structuredClone(r.repoFork), pinned = structuredClone(r);
    const guard = async () => { if (!equal(r, pinned)) stale(); await beforeRead(); if (!equal(r, pinned)) stale(); };
    if (!progress?.accepted) return { complete: false, detail: 'No returned repository ID was retained. Any fork at this name cannot be attributed to this request. Do not retry the POST.', evidence: null };
    await guard();
    try {
      const result = await withCredential(async api => {
        const settings = await confirm(saved, fields, progress, api, guard); await guard();
        return { complete: true, detail: 'The exact returned fork ID, source network and reviewed refs are confirmed. No write is needed.', evidence: { accepted: progress.accepted, settings } };
      }, guard);
      await guard(); return result;
    } catch { await guard(); return { complete: false, detail: 'Fork is pending, changed or inaccessible. Nothing will be replayed; inspect again later or check GitHub.', evidence: null }; }
  }
  return { snapshot, enrich, execute, inspect };
}
export const { snapshot, enrich, execute, inspect } = createRepoFork();
