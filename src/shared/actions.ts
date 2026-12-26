import type { OperationFields, OperationSpec } from './operations.ts';

const run = { key: 'run-id', label: 'Workflow run ID', kind: 'text' as const, required: true, refreshOnChange: true };
const workflow = { key: 'workflow', label: 'Workflow ID, filename or exact name', kind: 'text' as const, required: true, refreshOnChange: true };
export const ACTION_OPERATIONS: Record<string, OperationSpec> = {
  'run.cancel': { title: 'Cancel workflow run', group: 'Actions', target: 'none', destructive: true, fields: [run,
    { key: 'force', label: 'Force cancellation, bypassing always() conditions', kind: 'boolean', refreshOnChange: true }] },
  'run.delete': { title: 'Delete workflow run and its logs', group: 'Actions', target: 'none', destructive: true, fields: [run] },
  'run.rerun': { title: 'Rerun workflow jobs', group: 'Actions', target: 'none', fields: [
    { ...run, label: `Workflow run IDs (up to 20, separated by commas or spaces)` },
    { key: 'failed', label: 'Rerun only failed, cancelled and timed out jobs, and jobs that depend on them', kind: 'boolean', refreshOnChange: true },
    { key: 'job', label: 'Only this job ID (also reruns jobs that depend on it)', kind: 'text', refreshOnChange: true },
    { key: 'debug', label: 'Enable runner and step debug logging', kind: 'boolean', refreshOnChange: true }] },
  'workflow.enable': { title: 'Enable workflow', group: 'Actions', target: 'none', fields: [workflow] },
  'workflow.disable': { title: 'Disable workflow', group: 'Actions', target: 'none', destructive: true, fields: [workflow] },
  'workflow.run': { title: 'Run workflow', group: 'Actions', target: 'none', fields: [workflow,
    { key: 'ref', label: 'Branch or tag to run (blank uses default branch)', kind: 'text', refreshOnChange: true },
    { key: 'inputs', label: 'Workflow inputs (JSON object)', kind: 'json', refreshOnChange: true, hint: 'String, boolean or number values. Save to validate against the selected workflow definition.' }] },
  'cache.delete': { title: 'Delete Actions caches', group: 'Actions', target: 'none', destructive: true, fields: [
    { key: 'cache', label: 'Exact cache key or numeric cache ID', kind: 'text', refreshOnChange: true },
    { key: 'all', label: 'Delete every cache matching the ref filter', kind: 'boolean', refreshOnChange: true },
    { key: 'ref', label: 'Exact ref filter, e.g. refs/heads/main', kind: 'text', refreshOnChange: true },
    { key: 'succeed-on-no-caches', label: 'Succeed when no caches match (requires all)', kind: 'boolean', refreshOnChange: true }] },
};
export const isActions = (type: string) => Object.hasOwn(ACTION_OPERATIONS, type);
export const ACTION_LIMITS = Object.freeze({ resources: 500, contentBytes: 256 * 1024, evidenceBytes: 2 * 1024 * 1024 });
export function actionId(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Actions IDs must be positive safe integer database IDs');
  return value;
}
/** Most runs one rerun request may cover; each run is checked again just before its own write. */
export const RERUN_RUN_LIMIT = 20;
/** Run IDs of a rerun request: one or more distinct IDs separated by commas or spaces. */
export function actionRunIds(value: unknown): string[] {
  if (typeof value !== 'string') throw new Error('Actions IDs must be positive safe integer database IDs');
  const ids = value.split(/[\s,]+/).filter(Boolean);
  if (!ids.length) throw new Error('provide at least one workflow run ID');
  if (ids.length > RERUN_RUN_LIMIT) throw new Error(`one rerun request covers at most ${RERUN_RUN_LIMIT} runs`);
  for (const id of ids) actionId(id);
  if (new Set(ids).size !== ids.length) throw new Error('each workflow run ID may appear only once');
  return ids;
}
export function actionInputs(value: unknown): Record<string, string | boolean | number> {
  if (value === undefined || value === '') return {};
  if (typeof value !== 'string' || Buffer.byteLength(value) > 65536) throw new Error('workflow inputs must be bounded JSON');
  let parsed: any;
  try { parsed = JSON.parse(value); } catch { throw new Error('workflow inputs must be a JSON object'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length > 25) throw new Error('workflow inputs must be an object with at most 25 keys');
  for (const [key, v] of Object.entries(parsed)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)
        || !['string', 'boolean', 'number'].includes(typeof v) || (typeof v === 'number' && !Number.isFinite(v)) || (typeof v === 'string' && v.includes('\0'))) throw new Error('workflow inputs require safe names and scalar string, boolean or number values');
  }
  return parsed;
}
export function validateActions(type: string, target: unknown, raw: unknown): { target: string; fields: OperationFields } {
  if (!isActions(type) || target !== '' || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid structured Actions operation');
  const fields = structuredClone(raw) as OperationFields, spec = ACTION_OPERATIONS[type];
  for (const key of Object.keys(fields)) if (!spec.fields.some(f => f.key === key)) throw new Error(`unsupported Actions field: ${key}`);
  for (const f of spec.fields) {
    const v = fields[f.key];
    if (v === undefined) { if (f.required) throw new Error(`${f.label} is required`); continue; }
    if (f.kind === 'boolean') { if (typeof v !== 'boolean') throw new Error(`${f.label} must be boolean`); }
    else if (typeof v !== 'string' || v.includes('\0') || v.length > (f.kind === 'json' ? 65536 : 1024) || (f.kind !== 'json' && /[\x00-\x1f\x7f]/.test(v))) throw new Error(`invalid ${f.label}`);
    if (f.required && (typeof v !== 'string' || !v.trim())) throw new Error(`${f.label} is required`);
  }
  if (type === 'run.rerun') {
    if (actionRunIds(fields['run-id']).length > 1 && fields.job) throw new Error('a specific job belongs to one run; rerun several runs with --failed or whole');
  } else if (type.startsWith('run.')) actionId(fields['run-id']);
  if (fields.job !== undefined && fields.job !== '') actionId(fields.job);
  if (fields.failed && fields.job) throw new Error('choose either failed jobs or a specific job');
  if (fields.workflow && (String(fields.workflow).startsWith('-') || String(fields.workflow).length > 255)) throw new Error('invalid workflow selector');
  if (fields.ref && (String(fields.ref).startsWith('-') || /[~^:?*\[\\\s]|\.\.|@\{/.test(String(fields.ref)))) throw new Error('invalid exact branch or tag ref');
  if (type === 'workflow.run') actionInputs(fields.inputs);
  if (type === 'cache.delete') {
    if (Boolean(fields.all) === Boolean(fields.cache)) throw new Error('provide exactly one cache key/ID or --all');
    if (fields['succeed-on-no-caches'] && !fields.all) throw new Error('--succeed-on-no-caches requires --all');
    if (fields.cache && /^\d+$/.test(String(fields.cache))) actionId(fields.cache);
    if (fields.ref && !/^refs\/(?:heads\/.+|pull\/[1-9]\d*\/merge)$/.test(String(fields.ref))) throw new Error('cache ref must be refs/heads/<branch> or refs/pull/<number>/merge');
  }
  return { target: '', fields };
}
