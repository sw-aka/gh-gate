import type { OperationFields, OperationSpec } from './operations.ts';
import { REPO_RE } from './validate.ts';

export const LABEL_CLONE_LIMIT = 500;
export const LABEL_CLONE_OPERATIONS: Record<string, OperationSpec> = {
  'label.clone': { title: 'Clone repository labels', group: 'Labels', target: 'none', fields: [
    { key: 'source', label: 'Source repository (owner/repo)', kind: 'text', required: true, refreshOnChange: true },
    { key: 'force', label: 'Overwrite matching destination labels', kind: 'boolean', refreshOnChange: true },
    { key: 'edits', label: 'Per-label edits (JSON)', kind: 'json', refreshOnChange: true,
      hint: 'Optional array of {source, name?, color?, description?}. source is the exact source label name. Save to rebuild the complete plan. Renamed labels still skip existing destination names unless force is enabled.' },
  ] },
};
export function cloneRepository(value: unknown): string {
  if (typeof value !== 'string' || value.length > 200 || !REPO_RE.test(value)) throw new Error('label clone requires a github.com owner/repo selector');
  return value.toLowerCase();
}
export function labelName(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 50 || /[\x00-\x1f\x7f]/.test(value) || ['.', '..'].includes(value)) throw new Error('label names must contain 1–50 characters without control characters or dot path segments');
}
export function labelValues(value: { name: unknown; color: unknown; description: unknown }): void {
  labelName(value.name);
  if (typeof value.color !== 'string' || !/^[a-fA-F0-9]{6}$/.test(value.color)) throw new Error('label color must be six hex digits');
  if (typeof value.description !== 'string' || value.description.length > 100 || /[\x00-\x1f\x7f]/.test(value.description)) throw new Error('label description must be at most 100 characters without control characters');
}
export type LabelEdit = { source: string; name?: string; color?: string; description?: string };
export function cloneEdits(raw: unknown): LabelEdit[] {
  if (raw === undefined) return [];
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 65536) throw new Error('label edits must be bounded JSON');
  let rows: any;
  try { rows = JSON.parse(raw); } catch { throw new Error('label edits must be a JSON array'); }
  if (!Array.isArray(rows) || rows.length > LABEL_CLONE_LIMIT) throw new Error('too many label edits');
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(k => !['source', 'name', 'color', 'description'].includes(k))) throw new Error('invalid label edit keys');
    labelName(row.source);
    if (seen.has(row.source.toLowerCase())) throw new Error('duplicate source label edit');
    seen.add(row.source.toLowerCase());
    labelValues({ name: row.name === undefined ? row.source : row.name, color: row.color === undefined ? '000000' : row.color, description: row.description === undefined ? '' : row.description });
  }
  return rows;
}
export function validateLabelClone(fields: OperationFields): void {
  fields.source = cloneRepository(fields.source);
  cloneEdits(fields.edits);
}

/** Policy adapter shared by submission, selector edits and every execution read/write. */
export async function ensureLabelCloneScope(repo: string, fields: Record<string, unknown>, allowed: (repo: string) => Promise<void>): Promise<void> {
  const destination = cloneRepository(repo), source = cloneRepository(fields.source);
  if (destination === source) throw new Error('label clone requires distinct source and destination repositories');
  await allowed(destination);
  await allowed(source);
}
