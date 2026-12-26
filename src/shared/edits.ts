import { isDeepStrictEqual } from 'node:util';

/** One field the human changed between the agent's original and the approved draft. */
export interface RequestEdit {
  field: string;
  from: unknown;
  to: unknown;
  /** Set only when the key exists on one side; the missing side is reported as null. */
  missing?: 'from' | 'to';
}

export const REQUEST_EDIT_LIMIT = 50;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function collect(original: unknown, draft: unknown, path: string, out: RequestEdit[]): void {
  if (isPlainObject(original) && isPlainObject(draft)) {
    const keys = [...new Set([...Object.keys(original), ...Object.keys(draft)])].sort();
    for (const key of keys) {
      const field = path ? `${path}.${key}` : key;
      const inOriginal = Object.hasOwn(original, key), inDraft = Object.hasOwn(draft, key);
      if (inOriginal && inDraft) collect(original[key], draft[key], field, out);
      else if (inOriginal) out.push({ field, from: original[key] ?? null, to: null, missing: 'to' });
      else out.push({ field, from: null, to: draft[key] ?? null, missing: 'from' });
    }
    return;
  }
  if (!isDeepStrictEqual(original, draft)) out.push({ field: path, from: original ?? null, to: draft ?? null });
}

/**
 * Changed fields between the agent's original and the human's approved draft, in stable
 * sorted-key order. Returns at most REQUEST_EDIT_LIMIT entries and whether more existed.
 */
export function requestEditSet(original: unknown, draft: unknown): { edits: RequestEdit[]; truncated: boolean } {
  const all: RequestEdit[] = [];
  collect(original, draft, '', all);
  return { edits: all.slice(0, REQUEST_EDIT_LIMIT), truncated: all.length > REQUEST_EDIT_LIMIT };
}

export function requestEdits(original: unknown, draft: unknown): RequestEdit[] {
  return requestEditSet(original, draft).edits;
}
