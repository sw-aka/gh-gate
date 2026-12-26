import { isDeepStrictEqual as equal } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import type { OperationFields } from '../shared/operations.ts';
import { validateOperation } from '../shared/operations.ts';
import { deleteTagName, type DeleteSnapshot, type DeleteReview } from '../shared/release-delete.ts';
import type { RecoveryItem } from '../shared/recovery.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { StaleStateError } from '../shared/verification.ts';
import * as github from './github.ts';
import * as identity from './github-identity.ts';
const enc = encodeURIComponent, oid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
const stale = (message: string): never => { throw new StaleStateError(message); };
type Constraint = NonNullable<DeleteReview['constraint']>;

export function createReleaseDeletes(withCredential = github.withReleaseDeleteCredential) {
  /** Fully bounded, fixed-route evidence; absence requires readable lists and current push permission. */
  async function observe(repo: string, tag: string, beforeRead: () => Promise<void>, api: typeof github.api, expectedId?: number): Promise<any> {
    deleteTagName(tag);
    const root = `repos/${repo}`, started = Date.now(); let evidenceBytes = 0;
    const checkpoint = async () => { await beforeRead(); if (Date.now() - started > 120_000) throw new Error('release deletion evidence exceeded 120 seconds'); };
    const read = async (path: string) => {
      await checkpoint(); const value = await api(path, 'GET', undefined, checkpoint);
      await checkpoint();
      evidenceBytes += Buffer.byteLength(JSON.stringify(value) ?? 'null');
      if (evidenceBytes > 8 * 1024 * 1024) throw new Error('release deletion evidence exceeds 8 MiB');
      return value;
    };
    const optional = async (path: string) => { try { return await read(path); } catch (e) { if (httpStatus(e) === 404) return null; throw e; } };
    const pages = async (path: string) => {
      const all: any[] = [];
      for (let page = 1; page <= 30; page++) {
        const values = await read(`${path}?per_page=100&page=${page}`);
        if (!Array.isArray(values) || values.length > 100) throw new Error('malformed deletion evidence pagination');
        all.push(...values); if (values.length < 100) return all;
      }
      throw new Error('incomplete deletion evidence pagination (30 pages)');
    };
    const account = async () => {
      const actor = await read('user'); identity.positiveId(actor?.id);
      if (typeof actor.login !== 'string' || !actor.login) throw new Error('invalid acting account');
      const repository = await read(root); identity.repositoryIdentity(repository, repo);
      if (repository.permissions?.push !== true) throw new Error('current repository write permission is unavailable; absence cannot be trusted');
      return { actor: { id: actor.id, login: actor.login }, repository: { id: repository.id, node_id: repository.node_id ?? null, full_name: repository.full_name.toLowerCase(), push: true } };
    };
    const releaseEvidence = (r: any) => {
      identity.releaseIdentity(r, repo, tag);
      if (r.immutable !== false) throw new Error('immutable or unknown release immutability blocks deletion');
      if (typeof r.draft !== 'boolean' || typeof r.prerelease !== 'boolean' || !Object.hasOwn(r, 'name') || !(r.name === null || typeof r.name === 'string') || !Object.hasOwn(r, 'body') || !(r.body === null || typeof r.body === 'string') || typeof r.target_commitish !== 'string' || typeof r.html_url !== 'string' || !(r.published_at === null || typeof r.published_at === 'string')) throw new Error('incomplete release deletion metadata');
      return Object.fromEntries(['id', 'tag_name', 'name', 'body', 'draft', 'immutable', 'prerelease', 'html_url', 'published_at', 'target_commitish'].map(k => [k, r[k]]));
    };
    const assetEvidence = (assets: any) => {
      if (!Array.isArray(assets)) throw new Error('invalid release asset array');
      const assetIds = new Set(), names = new Set();
      return assets.map(a => {
        identity.assetIdentity(a, repo);
        if (!Object.hasOwn(a, 'label') || !(a.label === null || typeof a.label === 'string') || typeof a.name !== 'string' || !a.name || !Number.isSafeInteger(a.size) || a.size < 0 || a.state !== 'uploaded' || typeof a.updated_at !== 'string' || !Number.isFinite(Date.parse(a.updated_at)) || (a.digest != null && !/^sha256:[0-9a-f]{64}$/.test(a.digest)) || assetIds.has(a.id) || names.has(a.name)) throw new Error('invalid or ambiguous release asset manifest');
        assetIds.add(a.id); names.add(a.name);
        return { id: a.id, name: a.name, label: a.label, size: a.size, digest: a.digest ?? null, updated_at: a.updated_at };
      }).sort((a, b) => a.id - b.id);
    };
    const initial = await account();
    const releases = await pages(`${root}/releases`);
    const ids = new Set<number>();
    for (const r of releases) {
      if (typeof r?.tag_name !== 'string') throw new Error('invalid release list evidence');
      identity.releaseIdentity(r, repo, r.tag_name);
      if (ids.has(r.id)) throw new Error('duplicate release list identity'); ids.add(r.id);
    }
    const matches = releases.filter(r => r.tag_name === tag);
    if (matches.length > 1) throw new Error('ambiguous/shared release tag; resolve duplicate releases before deletion');
    if (expectedId !== undefined && matches.some(r => r.id !== expectedId)) stale('a recreated release uses the original tag; never retarget recovery');
    const selected = expectedId === undefined ? matches[0]?.id : expectedId;
    const rawRelease = selected === undefined ? null : await optional(`${root}/releases/${selected}`);
    if (!!rawRelease !== !!matches.length || (rawRelease && rawRelease.id !== selected)) throw new Error('release ID/list absence is inconsistent or inaccessible');
    const release = rawRelease ? releaseEvidence(rawRelease) : null;
    if (release && !equal(release, releaseEvidence(matches[0]))) stale('release changed during listing');
    const assets = release ? await pages(`${root}/releases/${release.id}/assets`) : [];
    const manifest = assetEvidence(assets), byId = new Map(manifest.map(a => [a.id, a]));
    const reconcileAssets = (r: any) => {
      // Embedded arrays are evidence, not a complete inventory. Every entry
      // must agree with the independently paginated manifest, even on the last GET.
      for (const asset of assetEvidence(r.assets)) {
        if (!equal(asset, byId.get(asset.id))) stale('embedded release assets disagree with complete asset manifest');
      }
    };
    if (release) { reconcileAssets(matches[0]); reconcileAssets(rawRelease); }
    const ref = await optional(`${root}/git/ref/tags/${enc(tag)}`);
    let tagEvidence: DeleteSnapshot['tag'] = null;
    if (ref) {
      if (ref.ref !== `refs/tags/${tag}` || !oid(ref.object?.sha) || !['commit', 'tag'].includes(ref.object?.type)) throw new Error('invalid exact tag object');
      let object = ref.object; const seen = new Set();
      for (let depth = 0; object.type === 'tag'; depth++) {
        if (depth === 8 || seen.has(object.sha)) throw new Error('annotated tag peeling exceeds safe bound'); seen.add(object.sha);
        const annotated = await read(`${root}/git/tags/${object.sha}`);
        if (annotated.sha !== object.sha || !oid(annotated.object?.sha) || !['tag', 'commit'].includes(annotated.object?.type)) throw new Error('invalid annotated tag object');
        object = annotated.object;
      }
      const commit = await read(`${root}/git/commits/${object.sha}`);
      if (commit.sha !== object.sha) throw new Error('tag does not peel to the expected commit');
      tagEvidence = { type: ref.object.type, sha: ref.object.sha, commit: object.sha };
    } else {
      // 404 alone is insufficient: the readable exact-prefix list must also lack this ref.
      // Matching refs returns one array; unlike release/assets lists it has no pagination.
      const refs = await read(`${root}/git/matching-refs/tags/${enc(tag)}`);
      if (!Array.isArray(refs) || refs.length > 3000) throw new Error('invalid matching tag evidence (maximum 3000 refs)');
      const refsSeen = new Set();
      for (const entry of refs) {
        if (typeof entry?.ref !== 'string' || !entry.ref.startsWith(`refs/tags/${tag}`) || !oid(entry.object?.sha) || !['commit', 'tag', 'tree', 'blob'].includes(entry.object?.type) || refsSeen.has(entry.ref)) throw new Error('invalid matching tag evidence');
        const name = entry.ref.slice('refs/tags/'.length);
        if (/[\x00-\x20\x7f~^:?*[\\]/.test(name) || name.includes('..') || name.includes('@{') || name.endsWith('.') || name.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) throw new Error('invalid matching tag evidence');
        refsSeen.add(entry.ref);
      }
      if (refsSeen.has(`refs/tags/${tag}`)) throw new Error('tag absence is inconsistent or inaccessible');
    }
    if (release) {
      const finalRelease = await read(`${root}/releases/${release.id}`);
      if (!equal(release, releaseEvidence(finalRelease))) stale('release changed during evidence collection');
      reconcileAssets(finalRelease);
    }
    if (!equal(initial, await account())) stale('repository/account identity changed during evidence collection');
    return { ...initial, release, assets: manifest, tag: tagEvidence };
  }
  async function snapshot(_type: string, repo: string, tag: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}, api?: typeof github.api): Promise<DeleteSnapshot> {
    validateOperation('release.delete', tag, fields); deleteTagName(tag);
    if (!api) return withCredential(api => snapshot(_type, repo, tag, fields, beforeRead, api), beforeRead);
    const live = await observe(repo, tag, beforeRead, api);
    if (!live.release) throw new Error('release is absent or inaccessible');
    if (fields['cleanup-tag'] === true && !live.tag) throw new Error('cleanup-tag requires an existing remote tag; release was not deleted. Disable cleanup for release-only deletion.');
    return live;
  }
  async function remaining(r: GateRequest, api: typeof github.api, beforeRead: () => Promise<void>, expected: DeleteSnapshot) {
    const live = await observe(r.repo, r.operation!.target, beforeRead, api, expected.release.id);
    if (live.release || !equal(live.repository, expected.repository) || !equal(live.actor, expected.actor) || !equal(live.tag, expected.tag)) stale('remaining tag or repository/account changed; original release must be absent and original tag unchanged');
    return live;
  }
  async function prepare(r: GateRequest, beforeRead: () => Promise<void>) {
    const op = r.operation!, review = op.releaseDelete!;
    if (review.progress.length) throw new Error('attempted deletion cannot be prepared again');
    return withCredential(async api => {
      let live: DeleteSnapshot;
      if (review.constraint?.mode === 'tag') { await remaining(r, api, beforeRead, review.constraint.snapshot); live = structuredClone(review.constraint.snapshot); }
      else live = await snapshot(r.type, r.repo, op.target, op.draft, beforeRead, api);
      if (review.constraint && !equal(live, review.constraint.snapshot)) stale('recovery cannot change original deletion identities or evidence');
      review.prepared = true;
      op.steps = [ ...(review.constraint?.mode === 'tag' ? [] : [{ label: `Delete release ${live.release.id} and all ${live.assets.length} assets (irreversible)`, status: 'waiting' as const }]),
        ...(op.draft['cleanup-tag'] === true ? [{ label: `Delete remote tag ${op.target} at ${live.tag!.sha}`, status: 'waiting' as const }] : []) ];
      return live;
    }, beforeRead);
  }
  function reviewed(r: GateRequest) {
    const op = r.operation!, review = op.releaseDelete;
    if (!review?.prepared || review.progress.length || review.successor) throw new Error('deletion requires a fresh unattempted prepared review; never replay');
    validateOperation('release.delete', op.target, op.draft); deleteTagName(op.target);
    if (review.constraint && (!equal(op.snapshot, review.constraint.snapshot) || (review.constraint.mode === 'tag' && op.draft['cleanup-tag'] !== true))) throw new Error('deletion recovery constraint changed');
  }
  async function ensureCurrent(r: GateRequest, beforeRead: () => Promise<void> = async () => {}) {
    reviewed(r);
    return withCredential(async api => {
      if (r.operation!.releaseDelete!.constraint?.mode === 'tag') { await remaining(r, api, beforeRead, r.operation!.snapshot as DeleteSnapshot); return; }
      if (!equal(await snapshot(r.type, r.repo, r.operation!.target, r.operation!.draft, beforeRead, api), r.operation!.snapshot)) stale('release/assets/tag or repository/account changed since review');
    }, beforeRead);
  }
  async function execute(r: GateRequest, save: (message: string) => Promise<void>, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void>) {
    reviewed(r);
    const op = r.operation!, review = op.releaseDelete!, expected = structuredClone(op.snapshot) as DeleteSnapshot;
    const kinds: ('release' | 'tag')[] = [...(review.constraint?.mode === 'tag' ? [] : ['release'] as const), ...(op.draft['cleanup-tag'] === true ? ['tag'] as const : [])];
    return withCredential(async (api, remove) => {
      for (let i = 0; i < kinds.length; i++) {
        const kind = kinds[i], step = op.steps![i];
        const current = async () => {
          if (kind === 'tag') await remaining(r, api, beforeRead, expected);
          else if (!equal(await snapshot(r.type, r.repo, op.target, op.draft, beforeRead, api), expected)) stale('release/assets/tag or repository/account changed since review');
        };
        await beforeWrite(); await current(); await beforeWrite();
        const progress = { kind, state: 'attempted' as 'attempted' | 'confirmed' }; review.progress.push(progress); step.status = 'running';
        await save(`attempting ${kind} deletion; never replay an uncertain write`);
        try {
          await remove(`repos/${r.repo}/${kind === 'release' ? `releases/${expected.release.id}` : `git/refs/tags/${enc(op.target)}`}`, async () => { await beforeWrite(); await current(); await beforeWrite(); });
          progress.state = 'confirmed'; step.status = 'done';
          await save(`confirmed ${kind} deletion (irreversible)`);
        } catch (error) {
          // A failed confirmation checkpoint must not manufacture durable confirmation later.
          progress.state = 'attempted'; step.status = 'failed';
          step.error = `${kind} deletion is uncertain or was not durably confirmed. Stop; no replay or rollback. ${(error as Error).message}`;
          throw new Error(step.error);
        }
      }
      const url = `https://github.com/${r.repo}/releases`;
      r.result = { url, edited: false, releaseDelete: { repository: r.repo, tag: op.target, releaseId: expected.release.id, cleanup: op.draft['cleanup-tag'] === true, tagOID: expected.tag?.sha ?? null, remoteComplete: true } };
      return url;
    }, beforeRead).catch(error => {
      const loss = review.constraint?.mode === 'tag' || review.progress.some(p => p.kind === 'release' && p.state === 'confirmed');
      throw new Error(`${(error as Error).message}${loss ? ' Release and its assets were already deleted. Remaining tag work requires inspection and fresh approval.' : ''} No automatic retry or rollback.`);
    });
  }
  async function inspect(r: GateRequest, beforeRead: () => Promise<void>) {
    const op = r.operation!, expected = op.snapshot as DeleteSnapshot, review = op.releaseDelete;
    const items: RecoveryItem[] = [];
    const item = (key: string, state: RecoveryItem['state'], detail: string) => items.push({ key, title: key === 'release' ? 'Original release and assets' : 'Original remote tag', state, detail });
    if (!review?.prepared || !expected.release) { item('release', 'blocked', 'No complete original deletion evidence.'); return { items }; }
    return withCredential(async api => {
      let live;
      try { live = await observe(r.repo, op.target, beforeRead, api, expected.release.id); }
      catch (e) { item('release', 'blocked', (e as Error).message); return { items }; }
      if (!equal(live.repository, expected.repository) || !equal(live.actor, expected.actor)) { item('release', 'blocked', 'Repository or account identity/permission changed.'); return { items }; }
      const state = (kind: 'release' | 'tag') => review.progress.find(p => p.kind === kind)?.state;
      const releaseConfirmed = state('release') === 'confirmed' || review.constraint?.mode === 'tag';
      if (live.release) {
        if (releaseConfirmed) item('release', 'blocked', 'Confirmed-deleted release is visible again; never replay.');
        else if (state('release') === 'attempted') item('release', 'uncertain', 'An attempted deletion has no durable acknowledgement; it may still complete.');
        else if (!equal(live, expected)) item('release', 'blocked', 'Original release, complete assets or tag changed.');
        else item('release', 'remaining', 'Original unchanged release was never dispatched.');
      } else item('release', releaseConfirmed ? 'complete' : 'uncertain', releaseConfirmed ? 'Confirmed original release deletion and current readable absence.' : 'Absence without durable acknowledgement cannot resolve an uncertain attempt.');
      if (op.draft['cleanup-tag'] === true) {
        if (state('tag') === 'attempted') item('tag', 'uncertain', 'Tag deletion has no durable acknowledgement; never replay.');
        else if (state('tag') === 'confirmed') item('tag', live.tag ? 'blocked' : 'complete', live.tag ? 'A tag exists after confirmed deletion; never retarget it.' : 'Confirmed tag deletion and current readable absence.');
        else if (!equal(live.tag, expected.tag)) item('tag', 'blocked', 'Original tag moved, disappeared or was recreated; never retarget.');
        else item('tag', 'remaining', 'Original exact tag is unchanged and its deletion was never dispatched.');
      }
      const safe = items.every(i => i.state === 'complete' || i.state === 'remaining');
      const constraint: Constraint | undefined = safe && items.some(i => i.state === 'remaining') ? { snapshot: structuredClone(expected), mode: live.release ? 'release' : 'tag' } : undefined;
      return { items, live, constraint };
    }, beforeRead);
  }
  return { snapshot, prepare, ensureCurrent, execute, inspect };
}
export const { snapshot, prepare, ensureCurrent, execute, inspect } = createReleaseDeletes();
