/**
 * Stop awaiting cancelled work and observe both of its eventual outcomes.
 * Callers must also invalidate state and abort the underlying I/O: this helper
 * alone cannot cancel an arbitrary promise or prevent its later side effects.
 */
export function abortable<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  if (!signal) return work();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('operation cancelled'));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    const done = () => signal.removeEventListener('abort', abort);
    try {
      Promise.resolve(work()).then(value => { done(); resolve(value); }, error => { done(); reject(error); });
    } catch (error) { done(); reject(error); }
  });
}
