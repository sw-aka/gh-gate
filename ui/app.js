import { releaseDeletePanel, deleteEditorState, deleteEditorDirty, deleteEditorBody } from './release-delete.js';
import { releaseUploadPanel, uploadEditorState, uploadEditorDirty, uploadEditorBody } from './release-upload.js';
import { releaseNotesPanel } from './release-notes.js';
import { issueDevelopPanel } from './issue-develop.js';
import { lastCommentPanel, lastCommentChanges } from './last-comment.js';
import { createSecretSetView } from './secret-set.js';
import { repoForkPanel, repoForkIdentity } from './repo-fork.js';
import { repoSyncPanel, repoSyncDestination } from './repo-sync.js';
import { repoSyncHeading } from './repo-sync.js';
import { issueTransferPanel } from './issue-transfer.js';
import { labelClonePanel } from './label-clone.js';
import { actionsPanel, actionChanges } from './actions.js';
import { collaborationPanel, discussionLabelChanges, discussionLabelsNeedRefresh } from './collaboration.js';
import { secretDeletePanel } from './secret-delete.js';
import { repoAdminPanel } from './repo-admin.js';
import { repoScreenChanges, ownDeleteRow, repoEditChanges, repoEditUnavailable, optionUnsetText, repoChoiceText, approveLabelFor, targetFieldKeys, labelMilestoneChanges } from './repo-changes.js';
import { variablePanel } from './variables.js';
import { createAutomaticApprovalsView, automaticApprovalBanner, unknownEarlierNotice } from './automatic-approvals.js';
import { createRulesChangeView } from './rules-change.js';
import { createTestRequestView } from './test-request.js';
import { createPushApproval } from './push-approval.js';
import { reviewCommentReactionPanel, reviewCommentReactionChanges } from './review-comment-reactions.js';
import { fileViewedPanel } from './file-viewed.js';
import { templateEditor, templateFeedback, templateApproveReason } from './templates.js';
import { createRecoveryPanel, recoveryProvenance } from './recovery.js';
import { createContextLoader } from './context-loader.js';
import { reviewThreadPanel } from './review-threads.js';
import { reactionPanel } from './reactions.js';
import { subIssueOrderPanel } from './sub-issue-order.js';
import { nativeStackPanel } from './native-stack.js';
import { reviewLifecyclePanel, reviewLifecycleChanges } from './review-lifecycle.js';
import { pendingReviewPanel, pendingStartOutcome, pendingReviewChanges } from './pending-reviews.js';
import { fileReviewPanel, fileReviewChanges } from './file-review.js';
import { releaseAssetEditPanel } from './release-asset-edit.js';
import { branchRenamePanel, branchRenameNeedsRefresh } from './branch-rename.js';
import { issueDuplicatePanel } from './issue-duplicate.js';
import { commentPinPanel } from './comment-pin.js';
import { repoEditPanel, repoEditPreview, REPO_VISIBILITY_ACK, repoEditChangesVisibility, visibilityConsequence } from './repo-edit.js';
import { prCreationPanel, prCreationMatches, knownCreatedPr } from './pr-creation.js';
import { humanProjectTitleChanges, stateChanges, stateChangesPanel, withoutProjectRequests } from './state-changes.js';
import { milestoneReviewPanel } from './milestones.js';
import { mergeCommitEditor, mergeCommitText, blankMergeTitle, mergeTitleUnavailable, legacyMerge } from './merge-commit.js';
import { stackMergeCommitEditor, stackMergeCommitPulls, stackMergeMessages, stackMergeTexts, stackMergeChanges, blankStackMergeTitle } from './stack-merge-messages.js';
import { createRepositoryReadView } from './repository-read.js';
import { repoCreateForm } from './repo-create.js';
import { projectsPicker, projectItemPanel } from './projects.js';
import { metadataPickers, metadataPickerKeys, metadataPickerChanges } from './metadata-picker.js';
import { nameDisplay, diffLineEnds, HIDDEN_RE, DECOMPOSED_NOTE, escapedName, isDecomposedText, hasHiddenDeep, hasHiddenNames, isolatedText, markedText, prHeadRef } from './names.js';
// gh-gate review UI. Plain ES module, no build step.
//
// Security rule for this file: everything coming from the API (titles, bodies, commit messages,
// diffs, agent context) is agent-written and hostile. It is only ever inserted as text
// (textContent / text nodes / input.value). The single exception is the markdown preview, which
// goes through DOMPurify and is inserted as a sanitized DOM fragment, never as an HTML string.
// URLs from the API are only used after safeUrl() checks them.

import DOMPurify from '/vendor/purify.mjs';
import { createInbox } from './inbox.js';
import { createSettingsView } from './settings.js';
import { hasDiffLayers, parseRequestDiff, unreadDiffProblem } from './diff-parse.js';
import { textDiff } from './text-diff.js';
import { inlineReviewPanel, inlineReviewChanges } from '/ui/inline-reviews.js';
import { setReviewMarkdown, setReviewTime } from './review-render.js';
import { pullReviewPanel, pullReviewChanges } from './pull-review.js';
import { screenParts, changeRow, reactionRow, removed, actingAccount, accountMismatch, accountMismatchReason, RELOAD_HINT, displayValue, commentRef, registeredTitle, screenApproveLabel, screenField, screenChoice, objectLabel, chosenObject, shortName } from './screen.js';
import { riskOf, pushedDefaultBranch } from './risk.js';
import { contentKey, createApproveGuard, createRejectForm, focusDecision, keepFocus, shortLabel, showOutcome } from './decision.js';
import { screenTitle, screenTitleTarget, fieldCaption, fieldHint, fieldShown, conversationBlockers, conversationChanges, unchangedFields, commentPinRow, closingIssuesRow, mergeabilityText, choiceText } from './conversation-screens.js';

const POLL_MS = 3000;
const SAVE_DEBOUNCE_MS = 600;
const BIG_FILE_LINES = 400;
const FIELDS = ['title', 'body', 'base', 'draft', 'reviewers', 'assignees', 'labels', 'milestone', 'projects'];
const AVATAR_HOSTS = ['avatars.githubusercontent.com', 'githubusercontent.com', 'github.com'];

// ---------------------------------------------------------------------------------------------
// DOM helpers

/** Create an element. Pass child arrays directly; append flattens them without argument limits. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'value') el.value = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (['checked', 'disabled', 'open', 'hidden', 'required', 'readOnly', 'selected'].includes(k)) el[k] = Boolean(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

// Agent- or GitHub-controlled text and names: hidden characters as visible markers, names isolated in <bdi>.
const { revealHidden, revealText, revealName, name: nameNodes, isolated, notes: nameNotes } = nameDisplay(h);

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function icon(name, cls = '', size = 16) {
  return h('img', { class: `octicon ${cls}`.trim(), src: `/vendor/octicons/${name}-16.svg`, width: size, height: size, alt: '' });
}

/** Returns a normalized https URL if it is on one of `hosts` (or any host if omitted), else null. */
function safeUrl(raw, hosts) {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== 'https:') return null;
    if (hosts && !hosts.some((host) => u.hostname === host || u.hostname.endsWith(`.${host}`))) return null;
    return u.href;
  } catch {
    return null;
  }
}

function recoveryLink(raw, text) {
  const href = safeUrl(raw, ['github.com']);
  return href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer', text }) : h('span', { text });
}

function avatar(url, size, alt) {
  const src = safeUrl(url, AVATAR_HOSTS);
  if (!src) return h('span', { class: `avatar d-inline-flex flex-items-center flex-justify-center ${size > 20 ? 'avatar-big' : 'avatar-small'}` }, icon('person', 'octicon-muted', size > 20 ? 24 : 12));
  return h('img', { class: `avatar ${size > 20 ? 'avatar-big' : 'avatar-small'}`, src, width: size, height: size, alt: alt ? `@${alt}` : '' });
}

const repoOk = (repo) => /^[\w.-]+\/[\w.-]+$/.test(repo ?? '');
const clone = (v) => structuredClone(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const shortSha = (sha) => String(sha ?? '').slice(0, 7);

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function relTime(iso) {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return 'at an unknown time';
  let d = (t - Date.now()) / 1000;
  const units = [['second', 60], ['minute', 60], ['hour', 24], ['day', 30], ['month', 12], ['year', Infinity]];
  for (const [unit, n] of units) {
    // Days are calendar days: 30 hours ago can be "2 days ago", never "yesterday" by rounding.
    if (Math.abs(d) < n) return rtf.format(unit === 'day' ? Math.round((new Date(t).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000) : Math.round(d), unit);
    d /= n;
  }
  return '';
}
function timeEl(iso) {
  const d = new Date(iso);
  const valid = !Number.isNaN(d.getTime());
  // The exact time is in the hover tooltip and, for screen readers, in hidden text: never hover alone.
  return h('time', { datetime: valid ? d.toISOString() : null, title: valid ? d.toLocaleString() : null }, relTime(iso), valid ? h('span', { class: 'sr-only', text: ` (${d.toLocaleString()})` }) : null);
}

// ---------------------------------------------------------------------------------------------
// Announcements: one polite and one assertive live region in index.html. Text only, never markup;
// agent or GitHub text in a message goes through markedText first, like any visible text.

const announcing = new WeakMap();
function announce(message, { urgent = false, count = false } = {}) {
  // The waiting count has a region of its own, so it never replaces what a decision did.
  const region = document.getElementById(urgent ? 'gg-announce-alert' : count ? 'gg-announce-count' : 'gg-announce');
  if (!region) return;
  const text = markedText(String(message ?? '')).trim();
  // Clearing first makes a repeated message (two saves in a row) announce again.
  clearTimeout(announcing.get(region)); region.textContent = '';
  if (text) announcing.set(region, setTimeout(() => { region.textContent = text; }, 50));
}
/** True while the alert says that a Reject failed. It stays when the request ends another way, since it came too late. */
let rejectAlert = false;

// The last status seen per request, so an outcome is announced once, whether a decision returned it or a poll found it.
const seenStatus = new Map();
function announceOutcome(req) {
  const before = seenStatus.get(req.id);
  seenStatus.set(req.id, req.status);
  if (before === undefined || before === req.status) return;
  if (req.status === 'failed') announce(`The approved request failed: ${String(req.error ?? 'unknown error').slice(0, 300)}`, { urgent: true });
  else {
    if (!rejectAlert || req.status === 'rejected') announce('', { urgent: true });
    announce({ approved: 'Approved. gh-gate is carrying out the request.', done: before === 'approved' ? 'Completed.' : 'Approved and completed.', rejected: 'Rejected. The agent sees your reason.', cancelled: 'Request cancelled.' }[req.status] ?? '');
  }
}
function announceFailure(action, message) {
  if (!ACTION_FAILURES[action]) return;
  rejectAlert = action === 'reject';
  announce(`${ACTION_FAILURES[action]}: ${message}`, { urgent: true });
}
const ACTION_FAILURES = { __proto__: null, approve: 'Approval failed', reject: 'Rejection failed', cancel: 'Cancelling failed', draft: 'Saving failed', refresh: 'Refreshing GitHub state failed' };

// The shared request page parts (identity line, status pill, changes table, decision bar helpers).
const screen = screenParts({ h, icon, revealHidden, timeEl });
// Review screens (ui/review-render.js): sanitized Markdown bodies and relative times.
setReviewMarkdown(renderMarkdown); setReviewTime(timeEl);

/** Marks the box that says how a request ended, or why a decision failed (showOutcome focuses it). */
function outcomeBox(box) { box?.setAttribute('data-outcome', ''); return box; }

function shellQuote(argv) {
  return (Array.isArray(argv) ? argv : []).map((a) => (/^[\w@%+=:,./-]+$/.test(String(a)) ? String(a) : `'${String(a).replace(/'/g, `'\\''`)}'`)).join(' ');
}

/** Label with a GitHub hex color (6 hex digits, no '#'), colors set through the CSSOM. */
function labelEl(name, color) {
  const el = h('span', { class: 'IssueLabel', title: escapedName(name) }, nameNodes(name, { title: false }));
  if (/^[0-9a-fA-F]{6}$/.test(color ?? '')) {
    const n = parseInt(color, 16);
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    el.style.backgroundColor = `#${color}`;
    el.style.color = lum > 0.6 ? '#1f2328' : '#ffffff';
    el.style.borderColor = lum > 0.9 ? '#d1d9e0' : `#${color}`;
  } else {
    el.classList.add('Label');
  }
  return el;
}

/** Refresh menu suggestions without detaching a focused, still-available item. */
function updateMenuItems(list, items) {
  const previous = new Map([...list.children].map((item) => [item.dataset.value, item]));
  const next = items.map((item) => {
    const existing = item.dataset.value !== undefined && previous.get(item.dataset.value);
    if (!existing) return item;
    for (const attr of item.attributes) existing.setAttribute(attr.name, attr.value);
    existing.replaceChildren(...item.childNodes);
    return existing;
  });
  for (const child of [...list.children]) if (!next.includes(child)) child.remove();
  next.forEach((item, index) => { if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null); });
}

/**
 * A value box shows about 13 lines and scrolls. One that holds more says so below it, and a keyboard can reach and
 * scroll it. Only the laid out page knows which ones do, so every box is measured when its size is known or changes.
 */
function markScrollBox(box) {
  const hidden = box.scrollHeight > box.clientHeight + 1, note = box.nextElementSibling?.matches('[data-scroll-note]') ? box.nextElementSibling : null;
  if (hidden === !!note) return;
  if (!hidden) { note.remove(); if (box.dataset.scrollTab) { box.removeAttribute('tabindex'); delete box.dataset.scrollTab; } return; }
  if (!box.hasAttribute('tabindex')) { box.setAttribute('tabindex', '0'); box.dataset.scrollTab = '1'; }
  if (!box.hasAttribute('aria-label')) {
    const row = box.closest('tr')?.querySelector('th')?.textContent, side = box.closest('td')?.querySelector('.gg-value-label')?.textContent;
    box.setAttribute('aria-label', [row, side].filter(Boolean).join(', ') || 'Text');
  }
  if (!box.hasAttribute('role')) box.setAttribute('role', 'region');
  const lines = box.textContent.split('\n').length;
  box.after(h('p', { class: 'f6 color-fg-muted mt-1 mb-0', 'data-scroll-note': '', text: `${lines > 1 ? `${lines} lines` : 'Long text'}: scroll in the box to read all of it.` }));
}
if (typeof ResizeObserver === 'function') {
  const sizes = new ResizeObserver((entries) => { for (const { target } of entries) if (target.isConnected) markScrollBox(target); else sizes.unobserve(target); });
  new MutationObserver((records) => {
    for (const { addedNodes } of records) for (const node of addedNodes) if (node.nodeType === 1) for (const box of [node, ...node.querySelectorAll('.gg-value-preview')]) if (box.classList.contains('gg-value-preview')) sizes.observe(box);
  }).observe(document.getElementById('app'), { childList: true, subtree: true });
}

/** Focuses the first control in the smallest part around `el` that has one. */
function focusNear(el) {
  for (let part = el?.parentElement; part; part = part.parentElement) {
    const control = [...part.querySelectorAll('input, textarea, select, summary, button')].find((c) => !c.disabled && !c.closest('[hidden]') && !(c.closest('details:not([open])') && c.tagName !== 'SUMMARY'));
    if (control) { control.focus({ preventScroll: true }); return; }
  }
}

function closeMenus(except) {
  for (const d of document.querySelectorAll('details.details-overlay[open]')) if (d !== except && !d.contains(except)) d.open = false;
}
document.addEventListener('click', (e) => {
  // composedPath() is captured at dispatch, so clicks on items that re-render themselves still count as inside.
  const path = e.composedPath();
  for (const d of document.querySelectorAll('details.details-overlay[open]')) if (!path.includes(d)) d.open = false;
});
// Arrow keys, Home and End move in an open menu; Up from the first item goes back to the filter.
document.addEventListener('keydown', (e) => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  const active = document.activeElement, menu = active?.closest?.('details.details-overlay[open]');
  const items = menu ? [...menu.querySelectorAll('[role^="menuitem"]')].filter((item) => !item.disabled) : [];
  if (!items.length) return;
  const at = items.indexOf(active), filter = menu.querySelector('input');
  // In the filter, Home and End belong to the text.
  if (at < 0 && ['Home', 'End'].includes(e.key)) return;
  e.preventDefault();
  if (e.key === 'ArrowUp' && at === 0 && filter) { filter.focus(); return; }
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : at < 0 ? (e.key === 'ArrowDown' ? 0 : items.length - 1) : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next].focus();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // Escape closes the open menus; focus inside one returns to its summary instead of being lost.
  const menu = document.activeElement?.closest?.('details.details-overlay[open]');
  closeMenus(null);
  if (menu) menu.querySelector(':scope > summary')?.focus();
});

// ---------------------------------------------------------------------------------------------
// API

class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Session: a bearer token in sessionStorage (scoped to this exact origin, port included).
// Never a cookie: cookies are shared with every other port on 127.0.0.1.
const SESSION_KEY = 'gh-gate-session';
let csrf = null;
async function getCsrf() {
  if (!csrf) csrf = (await api('GET', '/api/session')).csrf;
  return csrf;
}

const REQUEST_PATH = /^\/api\/requests\/[^/?]+$/;
async function api(method, path, body, { keepalive = false, retried = false } = {}) {
  const init = { method, credentials: 'omit', headers: { Accept: 'application/json' }, keepalive };
  const session = sessionStorage.getItem(SESSION_KEY);
  if (session) init.headers.Authorization = `Bearer ${session}`;
  if (method !== 'GET') {
    init.headers['Content-Type'] = 'application/json';
    init.headers['X-Gate-CSRF'] = await getCsrf();
    init.body = JSON.stringify(body ?? {});
  }
  // Approve, reject, cancel and save results are announced to screen readers (see announce).
  const requestAction = method === 'POST' ? /^\/api\/requests\/[^/]+\/([a-z-]+)$/.exec(path)?.[1] : null;
  // A failure that was announced is over when the next action starts.
  if (ACTION_FAILURES[requestAction]) { rejectAlert = false; announce('', { urgent: true }); }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    // Only reads are tried again; a decision or a save never is, so its message does not suggest it.
    const error = new ApiError(method === 'GET' ? 'gh-gate is not running.' : 'gh-gate daemon is not reachable', 0);
    announceFailure(requestAction, error.message);
    throw error;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON body */
  }
  if (res.status === 403 && method !== 'GET' && !retried) {
    csrf = null; // token may have rotated (daemon restart); fetch a fresh one once
    return api(method, path, body, { keepalive, retried: true });
  }
  if (res.status === 404 && method === 'GET' && REQUEST_PATH.test(path)) throw new ApiError('Request not found. It may have been deleted from History.', 404);
  if (!res.ok) {
    const error = new ApiError(typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`, res.status, typeof data?.code === 'string' ? data.code : undefined);
    if (res.status !== 401 && !(res.status === 403 && !retried)) announceFailure(requestAction, error.message);
    throw error;
  }
  if (typeof data?.id === 'string' && typeof data.status === 'string' && (REQUEST_PATH.test(path) || ['approve', 'reject', 'cancel'].includes(requestAction))) announceOutcome(data);
  // A decision changes the waiting queue: refresh the context row so the next request is one click away.
  if (method === 'POST' && /^\/api\/requests\/[^/]+\/(approve|reject|cancel)$/.test(path)) setTimeout(() => inbox.refreshQueue(), 0);
  return data;
}

// Binary-only replacement; no JSON conversion, keepalive, or automatic retries.
async function putSecret(path, frame) {
  const headers = { 'Content-Type': 'application/vnd.gh-gate.secret-v1',
    Authorization: `Bearer ${sessionStorage.getItem(SESSION_KEY)}`, 'X-Gate-CSRF': await getCsrf() };
  const res = await fetch(path, { method: 'PUT', credentials: 'omit', cache: 'no-store', headers, body: frame });
  if (!res.ok) throw new Error('protected secret save failed');
  return res.json();
}

const reqPath = (id, action = '') => `/api/requests/${encodeURIComponent(id)}${action ? `/${action}` : ''}`;

const metaCache = new Map();

/**
 * The account the daemon is signed in as, for the mismatch block (H1). It is one value for the whole
 * page, read past every cache when a request is opened, refreshed or prepared again. A later read
 * replaces it; a failed read, or an older one that answers late, never does, so a mismatch once seen
 * is cleared only by a newer successful read that agrees with the request.
 */
let signedIn = null, accountReads = 0, accountApplied = 0;
function readAccount(id) {
  const read = ++accountReads;
  return api('GET', id ? `/api/viewer?requestId=${encodeURIComponent(id)}` : '/api/viewer').then((v) => {
    if (typeof v?.login !== 'string' || !v.login || read < accountApplied) return;
    accountApplied = read;
    signedIn = v;
  }).catch(() => {});
}
/** Until the first read answers, the account the repository data was loaded with. */
const currentViewer = (meta) => signedIn ?? meta?.viewer ?? null;
// Open projects of the repository owner for the Projects picker; errors become { error }.
function projectMetaFor(repo) {
  if (!repoOk(repo)) return Promise.resolve({ error: 'invalid repository' });
  return api('GET', `/api/project-meta?repo=${encodeURIComponent(repo)}`).catch((e) => ({ error: e.message }));
}
function repoMeta(repo, id) {
  if (!repoOk(repo)) return Promise.resolve(null);
  if (id) return api('GET', `/api/repo-meta?repo=${encodeURIComponent(repo)}&requestId=${encodeURIComponent(id)}`).catch((e) => ({ error: e.message }));
  const cached = metaCache.get(repo);
  if (cached && Date.now() - cached.at < 60000) return cached.promise;
  const promise = api('GET', `/api/repo-meta?repo=${encodeURIComponent(repo)}`).catch((e) => {
    metaCache.delete(repo); return { error: e.message };
  });
  metaCache.set(repo, { at: Date.now(), promise });
  return promise;
}

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A' && node.hasAttribute('href')) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});
const markdownCache = new Map();
/** Render markdown via the daemon (GitHub API) and return a DOMPurify-sanitized fragment. */
async function renderMarkdown(text, repo, requestId) {
  const key = `${repo}\n${text}`;
  if (!markdownCache.has(key)) {
    const { html } = await api('POST', '/api/markdown', { text, repo, ...(requestId ? { requestId } : {}) });
    markdownCache.set(key, String(html ?? ''));
  }
  return quotedMarkdown(markdownCache.get(key));
}
// Rendered agent and GitHub text must not look like gh-gate's own text or hide characters (H3, H4):
// nothing that styles, names or announces an element (id, class, style, role, aria and data
// attributes, dir), no media, drawings or controls, and the whole body framed as quoted text.
const QUOTED_FORBID_TAGS = ['style', 'form', 'button', 'textarea', 'select', 'option', 'iframe', 'svg', 'math', 'video', 'audio', 'picture', 'source', 'track',
  'dialog', 'font', 'marquee', 'bdo', 'ruby', 'rp', 'rt', 'object', 'embed', 'template', 'map', 'area', 'label', 'fieldset', 'legend', 'datalist', 'output', 'progress', 'meter'];
const QUOTED_FORBID_ATTR = ['style', 'id', 'class', 'name', 'role', 'tabindex', 'hidden', 'popover', 'popovertarget', 'autofocus', 'accesskey', 'contenteditable',
  'draggable', 'slot', 'part', 'is', 'for', 'dir', 'color', 'bgcolor', 'background', 'align', 'reversed', 'value', 'width', 'height', 'size', 'border', 'cellpadding', 'cellspacing'];
function quotedMarkdown(html) {
  const clean = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: QUOTED_FORBID_TAGS, FORBID_ATTR: QUOTED_FORBID_ATTR, ADD_ATTR: ['data-canonical-src'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false });
  // A task list keeps its state as a symbol; every other input disappears.
  for (const input of clean.querySelectorAll('input')) input.replaceWith(input.getAttribute('type') === 'checkbox' ? (input.hasAttribute('checked') ? '\u2612 ' : '\u2610 ') : '');
  // No image is loaded or drawn: it could signal that the page was opened, or imitate gh-gate.
  for (const img of clean.querySelectorAll('img')) {
    // GitHub proxies images: data-canonical-src is the address the author wrote.
    const text = `[image: ${img.getAttribute('alt') || 'no description'}] ${img.getAttribute('data-canonical-src') ?? img.getAttribute('src') ?? ''}`.trim();
    img.replaceWith(h('span', { class: 'gg-image-ref' }, text));
  }
  for (const el of clean.querySelectorAll('[data-canonical-src]')) el.removeAttribute('data-canonical-src');
  for (const el of clean.querySelectorAll('[alt], [title], [href], [src]')) {
    for (const name of ['alt', 'title']) if (el.hasAttribute(name) && HIDDEN_RE.test(el.getAttribute(name))) el.setAttribute(name, [revealText(el.getAttribute(name))].flat().map((part) => part.textContent ?? part).join(''));
    for (const name of ['href', 'src']) if (HIDDEN_RE.test(el.getAttribute(name) ?? '')) el.removeAttribute(name);
  }
  // An entity such as &#x202E; passes the source check and arrives here as the real character.
  const walker = document.createTreeWalker(clean, NodeFilter.SHOW_TEXT), texts = [];
  while (walker.nextNode()) if (HIDDEN_RE.test(walker.currentNode.data)) texts.push(walker.currentNode);
  for (const node of texts) node.replaceWith(...revealText(node.data));
  const frame = h('div', { class: 'gg-quoted', role: 'group', 'aria-label': 'Quoted Markdown' });
  frame.append(clean);
  const fragment = document.createDocumentFragment();
  fragment.append(frame);
  return fragment;
}

// ---------------------------------------------------------------------------------------------
// Status presentation

const STATUS = {
  // Not GitHub's open-pull-request green, and not "Pending review", which on review screens is GitHub's own pending review.
  pending: { label: 'Awaiting approval', icon: 'clock', iconCls: 'octicon-attention', labelCls: 'Label--attention', stateCls: 'State--waiting' },
  approved: { label: 'Creating pull request', icon: 'sync', iconCls: 'octicon-accent', labelCls: 'Label--accent', stateCls: 'State--accent' },
  done: { label: 'Pull request created', icon: 'git-pull-request', iconCls: 'octicon-done', labelCls: 'Label--done', stateCls: 'State--done' },
  failed: { label: 'Failed', icon: 'alert', iconCls: 'octicon-danger', labelCls: 'Label--danger', stateCls: 'State--closed' },
  rejected: { label: 'Rejected', icon: 'x', iconCls: 'octicon-danger', labelCls: 'Label--danger', stateCls: 'State--closed' },
  cancelled: { label: 'Cancelled', icon: 'skip', iconCls: 'octicon-muted', labelCls: '', stateCls: '' },
};
const statusOf = (s) => STATUS[s] ?? { label: String(s), icon: 'question', iconCls: 'octicon-muted', labelCls: '', stateCls: '' };

const groupIcon = (group) => ({ Issues: 'issue-opened', Discussions: 'comment-discussion', 'Pull requests': 'git-pull-request', Labels: 'tag', Milestones: 'milestone', Releases: 'package', Code: 'repo-push', Projects: 'table', Actions: 'play' }[group] ?? 'git-pull-request');
// Mirrors verificationBlock in src/shared/verification.ts: a deferred recovery stays unapprovable until a verifier run passes.
const verificationError = (r) => (r.verifyOnPrepare && r.verification?.ok !== true ? (r.verification?.error ?? 'recovery has not been verified; press Refresh') : null);
const problemsOf = (r) => [...new Set([...r.prepareErrors, ...(verificationError(r) ? [verificationError(r)] : [])])];
// The human can cancel a pending request too (the agent sees the same cancelled status); the audit log says who.
const cancelledText = (r) => r.log?.some((e) => e.msg === 'cancelled by human') ? 'You cancelled this request.' : 'The agent cancelled this request.';
const statusFor = (r) => ({ ...statusOf(r.status), ...(r.operation && ['done', 'approved'].includes(r.status) ? r.status === 'done' ? { label: 'Completed', icon: 'check' } : { label: 'Executing' } : {}) });

function statusIcon(req) {
  if (req.operation && ['pending', 'done'].includes(req.status)) return icon(groupIcon(req.operation.spec.group), req.status === 'pending' ? 'octicon-attention' : 'octicon-done');
  if (req.status === 'pending' && req.draft?.draft) return icon('git-pull-request-draft', 'octicon-muted');
  const st = statusOf(req.status);
  return icon(st.icon, st.iconCls);
}

function setHeaderStatus(text, isError = false) {
  const el = document.getElementById('header-status');
  if (!el) return;
  // Every poll comes here. Writing the same text again would make a screen reader read it again.
  if (el.textContent !== (text || '') || Boolean(el.querySelector('.Label--danger')) !== Boolean(text && isError)) el.replaceChildren(text ? h('span', { class: isError ? 'Label Label--danger' : '', text }) : '');
  const title = document.title.replace(/^Offline · /, '');
  document.title = isError && /^Offline/.test(text) ? `Offline · ${title}` : title;
}

const RETRIES = 'This page tries again every few seconds.';
/** The top bar's text for a failed poll. Every page that shows it keeps polling. */
const offlineText = (e) => e?.status === 0 ? `Offline: ${e.message} ${RETRIES}` : e?.status === 404 ? e.message : `Offline: ${e?.message}`;

/** `retries`: the page keeps polling, so it recovers by itself. */
function errorPage(app, err, { retries = false } = {}) {
  const expired = err?.status === 401;
  // gh-gate's own pages keep their name in the tab; a request page has none to show yet.
  const state = expired ? 'Session expired' : err?.status === 0 ? 'Offline' : currentPage !== 'request' ? '' : err?.status === 404 ? 'Request not found' : 'Something went wrong';
  if (state) document.title = `${state} · gh-gate`;
  // A page that keeps polling comes here every few seconds: leave the same message, and the focus in it, alone.
  const key = JSON.stringify([err?.status, String(err?.message ?? err), retries]);
  if (app.firstElementChild?.dataset.errorPage === key) return;
  app.replaceChildren(
    h('div', { class: 'container-lg px-3 py-6', 'data-error-page': key },
      h('div', { class: 'Box blankslate' },
        icon(expired ? 'shield' : 'alert', 'octicon-muted', 24),
        h('h1', { class: 'h3 mt-2', text: expired ? 'Session expired' : 'Something went wrong' }),
        h('p', { text: expired ? 'Click a gh-gate notification, or run `gh-gate open` in a terminal, to sign in again.' : `${String(err?.message ?? err)}${retries && err?.status === 0 ? ` ${RETRIES}` : ''}` }),
        h('a', { class: 'btn', href: '#/' }, 'Back to requests'))));
}

// ---------------------------------------------------------------------------------------------
// Router

let view = null;
let activeRoute = location.hash;
const inbox = createInbox({ h, icon, timeEl, statusFor, statusIcon, statuses: STATUS, api, setHeaderStatus, errorPage, pollMs: POLL_MS, onQueue: renderQueueCount, offlineText });
const PAGE_NAMES = { requests: 'Requests', history: 'History', settings: 'Settings', 'automatic-approvals': 'Automatic approvals' };
let currentPage = 'requests';
let knownWaiting = null;

/** The waiting count beside Requests in the top bar, and in the title of gh-gate's own pages. */
function renderQueueCount(requests) {
  const waiting = requests.filter((r) => r.status === 'pending').length;
  const badge = document.getElementById('nav-waiting-count');
  if (badge) {
    badge.hidden = waiting < 1;
    // The number is visible; the word "waiting" is for screen readers (aria-label is not read on a span).
    badge.replaceChildren(String(waiting), h('span', { class: 'sr-only', text: ' waiting' }));
  }
  // A change of the waiting count is announced; the first count after loading is not.
  if (knownWaiting !== null && waiting !== knownWaiting) announce(waiting ? `${waiting} request${waiting === 1 ? '' : 's'} waiting for approval.` : 'No requests waiting.', { count: true });
  knownWaiting = waiting;
  if (currentPage !== 'request' && currentPage !== 'requests') document.title = `${waiting ? `(${waiting}) ` : ''}${PAGE_NAMES[currentPage]} · gh-gate`;
}

function pageOf(hash) {
  if (/^#\/r\/[^/?#]+$/.test(hash)) return 'request';
  if (hash === '#/history') return 'history';
  if (hash === '#/settings') return 'settings';
  if (/^#\/settings\/automatic-approvals(\?|$)/.test(hash)) return 'automatic-approvals';
  return 'requests';
}

/** The repository named by #/settings/automatic-approvals?repo=, or null unless it is a plain owner/name. */
function settingsRepo(hash) {
  const at = hash.indexOf('?');
  const repo = at < 0 ? null : new URLSearchParams(hash.slice(at + 1)).get('repo');
  if (!repo || repo.length > 200 || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split('/').some((part) => part === '.' || part === '..')) return null;
  return repo.toLowerCase();
}

function renderChrome(page) {
  currentPage = page;
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.dataset.nav === page || (page === 'request' && link.dataset.nav === 'requests')) link.setAttribute('aria-current', page === 'request' ? 'true' : 'page');
    else link.removeAttribute('aria-current');
  }
  document.getElementById('app')?.classList.toggle('gg-github-view', page === 'request');
  // A request page names its request once it has loaded; until then the last page's title must not stay.
  document.title = page === 'request' ? 'Loading request · gh-gate' : `${PAGE_NAMES[page]} · gh-gate`;
  // Request pages show the account their own repository reports; other pages keep the last one known.
  renderViewer(page === 'request' ? null : knownViewer);
}
/** #/auth/<login token><route>: trade the single-use token for a session, then go to <route>. */
async function login(token, next) {
  history.replaceState(null, '', `${location.pathname}#${next || '/'}`); // drop the token from the URL
  const res = await fetch('/api/login', {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ token }),
  }).catch(() => null);
  const data = res ? await res.json().catch(() => null) : null;
  if (res?.ok && data?.session) {
    sessionStorage.setItem(SESSION_KEY, data.session);
    csrf = data.csrf ?? null;
  } else if (!sessionStorage.getItem(SESSION_KEY)) {
    errorPage(document.getElementById('app'), new ApiError(data?.error ?? 'login failed', 401));
    return false;
  }
  return true;
}

function route({ reauthenticated = false } = {}) {
  const auth = /^#\/auth\/([0-9a-f.]+)(\/.*)?$/.exec(location.hash);
  if (auth) {
    view?.suspendSession?.();
    login(auth[1], auth[2]).then((ok) => { if (ok) route({ reauthenticated: true }); });
    return;
  }
  // #/requests/<id> (the API path shape) is an alias of the request page #/r/<id>.
  const alias = /^#\/requests\/([^/?#]+)$/.exec(location.hash);
  if (alias) history.replaceState(null, '', `${location.pathname}${location.search}#/r/${alias[1]}`);
  // Signing back into this view is not navigation. Restore its existing draft and
  // polling rather than disposing it or asking permission to discard its edits.
  if (reauthenticated && location.hash === activeRoute && view?.restoreSession?.()) return;
  if (view?.hasUnsavedChanges?.() && !window.confirm('Leave with unsaved changes? Save changes first to keep your edits.')) {
    history.replaceState(null, '', `${location.pathname}${location.search}${activeRoute}`);
    // Authentication may target another request. Declining that navigation must
    // still restore the editor now that the session is valid again.
    if (reauthenticated) view.restoreSession?.();
    return;
  }
  activeRoute = location.hash;
  view?.dispose();
  const page = pageOf(location.hash);
  renderChrome(page);
  closeMenus(null);
  const app = document.getElementById('app');
  const m = /^#\/r\/([^/?#]+)$/.exec(location.hash);
  let id = null;
  if (m) {
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      id = null;
    }
  }
  inbox.enterRoute(id, { pollQueue: page !== 'requests' && page !== 'request' });
  view = page === 'automatic-approvals' ? createAutomaticApprovalsView({ app, h, api, setHeaderStatus, errorPage, repo: settingsRepo(location.hash) })
    : page === 'history' ? inbox.historyView(app)
      : page === 'settings' ? createSettingsView({ app, h, api, icon, setHeaderStatus, errorPage })
        : id ? reviewView(app, id) : inbox.listView(app);
  window.scrollTo(0, 0);
  announceWhenLoaded(app);
}
window.addEventListener('hashchange', route);

// Announces the page once its main heading appears (each view renders asynchronously). Focus is on
// <main> already (see inbox.enterRoute), so this only tells a screen reader user the page is ready.
let loadWatch = null;
function announceWhenLoaded(app) {
  loadWatch?.disconnect();
  const route = location.hash;
  const done = () => {
    const heading = app.querySelector('h1');
    if (!heading || location.hash !== route) return false;
    loadWatch?.disconnect(); loadWatch = null;
    const name = heading.textContent.replace(/\s+/g, ' ').trim();
    announce(`${name ? `${name}: ` : ''}page loaded.`);
    return true;
  };
  if (done()) return;
  loadWatch = new MutationObserver(done);
  loadWatch.observe(app, { childList: true, subtree: true });
}
window.addEventListener('beforeunload', (event) => {
  if (!view?.hasUnsavedChanges?.()) return;
  event.preventDefault();
  event.returnValue = true;
});
window.addEventListener('pagehide', () => view?.flush?.());

/** Request pages: what the request is (operation and repository) in gh-gate's context row. */
function renderHeader(repo, viewer, _group, fork = null, operation = '') {
  inbox.setContext({ operation, repo: repoOk(repo) ? repo : '', fork });
  renderViewer(viewer);
}

let knownViewer = null;
/** The GitHub account approvals act as, shown in the top bar with its avatar and login. */
function renderViewer(viewer) {
  const valid = viewer && typeof viewer.login === 'string' && viewer.login ? viewer : null;
  if (valid) knownViewer = valid;
  const box = document.getElementById('header-account');
  if (!box) return;
  // Rule 1: a request page names one acting account, in its identity line; the chip is for the other pages.
  box.hidden = !valid || currentPage === 'request';
  document.getElementById('header-avatar').replaceChildren(...(valid ? [avatar(valid.avatarUrl, 20, valid.login)] : []));
  document.getElementById('header-login').replaceChildren(...(valid ? [revealHidden(`@${valid.login}`)] : []));
}

// ---------------------------------------------------------------------------------------------
// Changed files.

const diffEnds = (f) => diffLineEnds(f.hunks.flatMap((hk) => hk.lines), (l) => l.s, (l) => l.t === 'meta', (l) => ({ del: 'old', add: 'new' })[l.t]);
const hasHidden = (f) => { const ends = diffEnds(f); return f.hunks.some((hk) => HIDDEN_RE.test(hk.header ?? '') || hk.lines.some((l) => HIDDEN_RE.test(ends.ended(l) ? l.s.replace(/\r$/, '') : l.s))); };

/** True when a removed and an added line of one change differ only in a way that cannot be seen or is easy to miss. */
function looksUnchanged(f) {
  // Accents written as one or two characters, and the character that only gives an emoji its color.
  const look = (l) => l.s.replace(/\r$/, '').normalize('NFC').replace(/[\uFE0E\uFE0F]/g, '');
  for (const hk of f.hunks) {
    // For each look, the removed line that has it, or null when different ones do. Equal lines are kept once.
    let removed = new Map();
    for (const l of hk.lines) {
      if (l.t === 'ctx') { if (removed.size) removed = new Map(); continue; }
      if (l.t === 'meta') continue;
      const key = look(l), text = l.s.replace(/\r$/, ''), before = removed.get(key);
      if (l.t === 'del') removed.set(key, before === undefined || before === text ? text : null);
      // U+FFFD: a diff that GitHub made has it for every byte that is not text, so equal lines may differ there.
      else if (before !== undefined && (before !== text || text.includes('\uFFFD'))) return true;
    }
  }
  return false;
}

/** True when a name of the file is in decomposed form (NFD), which can look the same as its composed twin. */
const decomposedName = (f) => [f.oldPath, f.newPath].some(isDecomposedText);

/** The lines parseDiff could not read, as they came. */
function unreadNote(f) {
  if (!f.unread.length) return null;
  return h('div', { class: 'flash flash-error m-2', role: 'alert', 'data-unread-diff': '' },
    h('p', { class: 'mb-1', text: 'gh-gate could not read these lines of the diff. This request cannot be approved.' }),
    h('pre', { class: 'gg-pre gg-value-preview mb-0', tabindex: '0', 'aria-label': 'Lines that could not be read' }, revealHidden(f.unread.join('\n'))));
}

/** Where a symlink points, or what a submodule is pinned to, before and after; null for any other file. */
function linkChange(f) {
  const kind = { 120000: 'symlink', 160000: 'submodule' }[f.mode];
  if (!kind) return null;
  const side = (t) => f.hunks.flatMap((hk) => hk.lines).filter((l) => l.t === t).map((l) => l.s.replace(kind === 'submodule' ? /^Subproject commit / : /$^/, '')).join('\n');
  const was = side('del'), now = side('add'), at = kind === 'symlink' ? 'to' : 'at commit';
  if (!was && !now) return kind;
  return was && now ? `${kind} now ${at} ${now}, before ${at} ${was}` : now ? `${kind} ${at} ${now}` : `${kind} removed, was ${at} ${was}`;
}

const WORKFLOW_RE = /^\.github\/workflows\//;
const workflowNote = (path, deleted) => !WORKFLOW_RE.test(path ?? '') ? null : deleted ? 'workflow removed' : 'can run code with this repository\'s secrets';

/**
 * Files the human could miss: binary/symlink/executable/submodule, workflows, collapsed, hidden or decomposed
 * characters. Each entry is { path, why } with the reasons as plain text; see lookCloselyBanner.
 */
function riskyFiles(files) {
  const out = [];
  for (const f of files) {
    const why = [];
    if (f.unread.length) why.push('a part of its diff could not be read');
    if (f.binary) why.push('binary');
    const link = linkChange(f), workflow = workflowNote(filePath(f), f.status === 'deleted') ?? workflowNote(f.oldPath, true);
    why.push(...(link ? [link] : f.notes.map((n) => (/\((.*)\)$/.exec(n)?.[1] ?? n))));
    if (workflow) why.push(workflow);
    if (f.lineCount > BIG_FILE_LINES) why.push('large, collapsed until you expand it');
    if (hasHidden(f) || hasHiddenNames([f.oldPath, f.newPath])) why.push('contains hidden Unicode characters');
    if (diffEnds(f).mixed) why.push('some lines end differently from others');
    if (looksUnchanged(f)) why.push('a changed line looks the same before and after');
    if (decomposedName(f)) why.push(DECOMPOSED_NOTE);
    if (why.length) out.push({ path: filePath(f), why: f.layer === undefined ? why : [`layer ${f.layer + 1}`, ...why] });
  }
  return out;
}

/** What a push publishes that the shown diff does not have: files undone inside its history, and workflows only listed by name. */
function unseenPushChanges(req, files) {
  const out = [], rendered = new Set(files.map(filePath));
  for (const f of req.unreviewed?.files ?? []) {
    const why = rendered.has(f.path) ? null : workflowNote(f.path, f.status === 'D');
    if (why) out.push({ path: f.path, why: [why] });
  }
  const passing = req.passing;
  if (!passing) return out;
  for (const f of passing.files) {
    const ids = f.commits.slice(0, 3).map(shortSha), more = f.commits.length - ids.length;
    if (more) ids.push(`${more} more`);
    const commits = `commit${f.commits.length === 1 ? '' : 's'} ${ids.length > 1 ? `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}` : ids[0]}`;
    out.push({ path: f.path, text: f.kind === 'removed' ? ` is in ${commits} and removed later. It will still be in the history on GitHub.`
      : f.kind === 'reverted' ? ` is different in ${commits} and changed back later. That version will still be in the history on GitHub.`
        : ` is deleted in ${commits} and put back later.` });
  }
  if (passing.more) out.push(`${passing.more} more file${passing.more === 1 ? ' is' : 's are'} changed inside this push and changed back or removed later. What they held will still be in the history on GitHub.`);
  if (passing.incomplete) out.push('This push is too large to check commit by commit. More files can be added or changed in one commit and undone in a later one; they will still be in the history on GitHub.');
  return out;
}

/** One "Look closely" entry: a plain string, or { path, why | text } whose path and words are each shown through revealHidden. */
function riskEntryNodes(entry) {
  if (typeof entry === 'string') return revealHidden(entry);
  if (entry.text) return [h('code', { class: 'gg-mono', title: escapedName(entry.path) }, isolated(entry.path, { title: false })), entry.text];
  return [h('code', { class: 'gg-mono', title: escapedName(entry.path) }, isolated(entry.path, { title: false })), ' (', ...revealHidden(entry.why.join(', ')), ')'];
}

/**
 * A warning banner with one list item per entry, so a character in one name (a right-to-left
 * override, say) cannot reorder or hide the text of the others or of the warning itself.
 */
function lookCloselyBanner(entries, { lead, className = 'flash flash-warn mb-3', iconName = null }) {
  return h('div', { class: className },
    iconName ? icon(iconName, 'mr-2') : null,
    h('span', { text: `${lead} ` }),
    h('ul', { class: 'list-style-none mb-0' }, entries.map((entry) => h('li', null, riskEntryNodes(entry)))));
}

const filePath = (f) => (f.status === 'deleted' ? f.oldPath || f.newPath : f.newPath || f.oldPath);

// ---------------------------------------------------------------------------------------------
// Review page: #/r/<id>

/** pr.update-branch: the base commits the update will merge into the PR head (agent text is inserted as text only). */
function incomingBasePanel(req) {
  const inc = req.incoming;
  if (!inc) return null;
  const list = inc.commits.length
    ? h('ul', { class: 'Box' }, inc.commits.map((c) => h('li', { class: 'Box-row d-flex flex-items-start' },
      h('span', { class: 'text-bold wb-break-word flex-auto' }, nameNodes(c.subject, { free: true })),
      h('span', { class: 'gg-mono color-fg-muted ml-3 gg-commit-sha', title: c.sha, text: shortSha(c.sha) }))))
    : h('p', { class: 'mb-0 color-fg-muted', text: 'No incoming base commits: the branch is already up to date with the base branch.' });
  return h('section', { class: 'Box mb-3', 'aria-label': 'Incoming base commits' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: `Incoming base commits (${inc.commits.length})` })),
    h('div', { class: 'Box-body' },
      inc.commits.length ? h('p', { class: 'f6 color-fg-muted mt-0', text: `Updating merges these commits from the base branch (now at ${shortSha(inc.baseSha)}) into the PR head.` }) : null,
      list));
}

/** A non-fast-forward push: the remote commits the push discards (agent and GitHub text is inserted as text only). */
function removedCommitsPanel(req) {
  const removed = req.removedCommits;
  if (!req.operation?.publication || !Array.isArray(removed)) return null;
  const old = req.operation.snapshot?.old_sha;
  return h('section', { class: 'Box mb-3', 'aria-label': 'Commits removed from GitHub' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: `Commits removed from GitHub (${removed.length})` })),
    h('div', { class: 'Box-body' },
      h('p', { class: 'f6 color-fg-muted mt-0', text: removed.length ? `The branch on GitHub (now at ${shortSha(old)}) has these commits, which the pushed commit does not contain. The push removes them from the branch.` : 'The push rewrites history, but every commit on the branch on GitHub is also in the pushed commit.' }),
      removed.length ? h('ul', { class: 'Box' }, removed.map((c) => h('li', { class: 'Box-row d-flex flex-items-start' },
        h('span', { class: 'text-bold wb-break-word flex-auto' }, nameNodes(c.subject, { free: true })),
        h('span', { class: 'gg-mono color-fg-muted ml-3 gg-commit-sha', title: c.sha, text: shortSha(c.sha) })))) : null));
}

/** Git LFS objects a push or stack names: staged ones are uploaded before the refs move; the rest must already be on GitHub. */
function lfsPanel(req) {
  const objects = req.lfs?.objects;
  if (!Array.isArray(objects) || !objects.length) return null;
  const uploads = objects.filter((o) => o.upload).length;
  const size = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MiB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${n} bytes`;
  return h('section', { class: 'Box mb-3', 'aria-label': 'Git LFS objects' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: `Git LFS objects (${objects.length})` })),
    h('div', { class: 'Box-body' },
      h('p', { class: 'f6 color-fg-muted mt-0', text: `The pushed commits add Git LFS pointer files. ${uploads ? `On approval, ${uploads} object${uploads === 1 ? '' : 's'} (${size(req.lfs.totalBytes)}) sent by the agent ${uploads === 1 ? 'is' : 'are'} uploaded to GitHub's LFS storage before the branch moves; the content of each matches the SHA-256 in its pointer.` : 'Every object is already on GitHub.'} The file contents are not shown in the diff.` }),
      h('ul', { class: 'Box' }, objects.map((o) => h('li', { class: 'Box-row d-flex flex-items-start' },
        h('span', { class: 'wb-break-word flex-auto' }, revealHidden(o.paths?.length ? o.paths.join(', ') : '(path not shown)')),
        h('span', { class: 'color-fg-muted ml-3 text-small', text: `${size(o.size)}, ${o.upload ? 'upload' : 'on GitHub'}` }),
        h('span', { class: 'gg-mono color-fg-muted ml-3 gg-commit-sha', title: `sha256:${o.oid}`, text: o.oid.slice(0, 12) }))))));
}

// Diffs opened or closed by hand, per request and file, so a change of layout or a redraw keeps them.
const shownDiffs = new Map();
/** The pull requests of a stack from the bottom up: { head, base, new_sha, pr } of each. */
const stackLayers = (req) => req.operation.snapshot.branches ?? req.operation.snapshot.pulls.map((p) => ({ head: p.pr.head.ref, base: p.pr.base.ref, new_sha: p.pr.head.sha, pr: p }));

function comparisonView(req, layout = 'split') {
  const s = { req, files: parseRequestDiff(req), diffLayout: layout };
  const layers = hasDiffLayers(req) ? stackLayers(req) : null;
  return h('section', { class: 'gg-changes', 'aria-label': 'Commits and files changed' },
    h('div', { id: 'gg-commits' }, commitsPanel(req.commits ?? [])), h('div', { id: 'gg-files' }, filesPanel()));

  function commitsPanel(commits) {
    if (!commits.length) return h('div', { class: 'Box blankslate' }, h('p', { text: 'No commits to show.' }));
    const groups = new Map();
    for (const c of commits) {
      const d = new Date(c.date);
      const key = Number.isNaN(d.getTime()) ? 'Unknown date' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    return h('div', null, [...groups].map(([date, list]) => h('div', { class: 'gg-commit-group' },
      h('h3', { class: 'gg-commit-date f5 text-normal' }, h('span', { class: 'gg-commit-marker' }, icon('git-commit', 'octicon-muted')), `Commits on ${date}`),
      h('ul', { class: 'Box' }, list.map((c) => {
        const bodyPre = c.body ? h('pre', { class: 'gg-pre color-fg-muted mt-2', hidden: true }, revealText(c.body)) : null;
        return h('li', { class: 'Box-row d-flex flex-items-start' },
          h('div', { class: 'flex-auto min-width-0' },
            h('div', { class: 'd-flex flex-items-center' },
              h('span', { class: 'text-bold wb-break-word' }, nameNodes(c.subject, { free: true })),
              bodyPre ? h('button', { class: 'btn btn-sm py-0 px-1 ml-2', type: 'button', title: 'Show description', 'aria-label': `Show description of ${shortSha(c.sha)}`, 'aria-expanded': 'false', onclick: (e) => { bodyPre.hidden = !bodyPre.hidden; e.currentTarget.setAttribute('aria-expanded', String(!bodyPre.hidden)); } }, icon('kebab-horizontal')) : null),
            h('div', { class: 'f6 color-fg-muted mt-1' }, h('span', { class: 'text-bold' }, nameNodes(c.author, { free: true })), c.email ? [' <', nameNodes(c.email), '>'] : null, ' committed ', timeEl(c.date),
              c.committer ? [' · committer ', nameNodes(c.committer.name, { free: true }), ' <', nameNodes(c.committer.email), '>'] : null),
            bodyPre),
          h('span', { class: 'gg-mono color-fg-muted ml-3 gg-commit-sha', title: c.sha }, shortSha(c.sha), h('span', { class: 'sr-only', text: ` (full commit id ${c.sha})` })));
      })))));
  }

  function filesPanel() {
    const files = s.files;
    if (!files.length && !layers) {
      const moved = s.req.type === 'pr.create' && s.req.prepareErrors?.length && s.req.headRemoteSha !== s.req.headSha;
      return h('div', { class: 'Box blankslate' }, h('p', { text: moved ? 'Diff not shown for this request.' : s.req.prepareErrors?.length ? 'No diff available because preparation failed.' : 'No changes to show.' }));
    }
    const add = files.reduce((n, f) => n + f.add, 0);
    const del = files.reduce((n, f) => n + f.del, 0);
    const layouts = h('div', { class: 'gg-diff-layout', role: 'group', 'aria-label': 'Diff layout' }, ['split', 'unified'].map((layout) =>
      h('button', { type: 'button', 'aria-pressed': String(s.diffLayout === layout), onclick: (e) => {
        s.diffLayout = layout;
        for (const btn of layouts.children) btn.setAttribute('aria-pressed', String(btn === e.currentTarget));
        fileList.replaceChildren(...fileBoxes());
      } }, layout === 'split' ? 'Split' : 'Unified')));
    // One part per pull request of a stack, also when it changes nothing: the same file can be in several of them.
    const fileBoxes = () => !layers ? files.map(fileBox) : layers.map((layer, i) => {
      const own = files.filter((f) => f.layer === i);
      return h('section', { class: 'gg-layer-files', 'data-stack-layer': String(i + 1), 'aria-label': `Changes of layer ${i + 1}` },
        h('h3', { class: 'h5 mb-2' }, `Layer ${i + 1} of ${layers.length}: `, nameNodes(layer.head), layer.pr ? [` (#${layer.pr.pr.number} `, nameNodes(layer.pr.pr.title, { free: true }), ')'] : null),
        own.length ? own.map(fileBox) : h('div', { class: 'Box blankslate p-3 mb-3' }, h('p', { class: 'mb-0', text: req.prepareErrors?.length ? 'No diff available because preparation failed.' : 'This layer changes no files.' })));
    });
    const fileList = h('div', null, fileBoxes());
    return h('div', null,
      h('div', { class: 'gg-files-toolbar' },
        h('p', null, icon('file-diff', 'octicon-muted mr-1'), 'Showing ', h('strong', { text: `${files.length} changed file${files.length === 1 ? '' : 's'}` }),
          ' with ', h('strong', { text: `${add} addition${add === 1 ? '' : 's'}` }),
          ' and ', h('strong', { text: `${del} deletion${del === 1 ? '' : 's'}` }), '.'), layouts),
      fileList);
  }

  function diffstat(add, del) {
    const total = add + del;
    const boxes = [];
    const nAdd = total ? Math.round((add / total) * 5) : 0;
    const nDel = total ? Math.min(5 - nAdd, Math.round((del / total) * 5)) : 0;
    for (let i = 0; i < 5; i++) boxes.push(h('span', { class: i < nAdd ? 'is-add' : i < nAdd + nDel ? 'is-del' : '' }));
    return h('span', { class: 'gg-diffstat', 'aria-hidden': 'true' }, boxes);
  }

  function fileBox(f) {
    const big = f.lineCount > BIG_FILE_LINES, ends = diffEnds(f);
    // A scrollable region with a name, so a keyboard can scroll long lines.
    const body = h('div', { class: 'gg-diff-wrap', role: 'region', tabindex: '0', 'aria-label': `${markedText(filePath(f))} diff lines${f.layer === undefined ? '' : ` in layer ${f.layer + 1}`}` });
    let loaded = false;
    const key = JSON.stringify([s.req.id, f.layer ?? null, f.status, f.oldPath, f.newPath]), where = f.layer === undefined ? '' : ` in layer ${f.layer + 1}`;
    const load = () => {
      loaded = true;
      body.replaceChildren(diffTable(f, s.diffLayout));
    };
    const box = h('div', { class: 'Box gg-file' });
    const toggleBtn = h('button', { class: 'btn-octicon', type: 'button', 'aria-label': `Toggle diff of ${markedText(filePath(f))}${where}`, 'aria-expanded': 'true' }, icon('chevron-down', 'octicon-muted'));
    const setCollapsed = (c) => {
      box.classList.toggle('is-collapsed', c);
      body.hidden = c;
      toggleBtn.setAttribute('aria-expanded', String(!c));
      toggleBtn.replaceChildren(icon(c ? 'chevron-right' : 'chevron-down', 'octicon-muted'));
      if (!c && !loaded) load();
    };
    toggleBtn.addEventListener('click', () => { setCollapsed(!body.hidden); shownDiffs.set(key, !body.hidden); });

    const statusLabel = { added: ['Added', 'Label--success'], deleted: ['Deleted', 'Label--danger'], renamed: ['Renamed', 'Label--accent'] }[f.status];
    const renamed = f.status === 'renamed' && f.oldPath !== f.newPath;
    // Each name in its own <bdi>: right-to-left letters in one cannot visually swap it with the other.
    const pathNodes = renamed ? [isolated(f.oldPath, { title: false }), ' → ', isolated(f.newPath, { title: false })] : isolated(filePath(f), { title: false });
    const pathTitle = renamed ? `${isolatedText(f.oldPath)} → ${isolatedText(f.newPath)}` : escapedName(filePath(f));
    append(box, [
      h('div', { class: 'gg-file-header' },
        toggleBtn,
        h('span', { class: 'f6 text-bold color-fg-success', text: `+${f.add}` }),
        h('span', { class: 'f6 text-bold color-fg-danger', text: `-${f.del}` }),
        diffstat(f.add, f.del),
        h('span', { class: 'gg-file-path ml-1', title: pathTitle }, pathNodes),
        statusLabel ? h('span', { class: `Label ${statusLabel[1]}`, text: statusLabel[0] }) : null,
        f.binary ? h('span', { class: 'Label', text: 'Binary' }) : null,
        ...nameNotes(renamed ? `${f.oldPath}${f.newPath}` : filePath(f)),
        decomposedName(f) ? h('span', { class: 'Label Label--attention ml-1', text: DECOMPOSED_NOTE }) : null,
        ends.mixed ? h('span', { class: 'Label Label--attention ml-1', title: 'Lines that end with a carriage return are marked <U+000D>', text: 'Mixed line endings' }) : ends.windows ? h('span', { class: 'Label ml-1', text: 'Windows line endings' }) : null,
        ...f.notes.map((n) => h('span', { class: 'Label Label--attention ml-1' }, revealHidden(n)))),
      unreadNote(f),
      body,
    ]);
    if (big && shownDiffs.get(key) !== true) {
      body.replaceChildren(h('div', { class: 'blankslate p-3' },
        h('p', { class: 'mb-2', text: `Large diff (${f.lineCount} lines) is not rendered by default.` }),
        h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': `Load diff of ${markedText(filePath(f))}${where}`, onclick: () => { load(); shownDiffs.set(key, true); body.focus({ preventScroll: true }); } }, 'Load diff')));
    } else load();
    if (shownDiffs.get(key) === false) setCollapsed(true);
    return box;
  }
}

// Shared by code files and operation text fields.
function diffTable(f, layout = 'split', label = filePath(f)) {
  if (!f.hunks.length) {
    const msg = f.binary ? 'Binary file not shown.' : f.notes.length ? f.notes.join('\n') : f.status === 'renamed' ? 'File renamed without changes.' : 'No content changes.';
    return h('div', { class: 'p-3 f6 color-fg-muted text-center', text: msg });
  }
  const rows = [], ends = diffEnds(f), code = (line) => (f.oneLine ? revealHidden : revealText)(ends.text(line));
  if (layout === 'split') {
    const cells = (line, side) => {
      if (line?.t === 'meta' && line.metaSide && line.metaSide !== side) line = null;
      const cls = line ? { add: 'is-add', del: 'is-del', ctx: '', meta: 'is-meta' }[line.t] : 'is-empty';
      return [h('td', { class: `gg-num ${cls}`, text: line?.[side] ?? '' }),
        h('td', { class: `gg-code ${cls}`, 'data-marker': line ? { add: '+', del: '-', ctx: ' ', meta: ' ' }[line.t] : '' }, line ? code(line) : null)];
    };
    for (const hk of f.hunks) {
      rows.push(h('tr', { class: 'is-hunk' }, h('td', { class: 'gg-num' }, icon('unfold', 'octicon-muted', 12)), h('td', { class: 'gg-code', colspan: '3' }, hk.expand ? h('button', { type: 'button', class: 'btn-link', onclick: hk.expand }, hk.header) : revealText(hk.header ?? ''))));
      for (let i = 0; i < hk.lines.length;) {
        const line = hk.lines[i];
        if (line.t === 'add' || line.t === 'del') {
          const removed = [], added = [], oldMeta = [], newMeta = [];
          let side = line.t === 'del' ? 'o' : 'n';
          // A no-newline marker belongs to the preceding side. Keep it below
          // the paired changes so it cannot separate a replacement's two halves.
          while (i < hk.lines.length && ['del', 'add', 'meta'].includes(hk.lines[i].t)) {
            const entry = hk.lines[i++];
            if (entry.t === 'meta') {
              const target = entry.metaSide ?? side;
              (target === 'o' ? oldMeta : newMeta).push({ ...entry, metaSide: target });
            } else {
              side = entry.t === 'del' ? 'o' : 'n';
              (side === 'o' ? removed : added).push(entry);
            }
          }
          for (let j = 0; j < Math.max(removed.length, added.length); j++) rows.push(h('tr', null, cells(removed[j], 'o'), cells(added[j], 'n')));
          for (let j = 0; j < Math.max(oldMeta.length, newMeta.length); j++) rows.push(h('tr', null, cells(oldMeta[j], 'o'), cells(newMeta[j], 'n')));
        } else {
          rows.push(h('tr', null, cells(line, 'o'), cells(line, 'n')));
          i++;
        }
      }
    }
    return h('table', { class: 'gg-diff gg-diff--split', 'aria-label': `Split diff for ${markedText(label)}` },
      h('colgroup', null, h('col', { class: 'gg-split-number' }), h('col', { class: 'gg-split-code' }), h('col', { class: 'gg-split-number' }), h('col', { class: 'gg-split-code' })),
      diffHead(['Old line', 'Old code', 'New line', 'New code']),
      h('tbody', null, rows));
  }
  for (const hk of f.hunks) {
    rows.push(h('tr', { class: 'is-hunk' }, h('td', { class: 'gg-num', colspan: '2' }, icon('unfold', 'octicon-muted', 12)), h('td', { class: 'gg-code' }, hk.expand ? h('button', { type: 'button', class: 'btn-link', onclick: hk.expand }, hk.header) : revealText(hk.header ?? ''))));
    for (const l of hk.lines) {
      const cls = { add: 'is-add', del: 'is-del', ctx: '', meta: 'is-meta' }[l.t];
      const marker = { add: '+', del: '-', ctx: ' ', meta: ' ' }[l.t];
      rows.push(h('tr', { class: cls },
        h('td', { class: 'gg-num', text: l.o ?? '' }),
        h('td', { class: 'gg-num', text: l.n ?? '' }),
        h('td', { class: 'gg-code', 'data-marker': marker }, code(l))));
    }
  }
  return h('table', { class: 'gg-diff', 'aria-label': `Unified diff for ${markedText(label)}` }, diffHead(['Old line', 'New line', 'Code']), h('tbody', null, rows));
}
/** Column headers of a diff table, for screen readers only (the layout already shows them); a row so a caller can add a visible one above. */
const diffHead = (names) => h('thead', null, h('tr', { class: 'gg-diff-head' }, names.map((text) => h('th', { scope: 'col', text }))));

/** GitHub's markdown formatting buttons for a textarea. `locked()` is read on each use. */
function markdownToolbar(body, locked) {
  const tools = [
    ['heading', 'Heading', '### ', '', true], ['bold', 'Bold', '**', '**'], ['italic', 'Italic', '_', '_'],
    ['quote', 'Quote', '> ', '', true], ['code', 'Code', '`', '`'], ['link', 'Link', '[', '](url)'],
    ['list-ordered', 'Numbered list', '1. ', '', true], ['list-unordered', 'Unordered list', '- ', '', true],
    ['tasklist', 'Task list', '- [ ] ', '', true], ['mention', 'Mention', '@', ''], ['cross-reference', 'Reference', '#', ''],
  ];
  const apply = ([, , before, after, lines]) => {
    if (locked() || body.readOnly || body.disabled) return;
    const start = body.selectionStart;
    const end = body.selectionEnd;
    const selected = body.value.slice(start, end);
    const prefix = lines && start && body.value[start - 1] !== '\n' ? '\n' : '';
    const replacement = lines ? prefix + (selected || '').split('\n').map((line) => before + line).join('\n') : before + selected + after;
    body.setRangeText(replacement, start, end, 'end');
    if (!lines) body.setSelectionRange(start + before.length, start + before.length + selected.length);
    body.focus();
    body.dispatchEvent(new Event('input', { bubbles: true }));
  };
  body.addEventListener('keydown', (e) => {
    if (locked() || !(e.metaKey || e.ctrlKey)) return;
    const tool = { b: tools[1], i: tools[2], k: tools[5] }[e.key.toLowerCase()];
    if (tool) { e.preventDefault(); apply(tool); }
  });
  return h('div', { class: 'gg-markdown-toolbar', role: 'toolbar', 'aria-label': 'Markdown formatting' }, tools.map((tool) =>
    h('button', { class: 'gg-format-button', type: 'button', title: tool[1], 'aria-label': tool[1], disabled: locked(), onclick: () => apply(tool) }, icon(tool[0], 'octicon-muted'))));
}

function reviewView(app, id) {
  const recoveryPanel = createRecoveryPanel({ h, api, link: recoveryLink, revealHidden });
  const s = {
    req: null,
    templateAnswers: {},
    templateDirty: false,
    meta: null,
    draft: null,
    diffLayout: 'split',
    bodyTab: 'write',
    saveTimer: null,
    saving: false,
    saveAgain: false,
    busy: false,
    rejectOpen: false,
    cancelOpen: false,
    rejectDraft: '',
    actionError: '',
    slots: [],
    diffKey: null,
    files: [],
  };
  let disposed = false;
  let pollTimer = null;
  let savedDraft = null;
  // The same draft as the daemon returned it: a change that is not from this page was made in another window.
  let daemonDraft = null;
  const el = {}; // live controls on the current render
  const guard = createApproveGuard();
  let metadataUpdates = []; // metadata-only patches for the current render

  const readOnly = () => s.req.status !== 'pending';
  // Reject and Cancel stay available on a request that can never be approved; its editors do not.
  const decisionLocked = () => readOnly() || s.busy;
  const interactionLocked = () => decisionLocked() || headMoved();
  const original = () => s.req.original;

  /** Fetch the request once; `poll` reschedules itself, other callers (409 handling) do not. */
  async function poll() {
    await load(!s.req);
    if (!disposed && !stopped) pollTimer = setTimeout(poll, POLL_MS);
  }
  let stopped = false;

  async function load(first) {
    const saves = s.saves;
    try {
      const req = await api('GET', reqPath(id));
      if (disposed) return;
      setHeaderStatus('');
      // The link to the rules names the repository the page names: a sync's saved destination. A test names none.
      if (first && req.type !== 'gate.test') inbox.setRuleRepo(repoSyncDestination(req));
      if (first && req.type === 'gate.test') {
        renderHeader('gh-gate', null, req.operation.spec.group, null, req.operation.spec.title);
        disposed = true; view = createTestRequestView(app, req, { h, api, screen, status: statusFor });
        return;
      }
      if (first && req.type === 'approvals.update') {
        renderHeader(req.repo, null, req.operation.spec.group, null, req.operation.spec.title);
        disposed = true; view = createRulesChangeView(app, req, { h, api, screen, status: statusFor });
        return;
      }
      if (first && ['secret.set', 'repo.read', 'repo.fetch', 'project.read'].includes(req.type)) {
        // These views have no header code of their own: name the request here. They deliberately
        // fetch no repository metadata, so they show their own acting account, not the top bar's.
        renderHeader(req.repo, null, req.operation?.spec.group, null, req.operation?.spec.title ?? '');
      }
      if (first && req.type === 'secret.set') { disposed = true; view = createSecretSetView(app, req, { h, api, putSecret, screen, status: statusFor }); return; }
      if (first && req.operation) { disposed = true; view = req.type === 'repo.read' || req.type === 'repo.fetch' || req.type === 'project.read' ? createRepositoryReadView(app, req, { h, api, screen, status: statusFor, viewer: () => knownViewer, banner: automaticApprovalBanner }) : operationView(app, id, req); return; }
      if (first) {
        s.req = req;
        s.templateAnswers = clone(req.template?.answers ?? {});
        s.draft = clone(req.draft);
        savedDraft = clone(req.draft); daemonDraft = clone(req.draft);
        s.bodyTab = req.status === 'pending' ? 'write' : 'preview';
        renderPage();
        rereadAccount();
        repoMeta(req.repo, req.headRepo ? id : undefined).then((meta) => {
          if (disposed) return;
          s.meta = meta;
          // Repository suggestions are passive: retain every active review control.
          renderViewer(meta?.viewer);
          for (const update of metadataUpdates) update();
        });
      } else {
        onPoll(req, saves === s.saves);
      }
    } catch (e) {
      if (disposed) return;
      if (e.status === 401 || (first && !s.req)) {
        errorPage(app, e, { retries: true });
        if (e.status === 401 || e.status === 404) stopped = true;
      } else {
        setHeaderStatus(offlineText(e), true);
      }
    }
  }

  function rereadAccount() {
    readAccount(s.req.headRepo ? id : undefined).then(() => { if (disposed) return; for (const update of metadataUpdates) update(); });
  }

  const unsavedEdits = () => !!(s.saveTimer || s.saving || s.templateDirty || !same(s.draft, savedDraft));

  /** True when the daemon's answer changes what we review, apart from the creation plan, which updateActions draws. */
  const showsOther = (a, b) => a.diff !== b.diff || ['headSha', 'baseSha', 'headRemoteSha', 'prepareErrors', 'commits', 'incoming', 'uncertainEarlier'].some((key) => !same(a[key], b[key]));

  /** `current`: no save of this page ended while the answer was on its way, so it holds the newest draft. */
  function onPoll(req, current = true) {
    const prev = s.req;
    // Prepared again elsewhere, perhaps for another account.
    if (req.status === 'pending' && req.prCreation?.revision !== prev.prCreation?.revision) rereadAccount();
    if (req.status !== prev.status) {
      // What failed here has been overtaken, except a Reject: it says that it came too late.
      if (!s.actionError.startsWith('Could not reject:')) s.actionError = '';
      s.conflict = null; s.req = req;
      s.draft = clone(req.draft);
      s.busy = false;
      s.rejectOpen = false;
      if (req.status !== 'pending') { s.rejectDraft = ''; s.bodyTab = 'preview'; }
      renderPage();
      if (req.status !== 'pending') showOutcome(app);
      return;
    }
    if (req.status !== 'pending') {
      if (req.updatedAt !== prev.updatedAt) {
        s.req = req;
        s.draft = clone(req.draft);
        renderPage();
      }
      return;
    }
    // Another window saved an edit. A page without edits of its own shows it.
    if (current && !same(req.draft, daemonDraft) && !unsavedEdits()) {
      s.conflict = null; s.templateDirty = false;
      s.req = req; s.draft = clone(req.draft); savedDraft = clone(req.draft); daemonDraft = clone(req.draft); s.templateAnswers = clone(req.template?.answers ?? {});
      renderPage();
      setSaveState('Updated: this request was edited in another window.');
      return;
    }
    // Still pending: keep the local draft (the human may be typing). Re-render only if the
    // daemon changed what we review (preparation finished, errors appeared).
    const changed = showsOther(req, prev) || !same(req.prCreation, prev.prCreation);
    s.req = { ...req, draft: s.draft };
    if (changed) renderPage();
  }

  // ---- saving

  function scheduleSave() {
    if (readOnly()) return;
    clearTimeout(s.saveTimer);
    setSaveState('Unsaved changes');
    s.saveTimer = setTimeout(save, SAVE_DEBOUNCE_MS);
  }

  async function save({ keepalive = false } = {}) {
    clearTimeout(s.saveTimer);
    s.saveTimer = null;
    if (readOnly() || s.conflict) return;
    if (s.saving) {
      s.saveAgain = true;
      return;
    }
    s.saving = true;
    setSaveState('Saving...');
    try {
      const submittedDraft = clone(s.draft);
      const saved = await api('PUT', reqPath(id, 'draft'), { draft: submittedDraft, saved: clone(daemonDraft), ...(s.req.template ? { templateAnswers: clone(s.templateAnswers) } : {}) }, { keepalive });
      s.saves = (s.saves ?? 0) + 1;
      savedDraft = submittedDraft; daemonDraft = clone(saved.draft);
      if (!s.saveAgain && !s.saveTimer && same(s.draft, submittedDraft)) {
        const changed = showsOther(saved, s.req);
        s.req = { ...saved, draft: s.draft };
        if (changed && !disposed) renderPage();
      } else s.req = { ...s.req, prCreation: saved.prCreation };
      if (!s.saveAgain && !s.saveTimer && s.req.template) { s.req = { ...s.req, template: saved.template }; s.templateDirty = false; }
      updateActions();
      rereadAccount();
      if (!disposed && !s.saveAgain && !s.saveTimer) setSaveState('Draft saved');
    } catch (e) {
      if (!disposed && s.req.status === 'pending') {
        if (e.code === 'edited') await editedElsewhere();
        else if (e.status === 409) load(false);
        else setSaveState(`Could not save draft: ${e.message}`, true);
      }
    } finally {
      s.saving = false;
      if (s.saveAgain) {
        s.saveAgain = false;
        save({ keepalive });
      }
      if (!disposed) updateActions();
    }
  }

  /** Another window saved an edit first: keep both until the human picks one. */
  async function editedElsewhere() {
    try {
      const req = await api('GET', reqPath(id));
      if (disposed) return;
      if (req.status !== 'pending') { onPoll(req); return; }
      s.conflict = req;
      setSaveState('Not saved', true);
      renderPage();
      document.getElementById('gg-edited-elsewhere')?.focus();
    } catch (e) { if (!disposed) setSaveState(`Could not save draft: ${e.message}`, true); }
  }

  function conflictBox() {
    if (!s.conflict || readOnly()) return null;
    const theirs = s.conflict, settle = (keep) => {
      s.conflict = null; s.actionError = ''; savedDraft = clone(theirs.draft); daemonDraft = clone(theirs.draft);
      if (!keep) { s.draft = clone(theirs.draft); s.templateAnswers = clone(theirs.template?.answers ?? {}); s.templateDirty = false; }
      s.req = { ...theirs, draft: s.draft };
      renderPage();
      if (keep) scheduleSave(); else setSaveState('Showing the saved version');
      el.heading?.focus();
    };
    const names = Object.keys({ ...s.draft, ...theirs.draft }).filter((key) => !same(s.draft[key], theirs.draft[key]));
    return screen.editedElsewhere({ names, onLoad: () => settle(false), onKeep: () => settle(true) });
  }

  function setSaveState(text, isError = false) {
    if (!el.saveState) return;
    el.saveState.className = `f6 ${isError ? 'color-fg-danger' : 'color-fg-muted'}`;
    el.saveState.textContent = text;
  }

  function changed() {
    refreshEdited();
    scheduleSave();
    updateActions();
    updateDraftMarkers();
  }

  /** Keep the draft state visible in the heading and tab title, not only on the approve button. */
  function updateDraftMarkers() {
    const isDraft = s.draft.draft === true;
    document.title = `${isDraft ? 'Draft: ' : ''}${s.draft.title || 'Pull request'} · ${s.req.repo} · gh-gate`;
    // The title names what was asked, also once the request ran; the status pill says how it ended.
    if (el.heading) el.heading.textContent = isDraft ? 'Open a draft pull request' : 'Open a pull request';
    if (el.draftLabel) el.draftLabel.hidden = !isDraft;
  }

  // ---- edited indicators

  /** The agent's original value: list items and names marked with the name class, bodies with the body class. */
  function originalNodes(field, v) {
    if (Array.isArray(v)) return v.length ? v.map((item, i) => [i ? '\n' : '', revealName(String(item))]) : '(none)';
    if (typeof v !== 'string' || v === '') return formatValue(field, v);
    return field === 'body' ? revealText(v) : revealName(v);
  }

  function formatValue(field, v) {
    if (Array.isArray(v)) return v.length ? v.join('\n') : '(none)';
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (v == null) return field === 'maintainer-can-modify' ? 'yes' : '(none)';
    if (v === '') return '(empty)';
    return String(v);
  }

  /** A placeholder that shows an "Edited" badge with the agent's original value when the field differs. */
  function editedSlot(field) {
    const slot = h('span', { class: 'gg-edited-slot' });
    s.slots.push({ field, slot });
    fillSlot(field, slot);
    return slot;
  }

  function fillSlot(field, slot) {
    if (same(s.draft[field], original()[field])) {
      slot.replaceChildren();
      return;
    }
    const orig = original()[field];
    slot.replaceChildren(
      h('details', { class: 'gg-edited details-reset details-overlay' },
        h('summary', { class: 'Label Label--attention', title: 'You changed this from what the agent asked for. Click to see the original.', text: 'Edited by you' }),
        h('div', { class: 'gg-original' },
          h('div', { class: 'f6 text-bold color-fg-muted mb-1', text: "Agent's original value" }),
          h('pre', { class: 'gg-pre' }, originalNodes(field, orig)),
          readOnly() ? null : h('button', {
            class: 'btn btn-sm mt-2',
            type: 'button',
            disabled: interactionLocked(),
            onclick: () => {
              if (interactionLocked()) return;
              // The button goes away with the edit: the focus goes to the field it belongs to.
              const place = s.slots.findIndex((entry) => entry.slot === slot);
              if (orig === undefined) delete s.draft[field];
              else s.draft[field] = clone(orig);
              renderPage();
              focusNear(s.slots[place]?.slot);
              scheduleSave();
            },
          }, 'Revert to original'))));
  }

  function refreshEdited() {
    for (const { field, slot } of s.slots) if (slot.isConnected) fillSlot(field, slot);
  }

  // ---- actions

  // The branch on GitHub is no longer at the commit the agent asked for: no Refresh or edit fixes that.
  const headMoved = () => s.req.headRemoteSha !== s.req.headSha;
  const headMovedText = () => `The agent asked to open it from branch ${isolatedText(prHeadRef(s.req))} at ${s.req.headSha.slice(0, 7)}, but the branch ${s.req.headRemoteSha ? `has since moved to ${s.req.headRemoteSha.slice(0, 7)}` : 'has since been deleted on GitHub'}.`;
  function approveBlockers() {
    const mismatch = accountMismatch(s.req, currentViewer(s.meta));
    if (headMoved()) return [`Branch ${isolatedText(prHeadRef(s.req))} on GitHub ${s.req.headRemoteSha ? 'moved' : 'was deleted'} after the agent asked. Reject or cancel this request.`];
    // The approve tooltip is plain text: hidden characters in template labels are shown as markers.
    // Labels sit inside sentences, so they are not direction-isolated there; the template editor isolates them.
    const out = templateFeedback(s.req.template, s.templateAnswers).map(markedText);
    if (mismatch) out.push(accountMismatchReason(mismatch));
    if (s.conflict) out.push('Choose above which edit to use.');
    // One sentence for unsaved edits, whatever they touch.
    const unsaved = !!(s.saveTimer || s.saving || !same(s.draft, savedDraft));
    if (s.templateDirty || (s.req.template && (s.saveTimer || s.saving))) out.push('Save changes and review the rendered template payload before approving.');
    else if (unsaved) out.push('Save changes before approving.');
    if (s.req.prepareErrors?.length) out.push('Preparation failed, see the errors above.');
    const unreadDiff = unreadDiffProblem(s.req.diff, s.files);
    if (unreadDiff) out.push(unreadDiff);
    if (!s.req.prCreation?.plan.viewer || !/^[a-f0-9]{64}$/.test(s.req.prCreation.revision ?? '')) out.push('Refresh GitHub state and review the resolved creation plan and acting account before approving.');
    else if (!unsaved && !prCreationMatches(s.req, s.draft)) out.push('Save changes and review the updated creation plan before approving.');
    if (s.draft.projects.length) out.push('Projects are unavailable; remove project associations before approving.');
    if (!s.draft.title.trim()) out.push('A title is required.');
    if (!s.draft.base.trim()) out.push('A base branch is required.');
    if (s.req.headRemoteSha !== s.req.headSha) out.push(`Branch ${isolatedText(prHeadRef(s.req))} on GitHub is not at the reviewed commit ${s.req.headSha.slice(0, 7)}: ask the agent to resubmit.`);
    return out;
  }

  function updateActions() {
    if (!el.approve) return;
    const blockers = approveBlockers();
    const disabled = s.busy || blockers.length > 0;
    el.approve.disabled = disabled;
    guard.sync(el.approve, contentKey(id, s.req.baseSha, s.req.headSha, s.req.headRemoteSha, s.req.prCreation?.revision, savedDraft, s.req.template?.revision, s.templateAnswers, s.req.uncertainEarlier));
    el.approveCaret.classList.toggle('disabled', disabled);
    el.approve.title = blockers.join(' ');
    el.approveReason?.(s.busy ? [] : blockers);
    if (el.cancelToggle) el.cancelToggle.disabled = s.busy;
    if (el.cancelConfirm) el.cancelConfirm.disabled = s.busy;
    el.approve.textContent = s.draft.draft ? 'Create draft pull request' : 'Create pull request';
    for (const [isDraft, item] of el.typeItems) {
      item.setAttribute('aria-checked', String(s.draft.draft === isDraft));
      item.disabled = s.busy;
    }
    el.reject.disabled = s.busy;
    el.actionError.textContent = s.actionError;
    el.actionError.hidden = !s.actionError;
    if (el.creationContext) el.creationContext.replaceChildren(...[prCreationPanel(s.req, { h, revealHidden }, s.draft)].filter(Boolean));
    if (el.refreshCreation) el.refreshCreation.disabled = s.busy || headMoved() || Boolean(s.saveTimer || s.saving || !same(s.draft, savedDraft));
  }

  async function approve() {
    if (s.busy || approveBlockers().length) return;
    s.busy = true;
    s.actionError = '';
    renderPage();
    try {
      // Persist pending edits first. If they changed the base, the server sees a different base
      // sha than this page shows and refuses, and the page reloads with the new comparison.
      if (s.saveTimer || s.saving) await save();
      if (s.conflict) { s.busy = false; renderPage(); return; }
      const req = await api('POST', reqPath(id, 'approve'), {
        draft: clone(s.draft),
        saved: clone(daemonDraft),
        creationRevision: s.req.prCreation.revision,
        ...(s.req.template ? { templateRevision: s.req.template.revision } : {}),
        // The server refuses if the comparison or the remote branch changed since we showed them.
        baseSha: s.req.baseSha,
        headRemoteSha: s.req.headRemoteSha ?? null,
        ...(s.req.uncertainEarlier ? { uncertainEarlier: s.req.uncertainEarlier } : {}),
      });
      if (disposed) return;
      s.req = req;
      s.draft = clone(req.draft);
      s.bodyTab = 'preview';
      s.busy = false;
      if (req.status !== 'pending') { s.rejectDraft = ''; s.rejectOpen = false; }
      renderPage();
      if (req.status !== 'pending') showOutcome(app);
    } catch (e) {
      if (disposed) return;
      s.busy = false;
      s.actionError = `Could not approve: ${e.message}`;
      renderPage(); showOutcome(app);
      if (e.code === 'edited') await editedElsewhere();
      else if (e.status === 409) load(false);
    }
  }

  async function refreshCreation() {
    if (interactionLocked() || s.saveTimer || s.saving || !same(s.draft, savedDraft)) return;
    const focused = app.contains(document.activeElement);
    s.busy = true; s.actionError = ''; renderPage();
    let refreshed = false;
    try {
      const next = await api('POST', reqPath(id, 'refresh'), {});
      if (disposed) return;
      s.req = next; s.draft = clone(next.draft); savedDraft = clone(next.draft); daemonDraft = clone(next.draft);
      s.templateAnswers = clone(next.template?.answers ?? {}); s.templateDirty = false;
      refreshed = true;
      rereadAccount();
    } catch (e) { if (!disposed) s.actionError = e.message; }
    finally { if (!disposed) { s.busy = false; renderPage(); if (refreshed) setSaveState('GitHub state refreshed. Review the creation plan before approving.'); if (focused && document.activeElement === document.body) (s.actionError ? el.actionError : el.refreshCreation?.disabled ? el.heading : el.refreshCreation)?.focus(); } }
  }

  async function reject(reason) {
    if (decisionLocked()) return;
    s.busy = true;
    s.actionError = '';
    renderPage();
    clearTimeout(s.saveTimer);
    s.saveTimer = null;
    try {
      const req = await api('POST', reqPath(id, 'reject'), { reason });
      if (disposed) return;
      s.req = req;
      s.draft = clone(req.draft);
      s.busy = false;
      if (req.status !== 'pending') { s.rejectDraft = ''; s.rejectOpen = false; }
      s.bodyTab = 'preview';
      renderPage();
      if (req.status !== 'pending') showOutcome(app);
    } catch (e) {
      if (disposed) return;
      s.busy = false;
      s.actionError = `Could not reject: ${e.message}`;
      renderPage(); showOutcome(app);
      if (e.status === 409) load(false);
    }
  }

  // Withdraws the request without a verdict, like the operation pages' Cancel request.
  async function cancelRequest() {
    if (decisionLocked()) return;
    s.busy = true; s.actionError = ''; renderPage();
    clearTimeout(s.saveTimer); s.saveTimer = null;
    try {
      const req = await api('POST', reqPath(id, 'cancel'), {});
      if (disposed) return;
      s.req = req; s.draft = clone(req.draft); s.busy = false; s.cancelOpen = false; s.rejectOpen = false; s.bodyTab = 'preview';
      renderPage();
      showOutcome(app);
    } catch (e) {
      if (disposed) return;
      s.busy = false; s.actionError = `Could not cancel: ${e.message}`; renderPage(); showOutcome(app);
      if (e.status === 409) load(false);
    }
  }

  // ---- rendering

  function renderPage() {
    // Preserve focus and caret across re-renders.
    const active = document.activeElement;
    const focusId = active?.id && app.contains(active) ? active.id : null;
    const sel = focusId && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;

    s.slots = [];
    metadataUpdates = [];
    for (const k of Object.keys(el)) delete el[k];
    const req = s.req;
    el.creationContext = h('div', { class: 'min-width-0' }, prCreationPanel(req, { h, revealHidden }, s.draft));
    if (s.diffKey !== req.diff) {
      s.diffKey = req.diff;
      s.files = parseRequestDiff(req);
    }
    renderHeader(req.repo, s.meta?.viewer, 'Pull requests', null, req.draft?.draft ? 'Create draft pull request' : 'Create pull request');

    app.replaceChildren(
      h('div', { class: 'gg-page' },
        subhead(),
        el.accountNotice,
        outcomeBox(statusBanner()),
        // The decision bar, where it is shown otherwise, is gone.
        req.status !== 'pending' && s.actionError ? h('div', { class: 'flash flash-warn mb-3', role: 'alert', text: s.actionError }) : null,
        unknownEarlierNotice(req, h), automaticApprovalBanner(req, h),
        recoveryProvenance(req, h), recoveryPanel(req),
        conflictBox(),
        prepareErrors(),
        rangeBar(),
        el.creationContext,
        h('div', { class: 'gg-layout' }, mainColumn(), sidebar()),
        changesSection(),
        agentPanel(),
        readOnly() ? null : actionsBar()));
    updateActions();
    updateDraftMarkers();
    el.accountNotice.replaceChildren(...[screen.accountNotice(accountMismatch(s.req, currentViewer(s.meta)))].filter(Boolean));

    if (focusId) {
      const f = document.getElementById(focusId);
      if (f) {
        f.focus({ preventScroll: true });
        if (sel && typeof f.setSelectionRange === 'function') {
          try {
            f.setSelectionRange(sel[0], sel[1]);
          } catch {
            /* not a text control */
          }
        }
      }
    }
  }

  function subhead() {
    // The shared status line and identity line (ui/screen.js), as on every other request page.
    const identity = h('div', { class: 'gg-identity-host' });
    const updateIdentity = () => identity.replaceChildren(screen.identityLine(s.req, { actor: actingAccount(s.req, currentViewer(s.meta)) }));
    updateIdentity(); metadataUpdates.push(updateIdentity);
    const account = el.accountNotice = h('div');
    const updateMismatch = () => { account.replaceChildren(...[screen.accountNotice(accountMismatch(s.req, currentViewer(s.meta)))].filter(Boolean)); updateActions(); };
    metadataUpdates.push(updateMismatch);
    return h('div', { class: 'Subhead gg-page-heading' },
      h('div', { class: 'd-flex flex-items-center flex-auto' },
        el.heading = h('h1', { class: 'Subhead-heading', tabindex: '-1' }),
        el.draftLabel = h('span', { class: 'State gg-draft-state ml-2', title: 'GitHub creates this pull request as a draft' }, icon('git-pull-request-draft'), 'Draft')),
      screen.statusLine(s.req, statusFor(s.req)), identity,
      h('div', { class: 'Subhead-description', text: readOnly()
        ? 'This request is closed. Everything below is read-only.'
        : headMoved() ? '' : 'The agent asks to open this pull request. Check the branches, edit the details if needed, then create or reject it.' }));
  }

  function statusBanner() {
    const r = s.req;
    switch (r.status) {
      case 'approved':
        return h('div', { class: 'flash mb-3 d-flex flex-items-center' }, icon('sync', 'octicon-accent mr-2'),
          h('span', null, knownCreatedPr(r) ? 'Finishing pull request associations' : 'Creating pull request', h('span', { class: 'AnimatedEllipsis' })));
      case 'done': {
        const url = knownCreatedPr(r)?.url;
        return h('div', { class: 'flash flash-success mb-3 d-flex flex-items-center flex-wrap' }, icon('check', 'octicon-open mr-2'),
          h('span', { class: 'mr-1', text: 'Pull request created:' }),
          url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'text-bold', text: url }) : h('span', { class: 'text-bold', text: String(r.result?.url ?? '(no url)') }),
          r.result?.edited ? h('span', { class: 'ml-2 color-fg-muted', text: '(with your edits)' }) : null);
      }
      case 'failed': {
        const known = knownCreatedPr(r);
        return h('div', { class: 'flash flash-error mb-3' },
          h('div', { class: 'd-flex flex-items-center text-bold mb-1' }, icon('alert', 'octicon-danger mr-2'), known ? `Pull request #${known.number} was created; a later step failed` : 'Pull request creation was not confirmed'),
          known ? h('p', null, 'This request created ', h('a', { href: known.url, target: '_blank', rel: 'noopener noreferrer', text: `pull request #${known.number}` }), '. Do not create it again. The steps below show what else was done.') : null,
          h('pre', { class: 'gg-pre', 'data-error': '' }, revealHidden(r.error ?? 'Unknown error')));
      }
      case 'rejected':
        return h('div', { class: 'flash flash-error mb-3' },
          h('div', { class: 'd-flex flex-items-center text-bold mb-1' }, icon('git-pull-request-closed', 'octicon-danger mr-2'), 'Rejected'),
          h('p', { class: 'mb-1', 'data-rejected-by': '' }, 'You rejected this request ', timeEl(r.log?.findLast?.((e) => /^rejected/.test(e.msg))?.at ?? r.updatedAt), '. The agent received this reason:'),
          h('pre', { class: 'gg-pre', 'data-reject-reason': '' }, revealText(r.rejectReason || '(no reason given)')));
      case 'cancelled':
        return h('div', { class: 'flash flash-warn mb-3 d-flex flex-items-center' }, icon('skip', 'octicon-muted mr-2'), cancelledText(r));
      default:
        return null;
    }
  }

  function prepareErrors() {
    const errs = s.req.prepareErrors ?? [];
    const moved = !readOnly() && headMoved();
    if (!errs.length && !moved) return null;
    // One message: what is wrong and what to do. The raw errors stay available, collapsed.
    return h('div', { class: 'flash flash-error mb-3', 'data-pr-create-blocked': '' },
      h('div', { class: 'd-flex flex-items-center text-bold' }, icon('stop', 'octicon-danger mr-2'), moved ? 'This request cannot be approved' : 'gh-gate could not prepare this request'),
      h('p', { class: 'mt-1 mb-0' }, moved ? [revealHidden(headMovedText()), ' Reject or cancel it; the agent must send a new request.'] : 'Refresh GitHub state to try again. If it still fails, reject the request and tell the agent why.'),
      errs.length ? h('details', { class: 'mt-2 f6' }, h('summary', { text: 'Error details' }), h('ul', { class: 'mt-1 mb-0' }, errs.map((e) => h('li', null, revealHidden(String(e)))))) : null);
  }

  function rangeBar() {
    const r = s.req;
    // The value stays the raw branch name; the label shows it with markers and isolated.
    const baseOption = (b) => h('option', { value: b, label: isolatedText(b) });
    const branches = () => [...new Set([s.meta?.defaultBranch, r.original.base, s.draft.base].filter((b) => typeof b === 'string' && b))];
    const baseInput = h('input', {
      class: 'form-control input-sm input-monospace',
      id: 'gg-base',
      type: 'text',
      list: 'gg-base-options',
      value: s.draft.base,
      'aria-label': 'Base branch',
      spellcheck: 'false',
      autocomplete: 'off',
      disabled: interactionLocked(),
      oninput: (e) => {
        if (interactionLocked()) return;
        s.draft.base = e.target.value.trim();
        changed();
      },
    });
    const baseMenu = h('details', { class: 'details-reset details-overlay gg-base-menu',
      ontoggle: (e) => { if (e.target.open) { closeMenus(e.target); baseInput.focus(); } },
    },
      h('summary', { class: 'btn btn-sm gg-branch-button', role: 'button', 'aria-label': 'Choose base branch' },
        h('span', { class: 'color-fg-muted text-bold', text: 'base:' }), h('span', { id: 'gg-base-label' }, nameNodes(s.draft.base)), icon('triangle-down', 'octicon-muted')),
      h('div', { class: 'SelectMenu' }, h('div', { class: 'SelectMenu-modal' },
        h('header', { class: 'SelectMenu-header' }, h('span', { class: 'SelectMenu-title', text: 'Choose a base branch' })),
        h('div', { class: 'SelectMenu-filter' }, baseInput, h('datalist', { id: 'gg-base-options' }, branches().map(baseOption))),
        branchChoices())));
    function branchChoices() {
      return h('div', { class: 'SelectMenu-list' }, branches().map((branch) => h('button', { class: 'SelectMenu-item', type: 'button', 'data-value': branch, disabled: interactionLocked(), onclick: () => {
        if (interactionLocked()) return;
        s.draft.base = branch; baseInput.value = branch; document.getElementById('gg-base-label').replaceChildren(...nameNodes(branch)); baseMenu.open = false; changed();
      } }, icon('git-branch', 'octicon-muted mr-2'), nameNodes(branch))));
    }
    metadataUpdates.push(() => {
      baseMenu.querySelector('datalist').replaceChildren(...branches().map(baseOption));
      const choices = branchChoices();
      updateMenuItems(baseMenu.querySelector('.SelectMenu-list'), [...choices.children]);
    });
    baseInput.addEventListener('input', () => { document.getElementById('gg-base-label').replaceChildren(...(s.draft.base ? nameNodes(s.draft.base) : ['Choose branch'])); });
    // A closed request shows the base as text: no menu, no caret.
    const baseShown = readOnly() || headMoved() ? h('span', { class: 'gg-branch-button gg-base-branch', 'data-read-only': '' },
      h('span', { class: 'color-fg-muted text-bold', text: 'base:' }), h('span', { id: 'gg-base-label' }, nameNodes(s.draft.base))) : baseMenu;
    // A fork PR names both repositories, as GitHub's cross-repository compare bar does.
    const repoChip = (label, name) => h('span', { class: 'gg-branch-button', 'data-fork-repo': label },
      h('span', { class: 'color-fg-muted text-bold', text: `${label} repository:` }), h('span', null, nameNodes(name, { title: false })));
    const headRepoName = r.prCreation?.plan.headRepository?.fullName ?? r.headRepo;
    return h('div', { class: 'gg-range', ...(r.headRepo ? { 'data-fork-pr': '' } : {}) },
      icon('git-compare', 'octicon-muted gg-range-icon'),
      r.headRepo ? repoChip('base', r.repo) : null,
      baseShown,
      editedSlot('base'),
      icon('arrow-left', 'octicon-muted'),
      r.headRepo ? repoChip('head', headRepoName) : null,
      h('span', { class: 'gg-branch-button gg-head-branch', title: `${isolatedText(r.head)} @ ${r.headSha}` },
        h('span', { class: 'color-fg-muted text-bold', text: 'compare:' }), h('span', null, nameNodes(r.head, { title: false }))),
      readOnly() || headMoved() ? null : h('div', { class: 'gg-range-status' }, icon(r.headRemoteSha === r.headSha ? 'check' : 'alert', r.headRemoteSha === r.headSha ? 'octicon-open' : 'octicon-attention'),
        h('span', null, h('strong', { class: r.headRemoteSha === r.headSha ? 'color-fg-success' : '', text: r.headRemoteSha === r.headSha ? 'Ready for review.' : r.headRemoteSha ? 'Branch moved.' : 'Branch deleted.' }),
          h('span', { class: 'color-fg-muted', text: r.headRemoteSha === r.headSha ? ` Comparing commit ${shortSha(r.headSha)}.` : ` Was ${shortSha(r.headSha)}.` }))));
  }

  function agentPanel() {
    const r = s.req;
    const a = r.agent ?? {};
    const env = a.env && typeof a.env === 'object' ? Object.entries(a.env) : [];
    const row = (k, ...v) => [h('dt', { text: k }), h('dd', null, ...v)];
    return h('details', { class: 'Box gg-agent-panel' },
      h('summary', { class: 'Box-header d-flex flex-items-center p-2 px-3' },
        icon('terminal', 'mr-2'),
        h('span', { class: 'Box-title mr-2', text: 'Agent request' }),
        h('span', { class: 'Label Label--attention', text: 'Unverified' }),
        h('span', { class: 'flex-auto' }),
        h('span', { class: 'f6 color-fg-muted' }, 'requested ', timeEl(r.createdAt))),
      h('div', { class: 'Box-body' },
        h('div', { class: 'flash flash-warn mb-3 f6 d-flex' }, icon('alert', 'octicon-attention mr-2'),
          h('span', { text: r.headRepo
            ? 'The command, directory, PID and environment below are claimed by the agent and not verified. Commits and files changed come from the GitHub fork comparison at the pinned commits.'
            : 'The command, directory, PID and environment below are claimed by the agent and not verified. Commits and files changed are computed by gh-gate from its own mirror at the pinned head SHA.' })),
        h('dl', { class: 'gg-kv' },
          row('Command', h('pre', { class: 'gg-pre' }, revealHidden(shellQuote(a.argv)))),
          row('Working directory', h('span', { class: 'gg-mono' }, nameNodes(a.cwd ?? ''))),
          row('PID', h('span', { class: 'gg-mono', text: String(a.pid ?? '') })),
          row('Repository', h('span', { class: 'gg-mono', text: r.repo })),
          row('Head', h('span', { class: 'gg-mono' }, nameNodes(r.head), ` @ ${r.headSha}`)),
          row('Base SHA', h('span', { class: 'gg-mono', text: r.baseSha ?? '(unknown)' })),
          row('Request', h('span', { class: 'gg-mono', text: r.id })),
          row('Created', h('span', { text: new Date(r.createdAt).toLocaleString() }), ' (', timeEl(r.createdAt), ')'),
          row('Environment', env.length
            ? h('details', null, h('summary', { class: 'color-fg-accent', text: `${env.length} variables` }),
              h('table', { class: 'gg-env mt-1' }, env.map(([k, v]) => h('tr', null, h('th', { scope: 'row', class: 'text-normal text-left', text: k }), h('td', { text: String(v) })))))
            : h('span', { class: 'color-fg-muted', text: '(none)' })),
          r.log?.length
            ? row('Activity', h('ul', { class: 'list-style-none f6' }, r.log.map((l) => h('li', null, h('span', { class: 'color-fg-muted mr-2' }, timeEl(l.at)), h('span', null, revealHidden(l.msg))))))
            : null)));
  }

  function mainColumn() {
    const ro = readOnly() || headMoved();
    const organizationFork = s.req.prCreation?.plan.headRepository?.ownerType === 'Organization';
    const maintainerEdit = s.req.headRepo ? h('div', { class: 'mb-3' },
      h('label', { class: 'gg-check' }, h('input', {
        id: 'gg-maintainer-edit', type: 'checkbox', checked: !organizationFork && s.draft['maintainer-can-modify'] !== false,
        disabled: organizationFork || interactionLocked(),
        'aria-describedby': organizationFork ? 'gg-maintainer-edit-note' : undefined,
        onchange: (e) => {
          if (organizationFork || interactionLocked()) return;
          if (e.target.checked && s.req.original['maintainer-can-modify'] === undefined) delete s.draft['maintainer-can-modify'];
          else s.draft['maintainer-can-modify'] = e.target.checked;
          changed();
        },
      }), 'Allow maintainers to edit'),
      organizationFork
        ? h('p', { class: 'note mb-0', id: 'gg-maintainer-edit-note', text: 'GitHub does not allow maintainer edits on pull requests from organization-owned forks.' })
        : editedSlot('maintainer-can-modify')) : null;
    const title = h('input', {
      class: 'form-control width-full',
      id: 'gg-title',
      type: 'text',
      value: s.draft.title,
      placeholder: 'Title',
      'aria-label': 'Title',
      'aria-required': 'true',
      required: true,
      disabled: interactionLocked(),
      oninput: (e) => {
        if (interactionLocked()) return;
        s.draft.title = e.target.value;
        changed();
      },
    });
    const body = h('textarea', {
      class: 'form-control',
      id: 'gg-body',
      placeholder: 'Add your description here...',
      'aria-label': 'Description',
      'aria-describedby': ro ? null : 'gg-markdown-help',
      disabled: interactionLocked(),
      oninput: (e) => {
        if (interactionLocked()) return;
        s.draft.body = e.target.value;
        changed();
      },
    });
    body.value = s.draft.body;
    const previewMarkdown = (text, repo) => renderMarkdown(text, repo, s.req.headRepo ? id : undefined);
    const templatePanel = templateEditor({ h, req: s.req, api, renderMarkdown: previewMarkdown, answers: s.templateAnswers, readOnly: ro, busy: s.busy, dirty: Boolean(s.saveTimer || s.saving || s.templateDirty || !same(s.draft, savedDraft)),
      onChange: (answers, rendered) => { if (interactionLocked()) return; s.templateAnswers = answers; s.templateDirty = true; if (rendered !== undefined) { s.draft.body = rendered; body.value = rendered; } changed(); },
      onSelect: async (selection) => {
        if (interactionLocked()) return;
        if (s.saveTimer || s.saving || s.templateDirty || !same(s.draft, savedDraft)) { s.actionError = 'Save changes before selecting a template.'; updateActions(); return; }
        // Selection replaces the saved draft. Lock every editor before awaiting it so no
        // human edits or approval of the previous payload can race the response.
        s.busy = true; s.actionError = ''; renderPage();
        setSaveState('Selecting template…');
        try {
          const next = await api('PUT', reqPath(id, 'template'), { ...selection, saved: clone(daemonDraft) });
          if (disposed) return;
          s.req = next; s.draft = clone(next.draft); savedDraft = clone(next.draft); daemonDraft = clone(next.draft); s.templateAnswers = clone(next.template.answers); s.templateDirty = false; s.actionError = ''; rereadAccount();
        } catch (e) { if (disposed) return; if (e.code === 'edited') { s.busy = false; await editedElsewhere(); } else s.actionError = e.message; }
        finally { if (!disposed) { s.busy = false; renderPage(); } }
      },
    });
    body.readOnly = Boolean(s.req.template?.definition.form);

    const preview = h('div', { class: 'markdown-body gg-preview' });

    const toolbar = markdownToolbar(body, interactionLocked);
    const writePanel = h('div', { id: 'gg-body-write', role: 'tabpanel', 'aria-labelledby': 'gg-write-tab' }, body);
    preview.id = 'gg-body-preview';
    preview.setAttribute('role', 'tabpanel');
    preview.setAttribute('aria-labelledby', 'gg-preview-tab');
    const writeTab = h('button', { class: 'tabnav-tab', type: 'button', role: 'tab', id: 'gg-write-tab', 'aria-controls': 'gg-body-write' }, 'Write');
    const previewTab = h('button', { class: 'tabnav-tab', type: 'button', role: 'tab', id: 'gg-preview-tab', 'aria-controls': 'gg-body-preview' }, 'Preview');
    let previewSeq = 0;
    const showTab = async (which) => {
      s.bodyTab = which;
      writeTab.setAttribute('aria-selected', String(which === 'write'));
      previewTab.setAttribute('aria-selected', String(which === 'preview'));
      writeTab.tabIndex = which === 'write' ? 0 : -1;
      previewTab.tabIndex = which === 'preview' ? 0 : -1;
      toolbar.hidden = which !== 'write';
      writePanel.hidden = which !== 'write';
      preview.hidden = which !== 'preview';
      if (which !== 'preview') return;
      const seq = ++previewSeq;
      const source = s.draft.body;
      const currentPreview = () => !disposed && preview.isConnected && seq === previewSeq && s.bodyTab === 'preview' && s.draft.body === source;
      if (!source.trim()) {
        preview.replaceChildren(h('p', { class: 'color-fg-muted', text: 'Nothing to preview' }));
        return;
      }
      preview.replaceChildren(h('p', { class: 'color-fg-muted', text: 'Loading preview...' }));
      try {
        const frag = await previewMarkdown(source, s.req.repo);
        if (currentPreview()) preview.replaceChildren(frag);
      } catch (e) {
        if (currentPreview()) preview.replaceChildren(h('p', { class: 'color-fg-danger', text: `Preview failed: ${e.message}` }));
      }
    };
    writeTab.addEventListener('click', () => showTab('write'));
    previewTab.addEventListener('click', () => showTab('preview'));
    for (const tab of [writeTab, previewTab]) tab.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const which = e.key === 'Home' ? 'write' : e.key === 'End' ? 'preview' : s.bodyTab === 'write' ? 'preview' : 'write';
      showTab(which);
      (which === 'write' ? writeTab : previewTab).focus();
    });
    // A closed request shows the description as rendered text, without the editor controls.
    showTab(ro ? 'preview' : s.bodyTab);

    el.saveState = h('span', { class: 'f6 color-fg-muted' });

    const viewerAvatar = h('div', { class: 'd-none d-md-block' });
    const updateAvatar = () => viewerAvatar.replaceChildren(avatar(s.meta?.viewer?.avatarUrl, 40, s.meta?.viewer?.login));
    updateAvatar(); metadataUpdates.push(updateAvatar);
    return h('div', { class: 'gg-main' },
      templatePanel,
      maintainerEdit,
      h('div', { class: 'gg-comment' },
        viewerAvatar,
        h('div', { class: 'gg-comment-box' },
          h('div', { class: 'gg-title-field' },
            h('div', { class: 'd-flex flex-items-center mb-1' },
              h('label', { class: 'gg-field-label', for: 'gg-title', text: readOnly() ? 'Title' : 'Add a title *' }), editedSlot('title')),
            title),
          h('div', { class: 'gg-description-field' },
            h('div', { class: 'd-flex flex-items-center mb-1' },
              h('label', { class: 'gg-field-label', for: 'gg-body', text: readOnly() ? 'Description' : 'Add a description' }), editedSlot('body')),
            h('div', { class: 'gg-editor Box' },
              ro ? null : h('div', { class: 'gg-editor-header' }, h('div', { class: 'tabnav', role: 'tablist', 'aria-label': 'Description editor' }, writeTab, previewTab), toolbar),
              h('div', { class: 'gg-editor-body' }, writePanel, preview),
              ro ? null : h('div', { class: 'gg-editor-footer', id: 'gg-markdown-help' }, icon('markdown', 'octicon-muted'), 'Markdown is supported'))),
          ro ? null : h('div', { class: 'gg-approval-note' }, icon('info', 'octicon-muted'),
            h('span', null, 'Creating this pull request approves the agent’s request. ',
              h('strong', { text: 'Nothing is pushed.' }))))),
      ro ? null : h('div', { class: 'gg-save-state', role: 'status' }, el.saveState));
  }

  function actionsBar() {
    el.approve = h('button', { class: 'btn btn-primary BtnGroup-item', type: 'button', id: 'gg-approve', onclick: approve }, 'Create pull request');
    el.approveCaret = h('summary', { class: 'btn btn-primary BtnGroup-item', role: 'button', 'aria-label': 'Select pull request type', 'aria-haspopup': 'menu' }, icon('triangle-down'));
    el.typeItems = [false, true].map((isDraft) => [isDraft, h('button', {
      class: 'SelectMenu-item flex-items-start',
      type: 'button',
      role: 'menuitemradio',
      onclick: (e) => {
        if (decisionLocked()) return;
        s.draft.draft = isDraft;
        e.target.closest('details').open = false;
        changed();
      },
    },
    icon('check', 'SelectMenu-icon SelectMenu-icon--check'),
    h('div', null,
      h('div', { class: 'text-bold', text: isDraft ? 'Create draft pull request' : 'Create pull request' }),
      h('div', { class: 'color-fg-muted', text: isDraft ? 'Cannot be merged until marked ready for review' : 'Open a pull request that is ready for review' })))]);

    el.reject = h('button', {
      class: screen.rejectClass,
      type: 'button',
      id: 'gg-reject',
      'aria-expanded': String(s.rejectOpen),
      onclick: () => {
        if (decisionLocked()) return;
        s.rejectOpen = true; s.cancelOpen = false;
        el.rejectForm.hidden = false; el.cancelForm.hidden = true;
        el.reject.setAttribute('aria-expanded', 'true'); el.cancelToggle.setAttribute('aria-expanded', 'false');
        el.rejectReason.focus();
      },
    }, 'Reject…');
    el.cancelConfirm = h('button', { type: 'button', class: 'btn', id: 'gg-cancel-request', onclick: cancelRequest }, 'Cancel request');
    el.cancelForm = h('div', { class: 'gg-decision-form', hidden: !s.cancelOpen, 'data-cancel-request': '' },
      h('p', { class: 'f6 color-fg-muted mb-2', text: 'Withdraws this request without approving or rejecting it. The agent sees it as cancelled, as if it had cancelled it itself.' }),
      el.cancelConfirm);
    el.cancelToggle = h('button', { type: 'button', class: 'btn btn-invisible', 'aria-expanded': String(s.cancelOpen), onclick: () => {
      if (decisionLocked()) return;
      s.cancelOpen = !s.cancelOpen; s.rejectOpen = false;
      el.cancelForm.hidden = !s.cancelOpen; el.rejectForm.hidden = true;
      el.cancelToggle.setAttribute('aria-expanded', String(s.cancelOpen)); el.reject.setAttribute('aria-expanded', 'false');
    } }, shortLabel(h, 'Cancel', ' request', '…'));

    // An id and a tab index, so that the reload after a conflict keeps the focus on it.
    el.actionError = h('div', { class: 'flash flash-error mt-2 f6', id: 'gg-action-error', tabindex: '-1', 'data-outcome': '', hidden: true });
    el.refreshCreation = h('button', { class: 'btn', type: 'button', onclick: refreshCreation }, shortLabel(h, 'Refresh', ' GitHub state'));

    const reason = screen.approveReason(el.approve);
    el.approveReason = reason.update;
    // The shared decision bar: neutral Reject, Refresh and Cancel on the left; the approve split button on the right.
    return h('section', { class: 'gg-decision gg-actions', 'aria-label': 'Review decision' },
      rejectForm(), el.cancelForm,
      h('div', { class: 'gg-decision-row gg-actions-buttons' },
        h('div', { class: 'gg-decision-secondary' }, el.reject, el.refreshCreation, el.cancelToggle),
        h('div', { class: 'gg-decision-primary' },
          reason.element,
          editedSlot('draft'),
          h('div', { class: 'BtnGroup gg-split' },
            el.approve,
            h('details', { class: 'details-reset details-overlay BtnGroup-parent' },
              el.approveCaret,
              h('div', { class: 'SelectMenu' }, h('div', { class: 'SelectMenu-modal' }, h('div', { class: 'SelectMenu-list', role: 'menu' }, el.typeItems.map(([, item]) => item)))))))),
      el.actionError,
      screen.decisionHelp());
  }

  function rejectForm() {
    const built = createRejectForm({ h, value: s.rejectDraft, open: s.rejectOpen, disabled: s.busy,
      onInput: (text) => { if (!decisionLocked()) s.rejectDraft = text; }, onReject: (text) => { if (!decisionLocked()) reject(text); },
      onClose: () => {
        s.rejectOpen = false;
        el.rejectForm.hidden = true;
        el.reject.setAttribute('aria-expanded', 'false'); el.reject.focus();
      } });
    el.rejectReason = built.reason;
    return el.rejectForm = built.form;
  }

  // ---- sidebar

  function sidebar() {
    const meta = () => s.meta && !s.meta.error ? s.meta : null;
    const users = () => (meta()?.assignable ?? []).map((u) => ({ value: u.login, label: u.login, avatarUrl: u.avatarUrl }));
    const notice = h('div');
    const updateNotice = () => notice.replaceChildren(...(s.meta?.error ? [h('div', { class: 'flash flash-warn f6 mb-3', text: `Could not load repository metadata: ${s.meta.error}. You can still type values.` })] : []));
    updateNotice(); metadataUpdates.push(updateNotice);
    return h('div', { class: 'gg-sidebar' }, notice,
      sidebarItem({ field: 'reviewers', title: 'Reviewers', menuTitle: 'Request up to 15 reviewers', empty: 'No reviews', metadata: () => ({ options: users() }), kind: 'user' }),
      sidebarItem({ field: 'assignees', title: 'Assignees', menuTitle: 'Assign up to 10 people', empty: 'No one assigned', metadata: () => ({ options: users(), viewer: meta()?.viewer }), kind: 'user' }),
      sidebarItem({ field: 'labels', title: 'Labels', menuTitle: 'Apply labels to this pull request', empty: 'None yet', kind: 'label',
        metadata: () => ({ options: (meta()?.labels ?? []).map((l) => ({ value: l.name, label: l.name, sub: l.description, color: l.color })) }) }),
      projectsUnavailable(),
      sidebarItem({ field: 'milestone', title: 'Milestone', menuTitle: 'Set milestone', empty: 'No milestone', kind: 'milestone', single: true,
        metadata: () => ({ options: (meta()?.milestones ?? []).map((m) => ({ value: m.title, label: m.title })) }) }),
      );
  }

  function projectsUnavailable() {
    const names = [...new Set([...(original().projects ?? []), ...(s.draft.projects ?? [])])];
    if (!names.length) return null; // nothing was asked for; projects are added after creation with their own request
    return h('section', { class: 'gg-sidebar-item gg-projects-unavailable', 'aria-label': 'Projects unavailable' },
      h('div', { class: 'gg-sidebar-heading', text: 'Projects' }),
      h('p', { class: 'f6 color-fg-muted', text: 'Add this pull request to a project after creation with gh-gate project item-add.' }),
      names.length ? h('div', null, h('p', { class: 'f6 text-bold', text: 'Requested project names (retained for review)' }), h('ul', null, names.map((name) => h('li', null, revealHidden(name)))),
        s.draft.projects.length ? h('p', { class: 'f6 color-fg-danger', text: 'Remove these unsupported associations before approval, then refresh the creation plan.' }) : h('p', { class: 'f6 color-fg-muted', text: 'Removed from this draft; original names remain in the request history.' })) : null,
      s.draft.projects.length && !readOnly() ? h('button', { class: 'btn btn-sm', type: 'button', disabled: interactionLocked(), onclick: () => {
        if (interactionLocked()) return; s.draft.projects = []; renderPage(); changed();
      } }, 'Remove project associations from request') : null);
  }

  function sidebarItem(cfg) {
    Object.assign(cfg, cfg.metadata?.());
    const { field, single } = cfg;
    const selected = () => (single ? (s.draft[field] == null ? [] : [s.draft[field]]) : s.draft[field]);
    const labelColor = (name) => cfg.options.find((o) => o.value === name)?.color;
    const avatarOf = (login) => cfg.options.find((o) => o.value === login)?.avatarUrl;
    const values = h('div');

    const renderValues = () => {
      const sel = selected();
      if (!sel.length) {
        const empty = h('span', { class: 'color-fg-muted', text: cfg.empty });
        if (cfg.viewer?.login && !interactionLocked()) {
          values.replaceChildren(h('div', null, empty, ' ', h('button', { class: 'btn-link', type: 'button', onclick: () => { toggle(cfg.viewer.login); focusNear(values); } }, 'Assign yourself')));
        } else values.replaceChildren(empty);
        return;
      }
      values.replaceChildren();
      append(values, [
        cfg.kind === 'label'
          ? h('div', { class: 'd-flex flex-wrap' }, sel.map((v) => labelEl(v, labelColor(v))))
          : sel.map((v) => h('div', { class: 'gg-sidebar-value' },
            cfg.kind === 'user' ? (v.includes('/') ? icon('people', 'octicon-muted') : avatar(avatarOf(v) ?? `https://avatars.githubusercontent.com/${encodeURIComponent(v)}`, 20, v))
              : icon(cfg.kind === 'milestone' ? 'milestone' : 'table', 'octicon-muted'),
            h('span', { class: cfg.kind === 'user' ? 'text-bold' : '' }, nameNodes(v)))),
      ]);
    };

    const toggle = (value) => {
      const v = String(value).trim();
      if (!v || interactionLocked()) return;
      if (single) s.draft[field] = s.draft[field] === v ? null : v;
      else s.draft[field] = s.draft[field].includes(v) ? s.draft[field].filter((x) => x !== v) : [...s.draft[field], v];
      renderValues();
      renderList();
      changed();
      if (single) menu.open = false;
    };

    const filter = h('input', { class: 'SelectMenu-input form-control', type: 'text', placeholder: cfg.kind === 'project' ? 'Type a project name' : 'Filter, or type a value', 'aria-label': 'Filter', autocomplete: 'off', spellcheck: 'false', oninput: () => renderList() });
    const list = h('div', { class: 'SelectMenu-list', role: 'menu' });

    function renderList() {
      const q = filter.value.trim();
      const ql = q.toLowerCase();
      const sel = selected();
      const all = [...cfg.options];
      for (const v of sel) if (!all.some((o) => o.value === v)) all.push({ value: v, label: v, custom: true });
      const shown = all.filter((o) => !ql || o.label.toLowerCase().includes(ql) || (o.sub ?? '').toLowerCase().includes(ql));
      const items = [];
      if (q && !all.some((o) => o.value === q)) {
        items.push(h('button', { class: 'SelectMenu-item', type: 'button', role: 'menuitem', 'data-value': `typed:${q}`, onclick: () => { toggle(q); filter.value = ''; renderList(); } },
          icon('plus', 'SelectMenu-icon'), h('span', null, 'Add ', h('strong', { text: q }))));
      }
      for (const o of shown) {
        items.push(h('button', { class: 'SelectMenu-item', type: 'button', role: single ? 'menuitemradio' : 'menuitemcheckbox', 'data-value': `option:${o.value}`, 'aria-checked': String(sel.includes(o.value)), onclick: () => toggle(o.value) },
          icon('check', 'SelectMenu-icon SelectMenu-icon--check'),
          cfg.kind === 'user' ? avatar(o.avatarUrl ?? (o.value.includes('/') ? null : `https://avatars.githubusercontent.com/${encodeURIComponent(o.value)}`), 20, o.value) : null,
          cfg.kind === 'label' ? swatch(o.color) : null,
          h('div', { class: 'min-width-0' },
            h('div', { class: 'text-bold css-truncate' }, nameNodes(o.label)),
            o.sub ? h('div', { class: 'color-fg-muted' }, revealHidden(o.sub)) : null,
            o.custom ? h('div', { class: 'color-fg-muted', text: 'Typed value' }) : null)));
      }
      if (!items.length) items.push(h('div', { class: 'SelectMenu-blankslate color-fg-muted', text: cfg.kind === 'project' ? 'Type a project name and press Enter.' : 'Nothing found.' }));
      updateMenuItems(list, items);
    }

    const menu = h('details', {
      class: 'details-reset details-overlay',
      ontoggle: () => {
        if (menu.open) {
          closeMenus(menu);
          filter.value = '';
          renderList();
          filter.focus();
        }
      },
    },
    h('summary', { class: 'btn-octicon', role: 'button', 'aria-label': `Edit ${cfg.title}`, 'aria-haspopup': 'menu', title: `Edit ${cfg.title}` }, icon('gear', 'octicon-muted')),
    h('div', { class: 'SelectMenu SelectMenu--hasFilter' },
      h('div', { class: 'SelectMenu-modal' },
        h('header', { class: 'SelectMenu-header' },
          h('h3', { class: 'SelectMenu-title', text: cfg.menuTitle }),
          h('button', { class: 'SelectMenu-closeButton', type: 'button', 'aria-label': 'Close menu', onclick: () => { menu.open = false; } }, icon('x', 'octicon-muted'))),
        h('form', {
          class: 'SelectMenu-filter',
          onsubmit: (e) => {
            e.preventDefault();
            const q = filter.value.trim();
            if (!q) return;
            const match = cfg.options.find((o) => o.value.toLowerCase() === q.toLowerCase());
            toggle(match ? match.value : q);
            filter.value = '';
            renderList();
          },
        }, filter),
        list,
        h('footer', { class: 'SelectMenu-footer', text: 'Typed values are sent to GitHub as written.' }))));

    renderValues();
    if (cfg.metadata) metadataUpdates.push(() => {
      Object.assign(cfg, cfg.metadata());
      renderValues();
      renderList();
    });
    return h('div', { class: 'gg-sidebar-item' },
      h('div', { class: 'gg-sidebar-heading' },
        h('span', null, cfg.title, editedSlot(field)),
        interactionLocked() ? null : menu),
      values);
  }

  function swatch(color) {
    const sw = h('span', { class: 'gg-swatch' });
    if (/^[0-9a-fA-F]{6}$/.test(color ?? '')) sw.style.backgroundColor = `#${color}`;
    else sw.classList.add('border');
    return sw;
  }

  // ---- commits and files changed

  function changesSection() {
    const commits = s.req.commits ?? [];
    const jump = (id, glyph, text) => h('a', { href: `#${id}`, onclick: (e) => {
      e.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    } }, icon(glyph, 'octicon-muted'), text);
    const risky = riskyFiles(s.files);
    const d = s.draft;
    if (HIDDEN_RE.test(d.body) || hasHiddenNames([d.title, d.base, s.req.head, d.milestone ?? '', d.labels, d.reviewers, d.assignees, d.projects])) {
      risky.unshift('the title, description, branches, labels or people (contain hidden Unicode characters)');
    }
    if (commits.some((c) => hasHiddenNames([c.subject, c.author]) || hasHiddenDeep(c.body ?? ''))) risky.unshift('commit messages (contain hidden Unicode characters)');
    const contributors = new Set(commits.map((c) => c.author)).size;
    return h('section', { class: 'gg-changes', 'aria-label': 'Changes to review' },
      risky.length ? lookCloselyBanner(risky, { lead: 'Look closely, the line diff may not show everything here:', iconName: 'alert' }) : null,
      h('nav', { class: 'gg-change-summary', 'aria-label': 'Comparison summary' },
        jump('gg-commits', 'git-commit', `${commits.length} commit${commits.length === 1 ? '' : 's'}`),
        jump('gg-files', 'file-diff', `${s.files.length} file${s.files.length === 1 ? '' : 's'} changed`),
        h('span', null, icon('people', 'octicon-muted'), `${contributors} contributor${contributors === 1 ? '' : 's'}`)),
      comparisonView(s.req, s.diffLayout));
  }

  // ---- lifecycle

  app.replaceChildren(h('div', { class: 'container-lg px-3 py-6 color-fg-muted', text: 'Loading request...' }));
  poll();
  return {
    hasUnsavedChanges() { return s.req?.status === 'pending' && (s.templateDirty || !!s.rejectDraft?.trim() || (savedDraft && !same(s.draft, savedDraft))); },
    suspendSession() { recoveryPanel.suspend(); },
    restoreSession() {
      if (disposed || !s.req) return false;
      recoveryPanel.resume();
      setHeaderStatus('');
      renderPage();
      rereadAccount();
      if (stopped) {
        stopped = false;
        clearTimeout(pollTimer);
        poll();
      }
      return true;
    },
    flush() {
      if (s.saveTimer && s.req && !readOnly()) save({ keepalive: true });
    },
    dispose() {
      this.flush();
      disposed = true;
      recoveryPanel.dispose();
      s.rejectDraft = '';
      clearTimeout(pollTimer);
    },
  };
}

// Browser-side feedback only; the daemon validates the same exact JSON before preparing code.
function privateReviewJSON(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('Private comments must be valid JSON.'); }
  const tokens = raw.match(/"(?:\\[\s\S]|[^"\\])*"|[{}:[\],]/g) ?? [], objects = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.startsWith('"') && tokens[i + 1] === ':') {
      const key = JSON.parse(token), seen = objects.at(-1);
      if (seen.has(key)) throw new Error('Private comments must not contain duplicate JSON keys.');
      seen.add(key);
    }
  }
  return parsed;
}

function parsePrivateReviewComments(raw) {
  if (raw === undefined) return [];
  if (typeof raw !== 'string' || new Blob([raw]).size > 65536) throw new Error('Private comments JSON must be at most 65536 UTF-8 bytes.');
  const comments = privateReviewJSON(raw);
  if (!Array.isArray(comments) || comments.length > 20) throw new Error('Provide an array of at most 20 private comments.');
  const keys = ['path', 'body', 'line', 'side', 'start_line', 'start_side'];
  const seen = new Set();
  comments.forEach((comment, i) => {
    const fail = (message) => { throw new Error(`Comment ${i + 1}: ${message}`); };
    if (!comment || typeof comment !== 'object' || Array.isArray(comment) || Object.keys(comment).some((key) => !keys.includes(key))) fail('only path, body, line, side, start_line and start_side are supported.');
    if (typeof comment.path !== 'string' || !comment.path || new Blob([comment.path]).size > 1024 || comment.path.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(comment.path) || comment.path.split('/').some((part) => !part || part === '.' || part === '..')) fail('use an exact repository-relative path of at most 1024 UTF-8 bytes.');
    if (typeof comment.body !== 'string' || !comment.body.trim() || comment.body.includes('\0') || new Blob([comment.body]).size > 65536) fail('enter a nonempty body without NUL, at most 65536 UTF-8 bytes.');
    if (!Number.isSafeInteger(comment.line) || comment.line < 1 || comment.line > 9999999999 || !['LEFT', 'RIGHT'].includes(comment.side)) fail('choose LEFT or RIGHT and a positive end line within 9999999999.');
    if ((comment.start_line === undefined) !== (comment.start_side === undefined)) fail('start line and start side must be supplied together.');
    if (comment.start_line !== undefined && (!Number.isSafeInteger(comment.start_line) || comment.start_line < 1 || comment.start_line >= comment.line || comment.start_side !== comment.side || comment.line - comment.start_line > 1000)) fail('a range must start before its end, on the same side, and span at most 1001 lines.');
    const anchor = JSON.stringify([comment.path, comment.line, comment.side, comment.start_line ?? null, comment.start_side ?? null]);
    if (seen.has(anchor)) fail('duplicate anchor; combine its text into one comment.');
    seen.add(anchor);
  });
  if (new Blob([JSON.stringify(comments)]).size > 65536) throw new Error('Normalized private comments must fit 65536 UTF-8 bytes.');
  return comments;
}

function privateReviewStartErrors(req, draft, approval = false) {
  if (req.type !== 'pr.review-start') return [];
  const proposed = req.operation.snapshot.pendingReview?.proposed;
  if (!proposed || !Array.isArray(proposed.comments)) return ['Refresh GitHub state and review the complete private comment proposal before saving or approving.'];
  if (typeof draft.body !== 'string' || draft.body.includes('\0') || new Blob([draft.body]).size > 65536) return ['Supply an explicit private summary of at most 65536 UTF-8 bytes, without NUL. Empty is allowed.'];
  let comments;
  try { comments = parsePrivateReviewComments(draft.comments); } catch (e) { return [e.message]; }
  if (!approval) return [];
  const exactInput = (comment) => Object.fromEntries(['path', 'body', 'line', 'side', 'start_line', 'start_side'].filter((key) => comment[key] !== undefined).map((key) => [key, comment[key]]));
  if (proposed.body !== draft.body || JSON.stringify(proposed.comments.map(exactInput)) !== JSON.stringify(comments.map(exactInput))) return ['Save summary and comments, then review the prepared proposal before approving.'];
  if (proposed.comments.some((comment) => comment.file?.filename !== comment.path || !/^[a-f0-9]{64}$/.test(comment.file?.patchSha256 ?? '') || !Array.isArray(comment.rows) || !comment.rows.some((row) => row.selected))) return ['Refresh GitHub state to load the complete validated diff selection before approving.'];
  return [];
}

function privateReviewCommentsEditor({ draft, disabled, onChange }) {
  let raw = draft.comments ?? '[]', items = [], malformed = false;
  const root = h('section', { class: 'Box mb-3', 'aria-label': 'Private inline comment editor' });
  const cards = h('div'), feedback = h('p', { class: 'flash flash-error', role: 'alert', hidden: true });
  const count = h('p', { class: 'f6 color-fg-muted' });
  const advanced = h('textarea', { class: 'form-control width-full gg-mono', rows: '8', 'aria-label': 'Private inline comments JSON', disabled, value: raw, oninput: () => {
    raw = advanced.value; readItems(); renderCards(); publish(false);
  } });
  function readItems() {
    try {
      if (new Blob([raw]).size > 65536) throw new Error();
      const parsed = privateReviewJSON(raw);
      if (!Array.isArray(parsed) || parsed.length > 20 || parsed.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) throw new Error();
      items = parsed; malformed = false;
    } catch { items = []; malformed = true; }
  }
  function updateFeedback() {
    try { parsePrivateReviewComments(raw); feedback.hidden = true; feedback.textContent = ''; }
    catch (e) { feedback.hidden = false; feedback.textContent = e.message; }
    count.textContent = malformed ? 'Correct the advanced JSON to show numbered comment cards. All supplied text is retained.' : `${items.length} of 20 private comments. They are saved together with the summary; nothing is published.`;
    add.disabled = disabled || malformed || items.length >= 20;
  }
  function publish(fromCards = true) {
    if (disabled) return;
    if (fromCards) { raw = JSON.stringify(items); advanced.value = raw; }
    updateFeedback(); onChange(raw);
  }
  function renderCards() {
    cards.replaceChildren(...items.map((item, i) => {
      const input = (key, label, type = 'text') => {
        const control = h('input', { class: 'form-control width-full text-normal', type, min: type === 'number' ? '1' : null, disabled, 'aria-label': `Comment ${i + 1} ${label}`, value: item[key] ?? '', oninput: () => {
          if (type === 'number') {
            if (key === 'start_line' && control.value === '') { delete item.start_line; delete item.start_side; }
            else { item[key] = control.value === '' ? null : Number(control.value); if (key === 'start_line') item.start_side = item.side; }
          } else item[key] = control.value;
          publish();
        } });
        const visibleLabel = { path: 'File path', 'end line': 'End line', 'start line (optional, same side)': 'Start line (optional, same side)' }[label] ?? label;
        return h('label', { class: 'd-block mb-2' }, visibleLabel, control);
      };
      const side = h('select', { class: 'form-select width-full text-normal', disabled, 'aria-label': `Comment ${i + 1} side`, onchange: () => {
        item.side = side.value; if (item.start_line !== undefined) item.start_side = side.value; publish();
      } }, ['LEFT', 'RIGHT'].map((value) => h('option', { value, selected: item.side === value, text: value === 'LEFT' ? 'LEFT · old / deleted code' : 'RIGHT · new code / context' })));
      const body = h('textarea', { class: 'form-control width-full text-normal', rows: '4', disabled, 'aria-label': `Comment ${i + 1} body`, value: item.body ?? '', oninput: () => { item.body = body.value; publish(); } });
      return h('div', { class: 'Box mb-3 min-width-0' }, h('div', { class: 'Box-header d-flex flex-items-center flex-justify-between' }, h('strong', { text: `Comment ${i + 1}` }),
        h('button', { class: 'btn btn-sm', type: 'button', disabled, 'aria-label': `Remove private comment ${i + 1}`, onclick: () => { if (disabled) return; items.splice(i, 1); renderCards(); publish(); } }, 'Remove')),
      h('div', { class: 'Box-body' }, input('path', 'path'), h('label', { class: 'd-block mb-2' }, 'Diff side', side), input('line', 'end line', 'number'), input('start_line', 'start line (optional, same side)', 'number'), h('label', { class: 'd-block mb-2' }, 'Comment body', body)));
    }));
  }
  const add = h('button', { class: 'btn btn-sm mb-3', type: 'button', disabled, onclick: () => {
    if (disabled || malformed || items.length >= 20) return;
    items.push({ path: '', body: '', line: null, side: 'RIGHT' }); renderCards(); publish();
    cards.querySelectorAll('input')[items.length * 3 - 3]?.focus();
  } }, 'Add private comment');
  readItems(); renderCards(); updateFeedback();
  root.append(h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'Private inline comments' })),
    h('div', { class: 'Box-body' }, count, feedback, cards, add, h('details', null, h('summary', { text: 'Advanced comments JSON' }), advanced)));
  return root;
}

// Refusals belong to the request, not its mounted view or revision. Persist only
// the block and preparation receipt (no draft/evidence) for this tab's reloads.
// The in-memory copy also works when browser storage is unavailable.
const staleOperationReviews = new Map();
function staleOperationReview(id) {
  if (!staleOperationReviews.has(id)) {
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(`gh-gate-stale-review-v1:${id}`)); } catch {}
    staleOperationReviews.set(id, saved && typeof saved === 'object' ? { pending: saved.pending ?? null } : null);
  }
  return staleOperationReviews.get(id);
}
function setStaleOperationReview(id, marker) {
  staleOperationReviews.set(id, marker);
  try {
    const key = `gh-gate-stale-review-v1:${id}`;
    if (marker) sessionStorage.setItem(key, JSON.stringify(marker));
    else sessionStorage.removeItem(key);
  } catch {}
  return marker;
}
function settleStaleOperationReview(req, refreshed = false) {
  const marker = staleOperationReview(req.id);
  if (!marker || req.status !== 'pending') return;
  const receipt = req.operationPreparation;
  if (req.preparing) {
    if (refreshed) setStaleOperationReview(req.id, { pending: receipt?.state === 'pending' ? { id: receipt.id } : null });
    return;
  }
  // Only the accepted preparation's durable success can acknowledge background
  // evidence. Errors can disappear on text saves, and timestamps/logs prove no read.
  if (!refreshed && !marker.pending) return;
  const corresponding = refreshed || (typeof marker.pending?.id === 'string' && marker.pending.id === receipt?.id);
  const ready = corresponding && receipt?.state === 'succeeded' && receipt.revision === req.operation?.revision
    && req.operation?.revision && req.prepareErrors.length === 0 && verificationError(req) === null;
  setStaleOperationReview(req.id, ready ? null : { pending: null });
}

// Operation-specific review: the saved draft and revision are the exact approval contract.
function operationView(app, id, initial) {
  const recoveryPanel = createRecoveryPanel({ h, api, link: recoveryLink, revealHidden });
  const contextLoader = createContextLoader({ h, api });
  const guard = createApproveGuard();
  let req = initial, draft = clone(initial.operation.draft), meta = null;
  let viewedChanges = null;
  // The last operation that was not being prepared: a Refresh shows the preparing copy, so the diff for the
  // finished preparation is taken against this snapshot rather than against the preparing copy.
  let settledOp = initial.operation;
  let templateAnswers = clone(initial.template?.answers ?? {});
  let disposed = false, timer, dirty = false, busy = false, message = '', conflict = null, rejectOpen = false, rejectDraft = '', cancelOpen = false;
  // Ignore GETs begun before an action: they cannot complete its preparation.
  let actionGeneration = 0, renderedStaleReview = null;
  let summary, changesBox, saveButton, approveButton, refreshButton, statusText, reviewBodyFeedback, actionMessage;
  let riskSync = () => {}, approveReasonSync = () => {};
  const setSummary = () => { const table = changeTable(); summary.replaceChildren(...(table ? [table] : [])); changesBox.hidden = !table; };
  let saveFocus = null;
  const disclosureState = new Map();
  const textDiffStates = new Map();
  // Panels are rebuilt on every edit. A disclosure without its own key (most "Technical details") gets one
  // from its section and summary, so it stays as the human left it while they type.
  function keyDisclosures(root) {
    const seen = new Map();
    for (const detail of root.querySelectorAll('details:not([data-review-disclosure]):not(.details-overlay)')) {
      const base = `${detail.closest('section[aria-label]')?.getAttribute('aria-label') ?? ''}\n${detail.querySelector(':scope > summary')?.textContent ?? ''}`;
      const n = seen.get(base) ?? 0; seen.set(base, n + 1);
      detail.dataset.autoDisclosure = `${base}\n${n}`;
    }
    return root.querySelectorAll('details[data-review-disclosure], details[data-auto-disclosure]');
  }
  const disclosureKey = (detail) => detail.dataset.reviewDisclosure !== undefined ? `key:${detail.dataset.reviewDisclosure}` : `auto:${detail.dataset.autoDisclosure}`;
  function rememberDisclosures(root) {
    for (const detail of keyDisclosures(root)) disclosureState.set(disclosureKey(detail), detail.open);
  }
  function restoreDisclosures(root) {
    for (const detail of keyDisclosures(root)) {
      if (disclosureState.has(disclosureKey(detail))) detail.open = disclosureState.get(disclosureKey(detail));
    }
  }
  function replaceReviewContext(container, panel) {
    rememberDisclosures(container);
    container.replaceChildren(panel);
    restoreDisclosures(container);
  }
  let lifecycleContext = null;
  let pullReviewContext = null;
  let pendingContext = null;
  let fileReviewContext = null;
  let actionContext = null;
  let releaseAssetContext = null;
  let releaseNotesContext = null;
  const deleteState = req.type === 'release.delete' ? deleteEditorState(req) : null;
  const deleteDirty = () => !!deleteState && deleteEditorDirty(req, deleteState);
  const uploadState = req.type === 'release.upload' ? uploadEditorState(req) : null;
  const uploadDirty = () => !!uploadState && uploadEditorDirty(req, uploadState);
  const uploadLoading = () => !!uploadState?.assets.some(a => a.selected && (a.loading || a.error));
  const releaseSelection = { repo: req.repo, tag: req.operation.target, target: req.operation.draft.target ?? '', start: req.operation.draft['notes-start-tag'] ?? '' };
  let releaseReplacementSaved = false;
  const releaseSelectionDirty = () => !!req.operation.releaseNotes && (releaseSelection.repo !== req.repo || releaseSelection.tag !== req.operation.target || releaseSelection.target !== (req.operation.draft.target ?? '') || releaseSelection.start !== (req.operation.draft['notes-start-tag'] ?? ''));
  const notesPanel = () => releaseNotesPanel(req, draft, releaseSelection, { h, revealHidden, textComparison: (a, b, label) => textDiff(a, b, textDiffParts(), label), disabled: readOnly() || busy || req.preparing, dirty, onSelection: () => { syncApprove(); refreshButton.disabled = busy || dirty || releaseSelectionDirty() || req.preparing || readOnly(); statusText.textContent = reviewStatus(); }, regenerate: (resetOverrides) => {
    if (dirty || busy || readOnly()) return;
    const fields = clone(op().draft);
    for (const [key, value] of [['target', releaseSelection.target], ['notes-start-tag', releaseSelection.start]]) { if (value) fields[key] = value; else delete fields[key]; }
    action('release-notes', { revision: op().revision, repo: releaseSelection.repo, tag: releaseSelection.tag, draft: fields, resetOverrides });
  } });
  let branchRenameContext = null;
  let issueDuplicateContext = null;
  let commentPinContext = null;
  let lastCommentContext = null;
  let repoEditContext = null;
  let variableContext = null;
  let secretDeleteContext = null;
  let repoAdminContext = null;
  let reviewCommentReactionContext = null;
  let fileViewedContext = null;
  let labelPreviewContext = null;
  let repoForkContext = null;
  let repoSyncContext = null;
  let milestoneReviewContext = null;
  let repoCreateContext = null;
  let projectPickerRef = null, projectMetaState = null;
  // "Also approve automatically from now on" of a pending branch push (ui/push-approval.js); kept across redraws.
  const pushApproval = initial.type === 'git.push' && initial.status === 'pending' && String(initial.operation.snapshot.ref ?? '').startsWith('refs/heads/')
    ? createPushApproval({ h, request: () => req, api, onChange: () => { if (approveButton && !busy) approveButton.textContent = approveText(); riskSync(); } }) : null;
  let previewInvalidators = [];
  let fieldDiffUpdaters = []; // live current-to-proposed diffs shown with their editors
  let metadataUpdates = []; // metadata-only patches for the current render
  function rereadAccount() {
    readAccount().then(() => { if (disposed) return; for (const update of metadataUpdates) update(); });
  }
  // Text fields are edited in the main column, each with its own diff against GitHub's current value.
  const TEXT_KEYS = ['title', 'body', 'description'];
  const formGroup = () => ['Labels', 'Milestones'].includes(initial.operation.spec.group);
  const primaryField = (f) => !initial.type.startsWith('project.item-') && initial.type !== 'pr.merge' && (TEXT_KEYS.includes(f.key) || f.kind === 'markdown' || f.key === 'plan' || formGroup() || (initial.type === 'pr.review' && f.key === 'event'));
  // The remaining editable fields, shown in the sidebar's Options box (panels and pickers own the rest).
  const sidebarField = (f) => !pickerKeys.has(f.key) && !primaryField(f) && !(req.type === 'repo.delete' && f.key === 'confirm') && req.type !== 'release.delete' && req.type !== 'release.upload' && !req.type.startsWith('project.item-')
    && !((req.type === 'release.create' && ['generate-notes', 'notes-start-tag'].includes(f.key)) || (op().releaseNotes && f.key === 'target'))
    && !(req.type === 'pr.merge' && ['method', 'subject', 'body'].includes(f.key)) && !(req.type === 'stack.merge' && f.key === 'messages' && stackMergeMessages(draft))
    && !(req.type === 'pr.review-start' && f.key === 'comments') && !(['issue.create', 'issue.edit'].includes(req.type) && ['project', 'add-project', 'remove-project'].includes(f.key));
  const pickerKeys = metadataPickerKeys(initial);
  // Operations whose own panel already shows the target and its before and after state.
  const PANEL_KEYS = ['lastComment', 'actions', 'secretDelete', 'repoAdmin', 'reviewThread', 'reaction', 'subIssueOrder', 'reviewLifecycle', 'pendingReview', 'fileReview', 'releaseAssetEdit', 'branchRename', 'issueDuplicate', 'commentPin', 'reviewCommentReaction', 'fileViewed', 'inline', 'variable', 'repoEdit'];
  const panelBacked = () => PANEL_KEYS.some((key) => op().snapshot[key]);
  const op = () => req.operation;
  const readOnly = () => req.status !== 'pending';
  // Parts for textDiff (ui/text-diff.js); past requests head the columns "Before" and "Requested".
  const textDiffParts = () => ({ h, revealHidden, icon, renderDiff: diffTable, resolved: readOnly() });
  const stackCreationNeedsRefresh = () => {
    const layers = op().snapshot.branches, creations = op().prCreations;
    return req.type === 'stack.create' && (!Array.isArray(layers) || !layers.length || !Array.isArray(creations) || creations.length !== layers.length ||
      layers.some(layer => !Number.isSafeInteger(layer.creationPlan?.viewer?.id) || layer.creationPlan.viewer.id < 1) ||
      creations.some(entry => !Number.isSafeInteger(entry.plan?.viewer?.id) || entry.plan.viewer.id < 1));
  };
  // A ticked close comment starts empty; it must be filled in (or unticked to omit it) before saving.
  const closeCommentType = ['issue.close', 'pr.close', 'issue.reopen', 'pr.reopen'].includes(req.type);
  const blankCloseComment = () => closeCommentType && Object.hasOwn(draft, 'comment') && (typeof draft.comment !== 'string' || !draft.comment.trim());
  const blankReviewBody = () => (['pr.review-edit', 'pr.review-file-comment'].includes(req.type) && (typeof draft.body !== 'string' || !draft.body.trim())) || blankCloseComment() || blankMergeTitle(req, draft) || blankStackMergeTitle(req, draft);
  const path = (action) => reqPath(id, action);
  const needsRefresh = () => !!staleOperationReview(id);
  // Only after an edit. While something is unsaved or stale, the reason beside Approve says so, once.
  let touched = false;
  const reviewStatus = () => {
    const unsaved = dirty || deleteDirty() || uploadDirty() || releaseSelectionDirty();
    touched ||= unsaved;
    return touched && !unsaved && !needsRefresh() ? 'All changes saved' : '';
  };
  const labelCreateNeedsRefresh = () => req.type === 'label.create' && (!op().snapshot.labelCreate || op().snapshot.labelCreate.name !== (draft.name ?? op().target) || op().snapshot.labelCreate.force !== (draft.force === true));
  // Every reason Approve is disabled, as sentences shown beside it (rule 4). Empty strings block
  // without a sentence: a closed request has no decision bar, and "Working…" is on the button itself.
  const prepared = () => req.operationPreparation?.state === 'succeeded' && req.operationPreparation.revision === op().revision;
  // A visibility change needs the human's own acknowledgement (src/shared/repo-edit.ts visibilityAcknowledgementProblem).
  const visibilityChange = () => req.type === 'repo.edit' && repoEditChangesVisibility(op().snapshot, draft);
  const visibilityAckAgentSet = () => visibilityChange() && Object.hasOwn(op().original, REPO_VISIBILITY_ACK);
  const visibilityAckNeeded = () => visibilityChange() && !Object.hasOwn(op().original, REPO_VISIBILITY_ACK);
  // Parsed once per diff: the reasons are asked for on every edit.
  let parsedText = null, parsedLayers = null, parsedFiles = [];
  const parsedDiff = () => {
    // The same text can be divided between the layers of a stack in another way, and is read differently once the request is over.
    const layers = `${req.status} ${req.diffLayers}`;
    if (parsedText !== req.diff || parsedLayers !== layers) { parsedText = req.diff; parsedLayers = layers; parsedFiles = parseRequestDiff(req); }
    return parsedFiles;
  };
  const approveBlockers = () => [
    [readOnly() || busy, ''],
    [!!conflict, 'Choose above which edit to use.'],
    [req.preparing, 'GitHub details are still loading.'],
    [dirty || deleteDirty() || uploadDirty(), 'Save your changes, then review them.'],
    [!!deleteState && (!op().releaseDelete?.prepared || !prepared()), 'Save the deletion choices and wait for the GitHub details to load.'],
    [uploadLoading(), 'Wait until every selected file has loaded without errors.'],
    [req.type === 'release.upload' && !prepared(), 'Save the upload and wait for the replacement review to load.'],
    [releaseSelectionDirty(), 'Regenerate the release notes and review them.'],
    [!!op().releaseNotes && (!op().releaseNotes.generated || !prepared()), 'Generate the release notes and review them.'],
    [stackCreationNeedsRefresh(), 'Refresh GitHub state and review every acting account.'],
    [blankReviewBody(), closeCommentType ? 'Enter a comment, or untick it.' : req.type === 'pr.merge' || req.type === 'stack.merge' ? 'Enter a commit message.' : 'Enter the text; it cannot be blank.'],
    [branchRenameNeedsRefresh(req), 'Refresh GitHub state to check the new branch name.'],
    [mergeTitleUnavailable(req, draft), "Refresh GitHub state to load GitHub's default commit title, or enter one."],
    [privateReviewStartErrors(req, draft, true).length > 0, privateReviewStartErrors(req, draft, true)[0]],
    [labelCreateNeedsRefresh(), 'Save or refresh to check the label name.'],
    ...conversationBlockers(req, draft),
    [discussionLabelsNeedRefresh(req, draft), 'Save or refresh to look up the selected labels.'],
    [req.prepareErrors.length > 0, 'gh-gate could not prepare this request; see the error above.'],
    [unreadDiffProblem(req.diff, parsedDiff()) !== null, unreadDiffProblem(req.diff, parsedDiff())],
    [req.type === 'repo.delete' && Object.hasOwn(op().original, 'confirm'), 'The agent filled in the confirmation. Reject this request and ask for a new one.'],
    [req.type === 'repo.delete' && draft.confirm !== req.repo, `Type ${req.repo} in the confirmation box to enable Approve.`],
    [visibilityAckAgentSet(), 'The agent set the visibility acknowledgement. Reject this request and ask for a new one.'],
    [visibilityAckNeeded() && draft.visibility !== op().draft.visibility, 'Save the new visibility, then tick the box acknowledging what it does to enable Approve.'],
    [visibilityAckNeeded() && draft.visibility === op().draft.visibility && draft[REPO_VISIBILITY_ACK] !== true, 'Tick the box acknowledging the visibility change, then save, to enable Approve.'],
    [repoEditUnavailable(req, draft), 'A current setting could not be read. Save or refresh GitHub state, then review it.'],
    [verificationError(req) !== null, 'This recovery step is not verified yet. Refresh GitHub state.'],
    ...templateFeedback(req.template, templateAnswers).map((text) => [true, markedText(templateApproveReason(text))]),
    [req.type === 'pr.merge' && !req.commits?.length && !req.diff, 'The commits and changes of this pull request are not loaded. Refresh GitHub state.'],
    [needsRefresh(), 'GitHub changed since this request was prepared. Refresh GitHub state and review the changes.'],
    [!!mismatch(), mismatch() && accountMismatchReason(mismatch())],
  ].filter(([blocked]) => blocked).map(([, reason]) => reason ?? '');
  const approveBlocked = () => approveBlockers().length > 0;
  // Approve's disabled state and its visible reason, kept together.
  const syncApprove = () => {
    if (!approveButton) return;
    const reasons = approveBlockers();
    approveButton.disabled = reasons.length > 0;
    approveButton.title = reasons.filter(Boolean).join(' ');
    approveReasonSync(readOnly() || busy ? [] : reasons);
    guard.sync(approveButton, contentKey(id, op().revision, op().draft, req.template?.revision, req.template?.answers, req.uncertainEarlier, req.unreviewed?.digest));
  };
  const mismatch = () => accountMismatch(req, currentViewer(meta), draft);
  const value = displayValue;
  const remote = () => {
    if (op().snapshot.lastComment) return op().snapshot.lastComment.comment ?? {};
    if (op().snapshot.fileViewed) return op().snapshot.pr;
    if (op().snapshot.reviewCommentReaction) return op().snapshot.reviewCommentReaction.comment.rest;
    if (op().snapshot.commentPin) return op().snapshot.comment;
    if (op().snapshot.variable) return { name: op().snapshot.variable.name, env: op().snapshot.variable.env, body: op().snapshot.variable.current?.value };
    if (op().snapshot.repoEdit) return op().snapshot.repoEdit.repository;
    if (op().snapshot.issueDuplicate) {
      const issue = op().snapshot.issue;
      return { ...issue, labels: (issue.labels ?? []).map(label => typeof label === 'string' ? label : label.name), assignees: (issue.assignees ?? []).map(user => typeof user === 'string' ? user : user.login) };
    }
    if (op().snapshot.discussion) return { ...op().snapshot.discussion, category: op().snapshot.discussion.category.name, labels: (op().snapshot.discussion.labels ?? []).map(label => label.name), html_url: op().snapshot.discussion.url };
    return op().snapshot.inline?.comment ?? op().snapshot.issue ?? op().snapshot.comment ?? op().snapshot.label ?? op().snapshot.milestone ?? op().snapshot.release ?? {};
  };
  const current = (key) => {
    if (key === 'tag' && req.type === 'release.edit') return remote().tag_name;
    if (key === 'target' && req.type.startsWith('release.')) return remote().target_commitish;
    if (key === 'title' && req.type.startsWith('release.')) return remote().name;
    if (key === 'due-on') return remote().due_on;
    if (key === 'default-branch') return remote().default_branch;
    if (req.type === 'repo.edit' && Object.hasOwn(op().snapshot.repoEdit?.settings ?? {}, key)) return op().snapshot.repoEdit.settings[key] ?? 'Unavailable; refresh before approving';
    if (key === 'reason') return req.type.endsWith('.lock') ? remote().active_lock_reason : remote().state_reason;
    if (key === 'milestone') return remote().milestone?.title ?? null;
    if (key.includes('label') || key === 'label') return remote().labels ?? [];
    if (key.includes('assignee') || key === 'assignee') return remote().assignees ?? [];
    if (key.includes('reviewer')) return [...(op().snapshot.pr?.reviewers ?? []), ...(op().snapshot.pr?.teams ?? []).map((team) => `${req.repo.split('/')[0]}/${team}`)];
    if (key === 'base') return op().snapshot.pr?.base.ref;
    if (key === 'body' && (req.type.endsWith('.comment') || ['pr.review', 'pr.merge'].includes(req.type))) return undefined;
    if (key === 'body' && ['new', 'reply'].includes(op().snapshot.inline?.kind)) return undefined;
    // GitHub reports an empty description as null: for an edit it is a known, empty current value, so its row is shown.
    if (key === 'body' && (req.type === 'issue.edit' || req.type === 'pr.edit') && op().snapshot.issue) return remote().body ?? '';
    if (key === 'body') return remote().body ?? remote().description;
    if (key === 'title') return remote().title ?? remote().name;
    return remote()[key];
  };
  const link = (raw, text) => {
    const url = safeUrl(raw, ['github.com']);
    // text is a string or display nodes (see nameNodes); either way it is inserted as text only.
    return url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, text) : h('span', null, text);
  };
  const box = (title, ...children) => h('section', { class: 'Box mb-3' }, h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: title })), h('div', { class: 'Box-body' }, ...children));
  // A force-with-lease push names the force in its approve button, following the unsaved draft.
  // A push to the default branch names that branch.
  const pushLabel = () => {
    if (req.type !== 'git.push') return null;
    const force = draft['force-with-lease'] === true, main = pushedDefaultBranch(req);
    return main ? `Approve: ${force ? 'force push' : 'push'} to ${shortName(main)}` : force ? 'Approve: force push branch' : null;
  };
  // Titles that follow the chosen options (ui/conversation-screens.js) are redrawn with the approve button.
  let titleHost = null, titleObjectHost = null;
  // A deletion whose object is chosen by an option: its name follows the title, also while it is edited.
  const chosenName = () => { const chosen = req.type.endsWith('.delete') ? chosenObject(req, draft) : null; return chosen?.name ? [' ', nameNodes(chosen.name)].flat() : []; };
  const chosenTitle = () => screenTitle(req, draft);
  // The page title for the options as chosen. Wording follows saved collision evidence, never an unsaved name/force edit.
  const titleText = () => chosenTitle() ?? (req.type === 'label.create' && op().snapshot.labelCreate?.action === 'update' ? 'Update label' : registeredTitle(req, draft, op().spec.title));
  // The one chain of the Approve text, used by the first render and by every edit.
  const approveText = () => {
    if (req.type === 'repo.create') return 'Create repository';
    const fork = repoForkIdentity(req);
    const chosen = chosenObject(req, draft);
    const text = pushLabel() ?? screenApproveLabel(req, draft) ?? approveLabelFor(req, draft)
      ?? `Approve: ${titleText().replace(/^[A-Z](?=[a-z ])/, (first) => first.toLowerCase())}${fork ? ` ${markedText(fork.source)} → ${markedText(fork.destination)}` : req.type === 'repo.sync' ? ` to ${markedText(repoSyncDestination(req))}` : ''}${chosen?.name && req.type.endsWith('.delete') ? ` ${shortName(chosen.name)}` : ''}`;
    return pushApproval ? pushApproval.label(text) : text;
  };
  function edited() {
    // An acknowledgement was given for the saved visibility; editing the visibility clears it.
    if (req.type === 'repo.edit' && draft.visibility !== op().draft.visibility) delete draft[REPO_VISIBILITY_ACK];
    if (approveButton && !busy) approveButton.textContent = approveText();
    if (titleHost) titleHost.textContent = titleText();
    if (titleObjectHost) titleObjectHost.replaceChildren(...chosenName());
    if (pullReviewContext) replaceReviewContext(pullReviewContext, pullReviewPanel(req, { h, revealHidden, link, shortCommit: screen.shortCommit }));
    dirty = deleteDirty() || uploadDirty() || !same(draft, op().draft) || !same(templateAnswers, req.template?.answers ?? {});
    saveButton.disabled = busy || !dirty || !!conflict || uploadLoading() || readOnly() || stackCreationNeedsRefresh() || blankReviewBody() || privateReviewStartErrors(req, draft).length > 0;
    saveButton.hidden = !dirty;
    refreshButton.disabled = busy || dirty || releaseSelectionDirty() || readOnly();
    syncApprove();
    riskSync();
    if (reviewBodyFeedback) reviewBodyFeedback.hidden = !blankReviewBody();
    statusText.textContent = reviewStatus();
    setSummary();
    if (lifecycleContext) replaceReviewContext(lifecycleContext, reviewLifecyclePanel(req, { h, revealHidden }, draft));
    if (pendingContext) replaceReviewContext(pendingContext, pendingReviewPanel(req, { h, revealHidden }, draft));
    if (fileReviewContext) replaceReviewContext(fileReviewContext, fileReviewPanel(req, { h, revealHidden, link }, draft));
    if (actionContext) replaceReviewContext(actionContext, actionsPanel(req, { h, revealHidden }, draft));
    if (releaseNotesContext) replaceReviewContext(releaseNotesContext, notesPanel());
    if (releaseAssetContext) replaceReviewContext(releaseAssetContext, releaseAssetEditPanel(req, { h, revealHidden }, draft));
    if (branchRenameContext) replaceReviewContext(branchRenameContext, branchRenamePanel(req, { h, revealHidden, link }, draft));
    if (issueDuplicateContext) replaceReviewContext(issueDuplicateContext, issueDuplicatePanel(req, { h, revealHidden }, draft));
    if (lastCommentContext) replaceReviewContext(lastCommentContext, lastCommentPanel(req, { h, revealHidden, time: timeEl }, draft));
    if (commentPinContext) replaceReviewContext(commentPinContext, commentPinPanel(req, { h, revealHidden, link }, draft));
    if (repoAdminContext) replaceReviewContext(repoAdminContext, repoAdminPanel(req, { h, revealHidden }, draft));
    if (secretDeleteContext) replaceReviewContext(secretDeleteContext, secretDeletePanel(req, { h, revealHidden }, draft));
    if (variableContext) replaceReviewContext(variableContext, variablePanel(req, { h, revealHidden }, draft));
    if (repoEditContext) replaceReviewContext(repoEditContext, repoEditPanel(req, { h, revealHidden }, draft));
    if (reviewCommentReactionContext) replaceReviewContext(reviewCommentReactionContext, reviewCommentReactionPanel(req, { h, revealHidden, link }, draft));
    if (fileViewedContext) replaceReviewContext(fileViewedContext, fileViewedPanel(req, { h, revealHidden, link }, draft));
    if (labelPreviewContext) replaceReviewContext(labelPreviewContext, labelPreview());
    if (repoForkContext) replaceReviewContext(repoForkContext, repoForkPanel(req, draft, { h, revealHidden }));
    if (repoSyncContext) replaceReviewContext(repoSyncContext, repoSyncPanel(req, draft, { h, revealHidden, shortCommit: screen.shortCommit, timeEl, textComparison: (a, b, label) => textDiff(a, b, textDiffParts(), label) }));
    if (milestoneReviewContext) replaceReviewContext(milestoneReviewContext, milestoneReviewPanel(req, { h }, draft, { dirty }));
    repoCreateContext?.refresh();
    for (const invalidate of previewInvalidators) invalidate();
    for (const update of fieldDiffUpdaters) update();
  }
  function labelPreview() {
    if (req.type === 'label.clone') return labelClonePanel(req, draft, { h, revealHidden });
    const saved = op().snapshot.label;
    const card = (key, title, fields, fallbackName) => {
      const name = String(fields.name ?? fallbackName ?? ''), color = String(fields.color ?? ''), description = String(fields.description ?? '');
      const badge = labelEl(name || '(empty name)', color);
      // Primer labels normally stay on one line; review must retain complete hostile or long text.
      badge.style.whiteSpace = 'pre-wrap'; badge.style.overflowWrap = 'anywhere'; badge.style.maxWidth = '100%';
      const validColor = /^[0-9a-fA-F]{6}$/.test(color);
      return h('div', { class: 'gg-compare-card min-width-0', 'data-label-preview': key },
        h('h3', { class: 'f6 color-fg-muted mb-2', text: title }), badge,
        h('p', { class: `f6 mt-2 mb-2 ${validColor ? 'color-fg-muted' : 'color-fg-attention'}`, text: validColor ? `Color: #${color}` : color === '' ? 'Color is empty. Enter six hex digits without #.' : `Invalid or incomplete color: ${markedText(color)}. Use six hex digits without #.` }),
        h('pre', { class: 'gg-pre', 'data-label-description': '' }, revealText(description || '(No description)')));
    };
    const creating = req.type === 'label.create' && !saved, deleting = req.type === 'label.delete';
    const selectionPending = req.type === 'label.create' && labelCreateNeedsRefresh();
    const proposed = { name: draft.name ?? saved?.name ?? op().target, color: draft.color ?? saved?.color, description: draft.description ?? (selectionPending ? undefined : saved?.description) };
    const requested = op().original.name ?? op().target;
    const technical = [op().snapshot.repository ? `Repository: ${op().snapshot.repository.full_name} (ID ${op().snapshot.repository.id})` : null, saved?.id ? `Label ID: ${saved.id}` : null,
      req.type === 'label.create' ? `Originally requested name: ${markedText(requested)}. Submitted target: ${markedText(op().target)}.` : null].filter(Boolean);
    const panel = box(deleting ? 'Label to delete' : creating ? 'New label' : 'Label',
      readOnly() ? h('p', { class: 'f6 color-fg-muted', text: 'Retained review evidence; this does not show the current label on GitHub.' })
        : dirty && !deleting ? h('p', { class: 'f6 color-fg-attention', text: 'Unsaved preview. Save changes and review them before approving.' }) : null,
      selectionPending ? h('p', { class: 'flash flash-warn', text: !op().snapshot.labelCreate ? 'Refresh GitHub state and review the label name, repository and acting account before approving this saved request.' : 'Name or force selection changed. Save changes to check the selected name and review whether it creates or updates a label. Existing label details below describe the last saved selection.' })
        : req.type === 'label.create' && !creating ? h('p', { class: 'flash flash-warn', text: 'Update existing repository label. This label already exists. Force updates its color and any supplied description. Omitted description is preserved. A fresh stale-state check prevents falling back to a different write after review.' }) : null,
      // The changes table names what changes; a deletion shows only the label that is lost (no second card).
      h('div', { class: 'gg-compare' },
        creating ? card('Saved request', 'Request as saved', op().draft, op().target) : saved ? card('Current label (saved GitHub snapshot)', readOnly() ? 'On GitHub when reviewed' : 'Current on GitHub', saved) : h('p', { class: 'flash flash-warn', text: 'No label was retained in the saved GitHub snapshot.' }),
        deleting ? null : card('Proposed label', readOnly() ? 'Reviewed change' : 'After approval', proposed, op().target)),
      deleting ? h('p', { class: 'f6', 'data-label-preview': 'Requested deletion', text: 'Requested deletion: delete this repository label. No replacement label will be created.' }) : null,
      technical.length ? h('details', { class: 'f6 color-fg-muted mt-2', 'data-review-disclosure': 'label-technical' }, h('summary', { text: 'Technical details' }), technical.map((text) => h('p', { class: 'mb-1 mt-1', text }))) : null);
    panel.style.overflowWrap = 'anywhere';
    return panel;
  }
  /** Another window saved an edit first: keep both until the human picks one. */
  function conflictBox() {
    const theirs = conflict, settle = (keep) => {
      if (busy) return;
      conflict = null; message = ''; req = theirs; if (!req.preparing) settledOp = req.operation;
      if (keep) dirty = true; else { draft = clone(op().draft); templateAnswers = clone(req.template?.answers ?? {}); dirty = false; }
      rereadAccount(); render(); statusText?.focus();
    };
    const label = (key) => op().spec.fields.find((f) => f.key === key)?.label ?? key;
    const names = Object.keys({ ...draft, ...theirs.operation.draft }).filter((key) => !same(draft[key], theirs.operation.draft[key])).map(label);
    return screen.editedElsewhere({ names, onLoad: () => settle(false), onKeep: () => settle(true) });
  }
  async function action(name, body) {
    if (conflict && ['draft', 'approve'].includes(name)) return;
    if (disposed || busy || (name === 'refresh' && (dirty || releaseSelectionDirty() || readOnly())) || (name === 'cancel' && readOnly())) return;
    if (name === 'release-notes' && (dirty || readOnly() || req.preparing)) return;
    if (name === 'approve' && (deleteDirty() || releaseSelectionDirty() || uploadDirty() || uploadLoading())) return;
    if (name === 'release-delete' && (readOnly() || req.preparing)) return;
    if (name === 'release-upload' && (readOnly() || req.preparing || uploadLoading())) return;
    if (name === 'approve' && needsRefresh()) return;
    if (name === 'approve' && labelCreateNeedsRefresh()) return;
    if (name === 'approve' && branchRenameNeedsRefresh(req)) return;
    if (['draft', 'approve'].includes(name) && stackCreationNeedsRefresh()) return;
    if (['draft', 'approve'].includes(name) && blankReviewBody()) return;
    if (['draft', 'approve'].includes(name) && privateReviewStartErrors(req, draft, name === 'approve').length) return;
    let saved = false;
    if (name === 'draft') {
      const focus = { moved: false, cancelled: false, stop: () => { document.removeEventListener('focusin', onFocus); window.removeEventListener('blur', onBlur); } };
      const onFocus = event => { if (event.target !== document.body) focus.moved = true; };
      const onBlur = () => { focus.cancelled = true; };
      saveFocus = focus;
      document.addEventListener('focusin', onFocus);
      window.addEventListener('blur', onBlur);
    }
    // Generic saves can change text without reading GitHub. issue.develop saves
    // always rebuild evidence in its preparation worker.
    const refreshesEvidence = name === 'refresh' || (name === 'draft' && req.type === 'issue.develop');
    const staleAttempt = refreshesEvidence && staleOperationReview(id) ? setStaleOperationReview(id, { pending: null }) : null;
    actionGeneration++;
    const focused = app.contains(document.activeElement);
    busy = true; message = ''; render();
    try {
      const next = await api(['draft', 'template'].includes(name) ? 'PUT' : 'POST', path(name), body);
      if (disposed) return;
      if (next.id !== id) {
        // The durable replacement consumed these selectors. Its automatic
        // navigation must not ask the human to discard the just-saved inputs.
        if (name === 'release-notes' || name === 'release-upload' || name === 'release-delete') { releaseReplacementSaved = true; if (name === 'release-upload' || name === 'release-delete') dirty = false; }
        location.hash = `#/r/${next.id}`; return;
      }
      // Only acknowledge evidence delivered to this view. A lost/disposed response
      // keeps the block until another explicit Refresh; never unlock an older view.
      if (staleAttempt && staleOperationReview(id) === staleAttempt) settleStaleOperationReview(next, true);
      // A refresh, save or template choice prepares again, so the signed-in account is read again.
      if (['refresh', 'draft', 'template'].includes(name)) rereadAccount();
      if (name === 'refresh') void pushApproval?.reload();
      // A draft save's project requests for titles the human changed are the human's own edit; every other entry is diffed.
      const humanChanged = name === 'draft' ? humanProjectTitleChanges(op().draft, next.operation.draft) : new Set();
      if (name === 'refresh' || next.operation.revision !== op().revision) viewedChanges = name === 'draft'
        ? stateChanges(withoutProjectRequests(op().snapshot, humanChanged), withoutProjectRequests(next.operation.snapshot, humanChanged))
        : stateChanges(op().snapshot, next.operation.snapshot);
      req = next; if (!req.preparing) settledOp = req.operation; draft = clone(op().draft); templateAnswers = clone(req.template?.answers ?? {}); dirty = false;
      saved = true;
      if (readOnly()) { rejectDraft = ''; rejectOpen = false; cancelOpen = false; }
      if (name === 'cancel') message = 'Request cancelled. The agent sees it as cancelled, not rejected.';
      if (name === 'refresh') message = req.preparing ? '' : 'GitHub state refreshed. Review the updated comparison before approving.';
      if (name === 'template') message = 'Template selected. Review the rendered payload below before approving.';
      if (name === 'draft') message = 'Changes saved. Review the final operation below.';
    } catch (e) {
      if (!disposed) message = name === 'reject' ? `Could not reject: ${e.message}` : e.message;
      if (['draft', 'template'].includes(name) && e.code === 'edited' && !disposed) {
        try { conflict = await api('GET', path()); message = ''; } catch { /* the message above says what happened */ }
        if (disposed) return;
      }
      // Decided elsewhere, for example by a rule: show the request as it is now, with that message.
      if (name === 'reject' && e.status === 409 && !disposed) {
        try { const now = await api('GET', path()); if (now.status !== 'pending') { req = now; draft = clone(op().draft); dirty = false; rejectOpen = false; } } catch { /* the message says it */ }
        if (disposed) return;
      }
      // A rule could not be saved with the push when the rules changed: show the new ones before another try.
      if (name === 'approve' && body.pushGrant && e.status === 409 && e.code !== 'stale') {
        const changed = await pushApproval.reload();
        if (changed && !disposed) message = 'The automatic approval rules changed since this page showed them. Nothing was approved. Check the rules below, then approve again.';
      }
      // The daemon marks a failed live re-check as stale; Approve then waits for Refresh.
      if (name === 'approve' && e.code === 'stale') setStaleOperationReview(id, { pending: null });
    }
    finally {
      const focus = name === 'draft' ? saveFocus : null;
      focus?.stop();
      if (name === 'draft') saveFocus = null;
      if (!disposed) {
        const userFocus = focus?.moved ? document.activeElement : null;
        const userDisclosure = userFocus?.matches('summary') ? userFocus.parentElement?.dataset.reviewDisclosure : null;
        const userRegion = userFocus?.matches('[role="region"][aria-label]') ? userFocus.getAttribute('aria-label') : null;
        const userLink = userFocus?.matches('a[href]') && app.contains(userFocus)
          ? { href: userFocus.getAttribute('href'), text: userFocus.textContent } : null;
        busy = false; render();
        if (['approve', 'reject', 'cancel'].includes(name) && (readOnly() || message)) showOutcome(app);
        // Every other button is replaced too: go to the message, or back to the button.
        if (!focus && focused && document.activeElement === document.body) {
          const heading = app.querySelector('.gg-page-heading');
          heading?.setAttribute('tabindex', '-1');
          (actionMessage?.isConnected ? actionMessage : refreshButton?.isConnected && !refreshButton.disabled ? refreshButton : heading)?.focus();
        }
        // The initiating control is replaced during Save. Announce its result,
        // unless the user has deliberately focused something else meanwhile.
        if (focus && !focus.cancelled && !focus.moved) {
          const target = saved ? statusText : actionMessage;
          if (target?.isConnected) target.focus();
        } else if (focus && !focus.cancelled && userFocus && !userFocus.isConnected && document.activeElement === document.body) {
          // A moved focus inside this view may itself have been replaced. Keep
          // that chosen field/disclosure/scroll region/link rather than status.
          const matchingLinks = userLink ? [...app.querySelectorAll('a[href]')].filter(anchor => anchor.getAttribute('href') === userLink.href && anchor.textContent === userLink.text) : [];
          const replacement = userLink ? matchingLinks.length === 1 ? matchingLinks[0] : null
            : userFocus.id ? document.getElementById(userFocus.id)
            : userDisclosure ? [...app.querySelectorAll('details[data-review-disclosure]')].find(detail => detail.dataset.reviewDisclosure === userDisclosure)?.querySelector('summary')
            : userRegion ? [...app.querySelectorAll('[role="region"][aria-label]')].find(region => region.getAttribute('aria-label') === userRegion) : null;
          if (replacement?.tagName === userFocus.tagName) replacement.focus();
        }
      }
    }
  }
  function changeTable() {
    if (req.type === 'issue.transfer') return issueTransferPanel(req, draft, { h, revealHidden });
    if (req.type === 'issue.develop') return issueDevelopPanel(req, draft, { h, revealHidden });
    const before = op().snapshot;
    if (formGroup() && req.type !== 'label.clone') { // the summary rows; the previews below show the complete label or milestone
      const rows = labelMilestoneChanges(req, draft);
      return rows.length ? h('div', { class: 'gg-proposed-changes' }, screen.changesTable(rows, { resolved: readOnly() })) : null;
    }
    const changes = [];
    // Issue, comment, pull request and push rows in plain words (ui/conversation-screens.js).
    changes.push(...conversationChanges(req, draft, { current, viewer: before.viewer?.login ?? meta?.viewer?.login ?? null }));
    // The sidebar marks each added or removed value; the summary also states every such change in words,
    // so a change is not missed by overlooking one mark.
    for (const [title, now, after, edits] of metadataPickerChanges(req, draft, { current, viewer: () => before.viewer?.login ?? meta?.viewer?.login ?? null })) {
      changes.push([title, now, [value(after), ...edits.map(([kind, name]) => `${kind === 'added' ? 'Added' : 'Removed'}: ${name}`)].join('\n')]);
    }
    const resolvePeople = (names) => names.map((name) => name === '@me' ? before.viewer?.login ?? meta?.viewer?.login ?? name : name.replace(/^@/, ''));
    for (const [key, label] of [['label', 'Labels'], ['assignee', 'Assignees'], ['reviewer', 'Reviewers']]) {
      if (key === 'label' && req.type.startsWith('discussion.')) continue;
      const add = draft[`add-${key}`], remove = draft[`remove-${key}`];
      if (pickerKeys.has(`add-${key}`)) continue; // the sidebar section marks what is added and removed
      if (add === undefined && remove === undefined) continue;
      const normalize = (names) => key === 'label' ? names : resolvePeople(names);
      const currentNames = current(`add-${key}`) ?? [];
      const removed = normalize(remove ?? []);
      const after = [...new Set([...currentNames, ...normalize(add ?? [])])].filter((name) => !removed.includes(name));
      changes.push([label, currentNames, after]);
    }
    for (const f of op().spec.fields) {
      if (!Object.hasOwn(draft, f.key)) continue;
      if (pickerKeys.has(f.key) || (TEXT_KEYS.includes(f.key) && primaryField(f))) continue; // shown by the sidebar section or the field's own diff
      if (f.key === 'label' && req.type.startsWith('discussion.')) continue;
      if (f.key === 'reason' && /\.lock$/.test(req.type)) continue; // ui/conversation-screens.js adds the lock reason row
      if (before.lastComment || before.actions || before.secretDelete || before.repoAdmin || before.reviewThread || before.reaction || before.subIssueOrder || before.reviewLifecycle || before.pendingReview || before.fileReview || before.releaseAssetEdit || before.branchRename || before.issueDuplicate || before.commentPin || before.reviewCommentReaction || before.fileViewed) continue;
      // Project fields are summarized below; the generic rows would show raw IDs and item selectors.
      if (['project', 'add-project', 'remove-project'].includes(f.key) || (before.project?.project && ['owner', 'project', 'field', 'text', 'number', 'date', 'single-select', 'iteration', 'clear', 'undo'].includes(f.key))) continue;
      if (['issue.create', 'issue.edit'].includes(req.type) && ['type', 'remove-type', 'field', 'clear-field'].includes(f.key)) continue; // issueMetadataChanges below
      if (['plan', 'pulls', 'force-with-lease', 'remove-milestone'].includes(f.key) || (f.key === 'blocker' && before.dependency) || (f.key === 'child' && before.child) || /^(add|remove)-(label|assignee|reviewer|topic)$/.test(f.key)) continue;
      if (before.inline && f.key !== 'body') continue; // target and pinned code are shown in the inline context
      if (req.type === 'pr.merge') continue; // the merge commit rows follow, with the generated title
      if (before.repoEdit && f.key !== 'default-branch') continue; // repoEditChanges (ui/repo-changes.js) lists the settings
      if (req.type === 'stack.merge' && f.key === 'messages') continue; // per-layer merge commit rows follow
      let after = draft[f.key];
      if (f.key === 'assignee') after = resolvePeople(after);
      if (current(f.key) === undefined && (primaryField(f) || sidebarField(f))) continue; // a new value: its own control shows it
      if (req.type === 'release.delete-asset' && f.key === 'name') continue; // the deleted asset is its own row below
      if (req.type === 'release.upload' || req.type === 'release.delete') continue; // their panels hold these controls and state the effect
      if (req.type === 'release.create' && ['generate-notes', 'notes-start-tag'].includes(f.key)) continue; // the generated notes panel covers both
      if (req.type === 'release.edit' && ['draft', 'prerelease'].includes(f.key)) continue; // the Release state row (ui/repo-changes.js)
      if (['release.create', 'release.edit'].includes(req.type) && f.key === 'latest') continue; // the Latest release row (ui/repo-changes.js)
      if (current(f.key) !== undefined && same(current(f.key), after)) continue; // equal to GitHub's current value: nothing changes
      changes.push([f.label, current(f.key), after, ['title', 'body', 'description'].includes(f.key)]);
    }
    // Kept even when equal: the row shows which existing label a typed selector resolved to.
    changes.push(...discussionLabelChanges(req, draft).map(([key, a, b]) => [key, a, b, false, true]));
    if (draft['remove-milestone'] && !pickerKeys.has('remove-milestone')) changes.push(['Milestone', current('milestone'), null]);
    if (req.type === 'issue.create' || req.type === 'issue.edit') changes.push(...issueMetadataChanges(before, draft, op().draft));
    const topics = before.repoEdit ? repoEditPreview(before, draft) : null;
    if (topics && (draft['add-topic'] !== undefined || draft['remove-topic'] !== undefined)) changes.push(['Topics', topics.from, topics.to]);
    if (before.repoEdit) changes.push(...repoEditChanges(req, draft));
    changes.push(...repoScreenChanges(req, draft));
    if (before.reaction) {
      const saved = before.reaction;
      changes.push([reactionRow(saved.content), saved.own ? 'Present' : 'Absent',
        draft.content !== saved.content ? 'Save changes to load the selected reaction' : saved.kind === 'add' ? 'Present' : removed('Absent')]);
    }
    if (before.subIssueOrder) {
      const saved = before.subIssueOrder;
      const sameSelection = draft.child === saved.child.number && draft[saved.position] === saved.anchor.number &&
        draft[saved.position === 'before' ? 'after' : 'before'] === undefined;
      const entries = (list) => list.map((issue, index) => `${index + 1}. #${issue.number}: ${issue.title}`);
      // The panel lists the order before and after; the summary names the move.
      if (sameSelection) changes.push(['Sub-issue order', entries(saved.before).join('\n'), `Move #${saved.child.number} ${saved.position} #${saved.anchor.number}`]);
      else changes.push(['Sub-issue order', entries(saved.before), 'Save changes to load the selected sub-issue order']);
    }
    if (before.project?.project) {
      // Read-only summary of a project item change (editing comes with the sidebar UI).
      const p = before.project;
      const valueText = (v) => v.kind === 'single-select' ? v.name : v.kind === 'iteration' ? v.title : String(v[v.kind]);
      const membership = p.item ? 'In project' : 'Not in project';
      // The project names each row; it is where the change happens, not a change of its own.
      const where = `project ${p.project.title} (#${p.project.number}, ${p.owner.login})`;
      if (req.type === 'project.item-add') changes.push([`Item in ${where}`, p.item ? 'Already in the project' : 'Not in the project', 'Added; this request sets no field values']);
      if (req.type === 'project.item-edit') {
        const clear = p.value.kind === 'clear';
        changes.push(changeRow(`${p.field.name} in ${where}`, p.current ? valueText(p.current) : undefined, clear ? removed('(cleared)') : valueText(p.value), { absent: '(unset)', keep: clear && !!p.current }));
      }
      if (req.type === 'project.item-archive') changes.push([`Item in ${where}`, p.item ? (p.item.isArchived ? 'Archived' : 'Active') : membership, p.undo ? 'Active (restored)' : removed('Archived')]);
      if (req.type === 'project.item-delete') changes.push([`Item in ${where}`, membership, removed('Removed; its field values are deleted and not restored by re-adding')]);
    }
    if (before.project && !before.project.project) {
      const projectName = (entry) => `${entry.project.title} (${before.project.owner?.login ?? 'owner'} #${entry.project.number})`;
      if (before.project.add?.length) changes.push(['Add to projects', before.project.content ? before.project.add.map((entry) => `${projectName(entry)}: ${entry.member ? 'already in' : 'not in'}`) : '(New issue)', before.project.add.map(projectName)]);
      if (before.project.remove?.length) changes.push(changeRow('Remove from projects', 'In these projects', before.project.remove.map((entry) => entry.project ? `${entry.title} (${before.project.owner?.login ?? 'owner'} #${entry.project.number})` : entry.title), { tone: 'remove' }));
    }
    if (before.fileReview) changes.push(...fileReviewChanges(req, draft)); // ui/file-review.js
    if (before.fileViewed) {
      const saved = before.fileViewed, selected = draft.path === saved.path && draft.commit === saved.commit;
      const labels = { VIEWED: 'Viewed', UNVIEWED: 'Not viewed', DISMISSED: 'Changed since viewed' };
      changes.push([`Viewed mark on ${saved.path}`, labels[saved.before] ?? saved.before,
        selected ? labels[saved.after] ?? saved.after : 'Save changes to review the selected file']);
    }
    if (before.actions) changes.push(...actionChanges(req, draft));
    if (before.releaseAssetEdit) {
      const asset = before.releaseAssetEdit.asset, selected = draft.name === asset.name;
      const pending = 'Save changes to load the selected asset';
      changes.push(['Asset filename', asset.name, selected ? draft['new-name'] ?? asset.name : pending]);
      changes.push(['Display label', asset.label, selected ? draft.label ?? asset.label : pending]);
      changes.push(['Asset ID', String(asset.id), selected ? String(asset.id) : pending]);
    }
    if (before.branchRename) {
      const saved = before.branchRename, selected = draft['new-name'] === saved.destination.name;
      changes.push(['Branch name on GitHub', saved.source.name, selected ? saved.destination.name : 'Save changes to review the new destination']);
      changes.push(['Commit', saved.source.sha, selected ? saved.source.sha : 'Save changes to load fresh evidence']);
    }
    if (before.issueDuplicate) {
      const saved = before.issueDuplicate, selected = draft.canonical === saved.canonical.rest.number;
      const pending = 'Save changes to review the selected canonical issue';
      changes.push(['Source issue state', saved.source.rest.state, selected ? removed('closed (duplicate)') : pending]);
      changes.push(['Duplicate of', 'None', selected ? `#${saved.canonical.rest.number}: ${saved.canonical.rest.title}` : pending]);
      changes.push(['Canonical issue state', saved.canonical.rest.state, selected ? saved.canonical.rest.state : pending]);
    }
    if (before.reviewCommentReaction) changes.push(...reviewCommentReactionChanges(req, draft)); // ui/review-comment-reactions.js
    // The replacement text is compared next to its editor; ui/conversation-screens.js gives the summary row.
    changes.push(...lastCommentChanges(req, draft).filter((row) => row[3] && !(Object.hasOwn(draft, 'body') && typeof current('body') === 'string' && current('body') !== '')));
    if (before.commentPin) {
      changes.push(commentPinRow(before.commentPin));
    }
    if (before.reviewLifecycle) changes.push(...reviewLifecycleChanges(req, draft)); // ui/review-lifecycle.js
    // Pending review rows in human words (ui/pending-reviews.js).
    if (before.pendingReview) changes.push(...pendingReviewChanges(req, draft, { same, ready: privateReviewStartErrors(req, draft, true).length === 0 }));
    changes.push(...pullReviewChanges(req, draft));
    changes.push(...inlineReviewChanges(req, draft));
    if (before.reviewThread) changes.push(['Thread resolution', before.reviewThread.thread.isResolved ? 'Resolved' : 'Unresolved', req.type === 'pr.thread-resolve' ? 'Resolved' : 'Unresolved']);
    if (before.child) {
      const current = before.subIssue?.display?.children ?? [];
      const children = current.map((issue) => `#${issue.number}: ${issue.title}`);
      const child = before.child;
      const next = draft.child !== child.number ? `Save changes to load sub-issue #${draft.child}` : req.type === 'issue.sub-remove' ? children.filter((_, i) => current[i].id !== child.id) : [...children, `#${child.number}: ${child.title}`];
      changes.push(['Sub-issues', children, next]);
    }
    if (before.dependency) {
      const current = before.dependency.display?.blocked_by ?? [];
      const blocked = current.map((issue) => `#${issue.number}: ${issue.title}`);
      const blocker = before.dependency.blocker;
      const next = draft.blocker !== blocker.number ? `Save changes to load blocking issue #${draft.blocker}` : req.type === 'issue.block-remove' ? blocked.filter((_, i) => current[i].id !== blocker.id) : [...blocked, `#${blocker.number}: ${blocker.title}`];
      // The changed entry is named on its own line, as the sidebar sections do.
      const mark = draft.blocker !== blocker.number ? [] : [`${req.type === 'issue.block-remove' ? 'Removed' : 'Added'}: #${blocker.number}`];
      changes.push(changeRow('Blocked by', blocked.join('\n') || 'None', [...(Array.isArray(next) ? [next.join('\n') || 'None'] : [next]), ...mark].join('\n'), { tone: req.type === 'issue.block-remove' ? 'remove' : undefined }));
    }
    if (req.type === 'issue.delete') changes.push(['Issue and all conversation comments', `#${op().target}: ${remote().title} (${remote().comments} comment${remote().comments === 1 ? '' : 's'})`, removed('Permanently deleted')]);
    const suffix = req.type.split('.')[1];
    if (suffix === 'close' || suffix === 'reopen') changes.push(['State', remote().state, suffix === 'close' ? removed(`closed${typeof draft.reason === 'string' && draft.reason ? ` (${draft.reason})` : ''}`) : 'open']);
    if (suffix === 'lock' || suffix === 'unlock') changes.push(['Conversation locked', remote().locked, suffix === 'lock']);
    if (!before.commentPin && (suffix === 'pin' || suffix === 'unpin')) changes.push(['Pinned', before.pinned, suffix === 'pin']);
    if (req.type === 'pr.ready' || req.type === 'pr.draft') changes.push(['Draft', before.pr?.draft, req.type === 'pr.draft']);
    changes.push(...conversationChanges(req, draft, { current, position: 'last' }));
    if (req.type === 'pr.merge') {
      const commit = mergeCommitText(draft, before, legacyMerge(req));
      changes.push(['Merge method', undefined, { merge: 'Create a merge commit', squash: 'Squash and merge', rebase: 'Rebase and merge' }[draft.method] ?? draft.method]);
      // What is merged: the commits up to the head shown on this page, and nothing pushed later.
      changes.push(['Commits merged', undefined, req.commits?.length ? `${req.commits.length} commit${req.commits.length === 1 ? '' : 's'}, up to head ${shortSha(before.pr?.head?.sha)}` : `Up to head ${shortSha(before.pr?.head?.sha)} (commits not loaded)`]);
      if (draft['match-head-commit'] !== undefined) changes.push(["Agent's required head commit", undefined, shortSha(draft['match-head-commit'])]);
      changes.push(['Commit message', undefined, commit ? commit.title ?? "Refresh GitHub state to load GitHub's default title" : 'Each commit is rebased unchanged']);
      if (commit) changes.push(['Extended description', undefined, commit.description || '(No description)']);
      changes.push(['State', before.pr?.state, 'merged']);
      changes.push(...[closingIssuesRow(req, draft, commit ? [`${commit.title ?? ''}\n\n${commit.description ?? ''}`] : [])].filter(Boolean));
      // The repository deletes head branches of merged pull requests: the merge also removes this branch.
      // The saved setting is the base repository's, so it decides this only for a head branch of that same repository.
      const head = before.pr?.head, baseRepo = before.pr?.base?.repo;
      if (head?.ref && head.repo && baseRepo && head.repo !== baseRepo) {
        // A head branch in a fork follows the fork's own setting (GitHub: "Managing the automatic deletion of
        // branches"), which the daemon does not read: the outcome is unknown whatever the saved setting says.
        changes.push([`Branch ${head.ref} (in ${head.repo})`, `At ${shortSha(head.sha)}`, 'Not checked: GitHub applies the fork\'s own setting, and deletes this branch after the merge if that setting is on and the merging account can write to the fork']);
      } else if (head?.ref && head.repo !== null && before.deleteBranchOnMerge === true) {
        changes.push([`Branch ${head.ref}`, `At ${shortSha(head.sha)}`, removed('Deleted after the merge (repository setting)')]);
      } else if (head?.ref && head.repo !== null && before.deleteBranchOnMerge === null) {
        // GitHub did not report the setting. A request saved before it was read has no field and gets no row.
        changes.push([`Branch ${head.ref}`, `At ${shortSha(head.sha)}`, 'Not known: GitHub did not report the repository setting, and may delete this branch after the merge']);
      }
      // A head repository saved as null is a deleted fork: no branch is left to delete, so there is no row.
    }
    changes.push(...stackMergeChanges(req, draft, removed));
    if (req.type === 'stack.merge') changes.push(...[closingIssuesRow(req, draft, stackMergeTexts(req, draft))].filter(Boolean));
    if (!before.actions && req.type !== 'issue.delete' && req.type !== 'branch.delete' && req.type !== 'tag.delete' && !ownDeleteRow(req.type) && (req.type.endsWith('.delete') || req.type === 'release.delete-asset' || req.type === 'pr.review-comment-delete')) {
      const what = { 'comment.delete': 'Comment', 'pr.review-comment-delete': 'Review comment', 'release.delete-asset': 'Release asset', 'branch.delete': 'Branch', 'tag.delete': 'Tag' }[req.type] ?? 'Result';
      // A deleted comment is named by its author; its full text is shown once, below, with its date.
      changes.push([what, value(before.inline?.comment?.body ?? before.asset?.name ?? (req.type === 'comment.delete' ? `${commentRef(op().target)}${remote().user?.login ? ` by ${remote().user.login}` : ''}${remote().body ? ' (full text below)' : ''}` : undefined) ?? op().target), removed('Deleted')]);
    }
    if (!changes.length) return null;
    const textCards = [], rows = [];
    for (const row of changes) {
      // Text fields get a diff card; every other change is a row of the shared table (ui/screen.js).
      if (Array.isArray(row) && row[3]) {
        const [key, a, b] = row;
        if (!textDiffStates.has(key)) textDiffStates.set(key, { layout: 'split', expanded: new Set() });
        textCards.push(textDiff(a ?? '', b ?? '', textDiffParts(), key, textDiffStates.get(key)));
      } else rows.push(row);
    }
    const table = rows.length ? screen.changesTable(rows, { resolved: readOnly() }) : null;
    if (!textCards.length && !table) return null; // every row equalled GitHub's current value
    const unchanged = unchangedFields(req, draft);
    // Rule 2: the table comes first; text comparisons follow it.
    return h('div', { class: 'gg-proposed-changes' }, table, textCards,
      unchanged.length ? h('p', { class: 'f6 color-fg-muted mt-2 mb-0', 'data-unchanged-fields': '', text: `Not changed: ${unchanged.join(', ')}.` }) : null);
  }
  // Each editor owns its selection; its click handlers retain preview freshness guards.
  function editorTabs(prefix, label, writeTab, previewTab, writePanel, previewPanel) {
    const tabs = [writeTab, previewTab], panels = [writePanel, previewPanel];
    const select = (which) => {
      tabs.forEach((tab, i) => {
        const active = (i === 0 ? 'write' : 'preview') === which;
        tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1;
        panels[i].hidden = !active;
      });
    };
    tabs.forEach((tab, i) => {
      const key = i === 0 ? 'write' : 'preview', panel = panels[i];
      tab.id = `${prefix}-${key}-tab`; panel.id = `${prefix}-${key}-panel`;
      tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', panel.id);
      panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', tab.id);
      tab.addEventListener('keydown', (e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? 1 : 1 - i;
        tabs[next].focus();
        if (tabs[next].getAttribute('aria-selected') !== 'true') tabs[next].click();
      });
    });
    previewPanel.tabIndex = 0;
    select('write');
    return { select, tabs: h('div', { class: 'tabnav', role: 'tablist', 'aria-label': label }, tabs) };
  }
  // The visibility acknowledgement: an unticked box with what GitHub does for this direction. Hidden when
  // the visibility does not change; usable only once the visibility is saved; never pre-filled by the agent.
  function visibilityAcknowledgement() {
    const fieldId = `op-${REPO_VISIBILITY_ACK}`, statusId = `${fieldId}-status`;
    const sentence = h('span'), status = h('p', { id: statusId, class: 'f6 color-fg-muted mt-1 mb-0' });
    const box = h('input', { id: fieldId, type: 'checkbox', 'aria-describedby': statusId, onchange: () => {
      if (box.disabled) return;
      if (box.checked) draft[REPO_VISIBILITY_ACK] = true; else delete draft[REPO_VISIBILITY_ACK];
      edited();
    } });
    const wrapper = h('div', { class: 'gg-operation-field', 'data-visibility-ack': '' }, h('label', { class: 'gg-check' }, box, sentence), status);
    const sync = () => {
      const agentSet = Object.hasOwn(op().original, REPO_VISIBILITY_ACK), unsaved = draft.visibility !== op().draft.visibility;
      wrapper.hidden = !visibilityChange();
      box.checked = !agentSet && draft[REPO_VISIBILITY_ACK] === true;
      box.disabled = readOnly() || busy || agentSet || unsaved;
      sentence.textContent = visibilityConsequence(req.repo, op().snapshot.repoEdit?.settings?.visibility ?? null, draft.visibility);
      status.textContent = agentSet ? 'The agent sent this acknowledgement with the request, so it does not count. Reject this request and ask for a new one.'
        : unsaved ? 'Save the new visibility first, then tick this box.'
        : 'Only a tick you save on this page counts; the agent cannot set it.';
    };
    sync(); fieldDiffUpdaters.push(sync);
    return wrapper;
  }
  function field(f) {
    if (req.type === 'repo.edit' && f.key === REPO_VISIBILITY_ACK) return visibilityAcknowledgement();
    f = screenField(req.type, f); // human labels of review options (ui/screen.js registerScreen fields)
    const immutableStart = ['pr.review-start', 'pr.review-file-comment', 'pr.review-comment-react', 'pr.review-comment-unreact', 'pr.file-viewed', 'pr.file-unviewed'].includes(req.type) && f.key === 'commit';
    const ownPendingDecision = req.type === 'pr.review-submit' && f.key === 'event' &&
      Number.isSafeInteger(op().snapshot.pr?.user?.id) && op().snapshot.pr.user.id === op().snapshot.pendingReview?.viewer?.id;
    const present = Object.hasOwn(draft, f.key), ro = readOnly() || busy || stackCreationNeedsRefresh() || immutableStart || (req.type === 'pr.review-start' && !op().snapshot.pendingReview?.proposed) || (f.key === 'commit' && Boolean(op().snapshot.inline)) || (Boolean(op().snapshot.reviewThread) && ['thread', 'commit'].includes(f.key));
    const fieldId = `op-${f.key}`;
    if (f.key === 'plan' && op().stack) return stackEditor(ro);
    const wrapper = h('div', { class: `gg-operation-field${f.key === 'title' ? ' gg-operation-title' : ''}` });
    if (req.type === 'release.create' && f.kind === 'boolean') {
      // GitHub's release form uses plain checkboxes for these; unticked means the default (no).
      const box = h('input', { id: fieldId, type: 'checkbox', checked: draft[f.key] === true, disabled: ro, 'aria-label': f.label, onchange: () => {
        if (ro) return;
        if (box.checked) draft[f.key] = true; else if (Object.hasOwn(op().original, f.key)) draft[f.key] = false; else delete draft[f.key];
        edited();
      } });
      const reload = f.refreshOnChange ? h('p', { class: 'sr-only', text: RELOAD_HINT }) : null;
      if (reload) fieldDiffUpdaters.push(() => { reload.className = same(draft[f.key], op().draft[f.key]) ? 'sr-only' : 'f6 color-fg-muted mt-1 mb-0'; });
      wrapper.append(h('label', { class: 'gg-check' }, box, h('span', { text: { prerelease: 'Set as a pre-release', draft: 'Save as a draft' }[f.key] ?? f.label }),
        !same(draft[f.key], op().original[f.key]) ? screen.editedPill() : null));
      if (reload) wrapper.append(reload);
      return wrapper;
    }
    // A lock reason is one select with "No reason given", not a checkbox around a select.
    const reasonChoice = ['issue.lock', 'pr.lock'].includes(req.type) && f.key === 'reason';
    // The deletion confirmation is always shown, empty until the human types the repository name.
    const typedConfirmation = req.type === 'repo.delete' && f.key === 'confirm';
    const optional = !f.required && f.kind !== 'boolean' && !reasonChoice && !typedConfirmation;
    const unsetText = () => optionUnsetText(req.type, f.key, req, draft) ?? (closeCommentType && f.key === 'comment' ? 'No comment' : req.type.endsWith('.create') || req.type === 'pr.merge' ? 'Not set' : 'Leave unchanged');
    const unsetHint = optional ? h('div', { class: 'f6 color-fg-muted', hidden: present, 'data-unset-hint': f.key, text: unsetText() }) : null;
    // What an omitted option means can depend on the other options ("Mark latest" on the draft and pre-release ones).
    if (unsetHint) fieldDiffUpdaters.push(() => { unsetHint.textContent = unsetText(); });
    const controls = h('div', { hidden: !present && optional });
    let input;
    const update = () => {
      if (ro) return;
      if (ownPendingDecision && input.value !== 'COMMENT') { input.value = draft[f.key]; return; }
      // Choosing a flag's default again restores the agent's omission, so nothing extra is sent.
      if (f.kind === 'boolean') { if (input.value === '' || (input.value === 'false' && !Object.hasOwn(op().original, f.key) && !['force-with-lease', 'remove-milestone'].includes(f.key))) delete draft[f.key]; else draft[f.key] = input.value === 'true'; }
      else if (f.kind === 'number') draft[f.key] = Number(input.value);
      else if (f.kind === 'list') draft[f.key] = input.value.split(',').map((x) => x.trim()).filter(Boolean);
      else if (reasonChoice && input.value === '') delete draft[f.key];
      else draft[f.key] = input.value;
      edited();
    };
    if (f.kind === 'choice') input = h('select', { id: fieldId, class: 'form-select width-full', disabled: ro, onchange: update }, ...(reasonChoice ? [h('option', { value: '', selected: draft[f.key] === undefined, text: 'No reason given' })] : []), ...(f.choices ?? []).map((v) => h('option', { value: v, selected: draft[f.key] === v, disabled: ownPendingDecision && v !== 'COMMENT', text: choiceText(req, f.key, v) !== v ? choiceText(req, f.key, v) : screenChoice(req.type, f.key, repoChoiceText(req.type, f.key, v)) })));
    else if (f.kind === 'boolean') {
      // A flag of the operation shows its effective value ("No"); only a setting of an existing object
      // (repo.edit, release.edit and the like) can be left unchanged.
      const actionFlag = ['force-with-lease', 'remove-milestone'].includes(f.key) || !/\.edit$/.test(req.type) || (req.type === 'release.edit' && f.key === 'verify-tag');
      const options = [...(actionFlag ? [] : [['', 'Leave unchanged']]), ['false', 'No'], ['true', 'Yes']];
      input = h('select', { id: fieldId, class: 'form-select width-full', disabled: ro, onchange: update }, ...options.map(([v, text]) => h('option', { value: v, selected: (draft[f.key] === undefined ? actionFlag ? 'false' : '' : String(draft[f.key])) === v, text })));
    }
    else if (f.kind === 'markdown' || f.kind === 'json') input = h('textarea', { id: fieldId, class: `form-control width-full ${f.kind === 'json' ? 'gg-mono' : ''}`, rows: f.kind === 'json' ? '9' : '10', value: draft[f.key] ?? '', readOnly: ro || (f.key === 'body' && req.template?.definition.form), oninput: update });
    else input = h('input', { id: fieldId, type: f.kind === 'number' ? 'number' : 'text', class: 'form-control width-full', value: f.kind === 'list' ? (draft[f.key] ?? []).join(', ') : draft[f.key] ?? '', readOnly: ro, min: f.kind === 'number' ? '1' : null, oninput: update });
    let enable;
    if (optional) enable = h('input', { type: 'checkbox', checked: present, disabled: ro || (f.key === 'body' && req.template?.definition.form), 'aria-label': `Change ${f.label.toLowerCase()}`, onchange: () => {
      if (enable.checked) {
        const seed = current(f.key);
        draft[f.key] = f.kind === 'boolean' ? Boolean(seed) : f.kind === 'list' ? [] : f.kind === 'number' ? 1 : f.kind === 'choice' ? f.choices[0] : String(seed ?? '');
        if (f.kind === 'boolean') input.checked = draft[f.key]; else input.value = f.kind === 'list' ? '' : draft[f.key];
      } else delete draft[f.key];
      controls.hidden = !enable.checked; unsetHint.hidden = enable.checked; edited();
    } });
    const caption = fieldCaption(req, f.key) ?? (['issue.create', 'discussion.create'].includes(req.type) ? ({ title: 'Add a title', body: 'Add a description' }[f.key] ?? f.label) : typedConfirmation ? `Type ${req.repo} to confirm` : f.label);
    if (typedConfirmation) { input.setAttribute('autocomplete', 'off'); input.setAttribute('spellcheck', 'false'); input.classList.add('gg-mono'); }
    wrapper.append(h('div', { class: 'gg-operation-field-label' }, optional ? h('label', null, enable, h('span', { text: caption })) : h('label', { for: fieldId, id: `${fieldId}-label`, text: caption }),
      !same(draft[f.key], op().original[f.key]) ? screen.editedPill() : null));
    input.setAttribute('aria-label', f.label);
    // The visible caption is the name when it differs ("Type owner/name to confirm", "Add a title"), so a
    // screen reader hears what is on screen, including the exact repository name to type.
    if (!optional && caption !== f.label) input.setAttribute('aria-labelledby', `${fieldId}-label`);
    // An SSH key or a variable value is literal text: no Markdown tabs, toolbar or preview.
    const literalText = f.kind === 'markdown' && (req.type === 'variable.set' || req.type === 'repo.deploy-key.add');
    if (literalText) input.classList.add('gg-mono');
    if (TEXT_KEYS.includes(f.key) && primaryField(f) && req.type !== 'variable.set') { // a variable's old and new values are a changes row
      // What changes on GitHub, kept next to the editor that changes it.
      const diffHost = h('div', { class: 'gg-field-diff', 'data-field-diff': f.key });
      const updateDiff = () => {
        const now = current(f.key), next = draft[f.key];
        if (!Object.hasOwn(draft, f.key) || now === undefined || typeof next !== 'string') { diffHost.replaceChildren(); return; }
        if (now === null || now === '') { diffHost.replaceChildren(h('p', { class: 'f6 color-fg-muted mb-2', text: `${f.label} is currently empty on GitHub.` })); return; }
        if (String(now) === next) { diffHost.replaceChildren(h('p', { class: 'f6 color-fg-muted mb-2', role: 'status', 'aria-label': `${f.label} diff`, text: `Unchanged: same as the current ${f.label.toLowerCase()} on GitHub.` })); return; }
        if (!textDiffStates.has(f.label)) textDiffStates.set(f.label, { layout: 'split', expanded: new Set() });
        diffHost.replaceChildren(textDiff(String(now), next, textDiffParts(), caption, textDiffStates.get(f.label)));
      };
      updateDiff(); fieldDiffUpdaters.push(updateDiff);
      controls.append(diffHost);
    }
    // A description built from an issue form cannot be typed into: say where it comes from.
    if (f.key === 'body' && req.template?.definition.form && !ro) controls.append(h('p', { class: 'f6 color-fg-muted mt-0 mb-2', 'data-template-body-note': '', text: 'Built from the template answers above. Change the answers to change it.' }));
    if (f.kind === 'markdown' && !literalText) {
      const preview = h('div', { class: 'markdown-body gg-markdown p-3', hidden: true });
      const writePanel = h('div', { class: 'gg-editor-body' }, input);
      let previewSeq = 0, previewSource = null;
      previewInvalidators.push(() => {
        if (preview.hidden || previewSource === String(draft[f.key] ?? '')) return;
        previewSeq++;
        preview.textContent = 'Description changed. Preview it again.';
        preview.setAttribute('aria-busy', 'false');
      });
      const writeBtn = h('button', { type: 'button', class: 'tabnav-tab', 'aria-selected': 'true', onclick: () => { previewSeq++; tabUI.select('write'); preview.setAttribute('aria-busy', 'false'); } }, 'Write');
      const previewBtn = h('button', { type: 'button', class: 'tabnav-tab', 'aria-selected': 'false', onclick: async () => {
        const seq = ++previewSeq, source = String(draft[f.key] ?? '');
        previewSource = source;
        const currentPreview = () => !disposed && preview.isConnected && !preview.hidden && seq === previewSeq;
        const unchangedSource = () => {
          if (source === String(draft[f.key] ?? '')) return true;
          preview.textContent = 'Description changed. Preview it again.';
          preview.setAttribute('aria-busy', 'false');
          return false;
        };
        tabUI.select('preview'); preview.setAttribute('aria-busy', 'true'); preview.replaceChildren('Loading preview…');
        try {
          const result = await renderMarkdown(source, req.repo);
          if (currentPreview() && unchangedSource()) { preview.replaceChildren(result); preview.setAttribute('aria-busy', 'false'); }
        } catch (e) { if (currentPreview() && unchangedSource()) { preview.textContent = `Preview failed: ${e.message}`; preview.setAttribute('aria-busy', 'false'); } }
      } }, 'Preview');
      const tabUI = editorTabs(`op-${f.key}`, 'Description editor', writeBtn, previewBtn, writePanel, preview);
      const toolbar = markdownToolbar(input, () => ro || input.readOnly);
      writeBtn.addEventListener('click', () => { toolbar.hidden = false; });
      previewBtn.addEventListener('click', () => { toolbar.hidden = true; });
      controls.append(h('div', { class: 'Box gg-editor' }, h('div', { class: 'gg-editor-header' }, tabUI.tabs, toolbar), writePanel, preview, h('div', { class: 'gg-editor-footer color-fg-muted' }, icon('markdown', 'octicon-muted'), 'Markdown is supported')));
    } else controls.append(input);
    // A commit the request cannot change is shown as its short id (full id on hover), not a 40-character input.
    const fixedCommit = f.key === 'commit' && ro && input.tagName === 'INPUT' && /^[0-9a-f]{40}$/i.test(input.value);
    if (fixedCommit) { input.hidden = true; controls.append(h('p', { class: 'mb-0', 'data-fixed-commit': '' }, screen.shortCommit(input.value))); }
    // The Options column is narrow: a long one-line value is also shown wrapped in full under its field.
    if (!fixedCommit && sidebarField(f) && input.tagName === 'INPUT' && input.type === 'text') {
      const full = h('p', { class: 'f6 gg-full-value mt-1 mb-0', 'data-full-value': f.key, 'aria-hidden': 'true' });
      const showFull = () => { const v = input.value; full.hidden = v.length <= 24; full.replaceChildren(...[revealHidden(v)].flat()); };
      input.addEventListener('input', showFull); showFull();
      controls.append(full);
    }
    // Plain-word hints of ui/conversation-screens.js replace the operation's own; they can follow the draft.
    const ownHint = () => { const hint = fieldHint(req, f.key, draft); return hint === undefined ? f.hint : hint; };
    if (f.hint || ownHint() || f.refreshOnChange) {
      const guidanceId = `${fieldId}-guidance`;
      input.setAttribute('aria-describedby', guidanceId);
      // The reload note is announced with the field, and shown once the field differs from the saved request.
      const hintText = h('span', { text: ownHint() ?? '' });
      const reload = f.refreshOnChange ? h('span', { text: `${ownHint() ? ' ' : ''}${RELOAD_HINT}` }) : null;
      const note = h('p', { id: guidanceId }, hintText, reload);
      const showNote = () => {
        const changed = !same(draft[f.key], op().draft[f.key]);
        hintText.textContent = ownHint() ?? '';
        if (reload) reload.className = changed ? '' : 'sr-only';
        note.className = ownHint() || changed ? 'f6 color-fg-muted mt-2' : 'sr-only';
      };
      showNote(); fieldDiffUpdaters.push(showNote);
      controls.append(note);
    }
    if (immutableStart || ownPendingDecision) {
      const hintId = `${fieldId}-hint`;
      input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), hintId].filter(Boolean).join(' '));
      controls.append(h('p', { id: hintId, class: 'f6 color-fg-muted mt-2', text: immutableStart
        ? 'This commit is fixed for the request. Submit a new request to review a newer head commit.'
        : 'On your own pull request the only decision is Comment: GitHub does not let you approve or request changes on it.' }));
    }
    if (f.kind === 'list') controls.append(h('p', { class: 'f6 color-fg-muted mt-1 mb-1', text: req.type === 'stack.merge' || req.type === 'stack.link' ? 'Comma-separated PR numbers, bottom first' : 'Comma-separated entries' }));
    const suggestions = h('div');
    const updateSuggestions = () => {
      suggestions.replaceChildren();
      if (f.kind === 'list') {
        const options = f.key.includes('label') ? (meta?.labels ?? []).map((x) => ({ name: x.name, color: x.color })) : f.key.includes('assignee') ? (meta?.assignable ?? []).map((x) => ({ name: x.login })) : [];
        if (options.length && !ro) {
          const menu = h('details', { class: 'gg-option-picker mt-2' }, h('summary', { class: 'btn btn-sm', text: `Choose ${f.label.toLowerCase()}` }));
          const filter = h('input', { type: 'search', class: 'form-control width-full mb-2', 'aria-label': `Filter ${f.label.toLowerCase()}`, placeholder: 'Filter…' });
          const entries = options.map((item) => {
            const checked = h('input', { type: 'checkbox', checked: (draft[f.key] ?? []).includes(item.name), onchange: () => {
              const values = new Set(input.value.split(',').map((x) => x.trim()).filter(Boolean));
              if (checked.checked) values.add(item.name); else values.delete(item.name);
              input.value = [...values].join(', '); update();
            } });
            return h('label', { class: 'gg-option', 'data-name': item.name.toLowerCase() }, checked, item.color ? labelEl(item.name, item.color) : nameNodes(item.name));
          });
          filter.addEventListener('input', () => { for (const e of entries) e.hidden = !e.dataset.name.includes(filter.value.toLowerCase()); });
          menu.append(h('div', { class: 'Box p-2' }, filter, ...entries)); suggestions.append(menu);
        }
      }
      if (f.key === 'milestone' && meta?.milestones?.length) {
        const datalist = h('datalist', { id: `${fieldId}-options` }, meta.milestones.map((m) => h('option', { value: m.title })));
        input.setAttribute('list', datalist.id); suggestions.append(datalist);
      }
    };
    if (f.kind === 'list' || f.key === 'milestone') {
      updateSuggestions(); metadataUpdates.push(updateSuggestions); controls.append(suggestions);
    }
    if (unsetHint) wrapper.append(unsetHint);
    // Options that do not apply to the chosen action are hidden (ui/conversation-screens.js).
    const showField = () => { wrapper.hidden = !fieldShown(req, f.key, draft); };
    showField(); fieldDiffUpdaters.push(showField);
    wrapper.append(controls); return wrapper;
  }
  function stackEditor(ro) {
    let plan;
    try { plan = JSON.parse(draft.plan); } catch { return h('pre', { class: 'gg-pre' }, revealHidden(draft.plan)); }
    const update = () => { draft.plan = JSON.stringify(plan, null, 2); edited(); };
    const base = h('input', { id: 'op-stack-base', class: 'form-control width-full', value: plan.base, readOnly: ro, 'aria-label': 'Stack root base', oninput: () => { plan.base = base.value; update(); } });
    return h('div', null, h('label', { for: base.id, class: 'text-bold', text: 'Root base branch' }), base,
      ...plan.branches.map((b, i) => {
        const title = h('input', { id: `op-stack-title-${i}`, class: 'form-control width-full mb-2', value: b.title, readOnly: ro, 'aria-label': `Layer ${i + 1} title`, oninput: () => { b.title = title.value; update(); } });
        // stack.sync replaces the description of a layer's existing pull request: compare it with GitHub's, next to its editor.
        const livePull = req.type === 'stack.sync' ? op().snapshot.branches?.[i]?.pr?.pr : null;
        const bodyDiff = livePull ? h('div', { class: 'gg-field-diff mt-2', 'data-stack-body-diff': String(i) }) : null;
        const updateBodyDiff = () => {
          if (!bodyDiff) return;
          const now = String(livePull.body ?? ''), next = String(b.body ?? ''), label = `Description of #${livePull.number}`;
          if (now === next) { bodyDiff.replaceChildren(h('p', { class: 'f6 color-fg-muted mb-0', text: `Unchanged: same as the current description of #${livePull.number} on GitHub.` })); return; }
          if (!now) { bodyDiff.replaceChildren(h('p', { class: 'f6 color-fg-muted mb-0', text: `The description of #${livePull.number} is currently empty on GitHub.` })); return; }
          if (!textDiffStates.has(label)) textDiffStates.set(label, { layout: 'split', expanded: new Set() });
          bodyDiff.replaceChildren(textDiff(now, next, textDiffParts(), label, textDiffStates.get(label)));
        };
        const body = h('textarea', { id: `op-stack-body-${i}`, class: 'form-control width-full', rows: '5', value: b.body, readOnly: ro, 'aria-label': `Layer ${i + 1} description`, oninput: () => { b.body = body.value; update(); updateBodyDiff(); } });
        updateBodyDiff();
        const preview = h('div', { class: 'markdown-body p-3', hidden: true });
        const writePanel = h('div', { class: 'gg-editor-body' }, body);
        let previewSeq = 0;
        const writeButton = h('button', { type: 'button', class: 'tabnav-tab', 'aria-selected': 'true', onclick: () => { previewSeq++; tabUI.select('write'); } }, 'Write');
        const previewButton = h('button', { type: 'button', class: 'tabnav-tab', 'aria-selected': 'false', onclick: async () => {
          const seq = ++previewSeq, source = b.body;
          const currentPreview = () => !disposed && preview.isConnected && !preview.hidden && seq === previewSeq;
          const unchangedSource = () => {
            if (source === b.body) return true;
            preview.textContent = 'Description changed. Preview it again.';
            return false;
          };
          tabUI.select('preview'); preview.textContent = 'Loading preview…';
          try {
            const html = await renderMarkdown(source, req.repo);
            if (currentPreview() && unchangedSource()) preview.replaceChildren(html);
          } catch (e) { if (currentPreview() && unchangedSource()) preview.textContent = e.message; }
        } }, 'Preview');
        const tabUI = editorTabs(`op-stack-${i}`, `Layer ${i + 1} description editor`, writeButton, previewButton, writePanel, preview);
        const isDraft = h('input', { type: 'checkbox', checked: b.draft, disabled: ro || req.type === 'stack.sync', 'aria-label': `Layer ${i + 1} draft`, onchange: () => { b.draft = isDraft.checked; update(); } });
        return h('div', { class: 'Box mt-3' }, h('div', { class: 'Box-header' }, h('strong', null, `${i + 1}. `, nameNodes(b.head)), b.number ? h('span', { class: 'Label ml-2', text: `#${b.number}` }) : null),
          h('div', { class: 'Box-body' }, h('label', { for: title.id, class: 'text-bold d-block mb-1', text: 'Title' }), title,
            h('label', { for: body.id, class: 'text-bold d-block mb-1', text: 'Description' }), h('div', { class: 'Box gg-editor' }, h('div', { class: 'gg-editor-header' }, tabUI.tabs), writePanel, preview), bodyDiff,
            h('label', { class: 'd-flex flex-items-center mt-2' }, isDraft, h('span', { class: 'ml-2', text: 'Draft pull request' }))));
      }));
  }
  // A signature block ends the tag and holds nothing but base64: anything else stays part of the message.
  const TAG_SIGNATURE_RE = /(?<![^\n])-----BEGIN ((?:PGP |SSH )?(?:SIGNATURE|MESSAGE|SIGNED MESSAGE))-----\n[A-Za-z0-9+/=\n]*-----END \1-----\n?$/;
  /** What a tag push publishes besides the commits: the text of each annotated tag object. */
  function tagDetails(b) {
    if (req.type !== 'tag.push') return null;
    const note = (text) => h('p', { class: 'f6 color-fg-muted mt-2 mb-0', 'data-tag-text': '', text });
    if (!Array.isArray(b.tag)) return readOnly() ? null : note('Whether this tag has a message was not checked: this request was prepared by an older version. Refresh GitHub state.');
    if (!b.tag.length) return note('Lightweight tag: it only names the commit and has no message, tagger or signature.');
    return b.tag.map((t) => {
      const split = t.text.indexOf('\n\n'), head = (split < 0 ? t.text : t.text.slice(0, split)).split('\n'), rest = split < 0 ? '' : t.text.slice(split + 2);
      const signature = TAG_SIGNATURE_RE.exec(rest), message = signature ? rest.slice(0, signature.index) : rest;
      const own = Object.fromEntries(['object', 'type', 'tag', 'tagger'].map((key) => [key, head.filter((l) => l.startsWith(`${key} `))]));
      const header = (key) => own[key][0]?.slice(key.length + 1);
      const tagger = header('tagger'), when = /^(.*) (\d{1,12}) [+-]\d{4}$/.exec(tagger ?? ''), name = header('tag'), kind = header('type');
      // Anything else in the header, a repeated line included: git itself writes each of the four once.
      const extra = head.filter((l) => l && !Object.values(own).some((lines) => l === lines[0] && !lines.includes(l, 1)));
      const line = (label, ...value) => h('p', { class: 'f6 mt-2 mb-0' }, h('strong', { text: `${label}: ` }), value);
      return h('div', { class: 'mt-3', 'data-tag-text': '' },
        line('Annotated tag', nameNodes(name ?? ''), b.ref === `refs/tags/${name}` ? null : ' (this name inside the tag is not the name it is pushed as)'),
        line('Tagger', ...(when ? [nameNodes(when[1], { free: true }), ', ', timeEl(new Date(Number(when[2]) * 1000).toISOString())] : [tagger ? nameNodes(tagger, { free: true }) : 'none'])),
        line(`Points at ${kind ?? 'object'}`, h('code', { text: header('object') ?? '' })),
        line('Message', message.trim() ? null : '(empty)'), message.trim() ? h('pre', { class: 'gg-pre gg-value-preview mt-1' }, revealText(message)) : null,
        extra.length ? [line('Other text in the tag'), h('pre', { class: 'gg-pre mt-1' }, revealHidden(extra.join('\n')))] : null,
        signature ? h('details', { class: 'f6 mt-2' }, h('summary', { text: 'Signature (not checked by gh-gate)' }), h('pre', { class: 'gg-pre mt-1', text: signature[0] })) : line('Signature', 'none'),
        t.inexact ? h('p', { class: 'flash flash-warn mt-2 mb-0', text: 'This tag has bytes that are not text. They are shown as \uFFFD.' }) : null);
    });
  }
  function publicationPanel() {
    if (!op().publication) return null;
    const b = op().snapshot;
    const pushing = Boolean(op().publication.sha);
    if (!pushing) return null; // the changes table and the notice say what is deleted and how to restore it
    return box(b.old_sha ? (b.fast_forward ? 'Fast-forward update' : 'History rewrite') : `New ${req.type === 'tag.push' ? 'tag' : 'branch'}`,
      h('p', { class: 'f6 mb-2', 'data-push-kind': '' }, !b.old_sha ? `Creates ${req.type === 'tag.push' ? 'the tag' : 'the branch'} on GitHub.` : b.fast_forward ? `Adds ${req.commits?.length ? `${req.commits.length} commit${req.commits.length === 1 ? '' : 's'}` : 'commits'} on top of ${shortSha(b.old_sha)}; nothing on GitHub is replaced.` : `Not a fast-forward: replaces the branch history on GitHub.`),
      // The exact ref, isolated and with hidden characters marked, and both commits with their full ids on hover.
      h('div', { class: 'gg-ref-comparison' }, h('span', { class: 'branch-name' }, nameNodes(b.ref)), h('div', { title: b.old_sha ? 'The push only runs while GitHub still has the current commit shown here.' : null }, h('code', { title: b.old_sha ?? '', text: shortSha(b.old_sha) || '(new ref)' }), ' → ', h('code', { title: b.new_sha ?? '', text: shortSha(b.new_sha) || '(deleted)' }))),
      b.old_sha ? null : h('p', { class: 'f6 color-fg-muted mt-2 mb-0' }, b.empty_repository ? 'First push to an empty repository; all commits are shown.' : b.default_branch ? ['New ref, compared with ', nameNodes(b.default_branch), ` at ${shortSha(b.default_sha)}.`] : 'New ref.'),
      tagDetails(b),
      pushing && b.old_sha && !b.fast_forward ? h('div', { class: 'flash flash-warn mt-3', text: 'This update rewrites remote history. Review the full diff before approving the force-with-lease push.' }) : null,
      // While it waits, the notice under the title says this.
      readOnly() && b.ref === `refs/heads/${b.default_branch}` ? h('div', { class: 'flash flash-warn mt-3' }, 'This push updates the default branch (', nameNodes(b.default_branch), ').') : null);
  }
  // Git file modes as readable words; anything else is shown as the raw octal mode.
  const MODE_NAMES = { '000000': 'absent', '100644': 'file', '100755': 'executable', '120000': 'symlink', '160000': 'submodule (gitlink)' };
  const modeName = (mode) => MODE_NAMES[mode] ?? `mode ${mode}`;
  const STATUS_NAMES = { A: 'added', M: 'modified', D: 'deleted', T: 'type changed' };
  // Changed files whose diff is not rendered, listed for the human.
  function unreviewedPanel() {
    const u = req.unreviewed, n = u?.files?.length ?? 0;
    if (!n) return null;
    const blob = (sha, absent) => h('code', { class: 'gg-hash', title: sha ?? '', text: sha ? shortSha(sha) : absent });
    // The name as shown is the daemon's display form; hidden characters are marked, and decomposed
    // names are flagged because they can look identical to a composed twin.
    const pathCell = (f) => {
      const notes = [];
      if (hasHiddenNames(f.path)) notes.push('contains hidden Unicode characters');
      if (f.path !== f.path.normalize('NFC')) notes.push('name uses decomposed Unicode; it may look identical to another file');
      if (f.linkTarget) notes.push(`symlink target${f.linkTarget.truncated ? ' (first 4 KiB)' : ''}: ${f.linkTarget.text}`);
      return h('td', null, h('code', { class: 'gg-mono', title: f.pathHex ?? '' }, isolated(f.path, { title: false })), ...nameNotes(f.path),
        ...notes.map((note) => h('div', { class: 'f6 color-fg-muted' }, revealHidden(note))));
    };
    const rows = u.files.map((f) => h('tr', null,
      pathCell(f),
      h('td', { text: STATUS_NAMES[f.status] ?? f.status }),
      h('td', { text: `${modeName(f.oldMode)} → ${modeName(f.newMode)}` }),
      h('td', null, blob(f.oldSha, '(none)')),
      h('td', null, blob(f.newSha, '(deleted)')),
      h('td', { class: 'text-right', text: f.size === null ? 'not a blob' : `${f.size.toLocaleString()} bytes` }),
      h('td', { text: f.binary ? 'binary' : 'text' })));
    return box('Files not rendered in full',
      h('div', { class: 'flash flash-warn mb-3', role: 'alert' }, icon('alert', 'mr-2'),
        h('span', { text: `${n} file${n === 1 ? '' : 's'} could not be shown individually (too large, binary, or a type change; ${(u.totalBytes / 1048576).toFixed(1)} MiB of new content). ${n === 1 ? 'It is' : 'They are'} listed below with mode, status, blob hashes, size and type.` })),
      h('div', { class: 'table-responsive' }, h('table', { class: 'width-full f6 gg-unreviewed-table', 'aria-label': 'Files not rendered in full' },
        h('thead', null, h('tr', { class: 'text-left' }, h('th', { text: 'Path' }), h('th', { text: 'Status' }), h('th', { text: 'Mode' }), h('th', { text: 'Old blob' }), h('th', { text: 'New blob' }), h('th', { class: 'text-right', text: 'New size' }), h('th', { text: 'Type' }))),
        h('tbody', null, rows))));
  }
  // The commit message a stack merge layer lands with: an editor for each layer with its own merge commit.
  function mergeMessageNote(number, top, native) {
    const messages = stackMergeMessages(draft), ro = readOnly() || busy;
    if (!messages) return h('p', { class: 'f6 color-fg-attention mt-1 mb-0', text: 'The merge commit messages could not be read; correct them under Options.' });
    const editors = stackMergeCommitPulls(op().snapshot);
    if (editors.includes(number)) return stackMergeCommitEditor(req, { h, revealHidden }, draft, number, { readOnly: ro, onChange: edited, defaultNote: number === editors[0] });
    const stray = messages.some((m) => m?.pull === number);
    return h('div', { class: 'f6 mt-1' }, h('p', { class: 'color-fg-muted mb-0', text: 'Merged by the top PR\'s merge commit' }),
      stray ? h('p', { class: 'color-fg-attention mb-0' }, 'This PR has its own merge message, which a GitHub stack merge cannot use. ',
        ro ? null : h('button', { type: 'button', class: 'btn-link', onclick: () => { const rest = messages.filter((m) => m?.pull !== number); if (rest.length || Object.hasOwn(op().original ?? {}, 'messages')) draft.messages = JSON.stringify(rest); else delete draft.messages; edited(); render(); statusText?.focus(); } }, 'Remove it')) : null);
  }
  // The commits a stack layer adds over the layer below, from the request's commit list (oldest first).
  function stackLayerCommits(index) {
    const layers = op().snapshot.branches ?? [], commits = req.commits ?? [];
    const end = commits.findIndex((c) => c.sha === layers[index]?.new_sha);
    const start = index ? commits.findIndex((c) => c.sha === layers[index - 1]?.new_sha) + 1 : 0;
    if (end < 0 || start < 0 || start > end) return null;
    const own = commits.slice(start, end + 1);
    return h('ul', { class: 'f6 mt-1 mb-0 pl-3', 'aria-label': `Commits in layer ${index + 1}` }, own.map((c) => h('li', null, h('code', { title: c.sha, text: shortSha(c.sha) }), ' ', nameNodes(c.subject, { free: true }))));
  }
  function stackPanel() {
    if (!op().stack) return null;
    const b = op().snapshot, layers = stackLayers(req);
    return box('Pull request stack', stackCreationNeedsRefresh() ? h('p', { class: 'flash flash-warn', role: 'alert', text: req.status === 'pending' ? 'This legacy stack has no pinned acting account for every layer. Use Refresh GitHub state and review the accounts before editing or approving.' : 'This historical stack did not retain every acting account.' }) : null,
      h('ol', { class: 'gg-stack list-style-none' }, layers.map((layer, i) => h('li', { class: 'gg-stack-layer' },
      h('span', { class: 'gg-stack-number', text: String(i + 1) }),
      h('div', { class: 'flex-auto min-width-0' }, h('strong', null, nameNodes(layer.head)), ' → ', h('span', { class: 'branch-name' }, nameNodes(req.type === 'stack.merge' ? b.base : layer.base)),
        h('div', { class: 'f6 color-fg-muted mt-1' }, layer.pr ? link(layer.pr.pr.html_url, [`#${layer.pr.pr.number} · `, nameNodes(layer.pr.pr.title, { free: true })]) : 'New pull request · branch at', h('code', { class: 'ml-2', title: layer.new_sha, text: shortSha(layer.new_sha) })),
        // The identity line names the acting account; a layer names it only when it differs.
        req.type === 'stack.create' && layer.creationPlan?.viewer && layer.creationPlan.viewer.id !== layers[0]?.creationPlan?.viewer?.id ? h('p', { class: 'f6 mt-1 mb-0', text: `Acts on GitHub as ${layer.creationPlan.viewer.login}` }) : null,
        req.type === 'stack.create' ? stackLayerCommits(i) : null,
        req.type === 'stack.merge' ? mergeMessageNote(layer.pr?.pr?.number, i === layers.length - 1, b.native) : null),
      layer.fast_forward === false ? h('span', { class: 'Label Label--attention', text: 'History rewrite' }) : null))),
      req.type === 'stack.merge' && b.native ? h('p', { class: 'f6 color-fg-muted mt-2 mb-0', text: `These PRs are in GitHub stack #${b.native.number}. GitHub merges them together as one merge commit of the top PR, then rebases any PRs above it onto the merge. For a merge commit per PR, unstack them first.` })
        : req.type === 'stack.merge' ? h('p', { class: 'f6 color-fg-muted mt-2 mb-0', text: `Merge bottom first${b.pulls.some((p, i) => i && p.pr.base?.ref !== b.base) ? ', then retarget each remaining PR to the root base' : ''}. Each layer uses a merge commit.` })
        : req.type === 'stack.create' && b.githubStack ? h('p', { class: 'f6 color-fg-muted mt-2 mb-0', text: 'After the PRs are created, they are linked as a GitHub stack.' }) : null);
  }
  async function downloadAsset(index, old = false) {
    try {
      const response = await fetch(`${path()}/${old ? 'old-assets' : 'assets'}/${index}`, { credentials: 'omit', headers: { Authorization: `Bearer ${sessionStorage.getItem(SESSION_KEY)}` } });
      if (!response.ok) throw new Error('Could not download the reviewed asset');
      const url = URL.createObjectURL(await response.blob()); const a = h('a', { href: url, download: op().assets[index].name });
      a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { message = e.message; render(); }
  }
  function render() {
    if (disposed) return;
    settleStaleOperationReview(req);
    renderedStaleReview = staleOperationReview(id);
    rememberDisclosures(app);
    if (req.preparing && (req.type !== 'issue.develop' || req.status === 'pending')) {
      if (req.type === 'issue.develop') {
        const setReject = (open) => { rejectOpen = open; reject.form.hidden = !open; rejectToggle.setAttribute('aria-expanded', String(open)); (open ? reject.reason : rejectToggle).focus(); };
        const reject = createRejectForm({ h, value: rejectDraft, open: rejectOpen, disabled: busy, onInput: (text) => { rejectDraft = text; }, onReject: (text) => action('reject', { reason: text }), onClose: () => setReject(false) });
        const rejectToggle = h('button', { type: 'button', class: screen.rejectClass, disabled: busy, 'aria-expanded': String(rejectOpen), onclick: () => setReject(!rejectOpen) }, 'Reject…');
        app.replaceChildren(h('div', { class: 'gg-page' },
          h('h1', { class: 'h3 mb-3', text: op().spec.title }),
          h('div', { class: 'flash mb-3', role: 'status', text: 'Loading GitHub issue development branch plan... Approval is unavailable until preparation finishes. You can cancel or reject while it loads.' }),
          h('p', { text: `Branch: ${draft.name} · Destination: ${draft['branch-repo']} · Base: ${draft.base ?? 'repository default'}` }),
          message ? h('p', { role: 'alert', text: message }) : null,
          h('section', { class: 'gg-decision', 'aria-label': 'Review decision' }, reject.form,
            h('div', { class: 'gg-decision-row' }, h('div', { class: 'gg-decision-secondary' }, rejectToggle, h('button', { type: 'button', class: 'btn btn-invisible', disabled: busy, onclick: () => action('cancel', {}) }, shortLabel(h, 'Cancel', ' request')))))));
        return;
      }
      if (req.type === 'repo.sync') {
        document.title = `${op().spec.title} · ${repoSyncDestination(req)} · gh-gate`;
        renderHeader(repoSyncDestination(req), meta?.viewer, op().spec.group, null, op().spec.title);
      }
      // GitHub project data is read in the background; the page polls and re-renders when it is ready.
      app.replaceChildren(h('div', { class: 'gg-page' }, h('h1', { class: 'h3 mb-3', text: op().spec.title }), h('div', { class: 'flash mb-3', role: 'status', text: req.type === 'repo.fork' ? 'Loading repository fork review...' : req.type === 'repo.sync' ? 'Loading exact repository sync comparison...' : req.type === 'label.clone' ? 'Loading GitHub label clone plan...' : req.type === 'issue.develop' ? 'Loading GitHub issue development branch plan...' : req.type === 'issue.transfer' ? 'Loading GitHub issue transfer plan...' : 'Loading GitHub project data...' })));
      return;
    }
    metadataUpdates = [];
    previewInvalidators = [];
    fieldDiffUpdaters = [];
    const ro = readOnly(), spec = op().spec, before = op().snapshot;
    const operationTitle = titleText();
    const reviewedTarget = req.type === 'label.create' ? before.labelCreate?.name ?? op().target : op().target;
    repoForkContext = req.type === 'repo.fork' ? h('div', {}, repoForkPanel(req, draft, { h, revealHidden })) : null;
    repoSyncContext = req.type === 'repo.sync' ? h('div', {}, repoSyncPanel(req, draft, { h, revealHidden, shortCommit: screen.shortCommit, timeEl, textComparison: (a, b, label) => textDiff(a, b, textDiffParts(), label) })) : null;
    labelPreviewContext = spec.group === 'Labels' ? h('div', { class: 'gg-label-preview', 'aria-label': 'Label preview' }, labelPreview()) : null;
    milestoneReviewContext = spec.group === 'Milestones' ? h('div', { 'data-milestone-review': '', 'aria-label': 'Milestone review' }, milestoneReviewPanel(req, { h }, draft, { dirty })) : null;
    const fork = repoForkIdentity(req);
    const reviewedRepo = fork?.destination ?? repoSyncDestination(req);
    const forkLabel = fork ? `${fork.source} → ${fork.destination}` : '';
    // The tab title names the page and the request: operation, object (issue #7, label bug) and repository.
    const titleObject = req.type === 'repo.fork' || req.type === 'repo.sync' ? null : objectLabel(req);
    document.title = markedText(`${operationTitle}${titleObject ? ` · ${titleObject}` : ''} · ${forkLabel || reviewedRepo} · gh-gate`);
    // A repository being created has no GitHub pages to link to yet.
    renderHeader(req.type === 'repo.create' ? '' : reviewedRepo, meta?.viewer, spec.group, fork, operationTitle);
    inbox.setRuleRepo(repoSyncDestination(req));
    const st = statusFor(req);
    const subject = remote().title ?? remote().name;
    // The account the daemon acts as: recorded as actor, or as viewer on issue and pull request snapshots.
    // The pinned account when the snapshot records one; otherwise the account the daemon is signed in as.
    // Rule 1: repository, object and the one acting account, directly under the title (ui/screen.js).
    const identityHost = h('div', { class: 'gg-identity-host' });
    const updateAccount = () => identityHost.replaceChildren(screen.identityLine(req, {
      repo: req.type === 'repo.create' ? null : forkLabel || reviewedRepo, draft,
      object: req.type === 'repo.create' ? `new repository ${draft.owner ? `${draft.owner}/` : ''}${draft.name ?? op().target ?? ''}` : undefined,
      actor: actingAccount(req, currentViewer(meta)) }));
    updateAccount(); metadataUpdates.push(updateAccount);
    const mismatchHost = h('div');
    const updateMismatch = () => { mismatchHost.replaceChildren(...[screen.accountNotice(mismatch())].filter(Boolean)); syncApprove(); };
    metadataUpdates.push(updateMismatch);
    // A rule that would allow force pushes or the default branch makes the approval dangerous too.
    const approveClass = () => screen.approveClass(pushApproval?.dangerous() ? 'hard' : riskOf(req.type, draft, req));
    // Rule 3: the consequence notice follows the risk of the options as chosen, so it is redrawn on every edit.
    const noticeHost = h('div', { class: 'gg-consequence-host' });
    riskSync = () => {
      // Replaced only when its text or level changes, so an edit does not announce the same warning again.
      const next = screen.consequenceNotice(req, draft), now = noticeHost.firstElementChild;
      if (next?.textContent !== now?.textContent || next?.className !== now?.className) noticeHost.replaceChildren(...[next].filter(Boolean));
      if (approveButton && !busy) approveButton.className = approveClass();
    };
    const heading = h('div', { class: 'Subhead gg-page-heading' }, h('h1', { class: 'Subhead-heading' }, titleHost = h('span', { 'data-screen-title': '', text: operationTitle }), fork ? [' ', h('span', null, revealHidden(forkLabel))] : null, req.type === 'repo.sync' ? [' ', h('span', null, revealHidden(repoSyncHeading(req)))] : null, reviewedTarget ? [' ', h('span', { class: 'color-fg-muted' }, screenTitleTarget(req, draft) ?? (spec.target === 'number' ? /^((issue|pr|discussion)\.|project\.item-)/.test(req.type) ? `#${reviewedTarget}` : String(reviewedTarget) : nameNodes(reviewedTarget)))] : null, titleObjectHost = h('span', { 'data-title-object': '' }, chosenName())),
      screen.statusLine(req, st), identityHost);
    summary = h('div', null, changeTable());
    changesBox = h('section', { class: 'Box mb-3', 'aria-label': 'Changes after approval', hidden: !summary.firstChild },
      h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: ro ? 'Requested changes' : 'Changes after approval' })), h('div', { class: 'Box-body' }, summary));
    const pullReview = pullReviewPanel(req, { h, revealHidden, link, shortCommit: screen.shortCommit });
    pullReviewContext = pullReview ? h('div', { class: 'min-width-0' }, pullReview) : null;
    const reviewLifecycle = reviewLifecyclePanel(req, { h, revealHidden }, draft);
    lifecycleContext = reviewLifecycle ? h('div', { class: 'min-width-0' }, reviewLifecycle) : null;
    const pendingReview = pendingReviewPanel(req, { h, revealHidden }, draft);
    pendingContext = pendingReview ? h('div', { class: 'min-width-0' }, pendingReview) : null;
    const fileReview = fileReviewPanel(req, { h, revealHidden, link }, draft);
    fileReviewContext = fileReview ? h('div', { class: 'min-width-0' }, fileReview) : null;
    const fileViewing = fileViewedPanel(req, { h, revealHidden, link }, draft);
    fileViewedContext = fileViewing ? h('div', { class: 'min-width-0' }, fileViewing) : null;
    const actions = actionsPanel(req, { h, revealHidden }, draft);
    actionContext = actions ? h('div', { class: 'min-width-0' }, actions) : null;
    releaseNotesContext = op().releaseNotes ? h('div', null, notesPanel()) : null;
    const releaseAsset = releaseAssetEditPanel(req, { h, revealHidden }, draft);
    releaseAssetContext = releaseAsset ? h('div', { class: 'min-width-0' }, releaseAsset) : null;
    const branchRename = branchRenamePanel(req, { h, revealHidden, link }, draft);
    branchRenameContext = branchRename ? h('div', { class: 'min-width-0' }, branchRename) : null;
    const issueDuplicate = issueDuplicatePanel(req, { h, revealHidden }, draft);
    issueDuplicateContext = issueDuplicate ? h('div', { class: 'min-width-0' }, issueDuplicate) : null;
    const lastComment = lastCommentPanel(req, { h, revealHidden, time: timeEl }, draft);
    lastCommentContext = lastComment ? h('div', { class: 'min-width-0' }, lastComment) : null;
    const commentPin = commentPinPanel(req, { h, revealHidden, link }, draft);
    commentPinContext = commentPin ? h('div', { class: 'min-width-0' }, commentPin) : null;
    const repoAdmin = repoAdminPanel(req, { h, revealHidden }, draft);
    repoAdminContext = repoAdmin ? h('div', { class: 'min-width-0' }, repoAdmin) : null;
    const secret = secretDeletePanel(req, { h, revealHidden }, draft);
    secretDeleteContext = secret ? h('div', { class: 'min-width-0' }, secret) : null;
    const variable = variablePanel(req, { h, revealHidden }, draft);
    variableContext = variable ? h('div', { class: 'min-width-0' }, variable) : null;
    const repoEdit = repoEditPanel(req, { h, revealHidden }, draft);
    repoEditContext = repoEdit ? h('div', { class: 'min-width-0' }, repoEdit) : null;
    const reviewCommentReaction = reviewCommentReactionPanel(req, { h, revealHidden, link }, draft);
    reviewCommentReactionContext = reviewCommentReaction ? h('div', { class: 'min-width-0' }, reviewCommentReaction) : null;
    metadataUpdates.push(setSummary);
    saveButton = h('button', { type: 'button', class: 'btn', disabled: ro || busy || !dirty || !!conflict || uploadLoading() || stackCreationNeedsRefresh() || blankReviewBody() || privateReviewStartErrors(req, draft).length > 0, onclick: () => deleteState ? action('release-delete', deleteEditorBody(req, deleteState)) : uploadState ? action('release-upload', uploadEditorBody(req, uploadState)) : action('draft', { draft: clone(draft), saved: clone(op().draft), ...(op().releaseNotes ? { revision: op().revision } : {}), ...(req.template ? { templateAnswers: clone(templateAnswers) } : {}) }) }, 'Save changes');
    approveButton = h('button', { type: 'button', class: approveClass(), ...(req.type === 'repo.create' ? { 'aria-label': 'Create repository (approve this request)' } : {}), disabled: approveBlocked(), onclick: () => action('approve', { draft: clone(draft), revision: op().revision, ...(req.uncertainEarlier ? { uncertainEarlier: req.uncertainEarlier } : {}), ...(req.unreviewed ? { unreviewedDigest: req.unreviewed.digest } : {}), ...(req.template ? { templateRevision: req.template.revision } : {}), ...(pushApproval?.body() ?? {}) }) }, busy ? 'Working…' : approveText());
    approveButton.id = 'gg-approve-operation';
    const approveReason = screen.approveReason(approveButton);
    approveReasonSync = approveReason.update;
    updateMismatch();
    riskSync();
    reviewBodyFeedback = ['pr.review-edit', 'pr.review-file-comment', 'pr.merge'].includes(req.type) || closeCommentType ? h('p', { class: 'flash flash-warn mb-3', role: 'alert', hidden: !blankReviewBody(), text: req.type === 'pr.merge' ? "Enter a commit message, or use GitHub's default title, before saving or approving." : closeCommentType ? `Enter a comment, or untick Comment to ${req.type.endsWith('.reopen') ? 'reopen' : 'close'} without one, before saving or approving.` : req.type === 'pr.review-file-comment' ? 'A public file comment needs a nonempty body before saving or approving.' : 'A submitted review summary cannot be blank. Enter a nonempty summary before saving or approving.' }) : null;
    statusText = h('span', { class: 'f6 color-fg-muted', role: 'status', tabindex: '-1', text: reviewStatus() });
    const setReject = (open) => {
      rejectOpen = open; rejectForm.hidden = !open; rejectToggle.setAttribute('aria-expanded', String(open));
      // What the push would allow later is no part of a rejection.
      if (pushApproval) pushApproval.element.hidden = open;
      if (open) { cancelOpen = false; cancelForm.hidden = true; cancelToggle.setAttribute('aria-expanded', 'false'); rejectReason.focus(); }
    };
    const { form: rejectForm, reason: rejectReason } = createRejectForm({ h, value: rejectDraft, open: rejectOpen, disabled: busy, onInput: (text) => { if (!busy && !readOnly()) rejectDraft = text; },
      onReject: (text) => { if (!busy && !readOnly()) action('reject', { reason: text }); }, onClose: () => { setReject(false); rejectToggle.focus(); } });
    if (pushApproval) pushApproval.element.hidden = rejectOpen;
    refreshButton = h('button', { type: 'button', class: 'btn btn-invisible', title: 'Read the current state from GitHub again', disabled: ro || busy || dirty || releaseSelectionDirty(), onclick: () => action('refresh', {}) }, shortLabel(h, 'Refresh', ' GitHub state'));
    // Cancelling withdraws the request without a rejection: a recovery step can then be prepared again.
    const cancelConfirm = h('button', { type: 'button', class: 'btn', id: 'gg-cancel-request', disabled: busy, onclick: () => action('cancel', {}) }, 'Cancel request');
    const cancelForm = h('div', { class: 'gg-decision-form', hidden: !cancelOpen, 'data-cancel-request': '' },
      h('p', { class: 'f6 color-fg-muted mb-2', text: 'Withdraws this request without approving or rejecting it. The agent sees it as cancelled, as if it had cancelled it itself; a cancelled recovery step can be inspected and prepared again.' }),
      cancelConfirm);
    const cancelToggle = h('button', { type: 'button', class: 'btn btn-invisible', disabled: busy, 'aria-expanded': String(cancelOpen), onclick: () => { cancelOpen = !cancelOpen; cancelForm.hidden = !cancelOpen; cancelToggle.setAttribute('aria-expanded', String(cancelOpen)); if (cancelOpen) { setReject(false); cancelConfirm.focus(); } } }, shortLabel(h, 'Cancel', ' request', '…'));
    const rejectToggle = h('button', { type: 'button', class: screen.rejectClass, disabled: busy, 'aria-expanded': String(rejectOpen), onclick: () => setReject(!rejectOpen) }, 'Reject…');
    saveButton.hidden = !dirty;
    const decisions = ro ? null : h('section', { class: 'gg-decision', 'aria-label': 'Review decision' },
      reviewBodyFeedback, ...spec.fields.filter((f) => req.type === 'repo.delete' && f.key === 'confirm').map(field), pushApproval?.element, rejectForm, cancelForm,
      h('div', { class: 'gg-decision-row' },
        h('div', { class: 'gg-decision-secondary' }, rejectToggle, refreshButton, cancelToggle),
        h('div', { class: 'gg-decision-primary' }, statusText, approveReason.element, saveButton, approveButton)),
      screen.decisionHelp());
    const templatePanel = templateEditor({ h, req, api, renderMarkdown, answers: templateAnswers, readOnly: ro, busy, dirty,
      onChange: (answers, rendered) => { templateAnswers = answers; if (rendered !== undefined) { draft.body = rendered; const body = document.getElementById('op-body'); if (body) body.value = rendered; } edited(); },
      onSelect: (selection) => { if (dirty) { message = 'Save changes before selecting a template.'; render(); return; } action('template', { ...selection, saved: clone(op().draft) }); },
    });
    const isProjectItem = req.type.startsWith('project.item-');
    const isIssueProjects = ['issue.create', 'issue.edit'].includes(req.type);
    const isMerge = req.type === 'pr.merge';
    // A pending review request that already ran shows its summary in its panel; the dead editor is left out.
    const primary = spec.fields.filter(primaryField).filter((f) => !(ro && req.status !== 'pending' && ['pr.review-start', 'pr.review-submit', 'pr.review-discard'].includes(req.type) && f.key === 'body'));
    // GitHub's own sidebar sections for people, labels and milestone; they mark what the request adds and removes.
    const pickers = metadataPickers(req, draft, { h, icon, nameNodes, revealHidden, labelEl, avatar, updateMenuItems, closeMenus, current, meta: () => (meta && !meta.error ? meta : null), readOnly: ro || busy, onChange: edited });
    metadataUpdates.push(pickers.refresh);
    const sidebar = spec.fields.filter(sidebarField);
    // Projects: the issue sidebar picker, or the item card for project.item-* requests. Both edit the draft.
    projectPickerRef = isIssueProjects ? projectsPicker(req, { h }, draft, { readOnly: ro || busy, onChange: edited }) : null;
    if (projectPickerRef && projectMetaState) projectPickerRef.setMeta(projectMetaState);
    const projectItemHost = h('div');
    const buildProjectItem = () => projectItemPanel(req, { h, revealHidden, link }, draft, { readOnly: ro || busy, onChange: edited, rerender: () => projectItemHost.replaceChildren(buildProjectItem()) });
    if (isProjectItem) projectItemHost.replaceChildren(buildProjectItem());
    const commentEditor = req.type === 'pr.review-start' && !ro ? privateReviewCommentsEditor({ draft, disabled: ro || busy || !before.pendingReview?.proposed, onChange: (raw) => { draft.comments = raw; edited(); } }) : null;
    const result = req.status === 'done' ? h('div', { class: 'flash flash-success mb-3' }, icon('check', 'mr-2'), 'Completed. ', link(req.result?.url, 'View on GitHub'), req.result?.edited ? ' · Executed with your edits' : '') : req.status === 'approved' ? h('div', { class: 'flash mb-3', role: 'status', text: 'Executing the approved operation…' }) : req.error || req.rejectReason ? h('div', { class: 'flash flash-error mb-3' }, h('strong', { text: req.status === 'rejected' ? 'Rejected' : 'Execution failed' }), h('pre', { class: 'gg-pre mt-2' }, revealHidden(req.error ?? req.rejectReason)), ['pr.review-start', 'pr.review-file-comment', 'discussion.create', 'discussion.edit', 'discussion.comment'].includes(req.type) && req.result?.url ? h('p', { class: 'mt-2 mb-0' }, link(req.result.url, req.type === 'pr.review-start' ? 'Inspect known private review on GitHub' : req.type.startsWith('discussion.') ? 'Inspect known discussion result on GitHub' : 'Inspect known file comment on GitHub')) : null) : req.status === 'cancelled' ? h('div', { class: 'flash flash-warn mb-3', text: cancelledText(req) }) : null;
    outcomeBox(result);
    // A single pending step only repeats the heading; the plan matters once there are several steps or a result.
    const steps = op().steps?.length && (op().steps.length > 1 || req.status !== 'pending') ? box('Execution plan', h('ol', { class: 'list-style-none gg-execution-steps' }, op().steps.map((step, i) => h('li', { class: `gg-execution-step is-${step.status}` }, icon(step.status === 'done' ? 'check-circle' : step.status === 'failed' ? 'x-circle' : step.status === 'running' ? 'sync' : 'dot-fill', 'octicon-muted'), h('div', null, h('span', null, revealHidden(op().displayLabels?.[i] ?? step.label)), h('span', { class: 'Label ml-2', text: step.status === 'waiting' ? req.status === 'pending' ? 'not started' : req.status === 'approved' ? 'waiting' : 'not run' : step.status }), step.url ? h('div', { class: 'f6 mt-1' }, link(step.url, step.url)) : null, step.error ? h('pre', { class: 'gg-pre color-fg-danger mt-1' }, revealHidden(step.error)) : null))))) : null;
    const assets = deleteState ? releaseDeletePanel(req, deleteState, { h, revealHidden, changed: edited, disabled: ro || busy || req.preparing }) : uploadState ? releaseUploadPanel(req, uploadState, { h, revealHidden, textComparison: (a, b, label) => textDiff(a, b, textDiffParts(), label), changed: edited, disabled: ro || busy || req.preparing, download: downloadAsset, isCurrent: () => !disposed && req.status === 'pending' }) : op().assets?.length ? box('Release assets', ...op().assets.map((a, i) => h('div', { class: 'gg-asset' }, icon('file-zip', 'octicon-muted mr-2'), h('div', { class: 'flex-auto min-width-0' }, h('strong', null, revealHidden(a.name)), h('div', { class: 'f6 color-fg-muted', text: `${a.size.toLocaleString()} bytes` }), h('code', { class: 'gg-hash', text: `SHA-256 ${a.sha256}` })), h('button', { type: 'button', class: 'btn btn-sm', onclick: () => downloadAsset(i) }, 'Download')))) : null;
    const details = h('details', { class: 'Box mb-3' }, h('summary', { class: 'Box-header', text: 'Agent request and audit history' }), h('div', { class: 'Box-body' }, h('p', { class: 'f6 color-fg-muted', text: 'Command and directory are unverified agent context.' }), h('pre', { class: 'gg-pre' }, revealHidden(shellQuote(req.agent?.argv))), h('p', { class: 'f6 gg-mono mt-2' }, nameNodes(req.agent?.cwd ?? '')), h('p', { class: 'f6 color-fg-muted', text: `Request ${id}` }),
      fork || req.type === 'repo.sync' ? h('p', { class: 'f6 color-fg-muted', 'data-saved-destination': '' }, `Saved destination: ${markedText(reviewedRepo)}. `, fork ? `Saved source: ${markedText(fork.source)}. ` : null, `Original repository (provenance): ${req.repo}`) : null,
      h('details', null, h('summary', { text: 'Original request' }), h('pre', { class: 'gg-pre mt-2', 'data-original-request': '' }, revealHidden(JSON.stringify(op().original, null, 2)))), h('ul', { class: 'list-style-none mt-3' }, req.log.map((e) => h('li', { class: 'f6 mb-2' }, timeEl(e.at), ' · ', h('span', null, revealHidden(e.msg)))))));
    const changedFiles = parsedDiff(), risky = [...unseenPushChanges(req, changedFiles), ...riskyFiles(changedFiles)];
    // Everything named or quoted on this page: request text, commits, GitHub context and related items.
    // Objects choose per key (titles and refs as names, bodies as bodies); names: holds bare names.
    const order = before.subIssueOrder;
    const shownContext = [before.reaction, before.reviews, before.repoSync?.comparison?.commitDetails, before.child, before.subIssue?.display?.children, before.dependency?.blocker, before.dependency?.display?.blocked_by, {
      names: [before.issue?.title, before.project?.project?.title, before.project?.field?.name, before.base,
        (before.project?.add ?? []).map((e) => e?.project?.title), (before.project?.remove ?? []).map((e) => [e?.title, e?.project?.title]),
        (before.pulls ?? []).map((p) => [p?.pr?.title, p?.pr?.head?.ref, p?.pr?.base?.ref]), (before.branches ?? []).map((b) => [b?.head, b?.base, b?.title]),
        order ? [order.child?.title, order.anchor?.title, (order.before ?? []).map((i) => i?.title), (order.after ?? []).map((i) => i?.title)] : []] }];
    if (hasHiddenDeep([draft, { target: op().target }, before.tag, req.commits, req.removedCommits, req.incoming?.commits, remote(), shownContext])) risky.unshift('request text or commit messages contain hidden Unicode characters');
    const labels = h('div', { class: 'mt-2 d-flex flex-wrap' });
    const updateLabels = () => labels.replaceChildren(...(remote().labels ?? []).map((name) => labelEl(name, meta?.labels?.find((l) => l.name === name)?.color)));
    updateLabels(); metadataUpdates.push(updateLabels);
    const warnings = h('div');
    const updateWarnings = () => warnings.replaceChildren(...(meta?.warnings?.length ? [box('Metadata', ...meta.warnings.map((text) => h('p', { class: 'f6 color-fg-muted', text })))] : []));
    updateWarnings(); metadataUpdates.push(updateWarnings);
    const currentText = remote().body ?? remote().description;
    const context = !formGroup() && !panelBacked() && !deleteState && !uploadState && !req.type.startsWith('project.item-') && req.type !== 'release.delete-asset' && Object.keys(remote()).length ? h('section', { class: 'Box mb-3 gg-target', 'aria-label': 'Current on GitHub' },
      h('div', { class: 'gg-target-head' },
        h('span', { class: 'gg-target-caption', text: ro ? 'On GitHub when reviewed' : 'Current on GitHub' }),
        remote().html_url ? h('span', { class: 'f6' }, link(remote().html_url, 'Open current item on GitHub')) : null),
      subject ? h('h2', { class: 'gg-target-title' }, nameNodes(subject, { free: true }), spec.target === 'number' && /^\d+$/.test(op().target) && !req.type.startsWith('comment.') ? h('span', { class: 'color-fg-muted text-normal', text: ` #${op().target}` }) : null) : null,
      labels,
      before.pr ? h('p', { class: 'f6 color-fg-muted mt-2 mb-0' }, nameNodes(before.pr.head.ref), ' → ', nameNodes(before.pr.base.ref), ' · head ', screen.shortCommit(before.pr.head.sha), ` · ${mergeabilityText(before.pr.mergeable_state)}`) : null,
      currentText ? h('details', { class: 'gg-target-body', 'data-review-disclosure': 'current-text', open: !subject },
        h('summary', { class: 'f6 color-fg-muted', text: subject ? 'Current description' : req.type === 'comment.delete' ? 'Comment to delete' : 'Current text' }),
        // Who wrote the comment and when. A deleted comment's text appears only here (the changes row refers to it).
        ['comment.edit', 'comment.delete'].includes(req.type) && (remote().user?.login || remote().created_at) ? h('p', { class: 'f6 color-fg-muted mt-2 mb-0', 'data-comment-byline': '' },
          remote().user?.login ? revealHidden(remote().user.login) : 'Unknown author', remote().created_at ? [' commented ', screen.timeAgo(remote().created_at)] : null) : null,
        h('pre', { class: 'gg-pre gg-value-preview mt-2' }, revealText(currentText))) : null) : null;
    actionMessage = conflict && !readOnly() ? conflictBox() : message ? h('div', { class: 'flash mb-3', role: 'alert', tabindex: '-1', text: message }) : null;
    if (!result) outcomeBox(actionMessage);
    if (req.type === 'repo.create') {
      repoCreateContext = repoCreateForm(req, { h, link }, draft, { readOnly: ro || busy, onChange: edited });
      const actions = ro ? null : h('section', { class: 'gg-repo-create-actions', 'aria-label': 'Review decision' },
        h('div', { class: 'gg-repo-create-buttons' }, h('div', { class: 'gg-repo-create-secondary' }, saveButton, refreshButton, rejectToggle), h('div', { class: 'gg-decision-primary' }, approveReason.element, approveButton)),
        h('p', { class: 'f6 color-fg-muted mt-2 mb-0' }, statusText, ' Create repository approves the saved request for the agent. Nothing is created until you choose it.'),
        rejectForm);
      app.replaceChildren(h('div', { class: 'gg-page gg-repo-create-page' }, result, unknownEarlierNotice(req, h), automaticApprovalBanner(req, h), recoveryProvenance(req, h), recoveryPanel(req),
        actionMessage, stateChangesPanel(viewedChanges, { h, revealHidden }),
        problemsOf(req).length ? h('div', { class: 'flash flash-error mb-3', role: 'alert' }, problemsOf(req).join('; ')) : null,
        risky.length ? lookCloselyBanner(risky, { lead: 'Look closely:' }) : null,
        h('div', { class: 'gg-page-heading-compact mb-2' }, screen.statusLine(req, st), identityHost), noticeHost, mismatchHost,
        repoCreateContext.element, actions, details));
      restoreDisclosures(app);
      return;
    }
    repoCreateContext = null;
    pushApproval?.setLocked(busy);
    // Order: what changes, the item it changes, the operation's own review panel, then the editors.
    const form = primary.length ? h('section', { class: `gg-form${formGroup() ? ' Box p-3 mb-3' : ''}`, 'aria-label': ro ? 'Reviewed details' : 'Edit request' }, ...primary.map(field)) : null;
    // What a destructive request acts on is stated above; changing it sits behind "Change target" (rule 6).
    const targetKeys = targetFieldKeys(req.type), optionFields = sidebar.filter((f) => !targetKeys.includes(f.key)), targetFields = sidebar.filter((f) => targetKeys.includes(f.key));
    const sideItems = [pickers.elements.length ? h('div', { class: 'gg-meta-sections' }, pickers.elements) : null, optionFields.length ? box('Options', ...optionFields.map(field)) : null,
      targetFields.length && !ro ? h('details', { class: 'Box mb-3 gg-change-target', 'data-change-target': '' }, h('summary', { class: 'Box-header f6', text: 'Change target' }), h('div', { class: 'Box-body' }, ...targetFields.map(field))) : null,
      projectPickerRef ? box('Projects', projectPickerRef.element) : null,
      warnings,
      before.reviews?.length ? box('Reviews', ...before.reviews.map((r) => h('div', { class: 'f6 mb-2' }, h('strong', { text: { APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested', COMMENTED: 'Commented', DISMISSED: 'Dismissed', PENDING: 'Pending' }[r.state] ?? r.state }), r.body ? h('pre', { class: 'gg-pre mt-1' }, revealHidden(r.body)) : null))) : null].filter(Boolean);
    // What completed comes right after the outcome: on a page that already ran (issues, pull requests,
    // pushes) and on a review start that failed part-way.
    const stepsFirst = (req.status === 'failed' && req.type === 'pr.review-start')
      || (ro && /^(issue|comment|pr|stack|git|tag|branch)\./.test(req.type) && !/^pr\.(review|thread|file)/.test(req.type) && !['issue.transfer', 'issue.develop'].includes(req.type));
    app.replaceChildren(h('div', { class: 'gg-page' }, heading, noticeHost, mismatchHost, result, stepsFirst ? steps : null, pendingStartOutcome(req, { h }), unknownEarlierNotice(req, h), automaticApprovalBanner(req, h), recoveryProvenance(req, h), recoveryPanel(req),
      actionMessage,
      ro ? null : stateChangesPanel(viewedChanges, { h, revealHidden }),
      problemsOf(req).length ? h('div', { class: 'flash flash-error mb-3' }, revealHidden(problemsOf(req).join('; '))) : null,
      risky.length ? lookCloselyBanner(risky, { lead: 'Look closely:' }) : null,
      h('div', { class: 'gg-layout' }, h('div', { class: 'gg-main' }, changesBox, context, req.type === 'pr.update-branch' ? incomingBasePanel(req) : null,
      collaborationPanel(req, { h, revealHidden }), publicationPanel(), removedCommitsPanel(req), lfsPanel(req), unreviewedPanel(), stackPanel(), pullReviewContext, inlineReviewPanel(req, { h, revealHidden, link }),
      reviewThreadPanel(req, { h, revealHidden }), reactionPanel(req, { h, revealHidden }), subIssueOrderPanel(req, { h, revealHidden }), nativeStackPanel(req, { h, revealHidden }), lifecycleContext, pendingContext, fileReviewContext, fileViewedContext, actionContext, releaseNotesContext, releaseAssetContext, branchRenameContext, issueDuplicateContext, commentPinContext, lastCommentContext, repoEditContext, variableContext, secretDeleteContext, repoAdminContext, reviewCommentReactionContext,
      before.target_sha ? box('Release target', h('p', { class: 'mb-1' }, 'Pinned commit: ', h('span', { title: before.target_sha }, link(`https://github.com/${req.repo}/commit/${before.target_sha}`, h('code', { text: shortSha(before.target_sha) })))), ro ? null : h('p', { class: 'f6 color-fg-muted mb-0' }, before.tag ? 'The existing tag must still match this commit.' : ['Creates tag ', nameNodes(draft.tag ?? op().target), ' at this commit when the release is published.', req.type === 'release.edit' ? ' The previous Git tag is kept.' : ''])) : null,
      before.child ? box('Issue relationship', h('p', { class: 'mb-1' }, link(before.child.html_url, [`#${before.child.number}: `, nameNodes(before.child.title, { free: true })])), h('p', { class: 'f6 color-fg-muted mb-0' }, 'Current sub-issues: ', !before.subIssue?.display ? 'Refresh to load' : before.subIssue.display.children.length ? before.subIssue.display.children.map((c, i) => [i ? ', ' : '', `#${c.number} `, nameNodes(c.title, { free: true })]) : 'None'), before.subIssue?.childParent ? h('p', { class: 'f6 color-fg-attention mb-0' }, 'This issue is currently a sub-issue of ', link(before.subIssue.childParent.html_url, `${/^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(before.subIssue.childParent.html_url)?.[1] ?? ''}#${before.subIssue.childParent.number}`), '. GitHub refuses the add until it is removed there.') : null) : null,
      before.dependency ? box('Blocking issue', h('p', { class: 'mb-1' }, link(before.dependency.blocker.html_url, [`#${before.dependency.blocker.number}: `, nameNodes(before.dependency.blocker.title, { free: true })]), h('span', { class: 'color-fg-muted', text: ` (${before.dependency.blocker.state})` })), h('p', { class: 'f6 color-fg-muted mb-0', text: req.type === 'issue.block-remove' ? `#${op().target} is no longer blocked by it.` : `#${op().target} shows as blocked until this issue is closed.` })) : null,
      repoForkContext, repoSyncContext, labelPreviewContext,
      milestoneReviewContext,
      templatePanel, form,
        isMerge && !req.commits?.length && !req.diff ? h('p', { class: 'flash mb-3', role: 'note', 'data-merge-unloaded': '', text: 'The commits and changes of this pull request are not loaded. Refresh GitHub state to see what is merged.' }) : null,
        isMerge ? box(ro ? 'Reviewed merge commit' : 'Merge commit', mergeCommitEditor(req, { h, revealHidden }, draft, { readOnly: ro || busy, onChange: edited }).element) : null, projectItemHost, commentEditor, assets, stepsFirst ? null : steps, contextLoader(req)),
        h('aside', { class: 'gg-sidebar gg-operation-sidebar' }, sideItems)),
      req.diff || req.commits.length ? comparisonView(req) : null, details, decisions));
    restoreDisclosures(app);
  }
  async function poll() {
    const generation = actionGeneration;
    try {
      const next = await api('GET', path()); if (disposed) return;
      if (busy || generation !== actionGeneration) return;
      setHeaderStatus('');
      if (next.status !== req.status || (!dirty && (next.updatedAt !== req.updatedAt || next.preparing !== req.preparing || next.log?.length !== req.log?.length || JSON.stringify(next.operationPreparation) !== JSON.stringify(req.operationPreparation)) && !busy)) { conflict = null; const terminal = next.status !== 'pending', ended = next.status !== req.status; if (next.status === 'done') metaCache.delete(next.repo); else if (!terminal && next.operation.revision !== op().revision) rereadAccount(); if (!next.preparing && next.operation.revision !== settledOp.revision) viewedChanges = stateChanges(settledOp.snapshot, next.operation.snapshot); req = next; if (!next.preparing) settledOp = next.operation; if (!dirty || terminal) { draft = clone(op().draft); templateAnswers = clone(req.template?.answers ?? {}); dirty = false; } if (terminal) { rejectDraft = ''; rejectOpen = false; cancelOpen = false; } keepFocus(app, render); if (terminal && ended) showOutcome(app); }
      else if (renderedStaleReview !== staleOperationReview(id)) keepFocus(app, render);
    } catch (e) { if (!disposed) setHeaderStatus(offlineText(e), true); }
    finally { if (!disposed) timer = setTimeout(poll, POLL_MS); }
  }
  render();
  if (['issue.create', 'issue.edit'].includes(req.type)) projectMetaFor(req.repo).then((m) => { if (disposed) return; projectMetaState = m; projectPickerRef?.setMeta(m); });
  rereadAccount();
  (req.type === 'repo.create' ? Promise.resolve(null) : repoMeta(req.repo)).then((m) => {
    if (disposed) return;
    meta = m;
    renderViewer(meta?.viewer);
    for (const update of metadataUpdates) update();
  });
  timer = setTimeout(poll, POLL_MS);
  return {
    hasUnsavedChanges() { return ((dirty || !!rejectDraft.trim() || deleteDirty() || uploadDirty() || releaseSelectionDirty()) && !releaseReplacementSaved) && !readOnly(); },
    suspendSession() { recoveryPanel.suspend(); },
    restoreSession() { if (disposed) return false; recoveryPanel.resume(); setHeaderStatus(''); render(); rereadAccount(); return true; },
    dispose() { disposed = true; recoveryPanel.dispose(); saveFocus?.stop(); saveFocus = null; rejectDraft = ''; clearTimeout(timer); },
  };
}

document.querySelector('[data-skip-decision]')?.addEventListener('click', (e) => { e.preventDefault(); focusDecision(); });
document.querySelector('.gg-skip')?.addEventListener('click', (e) => { e.preventDefault(); const main = document.getElementById('app'); main.focus(); main.scrollIntoView(); });
route();

/**
 * Issue type and issue field rows. Values come from the reviewed snapshot, which resolves names to the
 * organization's spelling; an unsaved draft change is shown as typed until saving reloads the snapshot.
 */
function issueMetadataChanges(before, draft, saved) {
  const rows = [];
  const unsaved = (key) => JSON.stringify(draft[key]) !== JSON.stringify(saved[key]);
  const pending = 'Save changes to load the selected value';
  if (draft.type !== undefined) rows.push(['Issue type', before.issue?.type ?? null, unsaved('type') ? pending : before.issueType?.name ?? draft.type]);
  if (draft['remove-type']) rows.push(['Issue type', before.issue?.type ?? null, null]);
  if (unsaved('field') || unsaved('clear-field')) {
    if (draft.field?.length) rows.push(['Set issue fields', null, pending]);
    if (draft['clear-field']?.length) rows.push(['Clear issue fields', null, pending]);
    return rows;
  }
  const currentOf = (id) => before.issue?.fields?.find((entry) => entry.id === id)?.value ?? null;
  for (const change of before.issueFields?.set ?? []) rows.push([change.name, currentOf(change.id), change.value]);
  for (const cleared of before.issueFields?.clear ?? []) rows.push([cleared.name, currentOf(cleared.id), null]);
  return rows;
}
