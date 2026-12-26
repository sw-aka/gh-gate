import { nameDisplay, isolatedText, markedText } from './names.js';
// Repository text always enters the DOM as text or through the app's sanitized renderer.
export function renderTemplateBody(t, answers) {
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

const STALE_TEMPLATE = 'The repository template changed or disappeared. Load repository templates and explicitly choose a current template before approving.';
/** The reason beside a disabled Approve: the stale-template sentence is already shown at the template picker, so it points there. */
export function templateApproveReason(text) {
  return text === STALE_TEMPLATE ? 'Choose a current repository template first (see above).' : text;
}

export function templateFeedback(state, answers) {
  if (!state) return [];
  const errors = [...state.definition.errors];
  if (JSON.stringify(answers).length > 65536) errors.push('template answers must be an object of at most 64 KiB');
  if (state.stale) errors.push(STALE_TEMPLATE);
  for (const f of state.definition.fields) {
    if (f.type === 'markdown') continue;
    const v = answers[f.id], filled = Array.isArray(v) ? v.length > 0 : Boolean(v?.trim());
    if (f.required && !filled) errors.push(`${f.label} is required`);
    if (f.minLength && typeof v === 'string' && v.trim().length < f.minLength) errors.push(`${f.label} needs at least ${f.minLength} characters`);
    if (f.type === 'checkboxes') for (const o of f.options) if (o.required && !(Array.isArray(v) && v.includes(o.label))) errors.push(`${f.label}: ${o.label} must be checked`);
  }
  if (state.definition.form && renderTemplateBody(state.definition, answers).length > 65536) errors.push('rendered template body exceeds 64 KiB');
  return errors;
}

export function compatibleTemplateAnswers(definition, previous, answers) {
  const out = {};
  for (const f of definition.fields) {
    if (f.type === 'markdown' || previous?.fields.find((old) => old.id === f.id)?.type !== f.type || !Object.hasOwn(answers, f.id)) continue;
    const v = answers[f.id];
    if (f.type === 'input' || f.type === 'textarea') { if (typeof v === 'string') out[f.id] = v; }
    else if (f.type === 'checkboxes' || f.multiple) { if (Array.isArray(v)) out[f.id] = v.filter((label) => f.options.some((o) => o.label === label)); }
    else if (typeof v === 'string' && f.options.some((o) => o.label === v)) out[f.id] = v;
  }
  return out;
}

export function templateEditor({ h, req, api, renderMarkdown, answers, readOnly, busy, dirty, onChange, onSelect }) {
  if (!['issue.create', 'pr.create'].includes(req.type)) return null;
  const state = req.template, t = state?.definition;
  if (!t && readOnly) return null;
  const root = h('section', { class: 'Box mb-3 gg-template', 'aria-label': 'Repository template' });
  const content = h('div', { class: 'Box-body' });
  const { name, revealHidden } = nameDisplay(h);
  if (t) root.append(h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'Repository template' })));
  root.append(content);
  function rich(text) {
    const el = h('div', { class: 'markdown-body f6 mb-2' }, h('p', { text }));
    renderMarkdown(text, req.repo).then((frag) => el.replaceChildren(frag)).catch(() => {});
    return el;
  }
  if (t) {
    content.append(h('strong', null, name(t.name, { free: true })));
    if (t.description) content.append(rich(t.description));
    const feedback = h('ul', { class: 'flash flash-error mb-3', role: 'alert', 'aria-label': 'Template required fields' });
    const showErrors = () => { const errors = templateFeedback(state, answers); feedback.hidden = !errors.length; feedback.replaceChildren(...errors.map((text) => h('li', { class: 'ml-3' }, revealHidden(text)))); };
    content.append(feedback); showErrors();
    for (const f of t.fields) {
      if (f.type === 'markdown') { content.append(rich(f.value)); continue; }
      const id = `template-${f.id}`, value = answers[f.id];
      const row = h('div', { class: 'form-group mt-3' });
      row.append(h('label', { class: 'text-bold d-block mb-1', for: id }, name(f.label, { free: true }), f.required ? ' *' : ''));
      if (f.description) row.append(rich(f.description));
      const change = (v) => { answers[f.id] = v; showErrors(); onChange(structuredClone(answers), t.form ? renderTemplateBody(t, answers) : undefined); };
      const attrs = { id, 'aria-label': f.label, 'aria-required': String(f.required), disabled: readOnly || busy, class: 'form-control width-full', placeholder: f.placeholder, maxLength: '32768' };
      let control;
      if (f.type === 'input') control = h('input', { ...attrs, type: 'text', value: value ?? '', oninput: (e) => change(e.target.value) });
      if (f.type === 'textarea') control = h('textarea', { ...attrs, rows: '5', value: value ?? '', oninput: (e) => change(e.target.value) });
      if (f.type === 'dropdown') {
        control = h('select', { ...attrs, class: 'form-select width-full', multiple: f.multiple, onchange: (e) => change(f.multiple ? [...e.target.selectedOptions].map((o) => o.value) : e.target.value) },
          f.multiple ? null : h('option', { value: '', text: 'Choose an option', selected: !value }),
          ...f.options.map((o) => h('option', { value: o.label, text: isolatedText(o.label, { free: true }), selected: Array.isArray(value) ? value.includes(o.label) : value === o.label })));
      }
      if (f.type === 'checkboxes') {
        control = h('fieldset', { id, class: 'border-0', 'aria-label': f.label }, ...f.options.map((o) => {
          const input = h('input', { type: 'checkbox', disabled: readOnly || busy, checked: Array.isArray(value) && value.includes(o.label), 'aria-label': markedText(`${f.label}: ${o.label}`), onchange: (e) => {
            const chosen = new Set(answers[f.id] ?? []); if (e.target.checked) chosen.add(o.label); else chosen.delete(o.label);
            change(f.options.filter((x) => chosen.has(x.label)).map((x) => x.label));
          } });
          return h('label', { class: 'd-block mb-2' }, input, ' ', h('span', null, name(o.label, { free: true }), o.required ? ' (required)' : ''));
        }));
      }
      row.append(control); content.append(row);
    }
    if (t.form) content.append(h('p', { class: 'f6 color-fg-muted mt-3', text: 'The description below is built from these answers.' }));
  }
  if (!readOnly) {
    const list = h('div');
    const load = h('button', { class: 'btn btn-sm', type: 'button', disabled: busy || dirty, onclick: async () => {
      load.disabled = true; list.replaceChildren(h('p', { class: 'f6 mt-2', text: 'Loading repository templates…' }));
      try {
        const catalog = await api('GET', `/api/requests/${req.id}/templates`);
        const select = h('select', { class: 'form-select width-full mb-2', 'aria-label': 'Choose repository template' }, ...catalog.templates.map((t) => h('option', { value: t.path, text: `${isolatedText(t.name, { free: true })} (${isolatedText(t.path)})${t.errors.length ? ' — unsupported' : ''}`, disabled: t.errors.length > 0, selected: t.path === state?.definition.path })));
        const apply = h('button', { class: 'btn btn-sm', type: 'button', disabled: !catalog.templates.some((t) => !t.errors.length), onclick: () => {
          const selected = catalog.templates.find((t) => t.path === select.value);
          if (selected && !selected.errors.length) onSelect({ path: selected.path, revision: selected.revision, answers: selected.path === state?.definition.path ? compatibleTemplateAnswers(selected, state.definition, answers) : {} });
        } }, 'Use selected template');
        list.replaceChildren(h('p', { class: 'f6 color-fg-muted mt-2 mb-2', text: 'Using a template replaces the description. Save other edits first.' }), ...catalog.warnings.map((text) => h('p', { class: 'f6 color-fg-muted', text })),
          ...catalog.templates.filter((t) => t.errors.length).map((t) => h('p', { class: 'flash flash-warn f6' }, name(t.path), ': ', revealHidden(t.errors.join('; ')))),
          catalog.templates.length ? select : h('p', { text: 'No repository templates found.' }), catalog.templates.length ? apply : h('span'));
      } catch (e) { list.replaceChildren(h('p', { class: 'color-fg-danger', role: 'alert', text: e.message })); }
      finally { load.disabled = false; }
    } }, 'Load repository templates');
    if (dirty) load.title = 'Save your edits first.';
    content.append(t ? h('div', { class: 'mt-3' }, load) : h('div', { class: 'd-flex flex-items-center flex-wrap' }, h('h2', { class: 'f5 mr-2 mb-0', text: 'Repository template' }), h('span', { class: 'flex-auto f6 color-fg-muted mr-2', text: 'No template selected.' }), load), list);
  }
  if (t) content.append(h('details', { class: 'f6 color-fg-muted mt-3' }, h('summary', { text: 'Technical details' }),
    h('p', { class: 'mt-2 mb-0' }, name(t.path), ` · blob ${t.sha.slice(0, 12)} · commit ${state.commit.slice(0, 12)}`)));
  return root;
}
