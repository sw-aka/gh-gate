import type { GateRequest } from './types.ts';

/**
 * The live GitHub state no longer matches the reviewed revision. Only this error marks an approval as stale
 * (the page then requires Refresh); allowlist, policy and transient failures stay retryable.
 */
export class StaleStateError extends Error {}

/** A verifier lives only in memory, so a deferred recovery request loaded after a daemon restart must be verified again. */
export const RESTART_VERIFICATION_ERROR = 'recovery must be verified again after a daemon restart; press Refresh';
/** A deferred recovery request saved without the inspection it was prepared under cannot be verified again. */
export const UNVERIFIABLE_RECOVERY_ERROR = 'recovery can no longer be verified; use Cancel request, then inspect recovery again';

/**
 * Why a deferred recovery submission may not be approved yet, or null when no block applies. Only a
 * successful verifier run in background preparation clears it; draft saves and template selection never do.
 */
export function verificationBlock(r: Pick<GateRequest, 'verifyOnPrepare' | 'verification'>): string | null {
  if (!r.verifyOnPrepare || r.verification?.ok === true) return null;
  return r.verification?.error ?? 'recovery has not been verified; press Refresh';
}
