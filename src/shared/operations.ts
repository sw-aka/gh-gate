import { deleteTagName } from './release-delete.ts';
import { ISSUE_DEVELOP_OPERATIONS, validateIssueDevelop } from './issue-develop.ts';
import { LAST_COMMENT_OPERATIONS, isLastComment, validateLastComment } from './last-comment.ts';
import { REPO_FORK_OPERATIONS, validateRepoFork } from './repo-fork.ts';
import { REPO_SYNC_OPERATIONS, validateRepoSync } from './repo-sync.ts';
import { ISSUE_TRANSFER_OPERATIONS, validateIssueTransfer } from './issue-transfer.ts';
import { LABEL_CLONE_OPERATIONS, validateLabelClone } from './label-clone.ts';
import { ACTION_OPERATIONS, isActions, validateActions } from './actions.ts';
import { COLLABORATION_OPERATIONS } from './collaboration.ts';
import { SECRET_DELETE_OPERATIONS, validateSecretDelete } from './secret-delete.ts';
import { REPO_ADMIN_OPERATIONS, validateRepoAdmin } from './repo-admin.ts';
import { isSafeBranch } from './validate.ts';
import { VARIABLE_OPERATIONS, validateVariable } from './variables.ts';
import { REVIEW_COMMENT_REACTION_OPERATIONS, isReviewCommentReaction, validateReviewCommentReaction } from './review-comment-reactions.ts';
import { FILE_VIEWED_OPERATIONS, isFileViewed, validateFileViewed } from './file-viewed.ts';
import { FILE_REVIEW_OPERATIONS, validateFileReview } from './file-review.ts';
import { ISSUE_DUPLICATE_OPERATIONS, isIssueDuplicate, validateIssueDuplicate } from './issue-duplicate.ts';
import { COMMENT_PIN_OPERATIONS, isCommentPin, validateCommentPin } from './comment-pin.ts';
import { BRANCH_RENAME_OPERATIONS, isBranchRename, validateBranchRename } from './branch-rename.ts';
import { RELEASE_ASSET_EDIT_OPERATIONS, validateReleaseAssetEdit } from './release-asset-edit.ts';
import { REACTION_OPERATIONS } from './reactions.ts';
import { SUB_ISSUE_ORDER_OPERATIONS, isSubIssueOrder, validateSubIssueOrderOperation } from './sub-issue-order.ts';
import { INLINE_OPERATIONS, validateInlineReview } from './inline-reviews.ts';
import { REVIEW_THREAD_OPERATIONS, isReviewThread, validateThreadOperation } from './review-threads.ts';
import { REVIEW_LIFECYCLE_OPERATIONS, isReviewLifecycle, validateReviewLifecycleOperation } from './review-lifecycle.ts';
import { PENDING_REVIEW_OPERATIONS, isPendingReview, validatePendingReviewOperation } from './pending-reviews.ts';
import { repositoryRead, readFields } from './repository-read.ts';
import { fetchFields } from './repository-fetch.ts';
import { REPO_CREATE_OPERATIONS, validateRepoCreate } from './repo-create.ts';
import { REPO_EDIT_OPERATIONS, validateRepoEdit } from './repo-edit.ts';
import { PROJECT_OPERATIONS, isProject, validateProjectOperation } from './projects.ts';
import { NATIVE_STACK_OPERATIONS, validateNativeStack } from './native-stack.ts';
import { parseMergeMessages } from './stack.ts';
import { CLEAR_ISSUE_FIELDS_FIELD, ISSUE_FIELD_VALUES_FIELD, ISSUE_TYPE_FIELD, REMOVE_ISSUE_TYPE_FIELD, validateIssueMetadata } from './issue-fields.ts';
// Explicit command catalog shared by the CLI, validation and review UI. No raw API or shell requests.
export type FieldValue = string | number | boolean | string[];
export type OperationFields = Record<string, FieldValue>;
export interface FieldSpec {
  key: string;
  label: string;
  kind: 'text' | 'markdown' | 'list' | 'boolean' | 'number' | 'choice' | 'json';
  required?: boolean;
  /** Changing this input requires fresh GitHub context before saving the review. */
  refreshOnChange?: boolean;
  /** Require a supplied string while allowing it to be empty, for explicit clearing. */
  allowEmpty?: boolean;
  choices?: string[];
  hint?: string;
}
export interface OperationSpec {
  title: string;
  group: 'Issues' | 'Pull requests' | 'Labels' | 'Milestones' | 'Releases' | 'Code' | 'Projects' | 'Actions' | 'Discussions';
  target: 'none' | 'number' | 'name';
  destructive?: boolean;
  fields: FieldSpec[];
}
const text = (key: string, label: string, required = false): FieldSpec => ({ key, label, kind: 'text', required });
const body: FieldSpec = { key: 'body', label: 'Description', kind: 'markdown' };
const list = (key: string, label: string): FieldSpec => ({ key, label, kind: 'list' });
const bool = (key: string, label: string): FieldSpec => ({ key, label, kind: 'boolean' });
const choice = (key: string, label: string, choices: string[], required = false): FieldSpec => ({ key, label, kind: 'choice', choices, required });
const metadata = [list('add-label', 'Add labels'), list('remove-label', 'Remove labels'), list('add-assignee', 'Add assignees'), list('remove-assignee', 'Remove assignees'), text('milestone', 'Milestone'), bool('remove-milestone', 'Remove milestone')];
const comment = [{ ...body, label: 'Comment', required: true }];
// Optional comment posted before close/reopen, matching gh issue/pr --comment.
const closeComment: FieldSpec = { key: 'comment', label: 'Comment', kind: 'markdown' };
const lock = [choice('reason', 'Lock reason', ['off-topic', 'too heated', 'resolved', 'spam'])];
const release = [{ key: 'verify-tag', label: 'Require an existing remote tag', kind: 'boolean', refreshOnChange: true } as FieldSpec, text('title', 'Release title'), { ...body, label: 'Release notes' }, bool('draft', 'Draft release'), bool('prerelease', 'Prerelease'), choice('latest', 'Mark latest', ['true', 'false', 'legacy'])];
export const OPERATIONS: Record<string, OperationSpec> = {
  'repo.read': { title: 'Read repository through gate', group: 'Code', target: 'name', fields: [{ key: 'paginate', label: 'Read all remaining pages of this endpoint', kind: 'boolean' }] },
  'repo.fetch': { title: 'Fetch repository commits through gate', group: 'Code', target: 'none', fields: [{ key: 'refs', label: 'Requested refs', kind: 'list', required: true }, { key: 'haves', label: 'Commits the agent already has', kind: 'list' }] },
  ...REPO_FORK_OPERATIONS,
  ...REPO_SYNC_OPERATIONS,
  ...ISSUE_TRANSFER_OPERATIONS,
  ...ISSUE_DEVELOP_OPERATIONS,
  ...LABEL_CLONE_OPERATIONS,
  ...ACTION_OPERATIONS,
  ...COLLABORATION_OPERATIONS,
  ...LAST_COMMENT_OPERATIONS,
  ...REPO_CREATE_OPERATIONS,
  ...REPO_EDIT_OPERATIONS,
  ...VARIABLE_OPERATIONS,
  ...SECRET_DELETE_OPERATIONS,
  ...REPO_ADMIN_OPERATIONS,
  ...PROJECT_OPERATIONS,
  ...FILE_VIEWED_OPERATIONS,
  ...REVIEW_COMMENT_REACTION_OPERATIONS,
  ...COMMENT_PIN_OPERATIONS,
  ...ISSUE_DUPLICATE_OPERATIONS,
  ...SUB_ISSUE_ORDER_OPERATIONS,
  ...REACTION_OPERATIONS,
  ...INLINE_OPERATIONS,
  ...FILE_REVIEW_OPERATIONS,
  ...BRANCH_RENAME_OPERATIONS,
  ...RELEASE_ASSET_EDIT_OPERATIONS,
  ...REVIEW_THREAD_OPERATIONS,
  ...REVIEW_LIFECYCLE_OPERATIONS,
  ...PENDING_REVIEW_OPERATIONS,
  'stack.create': { title: 'Publish pull request stack', group: 'Pull requests', target: 'none', fields: [{ key: 'plan', label: 'Stack plan (JSON)', kind: 'json', required: true }, bool('force-with-lease', 'Allow branch rewrites with exact leases')] },
  'stack.sync': { title: 'Update pull request stack', group: 'Pull requests', target: 'none', fields: [{ key: 'plan', label: 'Stack plan (JSON)', kind: 'json', required: true }, bool('force-with-lease', 'Allow branch rewrites with exact leases')] },
  ...NATIVE_STACK_OPERATIONS,
  'stack.merge': { title: 'Merge pull request stack in order', group: 'Pull requests', target: 'none', destructive: true, fields: [list('pulls', 'Pull request numbers, bottom first'), { key: 'messages', label: 'Merge commit messages (JSON)', kind: 'json' }] },
  'git.push': { title: 'Push branch', group: 'Code', target: 'name', fields: [bool('force-with-lease', 'Allow a non-fast-forward update with an exact lease')] },
  'tag.push': { title: 'Publish tag', group: 'Code', target: 'name', fields: [] },
  'branch.delete': { title: 'Delete remote branch', group: 'Code', target: 'name', destructive: true, fields: [] },
  'tag.delete': { title: 'Delete remote tag', group: 'Code', target: 'name', destructive: true, fields: [] },
  'issue.create': { title: 'Create issue', group: 'Issues', target: 'none', fields: [text('title', 'Title', true), body, list('assignee', 'Assignees'), list('label', 'Labels'), text('milestone', 'Milestone'), list('project', 'Add to projects'), ISSUE_TYPE_FIELD, ISSUE_FIELD_VALUES_FIELD] },
  'issue.edit': { title: 'Edit issue', group: 'Issues', target: 'number', fields: [text('title', 'Title'), body, ...metadata, list('add-project', 'Add to projects'), list('remove-project', 'Remove from projects'), ISSUE_TYPE_FIELD, REMOVE_ISSUE_TYPE_FIELD, ISSUE_FIELD_VALUES_FIELD, CLEAR_ISSUE_FIELDS_FIELD] },
  'issue.close': { title: 'Close issue', group: 'Issues', target: 'number', fields: [choice('reason', 'Resolution', ['completed', 'not planned'], true), closeComment] },
  'issue.reopen': { title: 'Reopen issue', group: 'Issues', target: 'number', fields: [closeComment] },
  'issue.comment': { title: 'Comment on issue', group: 'Issues', target: 'number', fields: comment },
  'issue.lock': { title: 'Lock issue', group: 'Issues', target: 'number', fields: lock },
  'issue.unlock': { title: 'Unlock issue', group: 'Issues', target: 'number', fields: [] },
  'issue.pin': { title: 'Pin issue', group: 'Issues', target: 'number', fields: [] },
  'issue.unpin': { title: 'Unpin issue', group: 'Issues', target: 'number', fields: [] },
  'issue.sub-add': { title: 'Add sub-issue', group: 'Issues', target: 'number', fields: [{ key: 'child', label: 'Child issue number (same repository)', kind: 'number', required: true }] },
  'issue.sub-remove': { title: 'Remove sub-issue', group: 'Issues', target: 'number', fields: [{ key: 'child', label: 'Child issue number (same repository)', kind: 'number', required: true }] },
  'issue.block-add': { title: 'Add blocking issue', group: 'Issues', target: 'number', fields: [{ key: 'blocker', label: 'Blocking issue number (same repository)', kind: 'number', required: true }] },
  'issue.block-remove': { title: 'Remove blocking issue', group: 'Issues', target: 'number', fields: [{ key: 'blocker', label: 'Blocking issue number (same repository)', kind: 'number', required: true }] },
  'pr.edit': { title: 'Edit pull request', group: 'Pull requests', target: 'number', fields: [text('title', 'Title'), body, text('base', 'Base branch'), ...metadata, list('add-reviewer', 'Request reviewers'), list('remove-reviewer', 'Remove reviewers')] },
  'pr.comment': { title: 'Comment on pull request', group: 'Pull requests', target: 'number', fields: comment },
  'pr.review': { title: 'Review pull request', group: 'Pull requests', target: 'number', fields: [choice('event', 'Review', ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'], true), { ...body, label: 'Review comment' }] },
  'pr.close': { title: 'Close pull request', group: 'Pull requests', target: 'number', fields: [closeComment] },
  'pr.reopen': { title: 'Reopen pull request', group: 'Pull requests', target: 'number', fields: [closeComment] },
  'pr.ready': { title: 'Mark ready for review', group: 'Pull requests', target: 'number', fields: [] },
  'pr.draft': { title: 'Convert to draft', group: 'Pull requests', target: 'number', fields: [] },
  'pr.merge': { title: 'Merge pull request', group: 'Pull requests', target: 'number', destructive: true, fields: [choice('method', 'Merge method', ['merge', 'squash', 'rebase'], true), text('subject', 'Commit message'), { ...body, label: 'Extended description' }, { key: 'match-head-commit', label: 'Required PR head commit', kind: 'text', refreshOnChange: true, hint: 'The current PR head must equal this full commit SHA. The reviewed head is independently pinned.' }] },
  'pr.update-branch': { title: 'Update pull request branch', group: 'Pull requests', target: 'number', fields: [] },
  'pr.lock': { title: 'Lock pull request', group: 'Pull requests', target: 'number', fields: lock },
  'pr.unlock': { title: 'Unlock pull request', group: 'Pull requests', target: 'number', fields: [] },
  'comment.edit': { title: 'Edit conversation comment', group: 'Issues', target: 'number', fields: comment },
  'comment.delete': { title: 'Delete conversation comment', group: 'Issues', target: 'number', destructive: true, fields: [] },
  'label.create': { title: 'Create label', group: 'Labels', target: 'name', fields: [{ ...text('name', 'Label name', true), refreshOnChange: true, hint: 'Save to check whether this name creates a label or selects an existing label for a force update.' }, text('color', 'Color (six hex digits)', true), text('description', 'Description'), { key: 'force', label: 'Update color and supplied description if the label exists', kind: 'boolean', refreshOnChange: true }] },
  'label.edit': { title: 'Edit label', group: 'Labels', target: 'name', fields: [text('name', 'New name'), text('color', 'Color (six hex digits)'), text('description', 'Description')] },
  'label.delete': { title: 'Delete label', group: 'Labels', target: 'name', destructive: true, fields: [] },
  'milestone.create': { title: 'Create milestone', group: 'Milestones', target: 'none', fields: [text('title', 'Title', true), { ...body, label: 'Description' }, text('due-on', 'Due date (ISO 8601)')] },
  'milestone.edit': { title: 'Edit milestone', group: 'Milestones', target: 'number', fields: [text('title', 'Title'), { ...body, label: 'Description' }, text('due-on', 'Due date (ISO 8601)')] },
  'milestone.close': { title: 'Close milestone', group: 'Milestones', target: 'number', fields: [] },
  'milestone.reopen': { title: 'Reopen milestone', group: 'Milestones', target: 'number', fields: [] },
  'milestone.delete': { title: 'Delete milestone', group: 'Milestones', target: 'number', destructive: true, fields: [] },
  'release.upload': { title: 'Upload release assets', group: 'Releases', target: 'name', fields: [bool('clobber', 'Delete same-name assets before uploading (irreversible)')] },
  'release.delete-asset': { title: 'Delete release asset', group: 'Releases', target: 'name', destructive: true, fields: [text('name', 'Asset name', true)] },
  'release.create': { title: 'Create release', group: 'Releases', target: 'name', fields: [{ ...text('target', 'Target commit SHA or branch (default: repository default branch)'), refreshOnChange: true }, ...release, bool('generate-notes', 'Generate reviewed release notes'), { ...text('notes-start-tag', 'Previous tag for generated notes'), refreshOnChange: true }] },
  'release.edit': { title: 'Edit release', group: 'Releases', target: 'name', fields: [{ ...text('tag', 'Replacement release tag (old Git tag is retained)'), refreshOnChange: true }, { ...text('target', 'Target commit SHA or branch'), refreshOnChange: true }, ...release] },
  'release.delete': { title: 'Delete release', group: 'Releases', target: 'name', destructive: true, fields: [bool('cleanup-tag', 'Delete the remote tag after deleting the release')] },
};

export function operationSpec(type: string): OperationSpec {
  // hasOwn turns ['pr.merge'] into 'pr.merge'; every later comparison would not.
  if (typeof type !== 'string' || !Object.hasOwn(OPERATIONS, type)) throw new Error(`unsupported operation: ${typeof type === 'string' ? type : 'the type must be text'}`);
  return OPERATIONS[type];
}

/** An empty project list means no project change: it is dropped so the request behaves as if the field were absent. */
export function withoutEmptyProjectLists<T extends Record<string, unknown>>(fields: T): T {
  const out = { ...fields };
  for (const key of ['project', 'add-project', 'remove-project']) if (Array.isArray(out[key]) && (out[key] as unknown[]).length === 0) delete out[key];
  return out;
}

/**
 * GitHub ignores the commit title and description of a rebase merge, so a rebase request that carries
 * them is rejected rather than silently dropping approved text. The title is not blank.
 */
function validateMergeCommit(fields: OperationFields): void {
  if (fields.method === 'rebase' && (fields.subject !== undefined || fields.body !== undefined)) throw new Error('rebase merges take no commit title or description; use --merge or --squash, or drop --subject and --body');
  if (fields.subject === undefined) return;
  const subject = String(fields.subject);
  if (!subject.trim()) throw new Error('commit title cannot be empty; omit --subject to use the generated default title');
}

export function validateOperation(type: string, target: unknown, raw: unknown): { target: string; fields: OperationFields } {
  const spec = operationSpec(type);
  if (type === 'release.delete') deleteTagName(target);
  if (type === 'repo.read') return { target: repositoryRead(target).path, fields: { ...readFields(raw) } };
  if (type === 'repo.fetch') {
    if (target !== '' && target !== undefined) throw new Error('fetch requests take no target');
    return { target: '', fields: fetchFields(raw) };
  }
  if (isActions(type)) return validateActions(type, target, raw);
  if (isProject(type)) return validateProjectOperation(type, target, raw);
  if (isFileViewed(type)) return validateFileViewed(type, target, raw);
  if (isReviewCommentReaction(type)) return validateReviewCommentReaction(type, target, raw);
  if (isCommentPin(type)) return validateCommentPin(type, target, raw);
  if (isIssueDuplicate(type)) return validateIssueDuplicate(type, target, raw);
  if (typeof target !== 'string' || target.length > 255 || /[\x00-\x1f\x7f]/.test(target) || target.startsWith('-')) throw new Error('invalid target');
  if (spec.target === 'none' && target !== '') throw new Error('this command takes no target');
  if (spec.target === 'number' && !/^[1-9]\d{0,9}$/.test(target)) throw new Error('target must be a positive issue, PR, comment or milestone number');
  if (spec.target === 'name' && (!target.trim() || target === '.' || target === '..')) throw new Error('target name is required');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('fields must be an object');
  const src = raw as Record<string, unknown>;
  for (const k of Object.keys(src)) if (!spec.fields.some((s) => s.key === k)) throw new Error(`unsupported field: ${k}`);
  const fields: OperationFields = {};
  for (const f of spec.fields) {
    // Keep positional-only callers and stored requests valid; the submitted target
    // remains provenance, while this intent selects only label CREATE's name.
    const v = type === 'label.create' && f.key === 'name' && src.name === undefined ? target : src[f.key];
    if (v === undefined) { if (f.required) throw new Error(`${f.label} is required`); continue; }
    if (f.kind === 'boolean') {
      if (typeof v !== 'boolean') throw new Error(`${f.label} must be true or false`);
    } else if (f.kind === 'number') {
      if (!Number.isSafeInteger(v) || Number(v) < 1 || Number(v) > 9999999999) throw new Error(`${f.label} must be a positive integer`);
    } else if (f.kind === 'list') {
      if (!Array.isArray(v) || v.length > 50 || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > 200 || /^[\s-]|[\x00-\x1f\x7f,"]/.test(x))) throw new Error(`${f.label} must be a list of names`);
    } else {
      if (typeof v !== 'string' || v.includes('\0') || v.length > ((f.kind === 'markdown' || f.kind === 'json') ? 65536 : 1024)) throw new Error(`invalid ${f.label}`);
      // The page shows these in one line, where a line break would join the text around it.
      if (f.kind === 'text' && /[\x00-\x1f\x7f]/.test(v)) throw new Error(f.key === 'subject' ? 'commit title must be a single line without control characters; put the rest in --body' : `${f.label} must be one line without control characters`);
      if (f.required && !f.allowEmpty && !v.trim()) throw new Error(`${f.label} is required`);
      if (f.kind === 'choice' && !f.choices?.includes(v)) throw new Error(`invalid ${f.label}`);
    }
    fields[f.key] = structuredClone(v) as FieldValue;
  }
  if (isLastComment(type)) validateLastComment(fields);
  const stripped = withoutEmptyProjectLists(fields);
  for (const key of Object.keys(fields)) if (!(key in stripped)) delete fields[key];
  for (const key of ['assignee', 'add-assignee', 'remove-assignee']) {
    if ((fields[key] as string[] | undefined)?.includes('@')) throw new Error('assignees must be user logins');
  }
  for (const key of ['add-reviewer', 'remove-reviewer']) {
    const names = fields[key] as string[] | undefined;
    if (names?.some((n) => n === '@' || (n.includes('/') && (n.split('/').length !== 2 || n.split('/').some((p) => !p))))) throw new Error('reviewers must be user logins or owner/team slugs');
  }
  if (['issue.close', 'pr.close', 'issue.reopen', 'pr.reopen'].includes(type) && fields.comment !== undefined && !String(fields.comment).trim()) throw new Error('comment cannot be empty; omit --comment to change state without one');
  if (!(type === 'release.create' && fields['generate-notes'] === true) && fields.title !== undefined && !String(fields.title).trim()) throw new Error('title cannot be empty');
  if (fields.name !== undefined && !String(fields.name).trim()) throw new Error('name cannot be empty');
  if (type === 'label.create' && (String(fields.name).length > 255 || /[\x00-\x1f\x7f]/.test(String(fields.name)) || String(fields.name).startsWith('-') || ['.', '..'].includes(String(fields.name)))) throw new Error('invalid label name');
  if (fields.milestone !== undefined && !String(fields.milestone).trim()) throw new Error('milestone cannot be empty; use --remove-milestone');
  if (fields.color !== undefined && !/^[0-9a-fA-F]{6}$/.test(String(fields.color))) throw new Error('color must be six hex digits, without #');
  if (fields['due-on']) {
    const dueOn = String(fields['due-on']), date = new Date(dueOn);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(dueOn) || !Number.isFinite(date.getTime()) || date.toISOString() !== dueOn.replace(/Z$/, '.000Z')) throw new Error('due-on must be an ISO 8601 UTC date, e.g. 2026-12-01T00:00:00Z');
  }
  if (fields['remove-milestone'] && fields.milestone) throw new Error('cannot set and remove milestone together');
  if (type === 'issue.edit' && (fields['add-project'] as string[] | undefined)?.some((t) => (fields['remove-project'] as string[] | undefined)?.includes(t))) throw new Error('a project cannot be both added and removed in one edit');
  if (type.endsWith('.edit') && !Object.entries(fields).some(([key, value]) => Array.isArray(value) ? value.length > 0 : key === 'remove-milestone' || key === 'remove-type' ? value === true : true)) throw new Error('provide at least one field to edit');
  if (type === 'repo.fork') validateRepoFork(fields);
  if (type === 'repo.sync') validateRepoSync(fields);
  if (type === 'issue.transfer') validateIssueTransfer(target, fields);
  if (type === 'issue.develop') validateIssueDevelop(target, fields);
  if (type === 'label.clone') validateLabelClone(fields);
  validateIssueMetadata(type, fields);
  validateNativeStack(type, fields);
  if (type === 'pr.merge') {
    validateMergeCommit(fields);
    if (fields['match-head-commit'] !== undefined && !/^[0-9a-f]{40}$/.test(String(fields['match-head-commit']))) throw new Error('match-head-commit must be a full lowercase commit SHA');
  }
  if (type === 'stack.merge') parseMergeMessages(fields.messages, fields.pulls);
  if (type === 'pr.review' && fields.event !== 'APPROVE' && !String(fields.body ?? '').trim()) throw new Error('a comment or requested changes review needs a body');
  validateInlineReview(type, fields);
  validateFileReview(type, fields);
  if (isBranchRename(type)) validateBranchRename(type, target, fields);
  validateRepoCreate(type, fields);
  validateRepoEdit(type, fields);
  validateVariable(type, fields);
  validateSecretDelete(type, fields);
  validateRepoAdmin(type, fields);
  validateReleaseAssetEdit(type, fields);
  if (['release.create', 'release.edit'].includes(type)) {
    if (!isSafeBranch(target)) throw new Error('invalid release tag');
    if (fields['notes-start-tag'] !== undefined && fields['generate-notes'] !== true) throw new Error('--notes-start-tag requires --generate-notes');
    for (const key of ['tag', 'target', 'notes-start-tag']) if (fields[key] !== undefined && (typeof fields[key] !== 'string' || !isSafeBranch(String(fields[key])))) throw new Error(`invalid release ${key}`);
  }
  if (isReviewThread(type)) validateThreadOperation(type, target, fields);
  if (isReviewLifecycle(type)) validateReviewLifecycleOperation(type, target, fields);
  if (isPendingReview(type)) validatePendingReviewOperation(type, target, fields);
  if (isSubIssueOrder(type)) validateSubIssueOrderOperation(type, target, fields);
  return { target, fields };
}
