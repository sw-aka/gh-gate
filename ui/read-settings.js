// Settings for reading GitHub without asking. Each change needs its own button; letting agents read
// everything also needs a second one below a plain warning.
const READ_SETTINGS_PATH = '/api/automatic-approvals';

export function createReadSettings({ h, api, onSignedOut }) {
  let catalog = null, busy = false, confirming = false, message = '', failed = false, disposed = false;
  const body = h('div', { 'data-read-settings': '' });
  const notice = h('p', { class: 'mt-3 mb-0', role: 'status', 'data-read-settings-notice': '' });
  const element = h('section', { class: 'gg-card gg-settings-section', 'aria-labelledby': 'gg-settings-reading' },
    h('div', { class: 'gg-card-body' },
      h('h2', { id: 'gg-settings-reading', text: 'Reading GitHub' }),
      h('p', { text: 'Agents read GitHub through gh-gate and need no login of their own.' }), body, notice,
      h('p', { class: 'f6 color-fg-muted mt-3 mb-0' }, 'To allow a single repository, press Always allow reading when an agent asks for it, or ',
        h('a', { href: '#/settings/automatic-approvals', text: 'add a rule' }), '. Job logs always need their own permission, because they can contain secrets.')));

  const row = (key, title, text) => {
    const on = catalog.reads[key] === true;
    return h('div', { class: 'gg-read-setting', 'data-read-setting': key },
      h('div', null, h('strong', { id: `gg-read-${key}`, text: `${title}: ${on ? 'on' : 'off'}` }), h('p', { class: 'mb-2 color-fg-muted', text })),
      h('button', { type: 'button', class: 'btn', 'aria-describedby': `gg-read-${key}`, disabled: busy || confirming, onclick: () => key === 'all' && !on ? ask() : save({ [key]: !on }) }, on ? 'Turn off' : 'Turn on'));
  };
  function ask() { confirming = true; message = ''; render(); body.querySelector('[data-read-cancel]').focus(); }
  function cancel() { confirming = false; render(); body.querySelector('[data-read-setting="all"] button').focus(); }

  function render() {
    if (disposed) return;
    notice.className = `mt-3 mb-0${failed ? ' color-fg-danger' : ''}`;
    notice.textContent = message; notice.hidden = !message;
    if (!catalog) { body.replaceChildren(); return; }
    body.replaceChildren(
      row('public', 'Public repositories without asking', 'gh-gate reads them without your login, so an agent sees only what everybody can see.'),
      row('all', 'All repositories without asking, also private ones', 'Everything your GitHub login can read: private code with its full history, issues, pull requests, releases, and the projects of every owner. Not job logs. Only repositories on your list of allowed repositories, if you made one.'),
      ...(confirming ? [h('div', { class: 'gg-confirm', role: 'group', 'aria-labelledby': 'gg-read-confirm-title', 'aria-describedby': 'gg-read-confirm-text', 'data-read-confirm': '',
        onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); } } },
      h('p', { id: 'gg-read-confirm-title', class: 'text-bold mb-1', text: 'Let every agent read all your private code?' }),
      h('p', { id: 'gg-read-confirm-text', class: 'mb-2', text: 'Any agent that can reach gh-gate could then read everything your GitHub login can see, without asking you: private code with its full history, issues, pull requests, releases, and projects with items from all repositories. This includes repositories of your employer or clients. That includes an agent that a web page, an issue or a file has misled, and gh-gate does not control where an agent sends what it reads.' }),
      h('button', { type: 'button', class: 'btn btn-danger mr-2', 'data-read-confirm-save': '', disabled: busy, onclick: () => save({ all: true }) }, 'Let agents read everything'),
      h('button', { type: 'button', class: 'btn', 'data-read-cancel': '', disabled: busy, onclick: cancel }, 'Cancel'))] : []));
  }

  async function load() { const data = await api('GET', READ_SETTINGS_PATH); catalog = data?.reads && typeof data.reads === 'object' ? data : null; }
  async function save(change) {
    if (busy || !catalog) return;
    const key = Object.keys(change)[0];
    busy = true; message = 'Saving...'; failed = false; render();
    try {
      catalog = await api('PUT', `${READ_SETTINGS_PATH}/reads`, { revision: catalog.revision, public: catalog.reads.public, all: catalog.reads.all, ...change });
      if (disposed) return;
      message = 'Saved. It applies from the next request on.';
    } catch (e) {
      if (disposed) return;
      if (e?.status === 401) { disposed = true; onSignedOut(e); return; }
      failed = true; message = e?.status === 409 ? 'The settings changed in another window. They are loaded again; nothing was saved.' : `Could not save: ${e?.message ?? e}. Nothing was changed.`;
      if (e?.status === 409) await load().catch(() => {});
    }
    busy = false; confirming = false; render();
    body.querySelector(`[data-read-setting="${key}"] button`)?.focus();
  }

  load().then(() => { if (!catalog) message = 'This gh-gate service cannot change these settings yet. Update gh-gate, then reload.'; render(); })
    .catch((e) => { if (disposed) return; if (e?.status === 401) { disposed = true; onSignedOut(e); return; } failed = true; message = `Could not load these settings: ${e?.message ?? e}`; render(); });
  render();
  return { element, dispose() { disposed = true; } };
}
