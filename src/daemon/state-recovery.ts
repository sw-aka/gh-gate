import type { GateRequest } from '../shared/types.ts';
import type { RecoveryItem } from '../shared/recovery.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { Candidate } from './recovery.ts';
import { revision } from './operations.ts';

// Only deterministic state transitions belong here. Creations, comments, merges and
// other commands cannot be inferred from a similarly named field. A close with a
// comment has a second effect; inspectCloseComment uses its saved steps for that.
const types = new Set([
  'issue.close', 'issue.reopen', 'issue.lock', 'issue.unlock', 'issue.pin', 'issue.unpin',
  'pr.close', 'pr.reopen', 'pr.lock', 'pr.unlock', 'pr.ready', 'pr.draft',
]);

export function isStateRecovery(type: string): boolean { return types.has(type); }

/** Read-only reconciliation against the exact object and code originally reviewed. */
export function inspectState(source: GateRequest, live: Record<string, any>): { item: RecoveryItem; expected?: Candidate['expected'] } {
  const result = (state: RecoveryItem['state'], detail: string) => ({ item: { key: 'state', title: 'Reviewed state change', state, detail } });
  if (!isStateRecovery(source.type)) return result('blocked', 'This operation has no deterministic state recovery.');
  const saved = source.operation?.snapshot;
  const issue = live.issue, pr = live.pr;
  const stableId = (id: unknown) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
  if (!stableId(saved?.issue?.id) || issue?.id !== saved?.issue?.id) {
    return result('blocked', 'The issue identity no longer matches the saved reviewed object. Submit a new plan.');
  }
  if (issue.state !== 'open' && issue.state !== 'closed') return result('blocked', 'GitHub did not confirm a valid issue state.');
  const isPr = source.type.startsWith('pr.');
  if (isPr) {
    if (!stableId(saved?.pr?.id) || pr?.id !== saved?.pr?.id) return result('blocked', 'The PR identity no longer matches the saved reviewed object. Submit a new plan.');
    if (!/^[0-9a-f]{40}$/.test(saved?.pr?.head?.sha ?? '') || pr?.head?.sha !== saved?.pr?.head?.sha) {
      return result('blocked', 'The PR head no longer matches the originally reviewed commit. Submit a new plan.');
    }
    // Closed and merged are different outcomes, including for an apparent close.
    // Never prepare any of these mutations against a merged or ambiguous PR.
    if (pr.merged !== false) return result('blocked', 'The PR is merged or its merge state cannot be confirmed. Submit a new plan.');
    if (pr.state !== issue.state) return result('blocked', 'The issue and PR reads disagree about the current state. Check GitHub again.');
    if ((source.type === 'pr.ready' || source.type === 'pr.draft') && pr.state !== 'open') {
      return result('blocked', 'Ready and draft transitions require an open, unmerged PR. Submit a new plan.');
    }
  }
  const fields = source.operation!.draft;
  let complete: boolean;
  switch (source.type) {
    case 'issue.close': complete = issue.state === 'closed' && issue.state_reason === (fields.reason === 'not planned' ? 'not_planned' : 'completed'); break;
    case 'issue.reopen': complete = issue.state === 'open'; break;
    case 'pr.close': complete = pr.state === 'closed'; break;
    case 'pr.reopen': complete = pr.state === 'open'; break;
    case 'issue.lock': case 'pr.lock':
    case 'issue.unlock': case 'pr.unlock': {
      if (typeof issue.locked !== 'boolean') return result('blocked', 'GitHub did not confirm a boolean lock state.');
      const lock = source.type.endsWith('.lock');
      complete = issue.locked === lock && (!lock || !fields.reason || issue.active_lock_reason === fields.reason);
      break;
    }
    case 'issue.pin': case 'issue.unpin':
      if (typeof live.pinned !== 'boolean') return result('blocked', 'GitHub did not confirm a boolean pin state.');
      complete = live.pinned === (source.type === 'issue.pin'); break;
    case 'pr.ready': case 'pr.draft':
      if (typeof pr.draft !== 'boolean') return result('blocked', 'GitHub did not confirm a boolean draft state.');
      complete = pr.draft === (source.type === 'pr.draft'); break;
    default: return result('blocked', 'This operation has no deterministic state recovery.');
  }
  if (complete) return result('complete', 'GitHub already confirms the exact reviewed state. No new write is needed.');
  return {
    ...result('remaining', 'The reviewed state still differs. Prepare a fresh approval for this exact object.'),
    expected: {
      issueId: saved!.issue.id,
      ...(isPr ? { prId: saved!.pr.id, prHead: saved!.pr.head.sha } : {}),
      stateRevision: revision(live),
    },
  };
}

/**
 * A close with a comment posts the comment first (a step), then closes. A comment cannot be
 * verified from live state, so only the saved step decides: done offers the close without
 * the comment, waiting offers both, and anything else is uncertain so nothing is re-posted.
 */
export function inspectCloseComment(source: GateRequest, objectClosed: boolean): { item: RecoveryItem; fields?: OperationFields } | undefined {
  if (!['issue.close', 'pr.close', 'issue.reopen', 'pr.reopen'].includes(source.type)) return undefined;
  const reopen = source.type.endsWith('.reopen'), action = reopen ? 'reopen' : 'close';
  const stateReached = reopen ? !objectClosed : objectClosed;
  const fields = source.operation!.draft;
  if (fields.comment === undefined) return undefined;
  const item = (state: RecoveryItem['state'], detail: string, url?: string): RecoveryItem => ({ key: 'comment', title: reopen ? 'Reopen comment' : 'Close comment', state, detail, ...(url ? { url } : {}) });
  const step = source.operation!.steps?.find((s) => s.label === 'Post comment');
  if (step?.status === 'done') {
    const { comment: _posted, ...rest } = fields;
    return { item: item('complete', `The ${action} comment was already posted. Any remaining ${action} is offered without it.`, step.url), fields: rest };
  }
  if (step?.status === 'waiting') {
    if (stateReached) return { item: item('blocked', `The object is already ${reopen ? 'open' : 'closed'}, so no ${action} with the reviewed comment is offered. Post the comment separately if it is still needed.`) };
    return { item: item('remaining', `The comment was never posted. The ${action} is offered with the reviewed comment.`), fields };
  }
  return { item: item('uncertain', `The comment may already have been posted. Check GitHub before ${reopen ? 'reopening' : 'closing'} or commenting again.`) };
}
