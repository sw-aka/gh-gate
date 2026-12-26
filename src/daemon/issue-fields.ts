import * as github from './github.ts';
import type { OperationFields } from '../shared/operations.ts';
import { currentFieldValue, fieldAssignments, resolveFieldValue, sameFieldValue, type IssueFieldDataType, type IssueFieldDefinition, type IssueFieldValue } from '../shared/issue-fields.ts';

// Definitions come from repository-scoped GraphQL, which a repository-scoped credential can read.
// The REST organization endpoints need organization permissions the approving login may not have.
const TYPES_QUERY = 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issueTypes(first:100){totalCount nodes{name isEnabled}}}}';
const FIELDS_QUERY = 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){viewerCanSeeIssueFields issueFields(first:100){totalCount nodes{... on IssueFieldCommon{fullDatabaseId name dataType} ... on IssueFieldSingleSelect{options{name}} ... on IssueFieldMultiSelect{options{name}}}}}}';
const DATA_TYPES: Record<string, IssueFieldDataType> = { TEXT: 'text', NUMBER: 'number', DATE: 'date', SINGLE_SELECT: 'single_select', MULTI_SELECT: 'multi_select' };

export interface IssueFieldChange { id: number; name: string; dataType: IssueFieldDataType; value: IssueFieldValue }
export interface IssueMetadataSnapshot {
  issueType?: { name: string };
  issueFields?: { set: IssueFieldChange[]; clear: { id: number; name: string }[] };
}

const wants = (fields: OperationFields) => ({
  type: fields.type !== undefined,
  fields: ((fields.field as string[] | undefined)?.length ?? 0) > 0 || ((fields['clear-field'] as string[] | undefined)?.length ?? 0) > 0,
});

export function requested(fields: OperationFields): boolean {
  const w = wants(fields);
  return w.type || w.fields || fields['remove-type'] === true;
}

async function repository(repo: string, query: string): Promise<any> {
  const [owner, name] = repo.split('/');
  const response = await github.api('graphql', 'POST', { query, variables: { owner, name } });
  if (response?.errors?.length) throw new Error(`GitHub could not read issue metadata: ${String(response.errors[0]?.message ?? 'unknown error').split('\n')[0]}`);
  const data = response?.data?.repository;
  if (!data) throw new Error('GitHub did not return the repository issue metadata');
  return data;
}

export async function issueTypes(repo: string): Promise<string[]> {
  const types = (await repository(repo, TYPES_QUERY)).issueTypes;
  if (!types || !Array.isArray(types.nodes) || types.totalCount === 0) throw new Error('this repository has no issue types; issue types need an organization-owned repository');
  if (types.totalCount > types.nodes.length) throw new Error('the organization has more issue types than gh-gate reads');
  return types.nodes.filter((t: any) => t?.isEnabled === true && typeof t.name === 'string').map((t: any) => t.name);
}

export async function issueFieldDefinitions(repo: string): Promise<IssueFieldDefinition[]> {
  const data = await repository(repo, FIELDS_QUERY);
  const fields = data.issueFields;
  if (data.viewerCanSeeIssueFields !== true || !fields || !Array.isArray(fields.nodes) || fields.totalCount === 0) throw new Error('this repository has no issue fields the approving account can see; issue fields need an organization-owned repository');
  if (fields.totalCount > fields.nodes.length) throw new Error('the organization has more issue fields than gh-gate reads');
  return fields.nodes.flatMap((node: any) => {
    const id = Number(node?.fullDatabaseId), dataType = DATA_TYPES[node?.dataType];
    if (!Number.isSafeInteger(id) || id < 1 || typeof node.name !== 'string' || !dataType) return [];
    return [{ id, name: node.name, dataType, ...(Array.isArray(node.options) ? { options: node.options.map((o: any) => String(o?.name)) } : {}) }];
  });
}

/** Resolves the requested type and field values against the repository's definitions. */
export async function snapshot(repo: string, fields: OperationFields): Promise<IssueMetadataSnapshot> {
  const out: IssueMetadataSnapshot = {};
  const w = wants(fields);
  if (w.type) {
    const names = await issueTypes(repo), requestedName = String(fields.type);
    const found = names.find((n) => n.toLowerCase() === requestedName.toLowerCase());
    if (!found) throw new Error(`issue type not found: ${requestedName}; available: ${names.join(', ') || 'none'}`);
    out.issueType = { name: found };
  }
  if (w.fields) {
    const defs = await issueFieldDefinitions(repo);
    const lookup = (name: string) => {
      const def = defs.find((d) => d.name.toLowerCase() === name.toLowerCase());
      if (!def) throw new Error(`issue field not found: ${name}; available: ${defs.map((d) => d.name).join(', ')}`);
      return def;
    };
    out.issueFields = {
      set: fieldAssignments((fields.field as string[] | undefined) ?? []).map((a) => {
        const def = lookup(a.name);
        return { id: def.id, name: def.name, dataType: def.dataType, value: resolveFieldValue(def, a.values) };
      }),
      clear: ((fields['clear-field'] as string[] | undefined) ?? []).map((name) => { const def = lookup(name); return { id: def.id, name: def.name }; }),
    };
  }
  return out;
}

/** The issue's current type and the current values of the named fields, for the snapshot and revision. */
export function currentIssueMetadata(issue: any, fields: OperationFields, meta: IssueMetadataSnapshot): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (fields.type !== undefined || fields['remove-type'] === true) out.type = typeof issue?.type?.name === 'string' ? issue.type.name : null;
  if (meta.issueFields) {
    const values = Array.isArray(issue?.issue_field_values) ? issue.issue_field_values : [];
    out.fields = [...meta.issueFields.set, ...meta.issueFields.clear].map(({ id, name }) => ({ id, name, value: currentFieldValue(values.find((v: any) => v?.issue_field_id === id)) }));
  }
  return out;
}

/** GitHub drops type and field writes it does not permit without an error, so every write is checked. */
export function assertType(issue: any, expected: string | null): void {
  const actual = typeof issue?.type?.name === 'string' ? issue.type.name : null;
  if (actual !== expected) throw new Error(`GitHub did not apply the issue type (${actual ?? 'none'} instead of ${expected ?? 'none'}); the approving account may lack push access`);
}

export function assertFieldValues(values: unknown, meta: NonNullable<IssueMetadataSnapshot['issueFields']>, checkCleared: boolean): void {
  const list = Array.isArray(values) ? values : [];
  for (const change of meta.set) {
    const actual = currentFieldValue(list.find((v: any) => v?.issue_field_id === change.id));
    if (!sameFieldValue(actual, change.value)) throw new Error(`GitHub did not apply issue field ${change.name}; the approving account may lack push access`);
  }
  if (checkCleared) for (const cleared of meta.clear) {
    if (list.some((v: any) => v?.issue_field_id === cleared.id)) throw new Error(`GitHub did not clear issue field ${cleared.name}`);
  }
}
