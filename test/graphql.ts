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
  /** Another repository than the fixtures'; only the account-wide search reaches it. */
  repo?: string;
  projects?: Array<{ id: string; title: string; closed?: boolean }>;
}

export interface GraphqlPull {
  head: string;
  /** What GitHub says it can do: "MERGEABLE" unless a test says otherwise. */
  mergeable?: string;
  checks: Array<{ name: string; status: string; conclusion: string | null }>;
  reviews?: object[];
  comments?: object[];
  threads?: object[];
}

/** A pull request as REST lists it. */
export interface FakeRestPull {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
  draft: boolean;
  body: string | null;
  created_at: string;
  updated_at: string;
  head: { ref: string; sha: string; repo?: { full_name: string } | null };
  base: { sha: string };
}

export const restPull = (number: number, patch: Partial<FakeRestPull> = {}): FakeRestPull => ({
  number,
  html_url: `https://github.com/me/app/pull/${number}`,
  state: "open",
  merged_at: null,
  draft: false,
  body: `Closes #${number}`,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  head: { ref: `thruline/${number}`, sha: `head${number}` },
  base: { sha: "base" },
  ...patch,
});

/** GitHub's `repos/{repo}/pulls` list: newest update first, a page of `per_page`. */
export function restPulls(path: string, pulls: readonly FakeRestPull[]): string {
  const query = new URLSearchParams(path.split("?")[1]);
  const size = Number(query.get("per_page") ?? 30);
  const page = Number(query.get("page") ?? 1);
  const wanted = pulls.filter((pull) => query.get("state") === "all" || query.get("state") === pull.state);
  const ordered = query.get("sort") === "updated"
    ? [...wanted].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.number - a.number)
    : [...wanted].sort((a, b) => b.number - a.number);
  return JSON.stringify(ordered.slice((page - 1) * size, page * size));
}

/** The answer to the query that looks pull requests up by branch and by closing reference. */
function lookUp(query: string, repo: string, pulls: readonly FakeRestPull[]): string {
  const node = (pull: FakeRestPull) => ({
    number: pull.number,
    url: pull.html_url,
    state: pull.merged_at ? "MERGED" : pull.state === "open" ? "OPEN" : "CLOSED",
    isDraft: pull.draft,
    isCrossRepository: (pull.head.repo?.full_name ?? repo).toLowerCase() !== repo.toLowerCase(),
    headRefOid: pull.head.sha,
    baseRefOid: pull.base.sha,
    headRefName: pull.head.ref,
    body: pull.body,
    createdAt: pull.created_at,
    updatedAt: pull.updated_at,
    mergedAt: pull.merged_at,
  });
  const newest = (found: FakeRestPull[]) =>
    found.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 10).map(node);
  const found: Record<string, unknown> = {};
  for (const [, alias, ref] of query.matchAll(/(b\d+): pullRequests\(headRefName: ("[^"]*")/g)) {
    found[alias!] = { nodes: newest(pulls.filter((pull) => pull.head.ref === JSON.parse(ref!))) };
  }
  for (const [, alias, number] of query.matchAll(/(c\d+): issue\(number: (\d+)\)/g)) {
    const closes = new RegExp(`\\b(?:closes|fixes|resolves) #${number}\\b`, "i");
    found[alias!] = { closedByPullRequestsReferences: { nodes: newest(pulls.filter((pull) => closes.test(pull.body ?? ""))) } };
  }
  return JSON.stringify({ data: { repository: found } });
}

export function graphql(
  args: string[],
  issues: GraphqlIssue[],
  pulls: ReadonlyMap<number, GraphqlPull> = new Map(),
  lookups: readonly FakeRestPull[] = [],
  /** The repository every issue of the fixtures is in, for the account-wide search that names none. */
  searchRepo = "me/app",
): string {
  // Whoever is signed in, whom every issue of the fixtures is assigned to.
  if (args[1] === "user") return JSON.stringify({ login: "tester" });
  const value = (name: string) =>
    args.find((arg, i) => (args[i - 1] === "-f" || args[i - 1] === "-F") && arg.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  const repo = value("owner") ? `${value("owner")}/${value("name")}` : searchRepo;
  if (value("query")!.includes("headRefName:")) return lookUp(value("query")!, repo, lookups);
  if (value("query")!.includes("pullRequest(number:")) {
    const asked = [...value("query")!.matchAll(/(p\d+): pullRequest\(number: (\d+)\)/g)];
    const found = Object.fromEntries(asked.map(([, alias, number]) => {
      const pull = pulls.get(Number(number));
      const contexts = pull && {
        pageInfo: { hasNextPage: false, endCursor: "" },
        nodes: pull.checks.map((check) => ({ ...check, detailsUrl: `https://ci/${check.name}` })),
      };
      const page = (nodes: object[] = []) => ({ pageInfo: { hasNextPage: false, endCursor: "" }, nodes });
      const failed = pull?.checks.some((check) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED"].includes(check.conclusion ?? ""));
      const running = pull?.checks.some((check) => check.status !== "COMPLETED");
      const state = !pull?.checks.length ? undefined : failed ? "FAILURE" : running ? "PENDING" : "SUCCESS";
      return [alias, pull && {
        headRefOid: pull.head,
        mergeable: pull.mergeable ?? "MERGEABLE",
        commits: { nodes: [{ commit: { statusCheckRollup: { state, contexts } } }] },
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
    repository: issue.repo ? { nameWithOwner: issue.repo } : repository,
  });
  const blockedBy = (issue: GraphqlIssue) =>
    ({ pageInfo: { hasNextPage: false }, nodes: (issue.blockedBy ?? []).map((n) => ref(find(n))) });
  const node = (issue: GraphqlIssue) => ({
    ...ref(issue),
    blockedBy: blockedBy(issue),
    title: issue.title ?? "Dark mode",
    url: `https://github.com/${issue.repo ?? repo}/issues/${issue.number}`,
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
  if (value("query")!.includes("search(")) {
    // The account-wide read: issues assigned to the signed-in user, in any repository.
    const wanted = /state:(\w+)/.exec(value("q") ?? "")?.[1]?.toUpperCase();
    const all = issues.filter((i) => i.state === wanted);
    const from = Number(value("cursor") ?? 0);
    const to = from + Number(value("size"));
    return JSON.stringify({ data: { search: { pageInfo: { hasNextPage: to < all.length, endCursor: String(to) }, nodes: all.slice(from, to).map(node) } } });
  }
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
            .filter((issue) => issue.state === /states: \[(\w+)\]/.exec(value("query")!)![1])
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
