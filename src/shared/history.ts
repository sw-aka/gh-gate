import type { GateRequest, RequestStatus } from './types.ts';
import type { InboxSummary } from './inbox.ts';

/** Requests that still need a human or are executing. The inbox shows only these. */
export const ACTIVE_STATUSES: readonly RequestStatus[] = ['pending', 'approved'];
/** Resolved requests: history, and the only ones retention may delete. */
export const RESOLVED_STATUSES = ['done', 'rejected', 'cancelled', 'failed'] as const;
export type ResolvedStatus = typeof RESOLVED_STATUSES[number];
export const isActive = (status: unknown): boolean => ACTIVE_STATUSES.includes(status as RequestStatus);
export const isResolved = (status: unknown): status is ResolvedStatus => RESOLVED_STATUSES.includes(status as ResolvedStatus);

/** Retention periods the human can choose, in days; null keeps history forever. */
export const RETENTION_CHOICES: readonly (number | null)[] = [7, 30, 90, 365, null];
export const DEFAULT_RETENTION_DAYS = 30;
export const HISTORY_SEARCH_LIMIT = 256;
export const HISTORY_PAGE_DEFAULT = 50;
export const HISTORY_PAGE_MAX = 200;
export const HISTORY_FACET_LIMIT = 500;

const ID_RE = /^[0-9a-f]{12}$/;

/**
 * Every id of another request that this request stores. Retention keeps a request while any
 * other stored request names it, and deletes a linked group only as a whole.
 * - recovery.sourceId: a recovery request names the failed request it recovers.
 * - creationRecovery.sourceId, prCreationRecovery.sourceId: PR creation recovery lineage.
 * - operation.releaseNotes/releaseUpload/releaseDelete predecessor and successor: a private
 *   release replacement and the request it replaced name each other.
 */
export function requestReferences(r: GateRequest): string[] {
  const op = r.operation as any;
  const values = [
    r.recovery?.sourceId,
    r.creationRecovery?.sourceId,
    r.prCreationRecovery?.sourceId,
    op?.releaseNotes?.predecessor, op?.releaseNotes?.successor,
    op?.releaseUpload?.predecessor, op?.releaseUpload?.successor,
    op?.releaseDelete?.predecessor, op?.releaseDelete?.successor,
  ];
  return [...new Set(values.filter((v): v is string => typeof v === 'string' && ID_RE.test(v) && v !== r.id))];
}

// Same escaping as ui/inbox.js label(): control and bidi characters become visible \uXXXX text.
function label(value: unknown, max = 1024): string {
  return typeof value === 'string' ? value.slice(0, max).replace(/[\x00-\x1f\x7f-\x9f​-‏‪-‮⁠-⁯﻿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).slice(0, max) : '';
}

const savedFork = (s: InboxSummary) => s.type === 'repo.fork' ? s.operation?.savedFork ?? null : null;

/** The repository the inbox shows for a row (a fork's or sync's destination), as ui/inbox.js repository(). */
export function summaryRepository(s: InboxSummary): string {
  const fork = savedFork(s);
  if (fork) return fork.destination;
  return s.type === 'repo.sync' ? s.operation?.savedDestination ?? s.repo : s.repo;
}

/** The row title, as ui/inbox.js title(). */
export function summaryTitle(s: InboxSummary): string {
  const fork = savedFork(s);
  if (fork) return `Fork ${fork.source} → ${fork.destination}`;
  return s.draft?.title || s.operation?.draft?.title || s.operation?.spec.title || '(no title)';
}

/** Lower-case search text, built from the same summary fields as the inbox search in ui/inbox.js. */
export function summarySearchText(s: InboxSummary): string {
  const directory = label(s.agent?.cwd, 1024);
  const argv = Array.isArray(s.agent?.argv) ? s.agent.argv.slice(0, 3) : [];
  const command = argv.map((part) => label(part, 96)).filter(Boolean).join(' ').slice(0, 384);
  return `${summaryRepository(s)} ${s.repo} ${s.type} ${s.id} ${summaryTitle(s)} ${s.operation?.target ?? s.head ?? ''} ${directory} ${command}`.toLowerCase();
}

/** Newest first by updatedAt, then id. Plain code-unit comparison, so the order is total and stable. */
export function compareHistory(a: { updatedAt: string; id: string }, b: { updatedAt: string; id: string }): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}

export interface HistoryCursor { updatedAt: string; id: string }

export function encodeCursor(c: HistoryCursor): string {
  return Buffer.from(JSON.stringify([c.updatedAt, c.id]), 'utf8').toString('base64url');
}

/** Null for anything that is not a cursor this server produced. */
export function decodeCursor(value: string): HistoryCursor | null {
  if (value.length > 200 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const data = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Array.isArray(data) || data.length !== 2) return null;
    const [updatedAt, id] = data;
    if (typeof updatedAt !== 'string' || updatedAt.length > 64 || typeof id !== 'string' || !ID_RE.test(id)) return null;
    return { updatedAt, id };
  } catch { return null; }
}
