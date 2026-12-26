import { isSafeBranch } from './validate.ts';
import type { OperationFields } from './operations.ts';
export function deleteTagName(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length > 200 || !isSafeBranch(value)) throw new Error('release deletion requires one safe exact tag (at most 200 characters)');
}
export interface DeleteSnapshot {
  repository: { id: number; node_id: string | null; full_name: string; push: true };
  actor: { id: number; login: string };
  release: { id: number; tag_name: string; name: string | null; body: string | null; draft: boolean; immutable: false; prerelease: boolean; html_url: string; published_at: string | null; target_commitish: string };
  assets: { id: number; name: string; label: string | null; size: number; digest: string | null; updated_at: string }[];
  tag: { type: 'commit' | 'tag'; sha: string; commit: string } | null;
}
export interface DeleteReview {
  original: { repo: string; tag: string; fields: OperationFields };
  predecessor?: string; successor?: string;
  /** Set only by a trusted recovery inspection, never by submission/editor JSON. */
  constraint?: { snapshot: DeleteSnapshot; mode: 'release' | 'tag' };
  prepared?: boolean;
  progress: { kind: 'release' | 'tag'; state: 'attempted' | 'confirmed' }[];
}
export interface DeleteResult { repository: string; tag: string; releaseId: number; cleanup: boolean; tagOID: string | null; remoteComplete: true }
