/**
 * gh v2.102.0 skills/publish uses pflag BoolVar and returns before publication
 * when DryRun or Fix is true. Admit only a complete, unambiguous subset of that
 * argv grammar. In particular a boolean never consumes the next argv element.
 * Do not use the general gate parser here or infer safety from non-TTY mode.
 */
export function isSkillValidation(argv: readonly string[]): boolean {
  if (!['skill', 'skills'].includes(argv[0]) || argv[1] !== 'publish') return false;
  let mode = false, directory = false, help = false;
  for (const arg of argv.slice(2)) {
    const match = /^--(dry-run|fix)(?:=(1|t|T|true|TRUE|True))?$/.exec(arg);
    // JavaScript's $ also matches before a trailing newline; pflag does not
    // trim argv, so require the match to consume the entire argument.
    if (match && match[0] === arg) {
      // Reject both modes and repetitions, even if repeated values agree.
      if (mode) return false;
      mode = true;
    } else if (arg === '--help') {
      if (help) return false;
      help = true;
    } else {
      // No tag, inherited/unknown options, short bundles, or -- terminator.
      // Reject detached boolean-looking values rather than interpreting them
      // as directories; use ./true etc. for literal directory names.
      if (directory || !arg || arg.startsWith('-') || /^(?:1|0|[tTfF]|true|false)$/i.test(arg)) return false;
      directory = true;
    }
  }
  return mode;
}
