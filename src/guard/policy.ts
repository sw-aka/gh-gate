/**
 * Decides whether a shell command an agent wants to run writes to GitHub without gh-gate.
 *
 * This is a guardrail for agents without a sandbox, not a security boundary. It stops the direct
 * routes (gh, git push, the GitHub API) and explains the approved one. A program, a script it cannot
 * read or an MCP server can still reach GitHub with the user's login.
 */
import { posix } from 'node:path';
import { nativeCommand } from '../shared/native-commands.ts';
import { QUOTED, ShellSyntaxError, SPLIT, isUnknown, parseShell, word, type Command, type Word } from './shell.ts';

export interface Denial {
  reason: string;
  /** What to do instead. */
  instead: string;
  /** False when the command could not be understood, rather than known to write. */
  known: boolean;
}

/** What the policy may look up outside the command. Every lookup is optional and read-only. */
export interface GuardContext {
  cwd?: string;
  /** The user's home folder, for `~` and `$HOME`. */
  home?: string;
  /** Shell aliases the agent's shell may have, by name. */
  aliases?: ReadonlyMap<string, string>;
  /** Bodies of shell functions the agent's shell may have, by name. */
  functions?: ReadonlyMap<string, string>;
  /** The value of `git config alias.<name>` in a folder. */
  gitAlias?: (name: string, cwd: string | undefined) => string | null;
  /** The text of a script file, or null when it is missing, too large or not text. */
  readScript?: (path: string, cwd: string | undefined) => string | null;
  /** How long one check may take, in milliseconds. */
  limit?: number;
}

const MAX_DEPTH = 12;
/** Limits on the work for one check, so that no command can keep the hook busy. */
const MAX_SCRIPTS = 2000, MAX_TEXT = 4_000_000, MAX_MS = 3000;
class TooMuchWork extends Error {}
/** Git settings that can send a push to a path somewhere else, or read such settings from another file: an argument or a variable that starts with one. */
const REDIRECTS = /^(?:-c|--config(?:-env)?=)?(?:url\.\S{0,600}insteadof(?![^\s=])|remote\.(?:\.|[^\s=]{0,300}\/)|include(?:if\..{0,300})?\.path(?![^\s=]))/i;
/** `NAME=value` that gives git other settings. No file at all is harmless. */
const GIT_SETTINGS = /^GIT_CONFIG(?:_GLOBAL|_SYSTEM|_PARAMETERS)?=(?!(?:\/dev\/null)?$)|^GIT_CONFIG_KEY_\d+=(?=(.*))/s;
/** The same in program code, a patch or a text for a file, where it can be written in many ways. A file that is only named after such a setting does not count. */
const REDIRECT_TEXT = /(?<!\/)insteadof(?![\w.-])|insteadof(?=\/[gimpew\d]{0,9}(?:$|[\s'";}]))|(?<![\w./-])remote\.(?:\.|[^\s=]{0,300}\/)|\binclude(?:if\.[^\n]{0,300})?\.path(?![\w./-])|\[\s{0,20}include(?:if\b[^\]\n]{0,300})?\]|\bGIT_CONFIG(?!_NOSYSTEM\b|_(?:GLOBAL|SYSTEM)["'\]]{0,2}\s{0,20}[=:,]\s{0,20}["']?\/dev\/null(?![\w./-]))(?:_|\b)/i;
/** An include with its path in the quotes of program code, which counts when the text names git too: other settings files have both words. */
const QUOTED_INCLUDE = /(["'])include\1[^\n]{0,100}(["'])path\2/i;
const redirectsIn = (text: string) => REDIRECT_TEXT.test(text) || QUOTED_INCLUDE.test(text) && /\bgit(?:config)?\b/i.test(text);
/** Files git reads its settings from: the user's own, and those in the folder of a repository or a worktree. */
const GIT_FILES = /(?:^|\/)(?:\.gitconfig|(?:git|[^/]*\.git(?:\/.*)?)\/config(?:\.worktree)?)$/;
const ASK = 'If gh-gate has no command for this, ask the human.';
const MENTIONS = /(?:^|[^A-Za-z0-9_])(?:gh|hub|push|send-pack)(?:$|[^A-Za-z0-9_])|api\.github\.com/;
/** The same names where they can be a command: not `list.push(x)`, `gh-pages` or a folder called gh. */
const NAMED = /(?<![\w./-])(?:gh|hub)(?![\w/-]|\.\w)|\bbin\/gh(?![\w/-])|(?<![\w./-])(?:git-)?(?:push|send-pack)(?!\s{0,3}\(|[\w/-])/;
/** A variable that holds a command or its first words, rather than a text about one. */
const COMMAND_VALUE = /^\s*(?:\S{0,200}\/)?(?:gh|hub|push|send-pack|git-push|git\s(?:.{0,200}\s)?(?:push|send-pack))(?![\w./-])/s;

const deny = (reason: string, instead: string, known = true): Denial => ({ reason, instead, known });
const unclear = (what: string): Denial => deny(`${what} cannot be checked, because part of it is only known when it runs.`, 'Write the full command out, without variables in the command name or subcommand.', false);
const base = (text: string) => text.slice(text.lastIndexOf('/') + 1);
const plain = (text: string) => text.replace(/[\uE000\uE001]/g, '...');

/** Null when the command may run. */
export function checkShellCommand(script: string, context: GuardContext = {}): Denial | null {
  try { return new Policy(context).script(script, 0, context.cwd); } catch (error) {
    // A very long chain of `xargs xargs ...` runs out of stack.
    if (error instanceof TooMuchWork || error instanceof RangeError) return deny('This command is too long to check for GitHub writes.', 'Run its parts one at a time.', false);
    throw error;
  }
}

const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '{', '}', '!', 'coproc', 'function', 'fi', 'done', 'esac', 'always']);
const OPENS = new Set(['{', 'if', 'while', 'until', 'for', 'case', 'select']);
const CLOSES = new Set(['}', 'done', 'fi', 'esac']);
/** Commands that print lines of the files they are given. */
const PASSES_ON = new Set(['cat', 'head', 'tail', 'tac', 'grep', 'sort', 'uniq']);
/** Commands that hand lines of their input to others: the ends of a loop or group too. */
const READS_LINES = new Set(['done', '}', 'fi', 'esac', 'read', 'mapfile', 'readarray', 'eval', 'cat', 'xargs']);
/** Commands whose arguments are text or names, never commands to run. */
const INERT = new Set(['echo', 'printf', 'print', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'cat', 'bat', 'less', 'more', 'head', 'tail', 'ls', 'eza', 'which', 'where', 'whence', 'type', 'hash', 'man', 'tldr', 'whatis', 'apropos', 'cd', 'pushd', 'popd', 'pwd', 'sed', 'awk', 'gawk', 'jq', 'yq', 'tr', 'cut', 'sort', 'uniq', 'wc', 'test', '[', '[[', 'export', 'declare', 'typeset', 'local', 'readonly', 'read', 'set', 'unset', 'touch', 'mkdir', 'rmdir', 'rm', 'cp', 'mv', 'ln', 'chmod', 'chown', 'stat', 'file', 'diff', 'cmp', 'tee', 'open', 'code', 'say', 'pbcopy', 'basename', 'dirname', 'realpath', 'readlink', 'case', 'for', 'select', 'true', 'false', ':', 'return', 'exit', 'ps', 'pgrep', 'pkill', 'kill', 'killall', 'tree', 'du', 'date', 'sleep', 'zip', 'unzip', 'tar', 'shellcheck', 'eslint', 'prettier', 'biome', 'stylelint', 'cspell', 'tsc', 'jest', 'vitest', 'mocha', 'pytest']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'ash', 'rbash']);
const INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|bun|deno|tsx|ts-node|zx|perl[0-9.]*|ruby[0-9.]*|php[0-9.]*|osascript|tclsh|lua[0-9.]*)$/;
/** Commands that start a program of an npm package, given as the first argument. */
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'npm', 'pnpm', 'yarn']);
/** Commands that run a quoted command line given as one argument. */
const RUNNERS = new Set(['parallel', 'watch', 'su', 'ssh', 'entr', 'hyperfine', 'tmux', 'screen', 'concurrently', 'expect', 'flock', 'at', 'batch', 'trap', 'launchctl', 'script', 'watchexec', 'nodemon', 'just', 'direnv', 'nix-shell', 'nix']);

/** Options of wrapper commands that take a separate value. */
const WRAPPERS: Record<string, { values: string[]; positional?: number }> = {
  command: { values: [] }, builtin: { values: [] }, exec: { values: ['-a'] }, nohup: { values: [] }, noglob: { values: [] }, nocorrect: { values: [] }, '-': { values: [] },
  time: { values: ['-o', '-f'] }, gtime: { values: ['-o', '-f'] }, nice: { values: ['-n'] }, ionice: { values: ['-c', '-n', '-p'] }, setsid: { values: [] }, stdbuf: { values: ['-i', '-o', '-e'] },
  sudo: { values: ['-u', '-g', '-h', '-p', '-C', '-T', '-r', '-t', '-D', '-R', '-U'] }, doas: { values: ['-u', '-C'] },
  timeout: { values: ['-k', '-s', '--signal', '--kill-after'], positional: 1 }, gtimeout: { values: ['-k', '-s', '--signal', '--kill-after'], positional: 1 },
  caffeinate: { values: ['-t', '-w'] }, arch: { values: ['-e', '-d'] }, xcrun: { values: ['--sdk', '-sdk', '--toolchain', '-toolchain'] }, unbuffer: { values: [] }, chronic: { values: [] }, ts: { values: [] },
};

/** What a command prints, as far as it is known: texts, and files it passes on. */
interface Printed { texts: string[]; files: string[] }
const nothing = (): Printed => ({ texts: [], files: [] });
const add = (to: Printed, from: Printed) => { for (const text of from.texts) to.texts.push(text); for (const file of from.files) to.files.push(file); };
/** Output that stays on the screen or in the pipe. */
const isFile = (output: string) => !/^(?:[0-9]|\/dev\/(?:null|stdout|stderr))$/.test(output);
/** Starts with, or has after a separator, a command that is only known when it runs. */
const RUNS_UNKNOWN = /(?:^|[;&|\n])\s{0,20}[\uE000\uE001]/;

class Policy {
  private readonly context: GuardContext;
  private scripts = 0;
  private text = 0;
  private redirected = false;
  /** Aliases and functions being looked into now, which can name themselves. */
  private readonly active = new Set<string>();
  private readonly end: number;
  constructor(context: GuardContext) { this.context = context; this.end = Date.now() + (context.limit ?? MAX_MS); }
  /** Called for each word that starts a check of the words after it. */
  private tick(): void { if (Date.now() > this.end) throw new TooMuchWork(); }

  script(source: string, depth: number, cwd: string | undefined): Denial | null {
    this.tick();
    this.text += source.length;
    if (++this.scripts > MAX_SCRIPTS || this.text > MAX_TEXT) throw new TooMuchWork();
    if (depth > MAX_DEPTH) return MENTIONS.test(source) ? unclear('This command') : null;
    // The secret that signs in to the review page, and the service itself, belong to the human.
    if (source.split('\n').some(line => { const at = line.indexOf('gh-gate'); return at >= 0 && /\bui-secret\b/.test(line.slice(at)); })) return deny('The gh-gate review page belongs to the human.', 'Wait for the human to decide in gh-gate.');
    let commands: Command[];
    try { commands = parseShell(source, new Map(this.context.home ? [['HOME', this.context.home]] : []), () => this.tick()); } catch (error) {
      if (!(error instanceof ShellSyntaxError)) throw error;
      return MENTIONS.test(source) ? deny('This command could not be read, so it cannot be checked for GitHub writes.', 'Simplify the command or run its parts one at a time.', false) : null;
    }
    this.redirected ||= commands.some(c => redirects(c)) || this.changesSettings(commands, cwd);
    const aliases = new Map(this.context.aliases ?? []);
    /** Commands with text that could make an unknown command name a GitHub write. */
    const shown = onlyShowsText(source, commands);
    /** What could run a file written here: words of commands with an unknown part, files a loop, shell or variable reads, and files `cat` and the like pass on. */
    const unknown = commands.filter(c => c.words.some(w => isUnknown(w.text)));
    const used = new Set([...unknown.flatMap(c => c.words.map(w => isUnknown(w.text) ? SPLIT : base(w.text))), ...commands.flatMap((c, i) => {
      const name = base(c.words[0]?.text ?? '');
      return [...!name || READS_LINES.has(name) || SHELLS.has(name) ? c.inputs : [], ...PASSES_ON.has(name) && (c.nested || commands[i + 1]?.piped) ? c.words.slice(1).map(w => w.text) : []].map(file => isUnknown(file) ? SPLIT : base(file));
    })]);
    const goesUnused = (c: Command) => c.outputs.some(isFile) && !c.outputs.some(file => used.has(isUnknown(file) ? SPLIT : base(file)));
    const hints = new Set(commands.filter(c => hintsAtWrite(c) && !goesUnused(c) && !(shown && isMessage(c))));
    /** The words of a list are only a command when something unknown could run them. */
    const listsRun = unknown.some(c => !c.list && !INERT.has(base(c.words[0].text)));
    const written = new Map<string, string[]>();
    /** Everything printed, what the last command printed (outside and inside a substitution), and all of the last substitutions. */
    const all = nothing(), last = [nothing(), nothing()];
    /** How much was printed when each open group or loop started. */
    const starts: number[] = [];
    let inner = nothing(), before = '';
    for (const command of commands) {
      this.tick();
      for (const { name, value } of command.assigns) {
        if (/^GIT_CONFIG/.test(name) && /^alias\./i.test(value)) return this.gitAliasDenied();
      }
      if (command.list && !listsRun) continue;
      for (const w of command.words) { if (OPENS.has(w.text)) starts.push(all.texts.length); if (!KEYWORDS.has(w.text)) break; }
      const words = this.unwrap(command.words), level = command.nested ? 1 : 0;
      // `$(< file)` prints the file.
      if (!command.words.length && command.inputs.length) words.push(word('cat'));
      if (!words.length) {
        // The end of a group or loop, which can send everything printed in it to a file.
        const from = !command.words.length ? 0 : CLOSES.has(command.words[0].text) ? starts.pop() : undefined;
        for (const file of command.outputs) written.set(base(file), [...written.get(base(file)) ?? [], ...all.texts.slice(from)]);
        last[level] = nothing(); continue;
      }
      const name = base(words[0].text), args = words.slice(1);
      if (name === 'cd') cwd = isUnknown(words[1]?.text ?? '') ? undefined : this.join(cwd, words[1]?.text ?? '~');
      if (name === 'alias') for (const w of words.slice(1)) {
        const at = w.text.indexOf('=');
        if (at > 0) aliases.set(w.text.slice(0, at), w.text.slice(at + 1));
      }
      // A group or a function prints more than its last command.
      const piped = !command.piped ? nothing() : command.grouped || before && definesFunction(source, before) ? { texts: [...all.texts], files: [...all.files] } : last[level];
      const printed = prints(name, args, command, piped);
      for (const file of command.outputs.concat(name === 'tee' ? args.map(w => w.text) : [])) written.set(base(file), [...written.get(base(file)) ?? [], ...printed.texts, ...printed.files.flatMap(from => written.get(base(from)) ?? [])]);
      // A copy, link or new name of a file written here.
      if (COPIERS.has(name) || name === 'mv') {
        const paths = args.map(w => w.text).filter(t => !t.startsWith('-')), to = base(paths.at(-1) ?? '');
        const texts = paths.slice(0, -1).flatMap(from => written.get(base(from)) ?? []);
        if (to && texts.length) written.set(to, [...written.get(to) ?? [], ...texts]);
      }
      last[level] = command.outputs.some(isFile) && name !== 'tee' ? nothing() : printed;
      if (['echo', 'printf', 'print', 'cat', 'tee'].includes(name)) add(all, last[level]);
      before = name;
      const shell = SHELLS.has(name) || name === 'source' || name === '.';
      const run = shell ? shellRun(name, args) : null;
      const denied = this.ownFiles(name, args, command, cwd)
        ?? this.command(words, depth, cwd, aliases, hints.size > (hints.has(command) ? 1 : 0), command, piped.texts, command.piped || command.input.length > 0 || [...written.keys()].some(isUnknown) || words.some(w => written.has(base(w.text))))
        // `NAME=value` in front can hold a command for a program that runs it, such as GIT_SSH_COMMAND.
        ?? (command.assigns.length && command.words.length ? this.assigned(command, depth, cwd) : null);
      if (denied) return denied;
      // A script written earlier in this same command does not exist yet, so check the text for it.
      if (!run?.checksOnly) for (const w of words.slice(0, shell ? 4 : 1)) for (const text of written.get(base(w.text)) ?? []) {
        const found = this.script(text, depth + 1, cwd); if (found) return found;
      }
      // A shell runs what it is given on standard input, or by a substitution in place of the script.
      const given: Printed[] = [];
      if (run?.input || name === 'at' || name === 'batch') { given.push({ texts: command.input, files: command.inputs }, piped); if ([...command.inputs, ...command.input].some(isUnknown)) given.push(inner); }
      if (run && !run.checksOnly && run.target && (run.command ? RUNS_UNKNOWN.test(run.target.text) : command.processSubstitution && isUnknown(run.target.text)) || name === 'eval' && RUNS_UNKNOWN.test(args.map(w => w.text).join(' '))) given.push(inner);
      for (const { texts, files } of given) {
        for (const text of texts) { const found = this.script(text, depth + 1, cwd); if (found) return found; }
        for (const file of files) {
          const found = this.file(file, depth, cwd); if (found) return found;
          for (const text of written.get(base(file)) ?? []) { const later = this.script(text, depth + 1, cwd); if (later) return later; }
        }
      }
      if (command.nested) add(inner, last[1]); else inner = nothing();
    }
    return null;
  }

  /** Whether something here may write git settings that send a push to a path somewhere else. Not everything can be followed: in doubt it does. */
  private changesSettings(commands: Command[], cwd: string | undefined): boolean {
    /** Every folder this script has been in: a function or a loop can come back to one. */
    const folders = new Set([cwd]);
    /** Folders that hold a repository under a name of their own. */
    const repositories = commands.flatMap(c => c.words.flatMap((w, i) => /^--separate-git-dir(?:=|$)/.test(w.text) ? [w.text.includes('=') ? w.text.slice(w.text.indexOf('=') + 1) : c.words[i + 1]?.text ?? ''] : []));
    const settings = (file: string) => /^(?:\.gitconfig|config(?:\.worktree)?)$/.test(base(file)) && (/^[/~]/.test(file) ? [undefined] : [...folders]).some(folder => {
      if (isUnknown(file) || folder === undefined && !/^[/~]/.test(file)) return true;
      const path = posix.normalize(folder === undefined ? file : `${folder}/${file}`);
      return GIT_FILES.test(path) || repositories.some(to => isUnknown(to) || base(posix.normalize(to).replace(/\/$/, '')) === base(posix.dirname(path)));
    });
    /** Files that hold such a text, and whether it goes into a pipe or a variable for other programs. */
    const holds = new Set<string>(); let flows = false, exported = false;
    for (const [i, command] of commands.entries()) {
      this.tick();
      const words = this.unwrap(command.words), name = base(words[0]?.text ?? ''), args = words.slice(1);
      if (name === 'cd' || name === 'pushd' || name === 'popd') { const to = args.find(w => !/^-./.test(w.text))?.text ?? (name === 'cd' ? '~' : '-'); cwd = isUnknown(to) ? undefined : this.join(cwd, to); folders.add(cwd); }
      const files = writtenFiles(name, args, command);
      if (files.some(settings)) return true;
      const said = [...command.words.map(w => w.text), ...command.input, ...command.assigns.map(a => a.value)].some(redirectsIn);
      const text = said || command.piped && flows || [...command.inputs, ...args.map(w => w.text)].some(file => holds.has(base(file)));
      if (text && files.some(file => isUnknown(base(file)))) return true;
      // Git, gh and gh-gate do not run or write the text of a message, and what a shell is given is checked as a script.
      const runs = name !== '' && !INERT.has(name) && !SHELLS.has(name) && !/^(?:git|gh|gh-gate|source|eval|\.)$/.test(name);
      if (runs && (text || holds.has(name) || exported && INTERPRETERS.test(name))) return true;
      // awk and sed can write a file from their own code.
      if (said && /^(?:[gmn]?awk|g?sed)$/.test(name) && args.some(w => />|\||\bsystem\b|(?:^|[\s;/])w\s/.test(w.text))) return true;
      if (text) for (const file of files) holds.add(base(file));
      if (said && SETS_VARIABLES.has(name)) exported = true;
      flows = (text || flows && command.piped) && Boolean(commands[i + 1]?.piped);
    }
    return false;
  }

  private assigned(command: Command, depth: number, cwd: string | undefined): Denial | null {
    for (const { name, value } of command.assigns) if (/COMMAND|EDITOR|PAGER|SHELL|CMD/.test(name)) {
      const inner = this.script(value, depth + 1, cwd); if (inner?.known) return inner;
    }
    return null;
  }

  /** Drops keywords and wrapper commands such as `sudo` and `env`. */
  private unwrap(input: Word[]): Word[] {
    let words = input;
    for (;;) {
      this.tick();
      if (!words.length) return words;
      // `{git,push}` is written as one word and runs as two.
      const list = words[0].glob ? /^\{([^{}]*,[^{}]*)\}$/.exec(words[0].text) : null;
      if (list) { words = [...list[1].split(',').filter(Boolean).map(text => word(text)), ...words.slice(1)]; continue; }
      const name = base(words[0].text);
      if (KEYWORDS.has(name)) { words = words.slice(1); continue; }
      if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words[0].text) && words.length > 1) { words = words.slice(1); continue; }
      if (name === 'env') { words = this.env(words); continue; }
      const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
      if (!wrapper) return words;
      let i = 1;
      if (name === 'command' && /^-[a-zA-Z]*[vV]/.test(words[1]?.text ?? '')) return [word('type'), ...words.slice(2)];
      while (i < words.length && /^-./.test(words[i].text)) {
        const flag = words[i++].text;
        if (flag === '--') break;
        if (wrapper.values.includes(flag)) i++;
      }
      i += wrapper.positional ?? 0;
      words = words.slice(i);
    }
  }

  private env(words: Word[]): Word[] {
    let i = 1;
    for (; i < words.length; i++) {
      const text = words[i].text;
      if (text === '--') { i++; break; }
      const split = /^(?:-S|--split-string=?|-[iv0]*S)(.*)$/s.exec(text);
      if (split) {
        const line = split[1] || words[++i]?.text || '';
        const inner = line.split(/\s+/).filter(Boolean).map(t => word(t.replace(/["'\\]/g, '')));
        return [word('env'), ...inner, ...words.slice(i + 1)];
      }
      if (['-u', '--unset', '-C', '--chdir', '-P'].includes(text)) { i++; continue; }
      if (text.startsWith('-') || /^[^=]+=/.test(text)) continue;
      break;
    }
    return words.slice(i);
  }

  private command(words: Word[], depth: number, cwd: string | undefined, aliases: ReadonlyMap<string, string>, mentioned: boolean, source?: Command, piped: string[] = [], usesText = true): Denial | null {
    const first = words[0];
    const name = base(first.text);
    const args = words.slice(1);
    // `$SDK/bin/adb push`: only the folder is unknown, so the name decides, unless it could run a text of this command.
    const located = first.text.includes('/') && !first.glob && name !== '' && !isUnknown(name)
      && !(mentioned && (usesText || /\.\w+$/.test(name) || SHELLS.has(name) || INTERPRETERS.test(name) || RUNNERS.has(name) || PACKAGE_RUNNERS.has(name)));
    if (!located && isUnknown(first.text) || (first.glob && !['[', '[['].includes(first.text))) {
      // A program chosen by a variable. Only a problem when it could be gh or git.
      // `$NPM run push` runs a project script. The gh commands with that name are these three.
      const group = GH_GROUPS.has(args[0]?.text) && (args[0].text !== 'run' || /^(?:cancel|delete|rerun)$/.test(args[1]?.text ?? ''));
      return mentioned || this.tail(args) || this.git(args, MAX_DEPTH, undefined)?.known || group && checkGh(args)?.known || checkCurl(args) || checkWget(args) ? unclear(`\`${plain(first.text)}\``) : null;
    }
    // `CMD='git push'; $D/run "$CMD"`: the program may run the text it is given.
    if (located && mentioned && isUnknown(first.text) && !INERT.has(name)) for (const w of args) if (/\s/.test(w.text) && this.script(w.text, depth + 1, cwd)?.known) return unclear(`\`${plain(first.text)}\``);
    const alias = aliases.get(first.text);
    if (alias !== undefined && base(alias.split(/\s/)[0]) !== first.text) {
      const inner = this.once(`alias ${first.text}`, () => this.script([alias, ...args.map(quote)].join(' '), depth + 1, cwd)); if (inner) return inner;
    }
    const body = this.context.functions?.get(first.text);
    if (body !== undefined) { const inner = this.once(`function ${first.text}`, () => this.script(body, depth + 1, cwd)); if (inner?.known) return inner; }

    if (name === 'gh') return checkGh(args);
    if (name === 'hub') return deny('`hub` can write to GitHub without approval.', 'Use `gh` for reads and `gh-gate` for writes.');
    if (name === 'git') return this.git(args, depth, cwd);
    if (publishes(name, args)) return publisher(name);
    if (/^git-(?!lfs$|gate)/.test(name)) return this.git([word(name.slice(4)), ...args], depth, cwd);
    if (name === 'git-lfs') return this.git([word('lfs'), ...args], depth, cwd);
    if (name === 'gh-gate') return checkGate(args);
    if (name === 'eval' && mentioned && args.some(w => isUnknown(w.text))) return unclear('`eval`');
    if (name === 'eval') return this.script(args.map(w => w.text).join(' '), depth + 1, cwd);
    if (mentioned && SHELLS.has(name)) { const { command, target } = shellRun(name, args); if (command && target && RUNS_UNKNOWN.test(target.text)) return unclear(`\`${name} -c\``); }
    if (SHELLS.has(name) || name === 'source' || name === '.') return this.shell(name, args, depth, cwd, source?.inputs);
    if (name === 'xargs' || name === 'gxargs') return this.xargs(args, depth, cwd, aliases, mentioned);
    if (name === 'curl') return checkCurl(args);
    if (name === 'wget') return checkWget(args);
    if (['http', 'https', 'httpie', 'xh', 'xhs'].includes(name)) return checkHttpie(args, Boolean(source && (source.piped || source.inputs.length || source.input.length)));
    if (name === 'launchctl' && !['print', 'list', 'blame'].includes(args[0]?.text) && args.some(w => /alldeploy\.gh-gate/.test(w.text))) return deny('The gh-gate service belongs to the human.', 'Ask the human to change it in the gh-gate app.');
    if (INTERPRETERS.test(name)) {
      return this.code(name, args, source?.input, piped) ?? this.tail(args);
    }
    if (INERT.has(name)) return null;
    if (PACKAGE_RUNNERS.has(name)) {
      for (const [i, w] of args.entries()) if (['-c', '--call'].includes(w.text) && args[i + 1]) {
        const inner = this.script(args[i + 1].text, depth + 1, cwd); if (inner?.known) return inner;
      }
      const at = args.findIndex((w, n) => !w.text.startsWith('-') && !['exec', 'x', 'dlx'].includes(w.text) && !['-p', '--package'].includes(args[n - 1]?.text));
      // Without the version: `gh-pages@6`, `@scope/tool@1`.
      const tool = base((args[at]?.text ?? '').replace(/(?<=[^/])@.*/s, ''));
      if (publishes(tool, args.slice(at + 1))) return publisher(tool);
      if (INERT.has(tool)) return null;
    }
    if (RUNNERS.has(name)) for (const w of args) if (/\s/.test(w.text)) {
      const inner = this.script(w.text, depth + 1, cwd); if (inner?.known) return inner;
    }
    // A project script the command names directly, such as ./scripts/release.sh.
    if (first.text.includes('/')) { const inner = this.file(first.text, depth, cwd); if (inner) return inner; }
    return this.tail(args, [...source?.input ?? [], ...piped]) ?? this.tailShell(args, depth, cwd);
  }

  /** Runs `check` unless it is already under way: an alias or function can call itself. */
  private once(key: string, check: () => Denial | null): Denial | null {
    if (this.active.has(key)) return null;
    this.active.add(key);
    try { return check(); } finally { this.active.delete(key); }
  }

  private join(cwd: string | undefined, to: string): string | undefined {
    if (this.context.home && /^~(?:\/|$)/.test(to)) to = this.context.home + to.slice(1);
    if (to.startsWith('/')) return to;
    return to === '-' || to.startsWith('~') || cwd === undefined ? undefined : `${cwd}/${to}`;
  }

  /** Changing gh-gate's own files, which hold the human's rules and decisions, or stopping it. */
  private ownFiles(name: string, args: Word[], command: Command, cwd: string | undefined): Denial | null {
    const own = (text: string) => OWN_FILES.test(this.join(cwd, text) ?? text);
    const { paths, changed } = changedFiles(name, args, command);
    if (changed.some(own)) return deny("This changes gh-gate's own files, which belong to the human.", 'Ask the human to change it in the gh-gate app.');
    if (['pkill', 'killall'].includes(name) && paths.some(t => /gh-gate/.test(t))) return deny('The gh-gate service belongs to the human.', 'Ask the human to change it in the gh-gate app.');
    if (args.some((w, i) => /\/guard\/main\.ts$/.test(w.text) && ['install', 'uninstall'].includes(args[i + 1]?.text))) return deny('Only the human changes this guardrail.', 'Ask the human to change it in the gh-gate app.');
    return null;
  }

  private code(name: string, args: Word[], input: string[] = [], piped: string[] = []): Denial | null {
    const code: string[] = [], flag = name.startsWith('php') ? /^-r$|^--run$/ : /^-[A-Za-z]*[cepE]$|^--(?:eval|print|exec)$/;
    args.forEach((w, i) => { if (flag.test(w.text)) code.push(args[i + 1]?.text ?? ''); });
    // Piped text is code when nothing else is, and data for the code otherwise.
    if (!code.length && (args.some(w => w.text === '-') || args.every(w => w.text.startsWith('-')))) code.push(...piped);
    code.push(...input);
    return code.some(text => this.codeWrites(name, text)) ? deny('This code runs a GitHub write without approval.', `Use the matching \`gh-gate\` command instead. ${ASK}`) : null;
  }

  /** Code passed to an interpreter. Only recognises the plain ways of writing it. */
  private codeWrites(interpreter: string, code: string): boolean {
    // Printing, searching or replacing a fixed text runs nothing, and neither does a pattern.
    const text = code.replace(/[\uE000\uE001]/g, ' ').replace(/\/`[^`\n]*`\//g, ' ')
      .replace(/(?:\b(?:console\.(?:log|error|warn|info)|print|puts|say)|\.(?:replace(?:All)?|includes|starts_?with|ends_?with|indexOf|count))[ \t]{0,3}\(?[ \t]{0,3}(?:"[^"\\\n]*"|'[^'\\\n]*')/gi, ' ');
    if (/api\.github\.com/.test(text) && (API_WRITE.test(text) || API_DATA.test(text))) return true;
    if (!STARTS.test(text) && !(/^(?:perl|ruby|php)/.test(interpreter) && text.includes('`')) && !(interpreter.startsWith('ruby') && /%x\W/.test(text))) return false;
    const mutation = /\bmutation\b[\s\w]{0,80}[({]/.test(text);
    for (const match of text.matchAll(/(?<![\w.-])(?:gh|git)(?=["'`\s,])/g)) {
      this.tick();
      const name = match[0], at = match.index, end = at + name.length, start = commandStart(text, at);
      if (!start) continue;
      if (/["'`]/.test(text[end]) && start.quote === text[end]) {
        const words = listWords(text, end + 1);
        this.redirected ||= setsRedirect(words);
        if (name === 'git' ? this.git(words, MAX_DEPTH, undefined)?.known : checkGh(words)?.known) return true;
        if (mutation && name === 'gh' && words[0]?.text === 'api' && words.some(w => /(?:^|\/)graphql$/.test(w.text))) return true;
        continue;
      }
      const line = commandLine(text, at, start.quote);
      if (mutation && /^gh\s+api\s.*\bgraphql\b/.test(line)) return true;
      let words: Word[] | undefined;
      try { words = parseShell(line)[0]?.words.slice(1); } catch { /* cut off in the middle */ }
      words ??= line.split(/["'`\s,()[\]]+/).slice(1).filter(Boolean).map(t => word(t));
      this.redirected ||= setsRedirect(words);
      if (name === 'git' ? this.git(words, MAX_DEPTH, undefined)?.known : checkGh(words)?.known) return true;
    }
    return false;
  }

  /** gh or git further along, after a program this policy does not know: `mise exec -- git push`. */
  private tail(args: Word[], input: string[] = []): Denial | null {
    for (const [i, w] of args.entries()) {
      this.tick();
      const name = /^(?:gh|git|hub)$/.test(base(w.text)) && !/^[^/]*$|(?:^|\/)bin\/\w+$/.test(w.text) ? '' : base(w.text);
      const found = name === 'gh' ? checkGh(args.slice(i + 1)) : name === 'git' ? this.git(args.slice(i + 1), MAX_DEPTH, undefined) : name === 'hub' && i === args.length - 2 && args[i + 1].text === 'push' ? checkGh([word('push')]) : INTERPRETERS.test(name) ? this.code(name, args.slice(i + 1), [], input) : null;
      if (found?.known) return found;
    }
    return null;
  }

  private tailShell(args: Word[], depth: number, cwd: string | undefined): Denial | null {
    for (const [i, w] of args.entries()) if (SHELLS.has(base(w.text))) {
      this.tick();
      const inner = this.shell(base(w.text), args.slice(i + 1), depth, cwd); if (inner?.known) return inner;
    }
    return null;
  }

  private file(path: string, depth: number, cwd: string | undefined): Denial | null {
    if (isUnknown(path) || depth > 3) return null;
    const text = this.context.readScript?.(path.startsWith('~') ? this.join(cwd, path) ?? path : path, cwd);
    if (!text) return null;
    const inner = this.script(text, depth + 1, cwd);
    return inner?.known ? { ...inner, reason: `${plain(path)} runs a blocked command. ${inner.reason}` } : null;
  }

  private shell(name: string, args: Word[], depth: number, cwd: string | undefined, inputs: string[] = []): Denial | null {
    const { command, input, checksOnly, target } = shellRun(name, args);
    if (checksOnly) return null;
    if (input) { for (const path of inputs) { const inner = this.file(path, depth, cwd); if (inner) return inner; } return null; }
    return !target ? null : command ? this.script(target.text, depth + 1, cwd) : this.file(target.text, depth, cwd);
  }

  private xargs(args: Word[], depth: number, cwd: string | undefined, aliases: ReadonlyMap<string, string>, mentioned: boolean): Denial | null {
    let i = 0, replaces = false;
    for (; i < args.length && args[i].text.startsWith('-'); i++) {
      const text = args[i].text;
      if (text === '--') { i++; break; }
      if (/^-[IJ]/.test(text)) replaces = true;
      if (/^-[InPLsEdaJRS]$|^--(?:max-args|max-procs|max-lines|max-chars|delimiter|arg-file|replace)$/.test(text)) i++;
    }
    const rest = this.unwrap(args.slice(i));
    if (!rest.length) return null;
    return this.command(replaces ? rest : [...rest, word(SPLIT)], depth, cwd, aliases, mentioned);
  }

  private gitAliasDenied(): Denial { return deny('Git aliases set on the command line can hide a push.', 'Write the git command out in full.'); }

  private git(args: Word[], depth: number, cwd: string | undefined): Denial | null {
    let i = 0;
    for (; i < args.length; i++) {
      const text = args[i].text;
      if (text === '-c' || text === '--config-env') { if (/^alias\./i.test(args[++i]?.text ?? '')) return this.gitAliasDenied(); if (isUnknown((args[i]?.text ?? '').split('=')[0])) return unclear('This git option'); continue; }
      if (/^-c?alias\./i.test(text) || /^--config-env=alias\./i.test(text)) return this.gitAliasDenied();
      if (text === '-C') { const to = args[++i]?.text; if (to) cwd = isUnknown(to) ? undefined : this.join(cwd, to); continue; }
      if (['--git-dir', '--work-tree', '--namespace', '--super-prefix', '--attr-source', '--list-cmds'].includes(text)) { i++; continue; }
      if (text.startsWith('-')) continue;
      break;
    }
    const sub = args[i], rest = args.slice(i + 1);
    if (!sub) return null;
    if (isUnknown(sub.text) || sub.glob) return unclear('This git command');
    const name = sub.text, next = rest.find(w => !w.text.startsWith('-'))?.text ?? '';
    // Shows help or what would be published.
    if (name === 'push' && rest.some((w, n) => /^(?:--help|-h|--dry-run|-[fuqvd46]*n[fuqvd46]*)$/.test(w.text) && !PUSH_VALUES.has(rest[n - 1]?.text)) && !rest.some(w => isUnknown(w.text) || w.text === '--no-dry-run')) return null;
    // A repository on this computer, named by its path. A named remote can be anywhere, and so can those of submodules.
    if (name === 'push' && /^(?:\.{1,2}$|\.{0,2}\/|file:\/\/)/.test(positional(rest, PUSH_VALUES)[0] ?? '') && !rest.some(w => /^-\w+o$|^--repo(?:=|$)|^--recu(?!.*=(?:check|no)$)/.test(w.text))) {
      return !this.redirected ? null : deny('This push names a folder, but the same command may change the settings of git, which can send the push to GitHub instead.', `For a push to that folder, leave out what changes git's settings (a file named config, \`git config\`, \`GIT_CONFIG...\`). For GitHub use \`gh-gate push\`. ${ASK}`);
    }
    // `git town sync` runs git-town, and `git spice` git-spice.
    if (publishes(`git-${name}`, rest)) return publisher(`git ${name}`);
    const push = () => deny(`\`git ${name}\` publishes to the remote without approval.`, `Use \`gh-gate push\`, or \`gh-gate tag push <tag>\` for a tag. ${ASK}`);
    if (['push', 'send-pack', 'http-push'].includes(name) || /^remote-(?:https?|ssh|ext|ftps?)$/.test(name)) return push();
    if (name === 'lfs' || name === 'subtree') {
      const action = positional(rest, SUBTREE_VALUES)[0] ?? '';
      if (action === 'push' || isUnknown(action)) return deny(`\`git ${name} push\` publishes to the remote without approval.`, `Use \`gh-gate push\`. ${ASK}`);
      return null;
    }
    if (name === 'credential-cache' && next === 'exit') return null;
    if (name === 'credential' || name.startsWith('credential-')) return deny('Git credentials belong to the human.', 'Read GitHub with `gh`, and use `gh-gate` for anything your own login cannot do.');
    if (name === 'config') {
      const at = rest.findIndex(w => /^alias\./i.test(w.text));
      if (at >= 0 && rest[at + 1]) return this.gitAlias(rest[at + 1].text, [], depth, cwd);
      return null;
    }
    if (name === 'submodule') { const at = rest.findIndex(w => w.text === 'foreach'); return at < 0 ? null : this.script(rest.slice(at + 1).filter(w => !w.text.startsWith('--')).map(w => w.text).join(' '), depth + 1, cwd); }
    if (name === 'bisect' && next === 'run') { const at = rest.findIndex(w => w.text === 'run'); return this.script(rest.slice(at + 1).map(quote).join(' '), depth + 1, cwd); }
    if (name === 'rebase') for (const [n, w] of rest.entries()) {
      const line = w.text === '-x' || w.text === '--exec' ? rest[n + 1]?.text : /^(?:--exec=|-x)(.+)$/s.exec(w.text)?.[1];
      if (line) { const inner = this.script(line, depth + 1, cwd); if (inner) return inner; }
    }
    if (GIT_COMMANDS.has(name)) return null;
    const alias = this.context.gitAlias?.(name, cwd);
    if (alias) return this.gitAlias(alias, rest, depth, cwd);
    // git-flow and git-extras.
    return name === 'publish' || name === 'flow' && positional(rest).slice(0, 2).includes('publish') ? push() : null;
  }

  private gitAlias(value: string, rest: Word[], depth: number, cwd: string | undefined): Denial | null {
    if (depth > MAX_DEPTH) return unclear('This git alias');
    const line = value.startsWith('!') ? value.slice(1) : `git ${value}`;
    return this.script([line, ...rest.map(quote)].join(' '), depth + 1, cwd);
  }
}

/** Puts a word back into shell source. A marker stays a marker. */
const quote = (w: Word) => w.text.includes(SPLIT) ? w.text : `'${w.text.replaceAll("'", `'\\''`)}'`;

const PUSH_VALUES = new Set(['-o', '--push-option', '--repo', '--exec', '--receive-pack']);
const SUBTREE_VALUES = new Set(['-P', '--prefix', '-m', '--message', '-b', '--branch', '--annotate', '--onto']);
/** The arguments that are not options or values of the options in `values`. */
const positional = (args: Word[], values: ReadonlySet<string> = new Set()) => args.filter((w, i) => !w.text.startsWith('-') && !values.has(args[i - 1]?.text)).map(w => w.text);

/** How a shell was started: what it runs, or that it only checks the syntax (`-n`). */
function shellRun(name: string, args: Word[]): { command: boolean; input: boolean; checksOnly: boolean; target?: Word } {
  let command = false, stdin = false, checksOnly = false, i = 0;
  if (name !== 'source' && name !== '.') for (; i < args.length; i++) {
    const text = args[i].text;
    if (text === '--') { i++; break; }
    if (!/^[-+]./.test(text)) break;
    if (text.startsWith('--')) { if (text === '--command') command = true; if (text === '--no-execute') checksOnly = true; if (['--rcfile', '--init-file'].includes(text)) i++; continue; }
    if (text.startsWith('-')) { command ||= text.includes('c'); stdin ||= text.includes('s'); checksOnly ||= text.includes('n'); }
    if (/[oO]$/.test(text)) i++;
  }
  const target = args[i];
  return { command, checksOnly, target, input: !checksOnly && !command && (stdin || !target || target.text === '-' || target.text === '/dev/stdin') };
}

/** What a command prints when it gets `piped` on standard input. A program that is not known may pass its input on. */
function prints(name: string, args: Word[], command: Command, piped: Printed): Printed {
  if (['echo', 'printf', 'print'].includes(name)) {
    const text = args.map(w => w.text), from = text.findIndex(t => !/^-[neE]+$/.test(t));
    return { texts: from < 0 ? [] : [text.slice(from).join(' ').replaceAll('\\n', '\n')], files: [] };
  }
  const files = PASSES_ON.has(name) ? args.map(w => w.text).filter(t => !t.startsWith('-')) : [];
  if (files.length && !args.some(w => w.text === '-')) return { texts: [], files };
  return { texts: [...command.input, ...piped.texts], files: [...files, ...command.inputs, ...piped.files] };
}
const definesFunction = (source: string, name: string) => source.includes(`${name}()`) || source.includes(`${name} ()`) || source.includes(`function ${name}`);

/** `gs branch submit`, `gs b s` or `gs bs`: the same for a stack and the parts above and below. `gs` is also Ghostscript, which has no such words. */
const SPICE = /^(?:(?:branch|b|(?:up|down)?stack|s|us|ds) (?:submit|s|merge|m)|(?:b|s|us|ds)[sm]|review (?:publish|resolve|reopen))$/;
/** Branch tools that push or open pull requests with the user's login, and the subcommands that do: one word or two. */
const PUBLISHERS: Record<string, RegExp> = {
  'git-town': /^(?:sync|ship|propose|repo|rename|delete|kill)$/, sl: /^(?:push|pr|ghstack)$/, 'git-spice': SPICE, gs: SPICE,
  // Older versions have groups. `gt push` is handed to git.
  gt: /^(?:submit|s|merge|push|(?:branch|b|(?:up|down)?stack|us|ds) (?:submit|s)|(?:b|s|us|ds)s)$/,
  'gh-pages': /^/, ghstack: /^(?:submit|land|unlink)?$/, spr: /^(?:update|diff|land|merge|u|m)$/, av: /^(?:pr|sync|submit)$/,
};
/** Options that can stand before the subcommand and take a value. */
const PUBLISHER_VALUES = new Set(['-C', '--dir', '--cwd', '-R', '--repository', '--config', '-m', '--message']);
const publishes = (name: string, args: Word[]) => {
  if (!Object.hasOwn(PUBLISHERS, name) || args.some(w => ['--help', '--version'].includes(w.text) || name === 'gh-pages' && w.text === '--no-push')) return false;
  const [first = '', second = ''] = positional(args, PUBLISHER_VALUES), both = `${first} ${second}`, known = PUBLISHERS[name];
  // git-spice keeps a review comment on this computer unless told to post it.
  return known.test(first) || known.test(both) || known === SPICE && /^review (?:comment|reply)$/.test(both) && args.some(w => /^--(?:no-draft|draft=false)$/.test(w.text));
};
const publisher = (name: string) => deny(`\`${name}\` publishes to GitHub without approval.`, `Use \`gh-gate push\`, \`gh-gate pr create\` or \`gh-gate stack\`. ${ASK}`);

const OWN_FILES = /\/Library\/Application Support\/gh-gate(?:-app)?(?:\/|\*|$)|\/Applications\/gh-gate(?:\.app)?(?:\/|\*|$)|\/\.local\/bin\/gh-gate$|\/com\.alldeploy\.gh-gate\.plist$|\/rules\/gh-gate\.rules$/;
const DESTROYERS = new Set(['rm', 'rmdir', 'unlink', 'mv', 'tee', 'truncate', 'chmod', 'chown', 'touch', 'dd', 'trash', 'shred']);
const COPIERS = new Set(['cp', 'ln', 'install', 'ditto', 'rsync']);

/** The paths a command names, and the files it changes. */
function changedFiles(name: string, args: Word[], command: Command): { paths: string[]; changed: string[] } {
  const paths = args.map(w => w.text).filter(t => !t.startsWith('-')).map(t => name === 'dd' ? t.replace(/^of=/, '') : t);
  const deletes = name === 'find' && args.some(w => w.text === '-delete' || DESTROYERS.has(base(w.text)));
  const inPlace = () => /^(?:g?sed|perl)$/.test(name) && args.some(w => /^-[a-zA-Z]*i|^--in-place/.test(w.text));
  return { paths, changed: [...command.outputs, ...deletes || DESTROYERS.has(name) || inPlace() ? paths : COPIERS.has(name) ? paths.slice(-1) : []] };
}

/** The files whose content a command writes, as far as it names them. A copy into a folder keeps its name. */
function writtenFiles(name: string, args: Word[], command: Command): string[] {
  const after = (flag: RegExp) => args.flatMap((w, i) => { const own = flag.exec(w.text); return own ? own[1] || args[i + 1]?.text || [] : []; });
  const files = command.outputs.filter(isFile), paths = args.map(w => w.text).filter(t => !t.startsWith('-'));
  if (name === 'tee') files.push(...paths);
  else if (name === 'dd') files.push(...paths.flatMap(t => t.startsWith('of=') ? t.slice(3) : []));
  else if (name === 'curl') files.push(...after(/^(?:-[A-Za-z]*o|--output=?)(.*)$/s));
  else if (name === 'wget') files.push(...after(/^(?:-[A-Za-z]*O|--output-document=?)(.*)$/s));
  else if (COPIERS.has(name) || name === 'mv') {
    const into = after(/^(?:-t|--target-directory=?)(.*)$/s)[0], to = into ?? paths.at(-1);
    if (to !== undefined) files.push(to, ...paths.filter(t => t !== to).map(from => `${to.replace(/\/$/, '')}/${base(from)}`));
  } else if (/^(?:g?sed|perl)$/.test(name) && args.some(w => /^-[a-zA-Z]*i|^--in-place/.test(w.text))) files.push(...paths);
  return files;
}

/** Whether a command gives git settings that can send a push to a path somewhere else. */
function redirects(command: Command): boolean {
  const settings = (text: string) => { const found = GIT_SETTINGS.exec(text); return Boolean(found && (found[1] === undefined || isUnknown(found[1]) || REDIRECTS.test(found[1]))); };
  if (command.assigns.some(a => settings(`${a.name}=${a.value}`))) return true;
  const name = base(command.words[0]?.text ?? '');
  if (INERT.has(name) && !SETS_VARIABLES.has(name)) return false;
  return command.words.some(w => settings(w.text)) || command.words.some(w => /^git(?:$|-)/.test(base(w.text))) && setsRedirect(command.words);
}
/** With `git config` the name of a setting stands alone. Anywhere else, as in `-c name=value`, one without `=` is a file or a branch. */
function setsRedirect(words: Word[]): boolean {
  const config = words.some(w => w.text === 'config');
  return words.some(w => (config || w.text.includes('=')) && REDIRECTS.test(w.text)) || config && setsUnknown(words.slice(words.findIndex(w => w.text === 'config') + 1));
}
/** `git config "$NAME" value`: a name that is only known when it runs, and that may be one of those settings. */
function setsUnknown(args: Word[]): boolean {
  if (args.some(w => /^(?:--(?:get(?!-).*|get-.*|list|unset.*|remove-section)|-l)$/.test(w.text))) return false;
  const rest = args.filter((w, i) => !w.text.startsWith('-') && !CONFIG_VALUES.has(args[i - 1]?.text)), verb = rest[0]?.text ?? '';
  if (/^(?:get|list|unset|remove-section|edit)$/.test(verb)) return false;
  const [name, value] = rest.slice(verb === 'set' ? 1 : 0);
  // One word can be the name and the value. With a name alone git only prints it.
  if (!name || !isUnknown(name.text) || !value && !name.text.includes(SPLIT)) return false;
  const section = /^[^\uE000\uE001.]*/.exec(name.text)![0].toLowerCase(), key = /[^\uE000\uE001.]*$/.exec(name.text)![0].toLowerCase();
  const begins = name.text[section.length] === '.' ? ['url', 'include', 'includeif'].includes(section) : ['url', 'include', 'includeif', 'remote'].some(s => s.startsWith(section));
  return begins && (name.text.at(-key.length - 1) === '.' ? ['insteadof', 'pushinsteadof', 'path', 'url', 'pushurl'].includes(key) : ['insteadof', 'path', 'url'].some(s => s.endsWith(key)));
}
const CONFIG_VALUES = new Set(['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--url']);
const SETS_VARIABLES = new Set(['export', 'declare', 'typeset', 'local', 'readonly', 'set']);

/** A line of a command file that writes with curl. */
const API_LINE = /\bcurl\s(?=[^\n]{0,500}api\.github\.com)[^\n]{0,500}\s(?:-[A-Za-z]{0,9}[XdFT]|--(?:request|data|json|form))/;

/**
 * Text in a command that an unknown name elsewhere, such as `$X`, could turn into a write. Plain gh,
 * git and gh-gate commands are checked by themselves, and a search for the text is harmless.
 */
function hintsAtWrite(command: Command): boolean {
  if (command.assigns.some(a => COMMAND_VALUE.test(a.value))) return true;
  const name = base(command.words[0]?.text ?? '');
  if (command.list) return command.words.some(w => NAMED.test(w.text));
  if (/^(?:gh|git|gh-gate|(?:[efz]|bz)?grep|rg|ag|ack|sed|awk|npm|pnpm|yarn|docker)$/.test(name)) return false;
  const names = /^(?:cd|pushd|ls|cat|bat|head|tail|less|wc|mkdir|touch|rm|cp|mv|open|code)$/.test(name);
  return !names && command.words.some(w => { const value = /^[A-Za-z_]\w*=(.*)$/s.exec(w.text); return value ? COMMAND_VALUE.test(value[1]) : NAMED.test(w.text); }) || command.input.some(text => NAMED.test(text) || API_LINE.test(text));
}

/** `echo "ready to push"`: a message, unless it ends up in a variable or is part of another command. */
function isMessage(command: Command): boolean {
  return !command.nested && /^(?:echo|printf|print)$/.test(command.words[0]?.text ?? '') && !command.words.some(w => /^-[A-Za-z]*v/.test(w.text));
}
/** Whether what this script prints goes nowhere else: no pipe, no file, and no function that could be run in `$(...)`. */
function onlyShowsText(source: string, commands: Command[]): boolean {
  return !/\(\s{0,20}\)|\bfunction\b/.test(source) && !commands.some(c => c.piped || c.outputs.some(isFile));
}

/** Built-in commands, which git never replaces with an alias. Others are looked up. */
const GIT_COMMANDS = new Set('add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout-index cherry cherry-pick clean clone commit commit-graph commit-tree config count-objects describe diff diff-files diff-index diff-tree difftool fast-export fast-import fetch fetch-pack filter-branch fmt-merge-msg for-each-ref format-patch fsck gc get-tar-commit-id grep gui hash-object help hook index-pack init init-db interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base merge-file merge-index merge-tree mergetool mktag mktree mv name-rev notes pack-objects pack-refs patch-id prune prune-packed pull range-diff read-tree rebase reflog remote repack replace request-pull rerere reset restore rev-list rev-parse revert rm shortlog show show-branch show-index show-ref sparse-checkout stage stash status stripspace submodule switch symbolic-ref tag unpack-file unpack-objects update-index update-ref update-server-info upload-archive upload-pack var verify-commit verify-pack verify-tag version whatchanged worktree write-tree'.split(' '));

// ---------- gh ----------

/** Reads that gh-gate itself does not pass on, but that change nothing. `gh co` is gh's own alias for `pr checkout`. */
const GH_READS = new Set(['co', 'status', 'version', 'help', 'completion', 'project list', 'project view', 'project item-list', 'project field-list', 'auth status', 'alias list', 'config list', 'config get', 'extension list', 'extension search', 'ext list', 'extensions list', 'codespace list', 'cs list', 'codespace view', 'gist clone', 'gist ls', 'repo ls', 'org ls', 'preview prompter', 'cache ls']);
const GH_GROUPS = new Set(['agent-task', 'alias', 'api', 'at', 'attestation', 'auth', 'browse', 'cache', 'codespace', 'config', 'copilot', 'cs', 'discussion', 'ext', 'extension', 'extensions', 'gist', 'gpg-key', 'issue', 'label', 'org', 'pr', 'project', 'release', 'repo', 'ruleset', 'rs', 'run', 'search', 'secret', 'skill', 'skills', 'ssh-key', 'variable', 'workflow']);
/** Groups with the user's login or with programs of their own, whatever gh-gate passes on. */
const GH_PRIVATE = new Set(['auth', 'alias', 'config', 'extension', 'ext', 'extensions']);

export function checkGh(args: Word[]): Denial | null {
  const path: string[] = [], rest: string[] = [];
  let i = 0;
  for (; i < args.length && path.length < 2; i++) {
    const { text, glob } = args[i];
    if (path.length === 1 && ['api', 'co', 'browse', 'status', 'version', 'help', 'completion'].includes(path[0])) break;
    if (['--help', '-h', '--version'].includes(text) && i === args.length - 1) return null;
    if (['-R', '--repo', '--hostname'].includes(text)) { rest.push(text, args[++i]?.text ?? ''); continue; }
    if (/^(?:-R.|--repo=|--hostname=)/.test(text)) { rest.push(text); continue; }
    if (isUnknown(text) || glob) return unclear('This gh command');
    if (text.startsWith('-')) return deny(`\`gh ${[...path, text].join(' ')}\` is not a command this guardrail knows.`, 'Put the command first and its options after it.', false);
    path.push(text);
  }
  if (!path.length) return null;
  const tail = args.slice(i), texts = [...rest, ...tail.map(w => w.text)];
  if (path[0] === 'api') return checkGhApi(tail);
  const line = path.join(' ');
  if (showsHelp(tail)) return null;
  if (path[0] === 'auth') {
    if (line === 'auth status' && !texts.some(t => isUnknown(t) || /^--show-token|^-[a-z]*t/.test(t))) return null;
    return deny(`\`gh ${line}\` uses or shows the human's GitHub login.`, 'Use `gh-gate`: it reads with `gh-gate api` and asks the human for changes, and needs no login of yours.');
  }
  if (GH_READS.has(path[0]) || GH_READS.has(line)) return null;
  if (GH_PRIVATE.has(path[0])) return deny(`\`gh ${line}\` can add commands that write without approval.`, ASK, GH_GROUPS.has(path[0]));
  if (path.length === 1 && GH_GROUPS.has(path[0]) && path[0] !== 'browse' && !tail.length) return null; // Prints help.
  if (nativeCommand([...path, ...texts])) return null;
  const known = GH_GROUPS.has(path[0]);
  if (!known) return deny(`\`gh ${path[0]}\` is not a built-in gh command. An alias or extension can write without approval.`, `Use the built-in command it stands for. ${ASK}`, false);
  return deny(`\`gh ${line}\` can change GitHub without approval.`, `Use \`gh-gate ${line}\` with the same options. The human reviews it, and the command waits for the decision. ${ASK}`);
}

/** Has `--help` where it cannot be the value of an option before it. */
function showsHelp(args: Word[]): boolean {
  const end = args.findIndex(w => w.text === '--');
  return args.slice(0, end < 0 ? undefined : end).some((w, i) => ['--help', '-h'].includes(w.text) && !/^-|[\uE000\uE001]/.test(args[i - 1]?.text ?? ''));
}

const API_VALUES: Record<string, string> = { X: 'method', H: 'header', f: 'raw-field', F: 'field', q: 'jq', t: 'template', p: 'preview' };
const API_LONG = new Set(['method', 'header', 'raw-field', 'field', 'input', 'jq', 'template', 'preview', 'hostname', 'cache']);
const API_SWITCHES = new Set(['include', 'paginate', 'slurp', 'silent', 'verbose', 'help']);

function checkGhApi(args: Word[]): Denial | null {
  const options: [string, string][] = [], endpoints: string[] = [];
  const odd = (what: string) => deny(`${what} of \`gh api\` could not be checked.`, 'Use a plain GET, for example `gh api repos/OWNER/REPO/pulls`, with variables in double quotes.', false);
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (text.includes(SPLIT) && !options.length && args.length === 1 && text !== SPLIT) { endpoints.push(text); continue; }
    if (text.startsWith(SPLIT)) return odd('An unquoted variable');
    if (text === '--') { endpoints.push(...args.slice(i + 1).map(w => w.text)); break; }
    if (text.startsWith('--')) {
      const at = text.indexOf('='), name = text.slice(2, at < 0 ? undefined : at);
      if (API_SWITCHES.has(name)) continue;
      if (!API_LONG.has(name)) return odd(`The option \`${plain(text)}\``);
      options.push([name, at < 0 ? args[++i]?.text ?? '' : text.slice(at + 1)]); continue;
    }
    if (text.startsWith('-') && text.length > 1) {
      for (let n = 1; n < text.length; n++) {
        if (text[n] === 'i' || text[n] === 'h') continue;
        const name = Object.hasOwn(API_VALUES, text[n]) ? API_VALUES[text[n]] : null;
        if (!name) return odd(`The option \`${plain(text)}\``);
        options.push([name, text.slice(n + 1).replace(/^=/, '') || (args[++i]?.text ?? '')]); break;
      }
      continue;
    }
    endpoints.push(text);
  }
  if (endpoints.length > 1) return odd('More than one address');
  const all = (name: string) => options.filter(([n]) => n === name).map(([, value]) => value);
  const fields = [...all('raw-field').map(v => ({ raw: true, v })), ...all('field').map(v => ({ raw: false, v }))];
  const write = deny('This `gh api` call can change GitHub without approval.', `For a read, use GET without \`-f\`, \`-F\` or \`--input\`, or add \`--method GET\`. For a write, use the matching \`gh-gate\` command. ${ASK}`);
  if (all('header').some(h => isUnknown(h.split(':')[0]) || /method-override/i.test(h))) return write;
  if (all('input').length) return write;
  const methods = all('method');
  if (/(?:^|\/)graphql$/.test(endpoints[0] ?? '')) {
    if (methods.some(m => !/^post$/i.test(m))) return methods.every(m => /^(?:get|head)$/i.test(m)) ? null : write;
    const queries: string[] = [];
    for (const { raw, v } of fields) {
      const at = v.indexOf('='), name = v.slice(0, at);
      if (at < 0 || isUnknown(name)) return odd('A field');
      if (/^query(?:\[|$)/.test(name)) { if (!raw && v[at + 1] === '@') return odd('A query from a file'); queries.push(v.slice(at + 1)); }
    }
    // Text in quotes and comments does not change what the query does.
    const query = (queries[0] ?? '').replace(/"""[\s\S]*?"""|"(?:[^"\\\n]|\\.)*"/g, '""').replace(/#.*/g, '');
    if (queries.length !== 1 || isUnknown(query)) return deny('The GraphQL query of `gh api` could not be checked.', "Write the query itself in single quotes, without shell variables, and pass each value with `-F`: `gh api graphql -F number=4 -f query='query($number: Int!) { ... }'`.", false);
    if (/\b(?:mutation|subscription)\b/i.test(query)) return deny('This GraphQL call can change GitHub without approval.', `Use the matching \`gh-gate\` command. ${ASK}`);
    return null;
  }
  if (methods.some(isUnknown)) return odd('The method');
  if (methods.length ? !methods.every(m => /^(?:get|head)$/i.test(m)) : fields.length) return write;
  return null;
}

// ---------- gh-gate ----------

function checkGate(args: Word[]): Denial | null {
  const [group, sub] = args.map(w => w.text);
  if (group === undefined) return null;
  if (isUnknown(group)) return unclear('This gh-gate command');
  if (group === 'guard' && !['status', 'preview', 'check', '--help', '-h'].includes(sub ?? '')) return deny('Only the human changes this guardrail.', 'Ask the human to change it in the gh-gate app.');
  if (group === 'companion') return deny('The gh-gate companion connection belongs to the human.', 'Wait for the human to decide in gh-gate.');
  // gh-gate hands these to the gh of this shell, so gh's rules apply.
  if (GH_PRIVATE.has(group)) return checkGh(args);
  return null;
}

// ---------- direct API calls ----------

const API_HOST = /(?:^|[/@.])(?:api|uploads)\.github\.com|github\.com\/[^\s]*git-receive-pack|\/\/[^/\s]*(?:github|ghe)[^/\s]*\/api\/(?:v3|graphql)\b/i;
const direct = () => deny('This call can change GitHub without approval.', `Use the matching \`gh-gate\` command. For reads, use \`gh api\`. ${ASK}`);

function checkCurl(args: Word[]): Denial | null {
  // Each part between --next is a request with options of its own.
  for (let from = 0, i = 0; i <= args.length; i++) if (i === args.length ? from > 0 : args[i].text === '--next' || args[i].text === '-:') {
    const denied = checkCurl(args.slice(from, i)); if (denied || i === args.length) return denied;
    from = i + 1;
  }
  const texts = args.map(w => w.text);
  if (!texts.some(t => API_HOST.test(t))) return null;
  // The address can also be mentioned in the data that is sent.
  const sent = new Set<number>();
  let method = '', data = false, get = false, config = false;
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i];
    if (t.startsWith('--')) {
      const [name, inline] = t.slice(2).split(/=(.*)/s);
      if (name === 'request') method = inline ?? texts[++i] ?? '';
      else if (/^(?:data|json|form|upload-file|url-query-data)/.test(name)) { data = true; if (inline === undefined) i++; sent.add(i); }
      else if (name === 'get') get = true;
      else if (name === 'config') config = true;
      continue;
    }
    if (!t.startsWith('-')) continue;
    for (let n = 1; n < t.length; n++) {
      const c = t[n], inline = t.slice(n + 1);
      if (c === 'G') { get = true; continue; }
      if (!'AbcCdDeEFHKmoPQrtTuUwxXyYz'.includes(c)) continue;
      const value = inline || texts[++i] || '';
      if (c === 'X') method = value; else if (c === 'K') config = true; else if ('dFT'.includes(c)) { data = true; sent.add(i); }
      else if (c === 'H' && /method-override/i.test(value)) return direct();
      break;
    }
  }
  if (!texts.some((t, i) => !sent.has(i) && API_HOST.test(t))) return null;
  if (config || (method ? !/^(?:get|head)$/i.test(method) : data && !get)) return direct();
  return null;
}

function checkWget(args: Word[]): Denial | null {
  const texts = args.map(w => w.text);
  if (!texts.some(t => API_HOST.test(t))) return null;
  return texts.some(t => /^--(?:post|body)-[df]/.test(t) || (/^--me/.test(t) && !/=(?:get|head)$/i.test(t))) ? direct() : null;
}

function checkHttpie(args: Word[], input: boolean): Denial | null {
  const texts = args.map(w => w.text);
  if (!texts.some(t => API_HOST.test(t))) return null;
  if (texts.some(t => /^(?:post|put|patch|delete)$/i.test(t))) return direct();
  return !texts.some(t => /^(?:get|head)$/i.test(t)) && (input && !texts.includes('--ignore-stdin') || texts.some(t => /^--raw(?:=|$)|^[\w-]+(?::=|=)(?!=)/.test(t))) ? direct() : null;
}

/** Ways to start a program from Python, JavaScript, Ruby, Perl, PHP and AppleScript. */
const STARTS = /\b(?:system|popen\w*|subprocess|child_process|exec(?:File|v|l)\w*|execSync|spawn\w*|qx|shell_exec|passthru|proc_open|getoutput|getstatusoutput|check_(?:call|output)|do shell script|Open3|Command)\b|(?<![.\w])exec\s*[("'\[]|\$`/i;

/** A request to the API that is not a read, in the usual libraries. */
const API_WRITE = /\brequests\.(?:post|put|patch|delete)\b|\(\s*(?:POST|PUT|PATCH|DELETE)\s*=>|[(,]\s*data\s*=(?!=|\s*None\b)|(?:\.|->)(?:post|put|patch|delete)(?:\s*\(|\s+["'])|["'`](?:post|put|patch|delete)["'`]|(?:-[A-Za-z]*X|--request|--method)[\s=]*(?:post|put|patch|delete)\b|::(?:Post|Put|Patch|Delete)\b/i;

/** Python's `Request(url, data)`: data in second place makes it a POST. */
const API_DATA = /(?<!\bnew )\b(?:Request|urlopen)\((?!\s*["'](?:GET|HEAD)["'])[^,\n()]{0,300},\s{0,50}(?!None\b)[\w.]+\s{0,9}[,()]/;

/** Words that can stand before gh or git in a command line. */
const LEADS = /^(?:[A-Za-z_]\w*=|[!$]\s|(?:sudo|env|command|exec|time|timeout|nohup|nice|then|do|else|docker|podman|ssh|mise|npx|uv|poetry|bundle|xargs|parallel|jj|spawn|qx)\s)/;

/** Whether the word at `at` starts a command, rather than being named in a sentence, and the quote around it. */
function commandStart(text: string, at: number): { quote: string } | null {
  const least = Math.max(0, at - 200);
  let from = at; while (from > least && /[\w.~/-]/.test(text[from - 1])) from--;
  let start = from; while (start > least && !/["'`\n;&|(){}[\]]/.test(text[start - 1])) start--;
  if (start === least && start > 0) return null;
  const lead = text.slice(start, from).trimStart();
  if (lead && !LEADS.test(lead)) return null;
  let open = start; while (open > least && !/["'`]/.test(text[open - 1])) open--;
  return { quote: open > least ? text[open - 1] : '' };
}

/** The command line at `at`, up to the end of its string or line. Values filled in by the program are unknown. */
function commandLine(text: string, at: number, quote: string): string {
  let end = at;
  for (; end < text.length && end < at + 2000 && text[end] !== '\n' && text[end] !== quote; end++) if (text[end] === '\\') end++;
  return text.slice(at, end).replace(/\\(["'`\\])/g, '$1').replace(/[$#]?\{[^{}]*\}/g, QUOTED);
}

/** The arguments in `"gh", "pr", x]`, `"gh", ["pr", x]` or `"gh", "pr", x)`, from after the name. */
function listWords(text: string, i: number): Word[] {
  const words: Word[] = [], end = Math.min(text.length, i + 4000);
  let nested = false;
  const blank = () => { for (;;) { while (/\s/.test(text[i] ?? '')) i++; if (text[i] !== '#' && !text.startsWith('//', i)) return; while (i < end && text[i] !== '\n') i++; } };
  /** Skips an expression up to the comma or bracket that ends it. */
  const expression = () => { for (let level = 0; i < end; i++) { const c = text[i]; if (/[([{]/.test(c)) level++; else if (/[)\]}]/.test(c) && level-- === 0 || !level && /[,;\n]/.test(c)) return; } };
  while (i < end) {
    blank(); if (text[i] !== ',') return words;
    i++; blank();
    if (text[i] === '[' && !nested && !words.length) { nested = true; i++; blank(); }
    const from = i, open = /^[rbfuRBFU]{0,2}("""|'''|["'`])/.exec(text.slice(i, i + 5));
    if (!open) {
      expression(); const value = text.slice(from, i);
      if (!value || /^(?:\w+\s*[=:]|\{)/.test(value)) return words;
      words.push(word(/^(?:\*|\.\.\.)/.test(value) ? SPLIT : QUOTED)); continue;
    }
    i += open[0].length; const start = i;
    while (i < end && !text.startsWith(open[1], i)) i += text[i] === '\\' ? 2 : 1;
    const value = text.slice(start, i).replace(/\\(["'`\\])/g, '$1').replace(/[$#]?\{[^{}]*\}/g, QUOTED);
    i += open[1].length; const after = i; expression();
    words.push(word(text.slice(after, i).trim() ? value + QUOTED : value));
  }
  return words;
}
