// Preparation of approvals.update requests. Pure: Gate reads the current rule, saves the record and,
// after the human's approval, writes the policy. Nothing here contacts GitHub.
import { isDeepStrictEqual } from 'node:util';
import { hasDeceptiveCharacters } from '../shared/hidden-text.ts';
import { APPROVALS_REASON_LIMIT, APPROVALS_UPDATE_TITLE, PROPOSED_EXPIRIES, parseProposedGrant, type ApprovalsProposal, type ProposedPushGrant } from '../shared/approvals-update.ts';
import { GRANT_ID_RE, PUSH_GRANT_LIMITS, sameGrantContent } from '../shared/push-grants.ts';
import type { OperationFields, OperationSpec } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { isRuleOperation, type PushGrantInput, type RuleState } from './automatic-approvals.ts';
import { revision } from './operations.ts';

export interface RuleDraft { operations: string[]; pushGrants: PushGrantInput[] }
export interface RulesSnapshot {
  current: RuleState;
  /** `current` with the agent's proposal applied, before any human edit. */
  proposed: RuleDraft;
  proposal: ApprovalsProposal;
  /** Untrusted agent text. */
  reason: string;
  /** Set by a Refresh that replaced a draft the human had edited. */
  editsDiscarded?: boolean;
  /** Request types the agent asked to allow that rules no longer cover: a Refresh took them out. */
  leftOut?: string[];
}

const SPEC: OperationSpec = { title: APPROVALS_UPDATE_TITLE, group: 'Code', target: 'none', fields: [] };

function operationList(value: unknown, flag: string): string[] {
  if (!Array.isArray(value) || value.length > 256 || new Set(value).size !== value.length) throw new Error(`${flag} must list distinct request types`);
  for (const type of value) {
    if (type === 'git.push') throw new Error('pushes are covered by push grants: use --allow-push or --revoke-push');
    if (typeof type !== 'string' || !isRuleOperation(type)) throw new Error(`${flag} names a request type that standing rules cannot cover`);
  }
  return [...value].sort();
}

/** The agent's fields, exactly `{allow, revoke, allowPush, revokePush, reason}`. */
export function parseProposal(fields: unknown): { proposal: ApprovalsProposal; reason: string } {
  const keys = ['allow', 'revoke', 'allowPush', 'revokePush', 'reason'];
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length !== keys.length || !keys.every((key) => Object.hasOwn(fields, key))) {
    throw new Error('a rule change is exactly {allow, revoke, allowPush, revokePush, reason}');
  }
  const raw = fields as Record<string, unknown>;
  const allow = operationList(raw.allow, 'allow'), revoke = operationList(raw.revoke, 'revoke');
  if (allow.some((type) => revoke.includes(type))) throw new Error('a request type cannot be both allowed and revoked');
  if (!Array.isArray(raw.allowPush) || raw.allowPush.length > PUSH_GRANT_LIMITS.perRepository) throw new Error(`at most ${PUSH_GRANT_LIMITS.perRepository} push grants can be proposed`);
  const allowPush: ProposedPushGrant[] = raw.allowPush.map(parseProposedGrant);
  const revokePush = raw.revokePush;
  if (!Array.isArray(revokePush) || revokePush.length > PUSH_GRANT_LIMITS.perRepository || revokePush.some((id) => typeof id !== 'string' || !GRANT_ID_RE.test(id)) || new Set(revokePush).size !== revokePush.length) {
    throw new Error('revokePush must list distinct push grant ids');
  }
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
  if (!reason || reason.length > APPROVALS_REASON_LIMIT) throw new Error(`a reason of at most ${APPROVALS_REASON_LIMIT} characters is required`);
  // The reason sits beside a permission request: it must not hide or reorder what the human reads.
  const shown = reason.replace(/[\t\n\r]/g, '');
  if (hasDeceptiveCharacters(shown)) throw new Error('the reason cannot contain hidden or text direction characters');
  return { proposal: { allow, revoke, allowPush, revokePush: [...revokePush] as string[] }, reason };
}

/** A proposal saved by an older gh-gate without the request types that rules no longer cover: with them it could never be saved. */
export function supportedProposal(proposal: ApprovalsProposal): ApprovalsProposal {
  return { ...proposal, allow: proposal.allow.filter(isRuleOperation), revoke: proposal.revoke.filter(isRuleOperation) };
}

/** The current rule with the proposal applied. Ids already revoked by someone else are ignored here. */
export function applyProposal(current: RuleState, proposal: ApprovalsProposal, now: number): { draft: RuleDraft; changed: boolean } {
  const operations = [...new Set([...current.operations, ...proposal.allow])].filter((type) => !proposal.revoke.includes(type)).sort();
  const pushGrants: PushGrantInput[] = structuredClone(current.pushGrants.filter((grant) => !proposal.revokePush.includes(grant.id)));
  for (const { expires, ...rest } of proposal.allowPush) {
    const life = PROPOSED_EXPIRIES[expires];
    const content = { ...structuredClone(rest), expiresAt: life === null ? null : new Date(now + life).toISOString() };
    if (!pushGrants.some((grant) => sameGrantContent(grant, content))) pushGrants.push(content);
  }
  return { draft: { operations, pushGrants }, changed: !isDeepStrictEqual(operations, current.operations) || !isDeepStrictEqual(pushGrants, current.pushGrants) };
}

/** The reviewed record: the draft starts as the proposed result and is what an approval saves. */
export function rulesOperation(current: RuleState, proposal: ApprovalsProposal, reason: string, proposed: RuleDraft, editsDiscarded = false, leftOut: string[] = []): NonNullable<GateRequest['operation']> {
  const snapshot: RulesSnapshot = { current, proposed, proposal, reason, ...(editsDiscarded ? { editsDiscarded } : {}), ...(leftOut.length ? { leftOut } : {}) };
  return { target: '', spec: SPEC, original: asFields(proposed), draft: asFields(proposed), snapshot, revision: revision(snapshot) };
}

/** A rule draft is stored where operation fields live; only this request type reads it back. */
export const asFields = (draft: RuleDraft): OperationFields => structuredClone(draft) as unknown as OperationFields;
export const ruleDraft = (r: GateRequest): RuleDraft => structuredClone(r.operation!.draft) as unknown as RuleDraft;
export const rulesSnapshot = (r: GateRequest): RulesSnapshot => r.operation!.snapshot as unknown as RulesSnapshot;
