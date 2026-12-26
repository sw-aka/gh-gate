import type { DevelopResult } from './issue-develop.ts';
import type { ForkProgress } from './repo-fork.ts';
import type { ReviewCommentReactionObservedTarget } from './review-comment-reactions.ts';
import type { FileViewedObservedTarget } from './file-viewed.ts';
import type { TemplateSelection, TemplateState } from './templates.ts';
import type { OperationFields, OperationSpec } from './operations.ts';
import type { RecoveryLink } from './recovery.ts';
import type { PrCreationPlan, PrCreationProgress, PrCreationTarget } from './pr-creation.ts';
import type { PendingReviewStartProgress } from './pending-reviews.ts';
import type { RequestEdit } from './edits.ts';
import type { BranchRenameObservedTarget } from './branch-rename.ts';
import type { IssueDuplicateObservedTarget } from './issue-duplicate.ts';
import type { CommentPinObservedTarget } from './comment-pin.ts';
import type { StoredFetchResult } from './repository-fetch.ts';
// Wire and storage types shared by the gh-gate CLI, daemon and UI.

export type RequestStatus =
  | 'pending'
  | 'approved' // approved, executor running
  | 'done' // executed successfully
  | 'failed' // approved but execution failed
  | 'rejected'
  | 'cancelled';

/** Pull request fields: what the agent asked for, and what the human edits. */
export interface PrFields {
  title: string;
  body: string;
  base: string;
  draft: boolean;
  'maintainer-can-modify'?: boolean;
  reviewers: string[];
  assignees: string[];
  labels: string[];
  milestone: string | null;
  projects: string[];
}

/** Body of POST /requests on the agent socket (sent by `gh-gate pr create`). */
export interface PrCreateSubmission {
  type: 'pr.create';
  template?: TemplateSelection;
  repo: string; // owner/name
  head: string; // branch name on the remote
  headSha: string; // pinned commit, must already be on GitHub
  headRepo?: string; // owner/name of a different repository
  baseSha?: string; // required for fork heads
  fields: PrFields;
  /** Unverified context claimed by the agent side, shown to the human as-is. */
  agent: {
    cwd: string;
    argv: string[];
    pid: number;
    env: Record<string, string>;
  };
}

export interface CommitInfo {
  sha: string;
  author: string;
  date: string;
  subject: string;
  body: string;
  /** The author's email. Absent on commits saved before it was recorded. */
  email?: string;
  /** Present only when the committer is not the author. */
  committer?: { name: string; email: string };
}

/**
 * Paths that commits of a push touch and the shown diff does not contain, because a later commit
 * undoes the change: `removed` (the file is gone at the end), `reverted` (it has its old content
 * again) or `restored` (deleted, then put back). `commits` hold a state the end result does not have.
 */
export interface PassingChanges {
  files: { path: string; kind: 'removed' | 'reverted' | 'restored'; commits: string[] }[];
  /** How many more such paths there are than `files` lists. */
  more: number;
  /** The push is over the limits of this check, so there can be paths that are not counted at all. */
  incomplete: boolean;
}

export interface GateRequest {
  /** Human-only secret review metadata; never value/ciphertext/service handle. */
  secretSet?: import('../daemon/secret-gate.ts').SavedSecretReview;
  /** Daemon-owned, non-replayable fork dispatch and accepted repository identity. */
  repoFork?: ForkProgress;
  /** Daemon-owned repository creation dispatch marker and GitHub's response, for recovery. */
  repoCreate?: { destination: string; dispatchedAt: string; refused?: number; created?: { id: number; full_name: string; html_url: string; created_at: string } };
  /** JSON returned by one approved repository GET, or an array of complete pages. */
  readResult?: unknown;
  readResultPaginated?: boolean;
  /** Set with a result that went through the filters of 1.0.0. An agent never gets one that an older version saved. */
  readResultFiltered?: true;
  /** The content of a read without asking is deleted at this time; the record stays. */
  readResultUntil?: string;
  /** Set when that content was deleted. */
  readResultExpired?: true;
  /**
   * Why a read that is free for public repositories was asked about after all: GitHub did not answer without a
   * login, it never does for this kind of read (`login`), its rate limit is used up `until` then, or gh-gate
   * stopped it for `reason`.
   */
  publicRead?: { outcome: 'refused' | 'login' | 'limited' | 'stopped'; until?: string; reason?: string };
  /** Refs and bundle metadata from one approved gated fetch (the bundle itself is a daemon file). */
  fetchResult?: StoredFetchResult;
  /** Daemon-owned record of the standing human rule used for this execution. */
  /**
   * `rule`: a standing rule approved it. `always-allow`: the human approved and saved a standing read rule.
   * `public`: GitHub answered without a login. `all-repositories`: the human allows reading everything.
   */
  automaticApproval?: { ruleId: string; approvedAt: string; source?: 'rule' | 'always-allow' | 'public' | 'all-repositories';
    /** git.push only: the one push grant that covered it; it must stay unchanged until the write. */
    grantId?: string };
  /** Existing PR/file/account association retained after an uncertain viewing-state change. */
  fileViewedOutcome?: { outcome: 'uncertain'; observedTarget?: FileViewedObservedTarget };
  /** Existing published review comment retained after an uncertain own-reaction transition. */
  reviewCommentReactionOutcome?: { outcome: 'uncertain'; observedTarget?: ReviewCommentReactionObservedTarget };
  /** Existing issue comment retained after an unconfirmed pin transition. */
  commentPinOutcome?: { outcome: 'uncertain'; observedTarget?: CommentPinObservedTarget };
  /** Existing issue and canonical association pins retained after one uncertain close. */
  issueDuplicateOutcome?: { outcome: 'uncertain'; observedTarget: IssueDuplicateObservedTarget };
  /** Daemon-owned evidence from one uncertain remote branch rename attempt. */
  branchRenameOutcome?: { outcome: 'uncertain'; observedTarget?: BranchRenameObservedTarget };
  /** Existing canonical asset retained after one uncertain metadata mutation. */
  releaseAssetEditOutcome?: { outcome: 'uncertain'; observedTarget: { id: number; node_id: string; url: string; releaseId: number; releaseNodeId: string; tag: string; repositoryId: number; repositoryNodeId: string; repository: string } };
  /** Canonical observation from one uncertain public whole-file comment attempt. */
  fileReviewOutcome?: { outcome: 'uncertain'; observedTarget?: { id: number; node_id: string; url: string; html_url: string; pull_request_url: string }; observedComment?: Record<string, any> };
  /** Daemon-owned observation of the single private review creation attempt. */
  pendingReviewStart?: PendingReviewStartProgress;
  /** Daemon-owned saved PR intent and durable partial outcome. Never supplied by agents. */
  prCreation?: { plan: PrCreationPlan; revision: string; progress: PrCreationProgress };
  /** Daemon-owned original undispatched layer plans for new creation recovery. */
  creationRecovery?: { sourceId: string; plans: PrCreationPlan[] };
  /** Private immutable metadata recovery constraints, attached only by inspected preparation. */
  prCreationRecovery?: { sourceId: string; plan: PrCreationPlan; target: PrCreationTarget; issueId: number; fields: OperationFields };
  template?: TemplateState;
  id: string;
  type: string;
  /** Daemon-owned provenance; the agent cannot set this through a submission body. */
  recovery?: RecoveryLink;
  /** Present for v2 operations. Legacy PR comparison fields below remain for stored v1 compatibility. */
  operation?: {
    releaseDelete?: import('./release-delete.ts').DeleteReview;
    releaseUpload?: import('./release-upload.ts').UploadReview;
    releaseNotes?: import('./release-notes.ts').ReleaseNotesReview;
    target: string;
    spec: OperationSpec;
    original: OperationFields;
    draft: OperationFields;
    snapshot: Record<string, any>;
    revision: string;
    /** Human-only repo.read edits retain the submitted intent and invalidate every prior approval. */
    readIntent?: { original: { repo: string; path: string; paginate: boolean }; generation: string };
    assets?: import('./release-upload.ts').UploadAsset[];
    stack?: { refs: { ref: string; sha: string }[] };
    /** A GitHub stack merge, saved before it is sent. `uuid` is GitHub's name for it, so recovery can ask for its result;
     *  without one no answer arrived, and GitHub may still make the merge. */
    asyncMerge?: { pull: number; uuid?: string };
    publication?: { ref: string; sha: string | null };
    steps?: { label: string; status: 'waiting' | 'running' | 'done' | 'failed'; url?: string; error?: string }[];
    /** Human-only labels, same order as steps, with project owner and number. Never sent to the agent. */
    displayLabels?: string[];
    /** One saved canonical creation plan per stack layer, prepared before publication. */
    prCreations?: { plan: PrCreationPlan; progress: PrCreationProgress }[];
  };
  status: RequestStatus;
  createdAt: string;
  updatedAt: string;
  repo: string;
  head: string;
  headSha: string;
  headRepo?: string;
  /** Immutable copy of what the agent submitted. */
  original: PrFields;
  /** The human's working copy; this is what gets executed. */
  draft: PrFields;
  agent: PrCreateSubmission['agent'];
  /** Filled in by the daemon from its private mirror. */
  baseSha: string | null;
  commits: CommitInfo[];
  /** pr.update-branch only: the live base tip and the base commits (head..baseSha) GitHub will merge into the PR head. */
  incoming?: { baseSha: string; commits: CommitInfo[] } | null;
  /** A non-fast-forward push: commits on the remote ref that the reviewed commit does not contain, which the push discards. */
  removedCommits?: CommitInfo[];
  /** The remote tip last shown for a force-with-lease push; a review that finds another tip blocks once. Absent before the first such review. */
  leaseShownTip?: string | null;
  /** Unified diff (git diff base...head) from the mirror. */
  diff: string;
  /** Set where a diff was compared with the list of changed files (git.ts, diffMark). Absent in a request saved before 1.0.0. */
  diffMark?: string;
  /** Problems found while preparing (e.g. mirror fetch failed). Approve is blocked if non-empty. */
  prepareErrors: string[];
  /** GitHub project data is still being read in the background; the agent sees a plain pending request. Approve is refused until it clears. */
  preparing?: boolean;
  /** Saved while a standing rule is about to approve this pending request and the human was not told: a restart tells them. */
  awaitingRule?: boolean;
  /** For a failed write: what gh-gate knows about GitHub's side (see daemon/write-ledger.ts). Absent in requests of older versions. */
  writeOutcome?: 'none' | 'refused' | 'maybe';
  /** For a failed write that GitHub may have made: when it failed. Set once and different for each, so it names it (see `uncertainEarlier.at`). */
  lostAt?: string;
  /** The same write failed before and GitHub may have made it, so no rule approves this one. `rule`: one would have.
   * `other`: not the same write, but one of its type in the same place. `id`: null after history retention deleted it.
   * `at`: when it failed, which names it. The human's approval must name the one shown on the page. */
  uncertainEarlier?: { id: string | null; at: string; rule: boolean; other?: true };
  /** Human-only receipt for an explicit operation preparation. Success is persisted
   * with its evidence/revision; draft enrichment must never manufacture success. */
  operationPreparation?: { id: string } & (
    | { state: 'pending' | 'failed' }
    | { state: 'succeeded'; revision: string }
  );
  /** Set on a deferred recovery submission: every preparation (including Refresh) must pass its verification. */
  verifyOnPrepare?: boolean;
  /** Result of the last background verifier run for a deferred recovery submission; written only by runPreparation. */
  verification?: { ok: boolean; error?: string };
  /**
   * Push only: changed files whose diff is not in `diff` because the change exceeds the render
   * budget, plus every binary file of such a push. Present only when non-empty. The page
   * lists them for the human, and no standing rule approves such a push. digest identifies the exact list.
   */
  unreviewed?: { files: { path: string; pathHex: string; status: 'A' | 'M' | 'D' | 'T'; oldMode: string; newMode: string; oldSha: string | null; newSha: string | null; size: number | null; binary: boolean; linkTarget: { text: string; truncated: boolean } | null }[]; totalBytes: number; digest: string };
  /**
   * Push and stack publication only: Git LFS objects the pushed pointer files name that are not in
   * commits GitHub already has. `upload`: staged by the agent and uploaded after approval, before the
   * refs move; otherwise GitHub must already hold it. totalBytes counts the uploads.
   */
  lfs?: { objects: { oid: string; size: number; paths: string[]; upload: boolean }[]; totalBytes: number };
  /** Stacks only: how many characters of `diff` belong to each layer, from the bottom up. */
  diffLayers?: number[];
  /** Push and stack publication only: changes inside the pushed history that `diff` does not show. Absent when there are none. */
  passing?: PassingChanges;
  /** Sha of the head branch on GitHub at the last check, or null if it is not there. */
  headRemoteSha: string | null;
  rejectReason: string | null;
  result: { url: string; edited: boolean; urls?: string[];
    /** approvals.update: the repository's rule as saved. */
    rules?: import('./approvals-update.ts').SavedRules;
    releaseDelete?: import('./release-delete.ts').DeleteResult;
    issueDevelop?: DevelopResult;
    /** pr.merge with merge or squash: the commit title and description sent to GitHub. */
    mergeCommit?: { title: string; description: string } } | null;
  error: string | null;
  log: { at: string; msg: string }[];
}

/** What the agent-side wait endpoint returns. */
export interface WaitResult {
  readResult?: unknown;
  readResultPaginated?: boolean;
  fetchResult?: StoredFetchResult;
  readResultExpired?: true;
  /** GitHub's limit for reads without a login is used up until then, so this read had to ask. */
  publicReadLimitedUntil?: string;
  /** Why gh-gate did not read this public repository without asking, such as its size. */
  publicReadStopped?: string;
  id: string;
  status: RequestStatus;
  /** Set when a standing repository rule approved the request without the human. */
  automaticApproval?: { ruleId: string };
  url: string | null;
  edited: boolean;
  /** Changed fields the human made before approving; present only for approved, done or failed requests. */
  edits?: RequestEdit[];
  editsTruncated?: boolean;
  rejectReason: string | null;
  error: string | null;
  result?: GateRequest['result'];
  steps?: NonNullable<GateRequest['operation']>['steps'];
  type?: string;
  repo?: string;
}
