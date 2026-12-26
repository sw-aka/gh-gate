import type { PendingReviewStartInspection } from './pending-review-inspection.ts';
/** A read-only reconciliation report; preparing any candidate creates a new pending approval. */
export interface RecoveryItem {
  key: string;
  title: string;
  state: 'complete' | 'remaining' | 'blocked' | 'uncertain';
  detail: string;
  url?: string;
}
export interface RecoveryChoice {
  key: string;
  type: string;
  title: string;
  description: string;
  existingRequest?: { id: string; status: string };
}
export interface RecoveryInspection {
  /** Complete passive evidence; never an executable recovery candidate. */
  privateReview?: PendingReviewStartInspection;
  sourceId: string;
  revision: string;
  checkedAt: string;
  outcome: 'complete' | 'remaining' | 'blocked' | 'unsupported';
  summary: string;
  items: RecoveryItem[];
  candidates: RecoveryChoice[];
}
/**
 * Daemon-owned provenance of a recovery request. A deferred (project-reading) request also keeps the human
 * inspection revision it was prepared under, so a daemon restart can rebuild its verifier from this link.
 */
export interface RecoveryLink { sourceId: string; candidateKey: string; inspectionRevision?: string }
