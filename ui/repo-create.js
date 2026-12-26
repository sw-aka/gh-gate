// Repository creation approval page, modeled on github.com/new. Every value from the request
// (owner, name, description, template names) is agent- or GitHub-provided text: it is only
// set through textContent, option text or input.value, never as HTML.

const REPO_CREATE_SVG_NS = 'http://www.w3.org/2000/svg';
// Octicons 16px path data (MIT), inlined so the icons follow currentColor in light and dark mode.
const REPO_CREATE_OCTICONS = {
  repo: 'M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75a.75.75 0 0 1 .75.75v12.5a.75.75 0 0 1-.75.75h-2.5a.75.75 0 0 1 0-1.5h1.75v-2h-8a1 1 0 0 0-.714 1.7.75.75 0 1 1-1.072 1.05A2.495 2.495 0 0 1 2 11.5Zm10.5-1h-8a1 1 0 0 0-1 1v6.708A2.486 2.486 0 0 1 4.5 9h8ZM5 12.25a.25.25 0 0 1 .25-.25h3.5a.25.25 0 0 1 .25.25v3.25a.25.25 0 0 1-.4.2l-1.45-1.087a.249.249 0 0 0-.3 0L5.4 15.7a.25.25 0 0 1-.4-.2Z',
  lock: 'M4 4a4 4 0 0 1 8 0v2h.25c.966 0 1.75.784 1.75 1.75v5.5A1.75 1.75 0 0 1 12.25 15h-8.5A1.75 1.75 0 0 1 2 13.25v-5.5C2 6.784 2.784 6 3.75 6H4Zm8.25 3.5h-8.5a.25.25 0 0 0-.25.25v5.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-5.5a.25.25 0 0 0-.25-.25ZM10.5 6V4a2.5 2.5 0 1 0-5 0v2Z',
  organization: 'M1.75 16A1.75 1.75 0 0 1 0 14.25V1.75C0 .784.784 0 1.75 0h8.5C11.216 0 12 .784 12 1.75v12.5c0 .085-.006.168-.018.25h2.268a.25.25 0 0 0 .25-.25V8.285a.25.25 0 0 0-.111-.208l-1.055-.703a.749.749 0 1 1 .832-1.248l1.055.703c.487.325.779.871.779 1.456v5.965A1.75 1.75 0 0 1 14.25 16h-3.5a.766.766 0 0 1-.197-.026c-.099.017-.2.026-.303.026h-3a.75.75 0 0 1-.75-.75V14h-1v1.25a.75.75 0 0 1-.75.75Zm-.25-1.75c0 .138.112.25.25.25H4v-1.25a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 .75.75v1.25h2.25a.25.25 0 0 0 .25-.25V1.75a.25.25 0 0 0-.25-.25h-8.5a.25.25 0 0 0-.25.25ZM3.75 6h.5a.75.75 0 0 1 0 1.5h-.5a.75.75 0 0 1 0-1.5ZM3 3.75A.75.75 0 0 1 3.75 3h.5a.75.75 0 0 1 0 1.5h-.5A.75.75 0 0 1 3 3.75Zm4 3A.75.75 0 0 1 7.75 6h.5a.75.75 0 0 1 0 1.5h-.5A.75.75 0 0 1 7 6.75ZM7.75 3h.5a.75.75 0 0 1 0 1.5h-.5a.75.75 0 0 1 0-1.5ZM3 9.75A.75.75 0 0 1 3.75 9h.5a.75.75 0 0 1 0 1.5h-.5A.75.75 0 0 1 3 9.75ZM7.75 9h.5a.75.75 0 0 1 0 1.5h-.5a.75.75 0 0 1 0-1.5Z',
  check: 'M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z',
  alert: 'M6.457 1.047c.659-1.234 2.427-1.234 3.086 0l6.082 11.378A1.75 1.75 0 0 1 14.082 15H1.918a1.75 1.75 0 0 1-1.543-2.575Zm1.763.707a.25.25 0 0 0-.44 0L1.698 13.132a.25.25 0 0 0 .22.368h12.164a.25.25 0 0 0 .22-.368Zm.53 3.996v2.5a.75.75 0 0 1-1.5 0v-2.5a.75.75 0 0 1 1.5 0ZM9 11a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z',
  info: 'M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm8-6.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM6.5 7.75A.75.75 0 0 1 7.25 7h1a.75.75 0 0 1 .75.75v2.75h.25a.75.75 0 0 1 0 1.5h-2a.75.75 0 0 1 0-1.5h.25v-2h-.25a.75.75 0 0 1-.75-.75ZM8 6a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z',
};

export function repoCreateOcticon(name, size = 16, cls = '') {
  const svg = document.createElementNS(REPO_CREATE_SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: String(size), height: String(size), fill: 'currentColor', 'aria-hidden': 'true', focusable: 'false', class: `gg-svg-octicon ${cls}`.trim() })) svg.setAttribute(k, v);
  const path = document.createElementNS(REPO_CREATE_SVG_NS, 'path');
  path.setAttribute('d', REPO_CREATE_OCTICONS[name]);
  svg.append(path);
  return svg;
}

/** Same rule as src/shared/repo-create.ts: GitHub turns each run of other characters into "-". */
export function repoCreateNormalizeName(raw) { return String(raw).replace(/[^A-Za-z0-9._-]+/g, '-'); }

function repoCreateNameProblem(name) {
  if (!name) return 'New repository name must not be blank.';
  if (name.length > 100) return 'Repository names can have at most 100 characters.';
  if (name === '.' || name === '..') return `The repository name "${name}" is reserved.`;
  if (/\.git$/i.test(name)) return 'Repository names cannot end with .git; GitHub removes the suffix.';
  return null;
}

const REPO_CREATE_VISIBILITY = {
  public: { icon: 'repo', title: 'Public', text: 'Anyone on the internet can see this repository. You choose who can commit.' },
  internal: { icon: 'organization', title: 'Internal', text: 'Enterprise members can see this repository. You choose who can commit.' },
  private: { icon: 'lock', title: 'Private', text: 'You choose who can see and commit to this repository.' },
};

/**
 * Returns { element, refresh }. The controls are built once per render so typing keeps focus;
 * refresh() updates the derived parts (availability, summary, notes) after each draft edit.
 */
export function repoCreateForm(req, { h, link }, draft, { readOnly, onChange }) {
  const saved = req.operation?.snapshot?.repoCreate;
  if (!saved) return { element: h('div', { class: 'flash flash-warn', role: 'alert', text: 'This request has no saved GitHub state. Use Refresh GitHub state before reviewing it.' }), refresh() {} };
  const id = (key) => `repo-create-${key}`;
  const viewer = saved.viewer?.login ?? '';
  const isPersonal = () => String(draft.owner ?? '').toLowerCase() === viewer.toLowerCase();
  const template = draft.template !== undefined;
  const set = (key, value) => { if (readOnly) return; if (value === undefined) delete draft[key]; else draft[key] = value; onChange(); };
  const required = (text, forId) => h('label', { for: forId, class: 'gg-repo-create-label' }, text, h('span', { class: 'color-fg-danger', 'aria-hidden': 'true', text: ' *' }));

  // Owner / name
  const display = saved.display ?? {};
  const owners = [...(display.owners ?? [])];
  if (draft.owner && !owners.some((o) => o.login.toLowerCase() === String(draft.owner).toLowerCase())) owners.push({ login: String(draft.owner), type: 'Organization' });
  const ownerSelect = h('select', { id: id('owner'), class: 'form-select', disabled: readOnly, required: true, 'aria-required': 'true',
    onchange: () => { set('owner', ownerSelect.value); } },
    ...owners.map((o) => h('option', { value: o.login, selected: o.login.toLowerCase() === String(draft.owner ?? '').toLowerCase(), text: o.login })));
  const nameInput = h('input', { id: id('name'), type: 'text', class: 'form-control', value: draft.name ?? '', disabled: readOnly, required: true,
    autocomplete: 'off', spellcheck: 'false', maxlength: '100', 'aria-required': 'true', 'aria-describedby': `${id('availability')} ${id('name-note')} ${id('name-hint')}`,
    oninput: () => set('name', repoCreateNormalizeName(nameInput.value)) });
  const availability = h('p', { id: id('availability'), class: 'gg-repo-create-availability', role: 'status', 'aria-live': 'polite' });
  const nameNote = h('p', { id: id('name-note'), class: 'f6 mb-0', hidden: true });
  const permission = h('p', { class: 'f6 mt-1 mb-0', hidden: true });

  // Description
  const description = h('input', { id: id('description'), type: 'text', class: 'form-control width-full', value: draft.description ?? '', disabled: readOnly, maxlength: '350',
    oninput: () => set('description', description.value === '' ? undefined : description.value) });

  // Visibility
  const radios = new Map();
  const visibilityRows = h('div', { class: 'gg-repo-create-visibility' });
  const visibilityRow = (value) => {
    const v = REPO_CREATE_VISIBILITY[value], radioId = id(`visibility-${value}`), descId = `${radioId}-description`;
    const radio = h('input', { type: 'radio', id: radioId, name: id('visibility'), value, checked: draft.visibility === value, disabled: readOnly, 'aria-describedby': descId,
      onchange: () => { if (radio.checked) set('visibility', value); } });
    radios.set(value, radio);
    return h('div', { class: 'gg-repo-create-radio', 'data-visibility': value }, radio,
      h('span', { class: 'gg-repo-create-radio-icon' }, repoCreateOcticon(v.icon, 24)),
      h('span', { class: 'gg-repo-create-radio-text' }, h('label', { for: radioId, class: 'text-bold', text: v.title }), h('span', { id: descId, class: 'f6 color-fg-muted d-block', text: v.text })));
  };
  const rows = { public: visibilityRow('public'), internal: visibilityRow('internal'), private: visibilityRow('private') };
  visibilityRows.append(rows.public, rows.internal, rows.private);

  // Initialization
  const readme = h('input', { type: 'checkbox', id: id('readme'), checked: draft['add-readme'] === true, disabled: readOnly || template, 'aria-describedby': id('readme-description'),
    onchange: () => set('add-readme', readme.checked ? true : undefined) });
  const option = (value, text, selected) => h('option', { value, selected, text });
  const gitignore = h('select', { id: id('gitignore'), class: 'form-select', disabled: readOnly || template, 'aria-describedby': id('gitignore-description'),
    onchange: () => set('gitignore', gitignore.value === '' ? undefined : gitignore.value) },
    option('', '.gitignore template: None', draft.gitignore === undefined),
    ...(display.gitignoreTemplates ?? []).map((name) => option(name, `.gitignore template: ${name}`, draft.gitignore === name)));
  const license = h('select', { id: id('license'), class: 'form-select', disabled: readOnly || template, 'aria-describedby': id('license-description'),
    onchange: () => set('license', license.value === '' ? undefined : license.value) },
    option('', 'License: None', draft.license === undefined),
    ...(display.licenses ?? []).map((l) => option(l.key, `License: ${l.name}`, draft.license === l.key)));
  const defaultBranch = h('p', { id: id('default-branch'), class: 'f6 color-fg-muted mt-3 mb-0', hidden: true },
    'This will set ', h('strong', { text: 'main' }), ' as the default branch. ',
    h('span', { text: 'If the owner has a different default branch name in its settings, GitHub uses that name instead.' }));

  // Other settings from gh repo create flags
  const homepage = h('input', { id: id('homepage'), type: 'url', class: 'form-control width-full', value: draft.homepage ?? '', disabled: readOnly || template,
    oninput: () => set('homepage', homepage.value === '' ? undefined : homepage.value) });
  const toggle = (key, text) => {
    const box = h('input', { type: 'checkbox', id: id(key), checked: draft[key] === true, disabled: readOnly || template, onchange: () => set(key, box.checked ? true : undefined) });
    return h('div', { class: 'form-checkbox mt-2 mb-0' }, h('label', { for: id(key) }, box, ' ', text));
  };

  const summary = h('p', { class: 'gg-repo-create-summary mb-0' });
  // The saved snapshot's resolved template, not the typed text: GitHub's canonical name, link and visibility.
  const resolved = saved.template;
  const templateWarning = h('div', { id: id('template-warning'), class: 'flash flash-warn mt-2', role: 'alert', hidden: true });
  const templatePanel = !template ? null : h('div', { class: 'mb-3', 'data-repo-create-template': '' },
    h('p', { class: 'text-bold mb-1', text: 'Repository template' }),
    resolved && String(resolved.full_name).toLowerCase() === String(draft.template).toLowerCase()
      ? h('p', { class: 'mb-1' }, link ? link(resolved.html_url, resolved.full_name) : h('code', { text: resolved.full_name }), ' ',
        h('span', { class: `Label ${resolved.private ? 'Label--attention' : ''}`.trim(), text: resolved.private ? 'Private' : 'Public' }))
      : h('p', { class: 'mb-1' }, h('code', { text: String(draft.template) }), h('span', { class: 'f6 color-fg-muted ml-2', text: 'Save changes to load this template from GitHub.' })),
    h('p', { class: 'f6 color-fg-muted mb-0', text: `Start this repository with the template's files${draft['include-all-branches'] ? ' and all of its branches' : ' (default branch only)'}. Templates cannot be combined with a README, .gitignore or license.` }),
    templateWarning);

  function refresh() {
    const name = String(draft.name ?? ''), owner = String(draft.owner ?? '');
    const savedHere = saved.destination?.owner === owner && saved.destination?.name === name;
    const problem = repoCreateNameProblem(name);
    availability.replaceChildren();
    availability.className = 'gg-repo-create-availability f6 mt-2 mb-0';
    if (problem) {
      availability.classList.add('color-fg-danger');
      availability.append(repoCreateOcticon('alert', 16, 'mr-1'), problem);
    } else if (!savedHere) {
      availability.classList.add('color-fg-muted');
      availability.append(`Save changes to check whether ${owner}/${name} is available.`);
    } else if (saved.available) {
      availability.classList.add('color-fg-success');
      availability.append(repoCreateOcticon('check', 16, 'mr-1'), `${name} is available.`);
    } else {
      availability.classList.add('color-fg-danger');
      availability.append(repoCreateOcticon('alert', 16, 'mr-1'), saved.existing?.redirected
        ? `The name ${name} redirects to a renamed or moved repository on this account.`
        : `The repository ${name} already exists on this account.`);
    }
    const typed = nameInput.value;
    nameNote.hidden = !typed || typed === name;
    nameNote.textContent = nameNote.hidden ? '' : `Your new repository will be created as ${name}.`;
    const canCreate = savedHere ? saved.owner?.canCreate : null;
    permission.hidden = !canCreate || canCreate === 'yes';
    permission.className = `f6 mt-1 mb-0 ${canCreate === 'no' ? 'color-fg-danger' : 'color-fg-attention'}`;
    permission.textContent = canCreate === 'no' ? `Your account cannot create ${draft.visibility} repositories in ${owner}.`
      : canCreate === 'unknown' ? `GitHub decides at creation whether your account may create ${draft.visibility} repositories in ${owner}.` : '';
    const org = !isPersonal();
    rows.internal.hidden = !(org && !template) && draft.visibility !== 'internal';
    for (const [value, radio] of radios) radio.checked = draft.visibility === value;
    rows.public.classList.toggle('is-selected', draft.visibility === 'public');
    rows.private.classList.toggle('is-selected', draft.visibility === 'private');
    rows.internal.classList.toggle('is-selected', draft.visibility === 'internal');
    defaultBranch.hidden = !(draft['add-readme'] === true || draft.gitignore !== undefined || draft.license !== undefined);
    const exposesPrivate = Boolean(template && resolved?.private && String(resolved.full_name).toLowerCase() === String(draft.template).toLowerCase() && draft.visibility === 'public');
    templateWarning.hidden = !exposesPrivate;
    templateWarning.textContent = exposesPrivate ? `The template ${resolved.full_name} is private. Creating a public repository from it publishes the template's files to everyone.` : '';
    summary.replaceChildren(repoCreateOcticon('info', 16, 'mr-2'),
      `You are creating a ${draft.visibility ?? 'new'} repository in ${org ? `the ${owner} organization` : 'your personal account'}.`);
  }
  refresh();

  const hr = () => h('hr', { class: 'gg-repo-create-divider' });
  const element = h('div', { class: 'gg-repo-create', 'aria-label': 'Create a new repository' },
    h('div', { class: 'gg-repo-create-heading' },
      h('h1', { class: 'h2', text: 'Create a new repository' }),
      h('p', { class: 'color-fg-muted mb-0', text: 'A repository contains all project files, including the revision history.' })),
    hr(),
    h('p', { class: 'f6 color-fg-muted' }, h('em', { text: 'Required fields are marked with an asterisk (*).' })),
    templatePanel,
    h('div', { class: 'gg-repo-create-name' },
      h('div', { class: 'gg-repo-create-owner' }, required('Owner', id('owner')), ownerSelect),
      h('span', { class: 'gg-repo-create-slash', 'aria-hidden': 'true', text: '/' }),
      h('div', { class: 'gg-repo-create-repo' }, required('Repository name', id('name')), nameInput)),
    availability, nameNote, permission,
    display.ownersComplete === false ? h('p', { class: 'f6 color-fg-muted mt-1 mb-0', text: 'Some organizations could not be listed; the owner list may be incomplete.' }) : null,
    h('p', { id: id('name-hint'), class: 'f6 color-fg-muted mt-2', text: 'Great repository names are short and memorable.' }),
    h('div', { class: 'mb-3' },
      h('label', { for: id('description'), class: 'gg-repo-create-label' }, 'Description ', h('span', { class: 'color-fg-muted text-normal', text: '(optional)' })),
      description),
    hr(),
    h('fieldset', { class: 'gg-repo-create-fieldset' }, h('legend', { class: 'sr-only', text: 'Visibility' }), visibilityRows),
    hr(),
    h('fieldset', { class: 'gg-repo-create-fieldset', disabled: template },
      h('legend', { class: 'text-bold mb-2', text: 'Initialize this repository with:' }),
      template ? h('p', { class: 'f6 color-fg-muted', text: 'The template provides the initial files.' }) : null,
      h('div', { class: 'form-checkbox mt-0' }, h('label', { for: id('readme') }, readme, ' Add a README file'),
        h('p', { id: id('readme-description'), class: 'note', text: 'This is where you can write a long description for your project.' })),
      h('div', { class: 'mt-3' }, h('label', { for: id('gitignore'), class: 'gg-repo-create-label', text: 'Add .gitignore' }), gitignore,
        h('p', { id: id('gitignore-description'), class: 'note', text: 'Choose which files not to track from a list of templates.' })),
      h('div', { class: 'mt-3' }, h('label', { for: id('license'), class: 'gg-repo-create-label', text: 'Choose a license' }), license,
        h('p', { id: id('license-description'), class: 'note', text: "A license tells others what they can and can't do with your code." })),
      defaultBranch),
    hr(),
    template ? null : h('details', { class: 'gg-repo-create-more', 'data-review-disclosure': 'repo-create-more', open: draft.homepage !== undefined || draft['disable-issues'] === true || draft['disable-wiki'] === true },
      h('summary', { class: 'text-bold', text: 'More settings' }),
      h('div', { class: 'mt-2' }, h('label', { for: id('homepage'), class: 'gg-repo-create-label' }, 'Homepage URL ', h('span', { class: 'color-fg-muted text-normal', text: '(optional)' })), homepage),
      toggle('disable-issues', 'Disable issues'), toggle('disable-wiki', 'Disable wiki')),
    template ? null : hr(),
    summary,
    hr());
  return { element, refresh };
}
