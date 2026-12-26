import { registerScreen } from './screen.js';
import { nameDisplay, isolatedText } from './names.js';
// GitHub Projects approval panels, modeled on the issue sidebar "Projects" section.
// Every value from the request or GitHub (project titles, field and option names, item
// titles) is rendered with textContent, option text or input.value, never as HTML.
// Edits go into the draft through onChange; the app saves them and reloads the snapshot.

const PROJECT_VALUE_KEYS = ['text', 'number', 'date', 'single-select', 'iteration'];
const PROJECT_TYPE_LABEL = { TEXT: 'Text', NUMBER: 'Number', DATE: 'Date', SINGLE_SELECT: 'Single select', ITERATION: 'Iteration' };

const withoutEmpty = (draft, key) => { if (Array.isArray(draft[key]) && !draft[key].length) delete draft[key]; };

/**
 * Projects picker for issue.create (draft.project) and issue.edit (draft['add-project'] and
 * draft['remove-project']). Returns { element, setMeta(meta) }; meta comes from GET /api/project-meta.
 */
export function projectsPicker(req, { h }, draft, { readOnly, onChange }) {
  const snapshot = req.operation?.snapshot?.project ?? {};
  const editing = req.type === 'issue.edit';
  const items = (snapshot.display?.items ?? []);
  const current = new Map(items.map((item) => [item.projectTitle, item]));
  const list = h('div', { class: 'gg-project-picker-list' });
  const warnings = h('div');
  let meta = null, metaError = null, loading = true;

  const isSelected = (title) => editing
    ? (current.has(title) && !(draft['remove-project'] ?? []).includes(title)) || (draft['add-project'] ?? []).includes(title)
    : (draft.project ?? []).includes(title);

  const toggle = (title, checked) => {
    if (readOnly) return;
    if (!editing) {
      const list = [...(draft.project ?? []).filter((t) => t !== title), ...(checked ? [title] : [])];
      if (list.length) draft.project = list; else delete draft.project;
    } else {
      const member = current.has(title);
      const add = (draft['add-project'] ?? []).filter((t) => t !== title), remove = (draft['remove-project'] ?? []).filter((t) => t !== title);
      if (checked && !member) add.push(title);
      if (!checked && member) remove.push(title);
      draft['add-project'] = add; draft['remove-project'] = remove;
      withoutEmpty(draft, 'add-project'); withoutEmpty(draft, 'remove-project');
    }
    onChange();
    render();
  };

  // Nothing changes on GitHub until approval; a checkbox only edits the request.
  const hint = h('p', { class: 'f6 color-fg-muted mb-2', hidden: req.status !== 'pending', text: editing ? 'Check projects to add this issue to, uncheck to remove it. Nothing changes on GitHub until you approve.' : 'Check the projects to add the new issue to. It is added after it is created, when you approve.' });
  const pendingHint = req.status === 'pending';
  const titles = () => {
    const open = (meta?.projects ?? []).map((p) => p.title);
    const extra = editing ? [...current.keys()].filter((t) => !open.includes(t)) : [];
    // Titles requested for this edit but not in the open list (for example a closed project) stay visible.
    const requested = editing ? [...(draft['add-project'] ?? []), ...(draft['remove-project'] ?? [])] : (draft.project ?? []);
    return [...new Set([...open, ...extra, ...requested])];
  };

  function render() {
    warnings.replaceChildren(...(meta?.warnings ?? []).map((text) => h('p', { class: 'flash flash-warn f6 mb-2', text })));
    // An owner without projects answers "not found": that is not a problem to act on.
    if (metaError && /not found|\b404\b/i.test(String(metaError))) { hint.hidden = true; list.replaceChildren(h('p', { class: 'f6 color-fg-muted mb-0', text: `No projects found for ${meta?.owner ?? 'this owner'}.` })); return; }
    if (metaError) { list.replaceChildren(h('p', { class: 'flash flash-warn f6 mb-0', role: 'alert', text: `Projects could not be loaded: ${metaError}` })); return; }
    if (loading) { list.replaceChildren(h('p', { class: 'f6 color-fg-muted mb-0', role: 'status', text: 'Loading projects…' })); return; }
    const all = titles();
    if (!all.length) { hint.hidden = true; list.replaceChildren(h('p', { class: 'f6 color-fg-muted mb-0', text: `No open projects for ${meta?.owner ?? 'this owner'}.` })); return; }
    hint.hidden = !pendingHint;
    list.replaceChildren(...all.map((title, index) => {
      const id = `project-pick-${index}`, item = current.get(title), open = (meta?.projects ?? []).find((p) => p.title === title);
      const box = h('input', { type: 'checkbox', id, checked: isSelected(title), disabled: readOnly, onchange: () => toggle(title, box.checked) });
      return h('div', { class: 'gg-project-picker-row d-flex flex-items-start mb-2', 'data-project-title': title },
        box,
        h('label', { for: id, class: 'ml-2 min-width-0' },
          h('span', { class: 'text-bold' }, nameDisplay(h).name(title, { free: true })),
          open ? h('span', { class: 'color-fg-muted ml-2', text: `#${open.number}` }) : null,
          meta?.owner ? h('span', { class: 'f6 color-fg-muted d-block', text: meta.owner }) : null,
          item?.isArchived ? h('span', { class: 'Label ml-2', text: 'Archived' }) : null,
          !open && !item ? h('span', { class: 'Label Label--attention ml-2', text: 'Not open' }) : null));
    }));
  }

  const element = h('section', { class: 'gg-project-picker', 'aria-label': 'Projects' },
    hint, warnings, list);
  render();
  return {
    element,
    setMeta(value) {
      loading = false;
      if (value?.error) metaError = value.error; else meta = value ?? null;
      render();
    },
  };
}

/**
 * The iteration's phase on `today` (YYYY-MM-DD, UTC): it runs from startDate for `duration` days. Mirrors
 * iterationPhase in src/shared/project-read.ts (a test checks they agree); null when unreadable.
 */
export function iterationPhase(startDate, duration, today) {
  if (typeof startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !Number.isSafeInteger(duration) || Number(duration) < 0) return null;
  const start = Date.parse(`${startDate}T00:00:00Z`);
  if (Number.isNaN(start)) return null;
  const endTime = start + Number(duration) * 86400000;
  if (!Number.isFinite(endTime) || Math.abs(endTime) > 8.64e15) return null;
  const end = new Date(endTime).toISOString().slice(0, 10);
  return today < startDate ? 'upcoming' : today < end ? 'current' : 'completed';
}

/**
 * Iteration choices grouped as on GitHub: current, upcoming, completed. `completed` is GitHub's own flag
 * (completedIterations); the others are split by iterationPhase. Unreadable dates or durations are current.
 */
export function iterationGroups(iterations, today = new Date().toISOString().slice(0, 10)) {
  const groups = { Current: [], Upcoming: [], Completed: [] };
  const names = { current: 'Current', upcoming: 'Upcoming', completed: 'Completed' };
  for (const i of iterations ?? []) groups[i.completed === true ? 'Completed' : names[iterationPhase(i.startDate, i.duration, today) ?? 'current']].push(i);
  return Object.entries(groups).filter(([, list]) => list.length);
}

/** Text of a stored or drafted project value. */
export function projectValueText(value) {
  if (value == null) return 'None';
  switch (value.kind) {
    case 'text': return value.text;
    case 'number': return String(value.number);
    case 'date': return value.date;
    case 'single-select': return value.name;
    case 'iteration': return value.title;
    case 'clear': return 'Cleared';
    default: return 'None';
  }
}

/** The value the draft proposes, shown before/after the current value. */
function draftValueText(draft, options) {
  if (draft.clear === true) return 'Cleared';
  if (draft['single-select'] !== undefined) return draft['single-select'];
  if (draft.iteration !== undefined) return draft.iteration;
  for (const key of ['text', 'number', 'date']) if (draft[key] !== undefined) return String(draft[key]);
  return 'No change';
}

/** Panel for project.item-add, project.item-edit, project.item-archive and project.item-delete. */
export function projectItemPanel(req, { h, revealHidden, link }, draft, { readOnly, onChange, rerender }) {
  if (!req.type.startsWith('project.item-')) return null;
  const project = req.operation?.snapshot?.project ?? {};
  const issue = req.operation?.snapshot?.issue ?? {};
  const { name } = nameDisplay(h);
  // A failed read (for example "field not found") keeps the project's real title in display.project for the human.
  // Titles are free text: isolated with hidden characters as markers (link() takes display nodes).
  const ref = project.project ?? project.display?.project ?? null;
  const projectTitle = ref?.title != null ? name(ref.title, { free: true }) : name(`Project ${draft.project}`, { free: true });
  const projectLink = ref?.url ? link(ref.url, projectTitle) : h('span', null, projectTitle);
  const issueLine = h('p', { class: 'mb-1' }, issue.html_url ? link(issue.html_url, [`#${issue.number}: `, name(issue.title, { free: true })]) : h('span', { text: `#${req.operation?.target ?? ''}` }),
    issue.state ? h('span', { class: 'Label ml-2', text: issue.state }) : null);
  const head = h('div', { class: 'mb-3' }, h('p', { class: 'mb-1' }, 'Project: ', projectLink, ref?.number != null ? h('span', { class: 'color-fg-muted ml-2', text: `#${ref.number}` }) : null,
    ref?.closed ? h('span', { class: 'Label Label--attention ml-2', text: 'Closed' }) : null, project.owner?.type ? h('span', { class: 'f6 color-fg-muted ml-2', text: `${project.owner.type === 'User' ? 'User' : 'Organization'} project` }) : null), issueLine);
  const note = (text, cls = 'f6 color-fg-muted') => h('p', { class: cls, text });
  const body = [head];

  if (req.type === 'project.item-add') {
    body.push(note('Adds this issue or pull request to the project. This request sets no field values; a workflow of the project can set some, such as Status, when an item is added.'));
  } else if (req.type === 'project.item-delete') {
    body.push(h('div', { class: 'flash flash-error mb-2', role: 'alert', text: 'Removes the item and its field values from the project. Re-adding does not restore field values.' }));
  } else if (req.type === 'project.item-archive') {
    const restore = draft.undo === true;
    body.push(h('label', { class: 'form-checkbox mt-0' }, h('input', { type: 'checkbox', id: 'project-item-undo', checked: restore, disabled: readOnly,
      onchange: (e) => { if (readOnly) return; if (e.target.checked) draft.undo = true; else delete draft.undo; onChange(); rerender?.(); } }), ' Restore item instead of archiving it'),
    note(restore ? 'Restore item: the item becomes visible in the project again.' : 'Archive item: the item is hidden from the project view. It stays in the project.'));
  } else if (req.type === 'project.item-edit') {
    body.push(fieldEditor(req, { h, revealHidden }, draft, { readOnly, onChange, rerender }));
  }
  return h('section', { class: 'Box mb-3 min-width-0', 'data-project-item': req.type }, h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'Project item' })),
    h('div', { class: 'Box-body' }, ...body));
}

function fieldEditor(req, { h, revealHidden }, draft, { readOnly, onChange, rerender }) {
  const project = req.operation?.snapshot?.project ?? {};
  const fields = project.display?.fields ?? [];
  const field = fields.find((f) => f.name === draft.field);
  const setValue = (key, value) => {
    if (readOnly) return;
    for (const k of PROJECT_VALUE_KEYS) delete draft[k];
    delete draft.clear;
    if (value !== undefined) draft[key] = value;
    onChange();
    rerender?.();
  };
  const select = h('select', { id: 'project-item-field', class: 'form-select', disabled: readOnly, 'aria-label': 'Field',
    onchange: () => { if (readOnly) return; draft.field = select.value || undefined; if (draft.field === undefined) delete draft.field; for (const k of PROJECT_VALUE_KEYS) delete draft[k]; delete draft.clear; onChange(); rerender?.(); } },
    h('option', { value: '', text: 'Choose a field', selected: !field }),
    ...fields.map((f) => h('option', { value: f.name, text: `${isolatedText(f.name, { free: true })} (${PROJECT_TYPE_LABEL[f.dataType] ?? f.dataType})`, selected: field?.name === f.name })));
  const current = project.current ?? null;
  const cleared = draft.clear === true;
  const clear = h('input', { type: 'checkbox', id: 'project-item-clear', checked: cleared, disabled: readOnly || !field,
    onchange: () => { if (readOnly) return; if (clear.checked) { for (const k of PROJECT_VALUE_KEYS) delete draft[k]; draft.clear = true; } else delete draft.clear; onChange(); rerender?.(); } });
  const controls = [];
  const disabled = readOnly || !field || cleared;
  if (field) {
    const label = (text) => h('label', { class: 'gg-project-value-label d-block mt-2 mb-1', text });
    if (field.dataType === 'TEXT') {
      const input = h('input', { id: 'project-item-value', type: 'text', class: 'form-control width-full', value: draft.text ?? '', disabled, maxlength: '1024', 'aria-label': 'Text value',
        oninput: () => { if (input.value === '') { delete draft.text; onChange(); return; } draft.text = input.value; onChange(); } });
      controls.push(label('Text'), input);
    } else if (field.dataType === 'NUMBER') {
      const input = h('input', { id: 'project-item-value', type: 'text', inputmode: 'decimal', class: 'form-control', value: draft.number ?? '', disabled, 'aria-label': 'Number value',
        oninput: () => { if (input.value === '') { delete draft.number; onChange(); return; } draft.number = input.value; onChange(); } });
      controls.push(label('Number'), input);
    } else if (field.dataType === 'DATE') {
      const input = h('input', { id: 'project-item-value', type: 'date', class: 'form-control', value: draft.date ?? '', disabled, 'aria-label': 'Date value',
        oninput: () => { if (input.value === '') { delete draft.date; onChange(); return; } draft.date = input.value; onChange(); } });
      controls.push(label('Date'), input);
    } else if (field.dataType === 'SINGLE_SELECT') {
      const input = h('select', { id: 'project-item-value', class: 'form-select', disabled, 'aria-label': 'Option',
        onchange: () => setValue('single-select', input.value === '' ? undefined : input.value) },
        h('option', { value: '', text: 'No option', selected: draft['single-select'] === undefined }),
        ...field.options.map((o) => h('option', { value: o.name, text: isolatedText(o.name, { free: true }), selected: draft['single-select'] === o.name })));
      controls.push(label('Option'), input);
    } else if (field.dataType === 'ITERATION') {
      const input = h('select', { id: 'project-item-value', class: 'form-select', disabled, 'aria-label': 'Iteration',
        onchange: () => setValue('iteration', input.value === '' ? undefined : input.value) },
        h('option', { value: '', text: 'No iteration', selected: draft.iteration === undefined }),
        ...iterationGroups(field.iterations).map(([group, list]) => h('optgroup', { label: group },
          ...list.map((i) => h('option', { value: i.title, text: `${isolatedText(i.title, { free: true })} (${i.startDate}, ${i.duration} days)`, selected: draft.iteration === i.title })))));
      controls.push(label('Iteration'), input);
    }
    controls.push(h('div', { class: 'form-checkbox mt-2 mb-0' }, h('label', { for: 'project-item-clear' }, clear, ' Clear value')));
  }
  const note = (text) => h('p', { class: 'f6 color-fg-muted mt-2 mb-0', text });
  const warn = (text) => h('p', { class: 'flash flash-warn f6 mt-2 mb-0', 'data-project-missing': '', text });
  const proposed = cleared ? 'Cleared' : draftValueText(draft);
  // The requested field or option may not exist: name it and list the real choices so the human can pick one.
  const shown = (x) => `"${isolatedText(x, { free: true })}"`;
  const names = (list) => list.map(shown).join(', ');
  const missingField = !field && typeof draft.field === 'string' && draft.field !== ''
    ? warn(`This project has no settable field ${shown(draft.field)}.${fields.length ? ` Its settable fields are ${names(fields.map((f) => f.name))}.` : ''}`) : null;
  const missingOption = field?.dataType === 'SINGLE_SELECT' && draft['single-select'] !== undefined && !field.options.some((o) => o.name === draft['single-select'])
    ? warn(`Field ${isolatedText(field.name, { free: true })} has no option ${shown(draft['single-select'])}.${field.options.length ? ` Its options are ${names(field.options.map((o) => o.name))}.` : ''}`)
    : field?.dataType === 'ITERATION' && draft.iteration !== undefined && !field.iterations.some((i) => i.title === draft.iteration)
      ? warn(`Field ${isolatedText(field.name, { free: true })} has no iteration ${shown(draft.iteration)}.${field.iterations.length ? ` Its iterations are ${names(field.iterations.map((i) => i.title))}.` : ''}`) : null;
  return h('div', { class: 'gg-project-item-editor' },
    h('label', { for: 'project-item-field', class: 'gg-repo-create-label', text: 'Field' }), select,
    !field ? note(fields.length ? 'Choose a field to edit.' : 'This project has no fields that gh-gate can set.') : null,
    missingField, missingOption,
    ...controls,
    field ? h('p', { class: 'f6 mt-2 mb-0', 'data-project-change': '' },
      ...(proposed === projectValueText(current)
        ? [h('span', { class: 'color-fg-muted', text: 'Stays ' }), h('span', null, nameDisplay(h).name(projectValueText(current), { free: true })), h('span', { class: 'color-fg-muted', text: ': no change' })]
        : [h('span', { class: 'color-fg-muted', text: 'From ' }), h('span', null, nameDisplay(h).name(projectValueText(current), { free: true })),
          h('span', { class: 'color-fg-muted', text: ' to ' }), h('span', { class: 'text-bold' }, nameDisplay(h).name(proposed, { free: true }))])) : null);
}

// The issue or pull request the project item belongs to, in the identity line (rule 1).
registerScreen(['project.item-add', 'project.item-edit', 'project.item-archive', 'project.item-delete'], { identity: (req) => {
  const content = req.operation?.snapshot?.project?.content;
  return content?.number ? { object: `${content.type === 'PullRequest' ? 'pull request' : 'issue'} #${content.number}` } : {};
} });
