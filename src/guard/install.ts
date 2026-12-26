/**
 * Adds and removes the agent guardrail in the settings of Claude Code and Codex. Works out the exact
 * file changes first, so they can be shown before anything is written. Touches only its own parts.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { gateHome } from '../shared/paths.ts';
import { codexRules } from './codex-rules.ts';
import { JsonEditError, addEntry, readEntries, removeEntries } from './json-edit.ts';

export type Agent = 'claude' | 'codex';
export const AGENTS: readonly Agent[] = ['claude', 'codex'];
export const AGENT_NAMES: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex' };

export class GuardError extends Error {}

export interface GuardOptions {
  home?: string;
  /** Settings folder of the agent instead of ~/.claude or ~/.codex. */
  configDir?: string;
  /** The gh-gate command the hook runs, and the skill to install. Defaults to this copy. */
  cli?: string;
  skill?: string;
  /** Where gh-gate remembers what it added. */
  record?: string;
  /** Neither read nor change that memory, because it is damaged. */
  forget?: boolean;
}

export interface Change { path: string; kind: 'create' | 'change' | 'remove'; before: string; after: string | null }
export interface GuardStatus {
  agent: Agent; name: string; folder: string;
  /** The agent's settings folder exists, so it is probably in use. */
  found: boolean;
  /**
   * off, on, outdated (parts are missing or point to another copy of gh-gate), or unreadable (the
   * settings cannot be read, so nobody can tell; the notes say why).
   */
  state: 'off' | 'on' | 'outdated' | 'unreadable';
  notes: string[];
}

interface Recorded { inserted?: string; settings?: string; createdSettings?: boolean; skillHash?: string; skillBefore?: string; folders?: string[] }
interface Plan { changes: Change[]; notes: string[]; recorded: Recorded }

const own = (name: string) => new URL(`../../${name}`, import.meta.url).pathname;
const decode = (path: string) => decodeURIComponent(path);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const HOOKS = ['hooks', 'PreToolUse'];
const HOOK_COMMAND = /gh-gate'? guard hook /;
const read = (path: string): string | null => {
  let bytes: Buffer;
  try { bytes = readFileSync(path); } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw new GuardError(`${path} could not be read: ${(error as Error).message}`);
  }
  const text = bytes.toString('utf8');
  // Writing it back would replace the other characters for good.
  if (!Buffer.from(text).equals(bytes)) throw new GuardError(`${path} was left alone, because it is not UTF-8 text. Save it as UTF-8 and try again.`);
  return text;
};

/** A path with its links followed, as far as it exists. */
const real = (path: string): string => {
  try { return realpathSync(path); } catch { return dirname(path) === path ? path : join(real(dirname(path)), basename(path)); }
};
/** Whether a file that is not plain text holds the hook anyway. One that cannot be opened counts as no. */
const holdsHook = (path: string): boolean => {
  try { return HOOK_COMMAND.test(readFileSync(path, 'latin1').replaceAll('\0', '')); } catch { return false; }
};

/** The agent's own setting for another settings folder. The guardrail must change the files the agent reads. */
function movedFolder(agent: Agent): string | undefined {
  const folder = process.env[agent === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'];
  if (!folder) return undefined;
  if (!isAbsolute(folder)) throw new GuardError(`${agent === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'} is not a full path: ${folder}`);
  return resolve(folder);
}
const USUAL: Record<Agent, string> = { claude: '.claude', codex: '.codex' };

/** Every place that may hold a guardrail: the folders gh-gate remembers, the current ones and the usual ones. */
function places(options: GuardOptions, problems: string[]): Guard[] {
  const found = new Map<string, Guard>(), home = options.home ?? homedir();
  let forget = false;
  try { new Guard('claude', { ...options, configDir: home }).recordedFolders(); } catch (error) {
    if (!(error instanceof GuardError)) throw error;
    // Clean what can be found, keep the damaged file and say so: it may name other folders.
    forget = true; problems.push(error.message);
  }
  const add = (agent: Agent, configDir?: string) => { const guard = new Guard(agent, { ...options, configDir, forget }); found.set(`${agent}:${guard.folder}`, guard); };
  for (const agent of AGENTS) {
    add(agent, join(home, USUAL[agent]));
    // A setting that is not a full path was never used by gh-gate, so there is nothing to take out.
    try { add(agent); } catch (error) { if (!(error instanceof GuardError)) throw error; }
    for (const folder of new Guard(agent, { ...options, configDir: home, forget }).recordedFolders()) add(agent, folder);
  }
  return [...found.values()];
}

/** Takes out every guardrail gh-gate knows of. One that fails does not stop the others, and is reported. */
export function uninstallAll(options: GuardOptions = {}): { removed: string[]; notes: string[]; problems: string[] } {
  const removed: string[] = [], notes: string[] = [], problems: string[] = [];
  for (const guard of places(options, problems)) try {
    const plan = guard.planUninstall();
    guard.apply(plan); notes.push(...plan.notes);
    if (plan.changes.length) removed.push(`${AGENT_NAMES[guard.agent]} in ${guard.folder}`);
  } catch (error) { problems.push(error instanceof GuardError ? error.message : String((error as Error).message)); }
  return { removed, notes, problems };
}

/** The state of one agent. A problem with one agent never hides the other. */
export function guardStatus(agent: Agent, options: GuardOptions = {}): GuardStatus {
  try { return new Guard(agent, options).status(); } catch (error) {
    if (!(error instanceof GuardError)) throw error;
    return { agent, name: AGENT_NAMES[agent], folder: '', found: true, state: 'unreadable', notes: [error.message] };
  }
}

export class Guard {
  readonly agent: Agent;
  readonly folder: string;
  private readonly settings: string;
  private readonly home: string;
  private readonly rules: string | null;
  private readonly skillPath: string;
  private readonly codexSkill: string;
  private readonly cli: string;
  private readonly skillSource: string;
  private readonly recordPath: string;
  private readonly forget: boolean;

  constructor(agent: Agent, options: GuardOptions = {}) {
    const home = options.home ?? homedir();
    this.agent = agent;
    this.home = home;
    this.folder = options.configDir ? resolve(options.configDir) : (options.home ? undefined : movedFolder(agent)) ?? join(home, USUAL[agent]);
    this.settings = join(this.folder, agent === 'claude' ? 'settings.json' : 'hooks.json');
    this.rules = agent === 'codex' ? join(this.folder, 'rules', 'gh-gate.rules') : null;
    // Codex reads personal skills from ~/.agents/skills, whatever its settings folder is.
    this.codexSkill = join(home, '.agents', 'skills', 'gh-gate', 'SKILL.md');
    this.skillPath = agent === 'claude' ? join(this.folder, 'skills', 'gh-gate', 'SKILL.md') : this.codexSkill;
    this.cli = options.cli ?? decode(own('bin/gh-gate'));
    this.skillSource = options.skill ?? decode(own('skill/gh-gate/SKILL.md'));
    this.forget = options.forget ?? false;
    this.recordPath = options.record ?? join(gateHome(), 'guard.json');
  }

  /** The hook entry. A missing gh-gate must not stop the agent from working, so it only warns. */
  private entry(): unknown {
    const cli = `'${this.cli.replaceAll("'", `'\\''`)}'`;
    const gone = JSON.stringify({ systemMessage: 'gh-gate is missing, so its GitHub guardrail is off. Reinstall gh-gate, or remove its hook from your settings.' });
    const command = `if [ -x ${cli} ]; then ${cli} guard hook ${this.agent}; else echo '${gone}'; fi`;
    return { matcher: this.agent === 'claude' ? 'Bash|Monitor' : 'Bash', hooks: [{ type: 'command', command, timeout: 20, ...(this.agent === 'claude' ? { onFailure: 'block' } : {}), statusMessage: 'Checking for GitHub writes' }] };
  }

  private static ownHook(hook: unknown): boolean {
    return HOOK_COMMAND.test(String((hook as { command?: unknown } | null)?.command ?? ''));
  }
  private static ours(entry: unknown): boolean {
    const hooks = (entry as { hooks?: unknown } | null)?.hooks;
    return Array.isArray(hooks) && hooks.some(Guard.ownHook);
  }

  private entries(): unknown[] {
    const text = read(this.settings) ?? '';
    try { return readEntries(text, HOOKS); } catch (error) {
      // Broken settings without our hook are not ours to judge. With it, saying "off" would be wrong.
      if (HOOK_COMMAND.test(text.replaceAll('\0', ''))) throw new GuardError(`${this.settings} holds the gh-gate hook but was left alone, because ${(error as Error).message}. Fix the file and try again.`);
      return [];
    }
  }

  private records(): Record<string, Recorded> {
    if (this.forget) return {};
    const text = read(this.recordPath);
    if (text === null) return {};
    let all: unknown;
    try { all = JSON.parse(text); } catch { /* reported below */ }
    const plain = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value);
    if (!plain(all) || !Object.values(all as object).every(plain)) throw new GuardError(`${this.recordPath}, where gh-gate remembers what it added, is damaged. Remove the hook from the settings of any agent folder you moved, then delete this file.`);
    return all as Record<string, Recorded>;
  }
  /**
   * Whether the guardrail under this key uses the same skill file. Codex folders always share one, and Claude Code's
   * skills folder may be a link to the folder Codex reads.
   */
  private sharesSkill(key: string): boolean {
    if (key === this.recordKey) return true;
    const path = key.startsWith('claude:') ? join(key.slice('claude:'.length), 'skills', 'gh-gate', 'SKILL.md') : this.codexSkill;
    return real(path) === real(this.skillPath);
  }
  /** What gh-gate wrote as the skill at this place. Any guardrail that shares it may know. */
  private wroteSkill(skill: string): Recorded[] {
    const own = Object.entries(this.records()).filter(([key]) => this.sharesSkill(key)).map(([, value]) => value);
    return own.filter(value => [value.skillHash, value.skillBefore].includes(hash(skill)));
  }
  private get recordKey() { return `${this.agent}:${this.folder}`; }
  private get recorded(): Recorded { return this.records()[this.recordKey] ?? {}; }
  /** The folders where gh-gate turned on this agent's guardrail. */
  recordedFolders(): string[] { return Object.keys(this.records()).filter(key => key.startsWith(`${this.agent}:/`)).map(key => key.slice(this.agent.length + 1)); }

  status(): GuardStatus {
    try { return this.look(); } catch (error) {
      if (!(error instanceof GuardError)) throw error;
      return { agent: this.agent, name: AGENT_NAMES[this.agent], folder: this.folder, found: true, state: 'unreadable', notes: [error.message] };
    }
  }
  private look(): GuardStatus {
    const found = existsSync(this.folder), notes: string[] = [];
    const entries = this.entries().filter(Guard.ours);
    const rules = this.rules ? read(this.rules) : null;
    const wanted = JSON.stringify(this.entry());
    const current = entries.length === 1 && JSON.stringify(entries[0]) === wanted && (!this.rules || rules === codexRules());
    const skill = read(this.skillPath);
    const oldSkill = skill === null || (skill !== read(this.skillSource) && this.wroteSkill(skill).length > 0);
    const text = read(this.settings) ?? '';
    if (this.agent === 'claude' && /"disableAllHooks"\s*:\s*true/.test(text)) notes.push('Claude Code has "disableAllHooks" set, so it runs no hooks and this guardrail does nothing.');
    if (this.agent === 'codex' && entries.length) notes.push('Codex runs a new or changed hook only after you review it: start codex and enter /hooks.');
    for (const folder of this.recordedFolders()) if (folder !== this.folder) notes.push(`The guardrail is also on for ${folder}.`);
    return {
      agent: this.agent, name: AGENT_NAMES[this.agent], folder: this.folder, found,
      state: !entries.length && rules === null ? 'off' : current && !oldSkill ? 'on' : 'outdated', notes,
    };
  }

  planInstall(): Plan {
    if (/\/AppTranslocation\/|^\/Volumes\//.test(this.cli)) throw new GuardError('Move gh-gate to your Applications folder first.');
    const changes: Change[] = [], notes: string[] = [], recorded: Recorded = { ...this.recorded };
    const original = read(this.settings);
    let text = original ?? '';
    try {
      if (this.entries().some(Guard.ours)) text = this.without(text) ?? '';
      const added = addEntry(text, HOOKS, this.entry());
      if (added.text !== original) {
        changes.push({ path: this.settings, kind: original === null ? 'create' : 'change', before: original ?? '', after: added.text });
        recorded.inserted = added.inserted; recorded.settings = this.settings;
        recorded.createdSettings = original === null || (recorded.createdSettings ?? false);
      }
    } catch (error) {
      if (error instanceof JsonEditError) throw new GuardError(`${this.settings} was left alone, because ${error.message}. Fix the file and try again.`);
      throw error;
    }
    if (this.rules) {
      const before = read(this.rules), after = codexRules();
      if (before !== after) changes.push({ path: this.rules, kind: before === null ? 'create' : 'change', before: before ?? '', after });
      notes.push('Codex runs a new hook only after you review it: start codex and enter /hooks. The command rules apply when Codex starts again.');
    }
    const skill = read(this.skillPath), wanted = read(this.skillSource);
    if (wanted === null) throw new GuardError(`${this.skillSource} is missing. Download gh-gate again.`);
    const writers = skill === null ? [] : this.wroteSkill(skill);
    if (skill === null || (skill !== wanted && writers.length)) changes.push({ path: this.skillPath, kind: skill === null ? 'create' : 'change', before: skill ?? '', after: wanted });
    if (skill === null || writers.length) {
      // Until the new one is written, the old one is still ours: a run can stop half way.
      if (skill !== null && skill !== wanted) recorded.skillBefore = hash(skill);
      recorded.skillHash = hash(wanted);
      // Each guardrail that shares the skill remembers it and its folders, so the last one to go takes them along.
      recorded.folders = [...recorded.folders ?? [], ...writers.flatMap(other => other.folders ?? []).filter(folder => real(this.skillPath).startsWith(`${real(folder)}/`))];
    } else if (skill !== wanted) notes.push(`${this.skillPath} already exists and was not written by gh-gate, so it stays as it is.`);
    const folders = new Set(recorded.folders ?? []);
    for (const change of changes) for (let dir = dirname(change.path); !existsSync(dir); dir = dirname(dir)) folders.add(dir);
    recorded.folders = [...folders];
    return { changes, notes, recorded };
  }

  planUninstall(): Plan {
    const changes: Change[] = [], notes: string[] = [], recorded = this.recorded;
    // A file that cannot be read stops the removal only where gh-gate put something, or may have: when its
    // memory is damaged, or the hook is in the file.
    const readOwn = (path: string): string | null => {
      try { return read(path); } catch (error) {
        if (!(error instanceof GuardError) || this.forget || Object.keys(recorded).length || holdsHook(path)) throw error;
        notes.push(`${path} was left alone, because it cannot be read as text. gh-gate has no record of changing it.`);
        return null;
      }
    };
    const text = readOwn(this.settings);
    if (text !== null && this.entries().some(Guard.ours)) {
      let after: string | null;
      try { after = this.without(text); } catch (error) {
        if (error instanceof JsonEditError) throw new GuardError(`${this.settings} was left alone, because ${error.message}. Fix the file and try again.`);
        throw error;
      }
      changes.push(after === null ? { path: this.settings, kind: 'remove', before: text, after: null } : { path: this.settings, kind: 'change', before: text, after });
    }
    const rules = this.rules ? readOwn(this.rules) : null;
    if (this.rules && rules !== null) changes.push({ path: this.rules, kind: 'remove', before: rules, after: null });
    const skill = readOwn(this.skillPath);
    // A link to the skill inside gh-gate: that file is part of the program, and there is nothing else to remove.
    const program = skill !== null && real(this.skillPath) === real(this.skillSource);
    if (program) { if (recorded.skillHash) notes.push(`${this.skillPath} is a link to the skill inside gh-gate, so it stays. Delete the link if you do not want it.`); }
    // Without its memory gh-gate still knows a skill that is the same as its own, but not who made a link to it:
    // the file may be the user's own copy.
    else if (skill !== null && this.forget && this.linked(this.skillPath)) notes.push(`${this.skillPath} is a link to ${real(this.skillPath)}, so it stays. Delete it if you do not want it.`);
    else if (skill !== null && (this.forget ? skill === read(this.skillSource) : recorded.skillHash && this.wroteSkill(skill).length)) {
      const shared = Object.entries(this.records()).some(([key, value]) => key !== this.recordKey && value.skillHash && this.sharesSkill(key));
      if (!shared) changes.push({ path: this.skillPath, kind: 'remove', before: skill, after: null });
    } else if (skill !== null && recorded.skillHash) notes.push(`${this.skillPath} was changed since gh-gate wrote it, so it stays.`);
    else if (skill !== null && this.forget) notes.push(`${this.skillPath} may be from an older gh-gate, so it stays. Delete it if you did not write it.`);
    return { changes, notes, recorded: {} };
  }

  /** Whether the file or a folder on the way to it is a link, seen from the home folder or the agent's settings folder. */
  private linked(path: string): boolean {
    const from = [this.home, this.folder].find(folder => path.startsWith(`${folder}/`));
    return !from || real(path) !== join(real(from), path.slice(from.length));
  }

  /** The settings without the hook, or null when the file held nothing else and gh-gate made it. */
  private without(text: string): string | null {
    const { inserted, settings, createdSettings } = this.recorded;
    let after = text;
    // Taking out exactly what was put in gives back the original file, byte for byte.
    if (inserted && settings === this.settings && text.split(inserted).length === 2) {
      const exact = text.replace(inserted, () => '');
      const valid = !exact.trim() || (() => { try { JSON.parse(exact); return true; } catch { return false; } })();
      if (valid) after = exact;
    }
    after = removeEntries(after, HOOKS, entry => Guard.ours(entry) && (entry as { hooks: unknown[] }).hooks.every(Guard.ownHook));
    // Someone may have added a hook of their own next to ours. Theirs stays.
    readEntries(after, HOOKS).forEach((entry, n) => { if (Guard.ours(entry)) after = removeEntries(after, [...HOOKS, n, 'hooks'], Guard.ownHook); });
    return createdSettings && (!after.trim() || after.trim() === '{}') ? null : after;
  }

  /** Writes a plan. `expected` is the digest of the preview the human agreed to. */
  apply(plan: Plan, expected?: string): void {
    if (expected !== undefined && digest(plan.changes) !== expected) throw new GuardError('The files changed since the preview. Look at the changes again.');
    const removing = !Object.keys(plan.recorded).length, folders = this.recorded.folders ?? [];
    // Remember first: an interrupted run then still knows what is its own.
    if (!removing) this.remember(plan.recorded);
    for (const change of plan.changes) {
      try {
        // Another program may have saved the file since the plan was made.
        if ((read(change.path) ?? '') !== change.before) throw new GuardError('it was changed at the same moment. Try again');
        // Of a file kept elsewhere and linked here, gh-gate's own file goes and the link stays.
        if (change.after === null) rmSync(realpathSync(change.path)); else write(change.path, change.after);
      } catch (error) { throw new GuardError(`${change.path} could not be changed: ${(error as Error).message}`); }
    }
    if (!removing) return;
    for (const folder of [...folders].sort((a, b) => b.length - a.length)) try { rmdirSync(folder); } catch { /* in use, so it stays */ }
    this.remember(null);
  }

  private remember(value: Recorded | null): void {
    if (this.forget) return;
    const all = this.records();
    if (value) all[this.recordKey] = value; else delete all[this.recordKey];
    // The skill was just written for every guardrail that shares it.
    if (value?.skillHash) for (const [key, other] of Object.entries(all)) if (other.skillHash && this.sharesSkill(key)) Object.assign(other, { skillHash: value.skillHash, skillBefore: value.skillBefore });
    if (!Object.keys(all).length) { rmSync(this.recordPath, { force: true }); return; }
    mkdirSync(dirname(this.recordPath), { recursive: true, mode: 0o700 });
    write(this.recordPath, `${JSON.stringify(all, null, 2)}\n`, 0o600);
  }
}

/** Replaces a file in one step. Follows a link, so a settings file kept elsewhere stays linked. */
function write(path: string, text: string, newMode = 0o644): void {
  let target = path, mode = newMode;
  try { lstatSync(path); target = realpathSync(path); mode = statSync(target).mode & 0o777; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (lstatSync(path, { throwIfNoEntry: false })) {
      // The uninstall leaves such a link, so the next install fills it again.
      target = resolve(realpathSync(dirname(path)), readlinkSync(path));
      if (lstatSync(target, { throwIfNoEntry: false }) || !existsSync(dirname(target))) throw new GuardError(`${path} is a link to a missing file`);
    }
    mkdirSync(dirname(target), { recursive: true });
  }
  const temporary = `${target}.gh-gate-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode });
    chmodSync(temporary, mode);
    renameSync(temporary, target);
  } finally { rmSync(temporary, { force: true }); }
}

export function digest(changes: Change[]): string {
  return hash(JSON.stringify(changes.map(c => [c.path, c.kind, c.before, c.after])));
}

/** The changed lines of a file with a little context. A whole new or removed file is only counted. */
export function describeChange(change: Change, context = 2): string {
  const count = (text: string) => text.replace(/\n$/, '').split('\n').length;
  if (change.kind === 'create' && change.after) return change.path.endsWith('.json') ? change.after.replace(/\n$/, '').split('\n').map(l => `+ ${l}`).join('\n') : `+ (new file, ${count(change.after)} lines)`;
  if (change.after === null) return `- (file removed, ${count(change.before)} lines)`;
  const a = change.before.split('\n'), b = change.after.split('\n');
  let from = 0; while (from < a.length && from < b.length && a[from] === b[from]) from++;
  let to = 0; while (to < a.length - from && to < b.length - from && a[a.length - 1 - to] === b[b.length - 1 - to]) to++;
  const start = Math.max(0, from - context);
  return [...a.slice(start, from).map(l => `  ${l}`), ...a.slice(from, a.length - to).map(l => `- ${l}`), ...b.slice(from, b.length - to).map(l => `+ ${l}`), ...b.slice(b.length - to, b.length - to + context).map(l => `  ${l}`)].join('\n');
}
