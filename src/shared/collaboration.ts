import type { FieldSpec, OperationSpec } from './operations.ts';

const body: FieldSpec = { key: 'body', label: 'Description', kind: 'markdown', required: true };
const title: FieldSpec = { key: 'title', label: 'Title', kind: 'text', required: true };
// enrich reloads category evidence on save; refreshOnChange is also honored by the shared gate.
const category: FieldSpec = { key: 'category', label: 'Category', kind: 'text', required: true, refreshOnChange: true, hint: 'Name or slug of exactly one existing category in this repository.' };
export const COLLABORATION_OPERATIONS: Record<string, OperationSpec> = {
  'issue.delete': { title: 'Permanently delete issue', group: 'Issues', target: 'number', destructive: true, fields: [] },
  'discussion.create': { title: 'Create discussion', group: 'Discussions', target: 'none', fields: [title, body, category, { key: 'label', label: 'Labels', kind: 'list', refreshOnChange: true }] },
  'discussion.edit': { title: 'Edit discussion', group: 'Discussions', target: 'number', fields: [{ ...title, required: false }, { ...body, required: false }, { ...category, required: false }, { key: 'add-label', label: 'Add labels', kind: 'list', refreshOnChange: true }, { key: 'remove-label', label: 'Remove labels', kind: 'list', refreshOnChange: true }] },
  'discussion.comment': { title: 'Comment on discussion', group: 'Discussions', target: 'number', fields: [{ ...body, label: 'New top-level comment' }] },
};
export const isCollaboration = (type: string): boolean => Object.hasOwn(COLLABORATION_OPERATIONS, type);
