/**
 * Adds and removes one entry in a JSON file as text, so everything else in the file keeps its exact
 * form: order, spacing and line breaks.
 */
type Node = { start: number; end: number; kind: 'object' | 'array' | 'value'; members: { key: string; start: number; value: Node }[]; items: Node[] };

export class JsonEditError extends Error {}

function parse(text: string): Node {
  try { JSON.parse(text); } catch (error) { throw new JsonEditError(`it is not valid JSON (${(error as Error).message.slice(0, 120)})`); }
  // Valid JSON from here on, so the reader only has to find where things start and end.
  let i = 0;
  const space = () => { while (/\s/.test(text[i] ?? '')) i++; };
  const string = () => { const from = i++; while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1; i++; return JSON.parse(text.slice(from, i)) as string; };
  const read = (): Node => {
    space();
    const node: Node = { start: i, end: i, kind: 'value', members: [], items: [] };
    if (text[i] === '{' || text[i] === '[') {
      const close = text[i] === '{' ? '}' : ']'; node.kind = text[i] === '{' ? 'object' : 'array'; i++;
      for (space(); text[i] !== close; space()) {
        if (text[i] === ',') { i++; continue; }
        if (node.kind === 'array') { node.items.push(read()); continue; }
        const start = i, key = string(); space(); i++;
        node.members.push({ key, start, value: read() });
      }
      i++;
    } else if (text[i] === '"') string(); else while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;
    node.end = i; return node;
  };
  try { return read(); } catch (error) {
    if (error instanceof RangeError) throw new JsonEditError('it is nested too deeply');
    throw error;
  }
}

const member = (node: Node, key: string) => {
  const found = node.members.filter(m => m.key === key);
  if (found.length > 1) throw new JsonEditError(`it has more than one "${key}"`);
  return found[0]?.value;
};

/** The indent of one level, from the first indented line. */
const unit = (text: string) => /\n([ \t]+)\S/.exec(text)?.[1] ?? '  ';
const lineIndent = (text: string, at: number) => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1, at))![0];

/** Adds `item` at the end of an object or array. Returns the new text and exactly what was added. */
function append(text: string, node: Node, item: (indent: string) => string): Added {
  const last = node.kind === 'object' ? node.members.at(-1)?.value.end : node.items.at(-1)?.end;
  const step = unit(text), outer = lineIndent(text, node.start), inner = outer + step;
  const at = last ?? node.start + 1;
  const flat = last !== undefined && !text.slice(node.start, node.end).includes('\n');
  const body = flat ? item('').replace(/\n\s*/g, ' ') : item(inner);
  const inserted = last === undefined ? `\n${inner}${body}${/\n/.test(text.slice(at, node.end)) ? '' : `\n${outer}`}` : flat ? `, ${body}` : `,\n${inner}${body}`;
  return { text: text.slice(0, at) + inserted + text.slice(at), inserted };
}

export interface Added { text: string; inserted: string }

const indented = (value: unknown, step: string, indent: string) => JSON.stringify(value, null, step).replaceAll('\n', `\n${indent}`);

/** Adds `entry` to the array at `path`, creating the objects and the array on the way. */
export function addEntry(text: string, path: string[], entry: unknown): Added {
  if (/^[ \t\r\n]*$/.test(text)) {
    const value = path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), [entry]);
    const all = `${JSON.stringify(value, null, 2)}\n`;
    return { text: all + text, inserted: all };
  }
  const step = unit(text);
  let node = parse(text);
  if (node.kind !== 'object') throw new JsonEditError('it does not hold a JSON object');
  for (const [n, key] of path.entries()) {
    const next = member(node, key);
    if (!next) {
      const value = path.slice(n + 1).reduceRight<unknown>((inner, k) => ({ [k]: inner }), [entry]);
      return append(text, node, indent => `${JSON.stringify(key)}: ${indented(value, step, indent)}`);
    }
    if (next.kind !== (n === path.length - 1 ? 'array' : 'object')) throw new JsonEditError(`"${path.slice(0, n + 1).join('.')}" has an unexpected form`);
    node = next;
  }
  return append(text, node, indent => indented(entry, step, indent));
}

/** Removes the array entries that `matches` accepts, and containers that become empty by it. */
export function removeEntries(text: string, path: (string | number)[], matches: (entry: unknown) => boolean): string {
  for (;;) {
    if (!text.trim()) return text;
    const chain: Node[] = [parse(text)];
    for (const key of path) { const last = chain.at(-1)!, next = typeof key === 'number' ? last.items[key] : last.kind === 'object' ? member(last, key) : undefined; if (!next) return text; chain.push(next); }
    const list = chain.at(-1)!;
    if (list.kind !== 'array') return text;
    const at = list.items.findIndex(item => matches(JSON.parse(text.slice(item.start, item.end))));
    if (at < 0) return text;
    if (list.items.length > 1) { text = cut(text, list, list.items[at].start, list.items[at].end, at); continue; }
    // The only entry: remove the largest container that holds nothing else.
    let level = chain.length - 1;
    while (level > 1 && chain[level - 1].members.length === 1) level--;
    const parent = chain[level - 1], index = parent.members.findIndex(m => m.value === chain[level]);
    text = cut(text, parent, parent.members[index].start, parent.members[index].value.end, index);
  }
}

/** Removes one part of a container with the comma and the space that belong to it. */
function cut(text: string, parent: Node, start: number, end: number, index: number): string {
  const parts = parent.kind === 'object' ? parent.members.map(m => ({ start: m.start, end: m.value.end })) : parent.items;
  if (parts.length === 1) return text.slice(0, parent.start + 1) + text.slice(parent.end - 1);
  if (index > 0) return text.slice(0, parts[index - 1].end) + text.slice(end);
  return text.slice(0, start) + text.slice(parts[1].start);
}

export function readEntries(text: string, path: string[]): unknown[] {
  let value: unknown = text.trim() ? JSON.parse(text) : {};
  for (const key of path) value = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return Array.isArray(value) ? value : [];
}
