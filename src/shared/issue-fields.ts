import type { FieldSpec, OperationFields } from './operations.ts';

// Issue Type and organization issue field values on issue create and edit. Field values merge
// (POST): fields the request does not name keep their values. Clearing is per named field.
export const ISSUE_TYPE_FIELD: FieldSpec = { key: 'type', label: 'Issue type', kind: 'text', hint: 'An enabled issue type of the organization, for example Task, Bug or Feature.' };
export const REMOVE_ISSUE_TYPE_FIELD: FieldSpec = { key: 'remove-type', label: 'Remove issue type', kind: 'boolean' };
export const ISSUE_FIELD_VALUES_FIELD: FieldSpec = { key: 'field', label: 'Set issue fields', kind: 'list', hint: 'Name=Value. Other fields keep their values. Values cannot contain commas or double quotes.' };
export const CLEAR_ISSUE_FIELDS_FIELD: FieldSpec = { key: 'clear-field', label: 'Clear issue fields', kind: 'list' };
export const ISSUE_METADATA_KEYS = ['type', 'remove-type', 'field', 'clear-field'];

export type IssueFieldDataType = 'text' | 'number' | 'date' | 'single_select' | 'multi_select';
export type IssueFieldValue = string | number | string[];
export interface IssueFieldDefinition { id: number; name: string; dataType: IssueFieldDataType; options?: string[] }
export interface IssueFieldAssignment { name: string; values: string[] }

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Groups Name=Value entries by field name (case-insensitive), keeping the first spelling and entry order. */
export function fieldAssignments(entries: readonly string[]): IssueFieldAssignment[] {
  const out: IssueFieldAssignment[] = [];
  for (const entry of entries) {
    const at = entry.indexOf('=');
    const name = at < 0 ? '' : entry.slice(0, at).trim(), value = at < 0 ? '' : entry.slice(at + 1).trim();
    if (!name || !value) throw new Error(`issue field values take the form Name=Value: ${entry}`);
    const existing = out.find((a) => sameName(a.name, name));
    if (existing) existing.values.push(value); else out.push({ name, values: [value] });
  }
  return out;
}

export function validateIssueMetadata(type: string, fields: OperationFields): void {
  if (type !== 'issue.create' && type !== 'issue.edit') return;
  if (fields.type !== undefined && !String(fields.type).trim()) throw new Error('issue type cannot be empty; use --remove-type');
  if (fields.type !== undefined && fields['remove-type']) throw new Error('cannot set and remove the issue type together');
  const set = fieldAssignments((fields.field as string[] | undefined) ?? []);
  const clear = (fields['clear-field'] as string[] | undefined) ?? [];
  if (clear.some((name, i) => clear.findIndex((other) => sameName(other, name)) !== i)) throw new Error('an issue field is listed more than once in --clear-field');
  if (set.some((a) => clear.some((name) => sameName(name, a.name)))) throw new Error('an issue field cannot be both set and cleared in one request');
}

/** Converts the requested strings to the REST value for the field's data type. */
export function resolveFieldValue(def: IssueFieldDefinition, values: readonly string[]): IssueFieldValue {
  const single = () => {
    if (values.length !== 1) throw new Error(`issue field ${def.name} takes one value`);
    return values[0];
  };
  const option = (value: string) => {
    const found = def.options?.find((o) => sameName(o, value));
    if (!found) throw new Error(`${value} is not an option of issue field ${def.name}; options: ${(def.options ?? []).join(', ')}`);
    return found;
  };
  switch (def.dataType) {
    case 'text': return single();
    case 'number': {
      const value = single();
      if (!/^-?\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) throw new Error(`issue field ${def.name} needs a number`);
      return Number(value);
    }
    case 'date': {
      const value = single(), date = new Date(`${value}T00:00:00Z`);
      if (!/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new Error(`issue field ${def.name} needs a date as YYYY-MM-DD`);
      return value;
    }
    case 'single_select': return option(single());
    // Not yet verified against GitHub (no multi-select field in the test organization), so refused for now.
    case 'multi_select': throw new Error(`issue field ${def.name} is a multi-select field, which gh-gate does not support yet`);
  }
}

/** The comparable value of a REST issue_field_values entry: option names for select fields. */
export function currentFieldValue(entry: any): IssueFieldValue | null {
  if (!entry) return null;
  if (entry.data_type === 'single_select') return typeof entry.single_select_option?.name === 'string' ? entry.single_select_option.name : null;
  if (entry.data_type === 'multi_select') return Array.isArray(entry.multi_select_options) ? entry.multi_select_options.map((o: any) => String(o?.name)) : null;
  return typeof entry.value === 'string' || typeof entry.value === 'number' ? entry.value : null;
}

export function sameFieldValue(a: IssueFieldValue | null | undefined, b: IssueFieldValue | null | undefined): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    const sorted = [...b].sort();
    return [...a].sort().every((v, i) => v === sorted[i]);
  }
  if (typeof a === 'number' || typeof b === 'number') return a != null && b != null && Number(a) === Number(b);
  return a === b;
}
