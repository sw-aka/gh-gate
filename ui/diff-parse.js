// Unified diff parser. Plain data, no DOM, so the page and the tests read the same code. Hunk
// bodies are consumed by their header line counts, so content lines like "--- foo" inside a hunk
// are never mistaken for file headers.

// Git's C-style escapes inside a quoted name (core.quotepath=true writes bytes >= 0x80 as octal).
const C_UNESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
const STRICT_UTF8_UI = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * The display form of name bytes, the same as the daemon's displayPath: valid characters as they
 * are, a backslash as \\, and each control or invalid byte as \xHH. Two names differ in this form
 * whenever their bytes differ.
 */
function displayBytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    let length = 0;
    for (let n = 1; n <= 4 && i + n <= bytes.length && !length; n++) {
      try { STRICT_UTF8_UI.decode(bytes.subarray(i, i + n)); length = n; } catch {}
    }
    const ch = length ? STRICT_UTF8_UI.decode(bytes.subarray(i, i + length)) : '';
    if (length && ch !== '\\' && ch.codePointAt(0) >= 0x20 && ch !== '\x7f') { out += ch; i += length; continue; }
    if (length && ch === '\\') { out += '\\\\'; i += length; continue; }
    out += `\\x${bytes[i].toString(16).padStart(2, '0')}`;
    i++;
  }
  return out;
}

/** A name as git writes it: C-quoted when it needs quoting, otherwise as is. Returns the display form. */
function gitName(raw) {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const body = raw.slice(1, -1), bytes = [], enc = new TextEncoder();
  for (let i = 0; i < body.length;) {
    if (body[i] !== '\\') { const cp = body.codePointAt(i); const s = String.fromCodePoint(cp); bytes.push(...enc.encode(s)); i += s.length; continue; }
    const next = body[i + 1] ?? '';
    if (/^[0-7]{3}$/.test(body.slice(i + 1, i + 4))) { bytes.push(parseInt(body.slice(i + 1, i + 4), 8)); i += 4; continue; }
    if (next in C_UNESCAPES) { bytes.push(C_UNESCAPES[next]); i += 2; continue; }
    bytes.push(...enc.encode(next)); i += 2;
  }
  return displayBytes(Uint8Array.from(bytes));
}

/** The end index (exclusive) of a C-quoted token starting at pos, or -1. */
function quotedTokenEnd(s, pos) {
  for (let i = pos + 1; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '"') return i + 1;
  }
  return -1;
}

function parsePath(raw) {
  // Git ends a name that has a space with a tab. A tab inside a name is quoted.
  const p = raw.split('\t', 1)[0];
  if (p === '/dev/null') return null;
  return gitName(p).replace(/^[ab]\//, '');
}

/**
 * The two names of a "diff --git" line. A quoted name is read token by token. An unquoted pair is
 * "a/X b/Y": when X and Y are equal (a mode-only, binary or type change) the line splits in half,
 * which is exact even when X contains " b/" or a line separator. Otherwise the first " b/" is used.
 * Rename and '---'/'+++' lines override these names later.
 */
function parseHeaderPaths(rest) {
  if (rest.startsWith('"')) {
    const end = quotedTokenEnd(rest, 0);
    if (end > 0 && rest[end] === ' ') {
      return [gitName(rest.slice(0, end)).replace(/^a\//, ''), gitName(rest.slice(end + 1)).replace(/^b\//, '')];
    }
  }
  if (rest.startsWith('a/')) {
    const n = (rest.length - 5) / 2;
    if (Number.isInteger(n) && n >= 0 && rest.slice(2 + n, 5 + n) === ' b/' && rest.slice(5 + n) === rest.slice(2, 2 + n)) {
      const name = rest.slice(2, 2 + n);
      return [name, name];
    }
    const at = rest.indexOf(' b/');
    if (at >= 0) return [rest.slice(2, at), rest.slice(at + 3)];
  }
  return ['', ''];
}

const MODE_KIND = { '100644': 'regular file', '100755': 'executable', '120000': 'symlink', '160000': 'submodule' };

// Lines git writes between "diff --git" and the first hunk that need no place of their own on the page.
const PLAIN_HEADER_RE = /^(?:similarity index|dissimilarity index|copy from|copy to) /;

/**
 * The files of a unified diff. What the page shows is all the human can check, so nothing is dropped: a line that
 * does not parse, or a hunk without the lines its header counts, goes into the file's `unread` list. The page shows
 * those lines and does not let the request be approved.
 * `finished` is for a request that is over. Before 1.0.0 the diffs of a stack were saved with a heading above each; the
 * heading then names the layer of the files after it. Only between two complete diffs, so that code cannot hold one.
 * `check` is for the service, which only asks whether all of it can be read: the lines themselves are not kept, but
 * `git` has the modes and blob IDs that the diff names.
 * No pattern here uses ".": it does not match a line separator (U+2028, U+2029) or CR, which git copies from the code.
 */
export function parseDiff(text, { finished = false, check = false } = {}) {
  let layer = null;
  const files = [];
  let file = null, hunk = null, patch = false;
  let oldLeft = 0, newLeft = 0, oldNo = 0, newNo = 0;
  const newFile = (oldPath = '', newPath = '') => {
    file = { oldPath, newPath, status: 'modified', binary: false, mode: null, notes: [], hunks: [], add: 0, del: 0, lineCount: 0, unread: [], ...(check ? { git: { oldMode: null, newMode: null, mode: null, oldSha: null, newSha: null } } : {}), ...(layer === null ? {} : { layer }) };
    files.push(file);
    hunk = null; patch = false;
    oldLeft = newLeft = 0;
  };
  const unread = (line) => {
    if (!file) newFile('(unnamed)', '(unnamed)');
    file.unread.push(line);
  };
  // Called where a hunk must be complete: before the next header and at the end.
  const endHunk = () => {
    if (hunk && (oldLeft || newLeft)) unread(`${hunk.header} (lines are missing)`);
    hunk = null; oldLeft = newLeft = 0;
  };
  const keep = (line) => { if (check) hunk.lines.length ||= 1; else hunk.lines.push(line); };
  const source = String(text ?? ''), old = finished && source.startsWith('# Stack layer 1\n');
  // Line by line instead of split: a diff of 8 MiB can have as many lines.
  for (let at = 0; at < source.length;) {
    const end = source.indexOf('\n', at), line = source.slice(at, end < 0 ? source.length : end), c = line[0];
    at = end < 0 ? source.length : end + 1;
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      if (c === '+' && newLeft > 0) {
        keep({ t: 'add', o: null, n: newNo++, s: line.slice(1) });
        newLeft--; file.add++; file.lineCount++;
        continue;
      }
      if (c === '-' && oldLeft > 0) {
        keep({ t: 'del', o: oldNo++, n: null, s: line.slice(1) });
        oldLeft--; file.del++; file.lineCount++;
        continue;
      }
      if ((c === ' ' || line === '') && oldLeft > 0 && newLeft > 0) {
        keep({ t: 'ctx', o: oldNo++, n: newNo++, s: line.slice(1) });
        oldLeft--; newLeft--; file.lineCount++;
        continue;
      }
    }
    if (old && !oldLeft && !newLeft) {
      const next = `# Stack layer ${(layer ?? -1) + 2}`, rest = source.slice(at, at + 40);
      if (line === next && /^(?:$|\n|diff --git |# Stack layer \d)/.test(rest)) { layer = (layer ?? -1) + 1; file = hunk = null; continue; }
      if (line === '' && rest.startsWith(`${next}\n`)) continue;
    }
    if (hunk?.lines.length && line.startsWith('\\ ')) {
      keep({ t: 'meta', o: null, n: null, s: line.slice(2) });
      continue;
    }
    if (line.startsWith('diff --git ')) {
      endHunk();
      newFile(...parseHeaderPaths(line.slice('diff --git '.length)));
      continue;
    }
    const hm = file && /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hm) {
      endHunk();
      oldNo = Number(hm[1]);
      newNo = Number(hm[3]);
      oldLeft = hm[2] === undefined ? 1 : Number(hm[2]);
      newLeft = hm[4] === undefined ? 1 : Number(hm[4]);
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      file.lineCount++;
      continue;
    }
    if (hunk && (oldLeft > 0 || newLeft > 0)) { unread(line); continue; }
    if (line.startsWith('--- ')) {
      // A '--- ' header after a complete file, or at the start, means a file without a 'diff --git' line.
      if (!file || file.hunks.length) newFile();
      const p = parsePath(line.slice(4));
      if (p === null) file.status = 'added';
      else file.oldPath = p;
      continue;
    }
    // The headers below come before the first hunk.
    if (!file || hunk) { unread(line); continue; }
    if (line.startsWith('+++ ')) {
      const p = parsePath(line.slice(4));
      if (p === null) file.status = 'deleted';
      else file.newPath = p;
    } else if (line.startsWith('new file mode ')) {
      file.status = 'added';
      const mode = file.mode = line.slice(14);
      if (check) file.git.newMode = mode;
      if (mode !== '100644') file.notes.push(`${line} (${MODE_KIND[mode] ?? 'unusual mode'})`);
    } else if (line.startsWith('deleted file mode ')) { file.status = 'deleted'; file.mode = line.slice(18); if (check) file.git.oldMode = file.mode; }
    else if (line.startsWith('index ')) {
      // Git names an unchanged mode only here. A changed symlink or submodule otherwise looks like a text file.
      file.mode = / (\d{6})$/.exec(line)?.[1] ?? file.mode;
      if (check) [, file.git.oldSha = null, file.git.newSha = null, file.git.mode = null] = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: (\d{6}))?$/.exec(line) ?? [];
      if (['120000', '160000'].includes(file.mode) && file.status === 'modified') file.notes.push(`changed ${MODE_KIND[file.mode]}`);
    } else if (line.startsWith('rename from ')) {
      file.oldPath = gitName(line.slice(12));
      file.status = 'renamed';
    } else if (line.startsWith('rename to ')) {
      file.newPath = gitName(line.slice(10));
      file.status = 'renamed';
    } else if (line.startsWith('Binary files ')) file.binary = true;
    else if (line === 'GIT binary patch') file.binary = patch = true;
    else if (line.startsWith('old mode ') || line.startsWith('new mode ')) {
      const [side, , mode] = line.split(' ');
      if (check) file.git[`${side}Mode`] = mode;
      file.notes.push(`${line} (${MODE_KIND[mode] ?? 'unusual mode'})`);
    }
    // The page says "Binary file not shown" for these.
    else if (!patch && !PLAIN_HEADER_RE.test(line)) unread(line);
  }
  endHunk();
  return files;
}

/** False also when the diff itself is gone, as in an old request of the history. */
export const hasDiffLayers = (req) => Array.isArray(req.diffLayers) && req.diffLayers.reduce((sum, size) => sum + size, 0) === String(req.diff ?? '').length;

/**
 * The files of a request's diff. For a stack, `diffLayers` has the length of each layer's part; each part is read on its
 * own and its files name their `layer` (0 is the bottom one).
 */
export function parseRequestDiff(req, { check = false } = {}) {
  const text = String(req.diff ?? '');
  if (!hasDiffLayers(req)) return parseDiff(text, { check, finished: !['pending', 'approved'].includes(req.status) });
  let at = 0;
  return req.diffLayers.flatMap((size, layer) => parseDiff(text.slice(at, at += size), { check }).map((file) => ({ ...file, layer })));
}

/** How many files have something parseDiff could not read. */
export const unreadFiles = (files) => files.filter((file) => file.unread.length).length;

/**
 * Why nobody may approve a request with this diff, or null when all of it can be read. The page and the service both
 * ask, so that an old page or another client cannot approve what the page would not show. `files` is what parseDiff
 * gives for the same text.
 */
export function unreadDiffProblem(text, files = parseDiff(text)) {
  if (!unreadFiles(files)) return null;
  // Before 1.0.0 the service saved a stack with a heading above the diff of each layer.
  if (String(text).startsWith('# Stack layer 1\n')) return 'An older gh-gate saved the changes of this stack. Refresh GitHub state to load them again.';
  return 'gh-gate could not read all of this diff, so you cannot see everything it changes. Reject the request, or review the change on your own computer.';
}
