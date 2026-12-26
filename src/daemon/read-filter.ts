// What a read with the human's login must not hand to an agent, although GitHub puts it in the answer:
// credentials for other tools, and content of repositories the read was not allowed for.
// Issue bodies, comments, file contents and logs are never changed here.

import { REPO_RE } from '../shared/validate.ts';

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value);

/** Hosts where GitHub puts a short-lived credential into a link: its own, and the storage it redirects to. */
const GITHUB_HOST = /^(?:(?:[a-z0-9-]+\.)*(?:github\.com|githubusercontent\.com|githubassets\.com|github\.dev|ghcr\.io)|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:blob\.core\.windows\.net|amazonaws\.com))$/;
const CREDENTIAL_PARAMETER = /token|jwt|signature|credential|secret|password|^(?:sig|sas|key-pair-id|policy|awsaccesskeyid)$|^x-(?:amz|goog|ms)-/i;

/** A link without its credential. The whole query goes, because the rest of a signed query is of no use alone. */
export function linkWithoutCredential(link: string, anyHost = false): string {
  let url: URL;
  try { url = new URL(link.replaceAll('&amp;', '&')); } catch { return link; }
  if (!/^https?:$/.test(url.protocol)) return link;
  const github = GITHUB_HOST.test(url.hostname.replace(/\.$/, ''));
  const carries = (text: string) => [...new URLSearchParams(text).keys()].some(key => CREDENTIAL_PARAMETER.test(key));
  const clean = github && (carries(url.search) || carries(url.hash.slice(1))) ? link.replace(/[?#][\s\S]*$/, '') : link;
  // user:password@ before the host. A link field can name another service, which a repository is mirrored from.
  return (github || anyHost) && (url.username || url.password) ? clean.replace(/^(\s*https?:\/\/)[^/?#]*@/i, '$1') : clean;
}

/** The same for every link inside a text: GitHub's rendered HTML, and error messages. */
export function textWithoutCredentials(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>`\\]+/gi, link => linkWithoutCredential(link));
}

/** Fields that hold a link by GitHub's own naming: url, html_url, downloadUrl, href, uri. */
const LINK_FIELD = /(?:^|_)(?:url|uri|href)s?$|(?:Url|Uri)s?$/;
const HTML_FIELD = /(?:^|_)html$|HTML$/;
/** Links that people or other services wrote; they say nothing about where an entry belongs. */
const WRITTEN_BY_PEOPLE = new Set(['target_url', 'details_url', 'submodule_git_url', 'environment_url', 'log_url', 'external_url', 'mirror_url']);
/** A workflow file of a repository, as a run names it: owner/repo/.github/workflows/file.yml@ref. */
const WORKFLOW_FILE = /^([^/\s]+\/[^/\s]+)\/\.github\/workflows\//i;

const REDACTED = { redacted: true, reason: 'belongs to another repository' } as const;
const ACCOUNTS = '(?:orgs|users|apps|settings|sponsors|marketplace|enterprises|organizations|advisories|topics|features|collections|contact)/';
const WEB_PAGES = '(?:issues|pull|pulls|commit|commits|compare|tree|blob|raw|releases|actions|runs|workflows|discussions|milestone|labels)';
const API_LINK = /^https:\/\/api\.github\.com\.?(?::443)?\/repos\/([^/?#{]+\/[^/?#{]+)/i;
const API_ID_LINK = /^https:\/\/api\.github\.com\.?(?::443)?\/repositories\/(\d+)/i;
const WEB_LINK = new RegExp(`^https://github\\.com\\.?(?::443)?/(?!${ACCOUNTS})([^/?#]+/[^/?#]+)/${WEB_PAGES}(?:[/?#]|$)`, 'i');
/** The repository itself, as a page or as an address for git. */
const GIT_LINK = new RegExp(`^(?:(?:https|git|ssh)://(?:[^/@]*@)?|git@)github\\.com\\.?(?::443)?[/:](?!${ACCOUNTS})([^/?#\\s]+/[^/?#\\s]+?)(?:\\.git)?/?(?:[?#].*)?$`, 'i');

export interface ReadScope {
  /** The repository the read is for. */
  repo: string;
  /** Its number, which GitHub uses in some links. */
  id?: unknown;
  /** Whether content of this other repository may be shown. */
  shows: (repo: string) => boolean;
  /** Whether the other repository may be shown when GitHub itself says that it is public. */
  showsPublic: (repo: string) => boolean;
}

/** The answer as the agent may see it: a copy, with credentials removed and other repositories left out. */
export function filterRead(answer: unknown, scope: ReadScope): unknown {
  const own = scope.repo.toLowerCase();
  const visible = (name: string, open: ReadonlySet<string>) => name === own || open.has(name) || scope.shows(name);
  /** A repository named by a link, `#ID` when GitHub used a number, null when the link names none. */
  const linked = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const name = (API_LINK.exec(value) ?? WEB_LINK.exec(value) ?? GIT_LINK.exec(value))?.[1];
    if (name) return name.toLowerCase();
    const id = API_ID_LINK.exec(value)?.[1];
    return id ? (id === String(scope.id) ? own : `#${id}`) : null;
  };
  const named = (value: unknown): string | null => {
    if (typeof value === 'string') return REPO_RE.test(value) ? value.toLowerCase() : null;
    if (!isObj(value)) return null;
    const name = typeof value.full_name === 'string' ? value.full_name : value.nameWithOwner;
    if (typeof name === 'string') return name.toLowerCase();
    const link = linked(value.url) ?? linked(value.html_url);
    if (link) return link;
    const owner = isObj(value.owner) ? value.owner.login : undefined;
    return typeof value.name === 'string' && typeof owner === 'string' ? `${owner}/${value.name}`.toLowerCase() : null;
  };
  /** Every repository this entry says it belongs to. */
  const belongsTo = (entry: Obj): string[] => {
    const found = [named(entry.repository), linked(entry.repository_url), linked(entry.url),
      typeof entry.full_name === 'string' || typeof entry.nameWithOwner === 'string' ? named(entry) : null].filter(name => name !== null);
    const page = found.length ? null : linked(entry.html_url) ?? linked(entry.clone_url) ?? linked(entry.git_url) ?? linked(entry.ssh_url);
    return page === null ? found : [page];
  };
  /** Repositories in this entry that GitHub calls public. "internal" ones are private to their company. */
  const isPublic = (value: unknown): value is Obj => isObj(value) && value.private === false && (value.visibility === undefined || value.visibility === 'public');

  const link = (key: string, value: string, open: ReadonlySet<string>): string | null => {
    const target = WRITTEN_BY_PEOPLE.has(key) ? null : linked(value);
    return target !== null && !visible(target, open) ? null : linkWithoutCredential(value, true);
  };
  const foreignWorkflow = (path: unknown, open: ReadonlySet<string>) => {
    const name = typeof path === 'string' ? WORKFLOW_FILE.exec(path)?.[1].toLowerCase() : undefined;
    return name !== undefined && !visible(name, open);
  };
  const visit = (value: unknown, open: ReadonlySet<string>, links: boolean): unknown => {
    if (Array.isArray(value)) return value.map(entry => visit(entry, open, links));
    if (!isObj(value)) return value;
    // A pull request names its repository only as its base.
    for (const candidate of [value, value.repository, isObj(value.base) ? value.base.repo : undefined]) {
      if (!isPublic(candidate)) continue;
      const name = typeof candidate.full_name === 'string' ? candidate.full_name.toLowerCase() : null;
      if (name && scope.showsPublic(name)) open = new Set([...open, name]);
    }
    if (belongsTo(value).some(name => !visible(name, open))) return { ...REDACTED };
    const kept: [string, unknown][] = [];
    for (const [key, field] of Object.entries(value)) {
      if (key === 'temp_clone_token') continue;
      // Names and values that the organization chose itself.
      if (key === 'custom_properties') { kept.push([key, field]); continue; }
      if (key === 'referenced_workflows' && Array.isArray(field)) {
        kept.push([key, field.map(entry => foreignWorkflow(isObj(entry) ? entry.path : null, open) ? { ...REDACTED } : visit(entry, open, false))]);
        continue;
      }
      // Only a run (workflow_id) or a workflow has such a path; a file of this repository may be called the same.
      if (key === 'path' && ('workflow_id' in value || 'badge_url' in value || ('id' in value && 'state' in value)) && foreignWorkflow(field, open)) { kept.push([key, null]); continue; }
      if (Array.isArray(field) && LINK_FIELD.test(key)) { kept.push([key, field.map(entry => typeof entry === 'string' ? link(key, entry, open) : visit(entry, open, false))]); continue; }
      if (typeof field !== 'string') { kept.push([key, visit(field, open, key === '_links')]); continue; }
      if (HTML_FIELD.test(key) && !links) { kept.push([key, textWithoutCredentials(field)]); continue; }
      if (!links && !LINK_FIELD.test(key)) { kept.push([key, field]); continue; }
      kept.push([key, link(key, field, open)]);
    }
    const result = Object.fromEntries(kept);
    // A fork network shares its commits, so the number of a hidden one could be read under this repository's name.
    if (value.commit_url && result.commit_url === null && 'commit_id' in result) result.commit_id = null;
    return result;
  };
  return visit(answer, new Set(), false);
}
