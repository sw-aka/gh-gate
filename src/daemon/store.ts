import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { paths } from '../shared/paths.ts';
import { writeDurable } from './durable-file.ts';
import type { GateRequest, RequestStatus } from '../shared/types.ts';
import { REVIEW_LIFECYCLE_OPERATIONS } from '../shared/review-lifecycle.ts';
import { RESTART_VERIFICATION_ERROR, UNVERIFIABLE_RECOVERY_ERROR } from '../shared/verification.ts';
import { isResolved, requestReferences, type ResolvedStatus } from '../shared/history.ts';
import { inboxSummary, type InboxSummary } from '../shared/inbox.ts';
import { madeWrite, outcomeUnknown, unknownWrite, type KeptWrite, type MadeWrite, type UnknownWrite } from './write-ledger.ts';

/** Deleted ids remembered so agents asking for one get a clear answer; bounded, oldest forgotten first. */
const MAX_REMEMBERED_DELETIONS = 100_000;
/** Kept hashes of deleted requests' unknown writes; the oldest go first. */
const MAX_UNKNOWN_WRITES = 1000;
export interface DeletedRequest { deletedAt: string; retentionDays: number | null }

/** Full copies of slim requests read back from their files, most recently used last. */
const FULL_CACHE_SIZE = 32;
/** Files read at once by load(); they are still processed one by one in directory order. */
const LOAD_BATCH = 64;
/** What writeDurable adds to a file's name, after the dot. */
const UUID_TMP_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

/**
 * What memory keeps of a request that was already resolved in its file when the daemon started:
 * enough for the inbox, history lists and search, retention,
 * and the LFS and fetch result sweeps. Everything else is read from the file by Store.get().
 * Lists hand these out next to full requests: narrow on `status` (pending or approved is never
 * slim) or call Store.get() for anything else.
 */
export interface SlimRequest {
  readonly id: string;
  readonly type: string;
  readonly repo: string;
  readonly status: ResolvedStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Never set: a request saved while preparing is kept in full. */
  readonly preparing?: undefined;
  /** inboxSummary() of the full request, computed at load. */
  readonly summary: InboxSummary;
  readonly lfs?: GateRequest['lfs'];
  readonly fetchResult?: GateRequest['fetchResult'];
  /** For a failed write that GitHub may have made (see write-ledger.ts). */
  readonly unknownWrite?: UnknownWrite;
  /** For a write that was made. */
  readonly madeWrite?: MadeWrite;
}
/** A request as lists hand it out: full, or slim when it was resolved at daemon start. */
export type StoredRequest = GateRequest | SlimRequest;

const slimRequests = new WeakSet<object>();
/** True for the in-memory stand-in of a resolved request whose other fields stay in its file. */
export const isSlim = (r: StoredRequest | undefined): r is SlimRequest => !!r && slimRequests.has(r);

/**
 * A request file's bytes, or null when it cannot be read. A symbolic link is followed as before
 * (`regular: false`); a FIFO, socket or device, directly or behind a link, is skipped without
 * being read, so it cannot stall load().
 */
async function readRequestFile(path: string): Promise<{ bytes: Buffer; regular: boolean } | null> {
  let handle, regular = true;
  try {
    try { handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
    catch (e) {
      // O_NOFOLLOW on a link fails with ELOOP on macOS and Linux, where the daemon runs.
      if ((e as NodeJS.ErrnoException).code !== 'ELOOP') return null;
      regular = false;
      handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    }
    if (!(await handle.stat()).isFile()) return null;
    return { bytes: await handle.readFile(), regular };
  } catch { return null; }
  // A failed close must not fail load(): the bytes were already read, or the file is skipped.
  finally { await handle?.close().catch(() => {}); }
}

const STATUSES: readonly unknown[] = ['pending', 'approved', 'rejected', 'done', 'failed', 'cancelled'] satisfies RequestStatus[];

/** One JSON file per request, written atomically. Requests are kept in memory; resolved ones loaded at start only in slim form. */
export class Store {
  private items = new Map<string, StoredRequest>();
  /** Slim requests: sha-256 of the exact file bytes load() parsed, so get() returns that same request or fails. */
  private slimDigests = new WeakMap<SlimRequest, { sha256: string; bytes: number }>();
  private fullCache = new Map<string, GateRequest>();
  private listeners = new Set<(r: GateRequest) => void>();
  private writes = new Map<string, Promise<void>>();
  private held = new Map<string, { persisted?: string }>();
  /** Reverse index: request id -> ids of stored requests that name it (see requestReferences). */
  private referrersOf = new Map<string, Set<string>>();
  private referencesOf = new Map<string, string[]>();
  private removed = new Map<string, DeletedRequest>();
  /** Requests load() failed closed in memory only: their saved updatedAt predates that change. */
  private resolvedAtLoad = new Map<string, number>();
  /** Ids of request files load() could not use. The files are kept. */
  private damaged = new Set<string>();
  /** During load(): ids found inside files that are not named after them. */
  private misnamed = new Set<string>();

  async load(): Promise<void> {
    await mkdir(paths.requests, { recursive: true, mode: 0o700 });
    const files = (await readdir(paths.requests)).filter((f) => f.endsWith('.json')); // leftover *.tmp files are ignored
    for (let i = 0; i < files.length; i += LOAD_BATCH) {
      const batch = files.slice(i, i + LOAD_BATCH);
      const contents = await Promise.all(batch.map((f) => readRequestFile(join(paths.requests, f))));
      batch.forEach((f, j) => this.loadFile(f, contents[j]));
    }
    // A request found only in a misnamed file is not reported as one that never existed.
    for (const id of this.misnamed) if (!this.items.has(id)) this.damaged.add(id);
    this.misnamed.clear();
    await this.loadUnknownWrites();
    for (const x of this.items.values()) this.latest = Math.max(this.latest, Date.parse(x.status === 'done' ? x.updatedAt : (isSlim(x) ? x.unknownWrite : unknownWrite(x))?.at ?? '') || 0);
    for (const w of this.unknown) this.latest = Math.max(this.latest, Date.parse(w.at) || 0);
    for (const [id, at] of this.resolvedAtLoad) this.nameLoss(this.items.get(id) as GateRequest, at);
  }

  /** When the latest write was lost or a request was done, in ms: one done before a loss does not settle it. */
  private latest = 0;
  /** Gives a write that was lost its `lostAt`: later than every other one and all that was done, also after the clock was set back. */
  private nameLoss(r: GateRequest, at: number): void {
    if (r.lostAt === undefined && outcomeUnknown(r)) r.lostAt = new Date(this.latest = Math.max(at, this.latest + 1)).toISOString();
  }

  private unknown: KeptWrite[] = [];
  private unknownSaved: Promise<void> = Promise.resolve();
  /** Unknown writes of requests that history retention deleted. */
  unknownWrites(): readonly UnknownWrite[] { return this.unknown.filter((w) => !w.settled); }
  /** How a deleted request settled this write, whose own request is still there. */
  settledWrite(write: UnknownWrite): KeptWrite['settled'] { return this.unknown.find((w) => w.settled && w.key === write.key && w.at === write.at)?.settled; }
  /** Replaces the list, and resolves once it is on disk. A failed save leaves the longer list in memory. */
  async keepUnknownWrites(change: (all: readonly KeptWrite[]) => KeptWrite[]): Promise<void> {
    const saved = this.unknownSaved.catch(() => {}).then(async () => {
      const all = change(this.unknown), over = Math.max(0, all.length - MAX_UNKNOWN_WRITES);
      // Too many: first those that are settled, since without them the human is only asked once more.
      const drop = new Set([...all.filter((w) => w.settled), ...all.filter((w) => !w.settled)].slice(0, over)), next = all.filter((w) => !drop.has(w));
      await writeDurable(paths.unknownWrites, JSON.stringify({ version: 1, writes: next }));
      this.unknown = next;
    });
    this.unknownSaved = saved;
    await saved;
  }
  private async loadUnknownWrites(): Promise<void> {
    let text: string;
    try { text = await readFile(paths.unknownWrites, 'utf8'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
    try {
      const { writes } = JSON.parse(text);
      if (!Array.isArray(writes) || !writes.every((w) => typeof w?.key === 'string' && typeof w.at === 'string' && (w.place === undefined || typeof w.place === 'string') && (w.settled === undefined || ['same', 'another'].includes(w.settled)))) throw new Error('unexpected content');
      this.unknown = writes;
    } catch (e) {
      const aside = `${paths.unknownWrites}.damaged`;
      console.error(`${paths.unknownWrites} is damaged (${(e as Error).message}); it is kept as ${aside}. A rule may repeat a write of a deleted request whose outcome is unknown`);
      await rename(paths.unknownWrites, aside);
    }
  }

  /** Deletes temporary files of saves that a crash or an older version left behind. Only for the daemon, which holds the folder's lock. */
  async removeLeftovers(): Promise<void> {
    for (const f of await readdir(paths.requests)) if (/\.json\.[0-9a-f-]{36}\.tmp$/.test(f)) await rm(join(paths.requests, f), { force: true }).catch(() => {});
    // The rules file and the unknown writes are saved the same way (writeDurable), but in the state folder, which holds other files: match their exact names.
    const folder = dirname(paths.automaticApprovals), prefixes = [paths.automaticApprovals, paths.unknownWrites].map((file) => `${basename(file)}.`);
    for (const f of await readdir(folder)) if (prefixes.some((prefix) => f.startsWith(prefix) && UUID_TMP_RE.test(f.slice(prefix.length)))) await rm(join(folder, f), { force: true }).catch(() => {});
  }

  private loadFile(f: string, file: { bytes: Buffer; regular: boolean } | null): void {
    if (!file) return this.skipDamaged(f);
    const { bytes, regular } = file;
    {
      try {
        const r = JSON.parse(bytes.toString('utf8')) as GateRequest;
        // Older versions accepted a type sent as a list, whose page showed one thing and would have run another.
        if (typeof r?.id !== 'string' || !STATUSES.includes(r.status) || r.type !== undefined && typeof r.type !== 'string') return this.skipDamaged(f);
        // The daemon writes a request only to `<id>.json`. Any other file is a copy, and a copy made while
        // the request was waiting would offer it for approval again after it ran.
        if (f !== `${r.id}.json`) {
          console.error(`request file ${JSON.stringify(f)} is not named after its request; it is kept but not loaded`);
          this.misnamed.add(r.id);
          return;
        }
        // Every list sorts and shows these: without them one file would stop the daemon at start.
        if ([r.createdAt, r.updatedAt, r.repo].some((v) => typeof v !== 'string')) return this.skipDamaged(f);
        const resolvedOnDisk = isResolved(r.status);
        // A request that was executing when the daemon stopped did not finish cleanly.
        if (r.status === 'approved') {
          this.resolvedAtLoad.set(r.id, Date.now());
          r.status = 'failed';
          r.error = r.type === 'approvals.update' ? 'daemon restarted while saving; check the automatic approval rules' : 'daemon restarted while executing; check GitHub before retrying';
        }
        // Secret values and approval handles are process-local; never restore/replay them.
        if (r.type === 'secret.set' && (r.status === 'pending' || r.secretSet?.available)) {
          this.resolvedAtLoad.set(r.id, Date.now());
          r.status = 'failed';
          r.error = 'secret input lost on restart; inspect GitHub if attempted; submit fresh input; no replay';
          if (r.secretSet) r.secretSet.available = false;
        }
        // Older pending review edits persisted an optional body editor. Repair only
        // that display field in memory; loading must not rewrite intent or audit.
        if (r.status === 'pending' && r.type === 'pr.review-edit' && Array.isArray(r.operation?.spec?.fields)) {
          const body = REVIEW_LIFECYCLE_OPERATIONS['pr.review-edit'].fields.find((field) => field.key === 'body')!;
          r.operation.spec.fields = r.operation.spec.fields.map((field) => field?.key === 'body' &&
            (field.required !== body.required || field.allowEmpty !== body.allowEmpty) ? structuredClone(body) : field);
        }
        // A verifier exists only in memory: a deferred recovery loaded after a restart stays blocked until a verifier passes.
        // Refresh rebuilds it from the saved recovery link; a request saved without its inspection revision cannot be verified.
        if (r.status === 'pending' && r.verifyOnPrepare) r.verification = { ok: false, error: r.recovery?.inspectionRevision ? RESTART_VERIFICATION_ERROR : UNVERIFIABLE_RECOVERY_ERROR };
        this.index(r);
        // A request whose file is a symbolic link stays full: get() reads slim files without following links.
        this.items.set(r.id, (resolvedOnDisk && regular && !this.resolvedAtLoad.has(r.id) && this.slim(r, bytes)) || r);
      } catch {
        this.skipDamaged(f);
      }
    }
  }

  private skipDamaged(f: string): void {
    console.error(`request file ${JSON.stringify(f)} is damaged or unreadable; it is kept but not loaded`);
    this.damaged.add(f.slice(0, -'.json'.length));
  }

  /** True when a file named after this id exists but could not be loaded. */
  isDamaged(id: string): boolean {
    return this.damaged.has(id);
  }

  /**
   * The slim stand-in for `r`, parsed unchanged from `bytes` (its own `<id>.json`), or null to keep
   * it in full: while preparing, or when its summary cannot be built (history then fails on it as before).
   */
  private slim(r: GateRequest, bytes: Buffer): SlimRequest | null {
    if (!isResolved(r.status) || r.preparing !== undefined || typeof r.id !== 'string' || !/^[0-9a-f]{12}$/.test(r.id)) return null;
    let summary: InboxSummary;
    try { summary = inboxSummary(r); } catch { return null; }
    if (typeof r.type !== 'string' || typeof r.repo !== 'string' || typeof r.createdAt !== 'string' || typeof r.updatedAt !== 'string') return null;
    const unknown = unknownWrite(r), made = madeWrite(r);
    const s: SlimRequest = {
      id: r.id, type: r.type, repo: r.repo, status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt, summary,
      ...(r.lfs !== undefined ? { lfs: r.lfs } : {}),
      ...(r.fetchResult !== undefined ? { fetchResult: r.fetchResult } : {}),
      ...(unknown ? { unknownWrite: unknown } : {}),
      ...(made ? { madeWrite: made } : {}),
    };
    slimRequests.add(s);
    this.slimDigests.set(s, { sha256: createHash('sha256').update(bytes).digest('base64'), bytes: bytes.length });
    return s;
  }

  /**
   * The full request. A slim request is read back from its file (synchronously, so no caller sees
   * the store change in between) and must be byte for byte the file load() parsed; otherwise this
   * throws and the request stays listed in history. Recently read requests are cached.
   */
  get(id: string): GateRequest | undefined {
    const r = this.items.get(id);
    return isSlim(r) ? this.full(r) : r;
  }

  /** The request as memory holds it, without reading a slim one's file: for checks of list fields only. */
  peek(id: string): StoredRequest | undefined {
    return this.items.get(id);
  }

  private full(s: SlimRequest): GateRequest {
    const cached = this.fullCache.get(s.id);
    if (cached) {
      this.fullCache.delete(s.id);
      this.fullCache.set(s.id, cached);
      return cached;
    }
    const fail = (why: string) => new Error(`request ${s.id} could not be read from its file (${why}); it is kept in history`);
    const expected = this.slimDigests.get(s)!;
    // Read synchronously, so the file must not be able to block: no symbolic link (O_NOFOLLOW), no FIFO
    // or device (O_NONBLOCK, then a regular file check), and no more bytes than load() parsed.
    let bytes: Buffer, fd: number | undefined;
    try {
      fd = openSync(join(paths.requests, `${s.id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw fail('the file is not a regular file');
      if (stat.size !== expected.bytes) throw fail('the file changed on disk since the daemon started');
      bytes = Buffer.alloc(expected.bytes);
      let read = 0;
      while (read < bytes.length) { const n = readSync(fd, bytes, read, bytes.length - read, read); if (n === 0) break; read += n; }
      if (read !== bytes.length) throw fail('the file changed on disk since the daemon started');
    } catch (e) {
      if (e instanceof Error && e.message.startsWith(`request ${s.id} could not be read`)) throw e;
      throw fail((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'the file is missing' : 'the file is unreadable');
    } finally { if (fd !== undefined) closeSync(fd); }
    if (createHash('sha256').update(bytes).digest('base64') !== expected.sha256) throw fail('the file changed on disk since the daemon started');
    let r: GateRequest;
    try { r = JSON.parse(bytes.toString('utf8')) as GateRequest; }
    catch { throw fail('the file is not valid JSON'); }
    this.fullCache.set(s.id, r);
    if (this.fullCache.size > FULL_CACHE_SIZE) this.fullCache.delete(this.fullCache.keys().next().value!);
    return r;
  }

  list(): StoredRequest[] {
    return [...this.items.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Every visible request, unsorted; for scans that filter before sorting. */
  values(): IterableIterator<StoredRequest> {
    return this.items.values();
  }

  /** Like list(), restricted to the requests that pass `keep`, filtered before sorting. */
  listWhere<T extends StoredRequest>(keep: (r: StoredRequest) => r is T): T[];
  listWhere(keep: (r: StoredRequest) => boolean): StoredRequest[];
  listWhere(keep: (r: StoredRequest) => boolean): StoredRequest[] {
    const out: StoredRequest[] = [];
    for (const r of this.items.values()) if (keep(r)) out.push(r);
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Requests that are pending or approved (never slim), in list() order. */
  active(): GateRequest[] {
    return this.listWhere((r): r is GateRequest => r.status === 'pending' || r.status === 'approved');
  }

  /** Pending requests (never slim), in list() order. */
  pending(): GateRequest[] {
    return this.listWhere((r): r is GateRequest => r.status === 'pending');
  }

  /** Every request in full, in list() order, reading each slim request's file: for tests and dev tools, never the daemon. */
  listFull(): GateRequest[] {
    return this.list().map((r) => isSlim(r) ? this.full(r) : r);
  }

  /**
   * Every stored request linked to the seeds through stored references (as linkedGroup in
   * history.ts), in full and in list() order. Recovery checks read only a request's own family,
   * which this always contains, so they need not read every resolved request's file.
   */
  linkedFull(seeds: Iterable<string>): GateRequest[] {
    const seen = new Set<string>(), queue: string[] = [];
    for (const id of seeds) if (!seen.has(id)) { seen.add(id); queue.push(id); }
    for (let i = 0; i < queue.length; i++) {
      for (const next of [...this.references(queue[i]), ...this.referrers(queue[i])]) {
        if (!seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    return this.listWhere((r) => seen.has(r.id)).map((r) => isSlim(r) ? this.full(r) : r);
  }

  /** Ids of stored requests that name `id` (recovery, creation recovery, release replacement links). */
  referrers(id: string): string[] {
    return [...(this.referrersOf.get(id) ?? [])];
  }

  /** Ids `id` names, as indexed at its last load or save. */
  references(id: string): string[] {
    return this.referencesOf.get(id) ?? [];
  }

  /** Terminal state still being published; its request must not be deleted. */
  isHeld(id: string): boolean {
    return this.held.has(id);
  }

  /**
   * When the request last changed, in ms. A request that load() failed closed counts from that
   * moment, since its saved updatedAt is older and the human may not have seen the failure.
   */
  lastChanged(r: StoredRequest): number {
    const updated = Date.parse(r.updatedAt);
    const loaded = this.resolvedAtLoad.get(r.id);
    return loaded === undefined ? updated : Math.max(Number.isFinite(updated) ? updated : 0, loaded);
  }

  /** Requests that load() failed closed and that were not saved since: their files still have the old status. */
  failedAtLoad(): string[] {
    return [...this.resolvedAtLoad.keys()];
  }

  /** Set when history retention deleted the request during this daemon run. */
  deletedInfo(id: string): DeletedRequest | undefined {
    return this.removed.get(id);
  }

  private index(r: GateRequest): void {
    this.unindex(r.id);
    const refs = requestReferences(r);
    if (!refs.length) return;
    this.referencesOf.set(r.id, refs);
    for (const to of refs) {
      let set = this.referrersOf.get(to);
      if (!set) this.referrersOf.set(to, set = new Set());
      set.add(r.id);
    }
  }

  private unindex(id: string): void {
    for (const to of this.referencesOf.get(id) ?? []) {
      const set = this.referrersOf.get(to);
      set?.delete(id);
      if (set && !set.size) this.referrersOf.delete(to);
    }
    this.referencesOf.delete(id);
  }

  /** Throws when delete() would refuse this request, so callers can check before removing its other state. */
  assertDeletable(id: string): void {
    if (this.held.has(id)) throw new Error('terminal publication in progress');
    if (!/^[0-9a-f]{12}$/.test(id)) throw new Error('request file is not named after its id; kept');
  }

  /**
   * Remove a request's file and in-memory copy (history retention only; the caller checks
   * eligibility under the request's lock). It is hidden from readers first, so no new save can
   * revive it, then queued writes finish, then the file goes. If the file cannot be removed the
   * request is restored and the error rethrown, so memory and disk never disagree.
   */
  async delete(id: string, retentionDays: number | null): Promise<void> {
    const r = this.items.get(id);
    if (!r) return;
    this.assertDeletable(id);
    this.items.delete(id);
    this.remember(id, { deletedAt: new Date().toISOString(), retentionDays });
    await (this.writes.get(id) ?? Promise.resolve()).catch(() => {});
    try {
      await rm(join(paths.requests, `${id}.json`), { force: true });
    } catch (e) {
      this.removed.delete(id);
      this.items.set(id, r);
      throw e;
    }
    this.writes.delete(id);
    this.fullCache.delete(id);
    this.unindex(id);
    this.resolvedAtLoad.delete(id);
  }

  private remember(id: string, info: DeletedRequest): void {
    this.removed.set(id, info);
    if (this.removed.size > MAX_REMEMBERED_DELETIONS) this.removed.delete(this.removed.keys().next().value!);
  }

  /**
   * Detach the visible request before Gate mutates its terminal state. Terminal
   * saves still reach disk, but neither readers nor listeners see them until
   * Gate's persistence/identity guards have returned. Keep the existing mutable
   * working object for executors; detaching only at this boundary avoids changing
   * preparation, cancellation and execution guard semantics.
   *
   * A failed execution must remain visible even when its failure cannot be saved:
   * the last on-disk approved checkpoint is failed closed by load() on restart.
   */
  holdTerminalPublication(r: GateRequest): () => void {
    const id = r.id;
    if (this.held.has(id)) throw new Error('terminal publication already in progress');
    const hold: { persisted?: string } = {};
    this.items.set(id, structuredClone(this.get(id) ?? r));
    this.held.set(id, hold);
    return () => {
      if (this.held.get(id) !== hold) throw new Error('terminal publication already released');
      const data = JSON.stringify(r, null, 2);
      if (r.id !== id || (r.status !== 'failed' && (!['done', 'rejected', 'cancelled'].includes(r.status) || hold.persisted !== data))) {
        throw new Error('terminal success has not been persisted');
      }
      const published = JSON.parse(data) as GateRequest;
      this.items.set(id, published);
      this.held.delete(id);
      this.notify(published);
    };
  }

  private notify(r: GateRequest): void {
    // Events describe a published snapshot, never a subsequently mutated executor
    // object. Share one detached snapshot so many waiters do not copy large results.
    const event = structuredClone(r);
    for (const l of this.listeners) l(event);
  }

  /** `quiet` keeps updatedAt, which history shows as the time a request finished: for housekeeping only. */
  async save(r: GateRequest, logMsg?: string, { publishAfterPersist = false, quiet = false } = {}): Promise<void> {
    // A deleted request stays deleted: a late save from an old reference must not write it back.
    if (this.removed.has(r.id)) throw new Error(`request ${r.id} was deleted by history retention`);
    if (!quiet) r.updatedAt = new Date().toISOString();
    if (r.status === 'done') this.latest = Math.max(this.latest, Date.parse(r.updatedAt) || 0);
    this.nameLoss(r, Date.parse(r.updatedAt));
    if (logMsg) r.log.push({ at: r.updatedAt, msg: logMsg });
    if (!publishAfterPersist && !this.held.has(r.id)) { this.items.set(r.id, r); this.fullCache.delete(r.id); }
    this.index(r);
    this.resolvedAtLoad.delete(r.id);
    const file = join(paths.requests, `${r.id}.json`);
    const data = JSON.stringify(r, null, 2);
    // Writes for one request are queued so an older snapshot never lands after a newer one.
    const prev = this.writes.get(r.id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => writeDurable(file, data));
    this.writes.set(r.id, next);
    await next;
    // Draft intent edits pass detached copies: a failed write must expose neither
    // the edited destination nor its approval revision to readers or approvers.
    if (this.removed.has(r.id)) return;
    if (publishAfterPersist && !this.held.has(r.id)) { this.items.set(r.id, r); this.fullCache.delete(r.id); }
    const hold = this.held.get(r.id);
    if (hold) hold.persisted = data;
    else this.notify(JSON.parse(data) as GateRequest);
  }

  onChange(fn: (r: GateRequest) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
