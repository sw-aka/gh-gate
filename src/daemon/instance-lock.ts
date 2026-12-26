import { closeSync, constants, openSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

/** open(2) on macOS: take an exclusive flock as part of the open. Node names no constant for it. */
const O_EXLOCK = 0x20;

export class AlreadyRunningError extends Error {}

/**
 * Lets one daemon at a time use a data folder. The lock is on the open folder itself: the kernel
 * grants it to exactly one opener, even when two start at the same instant, and drops it when that
 * process ends for any reason, also after kill -9. So there is no lock file to go stale and no pid
 * to compare. Node opens files close-on-exec, so a gh or git child cannot keep the lock.
 * Returns a function that releases it; the daemon never calls it.
 */
export async function lockDataFolder(dir: string, waitMs: number): Promise<() => void> {
  if (process.platform !== 'darwin') throw new Error('gh-gate runs on macOS only: it cannot lock its data folder here');
  for (const end = Date.now() + waitMs; ;) {
    try {
      const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK | O_EXLOCK);
      return () => closeSync(fd);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EAGAIN') throw e;
      if (Date.now() >= end) throw new AlreadyRunningError(`another gh-gate daemon is already using ${dir}; this one stops`);
    }
    await delay(100);
  }
}
