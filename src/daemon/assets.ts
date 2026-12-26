import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gateHome } from '../shared/paths.ts';
import type { GateRequest } from '../shared/types.ts';
import { canonicalUploadName, uploadLabel, type UploadAsset } from '../shared/release-upload.ts';
export type Asset = UploadAsset;
export function assetPath(id: string, name: string): string {
  if (!/^[0-9a-f]{12}$/.test(id) || typeof name !== 'string' || !name || name === '.' || name === '..' || name.length > 200 || /[\x00-\x1f\x7f/\\#]/.test(name)) throw new Error('invalid asset name');
  return join(gateHome(), 'assets', id, name);
}
export async function importAssets(id: string, raw: any): Promise<Asset[]> {
  if (!Array.isArray(raw) || !raw.length || raw.length > 10) throw new Error('supply 1-10 release assets');
  const assets: Asset[] = []; let total = 0;
  try {
    for (const a of raw) {
      const name = canonicalUploadName(a?.name), label = uploadLabel(a?.label);
      const blobId = randomBytes(16).toString('hex');
      const path = assetPath(id, blobId);
      if (assets.some((x) => x.name === name)) throw new Error('duplicate asset name after normalization');
      if (typeof a.data !== 'string' || a.data.length > 45 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(a.data)) throw new Error('invalid asset encoding');
      const bytes = Buffer.from(a.data, 'base64'); total += bytes.length;
      if (total > 32 * 1024 * 1024 || bytes.toString('base64') !== a.data) throw new Error('assets must total at most 32 MiB');
      await mkdir(join(gateHome(), 'assets', id), { recursive: true, mode: 0o700 });
      await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
      assets.push({ name, label, blobId, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    return assets;
  } catch (e) { await rm(join(gateHome(), 'assets', id), { recursive: true, force: true }); throw e; }
}
export async function checkedAsset(r: GateRequest, index: number): Promise<{ bytes: Buffer; asset: Asset; path: string }> {
  const a = r.operation?.assets?.[index];
  if (!a) throw new Error('no such asset');
  const path = assetPath(r.id, a.blobId ?? a.name); const bytes = await readFile(path);
  if (bytes.length !== a.size || createHash('sha256').update(bytes).digest('hex') !== a.sha256) throw new Error('release asset bytes changed');
  return { bytes, asset: a, path };
}
