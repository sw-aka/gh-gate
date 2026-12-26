// Display helpers for agent- or GitHub-controlled names (branches, tags, refs, labels, milestones,
// templates, commit subjects, titles, file paths). Plain ES module, no build step. Everything is
// inserted as text through the caller's h(); nothing here builds HTML strings.

// Characters that cannot be seen, or that look like something else: code can read differently from how
// it runs. The three constants are the same as in src/shared/hidden-text.ts, which says what they hold.
const HIDDEN_CLASS = '\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F-\\x9F\\u2028\\u2029\\u2800\\p{Cf}\\p{Default_Ignorable_Code_Point}\\u00A0\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000\\u{13441}\\u{13442}\\u{16FE4}\\u{1D159}\\p{Noncharacter_Code_Point}\\p{Cs}';
export const HIDDEN_NAME_PATTERN = `[${HIDDEN_CLASS}\\t\\n\\r]`;
export const HIDDEN_TEXT_PATTERN = `(?![\\uFE0E\\uFE0F])[${HIDDEN_CLASS}]|(?<!\\p{Extended_Pictographic})[\\uFE0E\\uFE0F](?!\\u20E3)|\\r(?!\\n)`;
// HIDDEN_RE is for text and code, where tabs and line ends are ordinary; NAME_HIDDEN_RE for names.
export const HIDDEN_RE = new RegExp(HIDDEN_TEXT_PATTERN, 'u');
const HIDDEN_SPLIT_RE = new RegExp(`(${HIDDEN_TEXT_PATTERN})`, 'u');
// For text that can name something: also the character that only gives an emoji its color, because two names can
// differ in it alone. Tabs and line ends stay as they are.
const NAMING_PATTERN = `[${HIDDEN_CLASS}]|\\r(?!\\n)`;
const NAMING_RE = new RegExp(NAMING_PATTERN, 'u'), NAMING_SPLIT_RE = new RegExp(`(${NAMING_PATTERN})`, 'u');
export const NAME_HIDDEN_RE = new RegExp(HIDDEN_NAME_PATTERN, 'u');
const NAME_SPLIT_RE = new RegExp(`(${HIDDEN_NAME_PATTERN})`, 'u');

// Blocks of right-to-left scripts (Hebrew, Arabic, Syriac, Thaana, NKo, Samaritan, Mandaic, their
// presentation forms, and the historic and Adlam blocks of the supplementary planes). Their
// letters are not control characters, but they reorder neutral text next to them, so a rename of
// one Hebrew name to another can read as if the arrow pointed the other way. Some combining marks
// in these blocks are not strongly right-to-left; flagging them too errs on the safe side.
const RTL_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFE\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

export const DECOMPOSED_NOTE = 'name uses decomposed Unicode; it may look identical to another file';
export const RTL_NOTE = 'contains right-to-left text';

export function prHeadRef(req) {
  return req.headRepo ? `${req.headRepo}:${req.head}` : req.head;
}

/** True when the name has hidden characters (see NAME_HIDDEN_RE). */
export const hasHiddenText = (text) => NAME_HIDDEN_RE.test(String(text ?? ''));
// Object keys whose values are names (titles, refs, labels, people, paths, project and field
// names): their strings are tested with the name class, which also flags tab, line feed and
// carriage return. Every other key (bodies, descriptions, patches) uses the body class.
const NAME_KEYS = new Set(['title', 'name', 'ref', 'head', 'base', 'label', 'labels', 'add-label', 'remove-label', 'milestone', 'tag', 'tag_name', 'target',
  'login', 'subject', 'author', 'path', 'filename', 'previous_filename', 'new-name', 'project', 'projects', 'add-project', 'remove-project', 'type', 'clear-field', 'projectTitle',
  'field', 'default-branch', 'default_branch', 'notes-start-tag', 'category', 'workflow', 'source', 'destination', 'owner', 'env', 'template', 'add-topic', 'remove-topic', 'topics', 'add-reviewer', 'remove-reviewer', 'cache', 'refs', 'single-select', 'iteration', 'reviewers', 'assignee', 'assignees', 'add-assignee', 'remove-assignee', 'branch', 'names']);
/**
 * True when any string in value (itself, array items, object keys and values) has hidden
 * characters. Each string is tested on its own: JSON.stringify would escape C0 controls such as
 * ESC or a lone CR to plain ASCII, and joining strings could pair a trailing CR with a newline.
 * Strings under a NAME_KEYS key (or anywhere when name is true) use the name class; arrays keep
 * their key's mode and nested objects choose per key. Nesting past 64 levels counts as hidden
 * (fail closed).
 */
export function hasHiddenDeep(value, depth = 0, name = false) {
  if (typeof value === 'string') return (name ? NAME_HIDDEN_RE : HIDDEN_RE).test(value);
  if (value === null || typeof value !== 'object') return false;
  if (depth > 64) return true;
  if (Array.isArray(value)) return value.some((item) => hasHiddenDeep(item, depth + 1, name));
  return Object.entries(value).some(([key, item]) => NAME_HIDDEN_RE.test(key) || hasHiddenDeep(item, depth + 1, NAME_KEYS.has(key)));
}
/** hasHiddenDeep for a list of names: every string uses the name class. */
export const hasHiddenNames = (value) => hasHiddenDeep(value, 0, true);
/** True when the name has right-to-left letters. */
export const hasRtlText = (text) => RTL_RE.test(String(text ?? ''));
/** True when the name is not in composed form (NFC), so it can look the same as its composed twin. */
export const isDecomposedText = (text) => { const s = String(text ?? ''); return s !== '' && s !== s.normalize('NFC'); };

/** A name with hidden characters written as \u{XXXX} escapes, for a title attribute. */
export const escapedName = (text) => String(text ?? '').split(NAME_SPLIT_RE).map((part, i) => (i % 2
  ? `\\u{${part.codePointAt(0).toString(16).toUpperCase()}}`
  : part)).join('');

/** The visible marker for one hidden character, as shown on the page: <U+XXXX>, or <byte XX> for a byte that is not text (see exactText in src/daemon/git.ts). */
const marker = (c) => { const hex = c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'); return /^DC[89A-F].$/.test(hex) ? `<byte ${hex.slice(2)}>` : `<U+${hex}>`; };
/** Text with hidden characters replaced by their <U+XXXX> markers, for places that take text only. */
export const markedLines = (text) => String(text ?? '').split(HIDDEN_SPLIT_RE).map((part, i) => (i % 2 ? marker(part) : part)).join('');
/**
 * How a diff shows its lines. Lines are split at the line feed, so in a file with Windows line ends each keeps its
 * carriage return. When all of them do, it is left out; when only some do, it is what changed and stays to be marked.
 * The lines of before and after count together, so a file whose line ends all change shows it on every line. The same
 * when only one of them has line ends at all, as when a file of one line without an end gets a Windows line end.
 * `sideOf` gives 'old' or 'new' for a line that is on one side only.
 * A line that a note follows ("No newline at end of file"), or that says `open`, has no line end: a carriage return
 * there is text.
 */
export function diffLineEnds(lines, textOf, isNote, sideOf) {
  let windows = false, plain = false;
  const open = new Set(lines.filter((line, i) => line.open || isNote(line) || (lines[i + 1] !== undefined && isNote(lines[i + 1])))), ended = (line) => !open.has(line);
  for (const line of lines) if (ended(line)) { if (textOf(line).endsWith('\r')) windows = true; else plain = true; }
  const without = (side) => { const own = lines.filter((line) => !isNote(line) && [side, undefined].includes(sideOf(line))); return own.length > 0 && !own.some((line) => ended(line)); };
  const mixed = windows && (plain || without('old') || without('new'));
  return { mixed, windows: windows && !mixed, ended, text: (line) => windows && !mixed && ended(line) ? textOf(line).slice(0, -1) : textOf(line) };
}
/** The same for a name, where a tab or a line end is marked too. */
export const markedText = (text) => String(text ?? '').split(NAME_SPLIT_RE).map((part, i) => (i % 2 ? marker(part) : part)).join('');

// Direction of an isolated name. Identifiers (paths, refs, branches, tags, labels, file and field
// names) are isolated left to right: with the first-strong rule (a <bdi> without dir, or FSI) a
// path such as <Hebrew>/src/main.ts would take a right-to-left direction and show its segments
// in reverse order. Free text (titles, commit subjects, author names) keeps the first-strong
// direction, so a Hebrew or Arabic sentence still reads in its own order; it is still isolated
// from the text around it.
// Left-to-right isolate, first-strong isolate and pop directional isolate: the text-only
// equivalents of <bdi dir="ltr"> and <bdi>.
const LRI = String.fromCodePoint(0x2066), FSI = String.fromCodePoint(0x2068), PDI = String.fromCodePoint(0x2069);
/**
 * A name for places that take text only (an <option>, say): hidden characters as <U+XXXX>
 * markers, the name isolated (left to right, or first-strong for free text) so its direction
 * cannot reorder the text around it, and a short right-to-left note. Printable ASCII cannot
 * change direction and is returned as it is.
 */
export const isolatedText = (text, { free = false } = {}) => {
  const s = String(text ?? '');
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  return `${free ? FSI : LRI}${markedText(s)}${PDI}${hasRtlText(s) ? ` (${RTL_NOTE})` : ''}`;
};

/**
 * Display helpers bound to the caller's h(). revealHidden returns text with hidden characters
 * shown as visible <U+XXXX> markers (split with a capture group, the odd parts are the hidden
 * characters themselves). It is for everything that is or can hold a name; revealText is for code and written text,
 * where the character that colors an emoji is ordinary. name returns the name in its own <bdi>, so its direction cannot leak
 * into the arrows, slashes and other names around it, followed by a short note when the name has
 * right-to-left letters (and, for paths, when it is decomposed). Names are left to right unless
 * { free: true } marks them as free text (see LRI above).
 */
export function nameDisplay(h) {
  function reveal(text, test, split) {
    const s = String(text ?? '');
    if (!test.test(s)) return [s];
    return s.split(split).map((part, i) => (i % 2
      ? h('span', { class: 'gg-hidden-char', text: marker(part) })
      : part)).filter((part) => part !== '');
  }
  /** Everything that is or can hold a name: tabs, newlines and CRLF stay as they are. */
  const revealHidden = (text) => reveal(text, NAMING_RE, NAMING_SPLIT_RE);
  /** Code, descriptions and comments. */
  const revealText = (text) => reveal(text, HIDDEN_RE, HIDDEN_SPLIT_RE);
  /** Names: tabs, newlines and carriage returns are shown as markers too. */
  const revealName = (text) => reveal(text, NAME_HIDDEN_RE, NAME_SPLIT_RE);
  function notes(text, { path = false } = {}) {
    return [
      hasRtlText(text) ? h('span', { class: 'Label ml-1 gg-rtl-note', title: 'Shown isolated, so it cannot reorder the text around it', text: RTL_NOTE }) : null,
      path && isDecomposedText(text) ? h('span', { class: 'Label Label--attention ml-1 gg-decomposed-note', text: DECOMPOSED_NOTE }) : null,
    ].filter(Boolean);
  }
  function isolated(text, { cls = '', title = true, free = false } = {}) {
    return h('bdi', { class: `gg-name ${cls}`.trim(), dir: free ? null : 'ltr', title: title ? escapedName(text) : null }, revealName(text));
  }
  function name(text, { cls = '', path = false, title = true, free = false } = {}) {
    return [isolated(text, { cls, title, free }), ...notes(text, { path })];
  }
  return { revealHidden, revealText, revealName, name, isolated, notes };
}
