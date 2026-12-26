// Fixed repository-scoped Issues routes, including PR conversation reactions.
// https://docs.github.com/en/rest/reactions/reactions
import { isDeepStrictEqual } from 'node:util';
import { validateReactionOperation, type ReactionContent } from '../shared/reactions.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE } from '../shared/validate.ts';
import * as identity from './github-identity.ts';
import * as github from './github.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';

const PAGE_SIZE = 100, MAX_REACTIONS = 500, MAX_PAGE_BYTES = 512 * 1024;
interface User { id: number; login: string }
interface Reaction { id: number; content: ReactionContent; user: User | null }
type OwnReaction = Reaction & { user: User };
function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > max || value.includes('\0')) throw new Error(`invalid or oversized reaction ${label}`);
  return value;
}
function user(value: any): User {
  identity.positiveId(value?.id);
  const login = text(value?.login, 'user login', 100);
  // GitHub.com managed users append _<3–8 alphanumeric shortcode>; this
  // also admits the documented <shortcode>_admin setup account.
  const managed = login.length <= 39 && /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*_[A-Za-z0-9]{3,8}$/.test(login);
  if (!managed && !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/.test(login)) throw new Error('invalid reaction user identity');
  // Account URLs are not promoted by the UI. If present, validate the
  // account path, including GitHub App bot accounts with /apps/* profiles.
  for (const [key, origin, prefix] of [['url', 'https://api.github.com', '/users/'], ['html_url', 'https://github.com', '/']]) {
    if (value[key] === undefined) continue;
    try {
      const raw = value[key], url = new URL(raw), path = decodeURIComponent(url.pathname);
      const botProfile = key === 'html_url' && login.endsWith('[bot]') && /^\/apps\/[A-Za-z0-9-]+$/.test(path);
      if (typeof raw !== 'string' || raw !== url.href || url.origin !== origin || url.username || url.password || url.search || url.hash ||
          (!botProfile && path.toLowerCase() !== `${prefix}${login}`.toLowerCase())) throw new Error();
    } catch { throw new Error('invalid reaction user canonical identity'); }
  }
  return { id: value.id, login };
}
function reaction(value: any, content: ReactionContent): Reaction {
  identity.positiveId(value?.id);
  if (value.content !== content) throw new Error('GitHub returned a different reaction content');
  // REST reaction.user is nullable-simple-user. A missing or malformed
  // nonnull user still fails validation; null carries no ownership claim.
  return { id: value.id, content, user: value.user === null ? null : user(value.user) };
}
function targetRoute(type: string, repo: string, target: string): string {
  return `repos/${repo}/issues/${type.startsWith('comment.') ? 'comments/' : ''}${target}`;
}
export function createReactions(deps: { api: typeof github.api; withCredential?: CredentialScope<typeof github.api> }) {
  const scoped = credentialScope(deps.api, deps.withCredential);
  function context(api: typeof github.api) {
    async function selectedReactions(route: string, content: ReactionContent): Promise<Reaction[]> {
      const result: Reaction[] = [], ids = new Set<number>(), users = new Set<number>(), logins = new Set<string>();
      // A sixth, empty page proves that an exact 500-entry collection is complete.
      // A nonempty sixth page fails explicitly. Never follow server-provided URLs.
      for (let page = 1; page <= MAX_REACTIONS / PAGE_SIZE + 1; page++) {
        const raw = await api(`${route}/reactions?content=${encodeURIComponent(content)}&per_page=${PAGE_SIZE}&page=${page}`);
        if (!Array.isArray(raw) || raw.length > PAGE_SIZE || Buffer.byteLength(JSON.stringify(raw)) > MAX_PAGE_BYTES) throw new Error('invalid or oversized reaction collection page');
        if (result.length + raw.length > MAX_REACTIONS) throw new Error('reaction listing incomplete: exceeds the 500 selected-content reaction limit');
        for (const entry of raw) {
          const r = reaction(entry, content);
          if (ids.has(r.id)) throw new Error('reaction listing incomplete or contains duplicate identities');
          ids.add(r.id);
          if (r.user) {
            const login = r.user.login.toLowerCase();
            if (users.has(r.user.id) || logins.has(login)) throw new Error('reaction listing incomplete or contains duplicate identities');
            users.add(r.user.id); logins.add(login);
          }
          result.push(r);
        }
        if (raw.length < PAGE_SIZE) return result.sort((a, b) => a.id - b.id);
      }
      throw new Error('reaction listing incomplete: bounded pagination limit');
    }
    async function read(type: string, repo: string, target: string, content: ReactionContent) {
      const viewer = user(await api('user'));
      const route = targetRoute(type, repo, target), value = await api(route);
      const kind = type.split('.')[0] as 'issue' | 'pr' | 'comment';
      if (kind === 'comment') identity.commentIdentity(value, repo, Number(target));
      else {
        identity.issueIdentity(value, repo, Number(target), kind);
        if (kind === 'pr' && (!value.pull_request || typeof value.pull_request !== 'object')) throw new Error('reaction target must be a pull request');
      }
      const exactTarget = {
        kind, id: value.id, number: kind === 'comment' ? null : value.number,
        node_id: value.node_id === undefined ? null : text(value.node_id, 'target node ID', 512),
        title: kind === 'comment' ? null : text(value.title, 'target title', 4096),
        body: value.body === null ? null : text(value.body, 'target body', 65536),
        author: value.user === null ? null : user(value.user),
        updated_at: text(value.updated_at, 'target update time', 64),
        html_url: value.html_url, issue_url: kind === 'comment' ? value.issue_url : null,
        state: kind === 'comment' ? null : text(value.state, 'target state', 32),
      };
      const reactions = await selectedReactions(route, content);
      const own = reactions.find((entry): entry is OwnReaction => entry.user?.id === viewer.id) ?? null;
      if ((own && own.user.login !== viewer.login) || reactions.some((entry) => entry.user && entry.user.login.toLowerCase() === viewer.login.toLowerCase() && entry.user.id !== viewer.id)) throw new Error('reaction viewer identity mismatch');
      return { reaction: { kind: type.endsWith('.unreact') ? 'remove' : 'add', content, target: exactTarget, viewer, reactions, own } };
    }

    /** Two bounded full reads reject collection/context changes during preparation. */
    async function snapshot(type: string, repo: string, target: string, fields: OperationFields): Promise<Record<string, any>> {
      if (!REPO_RE.test(repo) || repo.length > 255) throw new Error('invalid repository');
      const { fields: { content } } = validateReactionOperation(type, target, fields);
      const before = await read(type, repo, target, content), current = await read(type, repo, target, content);
      if (!isDeepStrictEqual(before, current)) throw new Error('reaction context changed while loading; refresh and review again');
      if (type.endsWith('.react') && current.reaction.own) throw new Error('viewer already has this reaction; no mutation was sent');
      if (type.endsWith('.unreact') && !current.reaction.own) throw new Error('viewer has no matching reaction to remove; no mutation was sent');
      return current;
    }

    /** Called only from normal Gate approval; never retries or prepares recovery. */
    async function execute(r: GateRequest, beforeWrite: () => Promise<void> = async () => {}): Promise<string> {
      if (r.status !== 'approved') throw new Error('reaction execution requires normal Gate human approval');
      const op = r.operation!;
      const { fields: { content } } = validateReactionOperation(r.type, op.target, op.draft);
      const live = await snapshot(r.type, r.repo, op.target, op.draft);
      if (!isDeepStrictEqual(live, op.snapshot)) throw new Error('reaction context changed; refresh and review again before approving');
      const saved = live.reaction, route = `${targetRoute(r.type, r.repo, op.target)}/reactions`;
      // Keep the callback through credential lookup to the actual API dispatch.
      await beforeWrite();
      if (saved.kind === 'remove') {
        // The ID is resolved exclusively from the current viewer's chosen reaction,
        // then matched to the saved approval. No caller-supplied ID enters the route.
        const result = await api(`${route}/${saved.own.id}`, 'DELETE', undefined, beforeWrite);
        if (result !== null) throw new Error('reaction deletion response was not empty; inspect GitHub before retrying');
      } else {
        const raw = await api(route, 'POST', { content }, beforeWrite);
        try {
          const result = reaction(raw, content);
          if (!isDeepStrictEqual(result.user, saved.viewer)) throw new Error('created reaction viewer mismatch');
        } catch (e) {
          throw new Error('created reaction response did not confirm the approved viewer and content; inspect GitHub before retrying (no automatic retry)', { cause: e });
        }
      }
      return saved.target.html_url;
    }
    return { snapshot, execute };
  }
  return {
    snapshot: (...args: Parameters<ReturnType<typeof context>['snapshot']>) => scoped(api => context(api).snapshot(...args)),
    execute: (r: GateRequest, beforeWrite?: () => Promise<void>) => scoped(api => context(api).execute(r, beforeWrite), async () => {
      if (r.status !== 'approved') throw new Error('reaction execution requires normal Gate human approval');
      await beforeWrite?.();
      if (r.status !== 'approved') throw new Error('reaction execution requires normal Gate human approval');
    }),
  };
}
const production = createReactions({ api: (...args) => github.api(...args), withCredential: (...args) => github.withCredential(...args) });
export const snapshot = production.snapshot;
export const execute = production.execute;
