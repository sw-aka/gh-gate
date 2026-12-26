import type { OperationFields, OperationSpec } from './operations.ts';
import { REACTION_CONTENTS, type ReactionContent } from './reactions.ts';

export interface ReviewCommentReactionFields extends OperationFields { comment: string; commit: string; content: ReactionContent }
export const REVIEW_COMMENT_REACTION_OPERATIONS: Record<string, OperationSpec> = Object.fromEntries(['react', 'unreact'].map(action => [`pr.review-comment-${action}`, {
  title: `${action === 'react' ? 'Add' : 'Remove own'} reaction on inline review comment`, group: 'Pull requests', target: 'number',
  fields: [{ key: 'comment', label: 'Review comment ID', kind: 'text', required: true },
    { key: 'commit', label: 'Reviewed PR head commit', kind: 'text', required: true },
    { key: 'content', label: 'Reaction', kind: 'choice', required: true, choices: [...REACTION_CONTENTS] }],
} as OperationSpec]));
export const isReviewCommentReaction = (type: string): boolean => Object.hasOwn(REVIEW_COMMENT_REACTION_OPERATIONS, type);
export function validateReviewCommentReaction(type: string, target: unknown, fields: unknown): { target: string; fields: ReviewCommentReactionFields } {
  if (!isReviewCommentReaction(type)) throw new Error('unsupported review comment reaction operation');
  if (typeof target !== 'string' || !/^[1-9]\d{0,9}$/.test(target) || Number(target) > 2147483647) throw new Error('review comment reaction target must be a positive PR number within GraphQL Int bounds');
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || ![Object.prototype, null].includes(Object.getPrototypeOf(fields))) throw new Error('review comment reaction fields must be a plain object');
  for (const key of Reflect.ownKeys(fields)) {
    if (typeof key !== 'string' || !['comment', 'commit', 'content'].includes(key)) throw new Error('review comment reaction accepts only comment, commit and content');
    const property = Object.getOwnPropertyDescriptor(fields, key)!;
    if (!property.enumerable || !Object.hasOwn(property, 'value')) throw new Error('review comment reaction fields must be plain values');
  }
  const f = fields as Record<string, unknown>;
  if (typeof f.comment !== 'string' || !/^[1-9]\d{0,15}$/.test(f.comment) || !Number.isSafeInteger(Number(f.comment))) throw new Error('comment must be a canonical positive safe-integer comment ID');
  if (typeof f.commit !== 'string' || !/^[0-9a-f]{40}$/.test(f.commit)) throw new Error('commit must be the full lowercase reviewed PR head SHA');
  if (!REACTION_CONTENTS.includes(f.content as ReactionContent)) throw new Error('unsupported review comment reaction content');
  return { target, fields: { comment: f.comment, commit: f.commit, content: f.content as ReactionContent } };
}
/** Existing approved target only; never an invented reaction or success claim. */
export interface ReviewCommentReactionObservedTarget {
  repository: string; repositoryId: number; repositoryNodeId: string;
  id: number; node_id: string; url: string; html_url: string; pull_request_url: string;
  prId: number; prNodeId: string; prNumber: number; reviewId: number; reviewNodeId: string;
}
