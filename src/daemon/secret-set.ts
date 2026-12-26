/**
 * Dormant backend unit: not registered with Gate, CLI, catalog or HTTP/UI routes.
 * Only a trusted human-approval adapter may call execute.
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createGitHubTransport } from './github-transport.ts';
import { githubToken } from './github.ts';
import { createSecretValues } from './secret-values.ts';
import { secretIntent, secretCollection } from '../shared/secret-set.ts';
import type { SecretIntent } from '../shared/secret-set.ts';
import { sameSecretEvidence, secretEvidence } from './secret-set-evidence.ts';
import type { SecretEvidence } from './secret-set-evidence.ts';

export const SECRET_RETENTION_MS = 15 * 60_000;
export interface SecretReview {
  id: string;
  revision: string;
  intent: Readonly<SecretIntent>;
  evidence: SecretEvidence;
  expiresAt: string;
  valueSupplied: true;
}
export interface SecretApproval {
  /** Must verify saved human decision, exact request/revision and pending cancellation. */
  assertApproved(id: string, revision: string): Promise<void>;
  /** Durably persist dispatch intent BEFORE sending. Never persist input/ciphertext. */
  markAttempted(id: string, revision: string): Promise<void>;
}
export interface SecretSetDependencies {
  /** Required, dynamic repository allowlist check; throw to deny. */
  authorize(repo: string): Promise<void>;
  /**
   * Required synchronous policy check after ALL awaits, immediately before fetch.
   * Read current policy (not a cached async result); return literal true or throw.
   * Promises/void are rejected.
   */
  authorizeDispatch(repo: string): true;
  // Test-only injection; production defaults to the private daemon credential and fetch.
  token?: (signal?: AbortSignal) => Promise<string>;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}
interface Entry {
  controller: AbortController;
  intent: Readonly<SecretIntent>;
  revision: string;
  deadline: number;
  expiresAt: string;
  state: 'preparing' | 'ready' | 'executing';
  evidence?: SecretEvidence;
}

export async function createSecretSetService(deps: SecretSetDependencies) {
  if (typeof deps?.authorize !== 'function' || typeof deps?.authorizeDispatch !== 'function') {
    throw new Error('secret service requires asynchronous and synchronous policy adapters');
  }
  const values = await createSecretValues();
  return new SecretSetService(values, deps);
}

class SecretSetService {
  #values: Awaited<ReturnType<typeof createSecretValues>>;
  #entries = new Map<string, Entry>();
  #transport: ReturnType<typeof createGitHubTransport>;
  #authorize: SecretSetDependencies['authorize'];
  #authorizeDispatch: SecretSetDependencies['authorizeDispatch'];
  #now: () => number;
  #timer: ReturnType<typeof setInterval>;
  #closed = false;

  constructor(values: Awaited<ReturnType<typeof createSecretValues>>, deps: SecretSetDependencies) {
    this.#values = values;
    this.#authorize = deps.authorize.bind(deps);
    this.#authorizeDispatch = deps.authorizeDispatch.bind(deps);
    this.#now = deps.now ?? (() => performance.now());
    this.#transport = createGitHubTransport({ token: deps.token ?? githubToken, fetch: deps.fetch, maxResponseBytes: 256 * 1024 });
    this.#timer = setInterval(() => this.#sweep(), 30_000);
    this.#timer.unref();
  }

  #sweep(): void {
    for (const [id, entry] of this.#entries) if (this.#now() >= entry.deadline) this.cancel(id);
  }
  #entry(id: string): Entry {
    this.#sweep();
    const entry = this.#entries.get(id);
    if (this.#closed || !entry) throw new Error('secret request unavailable; submit fresh input');
    return entry;
  }
  #alive(id: string, entry: Entry): void {
    if (this.#entry(id) !== entry) throw new Error('secret request changed');
  }
  #atDispatch(id: string, entry: Entry): void {
    this.#alive(id, entry);
    const authorized: unknown = this.#authorizeDispatch(entry.intent.repo);
    if (authorized !== true) {
      // A miswired async adapter must neither dispatch nor leak an unhandled rejection.
      void Promise.resolve(authorized).catch(() => {});
      throw new Error('secret dispatch requires synchronous authorization');
    }
    // Preserve cancellation/expiry/shutdown even if the policy adapter invalidated us.
    this.#alive(id, entry);
  }

  /** Human-only projection. Never use it for agent status, errors or audit messages. */
  review(id: string): SecretReview {
    const entry = this.#entry(id);
    if (entry.state !== 'ready' || !entry.evidence) throw new Error('secret review unavailable');
    return structuredClone({ id, revision: entry.revision, intent: entry.intent, evidence: entry.evidence, expiresAt: entry.expiresAt, valueSupplied: true });
  }

  /**
   * Bytes are consumed/wiped synchronously before the first network/policy await.
   * The optional signal destroys preparing input and aborts its scoped transport;
   * callers need not wait for a review/handle before cancelling preparation.
   */
  async submit(input: unknown, bytes: Uint8Array, signal?: AbortSignal): Promise<SecretReview> {
    const id = randomUUID();
    const abort = () => this.cancel(id);
    try {
      this.#sweep();
      if (this.#closed || this.#entries.size >= 16 || signal?.aborted) throw new Error();
      const intent = secretIntent(input);
      this.#values.replace(id, bytes);
      const entry: Entry = { controller: new AbortController(), intent, revision: randomUUID(), deadline: this.#now() + SECRET_RETENTION_MS, expiresAt: new Date(Date.now() + SECRET_RETENTION_MS).toISOString(), state: 'preparing' };
      this.#entries.set(id, entry);
      signal?.addEventListener('abort', abort, { once: true });
      await this.#prepare(id, entry);
      return this.review(id);
    } catch {
      this.cancel(id);
      throw new Error('secret preparation failed; input discarded');
    } finally { signal?.removeEventListener('abort', abort); if (bytes instanceof Uint8Array) bytes.fill(0); }
  }

  /**
   * Trusted human edit: replace ALL selectors; optional bytes replace the value.
   * Every edit invalidates approval and reloads evidence, including value-only edits.
   * A failed edit destroys the request rather than retaining a stale approvable draft.
   */
  async edit(id: string, revision: string, input: unknown, bytes?: Uint8Array): Promise<SecretReview> {
    let started = false;
    try {
      const entry = this.#entry(id);
      if (entry.state !== 'ready' || entry.revision !== revision) throw new Error();
      entry.state = 'preparing'; started = true;
      entry.revision = randomUUID(); entry.evidence = undefined;
      entry.intent = secretIntent(input);
      if (bytes !== undefined) this.#values.replace(id, bytes);
      await this.#prepare(id, entry);
      return this.review(id);
    } catch {
      if (started) this.cancel(id);
      throw new Error('secret edit failed; review unavailable or input discarded');
    } finally { if (bytes instanceof Uint8Array) bytes.fill(0); }
  }

  async #prepare(id: string, entry: Entry): Promise<void> {
    const guard = async () => {
      this.#alive(id, entry);
      await this.#authorize(entry.intent.repo);
      this.#alive(id, entry);
    };
    await this.#transport.withCredential(async api => {
      const atDispatch = () => this.#atDispatch(id, entry);
      const before = await secretEvidence(api, entry.intent, guard, atDispatch);
      const after = await secretEvidence(api, entry.intent, guard, atDispatch);
      sameSecretEvidence(before, after);
      this.#alive(id, entry);
      entry.evidence = before; entry.state = 'ready';
    }, guard, entry.controller.signal);
  }

  /**
   * No automatic approval path. One execution attempt consumes this request even if
   * a preflight fails. No persisted values or restart/recovery import can replay it.
   */
  async execute(id: string, revision: string, approval: SecretApproval): Promise<{ effect: 'created' | 'replaced'; valueVerified: false }> {
    const entry = this.#entry(id);
    if (entry.state !== 'ready' || entry.revision !== revision || !entry.evidence) throw new Error('secret approval is stale or unavailable');
    // Reserve synchronously, before any caller hook or credential await.
    entry.state = 'executing';
    const intent = entry.intent, evidence = entry.evidence;
    let dispatched = false;
    try {
      const { assertApproved, markAttempted } = approval;
      if (typeof assertApproved !== 'function' || typeof markAttempted !== 'function') throw new Error();
      const guard = async () => {
        this.#alive(id, entry);
        await this.#authorize(intent.repo);
        this.#alive(id, entry);
        await assertApproved.call(approval, id, revision);
        this.#alive(id, entry);
        // Approval hooks can wait; policy may have been revoked while waiting.
        await this.#authorize(intent.repo);
        this.#alive(id, entry);
      };
      return await this.#transport.withCredential(async api => {
        const atDispatch = () => this.#atDispatch(id, entry);
        sameSecretEvidence(evidence, await secretEvidence(api, intent, guard, atDispatch));
        const encrypted_value = this.#values.seal(id, evidence.publicKey.key);
        this.#values.delete(id);
        await guard();
        await markAttempted.call(approval, id, revision);
        await guard();
        // Check identity/key/policy AFTER the durable hook; never adopt new evidence.
        sameSecretEvidence(evidence, await secretEvidence(api, intent, guard, atDispatch));
        const result = await api.jsonResponse(`${secretCollection(intent)}/${intent.name.toUpperCase()}`, 'PUT', { encrypted_value, key_id: evidence.publicKey.key_id }, async () => {
          await guard();
        }, () => {
          atDispatch();
          dispatched = true;
        });
        // GitHub reports 201=create / 204=replace. An unexpected effect is uncertainty,
        // not permission to silently reinterpret the approved creation/replacement.
        if (result.status !== (evidence.effect === 'create' ? 201 : 204)) throw new Error();
        return { effect: evidence.effect === 'create' ? 'created' : 'replaced', valueVerified: false };
      }, guard, entry.controller.signal);
    } catch {
      // Drop upstream errors and causes, including hooks and malicious echoed bodies.
      throw new Error(dispatched
        ? 'secret write outcome uncertain; inspect GitHub; this request cannot replay'
        : 'secret write blocked; input discarded; submit and review a new request');
    } finally { this.cancel(id); }
  }

  /** Rejection, cancellation, expiry, failure and success all destroy retained input. */
  cancel(id: string): void {
    const entry = this.#entries.get(id);
    this.#values.delete(id); this.#entries.delete(id);
    entry?.controller.abort();
  }
  close(): void {
    clearInterval(this.#timer);
    for (const id of this.#entries.keys()) this.cancel(id);
    this.#values.close(); this.#closed = true;
  }
}
