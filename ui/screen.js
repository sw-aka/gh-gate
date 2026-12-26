// Shared scaffolding of every request page: the identity line under the title, the status pill, the
// "Changes after approval" table, the consequence notice, the decision bar parts and small display
// helpers.
//
// Everything here builds nodes with the page's own `h` (text is always inserted as text nodes) and
// passes agent and GitHub text through `revealHidden`, so hidden characters stay visible.
import { autoMergeNotice, isDangerous, noticeOf, riskOf } from './risk.js';
import { isolatedText, nameDisplay, prHeadRef } from './names.js';
import { REACTIONS } from './review-render.js';

/**
 * The page's own row name for a reaction. The heart is written with an invisible character, which is marked in every
 * name from GitHub or an agent, but not in this fixed text. Only the page can make such an object: a saved name that
 * reads the same is a text.
 */
class ReactionRow {
  constructor(reaction, rest) { this.own = `Your ${reaction.join(' ')} reaction`; this.rest = rest; }
  toString() { return this.own + this.rest; }
}
/** `rest` is shown as any other name. */
export const reactionRow = (content, rest = '') => Object.hasOwn(REACTIONS, content) ? new ReactionRow(REACTIONS[content], rest) : `Your ${content} reaction${rest}`;

// ---------------------------------------------------------------------------------------------
// Screen hooks: what a screen module tells the shared parts about its request types.

const HOOKS = new Map();

/**
 * Registers hooks for request types. Hooks receive (req, draft) and return:
 *   identity: { actor?: { login }, others?: [{ role, login }], object?: string } to replace parts of the
 *             identity line (the acting account, other accounts by their role, the object).
 *   notice:   a consequence sentence for the notice under the title, or null for none. Replaces the
 *             default sentence of ui/risk.js.
 *   title:    the page title (and the words after "Approve: " unless approveLabel says otherwise).
 *   approveLabel: the whole text of the Approve button.
 * And one plain object, not a function:
 *   fields:   { [key]: { label?, hint?, choices?: { [value]: label } } } human labels for the
 *             request's options and their choices; the values sent to the daemon stay the same.
 * Register at module load; app.js imports every screen module before the first render.
 */
export function registerScreen(types, hooks) {
  for (const type of [].concat(types)) {
    const before = HOOKS.get(type) ?? {};
    HOOKS.set(type, { ...before, ...hooks, ...(hooks.fields || before.fields ? { fields: { ...before.fields, ...hooks.fields } } : {}) });
  }
}
export const screenHooks = (type) => HOOKS.get(type) ?? {};
// Deletions whose object is named by an option: the page puts the name after these words.
registerScreen(['secret.delete', 'variable.delete', 'cache.delete'], { title: (req, draft) => {
  const noun = chosenObject(req, draft)?.noun;
  return noun ? `Delete ${noun}` : null;
} });

/** The page title of a request: the screen hook's, else `fallback` (the operation's own title). */
export function registeredTitle(req, draft, fallback) {
  const title = screenHooks(req?.type).title?.(req, draft);
  return typeof title === 'string' && title ? title : fallback;
}
/** The Approve button text from the screen hook, or null to keep the default. */
export function screenApproveLabel(req, draft) {
  const label = screenHooks(req?.type).approveLabel?.(req, draft);
  return typeof label === 'string' && label ? label : null;
}
/** A field of the operation with the screen's label and hint; the key and the choices' values stay as they are. */
export function screenField(type, f) {
  const extra = screenHooks(type).fields?.[f?.key];
  if (!extra) return f;
  return { ...f, ...(extra.label ? { label: extra.label } : {}), ...(extra.hint ? { hint: extra.hint } : {}) };
}
/** The text of one choice of a field: the screen's human label, else the value itself. */
export const screenChoice = (type, key, value) => screenHooks(type).fields?.[key]?.choices?.[value] ?? value;

// ---------------------------------------------------------------------------------------------
// Plain text shared by every screen.

/** Shown with an option whose change reloads the GitHub details on save. */
export const RELOAD_HINT = 'Saving reloads the GitHub details.';
/** One line under the decision bar that tells Reject from Cancel request. */
export const DECISION_HELP = 'Reject tells the agent no and sends your reason. Cancel request withdraws it without a verdict.';
/** Tooltip of the "Edited" pill. */
export const EDITED_TITLE = 'You changed this from what the agent asked for.';

/** "comment 90": ids that are not issue or pull request numbers are written out, never as "#90". */
export const idRef = (kind, id) => `${kind} ${String(id ?? '')}`.trim();
export const commentRef = (id) => idRef('comment', id);

const NOUNS = { issue: 'issue', pr: 'pull request', discussion: 'discussion', comment: 'comment', label: 'label', milestone: 'milestone', release: 'release',
  branch: 'branch', tag: 'tag', run: 'run', workflow: 'workflow', cache: 'cache', variable: 'variable', secret: 'secret' };

/**
 * What a secret, variable or cache request acts on. Its name is one of the options, not the target:
 * { noun, name, env }, with a null name for a cache request that takes every match. Null for other types.
 */
export function chosenObject(req, draft = req?.operation?.draft) {
  const type = req?.type, text = (v) => typeof v === 'string' || typeof v === 'number' ? String(v) : '';
  if (type === 'secret.set') return req.secretSet?.intent?.name ? { noun: 'secret', name: text(req.secretSet.intent.name), env: text(req.secretSet.intent.env) } : null;
  if (['secret.delete', 'variable.set', 'variable.delete'].includes(type)) return draft?.name ? { noun: type.split('.')[0], name: text(draft.name), env: text(draft.env) } : null;
  if (type !== 'cache.delete' || !draft) return null;
  const saved = req.operation?.draft ?? {}, caches = req.operation?.snapshot?.actions?.caches;
  // The caches found for the saved options; an unsaved edit has none yet.
  const found = Array.isArray(caches) && ['cache', 'all', 'ref'].every((key) => draft[key] === saved[key]) ? caches : [];
  const keys = [...new Set(found.map((c) => text(c?.key)))];
  return { noun: found.length > 1 || (!found.length && draft.all) ? 'caches' : 'cache', name: keys.length === 1 ? keys[0] : draft.all ? null : text(draft.cache) || null, env: '' };
}

/** A name for a button: hidden characters marked, isolated, and cut in the middle when long. */
export function shortName(text, max = 60) {
  const chars = [...String(text ?? '')];
  return isolatedText(chars.length > max ? `${chars.slice(0, max - 13).join('')}…${chars.slice(-12).join('')}` : chars.join(''));
}

/** The title of the issue, pull request or discussion a request acts on, from its reviewed snapshot, or null. */
export function objectTitle(req) {
  const op = req?.operation, snap = op?.snapshot ?? {};
  if (!/^(issue|pr|discussion)\./.test(req?.type ?? '') || !/^\d+$/.test(String(op?.target ?? ''))) return null;
  const item = [snap.issue, snap.pr, snap.discussion].find((x) => typeof x?.title === 'string' && x.title && (x.number === undefined || String(x.number) === String(op.target)));
  return item ? item.title : null;
}

/**
 * The object a request acts on, as words: "issue #7", "pull request #42", "release v1.0.0",
 * "comment 90", or null when the request acts on the repository itself.
 */
export function objectLabel(req) {
  const op = req?.operation, type = String(req?.type ?? '');
  if (type === 'pr.create') return req.head ? `new pull request from ${prHeadRef(req)}` : 'new pull request';
  if (type === 'git.push' || type === 'tag.push') {
    const ref = String(op?.snapshot?.ref ?? op?.target ?? '');
    const m = /^refs\/(heads|tags)\/(.+)$/.exec(ref);
    return m ? `${m[1] === 'tags' ? 'tag' : 'branch'} ${m[2]}` : ref ? `${type === 'tag.push' ? 'tag' : 'branch'} ${ref}` : null;
  }
  const chosen = chosenObject(req);
  if (chosen) return `${chosen.noun}${chosen.name ? ` ${chosen.name}` : ''}${chosen.env ? ` in environment ${chosen.env}` : ''}`;
  if (!op || op.spec?.target === 'none' || op.target === '' || op.target == null) return null;
  const target = String(op.target), prefix = type.split('.')[0];
  if (prefix === 'repo' || prefix === 'stack' || prefix === 'project') return null;
  const noun = NOUNS[prefix];
  if (!noun) return target;
  return ['issue', 'pull request', 'discussion'].includes(noun) && /^\d+$/.test(target) ? `${noun} #${target}` : `${noun} ${target}`;
}

/** The account the daemon acts as, from the request's own evidence, else `fallback` (the signed-in account). */
export function actingAccount(req, fallback = null) {
  const snap = req?.operation?.snapshot ?? {};
  // Snapshots record it as actor or viewer, at the top or inside one block (repoEdit, labelClone.evidence...).
  const nested = Object.values(snap).flatMap((part) => (part && typeof part === 'object' ? [part.actor, part.viewer, part.evidence?.actor] : []));
  const pinned = [snap.actor, snap.viewer, ...nested, req?.prCreation?.plan?.viewer, req?.secretSet?.evidence?.actor].find((a) => a && typeof a.login === 'string' && a.login);
  return pinned ?? (fallback && typeof fallback.login === 'string' && fallback.login ? fallback : null);
}

/**
 * H1: the account the request's saved state was prepared for, against the account the daemon is
 * signed in as now. Null when they are the same, when either is unknown, or once the request ran.
 * Accounts are compared by id where both have one (a renamed account is the same account).
 */
export function accountMismatch(req, current, draft = req?.operation?.draft) {
  if (!req || req.status !== 'pending' || !current?.login) return null;
  const prepared = screenHooks(req.type).identity?.(req, draft)?.actor ?? actingAccount(req);
  if (!prepared?.login) return null;
  const same = Number.isSafeInteger(prepared.id) && Number.isSafeInteger(current.id) ? prepared.id === current.id
    : prepared.login.toLowerCase() === current.login.toLowerCase();
  return same ? null : { prepared: prepared.login, current: current.login };
}
/** The reason beside a disabled Approve for an account mismatch. */
export const accountMismatchReason = (m) => `Prepared for ${m.prepared}, but gh-gate is now signed in as ${m.current}. Refresh GitHub state.`;

/** Whether a request already ran or was closed: its tables say "Requested", not "After approval". */
export const isResolved = (req) => !!req && req.status !== 'pending';

// ---------------------------------------------------------------------------------------------
// Changes after approval: rows as data, one shared renderer.

/** Row tones: green for additions and edits, red for removals. */
export const TONES = Object.freeze({ add: 'add', edit: 'edit', remove: 'remove' });
/**
 * An after value that takes something away ("Deleted", "closed"): the row is red. Only the code that builds a row
 * can know this. The text cannot tell: a title may start with "Remove".
 */
class Removal { constructor(text) { this.text = text; } }
export const removed = (text) => new Removal(text);

/**
 * One row of the "Changes after approval" table.
 *   what     label of the row ("Title", "State").
 *   current  GitHub's value now; undefined or null when there is none.
 *   after    the value after approval.
 *   options  { tone: 'add' | 'edit' | 'remove', absent: text for a missing current value ("Does not exist"),
 *              keep: true to show the row even when current and after are equal }.
 * Without a tone the row is red when `after` is removed(text) or no value replaces a value, and green otherwise.
 */
export function changeRow(what, current, after, options = {}) {
  if (after instanceof Removal) return changeRow(what, current, after.text, { tone: 'remove', ...options });
  return { what, current, after, tone: options.tone, absent: options.absent, keep: options.keep === true };
}

/** Whether two values are the same change-wise: by what is sent, never by how it reads ("None" is not no value). */
export function sameValue(a, b) {
  const none = (v) => v == null || (Array.isArray(v) && !v.length);
  if (none(a) || none(b)) return none(a) && none(b);
  if (typeof a !== 'object' && typeof b !== 'object') return typeof a === 'boolean' || typeof b === 'boolean' ? a === b : String(a) === String(b);
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && (a[key] === b[key] || sameValue(a[key], b[key])));
}

/** Text form of a value in the changes table. */
export function displayValue(v) {
  if (v == null) return 'None';
  if (Array.isArray(v)) return v.map(displayValue).join(', ') || 'None';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'object') return JSON.stringify(v, null, 2);
  return String(v) || '(empty)';
}

/** The tone of a row: its own, else red when nothing replaces a value, else green. */
export function toneOf(row) {
  if (row.tone && TONES[row.tone]) return row.tone;
  if (sameValue(row.after, null) && !sameValue(row.current, null)) return 'remove';
  return row.current == null ? 'add' : 'edit';
}

/** Rows given as [what, current, after] arrays (the older form) or changeRow() objects. */
export const asChangeRow = (row) => Array.isArray(row) ? changeRow(row[0], row[1], row[2], { keep: row[4] === true }) : row;

// ---------------------------------------------------------------------------------------------
// Builders that need the page's DOM helpers.

/**
 * The shared parts with the page's helpers: `h` (element builder), `icon`, `revealHidden` (text with
 * hidden characters marked) and `timeEl` (relative time with the exact time on hover).
 */
export function screenParts({ h, icon = () => null, revealHidden = (s) => s, timeEl = null }) {
  const shown = (text) => revealHidden(String(text ?? ''));
  const { name } = nameDisplay(h);

  /** Relative time with the exact time on hover. */
  function timeAgo(iso) {
    if (timeEl) return timeEl(iso);
    const d = new Date(iso);
    return h('time', { datetime: Number.isNaN(d.getTime()) ? null : d.toISOString(), title: Number.isNaN(d.getTime()) ? null : d.toLocaleString(), text: Number.isNaN(d.getTime()) ? 'at an unknown time' : d.toLocaleString() });
  }

  /** A commit id shortened to seven characters, the full id on hover. */
  function shortCommit(sha, { absent = '' } = {}) {
    const full = String(sha ?? '');
    if (!full) return absent ? h('span', { class: 'color-fg-muted', text: absent }) : null;
    // The full id is also text for assistive technology, so it does not depend on the hover tooltip.
    return h('code', { class: 'gg-sha', title: full, 'data-full-sha': full }, full.slice(0, 7), h('span', { class: 'sr-only', text: ` (full commit id ${full})` }));
  }

  /** The status pill: label and icon of `status` ({ label, icon, stateCls }). */
  function statusPill(status) {
    return h('span', { class: `State ${status.stateCls ?? ''} gg-status-pill mr-2`.replace(/\s+/g, ' ').trim(), 'data-status-pill': '' }, icon(status.icon), status.label);
  }

  /** "[Awaiting approval] requested 5 minutes ago". */
  function statusLine(req, status) {
    return h('p', { class: 'Subhead-description gg-status-line' }, statusPill(status), 'Requested ', timeAgo(req.createdAt));
  }

  /**
   * The identity line of rule 1: repository · object · "Acts on GitHub as <login>", then other
   * accounts by their role. Screen hooks (registerScreen) can replace the acting account, add other
   * accounts or rename the object.
   */
  function identityLine(req, { repo = req?.repo, object, actor = null, others = [], draft = req?.operation?.draft, actorPending = 'the signed-in account' } = {}) {
    const hook = screenHooks(req?.type).identity?.(req, draft) ?? {};
    const who = hook.actor ?? actor;
    const thing = hook.object !== undefined ? hook.object : object !== undefined ? object : objectLabel(req);
    const roles = [...(hook.others ?? others)].filter((o) => o && o.role && o.login);
    const parts = [];
    if (repo) parts.push(h('span', { class: 'gg-identity-repo' }, shown(repo)));
    const subject = hook.object === undefined && object === undefined ? objectTitle(req) : null;
    if (thing) parts.push(h('span', { class: 'gg-identity-object' }, shown(thing), subject ? [' ', h('span', { class: 'gg-identity-title' }, name(subject, { free: true, title: false }))] : null));
    parts.push(h('span', { class: 'gg-identity-actor' }, 'Acts on GitHub as ', who?.login
      ? h('strong', { title: who.id !== undefined ? `GitHub account ID ${who.id}` : null }, shown(who.login))
      : h('span', { class: 'color-fg-muted', text: actorPending })));
    for (const o of roles) parts.push(h('span', { class: 'gg-identity-other' }, `${o.role}: `, h('strong', null, shown(o.login))));
    const line = h('p', { class: 'gg-identity', 'data-identity': '' });
    parts.forEach((part, i) => { if (i) line.append(h('span', { class: 'gg-identity-sep', 'aria-hidden': 'true', text: ' · ' })); line.append(part); });
    return line;
  }

  /**
   * The consequence notice under the title: red for the two upper levels, neutral for read-only ones,
   * none for ordinary writes without a sentence. `text` defaults to the screen hook, then ui/risk.js.
   */
  function consequenceNotice(req, draft = req?.operation?.draft, { level = riskOf(req?.type, draft, req), text } = {}) {
    const hook = screenHooks(req?.type).notice;
    const own = text !== undefined ? text : hook ? hook(req, draft) : noticeOf(req?.type, draft, req);
    const sentence = [own, autoMergeNotice(req?.type, draft, req)].filter(Boolean).join(' ');
    if (!sentence || isResolved(req)) return null;
    const danger = isDangerous(level);
    // The red notice is an alert, so it is announced as a warning when the page loads, without taking focus.
    return h('div', { class: `flash mb-3 gg-consequence ${danger ? 'flash-error' : 'gg-consequence-neutral'}`, role: danger ? 'alert' : 'note', 'data-consequence': danger ? 'danger' : 'neutral' },
      icon(danger ? 'alert' : level === 'read' ? 'eye' : 'info', 'mr-2'), h('span', null, danger ? h('span', { class: 'sr-only', text: 'Warning: ' }) : null, shown(sentence)));
  }

  /** The yellow notice of an account mismatch: the human must refresh before approving. */
  function accountNotice(mismatch) {
    if (!mismatch) return null;
    return h('div', { class: 'flash flash-warn mb-3', role: 'alert', 'data-account-mismatch': '' }, icon('alert', 'mr-2'),
      h('span', null, 'This request was prepared for ', h('strong', null, shown(mismatch.prepared)), ', but gh-gate is now signed in as ', h('strong', null, shown(mismatch.current)),
        '. Refresh GitHub state and review the request again before approving.'));
  }

  /**
   * The "Changes after approval" table. Rows are changeRow() objects or [what, current, after] arrays.
   * Columns What, Current, After approval ("Requested" when `resolved`). No row spans columns.
   * Rows whose current and after values are equal are left out. Returns null without rows.
   */
  function changesTable(rows, { resolved = false, caption = null } = {}) {
    const afterHead = resolved ? 'Requested' : 'After approval';
    // A request that ran may have changed GitHub already, so its saved values are not "Current".
    const beforeHead = resolved ? 'Before' : 'Current';
    // The table's own words for a value look different from the same words sent as text.
    const word = (text) => h('span', { class: 'gg-value-word', text });
    const nodes = (v) => v == null || (Array.isArray(v) && !v.length) || v === '' || typeof v === 'boolean' ? word(displayValue(v))
      : Array.isArray(v) ? v.flatMap((item, i) => [i ? ', ' : null, h('span', { class: 'gg-value-item' }, nodes(item))]).filter((part) => part !== null)
        : typeof v === 'object' ? h('span', { class: 'gg-value-item' }, shown(displayValue(v))) : shown(displayValue(v));
    const cell = (v) => h('pre', { class: 'gg-pre gg-value-preview' }, nodes(v));
    const spaced = (v) => displayValue(v).replace(/\s+/g, ' ').trim();
    const rowName = (what) => what instanceof ReactionRow ? [what.own, shown(what.rest)] : shown(what);
    const body = [];
    for (const raw of rows) {
      const row = asChangeRow(raw);
      if (!row) continue;
      const hasCurrent = row.current !== undefined && row.current !== null && !(Array.isArray(row.current) && !row.current.length);
      if (row.current !== undefined && sameValue(row.current, row.after) && !row.keep) continue; // nothing changes
      const tone = toneOf(row);
      body.push(h('tr', { class: `gg-change gg-change-${tone}`, 'data-tone': tone },
        h('th', { scope: 'row' }, rowName(row.what)),
        h('td', { class: `gg-current${hasCurrent || (row.absent ?? 'None') !== 'None' ? '' : ' gg-current-none'}` }, h('span', { class: 'gg-value-label', text: beforeHead }),
          hasCurrent ? cell(row.current) : h('pre', { class: 'gg-pre gg-value-preview color-fg-muted', text: row.absent ?? 'None' })),
        h('td', { class: 'gg-after' }, h('span', { class: 'gg-value-label', text: afterHead }),
          // Removals carry a visible minus icon as well as the red tint, and the word for screen readers.
          tone === 'remove' ? [icon('diff-removed', 'octicon-danger gg-tone-icon'), h('span', { class: 'sr-only', text: 'Removed: ' })] : null, cell(row.after),
          // Two texts that look the same: say what differs.
          hasCurrent && !sameValue(row.current, row.after) && spaced(row.current) === spaced(row.after) && typeof row.current === typeof row.after ? h('p', { class: 'f6 color-fg-muted mt-1 mb-0', text: typeof row.after === 'string' ? 'Only spaces or line endings change.' : 'The value changes, although its text is the same.' }) : null)));
    }
    if (!body.length) return null;
    return h('div', { class: 'gg-table-scroll' }, h('table', { class: 'gg-review-table gg-changes-table' },
      caption ? h('caption', { class: 'sr-only', text: caption }) : null,
      h('thead', null, h('tr', null, h('th', { scope: 'col', text: 'What' }), h('th', { scope: 'col', text: beforeHead }), h('th', { scope: 'col', text: afterHead }))),
      h('tbody', null, body)));
  }

  /** The class of the Approve button for a risk level: green, or filled red for the upper two. */
  const approveClass = (level) => isDangerous(level) ? 'btn gg-btn-danger-filled' : 'btn btn-primary';
  /** Reject is always neutral, so it never looks like the dangerous choice. */
  const rejectClass = 'btn';

  /**
   * Shown when another window saved an edit of the same request: nothing here was saved. The human picks which edit
   * counts. `names`: the fields that differ.
   */
  function editedElsewhere({ names = [], onLoad, onKeep }) {
    return h('div', { class: 'flash flash-warn mb-3', role: 'alert', tabindex: '-1', id: 'gg-edited-elsewhere', 'data-edited-elsewhere': '' },
      h('p', { class: 'mb-2' }, 'This request was edited in another window. Your changes here are not saved.', names.length ? [' Different: ', shown(names.join(', ')), '.'] : null),
      h('button', { type: 'button', class: 'btn btn-sm mr-2', onclick: onLoad }, 'Show the saved version'),
      onKeep ? h('button', { type: 'button', class: 'btn btn-sm', onclick: onKeep }, 'Keep my changes') : null);
  }

  /**
   * The visible reason beside a disabled Approve. Call `update(reasons)` with the reasons that
   * currently block approval (strings; empty ones are ignored). Returns { element, update }.
   */
  function approveReason(button) {
    const element = h('span', { class: 'f6 gg-approve-reason', 'data-approve-reason': '', hidden: true });
    if (button) button.setAttribute('aria-describedby', [button.getAttribute('aria-describedby'), 'gg-approve-reason'].filter(Boolean).join(' '));
    element.id = 'gg-approve-reason';
    const update = (reasons) => {
      const texts = [...new Set((reasons ?? []).map((r) => String(r ?? '').trim()).filter(Boolean))];
      // One line per reason; the spaces keep the sentences apart for screen readers.
      element.replaceChildren(...texts.flatMap((text, i) => [i ? ' ' : null, h('span', null, shown(text))]).filter((part) => part !== null));
      element.hidden = !texts.length;
      // A disabled button cannot take focus, so the reason itself is a tab stop just before it.
      if (texts.length) element.setAttribute('tabindex', '0'); else element.removeAttribute('tabindex');
    };
    return { element, update };
  }

  /** The "Edited" pill: says who changed the value. */
  const editedPill = (extra = {}) => h('span', { class: 'Label Label--attention ml-2', title: EDITED_TITLE, text: 'Edited by you', ...extra });

  /** The line under the decision bar that tells Reject from Cancel request. */
  const decisionHelp = () => h('p', { class: 'f6 color-fg-muted mt-2 mb-0 gg-decision-help', text: DECISION_HELP });

  return { timeAgo, shortCommit, statusPill, statusLine, identityLine, accountNotice, consequenceNotice, changesTable, approveClass, rejectClass, approveReason, editedElsewhere, editedPill, decisionHelp };
}

// GitHub's closing keywords: https://docs.github.com/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue
const CLOSING_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)?#|GH-)([1-9]\d{0,9})\b/gi;

/** The issues a text closes once it is on the default branch, as { repo, number } with `repo` in lower case. */
export function closingReferences(text, repo) {
  return [...String(text ?? '').matchAll(CLOSING_RE)].map((m) => ({ repo: String(m[1] ?? m[2] ?? repo).toLowerCase(), number: Number(m[3]) }));
}
