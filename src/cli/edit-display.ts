// Human-readable lines for the fields a person changed before approving (stderr for the agent).
import { requestEditSet } from '../shared/edits.ts';
import { HIDDEN_CHARACTERS_RE } from '../shared/github-errors.ts';

const EDIT_VALUE_LIMIT = 200, EDIT_WINDOW_CHARS = 160, EDIT_CONTEXT_CHARS = 40;

/** Hidden characters (controls, bidi, zero-width, invisible format characters) shown as \u{...}. */
function visibleText(text: string): string {
  return text.replace(HIDDEN_CHARACTERS_RE, c => `\\u{${c.codePointAt(0)!.toString(16)}}`);
}

/** Long strings and objects are cut; arrays are not, because their elements are shown in full. */
function plainValue(value: unknown): string {
  const text = JSON.stringify(value) ?? 'null';
  return text.length > EDIT_VALUE_LIMIT && !Array.isArray(value) ? `${text.slice(0, EDIT_VALUE_LIMIT)}...` : text;
}

/** Added and removed elements of a long array of strings (labels, assignees, reviewers). */
function arrayChange(from: string[], to: string[]): string {
  const before = new Set(from), after = new Set(to);
  const added = to.filter(item => !before.has(item)), removed = from.filter(item => !after.has(item));
  if (!added.length && !removed.length) return stringChange(JSON.stringify(from), JSON.stringify(to));
  return [added.length ? `+${JSON.stringify(added)}` : '', removed.length ? `-${JSON.stringify(removed)}` : ''].filter(Boolean).join(' ');
}

/** Differing window of two long strings, with a little shared context before it. */
function stringChange(from: string, to: string): string {
  const min = Math.min(from.length, to.length);
  let prefix = 0;
  while (prefix < min && from[prefix] === to[prefix]) prefix++;
  let suffix = 0;
  while (suffix < min - prefix && from[from.length - 1 - suffix] === to[to.length - 1 - suffix]) suffix++;
  const context = from.slice(Math.max(0, prefix - EDIT_CONTEXT_CHARS), prefix);
  const lead = prefix > EDIT_CONTEXT_CHARS ? '...' : '';
  const side = (text: string) => {
    const end = text.length - suffix;
    const window = text.slice(prefix, Math.min(end, prefix + EDIT_WINDOW_CHARS));
    return JSON.stringify(`${lead}${context}${window}${end > prefix + EDIT_WINDOW_CHARS ? '...' : ''}`);
  };
  return `changed at char ${prefix} (${from.length} -> ${to.length} chars): ${side(from)} -> ${side(to)}`;
}

/** `missing` marks a key that exists only on the other side, shown as (not set). */
function valueChange(from: unknown, to: unknown, missing?: 'from' | 'to'): string {
  if (!missing) {
    if (typeof from === 'string' && typeof to === 'string' && (from.length > EDIT_VALUE_LIMIT || to.length > EDIT_VALUE_LIMIT)) return stringChange(from, to);
    if (Array.isArray(from) && Array.isArray(to) && JSON.stringify(from).length + JSON.stringify(to).length > EDIT_VALUE_LIMIT) {
      if (from.every(item => typeof item === 'string') && to.every(item => typeof item === 'string')) return arrayChange(from, to);
      return stringChange(JSON.stringify(from), JSON.stringify(to));
    }
  }
  const side = (value: unknown, isMissing: boolean) => (isMissing ? '(not set)' : plainValue(value));
  return `${side(from, missing === 'from')} -> ${side(to, missing === 'to')}`;
}

function changeLine(field: string, from: unknown, to: unknown, missing?: 'from' | 'to'): string {
  return visibleText(`  ${field}: ${valueChange(from, to, missing)}`);
}

/** Arrays become index-keyed objects so nested paths read like plan.branches.1.title. */
function keyedJson(value: unknown): unknown {
  if (Array.isArray(value)) return Object.fromEntries(value.map((item, i) => [String(i), keyedJson(item)]));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, keyedJson(v)]));
  return value;
}

function parseJson(text: string): { value: unknown } | null {
  try { return { value: JSON.parse(text) }; } catch { return null; }
}

/** A `plan` field holds a JSON string (stack create/sync): show the changed paths inside it. */
export function changeLines(field: string, from: unknown, to: unknown, missing?: 'from' | 'to'): string[] {
  if (field.split('.').pop() === 'plan' && typeof from === 'string' && typeof to === 'string') {
    const a = parseJson(from), b = parseJson(to);
    if (a && b) {
      const nested = requestEditSet(keyedJson(a.value), keyedJson(b.value));
      if (nested.edits.length) {
        const lines = nested.edits.map(edit => changeLine(`${field}.${edit.field}`, edit.from, edit.to, edit.missing));
        if (nested.truncated) lines.push(visibleText(`  ${field}: (more fields changed)`));
        return lines;
      }
    }
  }
  return [changeLine(field, from, to, missing)];
}

/** The commit title and description a completed merge used (stderr for the agent). */
export function mergeCommitLine(commit: { title: string; description: string }): string {
  return visibleText(`commit title ${plainValue(commit.title)}; extended description ${commit.description ? plainValue(commit.description) : '(none)'}`);
}
