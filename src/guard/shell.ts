/**
 * A small reader for sh, bash and zsh scripts, for the agent guardrail. It finds the simple commands
 * a script would run, with quotes removed and simple variables filled in. It never runs anything.
 *
 * Text that is only known when the script runs is kept as a marker character:
 * QUOTED stays one word, SPLIT may become several words or none.
 */
export const QUOTED = '\uE000';
export const SPLIT = '\uE001';
const MARKS = /[\uE000\uE001]/;

export interface Word {
  text: string;
  /** Has an unquoted wildcard or brace list, so its real value is unknown. */
  glob: boolean;
}
export interface Command {
  words: Word[];
  /** `NAME=value` before the command, or alone. */
  assigns: { name: string; value: string }[];
  /** Text given on standard input by a here-document or here-string. */
  input: string[];
  /** Files the output goes to. */
  outputs: string[];
  /** Files read as standard input: `< file`. */
  inputs: string[];
  /** Reads the output of the command before it: `a | b`. */
  piped: boolean;
  /** Has a `<(...)` or `>(...)` argument. */
  processSubstitution: boolean;
  /** Inside `$(...)` or another substitution, whose output the command around it uses. */
  nested: boolean;
  /** Reads the output of a group such as `(a; b) |` or `{ a; } |`, so of more than the command before it. */
  grouped: boolean;
  /** Not a command but the words of a list: `name=(a b c)`. */
  list: boolean;
}
export class ShellSyntaxError extends Error {}

export const isUnknown = (text: string) => MARKS.test(text);
export const word = (text: string, glob = false): Word => ({ text, glob });

/** Known variables, and how much text they may still add: each one can hold the last one twice. */
class Vars extends Map<string, string | null> { left = 1_000_000; }
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_DEPTH = 40;
/** What separates words. Any other character, such as a non-breaking space, is part of a word. */
const BLANKS = /[ \t\n]+/;

/** `tick` is called now and then while reading, and may throw to give up. */
export function parseShell(source: string, vars: Iterable<[string, string]> = [], tick: () => void = () => {}): Command[] {
  const out: Command[] = [];
  let steps = 0;
  // A continued line is one line.
  new Reader(source.replace(/\r\n/g, '\n'), new Vars(vars), out, 0, () => { if (++steps % 256 === 0) tick(); }).list(null);
  return out;
}

const newCommand = (piped = false, grouped = false): Command => ({ words: [], assigns: [], input: [], outputs: [], inputs: [], piped, processSubstitution: false, nested: false, grouped, list: false });

class Reader {
  private i = 0;
  private readonly s: string;
  private readonly vars: Vars;
  private readonly out: Command[];
  private readonly depth: number;
  private readonly step: () => void;
  private heredocs: { command: Command; end: string; strip: boolean; literal: boolean }[] = [];
  /** Commands with here-documents that hold no `$` or backtick to fill in. */
  private readonly exact = new Set<Command>();
  /** A `((` was never closed, so none is looked for again. */
  private unclosed = false;

  constructor(source: string, vars: Vars, out: Command[], depth: number, step: () => void) {
    if (depth > MAX_DEPTH) throw new ShellSyntaxError('nested too deeply');
    this.s = source; this.vars = vars; this.out = out; this.depth = depth; this.step = step;
  }

  /** Reads commands until `end` (")" for a substitution) or the end of the text. */
  list(end: ')' | null): void {
    let command = newCommand();
    let open = 0, cases = 0, listAt = 0, group = false;
    const starts = (name: string) => command.words.slice(0, 4).some(w => w.text === name);
    const flush = (piped = false) => {
      if (starts('case') && starts('esac')) { /* a whole case in one command */ } else if (starts('case')) cases++; else if (starts('esac') && cases) cases--;
      if (command.words.length || command.assigns.length || command.input.length || command.outputs.length || command.inputs.length) { command.list = listAt > 0; this.emit(command); }
      const closed = group || /^(?:\}|done|fi|esac)$/.test(command.words[0]?.text ?? '');
      command = newCommand(piped, closed);
    };
    for (;;) {
      this.step();
      const c = this.s[this.i];
      if (c === undefined) {
        if (end || open) throw new ShellSyntaxError('missing )');
        flush(); return;
      }
      if (c === ' ' || c === '\t') { this.i++; continue; }
      if (c === '\\' && this.s[this.i + 1] === '\n') { this.i += 2; continue; }
      if (c === '#') { while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++; continue; }
      if (c === '\n') { this.i++; flush(); this.readHeredocs(); continue; }
      if (c === ';') { this.i++; flush(); continue; }
      if (c === '&') {
        if (this.s[this.i + 1] === '>') { this.i += this.s[this.i + 2] === '>' ? 3 : 2; this.target(command, true); continue; }
        this.i += this.s[this.i + 1] === '&' ? 2 : 1; flush(); continue;
      }
      if (c === '|') {
        const next = this.s[this.i + 1];
        this.i += next === '|' || next === '&' ? 2 : 1;
        flush(next !== '|'); continue;
      }
      if (c === '(') {
        if (this.s[this.i + 1] === '(' && !command.words.length) {
          const from = this.i + 2, to = this.arithmetic();
          if (to >= 0) { this.nested(this.s.slice(from, to)); this.i = to + 2; continue; }
        }
        const list = !command.words.length && command.assigns.length > 0 && this.s[this.i - 1] === '=';
        this.i++; open++; flush(); if (list && !listAt) listAt = open; continue;
      }
      if (c === ')') {
        this.i++;
        if (open) { flush(); if (open === listAt) listAt = 0; open--; group = true; continue; }
        if (starts('esac')) flush();
        // The end of a `case` pattern, which is not a command.
        if (cases || starts('case') || !end) { if (starts('case')) cases++; command = newCommand(); continue; }
        flush(); return;
      }
      if (c === '<' || c === '>') {
        if (this.s[this.i + 1] === '(') {
          command.processSubstitution = true;
          for (const w of this.words(false)) command.words.push(w);
          continue;
        }
        this.redirect(command); continue;
      }
      if (/[0-9]/.test(c)) {
        const fd = /^[0-9]+(?=[<>])/.exec(this.s.slice(this.i, this.i + 12));
        if (fd && !(this.s[this.i + fd[0].length + 1] === '(')) { this.i += fd[0].length; this.redirect(command); continue; }
      }
      group = false;
      const at = this.i, read = this.words(false);
      if (this.i === at) throw new ShellSyntaxError('unexpected character');
      if (!command.words.length && read.length === 1 && this.assignment(command, read[0], c)) continue;
      command.words.push(...read);
      if (command.words[0]?.text === '[[' && command.words.length === 1) this.test();
    }
  }

  /**
   * At `((`: where the `))` of an arithmetic expression starts, or -1. As in the shell, it is only
   * arithmetic when the two parentheses close together: `((a); b)` is a subshell in a subshell.
   */
  private arithmetic(): number {
    if (this.unclosed) return -1;
    let level = 2;
    for (let i = this.i + 2; i < this.s.length; i++) {
      this.step();
      const c = this.s[i];
      if (c === '\\') i++;
      else if (c === "'" || c === '"') { for (i++; i < this.s.length && this.s[i] !== c; i++) if (c === '"' && this.s[i] === '\\') i++; }
      else if (c === '(') level++;
      else if (c === ')' && --level === 1) return this.s[i + 1] === ')' ? i : -1;
    }
    this.unclosed = true; return -1;
  }

  /** `[[ ... ]]`, where && || < > ( ) are part of the test. */
  private test(): void {
    while (this.i < this.s.length) {
      this.step();
      const c = this.s[this.i];
      if (/[ \t\n&|<>();]/.test(c)) { this.i++; continue; }
      if (this.words(false).some(w => w.text === ']]')) return;
    }
    throw new ShellSyntaxError('missing ]]');
  }

  private emit(command: Command): void {
    command.nested = this.depth > 0;
    this.out.push(command);
    const names = command.words.map(w => w.text);
    // These set variables to values this reader does not follow.
    if (names[0] === 'for' || names[0] === 'select') { if (names[1]) this.vars.set(names[1], null); }
    else if (['read', 'mapfile', 'readarray', 'unset', 'getopts', 'printf', 'let', 'vared'].includes(names[0])) for (const n of names.slice(1)) if (NAME.test(n)) this.vars.set(n, null);
    if (['export', 'declare', 'typeset', 'local', 'readonly', 'integer'].includes(names[0])) for (const n of names.slice(1)) {
      const at = n.indexOf('=');
      if (at > 0 && NAME.test(n.slice(0, at))) this.assign(n.slice(0, at), n.slice(at + 1));
    }
  }

  private assign(name: string, value: string): void {
    const before = this.vars.get(name);
    // Two different values: which one applies depends on the branch taken, so neither is known.
    this.vars.set(name, before === undefined || before === value ? value : null);
  }

  private assignment(command: Command, w: Word, first: string): boolean {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/.exec(w.text);
    if (!match || !/[A-Za-z_]/.test(first)) return false;
    const value = w.text.slice(match[0].length);
    // `name=(a b c)`: the list is read as a command, so its words are still seen.
    if (this.s[this.i] === '(' && !value) this.vars.set(match[1], null);
    else if (match[2]) this.vars.set(match[1], null);
    else this.assign(match[1], w.glob ? SPLIT : value);
    command.assigns.push({ name: match[1], value });
    return true;
  }

  private redirect(command: Command): void {
    const rest = this.s.slice(this.i, this.i + 3);
    if (rest === '<<<') {
      this.i += 3; this.blank();
      command.input.push(this.words(true).map(w => w.text).join(' ')); return;
    }
    if (rest.startsWith('<<')) {
      this.i += 2;
      const strip = this.s[this.i] === '-'; if (strip) this.i++;
      this.blank();
      const from = this.i;
      const end = this.words(true)[0]?.text ?? '';
      this.heredocs.push({ command, end, strip, literal: /['"\\]/.test(this.s.slice(from, this.i)) });
      return;
    }
    const operator = /^(>>|>\||>&|<>|<&|>|<)/.exec(rest)![0];
    this.i += operator.length;
    if (operator === '<&') { this.blank(); this.words(true); } else this.target(command, operator !== '<');
  }

  private target(command: Command, output: boolean): void {
    this.blank();
    const target = this.words(true).map(w => w.text).join(' ');
    if (target) (output ? command.outputs : command.inputs).push(target);
  }

  private blank(): void { while (this.s[this.i] === ' ' || this.s[this.i] === '\t') this.i++; }

  private readHeredocs(): void {
    const waiting = this.heredocs; this.heredocs = [];
    for (const doc of waiting) {
      const lines: string[] = [];
      while (this.i < this.s.length) {
        let to = this.s.indexOf('\n', this.i); if (to < 0) to = this.s.length;
        let line = this.s.slice(this.i, to);
        this.i = Math.min(to + 1, this.s.length);
        if (doc.strip) line = line.replace(/^\t+/, '');
        if (line === doc.end) break;
        lines.push(line);
      }
      const text = lines.join('\n');
      if (!doc.literal) this.nested(text);
      if (doc.literal || !/[$`\\]/.test(text)) this.exact.add(doc.command);
      doc.command.input.push(text);
    }
  }

  /** Finds the commands of `$(...)` and backticks inside text that is otherwise data. */
  private nested(text: string): void {
    if (!/[$`]/.test(text)) return;
    const inner = new Reader(text, this.vars, this.out, this.depth + 1, this.step);
    while (inner.i < inner.s.length) {
      this.step();
      const c = inner.s[inner.i];
      if (c === '\\') inner.i += 2;
      else if (c === '$') inner.dollar(true);
      else if (c === '`') inner.backtick();
      else inner.i++;
    }
  }

  private backtick(): void {
    let text = ''; this.i++;
    for (;;) {
      const c = this.s[this.i];
      if (c === undefined) throw new ShellSyntaxError('missing `');
      if (c === '`') { this.i++; break; }
      if (c === '\\' && /[`\\$]/.test(this.s[this.i + 1] ?? '')) { text += this.s[this.i + 1]; this.i += 2; continue; }
      text += c; this.i++;
    }
    new Reader(text, this.vars, this.out, this.depth + 1, this.step).list(null);
  }

  /** Reads `$...` and returns its value, or a marker when it is not known. */
  private dollar(quoted: boolean): string {
    const unknown = quoted ? QUOTED : SPLIT;
    this.i++;
    const c = this.s[this.i];
    if (c === '(') {
      if (this.s[this.i + 1] === '(') {
        // Arithmetic, unless it is a subshell inside a substitution.
        const to = this.arithmetic();
        if (to >= 0 && !/[;|&]\s*[a-z]/i.test(this.s.slice(this.i + 2, to))) { this.nested(this.s.slice(this.i + 2, to)); this.i = to + 2; return unknown; }
      }
      this.i++;
      const inner = new Reader(this.s.slice(this.i), this.vars, this.out, this.depth + 1, this.step), first = this.out.length;
      inner.list(')'); this.i += inner.i;
      // `$(cat <<'EOF' ... EOF)` is a way to write a long text.
      const only = this.out.length === first + 1 ? this.out[first] : undefined;
      if (only && inner.exact.has(only) && only.words.length === 1 && only.words[0].text === 'cat' && only.input.length === 1 && !only.inputs.length && !only.outputs.length && !MARKS.test(only.input[0])) return only.input[0].replace(/\n+$/, '');
      return unknown;
    }
    if (c === '{') {
      let level = 1; const from = ++this.i;
      while (this.i < this.s.length && level) {
        this.step();
        const d = this.s[this.i];
        if (d === '\\') { this.i += 2; continue; }
        if (d === '{') level++; else if (d === '}') level--;
        this.i++;
      }
      if (level) throw new ShellSyntaxError('missing }');
      const inner = this.s.slice(from, this.i - 1);
      if (NAME.test(inner)) return this.value(inner, unknown);
      this.nested(inner);
      return unknown;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.s.slice(this.i, this.i + 200));
    if (name) { this.i += name[0].length; return this.value(name[0], unknown); }
    if (c !== undefined && /[0-9@*#?$!-]/.test(c)) { this.i++; return c === '@' && quoted ? SPLIT : unknown; }
    return '$';
  }

  private value(name: string, unknown: string): string {
    const known = this.vars.get(name);
    if (known === undefined || known === null || (this.vars.left -= known.length) < 0) return unknown;
    return unknown === QUOTED ? known.replaceAll(SPLIT, QUOTED) : known.replaceAll(QUOTED, SPLIT);
  }

  /** Reads one word of source. An unquoted variable can turn it into several, or none. */
  private words(single: boolean): Word[] {
    const done: Word[] = [];
    let text = '', any = false, glob = false;
    const start = this.i;
    let assigning: boolean | undefined;
    const add = (value: string) => {
      // Decided once, by the text before the first variable: a long word would take quadratic time.
      assigning ??= /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(text);
      if (single || assigning || !BLANKS.test(value)) { text += value; any ||= value !== ''; return; }
      for (const [n, piece] of value.split(BLANKS).entries()) {
        if (n && any) { done.push({ text, glob }); text = ''; any = false; glob = false; }
        if (piece) { text += piece; any = true; }
      }
    };
    for (;;) {
      this.step();
      const c = this.s[this.i];
      if (c === undefined || /[ \t\n;&|)]/.test(c)) break;
      if (c === '(') break;
      if (c === '<' || c === '>') {
        if (this.s[this.i + 1] !== '(') break;
        this.i += 2;
        const inner = new Reader(this.s.slice(this.i), this.vars, this.out, this.depth + 1, this.step);
        inner.list(')'); this.i += inner.i; text += QUOTED; any = true; continue;
      }
      if (c === '\\') {
        if (this.s[this.i + 1] === '\n') { this.i += 2; continue; }
        text += this.s[this.i + 1] ?? ''; any = true; this.i += 2; continue;
      }
      if (c === "'") {
        const to = this.s.indexOf("'", this.i + 1);
        if (to < 0) throw new ShellSyntaxError("missing '");
        text += this.s.slice(this.i + 1, to); any = true; this.i = to + 1; continue;
      }
      if (c === '"' || (c === '$' && this.s[this.i + 1] === '"')) {
        if (c === '$') this.i++;
        text += this.doubleQuoted(); any = true; continue;
      }
      if (c === '$' && this.s[this.i + 1] === "'") { text += this.ansi(); any = true; continue; }
      if (c === '$') { add(this.dollar(false)); continue; }
      if (c === '`') { this.backtick(); text += SPLIT; any = true; continue; }
      if (c === '*' || c === '?' || c === '[' || c === '{') glob = true;
      // zsh: `=gh` is the full path of gh.
      if (c === '=' && this.i === start && /[A-Za-z]/.test(this.s[this.i + 1] ?? '')) { this.i++; continue; }
      // A marker typed in the source must not pass for known text.
      text += MARKS.test(c) ? SPLIT : c; any = true; this.i++;
    }
    if (any) done.push({ text, glob });
    // Always move on, so a stray character cannot stop the reader.
    if (this.i === start && this.i < this.s.length && !/[ \t\n;&|()<>]/.test(this.s[this.i])) this.i++;
    return done;
  }

  private doubleQuoted(): string {
    let text = ''; this.i++;
    for (;;) {
      this.step();
      const c = this.s[this.i];
      if (c === undefined) throw new ShellSyntaxError('missing "');
      if (c === '"') { this.i++; return text; }
      if (c === '\\') {
        const next = this.s[this.i + 1] ?? '';
        if (next === '\n') { /* continued line */ } else text += /["\\$`]/.test(next) ? next : `\\${next}`;
        this.i += 2; continue;
      }
      if (c === '$') { text += this.dollar(true); continue; }
      if (c === '`') { this.backtick(); text += QUOTED; continue; }
      text += MARKS.test(c) ? QUOTED : c; this.i++;
    }
  }

  /** `$'...'` with its escapes. */
  private ansi(): string {
    let text = ''; this.i += 2;
    const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };
    for (;;) {
      const c = this.s[this.i];
      if (c === undefined) throw new ShellSyntaxError("missing '");
      if (c === "'") { this.i++; return text; }
      if (c !== '\\') { text += c; this.i++; continue; }
      const rest = this.s.slice(this.i + 1, this.i + 11);
      const code = /^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/.exec(rest);
      if (code) {
        const n = parseInt(code[1] ?? code[2] ?? code[3] ?? code[4], code[4] ? 8 : 16);
        text += n <= 0x10ffff ? String.fromCodePoint(n) : ''; this.i += 1 + code[0].length; continue;
      }
      text += simple[rest[0]] ?? rest[0] ?? ''; this.i += 2;
    }
  }
}
