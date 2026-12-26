import { homedir } from 'node:os';
import { join } from 'node:path';

/** Root of all gh-gate state. Override with GH_GATE_HOME (tests, alternate installs). */
export function gateHome(): string {
  if (process.env.GH_GATE_HOME) return process.env.GH_GATE_HOME;
  // node sets NODE_TEST_CONTEXT in test processes: they must name their own state directory.
  if (process.env.NODE_TEST_CONTEXT) throw new Error('tests must set GH_GATE_HOME; refusing the real gh-gate directory');
  return join(homedir(), 'Library', 'Application Support', 'gh-gate');
}

/**
 * The agent socket lives in its own directory so a sandbox profile can allow exactly this
 * directory and nothing else under gateHome() (the UI secret must stay unreadable to agents).
 */
export const paths = {
  get agentDir() { return join(gateHome(), 'agent'); },
  get socket() { return join(gateHome(), 'agent', 'agent.sock'); },
  get requests() { return join(gateHome(), 'requests'); },
  get mirrors() { return join(gateHome(), 'mirrors'); },
  /** Copies of public repositories that agents fetched without asking; deleted again soon. */
  get publicMirrors() { return join(gateHome(), 'public-mirrors'); },
  get tmp() { return join(gateHome(), 'tmp'); },
  get launch() { return join(gateHome(), 'launch'); },
  get uiSecret() { return join(gateHome(), 'ui-secret'); },
  get uiPort() { return join(gateHome(), 'ui-port'); },
  /** Optional: repos agents may request (owner/name or owner/*, one per line). */
  get allowedRepos() { return join(gateHome(), 'allowed-repos'); },
  /** Human-only automatic approval rules; never inside the agent socket directory. */
  get automaticApprovals() { return join(gateHome(), 'automatic-approvals.json'); },
  /** Hashes of failed writes that GitHub may have made, kept after history retention deleted their requests. */
  get unknownWrites() { return join(gateHome(), 'unknown-writes.json'); },
  /** Human-only history retention setting; never inside the agent socket directory. */
  get historySettings() { return join(gateHome(), 'history-settings.json'); },
  /** When history retention last looked at the clock; see HistoryClock. */
  get historyClock() { return join(gateHome(), 'history-clock.json'); },
};
