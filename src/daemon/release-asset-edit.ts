// Fixed metadata-only PATCH. No bytes, uploads, deletion, redirect fallback or retry.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import type { OperationFields } from '../shared/operations.ts';
import { isReleaseAssetEdit, validateReleaseAssetEdit, validateReleaseAssetName } from '../shared/release-asset-edit.ts';
import { REPO_RE, isSafeBranch } from '../shared/validate.ts';
import { apiIdentity, positiveId, repositoryIdentity, releaseIdentity, assetIdentity } from './github-identity.ts';
import * as github from './github.ts';

export type ReleaseAssetEditApi = (path: string, method?: string, data?: unknown, beforeWrite?: () => Promise<void>) => Promise<any>;
export const RELEASE_ASSET_SCAN_LIMITS = Object.freeze({ pages: 30, pageSize: 100, pageBytes: 2 * 1024 * 1024, scanBytes: 8 * 1024 * 1024, evidenceBytes: 4 * 1024 * 1024 });
export interface ReleaseAssetEditTarget { id: number; node_id: string; url: string; releaseId: number; releaseNodeId: string; tag: string; repositoryId: number; repositoryNodeId: string; repository: string }

function immutable<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (v: any) => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } };
  freeze(copy); return copy;
}
/** The pinned asset existed before dispatch; this association never claims success. */
export class ReleaseAssetEditWriteError extends Error {
  readonly code = 'RELEASE_ASSET_EDIT_WRITE_UNCERTAIN';
  readonly dispatched = true;
  readonly retryable = false;
  readonly observedTarget: ReleaseAssetEditTarget;
  constructor(target: ReleaseAssetEditTarget) {
    super('release asset metadata was not confirmed; inspect the retained asset before a new approval (no automatic retry)');
    this.name = 'ReleaseAssetEditWriteError'; this.observedTarget = immutable(target);
  }
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > max) throw new Error('invalid release asset metadata text');
  return value;
}
function node(value: unknown): string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value)) throw new Error('invalid release asset node identity');
  return value;
}
function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value.replace('Z', '.000Z')) throw new Error('invalid release asset timestamp');
  return value;
}
function web(value: unknown, repo: string, suffixes: string[]): string {
  if (typeof value !== 'string' || !suffixes.some(suffix => {
    const expected = `https://github.com/${repo}${suffix}`;
    return value.slice(0, `https://github.com/${repo}`.length).toLowerCase() === `https://github.com/${repo}` && value.slice(`https://github.com/${repo}`.length) === suffix && new URL(expected).href === expected;
  })) throw new Error('invalid release asset canonical web identity');
  return value;
}
function repository(raw: any, repo: string) {
  repositoryIdentity(raw, repo); apiIdentity(raw.url, repo, ''); web(raw.html_url, repo, ['']);
  if (raw.archived !== false || raw.disabled !== false) throw new Error('repository must be active for release asset edits');
  return { id: raw.id as number, node_id: node(raw.node_id), full_name: repo, url: `https://api.github.com/repos/${repo}`, html_url: `https://github.com/${repo}`, archived: false, disabled: false };
}
function release(raw: any, repo: string, tag: string) {
  releaseIdentity(raw, repo, tag);
  if (raw.immutable !== false) throw new Error('immutable or unknown release immutability blocks asset metadata edits');
  if (typeof raw.draft !== 'boolean' || typeof raw.prerelease !== 'boolean') throw new Error('invalid release metadata state');
  return { id: raw.id as number, node_id: node(raw.node_id), url: `https://api.github.com/repos/${repo}/releases/${raw.id}`,
    // Draft release web links may use an untagged-* slug. releaseIdentity
    // validates the canonical repository URL; tag_name and the numeric API ID
    // bind the actual target, independently of that display/navigation slug.
    html_url: text(raw.html_url, 4096),
    tag_name: tag, name: raw.name === null ? null : text(raw.name, 4096), body: raw.body === null ? null : text(raw.body, 65536),
    target_commitish: text(raw.target_commitish, 1024), draft: raw.draft, prerelease: raw.prerelease, immutable: false,
    created_at: timestamp(raw.created_at), published_at: raw.published_at === null ? null : timestamp(raw.published_at) };
}
function asset(raw: any, repo: string, selectedRelease: ReturnType<typeof release>) {
  assetIdentity(raw, repo); validateReleaseAssetName(raw.name);
  if (!Number.isSafeInteger(raw.size) || raw.size < 0 || raw.state !== 'uploaded') throw new Error('invalid release asset binary identity or upload state');
  const digest = raw.digest == null ? null : text(raw.digest, 256);
  if (digest !== null && !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error('unsupported release asset digest');
  const name = raw.name as string, tag = selectedRelease.tag_name;
  const downloadPaths = [`/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`, `/releases/download/${tag.split('/').map(encodeURIComponent).join('/')}/${encodeURIComponent(name)}`];
  // A draft's download URL may use its server-selected untagged-* web slug.
  // Derive this additional path only from the canonical release already joined
  // by exact tag, numeric ID and node ID across complete-list/direct reads.
  // Never infer a release association from the asset's download URL itself.
  if (selectedRelease.draft) {
    const releasePath = new URL(selectedRelease.html_url).pathname.slice(`/${repo}`.length);
    const slug = /^\/releases\/tag\/(untagged-[0-9a-f]{1,128})$/.exec(releasePath)?.[1];
    if (slug) downloadPaths.push(`/releases/download/${slug}/${encodeURIComponent(name)}`);
  }
  return { id: raw.id as number, node_id: node(raw.node_id), url: `https://api.github.com/repos/${repo}/releases/assets/${raw.id}`, name,
    label: raw.label === null ? null : text(raw.label, 1024), size: raw.size as number, digest,
    content_type: text(raw.content_type, 256), state: 'uploaded', created_at: timestamp(raw.created_at), updated_at: timestamp(raw.updated_at),
    browser_download_url: web(raw.browser_download_url, repo, downloadPaths) };
}
type Evidence = { releaseAssetEdit: { kind: 'release-asset-edit'; repository: ReturnType<typeof repository>; release: ReturnType<typeof release>; asset: ReturnType<typeof asset>; assets: ReturnType<typeof asset>[] } };
function validate(type: string, repo: string, tag: string, fields: OperationFields) {
  if (!isReleaseAssetEdit(type)) throw new Error('unsupported release asset metadata operation');
  validateReleaseAssetEdit(type, fields);
  if (typeof repo !== 'string' || repo.length > 256 || !REPO_RE.test(repo) || typeof tag !== 'string' || !isSafeBranch(tag)) throw new Error('invalid release asset repository or release tag');
}

/** Internal test seam. API must invoke its callback after credentials and before send. */
export function createReleaseAssetEdits({ api }: { api: ReleaseAssetEditApi }) {
  const attempted = new Set<string>();
  const guardedRead = async (path: string, guard: () => Promise<void>) => {
    await guard();
    let result: any;
    try { result = await api(path, 'GET', undefined, guard); }
    catch { throw new Error('release asset metadata context could not be read'); }
    await guard(); return result;
  };
  async function list(path: string, guard: () => Promise<void>) {
    const L = RELEASE_ASSET_SCAN_LIMITS, values: any[] = [];
    let bytes = 0;
    for (let page = 1; page <= L.pages; page++) {
      const batch = await guardedRead(`${path}?per_page=${L.pageSize}&page=${page}`, guard);
      const size = Buffer.byteLength(JSON.stringify(batch) ?? ''); bytes += size;
      if (!Array.isArray(batch) || batch.length > L.pageSize || size > L.pageBytes || bytes > L.scanBytes) throw new Error('invalid or oversized complete release asset metadata list');
      values.push(...batch);
      if (batch.length < L.pageSize) return values;
    }
    throw new Error('complete release asset metadata list exceeds pagination bound');
  }
  async function read(repo: string, tag: string, name: string, guard: () => Promise<void>): Promise<Evidence> {
    const root = `repos/${repo}`, info = repository(await guardedRead(root, guard), repo);
    const releases = await list(`${root}/releases`, guard), ids = new Set<number>(), nodes = new Set<string>();
    for (const value of releases) {
      positiveId(value?.id); const opaque = node(value.node_id); apiIdentity(value.url, repo, `/releases/${value.id}`);
      if (ids.has(value.id) || nodes.has(opaque)) throw new Error('duplicate release canonical identity');
      ids.add(value.id); nodes.add(opaque);
    }
    const matches = releases.filter(value => value.tag_name === tag);
    if (matches.length !== 1) throw new Error('release tag must identify exactly one visible release');
    const selected = release(matches[0], repo, tag);
    const exact = release(await guardedRead(`${root}/releases/${selected.id}`, guard), repo, tag);
    if (!isDeepStrictEqual(selected, exact)) throw new Error('release changed during complete lookup');
    const assets = (await list(`${root}/releases/${selected.id}/assets`, guard)).map(value => asset(value, repo, selected));
    const assetIds = new Set<number>(), assetNodes = new Set<string>(), names = new Set<string>();
    for (const value of assets) {
      if (assetIds.has(value.id) || assetNodes.has(value.node_id) || names.has(value.name)) throw new Error('duplicate release asset identity or filename');
      assetIds.add(value.id); assetNodes.add(value.node_id); names.add(value.name);
    }
    assets.sort((a, b) => a.id - b.id);
    const found = assets.find(value => value.name === name);
    if (!found) throw new Error('existing asset not found in the complete release asset list');
    const direct = asset(await guardedRead(`${root}/releases/assets/${found.id}`, guard), repo, selected);
    if (!isDeepStrictEqual(direct, found)) throw new Error('release asset changed during complete lookup');
    return { releaseAssetEdit: { kind: 'release-asset-edit', repository: info, release: selected, asset: found, assets } };
  }
  function collision(e: Evidence, fields: OperationFields) {
    const selected = e.releaseAssetEdit.asset;
    if (fields['new-name'] !== undefined && e.releaseAssetEdit.assets.some(value => value.name === fields['new-name'] && value.id !== selected.id)) throw new Error('replacement asset filename already exists in this release');
  }
  async function snapshot(type: string, repo: string, tag: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}): Promise<Evidence> {
    validate(type, repo, tag, fields); const pinned = immutable(fields);
    const guard = async () => { await beforeRead(); if (!isDeepStrictEqual(fields, pinned)) throw new Error('release asset draft changed during lookup'); };
    const first = await read(repo.toLowerCase(), tag, pinned.name as string, guard), second = await read(repo.toLowerCase(), tag, pinned.name as string, guard);
    if (!isDeepStrictEqual(first, second)) throw new Error('release asset metadata changed during lookup; refresh and review again');
    collision(second, pinned);
    if (Buffer.byteLength(JSON.stringify(second)) > RELEASE_ASSET_SCAN_LIMITS.evidenceBytes) throw new Error('release asset evidence exceeds complete snapshot bound');
    return immutable(second);
  }
  async function execute(r: GateRequest, beforeWrite?: () => Promise<void>, beforeRead?: () => Promise<void>): Promise<string> {
    if (r.status !== 'approved' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) throw new Error('release asset execution requires normal Gate human approval');
    validate(r.type, r.repo, r.operation.target, r.operation.draft);
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation?.target, draft: r.operation?.draft, original: r.operation?.original, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
    const pinned = immutable(capture()), repo = pinned.repo.toLowerCase(), tag = pinned.target!, fields = pinned.draft!;
    if (attempted.has(pinned.id)) throw new Error('release asset write was already attempted; inspect the retained asset');
    const assertPinned = () => { if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) throw new Error('release asset approval or pinned request changed before dispatch'); };
    const guard = async () => { assertPinned(); await beforeRead?.(); assertPinned(); };
    const current = async () => {
      const live = await snapshot(pinned.type, repo, tag, fields, guard);
      if (!isDeepStrictEqual(live, pinned.snapshot)) throw new Error('release asset metadata changed; refresh and review again');
      if (pinned.revision !== createHash('sha256').update(JSON.stringify(pinned.snapshot)).digest('hex')) throw new Error('invalid release asset snapshot revision');
    };
    await current();
    const saved = (pinned.snapshot as unknown as Evidence).releaseAssetEdit, selected = saved.asset;
    const retained: ReleaseAssetEditTarget = { id: selected.id, node_id: selected.node_id, url: selected.url, releaseId: saved.release.id, releaseNodeId: saved.release.node_id,
      tag, repositoryId: saved.repository.id, repositoryNodeId: saved.repository.node_id, repository: repo };
    const data = { ...(fields['new-name'] !== undefined ? { name: fields['new-name'] } : {}), ...(fields.label !== undefined ? { label: fields.label } : {}) };
    // Approval permits only the proposed filename segment to change. Preserve
    // the exact reviewed URL (including draft/tag slug and encoding) otherwise;
    // a canonical but different allowed response URL is not approval evidence.
    const proposedName = String(fields['new-name'] ?? selected.name);
    const expectedDownloadURL = proposedName === selected.name ? selected.browser_download_url
      : selected.browser_download_url.slice(0, selected.browser_download_url.lastIndexOf('/') + 1) + encodeURIComponent(proposedName);
    let dispatched = false, raw: any;
    try {
      raw = await api(`repos/${repo}/releases/assets/${selected.id}`, 'PATCH', data, async () => {
        assertPinned(); await beforeWrite?.(); assertPinned();
        await current(); // Complete immutable revalidation after credential lookup.
        await beforeWrite?.(); assertPinned();
        if (attempted.has(pinned.id)) throw new Error('release asset write was already attempted');
        attempted.add(pinned.id); dispatched = true;
      });
    } catch (error) { if (!dispatched) throw new Error('release asset metadata dispatch was blocked before send'); throw new ReleaseAssetEditWriteError(retained); }
    if (!dispatched) { attempted.add(pinned.id); throw new ReleaseAssetEditWriteError(retained); }
    try {
      const returned = asset(raw, repo, saved.release), expected = { ...selected, ...data, updated_at: returned.updated_at, browser_download_url: expectedDownloadURL };
      if (!isDeepStrictEqual(returned, expected)) throw new Error('asset PATCH result differs from approved metadata');
      const expectedAssets = saved.assets.map(value => value.id === selected.id ? returned : value);
      const expectedEvidence: Evidence = { releaseAssetEdit: { ...saved, asset: returned, assets: expectedAssets } };
      for (let pass = 0; pass < 2; pass++) {
        const observed = await read(repo, tag, returned.name, guard);
        if (!isDeepStrictEqual(observed, expectedEvidence)) throw new Error('release asset metadata or binary identity was not confirmed exactly');
      }
      return saved.release.html_url;
    } catch { throw new ReleaseAssetEditWriteError(retained); }
  }
  return { snapshot, execute };
}

const production = createReleaseAssetEdits({ api: (...args) => github.api(...args) });
export const snapshot = production.snapshot;
export const execute = production.execute;
