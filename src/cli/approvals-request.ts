// `gh-gate approvals request`: turns flags into an approvals.update submission. Local parsing only;
// the daemon validates it again and computes the resulting rule.
import { parseProposedGrant, type ProposedPushGrant } from '../shared/approvals-update.ts';

export const APPROVALS_REQUEST_HELP = `gh-gate approvals request -R owner/repo [--allow TYPE]... [--revoke TYPE]... [--allow-push SPEC]... [--revoke-push GRANT_ID]... --reason TEXT [--no-wait] [--dry-run] [--json]

Propose a change to one repository's automatic approval rules. It always waits for the human, who
can edit the resulting rule before saving it. No rule can approve it. Read the current rules and
grant ids with gh-gate approvals -R owner/repo.

  --allow TYPE           Request type to run without approval (repeat or comma-separate)
  --revoke TYPE          Request type to require approval for again
  --allow-push SPEC      Push grant to add
  --revoke-push ID       Push grant to remove
  --reason TEXT          Shown to the human (required, at most 2000 characters)

SPEC is comma-separated:
  branches=all | branches=p1|p2   Required. * matches any characters, including /
  except=p1|p2                    Excluded branches (wins over branches)
  new, existing                   At least one: create branches, update existing ones
  no-default                      Never the default branch
  force=off|same|p1|p2            Force pushes (default off); same means the grant's branches.
                                  The default branch is force pushed only if named exactly
  force-except=p1|p2              With a force branch list: excluded from force pushes
  expires=1h|24h|7d|never         Default never

A force branch list only narrows the grant: each entry must lie within branches= (agent/x or
agent/x-* within agent/*) and within no except= entry, and force-except= must leave something.

Example: --allow-push 'branches=agent/*,new,existing,no-default,force=same,expires=24h'
`;

/** Words that mean something else where a branch list is expected. */
const RESERVED = ['all', 'off', 'same'];

function branchList(value: string, token: string): string[] {
  const list = value.split('|');
  if (list.some((name) => !name || RESERVED.includes(name))) throw new Error(`${token} wants branch names or patterns separated by |`);
  return list;
}

export function parsePushSpec(spec: string): ProposedPushGrant {
  const values = new Map<string, string | true>();
  const flags = ['new', 'existing', 'no-default'], settings = ['branches', 'except', 'force', 'force-except', 'expires'];
  for (const token of spec.split(',')) {
    const at = token.indexOf('='), key = at < 0 ? token : token.slice(0, at);
    if (!(at < 0 ? flags : settings).includes(key)) throw new Error(`unknown push SPEC token: ${JSON.stringify(token)}`);
    if (values.has(key)) throw new Error(`push SPEC gives ${key} twice`);
    values.set(key, at < 0 ? true : token.slice(at + 1));
  }
  const get = (key: string) => values.get(key) as string | undefined;
  const branches = get('branches');
  if (branches === undefined) throw new Error('push SPEC needs branches=all or branches=name|pattern');
  const excludeDefault = values.has('no-default');
  const except = get('except');
  const forced = get('force') ?? 'off', forceExcept = get('force-except');
  if (forceExcept !== undefined && (forced === 'off' || forced === 'same')) throw new Error('force-except needs force= with a branch list');
  return parseProposedGrant({
    create: values.has('new'), update: values.has('existing'),
    branches: { all: branches === 'all', include: branches === 'all' ? [] : branchList(branches, 'branches'), exclude: except === undefined ? [] : branchList(except, 'except'), excludeDefault },
    force: forced === 'off' || forced === 'same' ? { mode: forced }
      : { mode: 'custom', branches: { all: false, include: branchList(forced, 'force'), exclude: forceExcept === undefined ? [] : branchList(forceExcept, 'force-except'), excludeDefault } },
    expires: get('expires') ?? 'never',
  });
}
