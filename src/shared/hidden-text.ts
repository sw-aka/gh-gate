// Characters that cannot be seen, or that look like something else. ui/names.js has the same three constants:
// the page has no build step, so it cannot import this file. Change both together.

/**
 * Controls, line separators, the braille blank, everything Unicode calls a format character or says to show as
 * nothing (bidi controls, zero-width characters, fillers, variation selectors, tags), four characters of historic
 * scripts and music that have no shape, code points that are no characters, and every space that is not the plain one.
 * Half a surrogate pair is no text either; the service writes a byte that is not UTF-8 that way (exactText in git.ts).
 * Tab, line feed and carriage return are left to the patterns below.
 */
export const HIDDEN_CLASS = '\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F-\\x9F\\u2028\\u2029\\u2800\\p{Cf}\\p{Default_Ignorable_Code_Point}\\u00A0\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000\\u{13441}\\u{13442}\\u{16FE4}\\u{1D159}\\p{Noncharacter_Code_Point}\\p{Cs}';
/** For names (branches, paths, titles, labels): they are one line, so tab and line ends count too. */
export const HIDDEN_NAME_PATTERN = `[${HIDDEN_CLASS}\\t\\n\\r]`;
/**
 * For text and code. A variation selector belongs to the emoji before it, or to a keycap; anywhere else nobody sees
 * it. A carriage return without a line feed looks like a space and ends a line in JavaScript.
 */
export const HIDDEN_TEXT_PATTERN = `(?![\\uFE0E\\uFE0F])[${HIDDEN_CLASS}]|(?<!\\p{Extended_Pictographic})[\\uFE0E\\uFE0F](?!\\u20E3)|\\r(?!\\n)`;

const NAME_RE = new RegExp(HIDDEN_NAME_PATTERN, 'u'), TEXT_RE = new RegExp(HIDDEN_TEXT_PATTERN, 'u');
export const hasHiddenInName = (text: string): boolean => NAME_RE.test(text);
export const hasHiddenInText = (text: string): boolean => TEXT_RE.test(text);

/**
 * What ordinary writing needs although it is in the class above: other spaces (French before ":" and "!", Japanese
 * between words) and the joiners inside a word (Persian, Hindi) or an emoji (a family). A joiner after a Latin, Greek
 * or Cyrillic letter, a digit or a sign has no such use, also with an accent in between. Between an emoji and a joiner
 * there is at most a skin tone or the color character, never an accent. Then the non-joiner after an Arabic or Persian
 * digit ("20 years old"), one selector for the variant of a Chinese character, as in Japanese names, and the flags of
 * England, Scotland and Wales, which are a black flag with letters nobody sees. The page marks all of them.
 */
const WRITING_RE = /[\p{Zs}]|(?<=[\u0660-\u0669\u06F0-\u06F9])\u200C|(?<=\p{Script=Han})[\u{E0100}-\u{E01EF}]|\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}|(?<=[\p{Emoji_Modifier}\p{Extended_Pictographic}]\uFE0F?|(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{L}\p{M}{0,8})[\u200C\u200D]/gu;
/** For titles and descriptions: true for what the page must not only mark but that has no place there. */
export const hasDeceptiveCharacters = (text: string): boolean => hasHiddenInText(text.replace(WRITING_RE, ' '));

/** The visible marker for one hidden character, as the page shows it: <U+XXXX>, or <byte XX>. */
const marker = (c: string) => { const hex = c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0'); return /^DC[89A-F].$/.test(hex) ? `<byte ${hex.slice(2)}>` : `<U+${hex}>`; };
/** A name in a plain-text message, with a marker for each hidden character. */
export const markedName = (text: string): string => text.replace(new RegExp(HIDDEN_NAME_PATTERN, 'gu'), marker);
/** The same for text with several lines. */
export const markedLines = (text: string): string => text.replace(new RegExp(HIDDEN_TEXT_PATTERN, 'gu'), marker);

const PLAIN_RE = new RegExp(`${HIDDEN_TEXT_PATTERN}|[\\t\\n\\r]`, 'gu');
/** One line of at most `max` characters for places that show text only, such as a notification: a space for each hidden character. */
export const plainLine = (text: unknown, max: number): string => typeof text === 'string' ? [...text.replace(PLAIN_RE, ' ')].slice(0, max).join('') : '';
