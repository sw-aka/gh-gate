import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import { composeReleaseNotes } from '../shared/release-notes.ts';
import { validateOperation } from '../shared/operations.ts';
import { StaleStateError } from '../shared/verification.ts';
import * as github from './github.ts';
import { createLabelReleases } from './label-release.ts';

/** Fixed nonpersisting endpoint. Never accepts a path, method, arbitrary body or gh argv. */
export async function generate(r: GateRequest, checkpoint: () => Promise<void>, withCredential = github.withReleaseCredential) {
  const op = r.operation!, review = op.releaseNotes!;
  return withCredential(async api => {
    const releases = createLabelReleases(withCredential);
    const before = await releases.snapshot(r.type, r.repo, op.target, op.draft, checkpoint, api);
    if (op.draft['verify-tag'] === true && !before.tag) throw new Error('The remote tag does not exist; verify-tag prevents creating it.');
    await checkpoint();
    const result = await api(`repos/${r.repo}/releases/generate-notes`, 'POST', {
      tag_name: op.target, target_commitish: before.target_sha,
      ...(op.draft['notes-start-tag'] !== undefined ? { previous_tag_name: op.draft['notes-start-tag'] } : {}),
    }, checkpoint);
    await checkpoint();
    if (typeof result?.name !== 'string' || typeof result?.body !== 'string') throw new Error('GitHub returned invalid generated release notes');
    const generated = { title: result.name, body: result.body };
    validateOperation(r.type, op.target, { ...op.draft, ...generated });
    const after = await releases.snapshot(r.type, r.repo, op.target, op.draft, checkpoint, api);
    if (!isDeepStrictEqual(before, after)) throw new StaleStateError('Release generation source changed; regenerate and review again');
    review.generated = generated;
    op.draft = validateOperation(r.type, op.target, { ...op.draft, ...composeReleaseNotes(review) }).fields;
    return before;
  }, checkpoint);
}

export function assertReviewed(r: GateRequest): void {
  const op = r.operation!, review = op.releaseNotes;
  if (!review || review.successor || !review.generated || review.intent.repo !== r.repo || review.intent.tag !== op.target ||
      !isDeepStrictEqual(composeReleaseNotes(review), { title: op.draft.title, body: op.draft.body })) {
    throw new StaleStateError('Generate release notes and review the saved literal title and body before approving');
  }
}
