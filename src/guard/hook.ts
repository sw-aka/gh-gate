/** Answers one PreToolUse event: exit code 2 and a reason on stderr block the command. */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkShellCommand, type Denial, type GuardContext } from './policy.ts';

const MAX_SCRIPT = 256 * 1024;

export function guardContext(agent: string, cwd: string | undefined, home = homedir()): GuardContext {
  const shell = shellSnapshot(agent === 'codex' ? join(process.env.CODEX_HOME ?? join(home, '.codex'), 'shell_snapshots') : join(process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'shell-snapshots'));
  return {
    cwd, home, ...shell,
    gitAlias(name, folder) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
      const found = spawnSync('git', ['config', '--get', `alias.${name}`], { cwd: folder, encoding: 'utf8', timeout: 3000 });
      return found.status === 0 ? found.stdout.trim() : null;
    },
    readScript(path, folder) {
      try {
        const full = path.startsWith('~/') ? join(home, path.slice(2)) : resolve(folder ?? '/', path);
        const info = statSync(full);
        if (!info.isFile() || info.size > MAX_SCRIPT) return null;
        const text = readFileSync(full, 'utf8');
        if (text.includes('\0')) return null;
        return /^#!/.test(text) && !/^#![^\n]*\b(?:ba|z|da|k|fi)?sh\b/.test(text) ? null : text;
      } catch { return null; }
    },
  };
}

/** Aliases and functions of the user's shell, from the newest copy the agent keeps of it. */
function shellSnapshot(folder: string): Pick<GuardContext, 'aliases' | 'functions'> {
  const aliases = new Map<string, string>(), functions = new Map<string, string>();
  try {
    const newest = readdirSync(folder).filter(n => n.endsWith('.sh')).map(n => ({ path: join(folder, n), time: statSync(join(folder, n)).mtimeMs })).sort((a, b) => b.time - a.time)[0];
    const text = newest && statSync(newest.path).size < 4 * 1024 * 1024 ? readFileSync(newest.path, 'utf8') : '';
    for (const match of text.matchAll(/^alias (?:-- )?([^\s=']+)=(?:'((?:[^']|'\\'')*)'|(\S*))$/gm)) aliases.set(match[1], (match[2] ?? match[3]).replaceAll(`'\\''`, "'"));
    for (const match of text.matchAll(/^([\w.:+!-]+) ?\(\) ?\{\n([\s\S]*?)^\}/gm)) if (/\b(?:gh|push|hub)\b/.test(match[2])) functions.set(match[1], match[2]);
  } catch { /* no snapshot */ }
  return { aliases, functions };
}

export function denialText(denial: Denial): string {
  return `Blocked by gh-gate. ${denial.reason} ${denial.instead} Do not look for another way around this block.`;
}

export interface HookAnswer { code: number; error: string }

export function answerHook(agent: string, input: string, context = guardContext): HookAnswer {
  let script: unknown, cwd: unknown;
  try {
    const event = JSON.parse(input) as { tool_input?: { command?: unknown }; cwd?: unknown };
    script = event.tool_input?.command; cwd = event.cwd;
  } catch { return { code: 2, error: 'Blocked by gh-gate. The hook input could not be read, so the command was not checked.' }; }
  // Some versions give the command as a list of arguments.
  if (Array.isArray(script)) script = script.map(part => `'${String(part).replaceAll("'", `'\\''`)}'`).join(' ');
  if (typeof script !== 'string') return { code: 0, error: '' };
  const denial = checkShellCommand(script, context(agent, typeof cwd === 'string' ? cwd : undefined));
  return denial ? { code: 2, error: denialText(denial) } : { code: 0, error: '' };
}
