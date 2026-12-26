// Primer's auto mode follows the OS in CSS, including changes while this page is open.
// Keep this module independent of request state, authentication and approval actions.
// Every control marked data-appearance-control (the top bar select and the Settings page
// choices, which are created later) reads and writes the same bounded preference.
const STORAGE_KEY = 'gh-gate.appearance';
const normalize = (value) => value === 'light' || value === 'dark' ? value : 'system';

function sync(preference) {
  for (const control of document.querySelectorAll('[data-appearance-control]')) {
    if (control.type === 'radio') control.checked = control.value === preference;
    else control.value = preference;
  }
}

function apply(value) {
  const preference = normalize(value);
  document.documentElement.setAttribute('data-color-mode', preference === 'system' ? 'auto' : preference);
  sync(preference);
  return preference;
}

let stored;
try { stored = window.localStorage.getItem(STORAGE_KEY); } catch { /* Storage may be disabled. */ }
apply(stored);

document.addEventListener('change', (event) => {
  const control = event.target;
  if (!(control instanceof Element) || !control.matches('[data-appearance-control]')) return;
  if (control.type === 'radio' && !control.checked) return;
  const preference = apply(control.value);
  try { window.localStorage.setItem(STORAGE_KEY, preference); } catch { /* The current tab still works. */ }
});

window.addEventListener('storage', (event) => {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  try {
    if (event.storageArea !== window.localStorage) return;
  } catch { return; }
  // removeItem and clear both restore System; never write back and echo across tabs.
  apply(event.key === null ? null : event.newValue);
});
