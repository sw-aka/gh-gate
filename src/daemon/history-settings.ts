import { constants } from 'node:fs';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { gateHome, paths } from '../shared/paths.ts';
import { DEFAULT_RETENTION_DAYS, RETENTION_CHOICES } from '../shared/history.ts';

/** Human-only history settings, stored next to automatic-approvals.json and never reachable through the agent socket. */
export interface HistorySettingsData { historyRetentionDays: number | null }
interface SettingsFile { version: 1; historyRetentionDays: number | null }

export class HistorySettingsError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const LIMIT = 4096;
const exactly = (v: any, keys: string[]) => v && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const choice = (v: unknown): v is number | null => RETENTION_CHOICES.includes(v as number | null);

export class HistorySettings {
  private writes: Promise<unknown> = Promise.resolve();

  /** The saved setting; the default when none was ever saved. An unreadable or invalid file is an error, never a default. */
  async read(): Promise<HistorySettingsData> {
    let file;
    try {
      file = await open(paths.historySettings, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > LIMIT) throw new Error('invalid file');
      const bytes = await file.readFile();
      if (bytes.length > LIMIT) throw new Error('invalid file');
      const raw = JSON.parse(bytes.toString('utf8'));
      if (!exactly(raw, ['version', 'historyRetentionDays']) || raw.version !== 1 || !choice(raw.historyRetentionDays)) throw new Error('invalid settings');
      return { historyRetentionDays: raw.historyRetentionDays };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { historyRetentionDays: DEFAULT_RETENTION_DAYS };
      throw new HistorySettingsError(503, 'history settings are unreadable or invalid; nothing is deleted until they are saved again');
    } finally { await file?.close(); }
  }

  /** Validate a PUT body exactly: { historyRetentionDays: 7 | 30 | 90 | 365 | null }. */
  static parse(body: unknown): HistorySettingsData {
    if (!exactly(body, ['historyRetentionDays']) || !choice((body as any).historyRetentionDays)) {
      throw new HistorySettingsError(400, `want { historyRetentionDays: ${RETENTION_CHOICES.map(String).join(' | ')} }`);
    }
    return { historyRetentionDays: (body as any).historyRetentionDays };
  }

  /** Atomic write, mode 0600, one at a time. */
  write(settings: HistorySettingsData): Promise<HistorySettingsData> {
    const task = this.writes.catch(() => {}).then(async () => {
      const data: SettingsFile = { version: 1, historyRetentionDays: settings.historyRetentionDays };
      await mkdir(gateHome(), { recursive: true, mode: 0o700 });
      const tmp = `${paths.historySettings}.${randomBytes(12).toString('hex')}.tmp`;
      try { await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' }); await rename(tmp, paths.historySettings); }
      finally { await rm(tmp, { force: true }); }
      return { historyRetentionDays: data.historyRetentionDays };
    });
    this.writes = task;
    return task;
  }
}

/** What history retention remembers about the wall clock between runs and daemon restarts. */
export interface HistoryClockData {
  /** Wall-clock time of the last purge attempt. */
  lastRun: number;
  /** When a forward jump of the clock was first seen and not yet confirmed; null otherwise. */
  jumpSeenAt: number | null;
  /** The last purge attempt before that jump: the latest time the clock was believed. Null without a jump, or when unknown. */
  trustedAt: number | null;
}

/** `none`: never written. `invalid`: present but unreadable, which is treated like a clock jump. */
export class HistoryClock {
  async read(): Promise<HistoryClockData | 'none' | 'invalid'> {
    let file;
    try {
      file = await open(paths.historyClock, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > LIMIT) return 'invalid';
      const bytes = await file.readFile();
      if (bytes.length > LIMIT) return 'invalid';
      const raw = JSON.parse(bytes.toString('utf8'));
      // Files written before trustedAt existed have three keys; their trusted time is unknown.
      const time = (v: unknown) => v === null || Number.isFinite(v);
      if (!(exactly(raw, ['version', 'lastRun', 'jumpSeenAt']) || exactly(raw, ['version', 'lastRun', 'jumpSeenAt', 'trustedAt']))
        || raw.version !== 1 || !Number.isFinite(raw.lastRun) || !time(raw.jumpSeenAt) || !time(raw.trustedAt ?? null)) return 'invalid';
      return { lastRun: raw.lastRun, jumpSeenAt: raw.jumpSeenAt, trustedAt: raw.jumpSeenAt === null ? null : raw.trustedAt ?? null };
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'invalid';
    } finally { await file?.close(); }
  }

  async write(data: HistoryClockData): Promise<void> {
    await mkdir(gateHome(), { recursive: true, mode: 0o700 });
    const tmp = `${paths.historyClock}.${randomBytes(12).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify({ version: 1, lastRun: data.lastRun, jumpSeenAt: data.jumpSeenAt, trustedAt: data.trustedAt }), { mode: 0o600, flag: 'wx' });
      await rename(tmp, paths.historyClock);
    } finally { await rm(tmp, { force: true }); }
  }
}
