/** `gh-gate guard`: a small program of its own, because the hook runs before every agent command. */
import { AGENTS, AGENT_NAMES, Guard, guardStatus, uninstallAll, GuardError, describeChange, digest, type Agent, type Change } from './install.ts';
import { answerHook, denialText, guardContext } from './hook.ts';
import { checkShellCommand } from './policy.ts';

export const GUARD_HELP = `gh-gate guard: keep agents without a sandbox from skipping gh-gate.

  gh-gate guard status [--json]                Show where the guardrail is on
  gh-gate guard preview --agent claude|codex   Show what install would change; writes nothing
  gh-gate guard install --agent claude|codex   Add the hook, the skill and, for Codex, the command rules
  gh-gate guard uninstall --agent claude|codex Take them out again
  gh-gate guard uninstall --all                Take out every gh-gate guardrail, in any folder
  gh-gate guard check '<command>'              Say whether a command would be blocked

Options: --config-dir <folder> (instead of ~/.claude or ~/.codex, or the folder
in CLAUDE_CONFIG_DIR or CODEX_HOME), --json, and for
install and uninstall --expect <digest> (from preview, refuses if a file changed since).

This is a guardrail, not a security boundary. It stops the direct routes: gh writes, git push
and the GitHub API. An agent that runs as you, without a sandbox, can get around it.
`;

function parse(args: string[]) {
  const options: { agent?: Agent; all?: boolean; configDir?: string; expect?: string; json: boolean; undo: boolean; rest: string[] } = { json: false, undo: false, rest: [] };
  for (let i = 0; i < args.length; i++) {
    const [name, inline] = args[i].startsWith('--') ? args[i].split(/=(.*)/s) : [args[i], undefined];
    const value = () => { const v = inline ?? args[++i]; if (!v) throw new GuardError(`${name} needs a value`); return v; };
    if (name === '--json') options.json = true;
    else if (name === '--uninstall') options.undo = true;
    else if (name === '--all') options.all = true;
    else if (name === '--config-dir') options.configDir = value();
    else if (name === '--expect') options.expect = value();
    else if (name === '--agent') { const v = value(); if (!AGENTS.includes(v as Agent)) throw new GuardError('--agent takes claude or codex'); options.agent = v as Agent; }
    else if (name.startsWith('-')) throw new GuardError(`unknown option ${name}. See gh-gate guard --help`);
    else options.rest.push(name);
  }
  return options;
}

const shown = (changes: Change[]) => changes.map(c => ({ path: c.path, kind: c.kind, diff: describeChange(c) }));

export async function guardMain(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'hook') {
    const chunks: Buffer[] = []; for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const answer = answerHook(rest[0] ?? 'claude', Buffer.concat(chunks).toString('utf8'));
    if (answer.error) process.stderr.write(`${answer.error}\n`);
    return answer.code;
  }
  if (!command || command === '--help' || command === '-h' || rest.includes('--help')) { process.stdout.write(GUARD_HELP); return command ? 0 : 1; }
  const options = parse(rest);
  const print = (value: unknown, text: string) => process.stdout.write(options.json ? `${JSON.stringify(value)}\n` : text);
  if (command === 'check') {
    if (options.rest.length !== 1) throw new GuardError("usage: gh-gate guard check '<command>'");
    const denial = checkShellCommand(options.rest[0], guardContext(options.agent ?? 'claude', process.cwd()));
    print({ allowed: !denial, reason: denial ? denialText(denial) : '' }, denial ? `${denialText(denial)}\n` : 'Allowed.\n');
    return denial ? 1 : 0;
  }
  if (options.rest.length) throw new GuardError(`unexpected ${options.rest[0]}. See gh-gate guard --help`);
  if (command === 'status') {
    if (options.configDir && !options.agent) throw new GuardError('--config-dir needs --agent');
    const agents = (options.agent ? [options.agent] : AGENTS).map(agent => guardStatus(agent, { configDir: options.configDir }));
    print({ agents }, agents.map(a => `${a.name}: ${a.state}${a.found ? '' : ' (not found on this Mac)'}  ${a.folder}\n${a.notes.map(n => `  ${n}\n`).join('')}`).join(''));
    return 0;
  }
  if (!['preview', 'install', 'uninstall'].includes(command)) throw new GuardError(`unknown command ${command}. See gh-gate guard --help`);
  if (options.all) {
    if (command !== 'uninstall' || options.agent || options.configDir || options.expect) throw new GuardError('--all goes with uninstall and nothing else');
    const { removed, notes, problems } = uninstallAll();
    print({ removed, notes, problems }, (removed.map(r => `Removed the guardrail for ${r}.\n`).join('') || 'Nothing to change.\n') + notes.map(n => `Note: ${n}\n`).join(''));
    if (problems.length) throw new GuardError(problems.join(' '));
    return 0;
  }
  if (!options.agent) throw new GuardError('say which agent: --agent claude or --agent codex');
  const guard = new Guard(options.agent, { configDir: options.configDir });
  const plan = command === 'uninstall' || options.undo ? guard.planUninstall() : guard.planInstall();
  const result = { agent: options.agent, changes: shown(plan.changes), notes: plan.notes, digest: digest(plan.changes) };
  const text = plan.changes.length ? result.changes.map(c => `${c.kind} ${c.path}\n${c.diff}\n`).join('\n') : 'Nothing to change.\n';
  if (command !== 'preview') guard.apply(plan, options.expect);
  const done = command === 'preview' ? '' : plan.changes.length ? `\n${AGENT_NAMES[options.agent]} guardrail ${command === 'install' ? 'added' : 'removed'}. Start a new ${AGENT_NAMES[options.agent]} session to use the change.\n` : '';
  print(result, text + done + plan.notes.map(n => `Note: ${n}\n`).join(''));
  return 0;
}

if (import.meta.main) {
  guardMain(process.argv.slice(2)).then(code => { process.exitCode = code; }, (error: Error) => {
    // Exit code 2 blocks, so a hook that breaks does not let the command through.
    process.stderr.write(`gh-gate guard: ${error instanceof GuardError ? error.message : error.stack ?? error.message}\n`);
    process.exitCode = process.argv[2] === 'hook' ? 2 : 1;
  });
}
