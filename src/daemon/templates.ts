// Template content is untrusted repository data. Never follow download_url, links or agent paths.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseDocument, isAlias, isCollection, visit } from 'yaml';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE, SHA_RE } from '../shared/validate.ts';
import { normalizeAnswers, renderTemplateBody, templateErrors, templateKind, validTemplatePath, validateSelection } from '../shared/templates.ts';
import type { RepositoryTemplate, TemplateCatalog, TemplateField, TemplateKind, TemplateState } from '../shared/templates.ts';
import { templateRead } from './github.ts';
import { StaleStateError } from '../shared/verification.ts';

const MAX_FILE = 64 * 1024, MAX_TOTAL = 512 * 1024, MAX_TEMPLATES = 20;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const object = (v: any): Record<string, any> => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('expected a mapping'); return v; };
function keys(v: any, allowed: string[], where: string) {
  for (const k of Object.keys(object(v))) if (!allowed.includes(k)) throw new Error(`unsupported ${where} feature: ${k.slice(0, 80)}`);
}
function string(v: unknown, name: string, fallback = '', max = 8192): string {
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw new Error(`invalid ${name}`);
  return v;
}
function boolean(v: unknown): boolean { if (v !== undefined && typeof v !== 'boolean') throw new Error('expected true or false'); return v === true; }
function names(v: any, label: string): string[] {
  const list = v === undefined ? [] : typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v;
  if (!Array.isArray(list) || list.length > 50 || list.some((x) => typeof x !== 'string' || !x || x.length > 200 || /^[\s-]|[\x00-\x1f\x7f,"]/.test(x))) throw new Error(`invalid template ${label}`);
  return list;
}

/** YAML 1.2, no custom tags, aliases, merge keys, duplicate keys or unbounded nesting. */
export function parseTemplateYaml(source: string): any {
  if (Buffer.byteLength(source) > MAX_FILE) throw new Error('template exceeds 64 KiB');
  const doc = parseDocument(source, { schema: 'core', uniqueKeys: true, strict: true });
  if (doc.errors.length || doc.warnings.length) throw new Error(`invalid or unsupported YAML: ${(doc.errors[0] ?? doc.warnings[0]).message.slice(0, 240)}`);
  let count = 0;
  visit(doc, (_key, node, path) => {
    if (++count > 5000 || path.length > 20) throw new Error('template YAML is too complex');
    if (isAlias(node) || (node as any)?.tag || (isCollection(node) && node.items.length > 200)) throw new Error('YAML aliases, tags and large collections are unsupported');
  });
  return doc.toJS({ maxAliasCount: 0, mapAsMap: false });
}

function formField(raw: any, index: number, ids: Set<string>): TemplateField {
  keys(raw, ['type', 'id', 'attributes', 'validations'], 'form element');
  if (!['input', 'textarea', 'dropdown', 'checkboxes', 'markdown'].includes(raw.type)) throw new Error(`unsupported form element type: ${String(raw.type).slice(0, 80)}`);
  const a = object(raw.attributes), v = raw.validations ?? {};
  keys(v, ['required', ...(['input', 'textarea'].includes(raw.type) ? ['min_length'] : [])], 'validation');
  const attrs = raw.type === 'markdown' ? ['value'] : ['label', 'description', ...(raw.type === 'dropdown' ? ['options', 'multiple', 'default'] : raw.type === 'checkboxes' ? ['options'] : ['placeholder', 'value', ...(raw.type === 'textarea' ? ['render'] : [])])];
  keys(a, attrs, 'field attribute');
  const id = string(raw.id, 'field id', `field-${index}`, 80);
  if (!/^[A-Za-z0-9_-]+$/.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id) || ids.has(id)) throw new Error('form field ids must be safe and unique');
  ids.add(id);
  const f: TemplateField = {
    id, type: raw.type, label: string(a.label, 'label', '', 200), description: string(a.description, 'description'),
    placeholder: string(a.placeholder, 'placeholder'), value: string(a.value, 'value', '', 32768),
    required: boolean(v.required), minLength: v.min_length ?? 0, multiple: boolean(a.multiple), options: [], defaults: [],
  };
  if (!Number.isInteger(f.minLength) || f.minLength < 0 || f.minLength > 32768) throw new Error('invalid min_length');
  if (f.type === 'markdown') { if (!f.value || Object.keys(v).length) throw new Error('markdown guidance needs value and cannot have validations'); return f; }
  if (!f.label.trim() || /[\r\n]/.test(f.label)) throw new Error('form label is required and must be one line');
  if (f.type === 'input' && /[\r\n]/.test(f.value)) throw new Error('input defaults must be one line');
  if (a.render !== undefined) {
    f.render = string(a.render, 'render language', '', 50);
    if (!/^[A-Za-z0-9_+.-]+$/.test(f.render)) throw new Error('unsupported code block language');
  }
  if (f.type === 'dropdown' || f.type === 'checkboxes') {
    if (!Array.isArray(a.options) || !a.options.length || a.options.length > 50) throw new Error('fields need 1-50 options');
    f.options = a.options.map((o: any) => {
      if (f.type === 'dropdown') return { label: string(o, 'option', '', 500), required: false };
      keys(o, ['label', 'required'], 'checkbox option');
      return { label: string(o.label, 'option label', '', 500), required: boolean(o.required) };
    });
    if (f.options.some((o) => !o.label.trim() || /[\r\n]/.test(o.label)) || new Set(f.options.map((o) => o.label)).size !== f.options.length) throw new Error('options must be nonempty, distinct and single-line');
    if (a.default !== undefined) {
      if (!Number.isInteger(a.default) || a.default < 0 || a.default >= f.options.length) throw new Error('invalid dropdown default');
      f.defaults = [f.options[a.default].label];
    }
  }
  return f;
}

export function parseRepositoryTemplate(path: string, sha: string, source: string, kind: TemplateKind): RepositoryTemplate {
  if (!validTemplatePath(path, kind)) throw new Error('invalid repository template path');
  if (Buffer.byteLength(source) > MAX_FILE) throw new Error('template exceeds 64 KiB');
  const t: RepositoryTemplate = { path, sha, revision: hash({ version: 1, path, sha, source }), name: path.split('/').pop()!, description: '', title: '', body: source, labels: [], assignees: [], fields: [], errors: [], form: /\.ya?ml$/i.test(path) };
  try {
    let metadata: any;
    if (t.form) metadata = object(parseTemplateYaml(source));
    else {
      const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
      if (fm) { metadata = object(parseTemplateYaml(fm[1])); t.body = source.slice(fm[0].length); }
      else if (/^---\r?\n/.test(source)) throw new Error('unclosed template front matter');
      if (!metadata) return t;
    }
    keys(metadata, t.form ? ['name', 'description', 'title', 'labels', 'assignees', 'body'] : ['name', 'about', 'title', 'labels', 'assignees'], 'template');
    t.name = string(metadata.name, 'name', t.name, 200);
    t.description = string(t.form ? metadata.description : metadata.about, 'description');
    t.title = string(metadata.title, 'title', '', 1024);
    t.labels = names(metadata.labels, 'labels'); t.assignees = names(metadata.assignees, 'assignees');
    if (t.form) {
      if (!metadata.name?.trim() || !metadata.description?.trim()) throw new Error('issue forms require name and description');
      if (!Array.isArray(metadata.body) || !metadata.body.length || metadata.body.length > 50) throw new Error('issue form needs 1-50 elements');
      const ids = new Set<string>();
      t.fields = metadata.body.map((f: any, i: number) => formField(f, i, ids));
      if (!t.fields.some((f) => f.type !== 'markdown')) throw new Error('issue form must have an input field');
      t.body = '';
    }
  } catch (e) { t.errors.push((e as Error).message); }
  return t;
}

export type TemplateReader = (path: string) => Promise<any | null>;
/** All routes are constructed here, from fixed locations and validated direct children. */
async function loadCatalog(repo: string, kind: TemplateKind, read: TemplateReader = templateRead): Promise<TemplateCatalog> {
  if (!REPO_RE.test(repo) || repo.length > 200 || !['issue', 'pr'].includes(kind)) throw new Error('invalid template repository or kind');
  const commits = await read(`repos/${repo}/commits?per_page=1`);
  const commit = commits?.[0]?.sha;
  if (typeof commit !== 'string' || !SHA_RE.test(commit)) throw new Error('could not pin repository templates to a commit');
  const result: TemplateCatalog = { repo, kind, commit, templates: [], warnings: [] };
  let total = 0;
  const content = (path: string) => read(`repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${commit}`);
  const add = async (path: string, entry?: any) => {
    if (entry && result.templates.length >= MAX_TEMPLATES) throw new Error('repository has more than 20 templates; narrow its template set');
    if (entry && (entry.type !== 'file' || entry.size > MAX_FILE || entry.path !== path)) throw new Error('unsupported template link or oversized file');
    const data = await content(path);
    if (data === null && !entry) return;
    if (result.templates.length >= MAX_TEMPLATES) throw new Error('repository has more than 20 templates; narrow its template set');
    if (!data || data.type !== 'file' || data.path !== path || data.encoding !== 'base64' || typeof data.content !== 'string' || data.content.length > MAX_FILE * 2 || data.size > MAX_FILE || !SHA_RE.test(data.sha) || data.submodule_git_url || data.target) throw new Error('invalid, linked or oversized repository template');
    const encoded = data.content.replace(/\s/g, '');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new Error('invalid template encoding');
    const bytes = Buffer.from(encoded, 'base64'); total += bytes.length;
    if (bytes.length > MAX_FILE || total > MAX_TOTAL) throw new Error('repository templates exceed size limit');
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (blob !== data.sha || (entry && entry.sha !== data.sha)) throw new Error('repository template content does not match pinned blob');
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    result.templates.push(parseRepositoryTemplate(path, data.sha, source, kind));
  };
  const dirs = kind === 'issue' ? ['.github/ISSUE_TEMPLATE'] : ['.github/PULL_REQUEST_TEMPLATE', 'docs/PULL_REQUEST_TEMPLATE', 'PULL_REQUEST_TEMPLATE'];
  for (const dir of dirs) {
    const list = await content(dir);
    if (list === null) continue;
    if (!Array.isArray(list) || list.length >= 1000) throw new Error('invalid or oversized template directory');
    for (const e of list) {
      const path = `${dir}/${e.name}`;
      if (!validTemplatePath(path, kind)) continue;
      await add(path, e);
    }
  }
  if (kind === 'pr') for (const dir of ['.github/', 'docs/', '']) for (const name of ['pull_request_template.md', 'PULL_REQUEST_TEMPLATE.md']) await add(dir + name);
  if (kind === 'issue') result.warnings.push('Repository-local templates only. config.yml contact links, blank-issue policy, legacy single issue templates and organization defaults are not applied.');
  if (kind === 'pr') result.warnings.push('Repository-local Markdown PR templates only; organization defaults are not applied.');
  return result;
}

let discoveryInFlight = 0;
export async function catalog(repo: string, kind: TemplateKind, read: TemplateReader = templateRead): Promise<TemplateCatalog> {
  if (discoveryInFlight >= 4) throw new Error('busy loading repository templates; retry later');
  discoveryInFlight++;
  const started = Date.now();
  try { return await loadCatalog(repo, kind, (path) => { if (Date.now() - started > 90_000) throw new Error('repository template discovery timed out'); return read(path); }); }
  finally { discoveryInFlight--; }
}

export function stateFor(definition: RepositoryTemplate, commit: string, raw: unknown = {}): TemplateState {
  const answers = normalizeAnswers(definition, raw);
  const errors = templateErrors(definition, answers);
  if (renderTemplateBody(definition, answers).length > 65536) errors.push('rendered template body exceeds 64 KiB');
  return { definition: structuredClone(definition), commit, answers, errors, revision: hash({ definition, commit, answers }) };
}

export async function prepare(type: string, repo: string, raw: any, read: TemplateReader = templateRead, requireComplete = true): Promise<TemplateState> {
  const kind = templateKind(type), selection = validateSelection(raw, kind);
  const list = await catalog(repo, kind, read);
  const definition = list.templates.find((t) => t.path === selection.path);
  if (!definition || definition.revision !== selection.revision) throw new Error('repository template changed or disappeared; list templates and select its current revision');
  const state = stateFor(definition, list.commit, selection.answers);
  if (definition.errors.length || (requireComplete && state.errors.length)) throw new Error(`template needs attention: ${state.errors.join('; ')}`);
  return state;
}

/** Explicit selection replaces the body; defaults only fill missing title and metadata. */
export function apply(state: TemplateState, fields: Record<string, any>, type: string) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('fields must be an object');
  const out = structuredClone(fields), t = state.definition;
  out.body = renderTemplateBody(t, state.answers);
  if (out.title === undefined || out.title === '') out.title = t.title;
  const label = type === 'pr.create' ? 'labels' : 'label', assignee = type === 'pr.create' ? 'assignees' : 'assignee';
  if (out[label] === undefined || out[label]?.length === 0) out[label] = t.labels;
  if (out[assignee] === undefined || out[assignee]?.length === 0) out[assignee] = t.assignees;
  return out;
}

export function updateDraft(r: GateRequest, body: any): void {
  if (!r.template) { if (body?.templateAnswers !== undefined) throw new Error('request has no selected template'); return; }
  const next = stateFor(r.template.definition, r.template.commit, body?.templateAnswers ?? r.template.answers);
  if (r.template.stale !== undefined) next.stale = r.template.stale;
  r.template = next;
  if (next.definition.form) body.draft = { ...body.draft, body: renderTemplateBody(next.definition, next.answers) };
}

export async function refresh(r: GateRequest, read?: TemplateReader): Promise<void> {
  if (!r.template) return;
  const list = await catalog(r.repo, templateKind(r.type), read);
  r.template.stale = !list.templates.some((t) => t.path === r.template!.definition.path && t.revision === r.template!.definition.revision);
}

export async function ensureCurrent(r: GateRequest, read?: TemplateReader): Promise<void> {
  if (!r.template) return;
  const t = r.template, fields = r.operation?.draft ?? r.draft;
  const errors = templateErrors(t.definition, normalizeAnswers(t.definition, t.answers));
  if (errors.length) throw new Error(`template needs attention: ${errors.join('; ')}`);
  if (t.definition.form && fields.body !== renderTemplateBody(t.definition, t.answers)) throw new Error('template answers do not match the reviewed body; save and review again');
  const list = await catalog(r.repo, templateKind(r.type), read);
  if (!list.templates.some((d) => d.path === t.definition.path && d.revision === t.definition.revision)) throw new StaleStateError('repository template changed or disappeared; explicitly reload the template and review the new payload');
}

export function approvalGuard(r: GateRequest, body: any): void {
  if (r.template && (body?.templateRevision !== r.template.revision || !isDeepStrictEqual(body?.draft, r.operation?.draft ?? r.draft))) throw new Error('template or draft changed; save and review the rendered payload again');
}
