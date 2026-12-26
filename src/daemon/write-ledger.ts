// What one execution sent to GitHub, noted where it is sent: the API transport, gh and git push.
// The error of a failed request does not tell enough. A write can work and a later read fail.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mayHaveApplied } from '../shared/github-errors.ts';
import type { GateRequest } from '../shared/types.ts';

type Answer = 'accepted' | 'refused';
/** `none`: nothing was sent. `refused`: GitHub refused everything. `maybe`: GitHub made a change or may have. */
export type WriteOutcome = 'none' | 'refused' | 'maybe';

class WriteLedger {
  #writes: { answer?: Answer }[] = [];
  note(): (answer: Answer) => void {
    const write: { answer?: Answer } = {};
    this.#writes.push(write);
    return (answer) => { write.answer = answer; };
  }
  outcome(): WriteOutcome {
    if (!this.#writes.length) return 'none';
    return this.#writes.every((write) => write.answer === 'refused') ? 'refused' : 'maybe';
  }
}
export type { WriteLedger };

const current = new AsyncLocalStorage<WriteLedger>();

/** Runs `work` with its own ledger. Everything it sends is noted there, also from queues it waits in. */
export function withWriteLedger<T>(work: (ledger: WriteLedger) => Promise<T>): Promise<T> {
  const ledger = new WriteLedger();
  return current.run(ledger, () => work(ledger));
}

/** Call right before a write is sent. Until the returned function names GitHub's answer, the outcome is unknown. */
export function noteWrite(): (answer: Answer) => void {
  return current.getStore()?.note() ?? (() => {});
}

/** GitHub answered, and the status says that it did nothing. A 408 can come after the change. */
export const refusedStatus = (status: number): boolean => status >= 400 && status < 500 && status !== 408;

const REFUSALS = new Set(['NOT_FOUND', 'FORBIDDEN', 'UNPROCESSABLE', 'INSUFFICIENT_SCOPES', 'RATE_LIMITED', 'UNAUTHENTICATED', 'STALE_DATA']);
/** A GraphQL answer comes with HTTP 200 also when GitHub refused the mutation: then every error has a known type and no result is set. */
export function refusedMutation(text: string): boolean {
  try {
    const answer = JSON.parse(text);
    return Array.isArray(answer?.errors) && answer.errors.length > 0
      && answer.errors.every((error: any) => REFUSALS.has(error?.type))
      && (answer.data === undefined || answer.data === null || Object.values(answer.data).every((value) => value === null));
  } catch { return false; }
}

const READS: readonly string[] = ['repo.read', 'repo.fetch', 'project.read'];

/** Differences that GitHub does not show or that mean nothing are left out: space around a text, line ends and the order of a list. */
function canonical(value: unknown): unknown {
  if (typeof value === 'string') {
    const text = value.replace(/\r\n?/g, '\n').trim();
    // A stack's plan is JSON inside a text.
    if (/^[[{]/.test(text)) try { return canonical(JSON.parse(text)); } catch { /* plain text */ }
    return text;
  }
  if (Array.isArray(value)) return [...new Set(value.map((v) => JSON.stringify(canonical(v))))].sort();
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, canonical(v)]));
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(canonical(value))).digest('base64');

/** Equal for two requests that ask for the same write: what the agent sent, not what the human edited. */
export function writeKey(r: GateRequest): string {
  const op = r.operation;
  const what = op
    ? [op.target, r.type === 'label.create' ? { ...op.original, name: op.original.name ?? op.target } : op.original, op.publication?.sha ?? null, op.stack?.refs.map(({ ref, sha }) => [ref, sha].join(' ')) ?? null]
    : [r.headRepo?.toLowerCase() ?? null, r.head, r.headSha];
  // The outer list keeps its order: only lists inside a field are sorted.
  return digest({ type: r.type, repo: r.repo.toLowerCase(), ...what });
}

/** Writes that add something each time they are sent, also when their text differs a little. */
const CREATIONS = new Set(['issue.create', 'issue.comment', 'pr.create', 'pr.comment', 'pr.review', 'pr.review-start', 'pr.review-submit', 'pr.review-comment',
  'pr.review-reply', 'pr.review-file-comment', 'discussion.create', 'discussion.comment', 'release.create']);
/** With a comment these add it each time, although closing or reopening twice changes nothing. */
const WITH_COMMENT = new Set(['issue.close', 'issue.reopen', 'pr.close', 'pr.reopen']);
/** Equal for two creations of the same type in the same place, whatever they say. Undefined for every other write. */
export function placeKey(r: GateRequest): string | undefined {
  const op = r.operation;
  // A workflow can be named by its ID, its file or its name: GitHub's ID is what they share.
  if (r.type === 'workflow.run') return digest({ place: true, type: r.type, repo: r.repo.toLowerCase(), target: op?.snapshot?.actions?.workflow?.id ?? op?.original.workflow ?? null });
  if (!CREATIONS.has(r.type) && !(WITH_COMMENT.has(r.type) && typeof op?.original.comment === 'string' && op.original.comment.trim())) return undefined;
  return digest({ place: true, type: r.type, repo: r.repo.toLowerCase(), target: r.operation ? r.operation.target : { from: r.headRepo?.toLowerCase() ?? null, head: r.head } });
}

/** What is kept of a failed write that GitHub may have made: hashes and a time, no content. `place` until the human let another one through there. */
export interface UnknownWrite { key: string; place?: string; at: string }
/** What history retention keeps: an unknown write whose request it deleted, or, with `settled`, how a request it deleted settled one that is still there. */
export type KeptWrite = UnknownWrite & { settled?: 'same' | 'another' };
/** An old file can lack what the key is made of. Then no later request is held to be the same. */
export function unknownWrite(r: GateRequest): UnknownWrite | undefined {
  try {
    if (!outcomeUnknown(r)) return undefined;
    const place = placeKey(r);
    return { key: writeKey(r), ...(place ? { place } : {}), at: r.lostAt ?? r.updatedAt };
  } catch { return undefined; }
}

/** What is kept of a write that was made: hashes and, if the human approved it, when the lost write failed that its page showed. */
export interface MadeWrite { key: string; place?: string; knew?: string }
export function madeWrite(r: GateRequest): MadeWrite | undefined {
  try {
    if (r.status !== 'done' || READS.includes(r.type)) return undefined;
    const place = placeKey(r), knew = r.automaticApproval ? undefined : r.uncertainEarlier?.at;
    return { key: writeKey(r), ...(place ? { place } : {}), ...(knew ? { knew } : {}) };
  } catch { return undefined; }
}

/** True when GitHub made this failed request's change or may have made it. A request saved by an older version has only its error. */
export function outcomeUnknown(r: GateRequest): boolean {
  if (r.status !== 'failed' || READS.includes(r.type)) return false;
  return r.writeOutcome === undefined ? mayHaveApplied(String(r.error ?? '')) : r.writeOutcome === 'maybe';
}
