import { nameDisplay } from './names.js';
// stack.merge commit message editors, laid out like the pr.merge merge box: a commit message and an
// extended description for each layer that lands its own merge commit (only the top PR of a GitHub
// stack). The draft's messages JSON stays the stored form; a layer without an entry keeps GitHub's
// default merge commit message.
export const DEFAULT_MESSAGE_NOTE = "Leave both blank to use GitHub's default merge commit message.";
export const BLANK_TITLE_NOTE = "Enter a commit message, or clear the extended description to use GitHub's default message.";

/** The draft's merge message entries, or null when the stored JSON is not a list. */
export function stackMergeMessages(draft) {
  if (draft.messages === undefined) return [];
  try { const value = JSON.parse(draft.messages); return Array.isArray(value) ? value : null; } catch { return null; }
}

/** PR numbers whose layer lands its own merge commit: every layer, or only the top of a GitHub stack. */
export function stackMergeCommitPulls(snapshot) {
  const pulls = (snapshot?.pulls ?? []).map((p) => p.pr?.number);
  return snapshot?.native ? pulls.slice(-1) : pulls;
}

/** An entry has a description but no commit message, which GitHub cannot take. */
export function blankStackMergeTitle(req, draft) {
  if (req.type !== 'stack.merge') return false;
  return (stackMergeMessages(draft) ?? []).some((m) => typeof m?.subject !== 'string' || !m.subject.trim());
}

/** The text of each merge commit. GitHub's default message holds the pull request's title, or by setting its description. */
export function stackMergeTexts(req, draft) {
  const messages = stackMergeMessages(draft) ?? [], snapshot = req.operation?.snapshot ?? {}, own = stackMergeCommitPulls(snapshot);
  return (snapshot.pulls ?? []).filter((p) => own.includes(p.pr?.number)).map(({ pr }) => {
    const entry = messages.find((m) => m?.pull === pr.number);
    return entry ? `${entry.subject ?? ''}\n\n${entry.body ?? ''}` : pr.title ?? '';
  });
}

/** Rows for the change summary: what each merge commit lands with. */
export function stackMergeChanges(req, draft, removed) {
  if (req.type !== 'stack.merge') return [];
  const messages = stackMergeMessages(draft), snapshot = req.operation?.snapshot ?? {};
  if (!messages) return [['Merge commit messages', null, 'Not readable: correct the list under Options']];
  // One row per pull request, bottom first: what merges where, and with which commit message.
  const own = stackMergeCommitPulls(snapshot), pulls = snapshot.pulls ?? [], top = pulls[pulls.length - 1]?.pr?.number;
  const rows = [];
  for (const { pr } of pulls) {
    const entry = messages.find((m) => m?.pull === pr.number);
    const how = !own.includes(pr.number) ? `with the merge commit of #${top}` : entry ? `merge commit "${entry.subject}"` : 'a merge commit with GitHub\u2019s default message';
    rows.push([`#${pr.number} ${pr.title ?? ''}`.trim(), pr.merged ? 'Merged' : 'Open', `Merged into ${snapshot.base ?? 'the base branch'} at ${String(pr.head?.sha ?? '').slice(0, 7)}, ${how}`]);
    if (entry?.body) rows.push([`Extended description (#${pr.number})`, null, entry.body]);
  }
  // The repository deletes head branches of merged pull requests: each merge also removes its branch.
  // Not verified for an ordered or native stack merge, so worded as an expectation.
  const effect = snapshot.deleteBranchOnMerge === true ? removed('Deleted after the merge, as expected from the repository setting')
    : snapshot.deleteBranchOnMerge === null ? 'Not known: GitHub did not report the repository setting, and may delete this branch after the merge' : null;
  if (effect) {
    for (const { pr } of pulls) if (pr.head?.ref) rows.push([`Branch ${pr.head.ref}`, `At ${String(pr.head.sha ?? '').slice(0, 7)}`, effect]);
  }
  return rows;
}

const normalized = (entries) => JSON.stringify((entries ?? []).map((m) => [m?.pull, m?.subject, m?.body ?? '']));

/** Writes the entries, reusing the saved or original text when they match it, so undoing an edit is not a change. */
function writeMessages(draft, sources, entries) {
  for (const source of sources) {
    const before = stackMergeMessages(source);
    if (!before || normalized(before) !== normalized(entries)) continue;
    if (Object.hasOwn(source, 'messages')) draft.messages = source.messages; else delete draft.messages;
    return;
  }
  draft.messages = JSON.stringify(entries);
}

/** The commit message editor for one stack layer's merge commit. */
// `defaultNote`: print the "leave both blank" sentence; a page with several editors prints it once.
export function stackMergeCommitEditor(req, { h }, draft, pull, { readOnly = false, onChange = () => {}, defaultNote = true } = {}) {
  const original = req.operation?.original ?? {}, saved = req.operation?.draft ?? {};
  const entryOf = (source) => (stackMergeMessages(source) ?? []).find((m) => m?.pull === pull);
  const initial = entryOf(draft);
  const id = `op-stack-message-${pull}`;
  const revealed = (text) => { const parts = nameDisplay(h).revealText(text); return parts.length === 1 && typeof parts[0] === 'string' ? null : parts; };
  const warning = () => h('p', { class: 'f6 color-fg-attention mt-1 mb-0', hidden: true });
  const edited = () => h('span', { class: 'Label Label--attention ml-2', hidden: true, text: 'Edited by you' });
  const save = () => {
    if (readOnly) return;
    const entries = (stackMergeMessages(draft) ?? []).filter((m) => m?.pull !== pull);
    // A title of only spaces with no description is left blank: GitHub's default message.
    if (title.value.trim() || description.value) {
      const at = entries.findIndex((m) => m?.pull > pull);
      const entry = { pull, subject: title.value, body: description.value };
      entries.splice(at < 0 ? entries.length : at, 0, entry);
    }
    writeMessages(draft, [saved, original, {}], entries);
    refresh(); onChange();
  };
  const title = h('input', { id: `${id}-subject`, type: 'text', class: 'form-control width-full', readOnly, value: initial?.subject ?? '',
    placeholder: "GitHub's default merge commit message", 'aria-describedby': `${id}-note`, oninput: save });
  const description = h('textarea', { id: `${id}-body`, class: 'form-control width-full', rows: '6', readOnly, placeholder: 'Add an optional extended description…', oninput: save });
  description.value = initial?.body ?? '';
  const labels = { subject: edited(), body: edited() };
  const warnings = { subject: warning(), body: warning() };
  const note = h('p', { id: `${id}-note`, class: 'f6 color-fg-muted mt-1 mb-0' });
  const useDefault = h('button', { type: 'button', class: 'btn-link f6 mt-1', hidden: true, onclick: () => { if (readOnly) return; title.value = ''; description.value = ''; save(); } }, "Use GitHub's default message");
  function refresh() {
    const entry = entryOf(draft), was = entryOf(original);
    const blank = Boolean(entry) && (typeof entry.subject !== 'string' || !entry.subject.trim());
    note.textContent = blank ? BLANK_TITLE_NOTE : entry || !defaultNote ? '' : DEFAULT_MESSAGE_NOTE;
    note.hidden = !note.textContent;
    note.classList.toggle('color-fg-attention', blank);
    note.classList.toggle('color-fg-muted', !blank);
    labels.subject.hidden = (entry?.subject ?? '') === (was?.subject ?? '');
    labels.body.hidden = (entry?.body ?? '') === (was?.body ?? '');
    for (const [key, el] of Object.entries(warnings)) {
      const parts = revealed(key === 'subject' ? title.value : description.value);
      el.hidden = !parts;
      el.replaceChildren(...(parts ? [`${key === 'subject' ? 'Commit message' : 'Extended description'} contains hidden characters: `, ...parts] : []));
    }
    useDefault.hidden = readOnly || !entry;
  }
  refresh();
  return h('div', { class: 'mt-2', 'data-stack-merge-message': String(pull) },
    h('div', { class: 'gg-operation-field' }, h('div', { class: 'gg-operation-field-label' }, h('label', { for: title.id, text: 'Commit message' }), labels.subject), title, warnings.subject, note, useDefault),
    h('div', { class: 'gg-operation-field' }, h('div', { class: 'gg-operation-field-label' }, h('label', { for: description.id, text: 'Extended description' }), labels.body), description, warnings.body));
}
