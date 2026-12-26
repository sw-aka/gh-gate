// Trusted human adapter. Values and service handles never enter the shared request model.
import { randomBytes } from 'node:crypto';
import type { GateRequest, PrFields, WaitResult } from '../shared/types.ts';
import type { SecretInputMetadata } from '../shared/secret-input.ts';
import type { SecretReview, createSecretSetService } from './secret-set.ts';
import type { Store } from './store.ts';

type Service = Awaited<ReturnType<typeof createSecretSetService>>;
export type SavedSecretReview = Omit<SecretReview, 'id'> & {
  available: boolean;
  attemptedAt?: string;
  approvedRevision?: string;
  outcome?: 'created' | 'replaced' | 'blocked' | 'uncertain';
};
const unavailable = 'secret input unavailable; submit and review fresh input; no replay';
const publicError = 'secret request failed; ask the human to inspect its outcome before submitting fresh input';
export function secretWaitResult(r: GateRequest): WaitResult {
  return { id: r.id, type: 'secret.set', status: r.status, url: null, edited: false,
    rejectReason: r.status === 'rejected' ? 'secret request rejected by human' : null,
    error: r.status === 'failed' ? publicError : null };
}
export class SecretGate {
  #service: Service;
  #store: Store;
  #handles = new Map<string, { handle: string; client: string; reservation: object }>();
  #clients = new Map<string, object>();
  #decisions = new Map<string, string>();
  #locks = new Map<string, Promise<unknown>>();
  #timer: ReturnType<typeof setInterval>;
  #closed = false;
  #notify: (r: GateRequest) => void;
  #enqueue: (repo: string, work: () => Promise<void>) => void;
  #holdTerminal: (r: GateRequest) => () => void;
  constructor(service: Service, store: Store, notify: (r: GateRequest) => void, enqueue: (repo: string, work: () => Promise<void>) => void, holdTerminal: (r: GateRequest) => () => void) {
    this.#service = service; this.#store = store; this.#notify = notify; this.#enqueue = enqueue; this.#holdTerminal = holdTerminal;
    this.#timer = setInterval(() => {
      for (const id of this.#handles.keys()) void this.#locked(id, async () => {
        const r = this.#store.get(id);
        if (r?.status !== 'pending') return;
        try { this.#service.review(this.#handles.get(id)!.handle); }
        catch { await this.#fail(r); }
      }).catch(() => {});
    }, 5000);
    this.#timer.unref();
  }
  #locked<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.#locks.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    this.#locks.set(id, next);
    void next.finally(() => { if (this.#locks.get(id) === next) this.#locks.delete(id); }).catch(() => {});
    return next;
  }
  #drop(id: string) {
    const binding = this.#handles.get(id);
    if (binding) {
      this.#service.cancel(binding.handle);
      if (this.#clients.get(binding.client) === binding.reservation) this.#clients.delete(binding.client);
    }
    this.#handles.delete(id); this.#decisions.delete(id);
  }
  #saved(review: SecretReview): SavedSecretReview {
    const { id: _handle, ...safe } = review;
    return { ...safe, available: true };
  }
  #must(id: string): GateRequest {
    const r = this.#store.get(id);
    if (!r || r.type !== 'secret.set' || !r.secretSet || this.#closed) throw new Error(unavailable);
    return r;
  }
  async #fail(r: GateRequest): Promise<void> {
    this.#drop(r.id);
    const next = structuredClone(r);
    const release = this.#holdTerminal(next);
    try {
      next.status = 'failed'; next.error = unavailable;
      if (next.secretSet) next.secretSet.available = false;
      await this.#store.save(next, 'protected input discarded; fresh submission required');
    } finally { release(); }
  }
  async submit(metadata: SecretInputMetadata, bytes: Buffer, signal?: AbortSignal): Promise<GateRequest> {
    // Reserve the nonce synchronously and refuse duplicates across concurrent uploads.
    const client = metadata.client;
    if (this.#closed || !client || this.#clients.has(client) || this.#clients.size >= 16 || signal?.aborted) {
      bytes.fill(0); throw new Error('protected secret submission unavailable');
    }
    const reservation = {};
    this.#clients.set(client, reservation);
    let handle: string | undefined, id: string | undefined;
    let record: GateRequest | undefined, failed: Promise<void> | undefined;
    const discard = () => {
      if (id) this.#drop(id); else if (handle) this.#service.cancel(handle);
      if (this.#clients.get(client) === reservation) this.#clients.delete(client);
      // Start the terminal publication hold synchronously, even if an earlier
      // save is still pending. Store serializes the failed snapshot behind it.
      if (record) failed ??= this.#fail(record).catch(() => {});
    };
    signal?.addEventListener('abort', discard, { once: true });
    try {
      const review = await this.#service.submit(metadata.intent, bytes, signal); handle = review.id;
      if (this.#closed || signal?.aborted) throw new Error();
      id = randomBytes(6).toString('hex');
      const now = new Date().toISOString();
      const display: PrFields = { title: 'Set protected secret', body: '', base: '', draft: false, reviewers: [], assignees: [], labels: [], projects: [], milestone: null };
      const r: GateRequest = { id, type: 'secret.set', repo: review.intent.repo, status: 'pending', createdAt: now, updatedAt: now,
        secretSet: this.#saved(review), original: structuredClone(display), draft: display,
        agent: { cwd: '', argv: [], pid: 0, env: {} }, head: '', headSha: '', baseSha: null, headRemoteSha: null,
        commits: [], diff: '', prepareErrors: [], rejectReason: null, result: null, error: null, log: [] };
      record = r;
      this.#handles.set(id, { handle, client, reservation });
      await this.#store.save(r, 'protected secret submitted for individual human review');
      if (this.#closed || signal?.aborted) throw new Error();
      // Notifications contain fixed text only, never private review evidence or edited selectors.
      // A presentation hook cannot revoke an already persisted, queued request.
      try { void Promise.resolve(this.#notify({ ...r, secretSet: undefined, repo: '', agent: { cwd: '', argv: [], pid: 0, env: {} } })).catch(() => {}); }
      catch { /* notification delivery is best-effort */ }
      return r;
    } catch {
      discard();
      await failed;
      throw new Error('protected secret submission failed; input discarded');
    } finally { signal?.removeEventListener('abort', discard); bytes.fill(0); }
  }
  async review(id: string): Promise<GateRequest> {
    return this.#locked(id, async () => {
      const r = this.#must(id);
      if (r.status === 'pending') {
        try {
          const binding = this.#handles.get(id);
          if (!binding || this.#service.review(binding.handle).revision !== r.secretSet!.revision) throw new Error();
        } catch { await this.#fail(r); }
      }
      return this.#store.get(id)!;
    }).catch(() => { throw new Error(unavailable); });
  }
  edit(id: string, metadata: SecretInputMetadata, bytes?: Buffer, signal?: AbortSignal): Promise<GateRequest> {
    let record: GateRequest | undefined, failed: Promise<void> | undefined;
    const discard = () => {
      bytes?.fill(0);
      // Only an edit that acquired the lock and validated its revision owns the
      // input. Queued/aborted edits must not invalidate another edit's handle.
      // Once started, drop the handle/reservation and hold publication NOW,
      // queuing failure behind any in-flight save rather than awaiting that save.
      if (record) failed ??= this.#fail(record).catch(() => {});
    };
    signal?.addEventListener('abort', discard, { once: true });
    if (signal?.aborted) discard();
    return this.#locked(id, async () => {
      if (signal?.aborted) throw new Error();
      const r = this.#must(id), binding = this.#handles.get(id);
      if (r.status !== 'pending' || !binding || metadata.revision !== r.secretSet!.revision) throw new Error('secret review is stale or unavailable');
      record = r;
      try {
        const review = await this.#service.edit(binding.handle, metadata.revision!, metadata.intent, bytes);
        if (this.#closed || signal?.aborted) throw new Error();
        const next = structuredClone(r); next.repo = review.intent.repo; next.secretSet = this.#saved(review);
        // Retain the refreshed safe intent/revision if persistence or cancellation
        // fails after preparation; incomplete preparation retains the old review.
        record = next;
        await this.#store.save(next, 'protected intent saved; evidence refreshed');
        if (this.#closed || signal?.aborted) throw new Error();
        signal?.removeEventListener('abort', discard);
        return next;
      } catch { discard(); await failed; throw new Error('secret edit failed; input discarded'); }
    }).catch(() => { throw new Error('secret edit failed; review stale or input unavailable'); }).finally(() => {
      signal?.removeEventListener('abort', discard); bytes?.fill(0);
    });
  }
  approve(id: string, body: unknown): Promise<GateRequest> {
    return this.#locked(id, async () => {
      const r = this.#must(id), binding = this.#handles.get(id);
      const b = body as Record<string, unknown>;
      if (!b || Object.keys(b).length !== 1 || b.revision !== r.secretSet!.revision || !binding || r.status !== 'pending') throw new Error('save and review the exact secret revision before approving');
      try { if (this.#service.review(binding.handle).revision !== b.revision) throw new Error(); }
      catch { await this.#fail(r); throw new Error(unavailable); }
      const approved = structuredClone(r); approved.status = 'approved'; approved.secretSet!.approvedRevision = b.revision as string;
      try { await this.#store.save(approved, 'protected secret approved by human'); }
      catch { await this.#fail(r); throw new Error('secret approval could not be saved; input discarded'); }
      this.#decisions.set(id, b.revision as string);
      this.#enqueue(approved.repo, () => this.#execute(id, binding.handle, b.revision as string));
      return approved;
    }).catch(() => { throw new Error('save and review the exact secret revision; approval unavailable'); });
  }
  async #execute(id: string, handle: string, revision: string) {
    const assertApproved = async (serviceId: string, serviceRevision: string) => {
      const r = this.#must(id);
      if (this.#handles.get(id)?.handle !== serviceId || serviceId !== handle || serviceRevision !== revision ||
        this.#decisions.get(id) !== revision || r.status !== 'approved' || r.secretSet!.revision !== revision ||
        r.secretSet!.approvedRevision !== revision || r.automaticApproval) throw new Error();
    };
    let outcome: SavedSecretReview['outcome'];
    try {
      const result = await this.#service.execute(handle, revision, {
        assertApproved,
        markAttempted: async (sid, rev) => {
          await assertApproved(sid, rev);
          const next = structuredClone(this.#must(id));
          if (next.secretSet!.attemptedAt) throw new Error();
          next.secretSet!.attemptedAt = new Date().toISOString();
          await this.#store.save(next, 'protected secret dispatch intent saved; no replay');
        },
      });
      outcome = result.effect;
    } catch (e) { outcome = (e as Error).message.includes('outcome uncertain') ? 'uncertain' : 'blocked'; }
    finally { this.#drop(id); }
    const saved = this.#store.get(id);
    if (!saved) return;
    // Parent Store API (54e0176): hold before any terminal mutation and release only
    // after terminal persistence, including the conservative failed-save fallback.
    const terminal = structuredClone(saved);
    const release = this.#holdTerminal(terminal);
    try {
      terminal.status = outcome === 'created' || outcome === 'replaced' ? 'done' : 'failed';
      terminal.secretSet!.available = false; terminal.secretSet!.outcome = outcome;
      terminal.error = outcome === 'uncertain' ? 'secret write outcome uncertain; inspect GitHub; no replay' : outcome === 'blocked' ? unavailable : null;
      await this.#store.save(terminal, terminal.status === 'done' ? 'GitHub accepted secret write; value cannot be verified' : 'protected secret execution failed; no replay');
    } catch {
      terminal.status = 'failed'; terminal.secretSet!.available = false;
      terminal.secretSet!.outcome = 'uncertain';
      terminal.error = 'secret terminal persistence failed; inspect GitHub; no replay';
      try { await this.#store.save(terminal, 'protected secret terminal persistence failed; no replay'); }
      catch { /* dispatch intent remains durable; restart refuses replay */ }
    } finally { release(); }
  }

  finish(id: string, status: 'rejected' | 'cancelled', reason?: string): Promise<GateRequest> {
    return this.#locked(id, async () => {
      const r = this.#must(id);
      if (r.status !== 'pending') throw new Error('only pending secret requests can be withdrawn');
      this.#drop(id);
      const next = structuredClone(r);
      const release = this.#holdTerminal(next);
      try {
        next.status = status; next.secretSet!.available = false;
        next.rejectReason = status === 'rejected' ? (typeof reason === 'string' ? reason.slice(0, 4000) : 'Rejected by human') : null;
        await this.#store.save(next, `protected secret ${status}`);
        return next;
      } catch {
        next.status = 'failed'; next.error = 'secret decision persistence failed; input discarded; no replay';
        next.rejectReason = null;
        try { await this.#store.save(next, 'protected secret decision persistence failed; no replay'); }
        catch { /* publish failed even if storage remains unavailable */ }
        throw new Error('secret decision could not be saved; input discarded');
      } finally { release(); }
    }).catch(() => { throw new Error('secret decision could not be saved; input discarded'); });
  }
  close() { this.#closed = true; clearInterval(this.#timer); this.#service.close(); this.#handles.clear(); this.#clients.clear(); this.#decisions.clear(); }
}
