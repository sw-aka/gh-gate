import type { OperationFields, OperationSpec } from './operations.ts';

export const COMMENT_PIN_OPERATIONS: Record<string, OperationSpec> = {
  'comment.pin': { title: 'Pin issue comment', group: 'Issues', target: 'number', fields: [] },
  'comment.unpin': { title: 'Unpin issue comment', group: 'Issues', target: 'number', fields: [], destructive: true },
};
export const isCommentPin = (type: string): boolean => Object.hasOwn(COMMENT_PIN_OPERATIONS, type);
/** Only identities of the already existing, approved comment and its actual issue. */
export interface CommentPinObservedTarget {
  repository: string; repositoryId: number; repositoryNodeId: string;
  id: number; node_id: string; url: string; html_url: string;
  issueId: number; issueNodeId: string; issueNumber: number; issueUrl: string;
}
export function validateCommentPin(type: string, target: unknown, fields: unknown): { target: string; fields: OperationFields } {
  if (!isCommentPin(type)) throw new Error('unsupported comment pin operation');
  if (typeof target !== 'string' || !/^[1-9]\d{0,15}$/.test(target) || !Number.isSafeInteger(Number(target))) throw new Error('comment pin target must be a positive safe integer comment ID');
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || ![Object.prototype, null].includes(Object.getPrototypeOf(fields)) || Reflect.ownKeys(fields).length) throw new Error('comment pin accepts only empty plain fields');
  return { target, fields: {} };
}
