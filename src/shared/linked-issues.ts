/** Every issue GitHub links to a pull request, and the subset linked by hand in the Development sidebar. */
export const PR_LINKS_QUERY = `query PrLinks($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
  number url baseRefName
  all:closingIssuesReferences(first:50){totalCount nodes{number title state url repository{nameWithOwner}}}
  manual:closingIssuesReferences(first:50,userLinkedOnly:true){nodes{number repository{nameWithOwner}}}
}}}`;

/** gh-gate's own name for that query as a repository read; GitHub's REST API has no such route. */
export const linkedIssuesPath = (repo: string, number: number): string => `repos/${repo}/pulls/${number}/linked-issues`;
export function linkedIssuesRead(path: string): { owner: string; name: string; number: number } | null {
  const match = /^repos\/([^/?]+)\/([^/?]+)\/pulls\/([1-9]\d*)\/linked-issues$/.exec(path);
  return match && { owner: match[1], name: match[2], number: Number(match[3]) };
}

/** GitHub's answer without issues of other repositories: the read was allowed for this one. `totalCount` keeps them. */
export function linkedIssuesResult(response: any, repo: string): unknown {
  if (!response || typeof response !== 'object' || (Array.isArray(response.errors) && response.errors.length) || !response.data) throw new Error('GitHub did not return the linked issues of this pull request');
  const pull = response.data.repository?.pullRequest;
  if (!pull) return { repository: { pullRequest: null } };
  const here = (list: any) => ({ ...(Number.isSafeInteger(list?.totalCount) ? { totalCount: list.totalCount } : {}),
    nodes: (Array.isArray(list?.nodes) ? list.nodes : []).filter((n: any) => String(n?.repository?.nameWithOwner).toLowerCase() === repo.toLowerCase()) });
  return { repository: { pullRequest: { number: pull.number, url: pull.url, baseRefName: pull.baseRefName, all: here(pull.all), manual: here(pull.manual) } } };
}
