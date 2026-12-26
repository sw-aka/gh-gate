// Git LFS pointer files and the limits shared by the CLI and the daemon.
// Spec: https://github.com/git-lfs/git-lfs/blob/main/docs/spec.md

export const LFS_OID_RE = /^[0-9a-f]{64}$/;
/** Pointer files are smaller than 1024 bytes (spec); larger blobs are never pointers. */
export const MAX_POINTER_BYTES = 1023;
/** Largest single LFS object the gate stages (GitHub's own per-file limit is at most 5 GB). */
export const MAX_LFS_OBJECT_BYTES = 5 * 1024 * 1024 * 1024;
/** Total bytes of staged LFS objects the daemon keeps at once. */
export const MAX_LFS_STORE_BYTES = 20 * 1024 * 1024 * 1024;
/** Distinct LFS objects one request may need. */
export const MAX_LFS_OBJECTS = 1000;

export interface LfsPointer { oid: string; size: number }

const VERSIONS = new Set(['https://git-lfs.github.com/spec/v1', 'https://hawser.github.com/spec/v1']);

/**
 * The object a pointer file names, or null when the blob is not an LFS pointer. Accepts what
 * git-lfs accepts: a version line first, then key/value lines including `oid sha256:<hex>` and
 * `size <n>` (extension lines are allowed and ignored).
 */
export function parseLfsPointer(blob: Buffer): LfsPointer | null {
  if (blob.length > MAX_POINTER_BYTES || !blob.length || blob[blob.length - 1] !== 0x0a) return null;
  const lines = blob.toString('latin1').slice(0, -1).split('\n');
  const [first, ...rest] = lines;
  if (!first.startsWith('version ') || !VERSIONS.has(first.slice(8))) return null;
  let oid: string | null = null, size: number | null = null;
  for (const line of rest) {
    const m = /^([a-z0-9.-]+) (.+)$/.exec(line);
    if (!m) return null;
    if (m[1] === 'oid') {
      const o = /^sha256:([0-9a-f]{64})$/.exec(m[2]);
      if (!o || oid !== null) return null;
      oid = o[1];
    } else if (m[1] === 'size') {
      if (!/^(0|[1-9]\d{0,15})$/.test(m[2]) || size !== null) return null;
      size = Number(m[2]);
    }
  }
  return oid !== null && size !== null && Number.isSafeInteger(size) ? { oid, size } : null;
}

/** Relative path of an object inside an LFS objects directory: aa/bb/<oid>. */
export function lfsObjectPath(oid: string): string {
  if (!LFS_OID_RE.test(oid)) throw new Error('invalid LFS object id');
  return `${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`;
}
