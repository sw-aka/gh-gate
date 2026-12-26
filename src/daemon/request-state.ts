import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { GateRequest } from '../shared/types.ts';
import { gateHome } from '../shared/paths.ts';
import { REPO_RE } from '../shared/validate.ts';
import { deleteRequestPins } from './git.ts';
import { fetchBundlePath } from './repository-fetch.ts';

/** Daemon state that exists only for one request, removed before its record. Shared state is never touched. */
export async function removeRequestState(r: Pick<GateRequest, 'id' | 'repo'>): Promise<void> {
  if (!/^[0-9a-f]{12}$/.test(r.id)) throw new Error('invalid request id');
  // Mirror pins named after this request; the mirror and its shared refs stay.
  if (typeof r.repo === 'string' && REPO_RE.test(r.repo)) await deleteRequestPins(r.repo, r.id);
  // Staged release upload assets.
  await rm(join(gateHome(), 'assets', r.id), { recursive: true, force: true });
  // A gated fetch bundle (normally expired long before) and its partial file.
  const bundle = fetchBundlePath(r.id);
  await rm(bundle, { force: true });
  await rm(`${bundle}.tmp`, { force: true });
}

