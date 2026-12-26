import type { OperationFields, OperationSpec } from './operations.ts';

export const REACTION_CONTENTS = ['+1', '-1', 'laugh', 'hooray', 'confused', 'heart', 'rocket', 'eyes'] as const;
export type ReactionContent = typeof REACTION_CONTENTS[number];
export const REACTION_OPERATIONS: Record<string, OperationSpec> = Object.fromEntries(
  ['issue', 'pr', 'comment'].flatMap((kind) => ['react', 'unreact'].map((action) => [`${kind}.${action}`, {
    title: `${action === 'react' ? 'Add' : 'Remove own'} reaction ${kind === 'pr' ? 'on pull request' : kind === 'comment' ? 'on conversation comment' : 'on issue'}`,
    group: kind === 'pr' ? 'Pull requests' : 'Issues', target: 'number',
    fields: [{ key: 'content', label: 'Reaction', kind: 'choice', required: true, choices: [...REACTION_CONTENTS] }],
  } as OperationSpec])),
);
export const isReaction = (type: string): boolean => Object.hasOwn(REACTION_OPERATIONS, type);

/** No reaction ID or arbitrary endpoint can be supplied by a requester or editor. */
export function validateReactionOperation(type: string, target: unknown, raw: unknown): { target: string; fields: { content: ReactionContent } & OperationFields } {
  if (!isReaction(type)) throw new Error(`unsupported reaction operation: ${type}`);
  if (typeof target !== 'string' || !/^[1-9]\d{0,9}$/.test(target)) throw new Error('reaction target must be a positive issue, PR or conversation comment number');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('reaction fields must be an object');
  const f = raw as Record<string, unknown>;
  if (Object.keys(f).some((key) => key !== 'content')) throw new Error('reaction accepts only content; reaction IDs cannot be supplied');
  if (!REACTION_CONTENTS.includes(f.content as ReactionContent)) throw new Error('reaction content must be +1, -1, laugh, hooray, confused, heart, rocket or eyes');
  return { target, fields: { content: f.content as ReactionContent } };
}
