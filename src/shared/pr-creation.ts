/** Daemon-owned, serializable PR creation intent and execution audit. */
export interface PrCreationFields {
  readonly title: string;
  readonly body: string;
  readonly base: string;
  readonly draft: boolean;
  readonly 'maintainer-can-modify'?: boolean;
  readonly reviewers: readonly string[];
  readonly assignees: readonly string[];
  readonly labels: readonly string[];
  readonly milestone: string | null;
  readonly projects: readonly string[];
}

export interface PrCreationUser {
  readonly id: number;
  readonly login: string;
}

export interface PrCreationTeam {
  readonly id: number;
  readonly slug: string;
}

export interface PrCreationHeadRepository {
  readonly id: number;
  readonly nodeId: string;
  readonly fullName: string;
  readonly owner: string;
  readonly ownerType: 'User' | 'Organization';
}

/** All identities are resolved through canonical reads before approval. No API paths. */
export interface PrCreationPlan {
  readonly version: 1;
  readonly repo: string;
  readonly repositoryId: number;
  readonly head: string;
  readonly headRepository?: PrCreationHeadRepository;
  readonly headSha: string;
  readonly baseSha: string;
  readonly fields: PrCreationFields;
  readonly labels: readonly { readonly id: number; readonly name: string }[];
  readonly assignees: readonly PrCreationUser[];
  readonly reviewers: readonly PrCreationUser[];
  readonly teams: readonly PrCreationTeam[];
  readonly milestone: { readonly id: number; readonly number: number; readonly title: string } | null;
  /** Binds @me and reviewer/author checks to the credential used during preparation. */
  readonly viewer: PrCreationUser | null;
}

export type PrCreationStepKey = 'create' | 'labels' | 'assignees' | 'milestone' | 'reviewers';

export interface PrCreationTarget {
  readonly repo: string;
  readonly repositoryId: number;
  /** Pull request REST ID, not its issue REST ID. */
  readonly id: number;
  readonly number: number;
  readonly url: string;
}

export interface PrCreationStep {
  readonly key: PrCreationStepKey;
  readonly label: string;
  readonly status: 'waiting' | 'running' | 'done' | 'failed';
  /** A failed call after dispatch is uncertain, even when an HTTP error was returned. */
  readonly outcome: 'not-dispatched' | 'uncertain' | 'confirmed';
  readonly error?: string;
}

/** Checkpoints are full immutable snapshots, never instructions to resume execution. */
export interface PrCreationProgress {
  readonly version: 1;
  readonly created: PrCreationTarget | null;
  readonly steps: readonly PrCreationStep[];
  readonly failedStep: PrCreationStepKey | null;
  readonly error: string | null;
}

export interface PrCreationExecutionOptions {
  readonly beforeRead?: () => Promise<void>;
  /** Private current repository policy check. Called again after every dispatch-time await. */
  beforeWrite: () => Promise<void>;
  /** Create-only family check after credentials and every awaited preflight read. */
  beforeCreate?: () => Promise<void> | void;
  /** Must durably persist before resolving. Rejection stops execution immediately. */
  checkpoint: (progress: PrCreationProgress) => Promise<void>;
}
