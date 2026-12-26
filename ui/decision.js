// The parts of the decision bar that every review page shares: the one-second guard on Approve, the
// reject form and moving focus to the bar.

/** How long Approve ignores clicks and keys after what it approves appears, changes or regains focus. */
const APPROVE_GUARD_MS = 1000;
/**
 * The press that gives the window its focus begins at the same moment, before or after the focus event. One that
 * begins later than this was aimed at whatever had the focus before. In Safari, the second click of a double click
 * that closed another app's window came 58 ms after the focus or later.
 */
const FOCUS_PRESS_MS = 30;

let currentGuard = null;
/**
 * What a guard's `sync` calls the content on screen. The daemon's revision covers what it read from
 * GitHub, not the saved draft, so the draft and everything else that is approved goes in as well.
 */
export const contentKey = (...parts) => JSON.stringify(parts);

const startOf = (event) => event.timeStamp > 0 ? Math.min(event.timeStamp, performance.now()) : performance.now();
// A key held for other keys, as VoiceOver's Control and Option are, and any mouse button but the main one press nothing.
const MODIFIERS = new Set(['Control', 'Alt', 'Shift', 'Meta', 'CapsLock', 'Fn', 'AltGraph']);
const isKey = (event) => event.type.startsWith('key');
const pressesNothing = (event) => isKey(event) ? MODIFIERS.has(event.key) : event.button > 0;

/**
 * The presses that are going on and could become a click, with when each began: anywhere in the window, and on a
 * button of the guard. Each mouse, finger and key is a press of its own, which only its own release ends.
 */
const inWindow = new Map(), onButton = new Map(), ending = new Map();
/** A press that is older than this when another one begins has ended, and its release was never reported. */
const STUCK_MS = 3000;
const CLICK_KEYS = new Set(['Enter', ' ']);
const pressOf = (event) => isKey(event) ? `key ${event.code || event.key}` : ['touch', 'pen'].includes(event.pointerType) ? `${event.pointerType} ${event.pointerId}` : 'mouse';
const pointers = (presses) => [...presses.keys()].filter((press) => !press.startsWith('key '));
/**
 * True while the last press was made by a helper such as VoiceOver: its mousedown has the number 0 in the series of
 * clicks, where every mouse press has 1 or more. Its click has 0 in Safari and 1 in Chrome.
 */
let byHelper = false;
function endPress(presses = [...inWindow.keys(), ...onButton.keys()]) {
  for (const press of presses) { clearTimeout(ending.get(press)); for (const map of [inWindow, onButton, ending]) map.delete(press); }
}
function notePress(event) {
  if (pressesNothing(event) || byHelper || (isKey(event) && !CLICK_KEYS.has(event.key))) return;
  if (event.type === 'mousedown' && pointers(onButton).length) return; // belongs to the pointerdown before it
  const press = pressOf(event);
  if (event.repeat) { if (!onButton.has(press)) onButton.set(press, 0); return; } // held since before it reached this button
  onButton.set(press, startOf(event));
}
// The click follows the release, on a touch screen a moment later.
function noteRelease(event) {
  // The Mac does not report the release of a key pressed with Command, only that of Command itself.
  const released = event.type === 'keyup' && event.key === 'Meta' ? [...inWindow.keys(), ...onButton.keys()].filter((press) => press.startsWith('key ')) : pressesNothing(event) ? [] : [pressOf(event)];
  for (const press of released) if (inWindow.has(press) || onButton.has(press)) { clearTimeout(ending.get(press)); ending.set(press, setTimeout(() => endPress([press]), 100)); }
}

function noteWindowPress(event) {
  if (pressesNothing(event)) return;
  if (event.type !== 'click') {
    byHelper = event.type === 'mousedown' && event.detail === 0;
    if (byHelper) endPress([...pointers(inWindow), ...pointers(onButton)]);
    // The first finger on the screen: no other one is there any more, also when its release was never reported.
    if (event.type === 'pointerdown' && event.isPrimary) endPress([...inWindow.keys(), ...onButton.keys()].filter((press) => press.startsWith(`${event.pointerType} `)));
  }
  const began = startOf(event);
  if (event.type !== 'click' && !event.repeat && (!isKey(event) || CLICK_KEYS.has(event.key))) {
    endPress([...new Map([...onButton, ...inWindow])].filter(([, since]) => began - since >= STUCK_MS).map(([press]) => press));
  }
  if (currentGuard?.allows(event)) return;
  // A mousedown belongs to the pointerdown before it, a click to the press that it ends. Without one a click is a press
  // of its own, as helpers make it.
  const goingOn = event.type === 'click' ? inWindow.size > 0 : event.type === 'mousedown' && pointers(inWindow).length > 0;
  const elsewhere = (event.type === 'mousedown' || (event.type === 'click' && !goingOn)) && continuesElsewhere(event), unfocused = !goingOn && lacksFocus();
  if (event.type !== 'click' && !event.repeat && !goingOn && !byHelper && (!isKey(event) || CLICK_KEYS.has(event.key))) {
    const press = pressOf(event); endPress([press]); inWindow.set(press, began);
  }
  if (elsewhere || unfocused) currentGuard?.hold();
  // The start of a press that is going on has decided already, or came before the focus.
  currentGuard?.press(goingOn ? 0 : began);
}

// The last mouse press the page saw: its number in a series of quick clicks, when and where on the screen.
let lastClick = { count: 0, at: 0, x: 0, y: 0 };
/** Longer than the slowest double click that a system can be set to: how far apart two presses of one series can be. */
const SERIES_MS = 10_000;
/** The presses of a double click are at nearly the same place. */
const SERIES_PX = 5;
/**
 * True for the second click of a double click whose first one went to another window, for example one that this click
 * closed. The browser counts the series over all windows, and the page may get no focus event for it at all.
 */
function continuesElsewhere(event) {
  const count = event.detail, at = startOf(event), { screenX: x, screenY: y } = event, seen = lastClick;
  if (count < 1) return false;
  lastClick = { count, at, x, y };
  return count > 1 && !(seen.count === count - 1 && at - seen.at < SERIES_MS && Math.abs(x - seen.x) <= SERIES_PX && Math.abs(y - seen.y) <= SERIES_PX);
}

/** Another app is active. Only the first press is held for it: VoiceOver and other helpers may always press like this. */
let unfocusedHeld = false;
function lacksFocus() {
  if (unfocusedHeld || !globalThis.document || document.hasFocus()) return false;
  return unfocusedHeld = true;
}

// Since when the page can be seen; null while it is hidden, for example in another tab or fully covered.
const visible = () => globalThis.document?.visibilityState === 'visible';
let visibleSince = visible() ? performance.now() : null;

/**
 * Says next to Approve why a press did nothing, and when the next one works. One element for the life of the
 * page and outside of its content: a screen reader announces only changes of a status that is already there, and
 * no button may move under the pointer. A press goes through it to what is below.
 */
const waitNote = {
  element: null, button: null, timer: null,
  /** Empty and on the page from the start: VoiceOver can miss the first text of an element that comes with it. */
  prepare() {
    if (this.element || !globalThis.document) return;
    this.element = document.createElement('div');
    this.element.className = 'gg-approve-wait'; this.element.setAttribute('role', 'status');
    document.body.append(this.element);
    for (const type of ['scroll', 'resize']) window.addEventListener(type, () => this.place(), { capture: true, passive: true });
  },
  show(text, button) {
    if (!this.element) return;
    clearTimeout(this.timer);
    this.button = button; this.element.textContent = text; this.place();
  },
  /** After the wait: says so to the one who pressed, for a moment. */
  ready(button) {
    this.show('Approve works now. Press it again.', button);
    this.timer = setTimeout(() => this.clear(), 4000);
  },
  clear() { clearTimeout(this.timer); this.button = null; if (this.element) this.element.textContent = ''; },
  place() {
    if (!this.button) return;
    if (!this.button.isConnected) return this.clear();
    const box = this.button.getBoundingClientRect(), style = this.element.style;
    style.right = `${Math.max(8, document.documentElement.clientWidth - box.right)}px`;
    // Above the button, or below it at the top of the window.
    if (box.top > 60) { style.bottom = `${window.innerHeight - box.top + 8}px`; style.top = 'auto'; } else { style.top = `${box.bottom + 8}px`; style.bottom = 'auto'; }
  },
};

/**
 * One per opened page. `sync(buttons, key)` runs after every change of a button's disabled state;
 * `key` names the exact content the buttons approve (contentKey). The guard starts when
 * that content first becomes approvable, when it changes, when the page becomes visible, and when the window
 * regains focus, unless the page was visible with this content for longer than the guard already. After such a focus
 * the first press decides: one that began with the focus counts, a later one was meant for another window or app.
 * It also starts at a press that continues a double click made elsewhere, and at the first press without the focus.
 * Some helpers give the window the focus anew for every press, so each would be held: after a held press on Approve
 * and "Approve works now", the next click that comes without a mouse, finger or key counts, if nothing changed since.
 * During it the buttons keep their place, carry aria-disabled, and a click reaches no handler; waitNote says so.
 */
export function createApproveGuard() {
  let buttons = [], shownKey = null, shownSince = 0, until = 0, timer = null, pressed = null, focusedAt = null, promisedAt = null;
  waitNote.prepare(); waitNote.clear();
  const guarded = new WeakSet();
  /** Says that the next press works, and keeps to it (see allows). */
  const promise = (button) => { promisedAt = performance.now(); waitNote.ready(button); };
  const blocked = (event) => {
    if (allows(event)) { promisedAt = null; return waitNote.clear(); }
    // A click made during the second stays ignored when a busy page delivers it later, and so does
    // one whose press began before the second was over.
    const waiting = performance.now() < until;
    if (!waiting && startOf(event) >= until && ![...onButton.values()].some((began) => began < until)) return waitNote.clear();
    event.preventDefault(); event.stopImmediatePropagation();
    if (!waiting) return promise(event.currentTarget);
    pressed = event.currentTarget;
    waitNote.show('One moment... This page has only just appeared or changed. Approve works in a second.', pressed);
  };
  function paint() {
    const wait = until - performance.now();
    for (const button of buttons) {
      if (wait > 0 && !button.disabled) button.setAttribute('aria-disabled', 'true'); else button.removeAttribute('aria-disabled');
    }
    clearTimeout(timer);
    if (wait > 0) timer = setTimeout(paint, wait);
    else if (pressed) {
      const button = buttons.includes(pressed) ? pressed : buttons.find((other) => other.isConnected);
      pressed = null;
      if (button && !button.disabled) promise(button); else waitNote.clear();
    }
  }
  const allows = (event) => promisedAt !== null && event.type === 'click' && (event.detail === 0 || byHelper) && inWindow.size === 0 && onButton.size === 0
    && startOf(event) >= promisedAt && buttons.some((button) => button.contains(event.target));
  function restart() { focusedAt = null; until = performance.now() + APPROVE_GUARD_MS; paint(); }
  /** The first press anywhere in the window after the focus; `began`: when it started. */
  function press(began) {
    if (focusedAt === null) return;
    const focus = focusedAt; focusedAt = null;
    if (began - focus > FOCUS_PRESS_MS && began - focus < APPROVE_GUARD_MS) { until = Math.max(until, focus + APPROVE_GUARD_MS); paint(); }
  }
  function refocus(at = performance.now()) {
    const steady = visible() && visibleSince !== null && shownKey !== null && performance.now() - Math.max(visibleSince, shownSince) > APPROVE_GUARD_MS;
    if (steady) focusedAt = at; else restart();
  }
  const guard = {
    sync(next, key) {
      buttons = [].concat(next).filter(Boolean);
      for (const button of buttons) if (!guarded.has(button)) {
        guarded.add(button); button.addEventListener('click', blocked, true);
        for (const type of ['pointerdown', 'mousedown', 'keydown']) button.addEventListener(type, notePress, true);
      }
      const approvable = buttons.some((button) => !button.disabled);
      if (!approvable || key !== shownKey) promisedAt = null;
      if (!approvable) { pressed = null; waitNote.clear(); }
      if (key !== shownKey) { shownKey = approvable ? key : null; shownSince = performance.now(); }
      else return paint();
      if (approvable) restart(); else paint();
    },
    refocus, press, allows,
    /** The page was hidden or put away: what was said then is over. */
    restart() { promisedAt = null; restart(); },
    /** The press that is just beginning was meant for something else. */
    hold: restart,
  };
  currentGuard = guard;
  return guard;
}
globalThis.window?.addEventListener('focus', (event) => { if (event.target !== window) return; unfocusedHeld = false; currentGuard?.refocus(startOf(event)); });
// Before the handlers of the page's own buttons.
for (const type of ['pointerdown', 'mousedown', 'keydown', 'click']) globalThis.window?.addEventListener(type, noteWindowPress, true);
// Back to a page that the browser kept as it was.
globalThis.window?.addEventListener('pageshow', (event) => { if (event.persisted) { visibleSince = visible() ? performance.now() : null; currentGuard?.restart(); } });
globalThis.window?.addEventListener('hashchange', () => waitNote.clear());
globalThis.document?.addEventListener('visibilitychange', () => {
  visibleSince = visible() ? performance.now() : null;
  if (visibleSince !== null) currentGuard?.restart(); else endPress();
});
for (const type of ['pointerup', 'pointercancel', 'mouseup', 'keyup']) globalThis.window?.addEventListener(type, noteRelease, true);
// A menu takes the release of the press that opened it.
globalThis.window?.addEventListener('contextmenu', () => endPress(), true);
// The release of a key held while switching to another app goes there.
globalThis.window?.addEventListener('blur', () => { endPress(); unfocusedHeld = false; lastClick = { count: 0, at: 0, x: 0, y: 0 }; });

/** Editable first words for a rejection; they only fill the box. */
export const REJECT_STARTERS = Object.freeze(['Wrong branch', 'Split this up', 'Not now', 'Contains private data']);

/**
 * The reject form of every decision bar. `onReject(reason)` gets a reason that is not blank, `onClose()`
 * runs for "Don't reject", `onInput(text)` keeps the page's own copy. Returns { form, reason }.
 */
export function createRejectForm({ h, value = '', open = false, disabled = false, submitLabel = 'Reject request', submitProps = {}, onInput, onReject, onClose }) {
  const error = h('p', { class: 'note color-fg-danger mt-1 mb-0', id: 'gg-reject-error', hidden: true, text: 'A reason is required.' });
  const changed = () => { if (reason.value.trim()) showError(false); onInput(reason.value); };
  const showError = (on) => {
    error.hidden = !on;
    if (on) { reason.setAttribute('aria-invalid', 'true'); reason.setAttribute('aria-describedby', 'gg-reject-error'); }
    else { reason.removeAttribute('aria-invalid'); reason.removeAttribute('aria-describedby'); }
  };
  const reason = h('textarea', { class: 'form-control width-full', id: 'gg-reject-reason', rows: '3', value, disabled, 'aria-label': 'Rejection reason', 'aria-required': 'true',
    placeholder: 'Why are you rejecting this request? The agent will see this reason.', oninput: changed });
  const starters = REJECT_STARTERS.map((text) => h('button', { type: 'button', class: 'btn btn-sm', disabled, 'data-reject-starter': '', onclick: () => {
    // Text already typed is kept.
    reason.value = reason.value.trim() ? `${reason.value.trimEnd()}\n${text}` : text;
    changed(); reason.focus();
  } }, text));
  const form = h('form', { class: 'gg-decision-form', hidden: !open, onsubmit: (event) => {
    event.preventDefault();
    if (disabled) return;
    const text = reason.value.trim();
    showError(!text);
    if (text) onReject(text); else reason.focus();
  } },
  h('label', { class: 'text-bold f6 d-block mb-1', for: 'gg-reject-reason', text: 'Rejection reason' }),
  h('div', { class: 'gg-reject-starters mb-2', role: 'group', 'aria-label': 'Start the reason with' }, starters),
  reason, error,
  h('div', { class: 'd-flex flex-justify-end mt-2' },
    h('button', { type: 'button', class: 'btn mr-2', disabled, onclick: onClose }, "Don't reject"),
    h('button', { type: 'submit', class: 'btn', disabled, ...submitProps }, submitLabel)));
  return { form, reason };
}

/**
 * A button label whose middle part is only for screen readers on a phone, so the bar's buttons fit
 * in one row there (`.gg-label-rest` in ui/app.css). The accessible name stays complete.
 */
export const shortLabel = (h, first, rest, end = '') => [first, h('span', { class: 'gg-label-rest', text: rest }), end];

/**
 * Redraws a page without taking the focus or the caret from a control with an id, or from the
 * result: letters typed into a box that lost its focus would act as shortcuts.
 */
export function keepFocus(root, redraw) {
  const doc = root.ownerDocument, active = root.contains(doc.activeElement) ? doc.activeElement : null;
  const id = active?.id, outcome = active?.hasAttribute('data-outcome');
  const caret = active && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
  // A control without an id is found again by its name, when only one has it.
  const name = !id && active?.getAttribute('aria-label');
  redraw();
  if (doc.activeElement && doc.activeElement !== doc.body) return;
  const named = name ? [...root.querySelectorAll(active.tagName)].filter((el) => el.getAttribute('aria-label') === name) : [];
  const next = id && id !== root.id ? doc.getElementById(id) : named.length === 1 ? named[0] : outcome ? root.querySelector('[data-outcome]') : null;
  if (!next) return;
  if (outcome) next.setAttribute('tabindex', '-1');
  next.focus({ preventScroll: true });
  if (caret) next.setSelectionRange?.(...caret);
}

/** Moves focus to the decision bar, never to a button in it. False without a bar (a resolved request). */
export function focusDecision(root = document) {
  const bar = root.querySelector('section[aria-label="Review decision"]');
  if (!bar) return false;
  bar.setAttribute('tabindex', '-1');
  bar.focus(); bar.scrollIntoView({ block: 'nearest' });
  return true;
}

/**
 * After a decision, or when its outcome arrives by polling: the page is long and the bar is at its
 * end, so go to the top and focus the result (the element marked data-outcome).
 */
export function showOutcome(root) {
  // A state without its own box is named in the heading.
  const box = root.querySelector('[data-outcome]') ?? root.querySelector('.gg-page-heading');
  root.ownerDocument.defaultView.scrollTo(0, 0);
  if (!box) return;
  box.setAttribute('tabindex', '-1');
  box.focus({ preventScroll: true }); box.scrollIntoView?.({ block: 'nearest' });
}
