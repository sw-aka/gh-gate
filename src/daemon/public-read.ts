// Reads of public repositories without asking the human. Whether something is public is never looked up:
// the read itself is sent without a login, so an answer can only hold what every visitor of GitHub sees.

import { readFields, readPages, repositoryRead } from '../shared/repository-read.ts';
import { httpStatus } from '../shared/github-errors.ts';
import type { GateRequest } from '../shared/types.ts';
import * as github from './github.ts';
import * as git from './git.ts';
import { AnswerTooLargeError } from './github-transport.ts';

/** GitHub answered: the pages it gave, or an error that a login would not change. */
export type PublicAnswer = { data: unknown; paginated: boolean } | { error: string };

/** Test seam: production asks github.com. */
export const publicReadDeps = { read: github.readWithoutLogin, gitReadable: git.readableWithoutLogin, now: () => Date.now() };

/** The agent and the human wait for this attempt; a slower answer asks the human instead. */
const TIMEOUT_MS = 30_000;
const HOUR_MS = 3600_000;
/** Never answered without a login, so not worth one of the 60 requests an hour. */
const NEEDS_LOGIN = /^repos\/[^/]+\/[^/]+\/(?:collaborators|pulls\/\d+\/linked-issues|actions\/jobs\/\d+\/logs)(?:[/?]|$)/;
/** What a login sees no more of in a public repository than a visitor: here "not found" is a real answer. */
const SAME_FOR_EVERYBODY = /^repos\/[^/]+\/[^/]+\/(?:contents|compare|git|(?:commits|branches|issues|pulls)\/[^/?]+(?:\?|$)|releases\/latest)/;

/** GitHub counts requests without a login per internet address. Until then no attempt is made. */
let limitedUntil = 0;
export function resetPublicReadLimit(): void { limitedUntil = 0; stopped.clear(); }

function noteLimit(headers: Headers, status: number): void {
  const wait = Number(headers.get('retry-after')), used = headers.get('x-ratelimit-remaining') === '0';
  if (!used && !((status === 403 || status === 429) && headers.has('retry-after'))) return;
  const now = publicReadDeps.now(), until = used ? Number(headers.get('x-ratelimit-reset')) * 1000 : now + wait * 1000;
  // A missing or odd time counts as a minute; the limit is hourly, so no wait is longer than that.
  limitedUntil = Number.isFinite(until) ? Math.min(Math.max(until, now + 60_000), now + HOUR_MS) : now + 60_000;
}

/** Answers waiting for their request to be recorded and run; never stored in this form. */
const answers = new Map<string, PublicAnswer>();
export function takePublicAnswer(id: string): PublicAnswer | undefined {
  const answer = answers.get(id);
  answers.delete(id);
  return answer;
}

/** Nobody approves these reads, so one may take this much of GitHub's answers; more asks the human. */
export const publicReadLimits = { bytes: 16 * 1024 * 1024, pages: 30, atOnce: 4 };
class TooManyPages extends Error {}
/** Repositories whose last fetch without asking hit a limit: asked about at once for an hour, not downloaded again. */
const stopped = new Map<string, { until: number; reason: string }>();
export function noteStoppedFetch(repo: string, reason: string): void {
  for (const [name, entry] of stopped) if (entry.until <= publicReadDeps.now()) stopped.delete(name);
  stopped.set(repo, { until: publicReadDeps.now() + HOUR_MS, reason });
}

/** Why fetches of this repository stopped without asking, while that is remembered. */
export function stoppedFetch(repo: string): string | null {
  const entry = stopped.get(repo);
  return entry && publicReadDeps.now() < entry.until ? entry.reason : null;
}

type Outcome = { answer: PublicAnswer | null } | { asks: NonNullable<GateRequest['publicRead']> };
/** Tries under way, by what they read: the same read again waits for the first one's answer. */
const running = new Map<string, Promise<Outcome>>();
/** Too many tries at once. They have their own count, so they never use up the places of writes. */
export class PublicReadsBusy extends Error {}

/**
 * Tries a read without a login. True: GitHub answered, and the request may run without asking. Anything
 * else (private, unknown, renamed, limited, large, slow, broken) is false and says on the request why it asks.
 * `guard` rechecks the human's settings before each call.
 */
export async function tryPublicRead(r: GateRequest, guard: () => Promise<void>): Promise<boolean> {
  const key = JSON.stringify(r.type === 'repo.fetch' ? [r.type, r.repo] : [r.type, repositoryRead(r.operation!.target, r.repo).path, readFields(r.operation!.draft).paginate === true]);
  let attempt = running.get(key);
  if (!attempt) {
    if (running.size >= publicReadLimits.atOnce) throw new PublicReadsBusy();
    attempt = askWithoutLogin(r, guard).finally(() => running.delete(key));
    running.set(key, attempt);
  }
  const outcome = await attempt;
  if ('asks' in outcome) { r.publicRead = { ...outcome.asks }; return false; }
  if (outcome.answer) answers.set(r.id, outcome.answer);
  return true;
}

async function askWithoutLogin(r: GateRequest, guard: () => Promise<void>): Promise<Outcome> {
  const refused: Outcome = { asks: { outcome: 'refused' } };
  if (r.type === 'repo.fetch') {
    await guard();
    const earlier = stoppedFetch(r.repo);
    if (earlier) return { asks: { outcome: 'stopped', reason: earlier } };
    return await publicReadDeps.gitReadable(r.repo) ? { answer: null } : refused;
  }
  const { path } = repositoryRead(r.operation!.target, r.repo), paginated = readFields(r.operation!.draft).paginate === true;
  if (NEEDS_LOGIN.test(path)) return { asks: { outcome: 'login' } };
  const limited = (): Outcome => ({ asks: { outcome: 'limited', until: new Date(limitedUntil).toISOString() } });
  if (publicReadDeps.now() < limitedUntil) return limited();
  const signal = AbortSignal.timeout(TIMEOUT_MS), budget = { bytes: publicReadLimits.bytes };
  let pages = 0;
  try {
    const data = await readPages(path, paginated, page => {
      if (++pages > publicReadLimits.pages) throw new TooManyPages();
      return publicReadDeps.read(repositoryRead(page, r.repo).path, guard, signal, noteLimit, budget);
    });
    return { answer: { data, paginated } };
  } catch (e) {
    if (e instanceof AnswerTooLargeError) return { asks: { outcome: 'stopped', reason: `the answer is larger than ${publicReadLimits.bytes / 1024 ** 2} MiB` } };
    if (e instanceof TooManyPages) return { asks: { outcome: 'stopped', reason: `the answer has more than ${publicReadLimits.pages} pages` } };
    const status = httpStatus(e);
    if ((status === 404 || status === 410) && SAME_FOR_EVERYBODY.test(path) && await publicReadDeps.gitReadable(r.repo)) {
      return { answer: { error: `${(e as Error).message}. The repository is public, so this does not exist there` } };
    }
    return (status === 403 || status === 429) && publicReadDeps.now() < limitedUntil ? limited() : refused;
  }
}
