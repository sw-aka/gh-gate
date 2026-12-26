/** Repository templates are opt-in. Only daemon-fetched definitions are trusted. */
export type TemplateKind = 'issue' | 'pr';
export type TemplateAnswers = Record<string, string | string[]>;
export interface TemplateField {
  id: string;
  type: 'input' | 'textarea' | 'dropdown' | 'checkboxes' | 'markdown';
  label: string;
  description: string;
  placeholder: string;
  value: string;
  required: boolean;
  minLength: number;
  multiple: boolean;
  options: { label: string; required: boolean }[];
  defaults: string[];
  render?: string;
}
export interface RepositoryTemplate {
  path: string;
  sha: string;
  revision: string;
  name: string;
  description: string;
  title: string;
  body: string;
  labels: string[];
  assignees: string[];
  fields: TemplateField[];
  errors: string[];
  form: boolean;
}
export interface TemplateCatalog {
  repo: string;
  kind: TemplateKind;
  commit: string;
  templates: RepositoryTemplate[];
  warnings: string[];
}
export interface TemplateSelection { path: string; revision: string; answers?: TemplateAnswers }
export interface TemplateState {
  definition: RepositoryTemplate;
  commit: string;
  answers: TemplateAnswers;
  /** Includes the definition and answers; approval must match this exact saved revision. */
  revision: string;
  errors: string[];
  /** Refresh reports changes, but never replaces the reviewed definition or payload. */
  stale?: boolean;
}

export function templateKind(type: string): TemplateKind {
  if (type === 'issue.create') return 'issue';
  if (type === 'pr.create') return 'pr';
  throw new Error('templates are only supported for issue create and pr create');
}

/** Check the route before even listing a repository; URL/path input never selects a route. */
export function validTemplatePath(path: unknown, kind: TemplateKind): path is string {
  if (typeof path !== 'string' || path.length > 220 || /[^A-Za-z0-9_./-]/.test(path) || path.split('/').some((p) => !p || p === '.' || p === '..')) return false;
  if (kind === 'issue') return /^\.github\/ISSUE_TEMPLATE\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(md|ya?ml)$/i.test(path) && !/\/config\.ya?ml$/i.test(path);
  return /^(?:(?:\.github|docs)\/)?pull_request_template\.md$/i.test(path) || /^(?:(?:\.github|docs)\/)?PULL_REQUEST_TEMPLATE\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.md$/i.test(path);
}

export function validateSelection(raw: any, kind: TemplateKind): TemplateSelection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((k) => !['path', 'revision', 'answers'].includes(k)) || !validTemplatePath(raw.path, kind) || typeof raw.revision !== 'string' || !/^[a-f0-9]{64}$/.test(raw.revision)) throw new Error('invalid template selection; list repository templates and use their path and revision');
  return { path: raw.path, revision: raw.revision, answers: raw.answers };
}

export function normalizeAnswers(t: RepositoryTemplate, raw: unknown = {}): TemplateAnswers {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 50 || JSON.stringify(raw).length > 65536) throw new Error('template answers must be an object of at most 64 KiB');
  const src = raw as Record<string, unknown>, answers: TemplateAnswers = {};
  let size = 2; // JSON braces; include escaped values, field IDs, colons and commas below.
  for (const key of Object.keys(src)) if (!t.fields.some((f) => f.id === key && f.type !== 'markdown')) throw new Error(`unknown template field: ${key.slice(0, 80)}`);
  for (const f of t.fields) {
    if (f.type === 'markdown') continue;
    const list = f.type === 'checkboxes' || (f.type === 'dropdown' && f.multiple);
    const v = Object.hasOwn(src, f.id) ? src[f.id] : list ? f.defaults : f.type === 'dropdown' ? f.defaults[0] ?? '' : f.value;
    if (list) {
      if (!Array.isArray(v) || v.length > 50 || v.some((x) => typeof x !== 'string' || !f.options.some((o) => o.label === x)) || new Set(v).size !== v.length) throw new Error(`invalid choices for ${f.label}`);
      answers[f.id] = [...v];
    } else {
      if (typeof v !== 'string' || v.length > 32768 || /\0/.test(v) || (f.type === 'input' && /[\r\n]/.test(v)) || (f.type === 'dropdown' && v !== '' && !f.options.some((o) => o.label === v))) throw new Error(`invalid answer for ${f.label}`);
      answers[f.id] = v;
    }
    // Check defaults as they are inserted so expansion stays bounded, too.
    size += JSON.stringify(f.id).length + 1 + JSON.stringify(answers[f.id]).length + (size > 2 ? 1 : 0);
    if (size > 65536) throw new Error('template answers must be an object of at most 64 KiB');
  }
  return answers;
}

export function templateErrors(t: RepositoryTemplate, answers: TemplateAnswers): string[] {
  const errors = [...t.errors];
  for (const f of t.fields) {
    if (f.type === 'markdown') continue;
    const v = answers[f.id], filled = Array.isArray(v) ? v.length > 0 : Boolean(v?.trim());
    if (f.required && !filled) errors.push(`${f.label} is required`);
    if (f.minLength && typeof v === 'string' && v.trim().length < f.minLength) errors.push(`${f.label} needs at least ${f.minLength} characters`);
    if (f.type === 'checkboxes') for (const o of f.options) if (o.required && !(Array.isArray(v) && v.includes(o.label))) errors.push(`${f.label}: ${o.label} must be checked`);
  }
  return errors;
}

export function renderTemplateBody(t: RepositoryTemplate, answers: TemplateAnswers): string {
  if (!t.form) return t.body;
  return t.fields.filter((f) => f.type !== 'markdown').map((f) => {
    const v = answers[f.id] ?? '';
    let text = Array.isArray(v) ? v.join(', ') : v;
    if (f.type === 'checkboxes') text = f.options.map((o) => `- [${Array.isArray(v) && v.includes(o.label) ? 'x' : ' '}] ${o.label}`).join('\n');
    if (f.render) {
      const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
      text = `${fence}${f.render}\n${text}\n${fence}`;
    }
    return `### ${f.label}\n\n${text || '_No response_'}`;
  }).join('\n\n');
}
