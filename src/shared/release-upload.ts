import type { OperationFields } from './operations.ts';

export const RELEASE_UPLOAD_LIMITS = Object.freeze({ files: 10, bytes: 32 * 1024 * 1024, textBytes: 256 * 1024, nameBytes: 200, labelBytes: 1024 });
export interface UploadAsset { name: string; label?: string; size: number; sha256: string; blobId?: string }
export interface UploadReview {
  original: { repo: string; tag: string; fields: OperationFields; assets: UploadAsset[] };
  predecessor?: string;
  successor?: string;
  items?: { asset: UploadAsset; old: null | { id: number; name: string; label: string | null; size: number; digest: string | null; updated_at: string }; text?: string; oldContent: { available: false; reason: string } | { available: true; asset: UploadAsset; text?: string } }[];
  progress?: { kind: 'delete' | 'upload'; index: number; state: 'attempted' | 'confirmed'; assetId?: number }[];
}

/** gh v2.102.0 sanitizeFileName: NFD diacritic removal, ASCII separators and default prefix. */
export function canonicalUploadName(name: unknown): string {
  if (typeof name !== 'string' || !name || new TextEncoder().encode(name).length > RELEASE_UPLOAD_LIMITS.nameBytes || /[\x00-\x1f\x7f/\\#]/.test(name) || name === '.' || name === '..') throw new Error('upload name must be a safe filename of at most 200 UTF-8 bytes');
  let value = name.normalize('NFD').replace(/\p{Mn}/gu, '').normalize('NFC');
  if (value.startsWith('.')) value = `default${value}`;
  value = value.replace(/[^a-z0-9_+@-]+/gi, '.').replace(/\.{2,}/g, '.').replace(/^\.+|\.+$/g, '');
  if (name !== value && !value.includes('.')) value = `default.${value}`;
  if (!value || value.endsWith('.') || value.length > RELEASE_UPLOAD_LIMITS.nameBytes) throw new Error('upload name has no safe canonical filename');
  return value;
}
export function uploadLabel(value: unknown = ''): string {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value) || new TextEncoder().encode(value).length > RELEASE_UPLOAD_LIMITS.labelBytes) throw new Error('upload label must be text of at most 1024 UTF-8 bytes');
  return value;
}
export function uploadFileArgument(arg: string): { path: string; label: string } {
  const at = arg.indexOf('#');
  if (at === 0) throw new Error('ambiguous FILE#LABEL: file path is empty');
  return { path: at < 0 ? arg : arg.slice(0, at), label: uploadLabel(at < 0 ? '' : arg.slice(at + 1)) };
}
export function validateUploadAssets(assets: UploadAsset[]): void {
  if (!assets.length || assets.length > RELEASE_UPLOAD_LIMITS.files) throw new Error('supply 1-10 release assets');
  const names = new Set<string>(); let total = 0;
  for (const asset of assets) {
    if (asset.name !== canonicalUploadName(asset.name)) throw new Error('upload name is not canonical');
    uploadLabel(asset.label);
    if (names.has(asset.name)) throw new Error('duplicate asset name after normalization');
    names.add(asset.name);
    if (!Number.isSafeInteger(asset.size) || asset.size < 0 || !/^[0-9a-f]{64}$/.test(asset.sha256)) throw new Error('invalid retained asset identity');
    total += asset.size;
  }
  if (total > RELEASE_UPLOAD_LIMITS.bytes) throw new Error('assets must total at most 32 MiB');
}
