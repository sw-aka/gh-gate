import type { GateRequest, RequestStatus } from './types.ts';
// The page's own risk table and object names, so a row never disagrees with the page it opens.
import { riskWords } from '../../ui/risk.js';
import { objectLabel, objectTitle } from '../../ui/screen.js';

/** Read-only presentation data, never a saved draft or an approval contract. */
export interface InboxSummary {
  id: string;
  type: string;
  repo: string;
  status: RequestStatus;
  createdAt: string;
  updatedAt: string;
  head?: string;
  headRepo?: string;
  draft: { title: string; base?: string; draft?: boolean };
  operation?: {
    target: string;
    savedDestination?: string;
    savedFork?: { source: string; destination: string };
    spec: { group: NonNullable<GateRequest['operation']>['spec']['group']; title: string };
    draft?: { title: string };
  };
  /** Unverified claimed context, bounded to the inbox's existing display limits. */
  agent: { cwd: string; argv: string[] };
  commitCount: number;
  /** What the request acts on ("secret NPM_TOKEN", "pull request #42") and that item's title. Agent or GitHub text. */
  object?: string;
  objectTitle?: string;
  /** A read that nobody was asked about, and why it was allowed. */
  automatic?: 'rule' | 'public' | 'all-repositories';
  /** Until when the content of such a read is kept; absent once it was deleted. */
  readResultUntil?: string;
  /** Only on a waiting request that is hard or impossible to undo. */
  danger?: 'Cannot be undone' | 'Hard to undo';
}

const text = (value: unknown, limit: number): string => typeof value === 'string' ? value.slice(0, limit) : '';

/** A saved request of any age must stay listed; one whose risk cannot be read is never shown as harmless. */
function summaryRisk(request: GateRequest): Pick<InboxSummary, 'object' | 'objectTitle' | 'danger'> {
  const attempt = <T>(read: () => T, fallback: T): T => { try { return read(); } catch { return fallback; } };
  const object = request.type === 'pr.create' ? '' : text(attempt(() => objectLabel(request), null), 600);
  const title = text(attempt(() => objectTitle(request), null), 256);
  const danger = request.status !== 'pending' ? null
    : attempt(() => riskWords(request.type, request.operation?.draft ?? {}, request), 'Hard to undo') as InboxSummary['danger'] | null;
  return { ...(object ? { object } : {}), ...(title ? { objectTitle: title } : {}), ...(danger ? { danger } : {}) };
}

function automaticRead(request: GateRequest): Pick<InboxSummary, 'automatic' | 'readResultUntil'> {
  const source = request.automaticApproval?.source;
  if (!READS.has(request.type) || !source || source === 'always-allow') return {};
  return { automatic: source, ...(typeof request.readResultUntil === 'string' ? { readResultUntil: request.readResultUntil } : {}) };
}
const READS = new Set(['repo.read', 'repo.fetch', 'project.read']);

/** Explicit projection: do not spread stored objects or consult GitHub/Store here. */
export function inboxSummary(request: GateRequest): InboxSummary {
  const op = request.operation;
  const title = text(request.draft?.title, 1024);
  return {
    id: request.id,
    type: request.type,
    repo: request.repo,
    status: request.status,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
    ...(!op ? { head: text(request.head, 255) } : {}),
    ...(!op && request.type === 'pr.create' && request.headRepo ? { headRepo: text(request.headRepo, 200) } : {}),
    draft: {
      title,
      ...(!op ? { base: text(request.draft?.base, 255), draft: request.draft?.draft === true } : {}),
    },
    ...(op ? { operation: {
      target: text(op.target, 255),
      ...(request.type === 'repo.sync' ? { savedDestination: text(op.draft.destination, 200) } : {}),
      ...(request.type === 'repo.fork' && op.snapshot.repoFork ? { savedFork: { source: text(op.snapshot.repoFork.evidence.source.full_name, 200), destination: text(op.snapshot.repoFork.evidence.destination, 200) } } : {}),
      spec: { group: op.spec.group, title: text(op.spec.title, 1024) },
      // The common title has precedence. Only expose this fallback if it is used.
      ...(!title && typeof op.draft?.title === 'string' ? { draft: { title: text(op.draft.title, 1024) } } : {}),
    } } : {}),
    agent: {
      cwd: text(request.agent?.cwd, 1024),
      argv: Array.isArray(request.agent?.argv) ? request.agent.argv.slice(0, 3).map((part) => text(part, 96)) : [],
    },
    commitCount: Array.isArray(request.commits) ? request.commits.length : 0,
    ...automaticRead(request),
    ...summaryRisk(request),
  };
}
