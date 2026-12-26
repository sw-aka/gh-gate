import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { assertReadOptions, readFields, readPages, repositoryRead } from '../shared/repository-read.ts';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE } from '../shared/validate.ts';
import * as github from './github.ts';
import { repositoryIdentity } from './github-identity.ts';
import { PR_LINKS_QUERY, linkedIssuesRead, linkedIssuesResult } from '../shared/linked-issues.ts';
import { takePublicAnswer } from './public-read.ts';
import { AnswerTooLargeError } from './github-transport.ts';
import { filterRead } from './read-filter.ts';

/** One read with the login may take this much; the agent is told to ask for less. */
export const loginReadLimits = { bytes: 64 * 1024 * 1024, pages: 100, ms: 10 * 60_000 };

export function readSnapshot(repo: string, target: string, fields: unknown) {
  const read = repositoryRead(target, repo), normalized = readFields(fields);
  assertReadOptions(read.path, normalized.paginate === true);
  return { repositoryRead: { method: 'GET', path: read.path, paginate: normalized.paginate === true } };
}

export function readIntent(r: GateRequest) {
  const read = repositoryRead(r.operation!.target, r.repo);
  return { repo: read.repo, path: read.path, paginate: readFields(r.operation!.draft).paginate === true };
}

function readRevision(r: GateRequest): string {
  const op = r.operation!;
  // Preserve old, unedited requests. Each human save has a fresh generation,
  // including A -> B -> A, so an old tab cannot approve a reverted revision.
  return createHash('sha256').update(JSON.stringify(op.readIntent
    ? { snapshot: op.snapshot, readIntent: op.readIntent } : op.snapshot)).digest('hex');
}

export function assertReadIntent(r: GateRequest): void {
  const op = r.operation!;
  if (!isDeepStrictEqual(op.snapshot, readSnapshot(r.repo, op.target, op.draft)) || op.revision !== readRevision(r)) {
    throw new Error('read intent changed; reload and review the saved request');
  }
  if (op.readIntent) {
    const original = op.readIntent.original;
    repositoryRead(original.path, original.repo);
    if (!/^[0-9a-f-]{36}$/.test(op.readIntent.generation) || original.paginate !== (readFields(op.original).paginate === true)) throw new Error('invalid original read intent');
  } else if (!isDeepStrictEqual(op.original, op.draft)) throw new Error('read options cannot be edited without saving a fresh intent');
}

/** Called under Gate's request lock; all input is untrusted, even on the human API. */
export function editedRead(r: GateRequest, body: any): GateRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => !['revision', 'repo', 'target', 'draft'].includes(key))
    || typeof body.repo !== 'string' || !REPO_RE.test(body.repo)) throw new Error('want revision, repo, target and paginate draft');
  const destination = repositoryRead(body.target, body.repo), fields = readFields(body.draft);
  assertReadIntent(r);
  const next = structuredClone(r), op = next.operation!;
  op.readIntent = { original: op.readIntent?.original ?? readIntent(r), generation: randomUUID() };
  next.repo = destination.repo;
  op.target = destination.path;
  op.draft = { ...fields };
  op.snapshot = readSnapshot(next.repo, op.target, op.draft);
  op.revision = readRevision(next);
  next.draft.title = `${op.spec.title}: ${op.target}`;
  return next;
}

export function readWasEdited(r: GateRequest): boolean {
  return Boolean(r.operation?.readIntent && !isDeepStrictEqual(r.operation.readIntent.original, readIntent(r)));
}

/** `loadAllowed` returns the current allowed-repos list as a test of one repository; `loadEverywhere` whether the switch for all repositories covers this read now. */
export async function executeRead(r: GateRequest, guard: () => Promise<void>, loadAllowed: () => Promise<(repo: string) => boolean>, loadEverywhere: () => Promise<boolean> = async () => false) {
  const op = r.operation!;
  if (r.status !== 'approved') throw new Error('read request requires approval');
  assertReadIntent(r);
  const approved = JSON.stringify({ repo: r.repo, operation: op });
  const checked = async () => {
    if (r.status !== 'approved' || JSON.stringify({ repo: r.repo, operation: r.operation }) !== approved) throw new Error('approved read intent changed');
    await guard();
    if (r.status !== 'approved' || JSON.stringify({ repo: r.repo, operation: r.operation }) !== approved) throw new Error('approved read intent changed');
  };
  const { path } = repositoryRead(op.target, r.repo), fields = readFields(op.draft);
  if (r.automaticApproval?.source === 'public') {
    // Read without a login when the request came in (public-read.ts). Never read again here with one.
    const answer = takePublicAnswer(r.id);
    if (!answer) throw new Error('the read without a login is no longer available; run the command again');
    await checked();
    if ('error' in answer) throw new Error(answer.error);
    r.readResult = answer.data;
    r.readResultPaginated = answer.paginated;
    r.readResultFiltered = true;
    return `https://github.com/${r.repo}`;
  }
  const signal = AbortSignal.timeout(loginReadLimits.ms), budget = { bytes: loginReadLimits.bytes };
  let pages = 0, result: unknown;
  try {
    result = await github.withRepositoryReadCredential(async (api, read) => {
      const info = await api(`repos/${r.repo}`, 'GET', undefined, checked);
      repositoryIdentity(info, r.repo);
      const linked = linkedIssuesRead(path);
      const answer = linked ? linkedIssuesResult(await api('graphql', 'POST', { query: PR_LINKS_QUERY, variables: linked }, checked), r.repo)
        : await readPages(path, fields.paginate === true, async page => {
          if (++pages > loginReadLimits.pages) throw new Error(`the answer has more than ${loginReadLimits.pages} pages; narrow the query or read single pages with page=N`);
          repositoryRead(page, r.repo);
          await checked();
          return read(page, checked);
        });
      // Only the switch for all repositories shows private content of others; allowed-repos counts for it too. It counts
      // as well when the human approved this read by hand, because it came in before the switch was turned on.
      // When the switch cannot be read, it counts as off: the approval by hand still stands.
      const byHand = !r.automaticApproval || r.automaticApproval.source === 'always-allow';
      const everywhere = r.automaticApproval?.source === 'all-repositories' || (byHand && await loadEverywhere().catch(() => false));
      const allowed = await loadAllowed();
      return filterRead(answer, { repo: r.repo, id: info.id, shows: repo => everywhere && allowed(repo), showsPublic: allowed });
    }, checked, { signal, budget });
  } catch (e) {
    if (e instanceof AnswerTooLargeError) throw new Error(`the answer is larger than ${loginReadLimits.bytes / 1024 ** 2} MiB; narrow the query or read single pages`);
    if (signal.aborted) throw new Error(`the read took longer than ${loginReadLimits.ms / 60_000} minutes and was stopped`);
    throw e;
  }
  // Kept only while the read is still allowed: a refused one leaves nothing in the saved request.
  await checked();
  r.readResult = result;
  r.readResultPaginated = fields.paginate === true;
  r.readResultFiltered = true;
  return `https://github.com/${r.repo}`;
}
