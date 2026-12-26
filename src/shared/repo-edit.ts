import { REPO_SETTING_FIELDS, REPO_SETTING_KEYS, validateRepoSettings } from './repo-settings.ts';
import type { OperationFields, OperationSpec } from './operations.ts';
import { isSafeBranch } from './validate.ts';

// Explicit repository settings, matching the gh repo edit flags of the same name.
export const REPO_EDIT_OPERATIONS: Record<string, OperationSpec> = {
  'repo.edit': {
    title: 'Edit repository settings', group: 'Code', target: 'none', destructive: true,
    fields: [
      { key: 'description', label: 'Description', kind: 'text', allowEmpty: true, hint: 'Single line, at most 350 characters. An empty value clears it.' },
      { key: 'add-topic', label: 'Add topics', kind: 'list', hint: 'Lowercase letters, digits and hyphens; at most 50 characters each.' },
      { key: 'remove-topic', label: 'Remove topics', kind: 'list' },
      ...REPO_SETTING_FIELDS,
      { key: 'default-branch', label: 'Default branch', kind: 'text', hint: 'An existing branch. Open pull requests are not retargeted.' },
    ],
  },
};
export const isRepoEdit = (type: string): boolean => Object.hasOwn(REPO_EDIT_OPERATIONS, type);
/** GitHub's limits: a 350-character description and at most 20 topics of up to 50 characters. */
export const REPO_EDIT_LIMITS = Object.freeze({ descriptionChars: 350, topics: 20, topicChars: 50 });
const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,49}$/;

function topics(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > REPO_EDIT_LIMITS.topics) throw new Error(`${label} must list at most ${REPO_EDIT_LIMITS.topics} topics`);
  for (const topic of value) {
    if (typeof topic !== 'string' || !TOPIC_RE.test(topic)) throw new Error(`invalid topic ${JSON.stringify(topic)}: use lowercase letters, numbers and hyphens, starting with a letter or number, at most 50 characters`);
  }
  if (new Set(value).size !== value.length) throw new Error(`${label} lists a topic more than once`);
  return value;
}

/** Standalone validator: rejects rather than normalises, so the reviewed values are the agent's exact values. */
export function validateRepoEdit(type: string, fields: OperationFields): void {
  if (!isRepoEdit(type)) return;
  for (const key of Object.keys(fields)) if (!REPO_EDIT_OPERATIONS['repo.edit'].fields.some(f => f.key === key)) throw new Error(`unsupported repository edit field: ${key}`);
  validateRepoSettings(fields);
  if (fields.description !== undefined) {
    const d = fields.description;
    if (typeof d !== 'string' || /\p{Cc}|[\u2028\u2029]/u.test(d)) throw new Error('description must be a single line without control characters');
    // GitHub trims surrounding whitespace, so a padded value would not be what the human approved.
    if (d !== d.trim()) throw new Error('description must not start or end with whitespace');
    if ([...d].length > REPO_EDIT_LIMITS.descriptionChars) throw new Error(`description must be at most ${REPO_EDIT_LIMITS.descriptionChars} characters`);
  }
  const add = fields['add-topic'] === undefined ? [] : topics(fields['add-topic'], 'add-topic');
  const remove = fields['remove-topic'] === undefined ? [] : topics(fields['remove-topic'], 'remove-topic');
  const both = add.filter((t) => remove.includes(t));
  if (both.length) throw new Error(`a topic cannot be both added and removed: ${both.join(', ')}`);
  if (fields['default-branch'] !== undefined && (typeof fields['default-branch'] !== 'string' || !isSafeBranch(fields['default-branch']))) throw new Error('invalid default branch name');
}

/** The visibility acknowledgement: the human's, ticked on the approval page (gh repo edit requires it for a visibility change). */
export const VISIBILITY_ACK = 'accept-visibility-change-consequences';
/**
 * An acknowledgement submitted with the request is accepted and dropped (older CLIs, and gh-style
 * scripts, send it), so it never reaches the draft that approval checks.
 */
export function withoutSubmittedVisibilityAcknowledgement(type: string, fields: OperationFields): OperationFields {
  if (!isRepoEdit(type) || !fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.hasOwn(fields, VISIBILITY_ACK)) return fields;
  const { [VISIBILITY_ACK]: _ignored, ...rest } = fields;
  return rest;
}
/**
 * A draft save that changes the requested visibility clears the acknowledgement: it was given for the
 * saved direction. The page asks for it again once the new visibility is saved and reviewed.
 */
export function withVisibilityAcknowledgementCleared(type: string, saved: OperationFields, next: OperationFields): OperationFields {
  if (!isRepoEdit(type) || !Object.hasOwn(next, VISIBILITY_ACK) || next.visibility === saved.visibility) return next;
  const { [VISIBILITY_ACK]: _cleared, ...rest } = next;
  return rest;
}
/**
 * A new read of GitHub that finds another current visibility changes the direction the acknowledgement
 * was given for, so it is cleared; the page then asks for it again with the sentence for the new direction.
 */
export function withVisibilityAcknowledgementReset(type: string, before: any, after: any, draft: OperationFields): OperationFields {
  if (!isRepoEdit(type) || !draft || !Object.hasOwn(draft, VISIBILITY_ACK)) return draft;
  if (before?.repoEdit?.settings?.visibility === after?.repoEdit?.settings?.visibility) return draft;
  const { [VISIBILITY_ACK]: _reset, ...rest } = draft;
  return rest;
}
/** True when the draft asks for a visibility other than the one read from GitHub (an unreadable one counts as a change). */
export function changesVisibility(snapshot: any, fields: OperationFields): boolean {
  return fields.visibility !== undefined && snapshot?.repoEdit?.settings?.visibility !== fields.visibility;
}
/**
 * Why a visibility change may not be approved or executed yet, or null. The acknowledgement counts only
 * when the human ticked and saved it on the page: the request as submitted never carries one, and a
 * request stored before this rule with the agent's acknowledgement needs a new request.
 */
export function visibilityAcknowledgementProblem(op: { original: OperationFields; draft: OperationFields; snapshot: any } | undefined): string | null {
  if (!op || !changesVisibility(op.snapshot, op.draft)) return null;
  if (Object.hasOwn(op.original ?? {}, VISIBILITY_ACK)) return 'This request was submitted with the visibility acknowledgement already set by the agent. Reject it and ask for a new request; you acknowledge the visibility change yourself.';
  if (op.draft[VISIBILITY_ACK] !== true) return `Tick the box acknowledging what changing the visibility to ${String(op.draft.visibility)} does, and save, before approving.`;
  return null;
}

/**
 * Step labels the agent sees. They depend only on which fields were requested, never on the snapshot,
 * so they cannot reveal whether a topic, description or default branch already matches.
 */
export const REPO_EDIT_STEPS = Object.freeze({ settings: 'Update repository settings', topics: 'Replace repository topics' });
export function repoEditStepLabels(fields: OperationFields): string[] {
  const listed = (key: string) => Array.isArray(fields[key]) && (fields[key] as unknown[]).length > 0;
  return [
    ...(fields.description !== undefined || fields['default-branch'] !== undefined || REPO_SETTING_KEYS.some(k => fields[k] !== undefined) ? [REPO_EDIT_STEPS.settings] : []),
    ...(listed('add-topic') || listed('remove-topic') ? [REPO_EDIT_STEPS.topics] : []),
  ];
}

/** The reviewed plan: what GitHub would hold after approval, computed from a snapshot and the draft. */
export interface RepoEditPlan {
  settings: { key: string; label: string; from: string | boolean | null; to: string | boolean; changes: boolean }[];
  description: { requested: boolean; from: string | null; to: string | null; changes: boolean };
  defaultBranch: { requested: boolean; from: string; to: string; changes: boolean };
  topics: { requested: boolean; from: string[]; to: string[]; changes: boolean; alreadyPresent: string[]; alreadyAbsent: string[] };
}
export function repoEditPlan(snapshot: any, fields: OperationFields): RepoEditPlan {
  const repo = snapshot.repoEdit.repository, from: string[] = snapshot.repoEdit.topics;
  const add = (fields['add-topic'] as string[] | undefined) ?? [], remove = (fields['remove-topic'] as string[] | undefined) ?? [];
  // GitHub keeps topics in its own order; additions go at the end, removals drop out.
  const to = [...from, ...add.filter((t) => !from.includes(t))].filter((t) => !remove.includes(t));
  const description = fields.description === undefined ? repo.description : fields.description === '' ? null : String(fields.description);
  const branch = fields['default-branch'] === undefined ? repo.default_branch : String(fields['default-branch']);
  return {
    settings: REPO_SETTING_KEYS.filter(key => fields[key] !== undefined).map(key => ({ key, label: REPO_SETTING_FIELDS.find(f => f.key === key)!.label, from: snapshot.repoEdit.settings?.[key] ?? null, to: fields[key] as string | boolean, changes: snapshot.repoEdit.settings?.[key] !== fields[key] })),
    description: { requested: fields.description !== undefined, from: repo.description, to: description, changes: fields.description !== undefined && (repo.description ?? '') !== (description ?? '') },
    defaultBranch: { requested: fields['default-branch'] !== undefined, from: repo.default_branch, to: branch, changes: branch !== repo.default_branch },
    topics: { requested: add.length + remove.length > 0, from, to, changes: JSON.stringify(from) !== JSON.stringify(to),
      alreadyPresent: add.filter((t) => from.includes(t)), alreadyAbsent: remove.filter((t) => !from.includes(t)) },
  };
}

/** Reasons the human cannot approve: shown on the page, never answered to the agent at submission. */
export function repoEditPrepareErrors(snapshot: any, fields: OperationFields): string[] {
  if (!snapshot?.repoEdit) return ['repository settings were not read; press Refresh'];
  const saved = snapshot.repoEdit, errors: string[] = [];
  for (const key of REPO_SETTING_KEYS) if (fields[key] !== undefined && saved.settings?.[key] == null) errors.push(`current ${key} setting was not readable; refresh with sufficient repository permissions before approving`);
  // Read problems stay on the pending request for the human; answering the agent would reveal private state.
  if (saved.repository.archived !== false) errors.push('the repository is archived; GitHub does not allow editing its settings');
  if (saved.repository.disabled !== false) errors.push('the repository is disabled; its settings cannot be edited');
  if (fields['default-branch'] !== undefined && saved.targetBranch?.missing) errors.push(saved.targetBranch.renamed
    ? `branch was renamed on GitHub: ${fields['default-branch']}; request the current name`
    : saved.targetBranch.unreadable ? `could not read branch ${fields['default-branch']} on GitHub (it may have been renamed, or GitHub was unreachable); press Refresh`
    : `branch not found on GitHub: ${fields['default-branch']}`);
  if (errors.length) return errors;
  const plan = repoEditPlan(snapshot, fields);
  if (plan.defaultBranch.requested && !plan.defaultBranch.changes) errors.push(`${plan.defaultBranch.to} is already the default branch`);
  if (plan.topics.to.length > REPO_EDIT_LIMITS.topics) errors.push(`a repository can have at most ${REPO_EDIT_LIMITS.topics} topics; this edit would leave ${plan.topics.to.length}`);
  return errors;
}

/**
 * A request that changes nothing is a page warning, not a prepare error: it can be approved (and matched by a
 * rule) and then completes without a write, so its outcome does not tell the agent the repository's values.
 */
export function repoEditChangesNothing(snapshot: any, fields: OperationFields): boolean {
  if (!snapshot?.repoEdit) return false;
  const plan = repoEditPlan(snapshot, fields);
  return !plan.description.changes && !plan.defaultBranch.changes && !plan.topics.changes && !plan.settings.some(s => s.changes);
}

/**
 * How a requested branch read ended. A never-existing name is a 404. A renamed branch is recognised only
 * from an explicit redirect status or, through gh (which follows redirects), the branch under another name.
 * The direct transport cannot tell a refused redirect from a network failure, so those are 'error'.
 */
export function branchLookup(requested: string, result: { branch?: any; error?: unknown }, status: (e: unknown) => number | null): 'found' | 'missing' | 'renamed' | 'error' {
  if (result.error !== undefined) {
    const code = status(result.error);
    if (code === 404) return 'missing';
    if (code !== null && code >= 300 && code < 400) return 'renamed';
    return 'error';
  }
  return result.branch?.name === requested ? 'found' : typeof result.branch?.name === 'string' ? 'renamed' : 'error';
}
