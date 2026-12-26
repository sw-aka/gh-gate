import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { writeFile, readFile } from 'node:fs/promises';
import type { GateRequest } from '../shared/types.ts';
import type { OperationFields } from '../shared/operations.ts';
import { validateOperation } from '../shared/operations.ts';
import { RELEASE_UPLOAD_LIMITS, validateUploadAssets, type UploadAsset } from '../shared/release-upload.ts';
import { StaleStateError } from '../shared/verification.ts';
import * as github from './github.ts';
import * as identity from './github-identity.ts';
import { createLabelReleases } from './label-release.ts';
import { checkedAsset, assetPath } from './assets.ts';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function readable(bytes: Uint8Array): string | undefined {
  if (bytes.length > RELEASE_UPLOAD_LIMITS.textBytes) return;
  try { const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ? undefined : text; } catch { return; }
}
function assetEvidence(a: any, repo: string) {
  identity.assetIdentity(a, repo);
  // Only explicit null/string evidence confirms a label; absence is not a cleared label.
  if (!Object.hasOwn(a, 'label') || (a.label !== null && typeof a.label !== 'string')) throw new Error('missing or invalid release asset label evidence');
  if (typeof a.name !== 'string' || !a.name || !Number.isSafeInteger(a.size) || a.size < 0 || a.state !== 'uploaded' || typeof a.updated_at !== 'string' || !Number.isFinite(Date.parse(a.updated_at)) || (a.digest != null && !/^sha256:[0-9a-f]{64}$/.test(a.digest))) throw new Error('invalid release asset evidence');
  return { id: a.id as number, name: a.name as string, label: a.label as string | null, size: a.size as number, digest: a.digest ?? null, updated_at: a.updated_at as string };
}

export function createReleaseUploads(withCredential = github.withReleaseUploadCredential) {
  async function snapshot(type: string, repo: string, tag: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}, api?: typeof github.api): Promise<Record<string, any>> {
    if (!api) return withCredential(bound => snapshot(type, repo, tag, fields, beforeRead, bound), beforeRead);
    validateOperation(type, tag, fields);
    const metadata = createLabelReleases();
    const result = await metadata.snapshot('release.upload', repo, tag, fields, beforeRead, api);
    if (result.release.immutable !== false) throw new Error('immutable or unknown release immutability blocks uploads');
    const read = async (path: string) => { await beforeRead(); return api!(path, 'GET', undefined, beforeRead); };
    const assets: any[] = []; let complete = false, scanBytes = 0;
    for (let page = 1; page <= 30; page++) {
      const batch = await read(`repos/${repo}/releases/${result.release.id}/assets?per_page=100&page=${page}`);
      if (!Array.isArray(batch) || batch.length > 100) throw new Error('invalid release asset list');
      scanBytes += Buffer.byteLength(JSON.stringify(batch));
      if (scanBytes > 8 * 1024 * 1024) throw new Error('release asset scan exceeds the 8 MiB evidence limit');
      assets.push(...batch.map(a => assetEvidence(a, repo)));
      if (batch.length < 100) { complete = true; break; }
    }
    if (!complete || new Set(assets.map(a => a.id)).size !== assets.length || new Set(assets.map(a => a.name)).size !== assets.length) throw new Error('release asset listing is incomplete or ambiguous');
    result.assets = assets.sort((a, b) => a.id - b.id);
    // Recheck release and repository after the complete asset scan, on the same credential.
    const final = await metadata.snapshot('release.upload', repo, tag, fields, beforeRead, api);
    for (const key of ['repository', 'actor', 'release', 'tag']) if (!isDeepStrictEqual(result[key], final[key])) throw new StaleStateError('release identity changed during upload preparation');
    return result;
  }

  async function prepare(r: GateRequest, beforeRead: () => Promise<void>): Promise<Record<string, any>> {
    return withCredential(async (api, _upload, _remove, download) => {
      const op = r.operation!;
      validateUploadAssets(op.assets!);
      const live = await snapshot(r.type, r.repo, op.target, op.draft, beforeRead, api);
      const items: NonNullable<NonNullable<typeof op.releaseUpload>['items']> = [];
      let oldTotal = 0;
      for (let i = 0; i < op.assets!.length; i++) {
        await beforeRead();
        const { asset, bytes } = await checkedAsset(r, i);
        const old = live.assets.find((a: any) => a.name === asset.name) ?? null;
        if (old && op.draft.clobber !== true) throw new Error(`asset under the same canonical name already exists: ${asset.name}; enable clobber and prepare a fresh review`);
        let oldContent: (typeof items)[number]['oldContent'] = { available: false, reason: old ? 'Old asset content unavailable.' : 'No old asset (create).' };
        if (old) {
          try {
            oldTotal += old.size;
            if (oldTotal > RELEASE_UPLOAD_LIMITS.bytes) throw new Error('old asset content exceeds the 32 MiB total review limit');
            const content = await download(`repos/${r.repo}/releases/assets/${old.id}`, beforeRead);
            if (content.length !== old.size || (old.digest && old.digest !== `sha256:${sha(content)}`)) throw new Error('old asset content does not match pinned size/digest');
            const blobId = `old-${sha(content)}`;
            await writeFile(assetPath(r.id, blobId), content, { mode: 0o600 });
            oldContent = { available: true, asset: { name: old.name, size: content.length, sha256: sha(content), blobId }, text: readable(content) };
          } catch (e) { oldContent = { available: false, reason: (e as Error).message }; }
        }
        items.push({ asset: structuredClone(asset), old, text: readable(bytes), oldContent });
      }
      const final = await snapshot(r.type, r.repo, op.target, op.draft, beforeRead, api);
      if (!isDeepStrictEqual(live, final)) throw new StaleStateError('release assets changed while reading review bytes');
      op.releaseUpload!.items = items; op.releaseUpload!.progress = [];
      op.steps = items.flatMap(({ asset, old }) => [
        ...(old ? [{ label: `Delete ${asset.name} (old asset ${old.id}, irreversible)`, status: 'waiting' as const }] : []),
        { label: `Upload ${asset.name} (${asset.size} bytes, SHA-256 ${asset.sha256})`, status: 'waiting' as const },
      ]);
      return live;
    }, beforeRead);
  }

  async function ensureCurrent(r: GateRequest, beforeRead: () => Promise<void> = async () => {}) {
    if (!r.operation?.releaseUpload?.items) throw new StaleStateError('Refresh and review the upload plan before approving');
    validateUploadAssets(r.operation.assets!);
    if (!isDeepStrictEqual(r.operation.assets, r.operation.releaseUpload.items.map(x => x.asset))) throw new StaleStateError('retained upload intent changed');
    const live = await snapshot(r.type, r.repo, r.operation.target, r.operation.draft, beforeRead);
    if (!isDeepStrictEqual(live, r.operation.snapshot)) throw new StaleStateError('repository, account, release or asset evidence changed; refresh and review again');
  }
  async function execute(r: GateRequest, save: (message: string) => Promise<void>, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void>) {
    return withCredential(async (api, upload, remove) => {
      const op = r.operation!, review = op.releaseUpload;
      if (!review?.items || review.progress?.length) throw new Error('upload plan is missing or already attempted; inspect remote state and prepare new approval; never replay');
      validateUploadAssets(op.assets!);
      if (!isDeepStrictEqual(op.assets, review.items.map(x => x.asset))) throw new Error('upload plan no longer matches retained assets');
      const expected = structuredClone(op.snapshot);
      const current = async () => {
        const live = await snapshot(r.type, r.repo, op.target, op.draft, beforeRead, api);
        if (!isDeepStrictEqual(live, expected)) throw new StaleStateError('repository, account, release or asset evidence changed since review');
      };
      let stepIndex = 0;
      for (let i = 0; i < review.items.length; i++) {
        const { old, asset } = review.items[i];
        const { bytes } = await checkedAsset(r, i);
        for (const kind of (old ? ['delete', 'upload'] : ['upload']) as ('delete' | 'upload')[]) {
          const step = op.steps![stepIndex++];
          await beforeWrite(); await current(); await beforeWrite();
          const progress = { kind, index: i, state: 'attempted' as 'attempted' | 'confirmed', ...(kind === 'delete' ? { assetId: old!.id } : {}) };
          review.progress ??= []; review.progress.push(progress);
          step.status = 'running';
          // Persist before dispatch. Failure here cannot perform a remote mutation.
          await save(`attempting ${kind}: ${asset.name}`);
          const dispatch = async () => { await beforeWrite(); await current(); await beforeWrite(); };
          try {
            if (kind === 'delete') {
              if (op.draft.clobber !== true || !old) throw new Error('clobber was not approved');
              await remove(`repos/${r.repo}/releases/assets/${old.id}`, dispatch);
              expected.assets = expected.assets.filter((a: any) => a.id !== old.id);
            } else {
              const result = await upload(`repos/${r.repo}/releases/${expected.release.id}/assets?name=${encodeURIComponent(asset.name)}${asset.label ? `&label=${encodeURIComponent(asset.label)}` : ''}`, bytes, dispatch);
              const confirmed = assetEvidence(result, r.repo);
              if (confirmed.name !== asset.name || (confirmed.label ?? '') !== (asset.label ?? '') || confirmed.size !== asset.size || (confirmed.digest && confirmed.digest !== `sha256:${asset.sha256}`) || expected.assets.some((a: any) => a.id === confirmed.id) || (old && confirmed.id === old.id)) throw new Error('GitHub did not confirm the approved upload identity and bytes');
              expected.assets.push(confirmed); expected.assets.sort((a: any, b: any) => a.id - b.id); progress.assetId = confirmed.id;
            }
            progress.state = 'confirmed'; step.status = 'done';
            await save(`confirmed ${kind}: ${asset.name}`);
          } catch {
            step.status = 'failed';
            const lost = review.progress.filter(p => p.kind === 'delete' && p.state === 'confirmed').map(p => review.items![p.index].asset.name);
            step.error = `${kind} was not durably confirmed. Do not replay. ${lost.length ? `Confirmed deletions: ${lost.join(', ')}. Original assets are lost; replacement uploads may be incomplete. ` : ''}Inspect remote state and prepare a new approval. No atomic rollback.`;
            // If confirmation persistence failed, disk still records attempted; restart never replays.
            await save(step.error); throw new Error(step.error);
          }
        }
      }
      return expected.release.html_url as string;
    }, beforeRead).catch(error => {
      const review = r.operation!.releaseUpload;
      const confirmed = (kind: 'delete' | 'upload') => (review?.progress ?? []).filter(p => p.kind === kind && p.state === 'confirmed').map(p => review!.items![p.index].asset.name);
      const deleted = confirmed('delete'), uploaded = confirmed('upload');
      if (!deleted.length) throw error;
      throw new Error(`${(error as Error).message} Confirmed deletions: ${deleted.join(', ')}. Confirmed uploads: ${uploaded.join(', ') || 'none'}. Original assets are lost; remaining replacements require inspection and new approval. No atomic rollback.`);
    });
  }
  return { snapshot, prepare, ensureCurrent, execute };
}
export const { snapshot, prepare, ensureCurrent, execute } = createReleaseUploads();
export async function checkedOldAsset(r: GateRequest, index: number) {
  const content = r.operation?.releaseUpload?.items?.[index]?.oldContent;
  if (!content?.available) throw new Error('old asset content unavailable');
  const a = content.asset, bytes = await readFile(assetPath(r.id, a.blobId!));
  if (bytes.length !== a.size || sha(bytes) !== a.sha256) throw new Error('old asset bytes changed');
  return { bytes, asset: a };
}
