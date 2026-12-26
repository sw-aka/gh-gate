import type { OperationFields, OperationSpec } from './operations.ts';

export const isLastComment = (type: string) => ['issue.comment-last', 'pr.comment-last'].includes(type);
const spec = (group: OperationSpec['group']): OperationSpec => ({
  title: 'Edit or delete your last conversation comment', group, target: 'number', destructive: true,
  fields: [
    { key: 'mode', label: 'Action on the pinned comment', kind: 'choice', choices: ['edit', 'delete'], required: true,
      hint: 'Changing the action never changes the pinned comment or acting account. Untick the replacement body before choosing delete.' },
    { key: 'body', label: 'Replacement comment body', kind: 'markdown' },
    { key: 'create-if-none', label: 'Create if this account has no comment', kind: 'boolean',
      hint: 'Only with edit. Creation is possible only when the reviewed context proves there is no eligible comment.' },
  ],
});
export const LAST_COMMENT_OPERATIONS = { 'issue.comment-last': spec('Issues'), 'pr.comment-last': spec('Pull requests') };
export function validateLastComment(fields: OperationFields) {
  if (fields.mode === 'delete') {
    if (fields.body !== undefined) throw new Error('delete-last does not accept a body');
    if (fields['create-if-none'] === true) throw new Error('create-if-none requires edit-last');
  } else if (typeof fields.body !== 'string' || !fields.body.trim()) throw new Error('edit-last requires a nonempty body or body-file');
  if (typeof fields.body === 'string' && new TextEncoder().encode(fields.body).length > 65536) throw new Error('last-comment body exceeds 65536 UTF-8 bytes');
}
