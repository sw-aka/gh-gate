import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Replaces a file in one step and waits until it is on the drive: on macOS, Node's sync() is
 * F_FULLFSYNC, which also empties the drive's cache. Without the folder's sync a power cut could
 * bring back the older file, and with it an approval already carried out or a rule already removed.
 */
export async function writeDurable(file: string, data: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tmp, 'wx', 0o600);
    try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
    await rename(tmp, file);
  } catch (e) { await rm(tmp, { force: true }).catch(() => {}); throw e; }
  const folder = await open(dirname(file), 'r');
  try { await folder.sync(); } finally { await folder.close(); }
}
