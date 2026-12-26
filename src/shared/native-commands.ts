import { isDevelopList } from './issue-develop.ts';
import { isSkillValidation } from './skill-native.ts';
/**
 * Commands executed by the CLI under its caller's environment, never by the
 * private daemon. This is an explicit catalog, not a fallback for unknown gh
 * commands. GitHub mutations remain in the reviewed operation catalog.
 */
export const NATIVE_READ_COMMANDS = [
  'browse', 'licenses',
  'agent-task list', 'agent-task view', 'skill list', 'skill preview',
  // Remote reads can have caller-local effects: download writes bundles and
  // verification/trusted-root can populate gh's local trust cache.
  'attestation download', 'attestation verify', 'attestation trusted-root',
  'issue list', 'issue view', 'issue status',
  'pr list', 'pr view', 'pr status', 'pr diff', 'pr checks',
  'run list', 'run view', 'run watch', 'run download',
  'workflow list', 'workflow view', 'cache list',
  'discussion list', 'discussion view',
  'repo list', 'repo view', 'repo read-dir', 'repo read-file',
  'repo autolink list', 'repo autolink view', 'repo deploy-key list',
  'repo gitignore list', 'repo gitignore view', 'repo license list', 'repo license view',
  'release list', 'release view', 'release download', 'release verify', 'release verify-asset',
  'label list', 'ruleset check', 'ruleset list', 'ruleset view',
  'search code', 'search commits', 'search issues', 'search prs', 'search repos',
  'org list', 'gist list', 'gist view', 'gpg-key list', 'ssh-key list',
  'secret list', 'variable list', 'variable get',
] as const;

// These fetch/read data and change caller-local Git or skill files. Keep individual
// commands explicit: repo fork/sync and other remote writes must not pass here.
// `pr co` is gh's built-in checkout alias, not a caller-defined alias lookup.
export const NATIVE_LOCAL_COMMANDS = [
  'repo clone', 'pr checkout', 'pr co', 'repo set-default',
  // Search can interactively invoke the local skill installer.
  'skill install', 'skill search', 'skill update',
] as const;

// User explicitly chose to keep these in the agent's credential/filesystem
// boundary. Extensions and shell aliases can run user code in that boundary;
// they receive no private-daemon access or additional authorization.
export const NATIVE_LOCAL_GROUPS = ['auth', 'config', 'alias', 'extension'] as const;

// Built-in group alias in the pinned gh baseline. Normalize only for routing;
// the installed gh still receives the exact original argv.
export const NATIVE_GROUP_ALIASES = { at: 'attestation', skills: 'skill' } as const;
export const NATIVE_COMMAND_ALIASES = { 'skill add': 'skill install', 'skill ls': 'skill list', 'skill show': 'skill preview' } as const;

/** Static built-in spellings for completion; never caller-defined aliases. */
export function nativeCommandSpellings(command: string): string[] {
  const spellings = [command, ...Object.entries(NATIVE_COMMAND_ALIASES).filter(([, target]) => target === command).map(([alias]) => alias)];
  // Unlike the older list routes, agent-task list has no built-in ls alias.
  if (command.endsWith(' list') && !['agent-task list', 'skill list'].includes(command)) spellings.push(command.replace(/ list$/, ' ls'));
  for (const spelling of [...spellings]) for (const [alias, group] of Object.entries(NATIVE_GROUP_ALIASES)) {
    if (spelling.startsWith(`${group} `)) spellings.push(alias + spelling.slice(group.length));
  }
  return spellings;
}

export function nativeCommand(argv: readonly string[]): 'agent-read' | 'agent-local' | null {
  if (isDevelopList(argv)) return 'agent-read';
  if (isSkillValidation(argv)) return 'agent-local';
  if (NATIVE_LOCAL_GROUPS.some(group => argv[0] === group)) return 'agent-local';
  const matches = (command: string) => nativeCommandSpellings(command).some(spelling => spelling.split(' ').every((part, index) => argv[index] === part));
  if (NATIVE_LOCAL_COMMANDS.some(matches)) return 'agent-local';
  return NATIVE_READ_COMMANDS.some(matches) ? 'agent-read' : null;
}

export function nativeCommandCatalog() {
  return {
    reads: [...NATIVE_READ_COMMANDS],
    conditionalReads: ['issue develop --list (cannot combine write or local flags)'],
    conditionalLocalCommands: ['skill publish [directory] --dry-run|--fix (one true mode only; no --tag, false/duplicate/unknown flags or --)'],
    localCommands: [...NATIVE_LOCAL_COMMANDS],
    localGroups: [...NATIVE_LOCAL_GROUPS],
    credential: 'caller-environment',
    privilegedFallback: false,
    gatedReadFallback: ['pr checks', 'run list', 'run view'],
    note: 'Uses the installed gh with original arguments, streams, working directory and exit status. These commands do not access the approval daemon. Native reads may download files, populate local trust caches or open programs with caller permissions. Local Git commands may fetch remote data and modify local branches, worktrees and configuration with caller permissions only. Skill install/update write local files; skill search can interactively install local files. Conditional skill publish --fix edits local metadata; --dry-run validates; both may make advisory remote reads but cannot publish. Agent-task list reads caller sessions across repositories; list/view success requires native Copilot access. Agent-task create and skill publication remain unsupported. Extensions and aliases run only with the caller’s permissions. Without a login here they stop and name the gh-gate api read to use instead; pr checks, run list and run view read through the gate themselves, also after a 403/404 direct probe. Unknown commands and GitHub mutations are not passed through.',
  };
}
