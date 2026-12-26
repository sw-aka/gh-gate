// GitHub-style sidebar sections (Assignees, Labels, Reviewers, Milestone) for issue and pull request
// operations. Each section shows the result after approval and marks what the request adds or
// removes, so the sidebar is both the editor and the diff. All names are inserted as text only.

const SECTIONS = [
  { id: 'assignees', title: 'Assignees', kind: 'user', set: 'assignee', add: 'add-assignee', remove: 'remove-assignee', empty: 'No one assigned', menuTitle: 'Assign up to 10 people' },
  { id: 'labels', title: 'Labels', kind: 'label', set: 'label', add: 'add-label', remove: 'remove-label', empty: 'None yet', menuTitle: 'Apply labels' },
  { id: 'reviewers', title: 'Reviewers', kind: 'user', add: 'add-reviewer', remove: 'remove-reviewer', empty: 'No reviews requested', menuTitle: 'Request reviewers' },
  { id: 'milestone', title: 'Milestone', kind: 'milestone', single: 'milestone', clear: 'remove-milestone', empty: 'No milestone', menuTitle: 'Set milestone' },
];

/** The draft keys the pickers own for this operation: the generic field editors and summary rows skip them. */
export function metadataPickerKeys(req) {
  if (!/^(issue|pr)\.(create|edit)$/.test(req.type)) return new Set();
  const keys = new Set(req.operation.spec.fields.map((f) => f.key)), owned = new Set();
  for (const s of SECTIONS) {
    if (s.single) { if (keys.has(s.single)) { owned.add(s.single); if (keys.has(s.clear)) owned.add(s.clear); } }
    else if (keys.has(s.set)) owned.add(s.set);
    else if (keys.has(s.add) && keys.has(s.remove)) { owned.add(s.add); owned.add(s.remove); }
  }
  return owned;
}

/** The milestone the daemon found for the saved draft (a title or a number), or null once the draft changes. */
const foundMilestone = (req, draft) => (draft.milestone && draft.milestone === req.operation.draft?.milestone && req.operation.snapshot?.milestone?.title ? req.operation.snapshot.milestone : null);
/** A milestone as shown: the one the request names has its number too, so "3" cannot pass for another one. */
export function milestoneLabel(req, draft, title = draft.milestone) {
  const found = foundMilestone(req, draft);
  return found && (title === found.title || title === draft.milestone) ? `${found.title} (#${found.number})` : title;
}

// One section's comparison of GitHub's current values with the draft. Shared by the sidebar marks and
// the changes summary, so the two can never disagree. Matching mirrors the daemon exactly, so nothing
// shows a change that will not happen: names compare without regard to case, as on GitHub, and a login
// without a leading @.
function sectionModel(s, owned, req, draft, current, viewer) {
  const user = s.kind === 'user';
  const me = (name) => name === '@me' ? viewer() ?? '@me' : String(name);
  const norm = (v) => user ? me(v).replace(/^@/, '') : String(v);
  const sameName = (a, b) => s.single ? norm(a) === norm(b) : norm(a).toLowerCase() === norm(b).toLowerCase();
  const has = (list, v) => list.some((x) => sameName(x, v));
  const unique = (list) => list.filter((v, i) => list.findIndex((x) => sameName(x, v)) === i);
  const without = (list, v) => list.filter((x) => !sameName(x, v));
  const now = () => s.single ? (current(s.single) ? [current(s.single)] : []) : s.set && owned.has(s.set) ? [] : (current(s.add) ?? []).map(String);
  // What the item has after approval, in display order: what stays or is added, then what is removed.
  function state() {
    const before = now();
    if (s.single) {
      const next = draft[s.clear] === true ? null : typeof draft[s.single] === 'string' && draft[s.single] ? foundMilestone(req, draft)?.title ?? draft[s.single] : before[0] ?? null;
      return { before, after: next === null ? [] : [next] };
    }
    // A new item has nothing to compare with: its values are simply what it is created with.
    if (s.set && owned.has(s.set)) { const after = unique((draft[s.set] ?? []).map(norm)); return { before: after, after }; }
    const added = (draft[s.add] ?? []).map(norm), removed = (draft[s.remove] ?? []).map(norm);
    const after = [...before.filter((v) => !has(removed, v)), ...added.filter((v) => !has(before, v) && !has(removed, v))];
    // Requested but without effect: still listed, so nothing the agent asked for is hidden.
    const noEffect = [...removed.filter((v) => !has(before, v) && !has(added, v)).map((v) => [v, 'not set, so removing it changes nothing']),
      ...added.filter((v) => has(before, v) && !has(removed, v)).map((v) => [v, 'already set'])];
    return { before, after: unique(after), noEffect };
  }
  return { user, norm, sameName, has, without, now, state };
}

const sectionsFor = (req) => {
  const owned = metadataPickerKeys(req);
  return { owned, sections: SECTIONS.filter((s) => s.single ? owned.has(s.single) : owned.has(s.set) || owned.has(s.add)) };
};

/**
 * Rows for the changes summary, one per sidebar section that changes: [title, current, after, changes].
 * `changes` lists what is added and removed, so a change is stated in words as well as by the sidebar marks.
 */
export function metadataPickerChanges(req, draft, { current, viewer }) {
  const { owned, sections } = sectionsFor(req);
  const rows = [];
  for (const s of sections) {
    const { has, state } = sectionModel(s, owned, req, draft, current, viewer);
    const { before, after } = state();
    const added = after.filter((v) => !has(before, v)), removed = before.filter((v) => !has(after, v));
    if (!added.length && !removed.length) continue;
    const label = (v) => (s.single ? milestoneLabel(req, draft, v) : v);
    rows.push([s.title, before, after.map(label), [...added.map((v) => ['added', label(v)]), ...removed.map((v) => ['removed', v])]]);
  }
  return rows;
}

/**
 * Build the sidebar sections. `current(key)` returns what GitHub has now for the section's list
 * (labels, assignees, reviewers) or the milestone title; `meta()` returns repository suggestions or null.
 */
export function metadataPickers(req, draft, { h, icon, nameNodes, revealHidden, labelEl, avatar, updateMenuItems, closeMenus, current, meta, readOnly, onChange }) {
  const owned = metadataPickerKeys(req);
  const original = req.operation.original ?? {};
  const viewer = () => req.operation.snapshot.viewer?.login ?? meta()?.viewer?.login ?? null;
  const refreshers = [];

  function section(s) {
    const { user, sameName, has, without, state } = sectionModel(s, owned, req, draft, current, viewer);
    const setList = (key, list) => { if (list.length) draft[key] = list; else delete draft[key]; };
    function toggle(value) {
      const v = String(value).trim();
      if (!v || readOnly) return;
      const { before, after } = state();
      if (s.single) {
        const picked = after[0] === v ? null : v;
        delete draft[s.single]; if (owned.has(s.clear)) delete draft[s.clear];
        if (picked !== null && picked !== before[0]) draft[s.single] = picked;
        else if (picked === null && before[0] !== undefined && owned.has(s.clear)) draft[s.clear] = true;
      } else if (s.set && owned.has(s.set)) {
        setList(s.set, has(draft[s.set] ?? [], v) ? without(draft[s.set] ?? [], v) : [...(draft[s.set] ?? []), v]);
      } else if (has(after, v)) {
        setList(s.add, without(draft[s.add] ?? [], v));
        if (has(before, v) && !has(draft[s.remove] ?? [], v)) setList(s.remove, [...(draft[s.remove] ?? []), v]);
      } else {
        setList(s.remove, without(draft[s.remove] ?? [], v));
        if (!has(before, v)) setList(s.add, [...(draft[s.add] ?? []), v]);
      }
      renderValues(); renderList(); onChange();
      if (s.single) menu.open = false;
    }
    const options = () => {
      const m = meta();
      if (s.kind === 'label') return (m?.labels ?? []).map((l) => ({ value: l.name, sub: l.description, color: l.color }));
      if (s.kind === 'milestone') return (m?.milestones ?? []).map((x) => ({ value: x.title }));
      return (m?.assignable ?? []).map((u) => ({ value: u.login, avatarUrl: u.avatarUrl }));
    };
    const colorOf = (name) => options().find((o) => o.value === name)?.color;
    const avatarOf = (login) => options().find((o) => o.value === login)?.avatarUrl ?? (login.includes('/') || login.startsWith('@') ? null : `https://avatars.githubusercontent.com/${encodeURIComponent(login)}`);

    const values = h('div', { class: 'gg-meta-values' });
    function entry(v, change) {
      const mark = change ? h('span', { class: `gg-meta-mark is-${change}`, text: change === 'added' ? 'Added' : change === 'removed' ? 'Removed' : 'No effect' }) : null;
      const body = s.kind === 'label' ? labelEl(v, colorOf(v))
        : [user ? (v.includes('/') ? icon('people', 'octicon-muted') : avatar(avatarOf(v), 20, v)) : icon('milestone', 'octicon-muted'),
          h('span', { class: user ? 'text-bold' : '' }, nameNodes(s.single && change !== 'removed' ? milestoneLabel(req, draft, v) : v))];
      return h('div', { class: `gg-meta-value${change ? ` is-${change}` : ''}`, 'data-meta-value': v, ...(change ? { 'data-meta-change': change } : {}) }, body, mark);
    }
    function renderValues() {
      const { before, after, noEffect = [] } = state();
      const rows = [...after.map((v) => entry(v, has(before, v) ? null : 'added')), ...before.filter((v) => !has(after, v)).map((v) => entry(v, 'removed'))];
      if (noEffect.length) rows.push(h('div', { class: 'gg-meta-noop f6 color-fg-muted', 'data-meta-noop': '' },
        noEffect.map(([v, why]) => h('div', null, 'Requested: ', nameNodes(v), ` (${why})`))));
      if (!rows.length) {
        const me = viewer();
        rows.push(h('span', { class: 'color-fg-muted', text: s.empty }));
        if (s.id === 'assignees' && me && !readOnly) rows.push(' ', h('button', { class: 'btn-link', type: 'button', onclick: () => { toggle(me); menu.querySelector('summary').focus(); } }, 'Assign yourself'));
      }
      values.replaceChildren(...rows);
      edited.hidden = JSON.stringify(keys.map((k) => draft[k])) === JSON.stringify(keys.map((k) => original[k]));
    }
    const keys = s.single ? [s.single, s.clear] : s.set && owned.has(s.set) ? [s.set] : [s.add, s.remove];
    const edited = h('span', { class: 'Label Label--attention ml-2', hidden: true, title: 'Changed from what the agent asked for', text: 'Edited by you' });

    const filter = h('input', { class: 'SelectMenu-input form-control', type: 'text', placeholder: 'Filter, or type a value', 'aria-label': `Filter ${s.title.toLowerCase()}`, autocomplete: 'off', spellcheck: 'false', oninput: () => renderList() });
    const list = h('div', { class: 'SelectMenu-list', role: 'menu' });
    function renderList() {
      const q = filter.value.trim(), ql = q.toLowerCase(), { after } = state();
      const all = options();
      for (const v of after) if (!all.some((o) => sameName(o.value, v))) all.push({ value: v, custom: true });
      const items = [];
      if (q && !all.some((o) => sameName(o.value, q))) items.push(h('button', { class: 'SelectMenu-item', type: 'button', role: 'menuitem', 'data-value': `typed:${q}`, onclick: () => { toggle(q); filter.value = ''; renderList(); } },
        icon('plus', 'SelectMenu-icon'), h('span', null, 'Add ', h('strong', { text: q }))));
      for (const o of all.filter((o) => !ql || o.value.toLowerCase().includes(ql) || (o.sub ?? '').toLowerCase().includes(ql))) {
        items.push(h('button', { class: 'SelectMenu-item', type: 'button', role: s.single ? 'menuitemradio' : 'menuitemcheckbox', 'data-value': `option:${o.value}`, 'aria-checked': String(has(after, o.value)), onclick: () => toggle(o.value) },
          icon('check', 'SelectMenu-icon SelectMenu-icon--check'),
          user ? avatar(o.avatarUrl ?? avatarOf(o.value), 20, o.value) : null,
          s.kind === 'label' ? swatch(o.color) : null,
          h('div', { class: 'min-width-0' }, h('div', { class: 'text-bold css-truncate' }, nameNodes(o.value)),
            o.sub ? h('div', { class: 'color-fg-muted' }, revealHidden(o.sub)) : null,
            o.custom ? h('div', { class: 'color-fg-muted', text: 'Typed value' }) : null)));
      }
      if (!items.length) items.push(h('div', { class: 'SelectMenu-blankslate color-fg-muted', text: 'Nothing found.' }));
      updateMenuItems(list, items);
    }
    function swatch(color) {
      const sw = h('span', { class: 'gg-swatch' });
      if (/^[0-9a-fA-F]{6}$/.test(color ?? '')) sw.style.backgroundColor = `#${color}`; else sw.classList.add('border');
      return sw;
    }
    const menu = h('details', { class: 'details-reset details-overlay', ontoggle: () => { if (menu.open) { closeMenus(menu); filter.value = ''; renderList(); filter.focus(); } } },
      h('summary', { class: 'btn-octicon', role: 'button', 'aria-label': `Edit ${s.title.toLowerCase()}`, 'aria-haspopup': 'menu', title: `Edit ${s.title.toLowerCase()}` }, icon('gear', 'octicon-muted')),
      h('div', { class: 'SelectMenu SelectMenu--hasFilter' }, h('div', { class: 'SelectMenu-modal' },
        h('header', { class: 'SelectMenu-header' }, h('h3', { class: 'SelectMenu-title', text: s.menuTitle }),
          h('button', { class: 'SelectMenu-closeButton', type: 'button', 'aria-label': 'Close menu', onclick: () => { menu.open = false; } }, icon('x', 'octicon-muted'))),
        h('form', { class: 'SelectMenu-filter', onsubmit: (e) => {
          e.preventDefault();
          const q = filter.value.trim();
          if (!q) return;
          toggle(options().find((o) => sameName(o.value, q))?.value ?? q);
          filter.value = ''; renderList();
        } }, filter),
        list)));
    renderValues(); renderList();
    refreshers.push(() => { renderValues(); renderList(); });
    return h('div', { class: 'gg-sidebar-item', 'data-meta-section': s.id },
      h('div', { class: 'gg-sidebar-heading' }, h('span', null, s.title, edited), readOnly ? null : menu), values);
  }

  const sections = SECTIONS.filter((s) => s.single ? owned.has(s.single) : owned.has(s.set) || owned.has(s.add)).map(section);
  return { keys: owned, elements: sections, refresh: () => { for (const refresh of refreshers) refresh(); } };
}
