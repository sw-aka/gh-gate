import { SHA_RE, isSafeBranch } from './validate.ts';
import { LFS_OID_RE, MAX_LFS_OBJECT_BYTES } from './lfs.ts';

// Gated git fetch (repo.fetch): read-only transfer of git objects from the daemon's
// mirror to the agent, as a bundle streamed over the agent socket.

export const FETCH_ALL_BRANCHES = 'refs/heads/*';
export const FETCH_ALL_TAGS = 'refs/tags/*';
/** Requested refs per request (explicit refs plus the two wildcards). */
export const MAX_FETCH_REFS = 100;
/** Local commit SHAs the agent may report as already present. */
export const MAX_FETCH_HAVES = 512;
/** Refs one result may carry (wildcards over very large repositories). */
export const MAX_FETCH_RESULT_REFS = 50_000;
/** Largest bundle the daemon builds and serves. Disk space is the practical limit. */
export const MAX_FETCH_BUNDLE_BYTES = 4 * 1024 ** 3;
/** All unexpired and in-progress bundles together; new fetches are refused above this. */
export const MAX_FETCH_BUNDLE_STORE_BYTES = 8 * 1024 ** 3;
/** Completed bundles stay downloadable for this long; a fetch can simply be repeated. */
export const FETCH_BUNDLE_TTL_MS = 60 * 60_000;
/** Git LFS objects one fetch result lists for download; a larger set is left out (truncated). */
export const MAX_FETCH_LFS_OBJECTS = 10_000;

export interface FetchRef { ref: string; sha: string }
export interface RepositoryFetchResult {
  /** The request's refs field, so a CLI can check the result answers its own request. */
  requested: string[];
  /** Every resolved ref and its object, including refs whose objects the agent already has. */
  refs: FetchRef[];
  /** Remote default branch when all branches were requested and it could be read. */
  head: string | null;
  /** Null when the agent already has every object. */
  bundle: { size: number; sha256: string } | null;
  /** Remote refs left out because their names are not safe to handle. */
  skipped: number;
  /**
   * Git LFS objects of the fetched tips' files (each explicit ref, or the default branch for a
   * wildcard), downloadable one by one. Absent from older daemons; truncated when there were too many.
   */
  lfs?: { objects: { oid: string; size: number }[]; truncated: boolean };
}

/**
 * What the daemon stores and returns. Once the bundle's download window has passed the ref
 * list (up to MAX_FETCH_RESULT_REFS entries) is dropped and only its size kept: the result
 * can no longer be applied, and the agent is told to run the fetch again.
 */
export interface StoredFetchResult extends Omit<RepositoryFetchResult, 'refs'> {
  refs?: FetchRef[];
  /** When the fetch completed (ISO time); the download window starts here. */
  completedAt?: string;
  /** Set when the ref list was dropped after the download window. */
  expired?: true;
  refCount?: number;
}

export const FETCH_RESULT_EXPIRED = 'the fetch result expired; run the gh-gate fetch command again';

/**
 * A branch or tag ref with a name safe for git argv and refspecs. Printable ASCII only: no
 * control, format or look-alike characters that could make a ref read as another one (for
 * example `main` spelled with a Cyrillic letter) on the approval page or in agent output.
 */
export function safeFetchRef(ref: unknown): ref is string {
  return typeof ref === 'string' && /^[\x21-\x7e]+$/.test(ref) && /^refs\/(heads|tags)\//.test(ref) && isSafeBranch(ref.replace(/^refs\/(heads|tags)\//, ''));
}

/** Remote names as git configures them, without option or path syntax. */
export function safeRemoteName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !name.includes('..') && !name.endsWith('.lock');
}

/** Validate once in the CLI and again at the daemon. Fields cannot be edited by the human. */
export function fetchFields(raw: unknown): { refs: string[]; haves: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => key !== 'refs' && key !== 'haves')) {
    throw new Error('fetch fields accept only refs and haves');
  }
  const { refs, haves = [] } = raw as { refs?: unknown; haves?: unknown };
  if (!Array.isArray(refs) || refs.length < 1 || refs.length > MAX_FETCH_REFS
    || refs.some(ref => ref !== FETCH_ALL_BRANCHES && ref !== FETCH_ALL_TAGS && !safeFetchRef(ref)) || new Set(refs).size !== refs.length) {
    throw new Error(`fetch refs must be 1-${MAX_FETCH_REFS} distinct refs/heads/<branch>, refs/tags/<tag>, refs/heads/* or refs/tags/*`);
  }
  if (!Array.isArray(haves) || haves.length > MAX_FETCH_HAVES || haves.some(sha => typeof sha !== 'string' || !SHA_RE.test(sha)) || new Set(haves).size !== haves.length) {
    throw new Error(`fetch haves must be at most ${MAX_FETCH_HAVES} distinct full commit SHAs`);
  }
  return { refs: [...refs], haves: [...haves] };
}

/** CLI-side check of a daemon result before any local ref update. */
export function parseFetchResult(raw: unknown, requested: string[]): RepositoryFetchResult {
  const fail = (why: string): never => { throw new Error(`running daemon returned an invalid fetch result (${why}); update the installed app`); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('missing');
  const r = raw as Record<string, any>;
  if (r.expired === true) throw new Error(FETCH_RESULT_EXPIRED);
  if (!Array.isArray(r.requested) || JSON.stringify([...r.requested].sort()) !== JSON.stringify([...requested].sort())) return fail('different refs');
  if (!Array.isArray(r.refs) || r.refs.length > MAX_FETCH_RESULT_REFS) return fail('refs');
  const seen = new Set<string>();
  for (const entry of r.refs) {
    if (!entry || typeof entry !== 'object' || !safeFetchRef(entry.ref) || typeof entry.sha !== 'string' || !SHA_RE.test(entry.sha) || seen.has(entry.ref)) return fail('ref entry');
    seen.add(entry.ref);
    const wildcard = entry.ref.startsWith('refs/heads/') ? FETCH_ALL_BRANCHES : FETCH_ALL_TAGS;
    if (!requested.includes(entry.ref) && !requested.includes(wildcard)) return fail('unrequested ref');
  }
  for (const ref of requested) if (ref !== FETCH_ALL_BRANCHES && ref !== FETCH_ALL_TAGS && !seen.has(ref)) return fail(`missing ${ref}`);
  if (r.head !== null && (typeof r.head !== 'string' || !safeFetchRef(`refs/heads/${r.head}`) || !seen.has(`refs/heads/${r.head}`))) return fail('head');
  if (r.bundle !== null && (!r.bundle || typeof r.bundle !== 'object' || !Number.isSafeInteger(r.bundle.size) || r.bundle.size <= 0
    || r.bundle.size > MAX_FETCH_BUNDLE_BYTES || typeof r.bundle.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.bundle.sha256))) return fail('bundle');
  if (!Number.isSafeInteger(r.skipped) || r.skipped < 0) return fail('skipped');
  if (r.lfs !== undefined && (!r.lfs || typeof r.lfs !== 'object' || typeof r.lfs.truncated !== 'boolean' || !Array.isArray(r.lfs.objects) || r.lfs.objects.length > MAX_FETCH_LFS_OBJECTS
    || r.lfs.objects.some((o: any) => !o || typeof o.oid !== 'string' || !LFS_OID_RE.test(o.oid) || !Number.isSafeInteger(o.size) || o.size < 0 || o.size > MAX_LFS_OBJECT_BYTES))) return fail('lfs');
  return { requested: [...r.requested], refs: r.refs.map((e: FetchRef) => ({ ref: e.ref, sha: e.sha })), head: r.head, bundle: r.bundle && { size: r.bundle.size, sha256: r.bundle.sha256 }, skipped: r.skipped,
    ...(r.lfs ? { lfs: { objects: r.lfs.objects.map((o: any) => ({ oid: o.oid, size: o.size })), truncated: r.lfs.truncated } } : {}) };
}

/** Human-readable label for one requested ref, shared by the CLI and documentation. */
export function describeFetchRef(ref: string): string {
  if (ref === FETCH_ALL_BRANCHES) return 'all branches';
  if (ref === FETCH_ALL_TAGS) return 'all tags';
  return ref;
}
