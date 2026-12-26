// gh-gate's own settings: appearance (local to this browser) and how long resolved requests are
// kept (saved by the daemon). Nothing is saved without an explicit button, and a shorter
// retention, which deletes requests at once, needs a second confirmation that names the days.
import { createReadSettings } from './read-settings.js';

const DEFAULT_CHOICES = [7, 30, 90, 365, null];

export const retentionChoiceLabel = (days) => days === null ? 'Keep forever' : days === 365 ? '1 year' : `${days} day${days === 1 ? '' : 's'}`;
const daysText = (days) => days === 365 ? '365 days (1 year)' : `${days} day${days === 1 ? '' : 's'}`;
const validDays = (value) => value === null || (Number.isSafeInteger(value) && value > 0 && value <= 36500);
/** True when switching from current to next deletes requests that the current setting keeps. */
export const retentionIsShorter = (current, next) => next !== null && (current === null || next < current);

export function createSettingsView({ app, h, api, icon, setHeaderStatus, errorPage }) {
  let disposed = false, saved, choices = DEFAULT_CHOICES, selected, busy = false, confirming = false, message = '', failed = false;
  const mode = document.documentElement.getAttribute('data-color-mode');
  const appearance = mode === 'light' || mode === 'dark' ? mode : 'system';
  const radio = (name, value, checked, text, extra = {}) => h('label', { class: 'gg-choice' },
    h('input', { type: 'radio', name, value, checked, ...extra }), h('span', { text }));

  const appearanceSection = h('section', { class: 'gg-card gg-settings-section', 'aria-labelledby': 'gg-settings-appearance' },
    h('div', { class: 'gg-card-body' },
      h('h2', { id: 'gg-settings-appearance', text: 'Appearance' }),
      h('p', { text: 'Applies to this browser only. System follows your Mac.' }),
      h('fieldset', { class: 'gg-choice-list' }, h('legend', { class: 'gg-visually-hidden', text: 'Appearance' }),
        [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([value, text]) =>
          radio('gg-settings-appearance', value, value === appearance, text, { 'data-appearance-control': '' })))));

  const retentionChoices = h('fieldset', { class: 'gg-choice-list', 'data-retention-choices': '' });
  const save = h('button', { type: 'button', class: 'btn btn-primary', 'data-retention-save': '', onclick: () => request() }, 'Save');
  // An inline confirmation, not a modal: a named group that Escape closes, returning focus to Save.
  const confirmBox = h('div', { class: 'gg-confirm', role: 'group', 'aria-labelledby': 'gg-retention-confirm-title', 'aria-describedby': 'gg-retention-confirm-text', 'data-retention-confirm': '', hidden: true,
    onkeydown: (e) => { if (e.key === 'Escape' && confirming) { e.preventDefault(); e.stopPropagation(); confirming = false; render(); save.focus(); } } });
  const notice = h('p', { class: 'mt-3 mb-0', role: 'status', 'data-retention-notice': '' });
  const current = h('p', { 'data-retention-current': '' });
  const saveReason = h('span', { class: 'f6 color-fg-muted ml-2', 'data-retention-reason': '' });
  const retentionSection = h('section', { class: 'gg-card gg-settings-section', 'aria-labelledby': 'gg-settings-retention' },
    h('div', { class: 'gg-card-body' },
      h('h2', { id: 'gg-settings-retention', text: 'History retention' }),
      h('p', { text: 'How long gh-gate keeps resolved requests (completed, rejected, cancelled and failed) in History. Older ones are deleted for good, with their audit details. Pending requests and requests that are executing are never deleted.' }),
      current, retentionChoices, h('div', { class: 'd-flex flex-items-center' }, save, saveReason), confirmBox, notice));

  const automaticSection = h('section', { class: 'gg-card gg-settings-section', 'aria-labelledby': 'gg-settings-automatic' },
    h('div', { class: 'gg-card-body' },
      h('h2', { id: 'gg-settings-automatic', text: 'Automatic approvals' }),
      h('p', { text: 'Repository rules that let chosen operations run without asking you.' }),
      h('a', { class: 'gg-pill', href: '#/settings/automatic-approvals' }, icon('shield-check', 'octicon-muted', 14), 'Manage automatic approvals')));

  const reading = createReadSettings({ h, api, onSignedOut: (e) => { if (!disposed) { disposed = true; errorPage(app, e); } } });

  app.replaceChildren(h('div', { class: 'gg-chrome' },
    h('div', { class: 'gg-chrome-head' }, h('div', null, h('h1', { class: 'gg-chrome-title', text: 'Settings' }))),
    appearanceSection, retentionSection, reading.element, automaticSection));

  function render() {
    if (disposed) return;
    if (saved === undefined) {
      current.textContent = failed ? '' : 'Loading the current setting...';
      retentionChoices.replaceChildren();
      save.hidden = true;
    } else {
      current.replaceChildren('Now: ', h('strong', { text: saved === null ? 'keep resolved requests forever' : `delete resolved requests after ${daysText(saved)}` }), '.');
      if (!retentionChoices.childElementCount) {
        retentionChoices.replaceChildren(h('legend', { class: 'gg-visually-hidden', text: 'Keep resolved requests for' }),
          ...choices.map((days) => radio('gg-settings-retention', days === null ? 'forever' : String(days), days === selected, retentionChoiceLabel(days),
            { onchange: () => { selected = days; confirming = false; message = ''; render(); } })));
      }
      for (const input of retentionChoices.querySelectorAll('input')) { input.disabled = busy; input.checked = input.value === (selected === null ? 'forever' : String(selected)); }
      save.hidden = false;
save.disabled = busy || selected === saved || confirming;
    saveReason.textContent = !busy && !confirming && selected === saved ? 'Choose another period to save it.' : '';
    }
    confirmBox.hidden = !confirming;
    if (confirming) {
      const cancel = h('button', { type: 'button', class: 'btn', 'data-retention-cancel': '', onclick: () => { confirming = false; render(); save.focus(); } }, 'Cancel');
      confirmBox.replaceChildren(
        h('p', { id: 'gg-retention-confirm-title', class: 'text-bold mb-1', text: `Delete resolved requests older than ${daysText(selected)}?` }),
        h('p', { id: 'gg-retention-confirm-text', class: 'mb-2', text: `Saving this deletes every completed, rejected, cancelled or failed request older than ${daysText(selected)} now, and keeps doing so from then on. This cannot be undone. Pending requests are never deleted.` }),
        h('div', { class: 'd-flex flex-wrap', role: 'group' },
          h('button', { type: 'button', class: 'btn btn-danger mr-2', 'data-retention-confirm-save': '', disabled: busy, onclick: () => request(true) }, `Delete older than ${daysText(selected)} and save`), cancel));
    }
    notice.className = `mt-3 mb-0${failed ? ' color-fg-danger' : ''}`;
    notice.textContent = message;
  }

  async function request(confirmed = false) {
    if (busy || saved === undefined || selected === saved) return;
    if (retentionIsShorter(saved, selected) && !confirmed) {
      confirming = true; message = ''; render();
      confirmBox.querySelector('[data-retention-cancel]')?.focus();
      return;
    }
    busy = true; message = 'Saving...'; failed = false; render();
    try {
      const result = await api('PUT', '/api/settings', { historyRetentionDays: selected });
      if (disposed) return;
      saved = validDays(result?.historyRetentionDays) ? result.historyRetentionDays : selected;
      selected = saved; confirming = false;
      const deleted = Number.isSafeInteger(result?.deleted) && result.deleted > 0 ? result.deleted : 0;
      message = result?.postponed === true
        ? 'Saved. Nothing was deleted yet: the clock of this Mac changed by more than a day, so gh-gate waits about an hour before it deletes anything.'
        : `Saved. ${deleted ? `${deleted} resolved request${deleted === 1 ? ' was' : 's were'} deleted.` : 'No requests were deleted.'}`;
      setHeaderStatus('');
    } catch (e) {
      if (disposed) return;
      if (e?.status === 401) { disposed = true; errorPage(app, e); return; }
      failed = true; message = `Could not save: ${e?.message ?? e}. The previous setting is unchanged.`;
    }
    busy = false; render();
    if (!disposed) save.focus();
  }

  api('GET', '/api/settings').then((data) => {
    if (disposed) return;
    const list = Array.isArray(data?.choices) ? data.choices.filter(validDays) : [];
    choices = list.length ? [...new Set(list)] : DEFAULT_CHOICES;
    saved = validDays(data?.historyRetentionDays) ? data.historyRetentionDays : null;
    if (!choices.includes(saved)) choices = [...choices, saved];
    selected = saved;
    render();
  }).catch((e) => {
    if (disposed) return;
    if (e?.status === 401) { disposed = true; errorPage(app, e); return; }
    failed = true; message = e?.status === 404 ? 'This gh-gate daemon cannot change history retention yet. Update gh-gate, then reload.' : `Could not load settings: ${e?.message ?? e}`;
    render();
  });
  render();
  return { dispose() { disposed = true; reading.dispose(); } };
}
