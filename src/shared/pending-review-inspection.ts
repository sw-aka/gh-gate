import type { PreparedPendingReviewComment } from './pending-review-comments.ts';
import type { PendingReviewStartTarget } from './pending-reviews.ts';

export type PendingReviewInspectionState = 'exact-pending' | 'pending-differs' | 'submitted'
  | 'absent-or-inaccessible' | 'unknown-target' | 'unavailable';
export type ObservedReviewState = 'PENDING' | 'COMMENTED' | 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED';
export type InspectionReadonly<T> = T extends readonly (infer Entry)[] ? readonly InspectionReadonly<Entry>[]
  : T extends object ? { readonly [Key in keyof T]: InspectionReadonly<T[Key]> } : T;

export interface InspectedReviewUser { id: number; node_id: string; login: string; type: string }
export interface InspectedReviewPr {
  id: number; node_id: string; number: number; title: string; state: string; merged: boolean; draft: boolean;
  repository: { id: number; full_name: string }; user: InspectedReviewUser;
  head: { sha: string; ref: string }; base: { sha: string; ref: string }; updated_at: string; html_url: string;
}
export interface InspectedReview {
  id: number; node_id: string; user: InspectedReviewUser; state: ObservedReviewState; body: string;
  commit_id: string | null; submitted_at: string | null; created_at: string | null; updated_at: string | null;
  html_url: string; pull_request_url: string;
}
export interface InspectedReviewComment {
  id: number; node_id: string; pull_request_review_id: number; user: InspectedReviewUser;
  body: string; path: string; diff_hunk: string; commit_id: string; original_commit_id: string;
  line: number | null; original_line: number | null; start_line: number | null; original_start_line: number | null;
  side: string | null; start_side: string | null; subject_type: string | null; in_reply_to_id: number | null;
  position: number | null; original_position: number | null; created_at: string; updated_at: string;
  html_url: string; url: string; pull_request_url: string; anchorEvidence?: Record<string, unknown>;
}
export interface PendingReviewInspectionProposal {
  commit: string; baseCommit: string; body: string; comments: PreparedPendingReviewComment[];
}
export interface PendingReviewObservedBundle {
  viewer: InspectedReviewUser; pr: InspectedReviewPr; review: InspectedReview; comments: InspectedReviewComment[];
}

/** Passive evidence only. No creation attribution, executable candidate, or write authority. */
export type PendingReviewStartInspection = InspectionReadonly<{
  sourceId: string;
  state: PendingReviewInspectionState;
  target: PendingReviewStartTarget | null;
  approvedProposal: PendingReviewInspectionProposal | null;
  observedBundle: PendingReviewObservedBundle | null;
  headChanged: boolean | null;
  baseChanged: boolean | null;
  checkedAt: string;
  /** Stable evidence hash; excludes checkedAt, never an approval revision. */
  evidenceRevision: string;
  diagnostics: string[];
}>;
