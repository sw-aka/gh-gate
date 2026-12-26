// Inbox scope, paged history and history retention (deletion of old resolved requests).
// The rules are also written down in the guide on history; keep the two in step.

import { HttpError } from './gate.ts';
import { isSlim, type Store, type StoredRequest } from './store.ts';
import type { GateRequest } from '../shared/types.ts';
import { inboxSummary, type InboxSummary } from '../shared/inbox.ts';
import { REPO_RE } from '../shared/validate.ts';
import {
  DEFAULT_RETENTION_DAYS, HISTORY_FACET_LIMIT, HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX, HISTORY_SEARCH_LIMIT, RESOLVED_STATUSES, RETENTION_CHOICES,
  compareHistory, decodeCursor, encodeCursor, isActive, isResolved, summaryRepository, summarySearchText,
  type HistoryCursor, type ResolvedStatus,
} from '../shared/history.ts';
import { HistoryClock, HistorySettings, HistorySettingsError, type HistoryClockData, type HistorySettingsData } from './history-settings.ts';

export const DAY_MS = 24 * 3600_000;
export const PURGE_INTERVAL_MS = 3600_000;
/** The wall clock moving this far past the previous purge attempt counts as a jump: see clockSettled. */
export const CLOCK_JUMP_MS = DAY_MS;
/** After a jump, deletion waits until the clock has stayed in place this long. Shorter than the purge interval. */
export const CLOCK_SETTLE_MS = 50 * 60_000;

// ---- Inbox and history reads ----------------------------------------------------------------

interface Row { updatedAt: string; status: string; summary: InboxSummary; text: string; repository: string }
// Stored requests are replaced on most saves; a row is reused only while updatedAt and status match.
const rows = new WeakMap<StoredRequest, Row>();
function row(r: StoredRequest): Row {
  const cached = rows.get(r);
  if (cached && cached.updatedAt === r.updatedAt && cached.status === r.status) return cached;
  // A slim request carries the summary load() built from its full request.
  const summary = isSlim(r) ? r.summary : inboxSummary(r);
  const fresh = { updatedAt: r.updatedAt, status: r.status, summary, text: summarySearchText(summary), repository: summaryRepository(summary) };
  rows.set(r, fresh);
  return fresh;
}

/** GET /api/inbox: pending and approved requests only, newest created first (the order of Store.list()). */
export function inboxRows(store: Store): InboxSummary[] {
  return store.listWhere((r) => isActive(r.status)).map((r) => row(r).summary);
}

export interface HistoryQuery {
  limit: number;
  before: HistoryCursor | null;
  q: string;
  status: ResolvedStatus | null;
  repo: string | null;
  type: string | null;
  /** `asked` leaves out reads that nobody was asked about, `automatic` lists only them. */
  reads: 'asked' | 'automatic' | null;
}

const PARAMS = new Set(['limit', 'before', 'q', 'status', 'repo', 'type', 'reads']);
const TYPE_RE = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/;

/** Parse GET /api/history parameters. Empty values mean "not given"; anything else invalid is a 400. */
export function parseHistoryQuery(params: URLSearchParams): HistoryQuery {
  for (const key of params.keys()) {
    if (!PARAMS.has(key)) throw new HttpError(400, `unknown history parameter: ${key.slice(0, 32)}`);
    if (params.getAll(key).length !== 1) throw new HttpError(400, `give ${key} at most once`);
  }
  const get = (key: string) => params.get(key) || null;
  const limitText = get('limit');
  let limit = HISTORY_PAGE_DEFAULT;
  if (limitText !== null) {
    if (!/^\d{1,3}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > HISTORY_PAGE_MAX) throw new HttpError(400, `limit must be 1 to ${HISTORY_PAGE_MAX}`);
    limit = Number(limitText);
  }
  const beforeText = get('before');
  const before = beforeText === null ? null : decodeCursor(beforeText);
  if (beforeText !== null && !before) throw new HttpError(400, 'invalid history cursor');
  const q = params.get('q') ?? '';
  if (q.length > HISTORY_SEARCH_LIMIT) throw new HttpError(400, `search text is limited to ${HISTORY_SEARCH_LIMIT} characters`);
  const status = get('status');
  if (status !== null && !isResolved(status)) throw new HttpError(400, `status must be one of ${RESOLVED_STATUSES.join(', ')}`);
  const repo = get('repo');
  if (repo !== null && (repo.length > 200 || !REPO_RE.test(repo))) throw new HttpError(400, 'repo must be owner/name');
  const type = get('type');
  if (type !== null && (type.length > 64 || !TYPE_RE.test(type))) throw new HttpError(400, 'invalid request type');
  const reads = get('reads');
  if (reads !== null && reads !== 'asked' && reads !== 'automatic') throw new HttpError(400, 'reads must be asked or automatic');
  return { limit, before, reads, q: q.toLowerCase(), status: status as ResolvedStatus | null, repo, type };
}

/** `automaticReads` counts all reads nobody was asked about; `total` and `matching` follow the `reads` choice. */
export interface HistoryPage { items: InboxSummary[]; next: string | null; total: number; matching: number; automaticReads: number }

/**
 * Resolved requests, newest first by updatedAt then id. The cursor is the last row's sort key, so
 * a page continues after it however many newer requests resolve in between (they sort before it).
 */
export function historyPage(store: Store, query: HistoryQuery): HistoryPage {
  let total = 0, matching = 0, automaticReads = 0;
  const after: StoredRequest[] = [];
  for (const r of store.values()) {
    if (!isResolved(r.status)) continue;
    const automatic = row(r).summary.automatic !== undefined;
    if (automatic) automaticReads++;
    if (query.reads && automatic !== (query.reads === 'automatic')) continue;
    total++;
    if (query.status && r.status !== query.status) continue;
    if (query.type && r.type !== query.type) continue;
    if (query.repo || query.q) {
      const x = row(r);
      if (query.repo && x.repository !== query.repo) continue;
      if (query.q && !x.text.includes(query.q)) continue;
    }
    matching++;
    if (query.before && compareHistory(r, query.before) <= 0) continue;
    after.push(r);
  }
  after.sort(compareHistory);
  const page = after.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => row(r).summary),
    next: after.length > query.limit && last ? encodeCursor({ updatedAt: last.updatedAt, id: last.id }) : null,
    total, matching, automaticReads,
  };
}

export interface HistoryFacets { repos: string[]; types: string[]; statuses: Record<ResolvedStatus, number> }

export function historyFacets(store: Store): HistoryFacets {
  const repos = new Set<string>(), types = new Set<string>();
  const statuses = Object.fromEntries(RESOLVED_STATUSES.map((s) => [s, 0])) as Record<ResolvedStatus, number>;
  for (const r of store.values()) {
    if (!isResolved(r.status)) continue;
    statuses[r.status]++;
    repos.add(row(r).repository);
    if (typeof r.type === 'string') types.add(r.type);
  }
  const sorted = (set: Set<string>) => [...set].sort().slice(0, HISTORY_FACET_LIMIT);
  return { repos: sorted(repos), types: sorted(types), statuses };
}

// ---- Retention --------------------------------------------------------------------------------

/**
 * A request's own eligibility: resolved, last updated more than `days` days before `now`
 * (exactly `days` days is kept), not preparing, and not holding its terminal publication. A
 * request load() failed closed counts from daemon start (Store.lastChanged).
 */
export function ownEligible(store: Store, r: StoredRequest, now: number, days: number): boolean {
  if (!isResolved(r.status) || r.preparing || store.isHeld(r.id)) return false;
  const changed = store.lastChanged(r);
  return Number.isFinite(changed) && now - changed > days * DAY_MS;
}

/**
 * Every request linked to `id` through stored references, in either direction, followed
 * transitively. Ids no longer stored still connect the requests that name them (recovery siblings
 * of a missing source stay one group). Returns the stored members only.
 */
export function linkedGroup(store: Store, id: string): StoredRequest[] {
  const seen = new Set([id]), queue = [id], members: StoredRequest[] = [];
  for (let i = 0; i < queue.length; i++) {
    const at = queue[i];
    // Eligibility reads list fields only, so slim requests are not read from their files.
    const r = store.peek(at);
    if (r) members.push(r);
    for (const next of [...store.references(at), ...store.referrers(at)]) {
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return members;
}

/**
 * Groups of request ids that may be deleted now: each group is a whole linked group whose every
 * stored member is eligible on its own. A group with one member that must stay is kept entirely.
 */
export function selectPurge(store: Store, now: number, days: number): string[][] {
  const groups: string[][] = [], decided = new Set<string>();
  for (const r of store.values()) {
    if (decided.has(r.id) || !ownEligible(store, r, now, days)) continue;
    const members = linkedGroup(store, r.id);
    for (const m of members) decided.add(m.id);
    if (members.every((m) => ownEligible(store, m, now, days))) groups.push(members.map((m) => m.id));
  }
  return groups;
}

/** Reads of public repositories without asking that are kept; more would only fill the disk with public facts. */
export const PUBLIC_READS_KEPT = 2000;
/**
 * The older ones beyond that, whatever the retention period. Only these: an agent can make as many as it
 * wants, and must not be able to push the record of a private read out of History with them.
 */
export function selectPublicOverflow(store: Store, keep = PUBLIC_READS_KEPT): string[] {
  return store.listWhere((r) => isResolved(r.status) && row(r).summary.automatic === 'public' && !store.isHeld(r.id)).sort(compareHistory).slice(keep).map((r) => r.id);
}

/** What retention needs from Gate: delete one request under its locks after re-checking it. */
export interface RetentionTarget {
  store: Store;
  historyRetentionDays?: number | null;
  deleteHistoryRequest(id: string, stillEligible: (r: StoredRequest) => boolean, retentionDays: number): Promise<boolean>;
}

export interface RetentionClock {
  now(): number;
  /** Run fn every ms milliseconds until cancelled. */
  every(ms: number, fn: () => void): { cancel(): void };
}

export const systemClock: RetentionClock = {
  now: () => Date.now(),
  every(ms, fn) {
    const timer = setInterval(fn, ms);
    timer.unref();
    return { cancel: () => clearInterval(timer) };
  },
};

export class HistoryRetention {
  private chain: Promise<unknown> = Promise.resolve();
  private timer: { cancel(): void } | null = null;
  readonly clockState: HistoryClock;
  /** The last clock observation, used when the saved one cannot be read back or written. */
  private remembered: HistoryClockData | null = null;
  /** The last save of the clock observation failed, so the file is older than `remembered`. */
  private unsaved = false;
  readonly target: RetentionTarget;
  readonly settings: HistorySettings;
  readonly clock: RetentionClock;
  private log: (...args: unknown[]) => void;

  constructor(target: RetentionTarget, opts: { settings?: HistorySettings; clock?: RetentionClock; log?: (...args: unknown[]) => void } = {}) {
    this.target = target;
    this.settings = opts.settings ?? new HistorySettings();
    this.clockState = new HistoryClock();
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? ((...args) => console.error(...args));
  }

  /** Daemon start, after Store.load(): purge once, then every hour. Never throws. */
  async start(): Promise<number> {
    const deleted = await this.purge();
    this.timer ??= this.clock.every(PURGE_INTERVAL_MS, () => { void this.purge(); });
    return deleted;
  }

  stop(): void { this.timer?.cancel(); this.timer = null; }

  async current(): Promise<HistorySettingsData & { choices: (number | null)[] }> {
    try {
      const saved = await this.settings.read();
      this.target.historyRetentionDays = saved.historyRetentionDays;
      return { ...saved, choices: [...RETENTION_CHOICES] };
    } catch (e) { throw e instanceof HistorySettingsError ? new HttpError(e.status, e.message) : e; }
  }

  /** PUT /api/settings: validate, save, apply at once. */
  async update(body: unknown): Promise<HistorySettingsData & { choices: (number | null)[]; deleted: number; postponed?: true }> {
    let parsed: HistorySettingsData;
    try { parsed = HistorySettings.parse(body); } catch (e) { throw e instanceof HistorySettingsError ? new HttpError(e.status, e.message) : e; }
    const saved = await this.settings.write(parsed);
    this.target.historyRetentionDays = saved.historyRetentionDays;
    const { deleted, postponed } = await this.purgeDetailed();
    // `postponed`: nothing was deleted yet because the system clock jumped; an hourly run will.
    return { ...saved, choices: [...RETENTION_CHOICES], deleted, ...(postponed ? { postponed: true } : {}) };
  }

  /** One purge at a time. Returns how many requests were deleted. Errors are logged, never thrown. */
  purge(): Promise<number> { return this.purgeDetailed().then((r) => r.deleted); }

  purgeDetailed(): Promise<{ deleted: number; postponed: boolean }> {
    const run = this.chain.catch(() => {}).then(() => this.purgeNow());
    this.chain = run;
    return run.catch((e) => { this.log('history retention:', e); return { deleted: 0, postponed: false }; });
  }

  /**
   * Deleting on a wrong clock cannot be undone, so a wall clock that moved more than a day past the
   * previous purge attempt (a bad time sync, or the Mac was off for days) postpones deletion until
   * CLOCK_SETTLE_MS have passed on that clock without another such move. Smaller moves, such as a
   * night of sleep, could at most delete a request a day early and are ignored. The observation is
   * saved, so a jump while the daemon was down is seen too. Returns false while deletion is postponed.
   */
  private async clockSettled(now: number): Promise<boolean> {
    let saved = await this.clockState.read();
    // What this process saw itself is newer than the file when the file is missing or unreadable,
    // or when the last save failed: a stale file would otherwise look like a jump at every run.
    if (this.remembered && (saved === 'invalid' || saved === 'none' || this.unsaved)) saved = this.remembered;
    let jumpSeenAt: number | null = null, trustedAt: number | null = null;
    if (saved === 'invalid') jumpSeenAt = now;
    else if (saved !== 'none') {
      if (saved.jumpSeenAt !== null) {
        const waited = now - saved.jumpSeenAt;
        trustedAt = saved.trustedAt;
        if (waited >= 0 && waited < CLOCK_SETTLE_MS) jumpSeenAt = saved.jumpSeenAt; // still settling
        else if (waited > CLOCK_JUMP_MS) jumpSeenAt = now; // it jumped again
        // The clock was put back. The jump is gone only when the clock is again within a day of the
        // last time it was believed; put back part of the way, it is still wrong and the wait restarts.
        else if (waited < 0 && !(trustedAt !== null && now - trustedAt <= CLOCK_JUMP_MS)) jumpSeenAt = now;
      } else if (now - saved.lastRun > CLOCK_JUMP_MS) { jumpSeenAt = now; trustedAt = saved.lastRun; }
    }
    this.remembered = { lastRun: now, jumpSeenAt, trustedAt: jumpSeenAt === null ? null : trustedAt };
    try { await this.clockState.write(this.remembered); this.unsaved = false; }
    catch (e) { this.unsaved = true; this.log('history retention: could not save the clock observation:', (e as Error).message); }
    return jumpSeenAt === null;
  }

  private async purgeNow(): Promise<{ deleted: number; postponed: boolean }> {
    const now = this.clock.now();
    // Observed on every run, also while history is kept forever, so the next period starts from a known time.
    const settled = await this.clockSettled(now);
    let days: number | null;
    try { days = (await this.settings.read()).historyRetentionDays; }
    catch (e) { this.log('history retention skipped:', (e as Error).message); return { deleted: 0, postponed: false }; }
    this.target.historyRetentionDays = days;
    for (const id of selectPublicOverflow(this.target.store)) {
      await this.target.deleteHistoryRequest(id, (r) => isResolved(r.status), days ?? DEFAULT_RETENTION_DAYS)
        .catch((e) => this.log(`history retention: could not delete request ${id}:`, (e as Error)?.message ?? e));
    }
    if (days === null) return { deleted: 0, postponed: false };
    if (!settled) {
      this.log('history retention postponed: the system clock moved by more than a day since the last run');
      return { deleted: 0, postponed: true };
    }
    const store = this.target.store;
    let deleted = 0;
    for (const group of selectPurge(store, now, days)) {
      const planned = new Set(group);
      // Checked again under each request's locks: the group must be unchanged apart from members already deleted.
      const stillEligible = (r: StoredRequest) => ownEligible(store, r, now, days!)
        && linkedGroup(store, r.id).every((m) => planned.has(m.id) && ownEligible(store, m, now, days!));
      for (const id of group) {
        try {
          if (await this.target.deleteHistoryRequest(id, stillEligible, days)) deleted++;
        } catch (e) {
          // The rest of this group stays (it may still name this request); other groups continue.
          this.log(`history retention: could not delete request ${id}:`, (e as Error)?.message ?? e);
          break;
        }
      }
    }
    if (deleted) this.log(`history retention: deleted ${deleted} resolved request${deleted === 1 ? '' : 's'} older than ${days} days`);
    return { deleted, postponed: false };
  }
}
