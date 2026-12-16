// Answers the GraphQL queries the plugin sends, from lists of fake issues and pull requests.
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
  closedAt?: string | null;
  blockedBy?: number[];
  projects?: Array<{ id: string; title: string; closed?: boolean }>;
}

export interface GraphqlPull {
  head: string;
  checks: Array<{ name: string; status: string; conclusion: string | null }>;
  reviews?: object[];
  comments?: object[];
  threads?: object[];
}

export function graphql(
  args: string[],
  issues: GraphqlIssue[],
  pulls: ReadonlyMap<number, GraphqlPull> = new Map(),
): string {
  // Whoever is signed in, whom every issue of the fixtures is assigned to.
  if (args[1] === "user") return JSON.stringify({ login: "tester" });
  const value = (name: string) =>
    args.find((arg, i) => (args[i - 1] === "-f" || args[i - 1] === "-F") && arg.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  const repo = `${value("owner")}/${value("name")}`;
  if (value("query")!.includes("pullRequest(number:")) {
    const asked = [...value("query")!.matchAll(/(p\d+): pullRequest\(number: (\d+)\)/g)];
    const found = Object.fromEntries(asked.map(([, alias, number]) => {
      const pull = pulls.get(Number(number));
      const contexts = pull && {
        pageInfo: { hasNextPage: false, endCursor: "" },
        nodes: pull.checks.map((check) => ({ ...check, detailsUrl: `https://ci/${check.name}` })),
      };
      const page = (nodes: object[] = []) => ({ pageInfo: { hasNextPage: false, endCursor: "" }, nodes });
      return [alias, pull && {
        headRefOid: pull.head,
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] },
        reviews: page(pull.reviews),
        comments: page(pull.comments),
        reviewThreads: page(pull.threads),
      }];
    }));
    return JSON.stringify({ data: { repository: found } });
  }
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
    closedAt: issue.closedAt ?? null,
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
          labels: labels(sub),
          blockedBy: blockedBy(sub),
        })),
    },
  });
  const connection = (nodes: object[]) => ({ pageInfo: { hasNextPage: false, endCursor: "" }, nodes });
  if (value("query")!.includes("projectItems(")) {
    const size = Number(/projectItems\(first: (\d+)/.exec(value("query")!)![1]);
    // A cursor is how many came before.
    const items = (issue: GraphqlIssue, from: number) => ({
      pageInfo: { hasNextPage: from + size < (issue.projects ?? []).length, endCursor: String(from + size) },
      nodes: (issue.projects ?? []).slice(from, from + size).map((project) => ({ project: { closed: false, ...project } })),
    });
    const repository = value("number")
      ? { issue: { projectItems: items(issues.find((i) => i.number === Number(value("number")))!, Number(value("cursor"))) } }
      : {
          issues: connection(issues
            .filter((issue) => issue.state === "OPEN")
            .map((issue) => ({ number: issue.number, projectItems: items(issue, 0) }))),
        };
    return JSON.stringify({ data: { repository } });
  }
  const state = /states: \[(\w+)\]/.exec(value("query")!)?.[1];
  const page = () => {
    const all = issues.filter((i) => i.state === state);
    const from = Number(value("cursor") ?? 0);
    const to = from + Number(value("size"));
    return { pageInfo: { hasNextPage: to < all.length, endCursor: String(to) }, nodes: all.slice(from, to).map(node) };
  };
  const found = state ? { issues: page() } : { issue: node(find(Number(value("number")))) };
  return JSON.stringify({ data: { repository: found } });
}
