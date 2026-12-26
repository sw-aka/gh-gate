/**
 * `gh-gate doctor`: does gh-gate work from here, and could a program started here change GitHub without it?
 * It looks only at this Mac, and the service answers from this Mac too. It sends no request, writes
 * nothing, and never prints a login.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, openSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { paths } from '../shared/paths.ts';

export interface Finding { check: string; state: 'ok' | 'open' | 'problem' | 'unknown'; text: string }
export interface Doctor { reachable: boolean; isolated: boolean; findings: Finding[] }
export interface DoctorEnvironment {
  home: string;
  env: NodeJS.ProcessEnv;
  /** What the service answers on the agent socket; throws with a readable reason. */
  service: () => Promise<void>;
  /** Whether the service has a GitHub login of its own; null when it does not say. */
  signedIn: () => Promise<boolean | null>;
  /** Runs a program without a shell and gives its output, or null when it cannot start. */
  run: (command: string, args: string[]) => { status: number | null; stdout: string } | null;
}

export const run: DoctorEnvironment['run'] = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 20 });
  return result.error ? null : { status: result.status, stdout: result.stdout };
};

/** Opening is the real test: a sandbox can refuse a file that its permission bits allow. */
function readable(path: string): boolean {
  try { closeSync(openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)); return true; } catch { return false; }
}
/** A private key by any name: everything in ~/.ssh that is not known to be something else. */
function sshKey(folder: string): boolean {
  try { return readdirSync(folder).some((name) => !/^(\.|config|known_hosts|authorized_keys|environment|rc$)|\.pub$/.test(name) && readable(join(folder, name)) && !listable(join(folder, name))); } catch { return false; }
}
const listable = (path: string) => { try { readdirSync(path); return true; } catch { return false; } };
const writable = (path: string) => { try { accessSync(path, constants.W_OK); return true; } catch { return false; } };

/** What a token's own prefix says about it. The token itself never leaves this function. */
function loginKind(token: string): 'none' | 'account' | 'limited' | 'other' {
  if (!token) return 'none';
  if (/^(gho|ghp|ghu)_/.test(token)) return 'account';
  return token.startsWith('github_pat_') ? 'limited' : 'other';
}

export async function examine({ home, env, service, signedIn, run }: DoctorEnvironment): Promise<Doctor> {
  const findings: Finding[] = [];
  const add = (check: string, state: Finding['state'], text: string) => { findings.push({ check, state, text }); };

  let reachable = true;
  try { await service(); add('service', 'ok', 'The gh-gate service answers.'); }
  catch (error) { reachable = false; add('service', 'problem', (error as Error).message); }

  // The service's login, not the one of this program: in a sandbox only the service has one.
  if (reachable) {
    const account = await signedIn().catch(() => null);
    if (account) add('account', 'ok', 'gh-gate has a GitHub login for the changes you approve.');
    else if (account === false) add('account', 'problem', 'gh-gate is not signed in to GitHub, so no request can work. Ask the human to open the gh-gate app, choose Setup and sign in.');
    else add('account', 'unknown', 'gh-gate did not say whether it is signed in to GitHub. If requests fail, ask the human to look at Setup in the gh-gate app.');
  }

  const login = run('gh', ['auth', 'token', '--hostname', 'github.com']);
  if (!login) add('gh', 'problem', 'The GitHub CLI (gh) was not found. gh-gate needs it for its own GitHub login.');
  else {
    const kind = loginKind(login.status === 0 ? login.stdout.trim() : '');
    if (kind === 'none') add('login', 'ok', 'Programs started here get no GitHub login from gh. That is right for an agent: gh-gate reads GitHub for it.');
    else if (kind === 'limited') add('login', 'unknown', 'gh has a fine-grained token here. An agent needs none, because gh-gate reads GitHub for it. gh-gate cannot see what this token may do.');
    else add('login', 'open', 'gh can use a GitHub login here that can change GitHub without asking you.');
  }

  // Asks for the entry's name only, never for the password, so macOS shows no prompt.
  if (run('/usr/bin/security', ['find-internet-password', '-s', 'github.com'])?.status === 0) add('keychain', 'unknown', 'The Keychain holds a GitHub password for git, and this program can see its entry. git may be able to push with it. A sandbox for an agent should not reach the Keychain.');

  const ssh = env.SSH_AUTH_SOCK ? run('ssh-add', ['-l']) : null;
  if (ssh?.status === 0) add('ssh', 'open', 'The SSH agent offers a key here. If GitHub knows that key, git can push with it.');
  else if (sshKey(join(home, '.ssh'))) add('ssh', 'open', 'The SSH keys in ~/.ssh can be read here.');
  else add('ssh', 'ok', 'No SSH key can be used here.');

  if (readable(paths.uiSecret)) add('review', 'open', 'The key to the review page can be read here, so a program could open the page and approve.');
  else add('review', 'ok', 'The key to the review page cannot be read here.');

  const later = [['your home folder', ''], ['~/.local/bin', '.local/bin'], ['~/Library/LaunchAgents', 'Library/LaunchAgents'], ['~/.zshrc', '.zshrc'], ['~/.zprofile', '.zprofile'], ['~/.gitconfig', '.gitconfig'], ['~/.config/gh', '.config/gh']]
    .filter(([, path]) => writable(join(home, path))).map(([name]) => name);
  if (writable('/opt/homebrew/bin')) later.push('/opt/homebrew/bin');
  if (later.length) add('programs', 'open', `These can be changed here and are used later as you: ${later.join(', ')}.`);
  else add('programs', 'ok', 'Programs and settings that run later as you cannot be changed here.');

  return { reachable, isolated: !findings.some((finding) => finding.state === 'open'), findings };
}

const MARK = { ok: 'ok     ', open: 'open   ', problem: 'problem', unknown: 'check  ' };

export function describe({ reachable, isolated, findings }: Doctor): string {
  const lines = findings.map((finding) => `${MARK[finding.state]}  ${finding.text}`);
  const signedOut = findings.some((finding) => finding.check === 'account' && finding.state === 'problem');
  const end = [
    !reachable ? 'gh-gate does not work from here.' : signedOut ? 'gh-gate can be reached from here, but it cannot do anything until it is signed in to GitHub.'
      : 'gh-gate can be reached from here. "gh-gate test" sends a harmless request to try the whole way.',
    isolated && findings.some((finding) => finding.state === 'unknown' && finding.check !== 'account') ? 'No sure way around gh-gate was found, but look at the points marked "check".'
      : isolated ? 'Nothing found that would let a program started here change GitHub without gh-gate.'
      : 'A program started here could change GitHub without gh-gate. In your own Terminal that is normal.\nIf you ran this inside an agent\'s sandbox, close the points marked "open".',
  ];
  return `${lines.join('\n')}\n\n${end.join('\n')}\n`;
}

export const doctorEnvironment = (service: DoctorEnvironment['service'], signedIn: DoctorEnvironment['signedIn']): DoctorEnvironment => ({ home: homedir(), env: process.env, service, signedIn, run });
