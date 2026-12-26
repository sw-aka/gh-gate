// gh-gate daemon: agent socket + review UI + executor. Runs unsandboxed as the human.

import { mkdir, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { gateHome, paths } from '../shared/paths.ts';
import { mintLoginToken, writeLaunchFile, writeLoginFiles } from '../shared/auth.ts';
import { AlreadyRunningError, lockDataFolder } from './instance-lock.ts';
import { Store } from './store.ts';
import { Gate } from './gate.ts';
import { startAgentServer } from './agent-server.ts';
import { startUiServer } from './ui-server.ts';
import { notifyNewRequest } from './notify.ts';
import { startFetchBundleCleanup } from './repository-fetch.ts';
import { sweepMergePreviews, sweepMirrorLocks, YOUNG_LOCK_MS } from './git.ts';
import { sweepLfsIncoming } from './lfs-store.ts';
import { HIDDEN_CHARACTERS_RE } from '../shared/github-errors.ts';
import { HistoryRetention } from './history.ts';

const NOTIFICATION_LINK_TTL_MS = 24 * 3600_000;
/** Shorter than the ExitTimeOut the app gives launchd (macos/Core/LocalInstall.swift). */
const FINISH_LIMIT_MS = 45_000;
/** An update starts the new daemon while the old one may still be exiting. As long as launchd's default pause between starts. */
const LOCK_WAIT_MS = 10_000;

async function main() {
  await mkdir(gateHome(), { recursive: true, mode: 0o700 });
  // Before anything is loaded or deleted: two daemons on one folder could both run a request.
  await lockDataFolder(gateHome(), LOCK_WAIT_MS);
  // A new random port every start. A fixed port could be bound by an agent while the daemon is
  // down, letting it serve pages (and a Service Worker) on the UI's origin.
  const requestedPort = Number(process.env.GH_GATE_PORT ?? 0);
  let port = 0;
  // Fresh secret every start: links and sessions from an earlier run stop working.
  const secret = randomBytes(32).toString('hex');
  await rm(paths.launch, { recursive: true, force: true });
  // Scratch object directories of merge previews that an earlier daemon process left behind.
  await sweepMergePreviews().catch((e) => console.error('merge preview cleanup:', e));
  await sweepMirrorLocks().then(({ young, later }) => {
    if (young) setTimeout(() => void later().catch((e) => console.error('mirror lock cleanup:', e)), YOUNG_LOCK_MS).unref();
  }).catch((e) => console.error('mirror lock cleanup:', e));
  // Partial LFS uploads that an earlier daemon process left behind.
  await sweepLfsIncoming().catch((e) => console.error('LFS staging cleanup:', e));

  const store = new Store();
  await store.load();
  await store.removeLeftovers();
  const gate = new Gate(store, {
    onNewRequest: (r) => {
      // Names come from the agent and GitHub: escape hidden characters so the log cannot be visually spoofed.
      const shown = (v: unknown) => String(v).replace(HIDDEN_CHARACTERS_RE, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`);
      console.log(`new request ${r.id}: ${shown(r.repo)} ${shown(r.head)} -> ${shown(r.draft.base)}: ${shown(r.draft.title)}`);
      writeLaunchFile(port, mintLoginToken(secret, NOTIFICATION_LINK_TTL_MS), `/r/${r.id}`)
        .then((link) => notifyNewRequest(r, link))
        .catch((e) => console.error('notification failed:', e));
    },
  });

  await gate.initializeSecretSet();
  // An approved change finishes first; a second signal stops at once.
  // No input can survive shutdown; restart never restores a protected request.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => {
    gate.finishApproved(FINISH_LIMIT_MS)
      .then((finished) => { if (!finished) console.error('stopping with an approved request still running'); })
      .catch((e) => console.error('stopping:', e))
      .finally(() => { gate.closeSecretSet(); process.exit(0); });
  });
  process.once('exit', () => gate.closeSecretSet());

  const history = new HistoryRetention(gate);
  // Bind before publishing the secret and port, so `gh-gate open` never trusts a stale port.
  port = (await startUiServer(gate, { port: requestedPort, secret, history })).port;
  // After the bind: an interrupted request notifies the human with a link that needs the port.
  await gate.markInterruptedPreparations();
  await gate.markLegacyPublications();
  await writeLoginFiles(port, secret);
  startFetchBundleCleanup(store);
  await startAgentServer(gate);
  // Not awaited, like the history below: the daemon answers already.
  void gate.saveInterrupted();
  // Old resolved requests are deleted now, then hourly. Started once the daemon
  // answers, and not awaited: a first purge of a large history must not keep agents and the UI
  // waiting. Each deletion takes its own locks. It never rejects.
  void history.start();
  // Expired push grants leave the file, so that a clock set back cannot bring them back. Not at once: right after
  // the Mac starts, its clock may still be wrong.
  setInterval(() => void gate.dropExpiredGrants().catch((e) => console.error('expired push grants:', e)), 3600_000).unref();
  console.log(`gh-gate daemon ready`);
  console.log(`  agent socket: ${paths.socket}`);
  console.log(`  review UI:    http://127.0.0.1:${port}/ (sign in with \`gh-gate open\`)`);
}

process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));

main().catch((e) => {
  if (e instanceof AlreadyRunningError) { console.error(`gh-gate: ${e.message}`); process.exit(75); } // EX_TEMPFAIL
  console.error(e);
  process.exit(1);
});
