import type { OperationFields } from './operations.ts';

/** Daemon-owned provenance. Caller fields never carry generated text or pins. */
export interface ReleaseNotesReview {
  original: { repo: string; tag: string; fields: OperationFields };
  intent: { repo: string; tag: string; fields: OperationFields };
  overrides: { title?: string; body?: string };
  generated?: { title: string; body: string };
  previousGenerated?: { title: string; body: string };
  predecessor?: string;
  successor?: string;
}
export const generatedRelease = (type: string, fields?: OperationFields) => type === 'release.create' && fields?.['generate-notes'] === true;
export function composeReleaseNotes(review: ReleaseNotesReview): { title: string; body: string } {
  if (!review.generated) throw new Error('Generate release notes and review the result before approving');
  const f = review.intent.fields;
  return {
    title: review.overrides.title ?? (typeof f.title === 'string' && f.title !== '' ? f.title : review.generated.title),
    body: review.overrides.body ?? (f.body ? `${f.body}\n${review.generated.body}` : review.generated.body),
  };
}
