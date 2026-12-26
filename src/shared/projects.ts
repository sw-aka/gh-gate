import type { FieldSpec, FieldValue, OperationFields, OperationSpec } from './operations.ts';

// GitHub Projects (v2) operations. Requesters name projects by owner login and number or
// title and items by issue/PR URL; node IDs are daemon-owned.
export const PROJECT_LIMITS = { textBytes: 1024, limitMin: 1, limitMax: 500, limitDefault: 30, pagesMax: 5, fieldsMax: 100, projectItemsMax: 50, pageBytesMax: 1024 * 1024 } as const;

const owner: FieldSpec = { key: 'owner', label: 'Project owner login', kind: 'text', required: true };
const project: FieldSpec = { key: 'project', label: 'Project number', kind: 'number', required: true };

export const PROJECT_OPERATIONS: Record<string, OperationSpec> = {
  'project.item-add': { title: 'Add issue or pull request to project', group: 'Projects', target: 'number', fields: [owner, project] },
  'project.item-edit': {
    title: 'Edit project item field', group: 'Projects', target: 'number', fields: [
      owner, project, { key: 'field', label: 'Field name', kind: 'text', required: true },
      { key: 'text', label: 'Text value', kind: 'text' },
      { key: 'number', label: 'Number value', kind: 'text' },
      { key: 'date', label: 'Date value (YYYY-MM-DD)', kind: 'text' },
      { key: 'single-select', label: 'Option name', kind: 'text' },
      { key: 'iteration', label: 'Iteration title', kind: 'text' },
      { key: 'clear', label: 'Clear the field value', kind: 'boolean' },
    ],
  },
  'project.item-archive': { title: 'Archive or restore project item', group: 'Projects', target: 'number', fields: [owner, project, { key: 'undo', label: 'Restore the archived item', kind: 'boolean' }] },
  'project.item-delete': { title: 'Delete project item', group: 'Projects', target: 'number', destructive: true, fields: [owner, project] },
  'project.read': {
    title: 'Read project through gate', group: 'Projects', target: 'none', fields: [
      { key: 'kind', label: 'Read kind', kind: 'choice', choices: ['list', 'view', 'field-list', 'item-list'], required: true },
      owner,
      { key: 'project', label: 'Project number', kind: 'number' },
      { key: 'item', label: 'Item (issue:N or pr:N)', kind: 'text' },
      { key: 'limit', label: 'Maximum results (1-500)', kind: 'number' },
      { key: 'closed', label: 'Include closed projects', kind: 'boolean' },
      { key: 'linked', label: 'Only projects linked to the repository', kind: 'boolean' },
    ],
  },
};

export const isProject = (type: string): boolean => Object.hasOwn(PROJECT_OPERATIONS, type);

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NUMBER = /^[1-9]\d{0,9}$/;
const NODE_ID = /^[A-Za-z0-9_=-]{1,200}$/;
const READ_KINDS = ['list', 'view', 'field-list', 'item-list'];
const VALUE_KEYS = ['text', 'number', 'date', 'single-select', 'iteration', 'clear'] as const;

/** Owner logins only: `@me` and other shorthands are refused so the owner is always explicit. */
export function validOwner(value: unknown): string {
  if (typeof value !== 'string') throw new Error('owner must be a project owner login');
  if (value === '@me') throw new Error('use the owner login; @me is not accepted for projects');
  if (!LOGIN.test(value)) throw new Error('owner must be a GitHub user or organization login');
  return value;
}

const positive = (value: unknown, label: string): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 9999999999) throw new Error(`${label} must be a positive project number`);
  return Number(value);
};

export const isNodeId = (value: unknown): value is string => typeof value === 'string' && NODE_ID.test(value);

/** Parses --url for issues and pull requests. Returns the lowercase repository and the number. */
export function projectUrl(value: unknown): { owner: string; repo: string; target: string; kind: 'Issue' | 'PullRequest' } {
  const match = typeof value === 'string' ? /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(issues|pull)\/([1-9]\d{0,9})$/.exec(value) : null;
  if (!match) throw new Error('--url must be an issue or pull request URL like https://github.com/owner/repo/issues/12');
  const [, owner, name, kind, number] = match;
  return { owner: owner!, repo: `${owner}/${name}`.toLowerCase(), target: number!, kind: kind === 'issues' ? 'Issue' : 'PullRequest' };
}

/** Normalizes the fixed project.read request; `item` is only valid for item-list. */
export function projectReadFields(raw: unknown): OperationFields {
  const src = raw as Record<string, unknown>;
  const kind = src.kind;
  if (typeof kind !== 'string' || !READ_KINDS.includes(kind)) throw new Error(`kind must be one of ${READ_KINDS.join(', ')}`);
  const fields: OperationFields = { kind, owner: validOwner(src.owner) };
  if (src.project !== undefined) fields.project = positive(src.project, 'project');
  if (src.item !== undefined) {
    if (kind !== 'item-list') throw new Error('item is only used with item-list');
    if (typeof src.item !== 'string' || !/^(issue|pr):[1-9]\d{0,9}$/.test(src.item)) throw new Error('item must be issue:N or pr:N');
    fields.item = src.item;
  }
  if (src.linked !== undefined) {
    if (kind !== 'list' && src.linked === true) throw new Error('linked is only used with list');
    if (typeof src.linked !== 'boolean') throw new Error('linked must be true or false');
    if (src.linked) fields.linked = true;
  }
  if (src.closed !== undefined) {
    if (kind !== 'list' && src.closed === true) throw new Error('closed is only used with list');
    if (typeof src.closed !== 'boolean') throw new Error('closed must be true or false');
    fields.closed = src.closed;
  }
  if (kind !== 'list' && fields.project === undefined && fields.item === undefined) throw new Error(`${kind} needs a project number`);
  if (kind === 'item-list' && fields.project !== undefined && fields.item !== undefined) throw new Error('use either project or item with item-list, not both');
  if (src.limit !== undefined && (!Number.isSafeInteger(src.limit) || Number(src.limit) < PROJECT_LIMITS.limitMin || Number(src.limit) > PROJECT_LIMITS.limitMax)) throw new Error(`limit must be ${PROJECT_LIMITS.limitMin}-${PROJECT_LIMITS.limitMax}`);
  fields.limit = src.limit === undefined ? PROJECT_LIMITS.limitDefault : Number(src.limit);
  fields.closed ??= false;
  return fields;
}

const VALUE_RE = { number: /^-?\d+(\.\d{1,6})?$/, date: /^\d{4}-\d{2}-\d{2}$/ };
/** Significant digits: the sign, the point and leading zeros do not count. */
const significantDigits = (value: string): number => value.replace(/[-.]/g, '').replace(/^0+/, '').length;
/** Rejects impossible dates such as 2026-02-30 without throwing. */
const isCalendarDate = (value: string): boolean => {
  const time = new Date(`${value}T00:00:00Z`).getTime();
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
};

/** Normalized request fields; the daemon resolves names to IDs under the same credential. */
export function validateProjectOperation(type: string, target: unknown, raw: unknown): { target: string; fields: OperationFields } {
  if (!isProject(type)) throw new Error(`unsupported project operation: ${type}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('project fields must be an object');
  const src = raw as Record<string, unknown>;
  const spec = PROJECT_OPERATIONS[type]!;
  for (const key of Object.keys(src)) if (!spec.fields.some((f) => f.key === key)) throw new Error(`unsupported field: ${key}`);
  if (type === 'project.read') {
    if (target !== '' && target !== undefined) throw new Error('project reads take no target; use --url for item-list');
    return { target: '', fields: projectReadFields(src) };
  }
  if (typeof target !== 'string' || !NUMBER.test(target)) throw new Error('target must be a positive issue or pull request number');
  const fields: OperationFields = { owner: validOwner(src.owner), project: positive(src.project, 'project') };
  if (type === 'project.item-add' || type === 'project.item-delete') return { target, fields };
  if (type === 'project.item-archive') {
    if (src.undo !== undefined && typeof src.undo !== 'boolean') throw new Error('undo must be true or false');
    return { target, fields: { ...fields, undo: src.undo === true } };
  }
  // project.item-edit
  if (typeof src.field !== 'string' || !src.field.trim() || src.field.length > 255 || /[\x00-\x1f\x7f]/.test(src.field)) throw new Error('field name is required');
  fields.field = src.field;
  const given = VALUE_KEYS.filter((key) => src[key] !== undefined);
  if (given.length !== 1) throw new Error('provide exactly one value: --text, --number, --date, --single-select, --iteration or --clear');
  const key = given[0]!;
  const value = src[key];
  if (key === 'clear') {
    if (value !== true) throw new Error('--clear takes no value');
  } else if (key === 'text' || key === 'single-select' || key === 'iteration') {
    if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > PROJECT_LIMITS.textBytes || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`${key === 'text' ? 'text' : key === 'iteration' ? 'iteration title' : 'option name'} must be one line of nonempty text of at most 1024 bytes`);
  } else if (key === 'number') {
    if (typeof value !== 'string' || !VALUE_RE.number.test(value) || significantDigits(value) > 15) throw new Error('number must be a decimal with at most 15 significant digits and 6 fraction digits');
  } else if (typeof value !== 'string' || !VALUE_RE.date.test(value) || !isCalendarDate(value)) {
    throw new Error('date must be a valid calendar date as YYYY-MM-DD');
  }
  fields[key] = value as FieldValue;
  return { target, fields };
}

/** Read-only GraphQL. Fixed documents: the requester never supplies query text. */
export const PROJECT_QUERIES = {
  owner: `query GateProjectOwner($owner:String!,$number:Int!){repositoryOwner(login:$owner){__typename id login
  ... on User{projectV2(number:$number){...P}} ... on Organization{projectV2(number:$number){...P}}}}
fragment P on ProjectV2{id number title closed url viewerCanUpdate
  fields(first:100){totalCount nodes{__typename ... on ProjectV2FieldCommon{id name dataType}
    ... on ProjectV2SingleSelectField{options{id name color}}
    ... on ProjectV2IterationField{configuration{duration iterations{id title startDate duration} completedIterations{id title startDate duration}}}}}}`,
  list: `query GateProjectList($owner:String!,$after:String){repositoryOwner(login:$owner){__typename id login
  ... on User{projectsV2(first:100,after:$after,orderBy:{field:TITLE,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{id number title closed url viewerCanUpdate}}}
  ... on Organization{projectsV2(first:100,after:$after,orderBy:{field:TITLE,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{id number title closed url viewerCanUpdate}}}}}`,
  // The -R repository's linked projects (Repository.projectsV2), same page size and order as the owner list.
  linked: `query GateProjectLinked($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){id nameWithOwner
  projectsV2(first:100,after:$after,orderBy:{field:TITLE,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{id number title closed url viewerCanUpdate}}}}`,
  content: `query GateProjectContent($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){id nameWithOwner
  issueOrPullRequest(number:$number){__typename ... on Issue{id number projectItems(first:50,includeArchived:true){totalCount nodes{...I}}}
    ... on PullRequest{id number projectItems(first:50,includeArchived:true){totalCount nodes{...I}}}}}}
fragment I on ProjectV2Item{id isArchived project{id number title closed url viewerCanUpdate owner{__typename ... on User{login} ... on Organization{login}}}
  fieldValues(first:50){totalCount nodes{__typename
    ... on ProjectV2ItemFieldTextValue{text field{... on ProjectV2FieldCommon{id name}}}
    ... on ProjectV2ItemFieldNumberValue{number field{... on ProjectV2FieldCommon{id name}}}
    ... on ProjectV2ItemFieldDateValue{date field{... on ProjectV2FieldCommon{id name}}}
    ... on ProjectV2ItemFieldSingleSelectValue{optionId name field{... on ProjectV2FieldCommon{id name}}}
    ... on ProjectV2ItemFieldIterationValue{iterationId title startDate duration field{... on ProjectV2FieldCommon{id name}}}}}}`,
  items: `query GateProjectItems($id:ID!,$after:String){node(id:$id){... on ProjectV2{items(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor}
  nodes{id isArchived type content{__typename ... on DraftIssue{title} ... on Issue{number title url repository{nameWithOwner}} ... on PullRequest{number title url repository{nameWithOwner}}}
  fieldValues(first:50){totalCount nodes{__typename
    ... on ProjectV2ItemFieldTextValue{text field{... on ProjectV2FieldCommon{id name}}}
    ... on ProjectV2ItemFieldNumberValue{number field{... on ProjectV2FieldCommon{id name}}}
    ... on ProjectV2ItemFieldDateValue{date field{... on ProjectV2FieldCommon{id name}}}
    ... on ProjectV2ItemFieldSingleSelectValue{optionId name field{... on ProjectV2FieldCommon{id name}}}
    ... on ProjectV2ItemFieldIterationValue{iterationId title startDate duration field{... on ProjectV2FieldCommon{id name}}}}}}}}}}`,
  // One item by node ID: confirms an add or a delete without listing the issue's memberships.
  item: `query GateProjectItem($id:ID!){node(id:$id){__typename ... on ProjectV2Item{id isArchived project{id} content{__typename ... on Issue{id} ... on PullRequest{id}}}}}`,
} as const;

/** Fixed write documents. IDs and values are daemon-resolved and passed as variables only. */
export const PROJECT_MUTATIONS = {
  add: 'mutation GateProjectAddItem($projectId:ID!,$contentId:ID!){addProjectV2ItemById(input:{projectId:$projectId,contentId:$contentId}){item{id project{id} content{__typename ... on Issue{id} ... on PullRequest{id}}}}}',
  update: 'mutation GateProjectUpdateValue($projectId:ID!,$itemId:ID!,$fieldId:ID!,$value:ProjectV2FieldValue!){updateProjectV2ItemFieldValue(input:{projectId:$projectId,itemId:$itemId,fieldId:$fieldId,value:$value}){projectV2Item{id}}}',
  clear: 'mutation GateProjectClearValue($projectId:ID!,$itemId:ID!,$fieldId:ID!){clearProjectV2ItemFieldValue(input:{projectId:$projectId,itemId:$itemId,fieldId:$fieldId}){projectV2Item{id}}}',
  archive: 'mutation GateProjectArchive($projectId:ID!,$itemId:ID!){archiveProjectV2Item(input:{projectId:$projectId,itemId:$itemId}){item{id isArchived}}}',
  unarchive: 'mutation GateProjectUnarchive($projectId:ID!,$itemId:ID!){unarchiveProjectV2Item(input:{projectId:$projectId,itemId:$itemId}){item{id isArchived}}}',
  delete: 'mutation GateProjectDelete($projectId:ID!,$itemId:ID!){deleteProjectV2Item(input:{projectId:$projectId,itemId:$itemId}){deletedItemId}}',
} as const;
