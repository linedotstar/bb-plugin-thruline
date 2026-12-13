// Answers the two GraphQL queries the plugin sends, from a list of fake issues.
export interface GraphqlIssue {
  number: number;
  title?: string;
  state: string;
  stateReason?: string | null;
  labels: string[];
  parent?: number;
  /** Null for a deleted account. */
  author?: string | null;
  createdAt?: string;
  blockedBy?: number[];
}

export function graphql(args: string[], issues: GraphqlIssue[]): string {
  const value = (name: string) =>
    args.find((arg, i) => (args[i - 1] === "-f" || args[i - 1] === "-F") && arg.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  const repo = `${value("owner")}/${value("name")}`;
  const repository = { nameWithOwner: repo };
  const find = (number: number) => issues.find((issue) => issue.number === number)!;
  const labels = (issue: GraphqlIssue) => ({ nodes: issue.labels.map((name) => ({ name })) });
  const ref = (issue: GraphqlIssue) => ({
    number: issue.number,
    state: issue.state,
    stateReason: issue.stateReason ?? null,
    repository,
  });
  const blockedBy = (issue: GraphqlIssue) =>
    ({ pageInfo: { hasNextPage: false }, nodes: (issue.blockedBy ?? []).map((n) => ref(find(n))) });
  const node = (issue: GraphqlIssue) => ({
    ...ref(issue),
    blockedBy: blockedBy(issue),
    title: issue.title ?? "Dark mode",
    url: `https://github.com/${repo}/issues/${issue.number}`,
    author: issue.author === null ? null : { login: issue.author ?? "octocat" },
    createdAt: issue.createdAt ?? "2026-01-01T00:00:00Z",
    labels: labels(issue),
    parent: issue.parent === undefined
      ? null
      : { number: issue.parent, repository, labels: labels(find(issue.parent)) },
    subIssues: {
      nodes: issues
        .filter((sub) => sub.parent === issue.number)
        .map((sub) => ({
          ...ref(sub),
          title: sub.title ?? "Part",
          url: `https://github.com/${repo}/issues/${sub.number}`,
          blockedBy: blockedBy(sub),
        })),
    },
  });
  const state = /states: \[(\w+)\]/.exec(value("query")!)?.[1];
  const found = state
    ? { issues: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: issues.filter((i) => i.state === state).map(node) } }
    : { issue: node(find(Number(value("number")))) };
  return JSON.stringify({ data: { repository: found } });
}
