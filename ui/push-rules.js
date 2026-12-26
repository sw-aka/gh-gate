// Push rules in plain words, and the editor of one repository's automatic approval rules, used by
// the settings page and by the rule change request page. Fields are explained in
// src/shared/push-grants.ts. Branch names may come from an agent: they are inserted as text nodes
// with hidden characters marked.
import { nameDisplay, isolatedText, NAME_HIDDEN_RE } from './names.js';
import { rulesForceOutsidePush, rulesRuleKey } from './rules-diff.js';

const PUSH_RULE_LIMITS = { perRepository: 20, patternsPerList: 50, patternLength: 200 };
const pushRuleForceSelector = (rule) => rule.force.mode === 'same' ? rule.branches : rule.force.mode === 'custom' ? rule.force.branches : null;

function pushRuleList(h, items, last) {
  const { name } = nameDisplay(h);
  return items.flatMap((item, i) => [i ? (i === items.length - 1 ? ` ${last} ` : ', ') : '', ...(typeof item === 'string' ? name(item) : item.words)]);
}
function pushRuleExcept(h, selector) {
  const items = [...selector.exclude, ...(selector.excludeDefault ? [{ words: ['the default branch'] }] : [])];
  return items.length ? [', except ', ...pushRuleList(h, items, 'and')] : [];
}

/** The rule as one sentence (DOM nodes and strings). */
export function pushRuleSentence(h, rule, now = Date.now()) {
  const kind = rule.create && rule.update ? 'new and existing' : rule.create ? 'new' : 'existing';
  const out = [`Pushes to ${kind} branches`];
  out.push(...(rule.branches.all ? [', any name'] : [' named ', ...pushRuleList(h, rule.branches.include, 'or')]), ...pushRuleExcept(h, rule.branches));
  if (rule.force.mode !== 'off' && !rule.update) out.push('; no force pushes (they need existing branches)');
  else if (rule.force.mode === 'off') out.push('; no force pushes');
  else if (rule.force.mode === 'same') out.push('; force pushes allowed');
  else out.push('; force pushes only to ', ...(rule.force.branches.all ? ['any of these branches'] : ['branches named ', ...pushRuleList(h, rule.force.branches.include, 'or')]), ...pushRuleExcept(h, rule.force.branches));
  if (rule.expiresAt === null) out.push('; until removed.');
  else {
    const at = new Date(rule.expiresAt);
    out.push(at.getTime() > now ? `; until ${at.toLocaleString()}.` : `; expired ${at.toLocaleString()}.`);
  }
  return out.filter((part) => part !== '');
}

/** A red sentence when a force push list writes out a branch name, which can then be the default branch. */
export function pushRuleWarning(rule) {
  const selector = rule.update ? pushRuleForceSelector(rule) : null;
  if (!selector) return null;
  const names = selector.include.filter((name) => !name.includes('*') && !selector.exclude.includes(name));
  if (!names.length) return null;
  const listed = names.map((name) => isolatedText(name)).join(', ');
  const guarded = rule.branches.excludeDefault || selector.excludeDefault;
  return `Warning: force pushes to ${listed} are allowed${guarded ? '' : ', even when it is the default branch'}. Commits on GitHub can be lost.`;
}

const pushRuleForceError = (rule) => rulesForceOutsidePush(rule.branches, rule.force, (name) => `"${isolatedText(name)}"`, rule.update);

/**
 * Why `rules` cannot be saved because of a force list, else ''. As in the daemon, a rule kept exactly
 * as `stored` has it is left alone.
 */
export function pushRulesForceBlocker(rules, stored = []) {
  const bad = rules.flatMap((rule, i) => pushRuleForceError(rule)
    && !stored.some((other) => other.id === rule.id && rulesRuleKey(other) === rulesRuleKey(rule)) ? [i + 1] : []);
  return bad.length ? `Fix the force push rules of push rule ${bad.join(' and ')}.` : '';
}

function pushRuleBody(h, rule) {
  const warning = pushRuleWarning(rule), outside = pushRuleForceError(rule);
  return [h('span', { class: 'gg-rule-sentence', 'data-push-rule-sentence': '' }, pushRuleSentence(h, rule)),
    warning ? h('span', { class: 'd-block f6 color-fg-danger mt-1', 'data-push-warning': '', text: warning }) : null,
    outside ? h('span', { class: 'd-block f6 color-fg-danger mt-1', 'data-force-error': '', text: `The force push rules do not fit this push rule: ${outside}.` }) : null];
}

/** Titles of request types from the catalog, else the type itself. */
export const ruleOperationTitle = (catalog, type) => catalog?.operations.find((operation) => operation.type === type)?.title ?? type;

/** What asks when a repository has no push rules: the stack rules push the branches of their stacks as well. */
export const noPushRules = (operations) => (operations.some((type) => type === 'stack.create' || type === 'stack.sync')
  ? 'No push rules: every push asks you, except the branches that a stack rule pushes.' : 'No push rules: every push asks you.');

/** One repository's rules, read only. */
export function rulesList(h, rules, catalog, empty = 'No automatic approvals. Every request asks you.') {
  const operations = rules?.operations ?? [], pushes = rules?.pushGrants ?? [];
  if (!operations.length && !pushes.length) return h('p', { class: 'color-fg-muted mb-0', text: empty });
  return h('ul', { class: 'gg-rule-list' },
    operations.map((type) => h('li', null, 'Runs without asking: ', h('strong', { text: ruleOperationTitle(catalog, type) }))),
    pushes.map((rule) => h('li', null, pushRuleBody(h, rule))));
}

// ---------------------------------------------------------------------------------------------
// The editor of one push rule.

const pushRuleLines = (value) => [...new Set(value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
function pushRuleBadPattern(value) {
  return value.length > PUSH_RULE_LIMITS.patternLength || NAME_HIDDEN_RE.test(value) || /[\s~^:?[\\]/.test(value)
    || /^[-/.]|[/.]$|\.\.|\/\/|@\{|\/\.|\.lock(\/|$)/.test(value) || value === '@';
}
function pushRulePatterns(value, what) {
  const list = pushRuleLines(value);
  const bad = list.find(pushRuleBadPattern);
  if (bad !== undefined) throw new Error(`"${isolatedText(bad.slice(0, 80))}" is not a branch name or pattern (${what}).`);
  if (list.length > PUSH_RULE_LIMITS.patternsPerList) throw new Error(`At most ${PUSH_RULE_LIMITS.patternsPerList} entries in one list (${what}).`);
  return list;
}

function pushRuleEditor(h, original, { title, submit, onDone, onCancel }) {
  const rule = original ?? { create: true, update: true, branches: { all: false, include: [], exclude: [], excludeDefault: true }, force: { mode: 'off' }, expiresAt: null };
  const forced = rule.force.mode === 'custom' ? rule.force.branches : { all: false, include: [], exclude: [], excludeDefault: false };
  const box = (name, label, checked) => {
    const input = h('input', { type: 'checkbox', name, checked });
    return { input, label: h('label', { class: 'gg-rule-choice' }, input, h('span', { text: label })) };
  };
  const radios = (name, choices, value) => choices.map(([key, label]) => h('label', { class: 'gg-rule-choice' },
    h('input', { type: 'radio', name, value: key, checked: key === value }), h('span', { text: label })));
  const area = (name, label, list) => {
    const input = h('textarea', { name, id: `push-rule-${name}`, class: 'form-control width-full gg-mono', rows: '3', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
    input.value = list.join('\n');
    return { input, block: h('div', { class: 'mb-2' }, h('label', { class: 'd-block text-bold f6 mb-1', for: input.id, text: label }), input) };
  };
  const create = box('create', 'New branches', rule.create), update = box('update', 'Existing branches', rule.update);
  const include = area('include', 'Branch names or patterns, one per line', rule.branches.include);
  const exclude = area('exclude', 'Except these names or patterns (optional)', rule.branches.exclude);
  const excludeDefault = box('excludeDefault', 'Except the default branch', rule.branches.excludeDefault);
  const forceInclude = area('forceInclude', 'Force push these names or patterns, one per line', forced.include);
  const forceExclude = area('forceExclude', 'But never force push these (optional)', forced.exclude);
  const forceExcludeDefault = box('forceExcludeDefault', 'Never force push the default branch', forced.excludeDefault);
  // Why the force list does not build on the push branches; the entries stay as typed.
  const outside = h('p', { id: 'push-rule-force-error', class: 'flash flash-error mb-2', role: 'status', hidden: true, 'data-force-error': '' });
  const blocked = h('p', { id: 'push-rule-force-blocked', class: 'f6 gg-approve-reason mb-2', hidden: true, 'data-force-blocked': '',
    text: `Fix the force push rules to ${original ? 'update' : 'add'} this push rule.` });
  const custom = h('fieldset', { class: 'gg-rule-sub' }, h('legend', { class: 'sr-only', text: 'Branches that can be force pushed' }),
    radios('forceBranches', [['list', 'Only these names or patterns'], ['all', 'All branches allowed above']], forced.all ? 'all' : 'list'),
    forceInclude.block, forceExclude.block, forceExcludeDefault.label);
  const expires = h('select', { name: 'expires', id: 'push-rule-expires', class: 'form-select' },
    h('option', { value: 'never', text: 'Until removed' }), h('option', { value: '1h', text: '1 hour' }), h('option', { value: '24h', text: '24 hours' }),
    rule.expiresAt ? h('option', { value: 'keep', text: `Until ${new Date(rule.expiresAt).toLocaleString()} (unchanged)` }) : null);
  expires.value = rule.expiresAt ? 'keep' : 'never';
  const error = h('p', { class: 'flash flash-error mb-2', role: 'alert', hidden: true });
  const warning = h('p', { class: 'flash flash-error mb-2', role: 'alert', hidden: true, 'data-push-warning': '' });

  const checked = (name) => form.querySelector(`input[name="${name}"]:checked`)?.value;
  const state = () => JSON.stringify([create.input.checked, update.input.checked, checked('branches'), include.input.value, exclude.input.value,
    excludeDefault.input.checked, checked('force'), checked('forceBranches'), forceInclude.input.value, forceExclude.input.value, forceExcludeDefault.input.checked, expires.value]);
  // `strict` reports what is missing; the live warning reads whatever is typed so far.
  function read(strict) {
    const parse = (input, what) => strict ? pushRulePatterns(input.value, what) : pushRuleLines(input.value);
    if (strict && !create.input.checked && !update.input.checked) throw new Error('Choose new branches, existing branches or both.');
    const selector = (all, inc, exc, def, what) => {
      const list = all ? [] : parse(inc, what);
      if (strict && !all && !list.length) throw new Error(`Enter at least one branch name, or choose all branches (${what}).`);
      return { all, include: list, exclude: parse(exc, what), excludeDefault: def };
    };
    const mode = checked('force');
    const lifetime = { '1h': 3600_000, '24h': 24 * 3600_000 }[expires.value];
    return {
      ...(original?.id ? { id: original.id } : {}),
      create: create.input.checked, update: update.input.checked,
      branches: selector(checked('branches') === 'all', include.input, exclude.input, excludeDefault.input.checked, 'branches'),
      force: mode === 'custom' ? { mode, branches: selector(checked('forceBranches') === 'all', forceInclude.input, forceExclude.input, forceExcludeDefault.input.checked, 'force pushes') } : { mode },
      expiresAt: lifetime ? new Date(Date.now() + lifetime).toISOString() : expires.value === 'keep' ? original.expiresAt : null,
    };
  }
  let locked = false;
  function checkForce() {
    const next = read(false), why = pushRuleForceError(next);
    outside.hidden = blocked.hidden = !why;
    const words = why ? `These force push rules do not fit the push rule above: ${why}.` : '';
    if (outside.textContent !== words) outside.textContent = words;
    // Without existing branches the force list is not what is wrong.
    const wrong = !why ? null : !next.update ? update.input : checked('forceBranches') === 'all' ? forceExclude.input : forceInclude.input;
    for (const input of [update.input, forceInclude.input, forceExclude.input]) {
      if (input === wrong) { input.setAttribute('aria-invalid', 'true'); input.setAttribute('aria-describedby', outside.id); }
      else { input.removeAttribute('aria-invalid'); input.removeAttribute('aria-describedby'); }
    }
    done.disabled = locked || !!why;
    if (why) done.setAttribute('aria-describedby', blocked.id); else done.removeAttribute('aria-describedby');
  }
  function sync() {
    include.block.hidden = checked('branches') === 'all';
    custom.hidden = checked('force') !== 'custom';
    forceInclude.block.hidden = checked('forceBranches') === 'all';
    const text = pushRuleWarning(read(false));
    warning.hidden = !text;
    if (warning.textContent !== (text ?? '')) warning.textContent = text ?? '';
    checkForce();
  }
  const done = h('button', { type: 'button', class: 'btn btn-primary', onclick: () => {
    let next;
    try { next = read(true); }
    catch (e) { error.textContent = e.message; error.hidden = false; return; }
    if (!pushRuleForceError(next)) onDone(next);
  } }, submit);
  const form = h('div', { class: 'Box p-3 mb-3 gg-rule-editor', role: 'group', 'aria-label': title, 'data-push-rule-editor': '', oninput: () => sync(), onchange: () => sync() },
    h('h4', { class: 'h5 mb-2', text: title }),
    h('fieldset', { class: 'gg-rule-fields' }, h('legend', { class: 'text-bold', text: 'Which pushes' }), create.label, update.label),
    h('fieldset', { class: 'gg-rule-fields' }, h('legend', { class: 'text-bold', text: 'Which branches' }),
      radios('branches', [['list', 'Only these names or patterns'], ['all', 'All branches']], rule.branches.all ? 'all' : 'list'),
      include.block,
      h('p', { class: 'f6 color-fg-muted mb-2', text: '* matches any characters, including /. Names are case sensitive.' }),
      exclude.block, excludeDefault.label),
    h('fieldset', { class: 'gg-rule-fields' }, h('legend', { class: 'text-bold', text: 'Force pushes' }),
      radios('force', [['off', 'Not allowed'], ['same', 'Allowed on the same branches'], ['custom', 'Allowed on fewer branches, listed here']], rule.force.mode),
      h('p', { class: 'f6 mb-2', text: 'Force pushes can only be allowed on branches this rule already allows pushes to.' }),
      h('p', { class: 'f6 color-fg-muted mb-2', text: 'The default branch is force pushed only if its exact name is listed. “All branches” and * patterns never cover it.' }),
      outside, custom),
    h('p', { class: 'mb-3' }, h('label', { class: 'text-bold mr-2', for: expires.id, text: 'Lasts' }), expires),
    error, warning, blocked,
    h('div', { class: 'gg-rule-buttons' },
      done,
      h('button', { type: 'button', class: 'btn', onclick: onCancel }, 'Cancel push rule')));
  let initial = null;
  function lock(next) {
    locked = next;
    for (const control of form.querySelectorAll('input, textarea, select, button')) control.disabled = next;
    checkForce();
  }
  return { element: form, focus: () => create.input.focus(), start() { sync(); initial = state(); }, dirty: () => state() !== initial, lock };
}

// ---------------------------------------------------------------------------------------------
// The editor of one repository's rules.

/**
 * Edits `value` ({ operations, pushGrants }) in place and calls `onChange` after each change. Its
 * element persists, so a page can redraw around it without losing an open push rule.
 */
export function createRulesEditor({ h, catalog, value, onChange, shown = null }) {
  let editing = null, locked = false; // editing: { rule: the draft's object or null for a new one, editor }
  const list = h('ul', { class: 'gg-rule-list gg-rule-edit-list' });
  const empty = h('p', { class: 'color-fg-muted', text: noPushRules(value.operations) });
  const addButton = h('button', { type: 'button', class: 'btn btn-sm mb-3', onclick: () => open(null) }, 'Add push rule');
  const host = h('div');
  const checkboxes = [];

  function close(focus) {
    editing = null; host.replaceChildren(); draw();
    focus?.();
  }
  function open(rule) {
    if (locked) return;
    const index = rule ? value.pushGrants.indexOf(rule) : -1;
    const editor = pushRuleEditor(h, rule, {
      title: rule ? `Edit push rule ${index + 1}` : 'New push rule', submit: rule ? 'Update push rule' : 'Add to list',
      onDone(next) {
        if (rule) value.pushGrants.splice(value.pushGrants.indexOf(rule), 1, next); else value.pushGrants.push(next);
        close(() => (rule ? list.querySelectorAll('[data-push-rule-edit]')[index] : addButton)?.focus());
        onChange({ type: 'push', before: rule, after: next });
      },
      onCancel() {
        close(() => (rule ? list.querySelectorAll('[data-push-rule-edit]')[index] : addButton)?.focus());
        onChange({ type: 'editor' });
      },
    });
    editing = { rule, editor };
    host.replaceChildren(editor.element);
    editor.start(); draw(); editor.focus();
    onChange({ type: 'editor' });
  }
  function remove(rule) {
    if (locked) return;
    value.pushGrants.splice(value.pushGrants.indexOf(rule), 1);
    draw(); addButton.focus();
    onChange({ type: 'push', before: rule, after: null });
  }
  function draw() {
    if (editing?.rule && !value.pushGrants.includes(editing.rule)) { editing = null; host.replaceChildren(); }
    list.replaceChildren(...value.pushGrants.map((rule, i) => h('li', { 'data-push-rule': '' },
      h('div', { class: 'gg-rule-text' }, pushRuleBody(h, rule)),
      h('div', { class: 'gg-rule-buttons' },
        h('button', { type: 'button', class: 'btn btn-sm', 'aria-label': `Edit push rule ${i + 1}`, 'data-push-rule-edit': '', disabled: locked || !!editing, onclick: () => open(rule) }, 'Edit'),
        h('button', { type: 'button', class: 'btn btn-sm', 'aria-label': `Remove push rule ${i + 1}`, disabled: locked || !!editing, onclick: () => remove(rule) }, 'Remove')))));
    list.hidden = !value.pushGrants.length;
    empty.hidden = !!value.pushGrants.length;
    addButton.disabled = locked || !!editing || value.pushGrants.length >= PUSH_RULE_LIMITS.perRepository;
    for (const input of checkboxes) { input.checked = value.operations.includes(input.value); input.disabled = locked; }
    count();
    editing?.editor.lock(locked);
  }

  // Two layouts. With `shown` (a request page) those operations are rows and every other one waits in
  // one collapsed section. Without it (Settings) each group is a collapsed section. Either way a
  // closed section states how many of its operations are selected, so no selection is out of sight.
  const choice = (operation) => {
    const input = h('input', { type: 'checkbox', value: operation.type, onchange: () => {
      const others = value.operations.filter((type) => type !== operation.type);
      value.operations = input.checked ? [...others, operation.type].sort() : others;
      count();
      onChange({ type: 'operation' });
    } });
    checkboxes.push(input);
    return h('label', { class: 'd-block mb-2' }, h('span', { class: 'd-flex flex-items-start' }, input,
      h('span', { class: 'ml-2 min-width-0' }, h('strong', { text: operation.title }), ' ', h('code', { class: 'f6', text: operation.type }),
        operation.destructive ? [' ', h('span', { class: 'Label Label--danger ml-1', text: 'Destructive' })] : null,
        operation.hint ? h('span', { class: 'd-block f6 color-fg-muted', text: operation.hint }) : null)));
  };
  const grouped = (operations) => {
    const groups = new Map();
    for (const operation of operations) {
      if (!groups.has(operation.group)) groups.set(operation.group, []);
      groups.get(operation.group).push(operation);
    }
    return [...groups];
  };
  const selected = (operations) => operations.filter((operation) => value.operations.includes(operation.type)).length;
  const counters = [];
  function count() { empty.textContent = noPushRules(value.operations); for (const update of counters) update(); }
  const counted = (operations, words) => {
    const node = h('span', { class: 'color-fg-muted text-normal' });
    counters.push(() => { node.textContent = words(selected(operations), operations.length); });
    return node;
  };

  const rows = shown ? catalog.operations.filter((operation) => shown.has(operation.type)) : [];
  const rest = shown ? catalog.operations.filter((operation) => !shown.has(operation.type)) : catalog.operations;
  // The parts the filter works on: one per group, holding that group's labels.
  const sections = grouped(rest).map(([group, operations]) => {
    const labels = operations.map(choice);
    const element = shown
      ? h('fieldset', { class: 'Box mb-3 p-3' }, h('legend', { class: 'h5 px-1', text: group }), labels)
      : h('details', { class: 'Box mb-2', 'data-operation-group': group, open: selected(operations) > 0 },
        h('summary', { class: 'Box-header gg-op-summary' }, h('strong', { text: group }), ' ', counted(operations, (n, all) => `(${n} of ${all} selected)`)),
        h('div', { class: 'px-3 pt-3 pb-1' }, labels));
    return { element, labels, operations };
  });
  let openBefore = null; // which groups were open before the filter opened the matching ones
  const search = h('input', { type: 'search', class: 'form-control width-full mb-3', 'aria-label': 'Filter operations', placeholder: 'Filter operations', oninput: () => {
    const query = search.value.toLowerCase();
    if (query && !openBefore) openBefore = sections.map(({ element }) => element.open);
    sections.forEach(({ element, labels, operations }, i) => {
      for (const label of labels) label.hidden = !label.textContent.toLowerCase().includes(query);
      const matches = labels.some((label) => !label.hidden);
      // A group without a match stays in view while it holds a selection, for its count.
      element.hidden = !matches && (!!shown || !selected(operations));
      if (!shown && openBefore) element.open = query ? matches : openBefore[i];
    });
    if (!query) openBefore = null;
  } });
  const choices = h('div', null, sections.map(({ element }) => element));
  const operationsBlock = !shown
    ? h('div', { role: 'group', 'aria-label': 'Other operations' }, h('h3', { class: 'h4 mb-2', text: 'Other operations' }), search, choices)
    : h('div', { role: 'group', 'aria-label': 'Operations' }, h('h3', { class: 'h4 mb-2', text: 'Operations' }),
      rows.length ? h('div', { class: 'mb-2' }, rows.map(choice)) : h('p', { class: 'color-fg-muted', text: 'No operation is allowed or asked for.' }),
      rest.length ? h('details', { class: 'Box mb-0', 'data-other-operations': '' },
        h('summary', { class: 'Box-header gg-op-summary' }, h('strong', { text: 'Add other operations' }), ' ', counted(rest, (n, all) => `(${all} more, ${n} selected)`)),
        h('div', { class: 'px-3 pt-3' }, search, choices)) : null);
  const element = h('div', null,
    h('div', { class: 'mb-3', role: 'group', 'aria-label': 'Push rules' },
      h('h3', { class: 'h4 mb-1', text: 'Push rules' }),
      h('p', { class: 'f6 color-fg-muted mb-2', text: 'A push runs without asking when one of these rules allows all of it.' }),
      empty, list, host, addButton),
    operationsBlock);
  draw();
  return {
    element,
    isEditing: () => !!editing,
    editorDirty: () => !!editing?.editor.dirty(),
    setLocked(next) { if (locked !== next) { locked = next; draw(); } },
    /** Redraws after `value` was changed from outside. */
    refresh: draw,
  };
}
