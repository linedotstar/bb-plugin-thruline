// The code host: GitHub pull requests, their checks and reviews. Which issues a
// pull request closes is the tracker's to say.
import type { Reads, RunGh } from "./gh";
import { issuesClosedBy, referencedIssue } from "./tracker";

export interface PullRequest {
  number: number;
  url: string;
  state: "draft" | "open" | "merged";
  checks: "failing" | "pending" | "ok";
  changesRequested: boolean;
  /** Commit at the tip of the branch. */
  head: string;
  baseSha: string;
  fork: boolean;
  /** "unknown" while GitHub is still working it out. */
  mergeable: "clean" | "conflicting" | "unknown";
  /** The head's checks by name, or null when they were not read. */
  checkRuns: Check[] | null;
  /** Reviews and comments, without those of resolved conversations and Thruline's replies. Unset when not read. */
  comments?: PrComment[];
}

export interface PrComment {
  id: string;
  /** A review, a comment on a line or one in the pull request's conversation. */
  kind: "review" | "inline" | "comment";
  author: string;
  /** GitHub marks the author as a bot. */
  bot: boolean;
  body: string;
  /** When it was posted, in milliseconds. */
  at: number;
  changesRequested: boolean;
  file: string | null;
  line: number | null;
  /** For an inline comment, the comment its conversation started with, which a reply goes under. */
  replyTo: string | null;
}

export interface Check {
  name: string;
  url: string;
  finished: boolean;
  failed: boolean;
}

/** "owner/repo" for a GitHub remote URL, otherwise null. */
export function repoFromRemote(url: string | null | undefined): string | null {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
    url ?? "",
  );
  return match ? `${match[1]}/${match[2]}` : null;
}

// What threads are told to do with pull requests.

/** Shows what an unpushed commit changes from the default branch, without checking it out. */
export const fetchCommands = (repo: string, sha: string) => ({
  diff: `base="$(gh repo view ${repo} --json defaultBranchRef --jq .defaultBranchRef.name)" && git fetch origin "$base" && git diff "origin/$base...${sha}"`,
  show: `git show ${sha}:<path>`,
});

export const pushCommand = (sha: string, branch: string): string => `git push origin ${sha}:refs/heads/${branch}`;

export const openCommand = (repo: string, branch: string): string =>
  `gh pr create --repo ${repo} --head ${branch} --body-file -`;

export const EDIT_COMMAND = "gh pr edit";

// Reading.

const PR_FIELDS = "number,url,state,isDraft,reviewDecision,statusCheckRollup,closingIssuesReferences,headRefOid,baseRefOid,isCrossRepository,mergeable";

interface RawPullRequest {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headRefOid: string;
  baseRefOid: string;
  isCrossRepository: boolean;
  mergeable?: string;
  reviewDecision: string | null;
  // Check runs carry status and conclusion; commit statuses carry state.
  statusCheckRollup: Array<{ status?: string; conclusion?: string; state?: string }> | null;
  closingIssuesReferences: Array<{ number: number; url: string }>;
}

interface RestPullRequest {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
  draft: boolean;
  body: string | null;
  head: { sha: string; repo?: { full_name?: string } | null };
  base: { sha: string };
}

// REST has neither a rolled-up check state nor a review decision. This costs 2 points.
const CHECKS_AND_REVIEWS = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
  pullRequests(first: 100, states: OPEN, orderBy: { field: CREATED_AT, direction: DESC }) { nodes {
    number headRefOid mergeable
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    latestOpinionatedReviews(first: 100, writersOnly: true) { nodes { state } }
  } } } }`;

interface OpenPullRequest {
  number: number;
  headRefOid: string;
  mergeable?: string;
  commits: { nodes: Array<{ commit: { statusCheckRollup: { state: string } | null } }> };
  latestOpinionatedReviews: { nodes: Array<{ state: string }> } | null;
}

function rolledUp(state: string | undefined): PullRequest["checks"] {
  if (state === "FAILURE" || state === "ERROR") return "failing";
  return state === "PENDING" || state === "EXPECTED" ? "pending" : "ok";
}

const mergeability = (value: string | undefined): PullRequest["mergeable"] =>
  value === "MERGEABLE" ? "clean" : value === "CONFLICTING" ? "conflicting" : "unknown";

// The checks by name, since the rolled-up state can read as failing while others
// still run, and what was said on the pull request. Pull requests share a query:
// 1 of them costs 1 point and 20 cost 7.
const CHECK_BATCH = 20;

/** Starts a Thruline reply, which carries the user's account. */
const REPLY_MARKER = "<!-- thruline -->";

const AUTHOR = "author { __typename login }";
const PAGE = "pageInfo { hasNextPage endCursor }";

const after = (cursor: string | null) => (cursor ? `, after: ${JSON.stringify(cursor)}` : "");

/** What is read of each pull request, a page at a time. */
const PARTS = {
  checks: (cursor: string | null) =>
    `commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100${after(cursor)}) { ${PAGE} nodes {
      ... on CheckRun { name detailsUrl status conclusion }
      ... on StatusContext { context targetUrl state }
    } } } } } }`,
  reviews: (cursor: string | null) =>
    `reviews(first: 100, states: [APPROVED, CHANGES_REQUESTED, COMMENTED]${after(cursor)}) { ${PAGE} nodes { id state body submittedAt ${AUTHOR} } }`,
  comments: (cursor: string | null) =>
    `comments(first: 100${after(cursor)}) { ${PAGE} nodes { id body createdAt ${AUTHOR} } }`,
  // Each conversation counts against the query's cost, its comments do not.
  reviewThreads: (cursor: string | null) =>
    `reviewThreads(first: 30${after(cursor)}) { ${PAGE} nodes { isResolved path line originalLine comments(last: 100) { nodes {
      id replyTo { fullDatabaseId } fullDatabaseId state body createdAt publishedAt ${AUTHOR}
    } } } }`,
};
type Part = keyof typeof PARTS;
/** The parts still to be read, each with where to go on from. */
type Cursors = Partial<Record<Part, string | null>>;
const FIRST_PAGES: Cursors = { checks: null, reviews: null, comments: null, reviewThreads: null };

const pullRequestQuery = (number: number, cursors: Cursors) =>
  `p${number}: pullRequest(number: ${number}) { headRefOid ${
    (Object.entries(cursors) as Array<[Part, string | null]>).map(([part, cursor]) => PARTS[part](cursor)).join("\n")
  } }`;

/** A check run, or a commit status, which has a context and a state. */
interface RawCheck {
  name?: string;
  detailsUrl?: string | null;
  status?: string;
  conclusion?: string | null;
  context?: string;
  targetUrl?: string | null;
  state?: string;
}

interface Connection<T> {
  pageInfo: { hasNextPage: boolean; endCursor: string };
  nodes: T[];
}

interface RawComment {
  id: string;
  body: string;
  /** Null for a deleted account. */
  author: { __typename: string; login: string } | null;
  createdAt?: string;
  publishedAt?: string | null;
  submittedAt?: string | null;
  state?: string;
  fullDatabaseId?: string;
  replyTo?: { fullDatabaseId: string } | null;
}

interface RawThread {
  isResolved: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  comments: { nodes: RawComment[] };
}

interface CheckedPullRequest {
  headRefOid: string;
  commits?: { nodes: Array<{ commit: { statusCheckRollup: { contexts: Connection<RawCheck> } | null } }> };
  reviews?: Connection<RawComment>;
  comments?: Connection<RawComment>;
  reviewThreads?: Connection<RawThread>;
}

function toComment(
  raw: RawComment,
  kind: PrComment["kind"],
  where: Partial<Pick<PrComment, "file" | "line" | "replyTo">> = {},
): PrComment[] {
  if (!raw.author || raw.body.startsWith(REPLY_MARKER)) return [];
  return [{
    id: raw.id,
    kind,
    author: raw.author.login,
    bot: raw.author.__typename === "Bot",
    body: raw.body,
    at: Date.parse(raw.submittedAt ?? raw.publishedAt ?? raw.createdAt ?? ""),
    changesRequested: raw.state === "CHANGES_REQUESTED",
    file: null,
    line: null,
    replyTo: null,
    ...where,
  }];
}

/** What one page says. A review with no text that requests nothing says nothing. */
const commentsOf = (node: CheckedPullRequest): PrComment[] => [
  ...(node.reviews?.nodes ?? [])
    .filter((raw) => raw.state === "CHANGES_REQUESTED" || raw.body.trim())
    .flatMap((raw) => toComment(raw, "review")),
  ...(node.comments?.nodes ?? []).flatMap((raw) => toComment(raw, "comment")),
  ...(node.reviewThreads?.nodes ?? []).filter((thread) => !thread.isResolved).flatMap((thread) =>
    thread.comments.nodes
      // A pending comment is part of a review its author has not submitted.
      .filter((raw) => raw.state !== "PENDING")
      .flatMap((raw) => toComment(raw, "inline", {
        file: thread.path,
        line: thread.line ?? thread.originalLine,
        replyTo: raw.replyTo?.fullDatabaseId ?? raw.fullDatabaseId!,
      })),
  ),
];

/** Where to go on from, or null when everything has been read. */
function nextPages(node: CheckedPullRequest): Cursors | null {
  const connections = {
    checks: node.commits?.nodes[0]?.commit.statusCheckRollup?.contexts,
    reviews: node.reviews,
    comments: node.comments,
    reviewThreads: node.reviewThreads,
  };
  const more = Object.entries(connections).flatMap(([part, found]) =>
    found?.pageInfo.hasNextPage ? [[part, found.pageInfo.endCursor]] : [],
  );
  return more.length > 0 ? Object.fromEntries(more) as Cursors : null;
}

const FAILED = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];

function checksOf(raw: RawPullRequest): PullRequest["checks"] {
  const checks = raw.statusCheckRollup ?? [];
  if (checks.some((c) => FAILED.includes(c.conclusion || c.state || ""))) return "failing";
  const running = checks.some((c) => (c.status ? c.status !== "COMPLETED" : c.state === "PENDING" || c.state === "EXPECTED"));
  return running ? "pending" : "ok";
}

const toCheck = (raw: RawCheck): Check => ({
  name: raw.name ?? raw.context ?? "",
  url: raw.detailsUrl ?? raw.targetUrl ?? "",
  finished: raw.status ? raw.status === "COMPLETED" : raw.state !== "PENDING" && raw.state !== "EXPECTED",
  failed: FAILED.includes(raw.conclusion || raw.state || ""),
});

/**
 * `rest` chooses the REST reads, which the real `gh` uses. `units` names the
 * issues with work under way, whose pull requests' checks and comments are read.
 */
export function githubCodeHost(
  run: RunGh,
  reads: Reads,
  rest: boolean,
  units: (repo: string) => ReadonlySet<string> = () => new Set(),
) {
  async function addChecksAndReviews(repo: string, found: Map<string, PullRequest>): Promise<void> {
    const [owner, name] = repo.split("/") as [string, string];
    const out = await run([
      "api", "graphql", "-f", `query=${CHECKS_AND_REVIEWS}`, "-f", `owner=${owner}`, "-f", `name=${name}`,
    ]);
    const { data } = JSON.parse(out) as { data: { repository: { pullRequests: { nodes: OpenPullRequest[] } } } };
    const open = new Map(data.repository.pullRequests.nodes.map((node) => [node.number, node]));
    for (const pr of found.values()) {
      const node = pr.state === "merged" ? undefined : open.get(pr.number);
      if (!node) continue;
      // A push between the two reads: what was read is not about this head.
      pr.checks = node.headRefOid === pr.head
        ? rolledUp(node.commits.nodes[0]?.commit.statusCheckRollup?.state)
        : "pending";
      pr.changesRequested = node.latestOpinionatedReviews?.nodes.some((r) => r.state === "CHANGES_REQUESTED") ?? false;
      if (node.headRefOid === pr.head) pr.mergeable = mergeability(node.mergeable);
    }
  }

  async function addDetails(repo: string, found: Map<string, PullRequest>): Promise<void> {
    const [owner, name] = repo.split("/") as [string, string];
    const wanted = units(repo);
    const queue = [...found]
      .filter(([issue, pr]) => wanted.has(issue) && pr.state !== "merged" && !pr.fork)
      .map(([, pr]) => ({ pr, cursors: FIRST_PAGES, runs: [] as Check[], comments: [] as PrComment[] }));
    while (queue.length > 0) {
      // A pull request that closes two issues is asked for once.
      const batch = new Map<number, typeof queue>();
      while (queue.length > 0 && (batch.size < CHECK_BATCH || batch.has(queue[0]!.pr.number))) {
        const next = queue.shift()!;
        batch.set(next.pr.number, [...(batch.get(next.pr.number) ?? []), next]);
      }
      const out = await run([
        "api", "graphql", "-f",
        `query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
          ${[...batch].map(([number, [first]]) => pullRequestQuery(number, first!.cursors)).join("\n")} } }`,
        "-f", `owner=${owner}`, "-f", `name=${name}`,
      ]);
      const { data } = JSON.parse(out) as { data: { repository: Record<string, CheckedPullRequest | null> } };
      for (const [number, entries] of batch) {
        const node = data.repository[`p${number}`];
        for (const entry of entries) {
          // Pushed to since it was listed: what was read is not about this head.
          if (!node || node.headRefOid !== entry.pr.head) continue;
          const contexts = node.commits?.nodes[0]?.commit.statusCheckRollup?.contexts;
          entry.runs.push(...(contexts?.nodes.map(toCheck) ?? []));
          entry.comments.push(...commentsOf(node));
          const cursors = nextPages(node);
          if (cursors) queue.push({ ...entry, cursors });
          else Object.assign(entry.pr, { checkRuns: entry.runs, comments: entry.comments });
        }
      }
    }
  }

  async function restPullRequests(repo: string): Promise<Map<string, PullRequest> | null> {
    const found = new Map<string, PullRequest>();
    let anyOpen = false;
    for (let page = 1; ; page++) {
      const out = await run(["api", `repos/${repo}/pulls?state=all&per_page=100&page=${page}`]);
      let raw: RestPullRequest[];
      try { raw = JSON.parse(out) as RestPullRequest[]; } catch { return null; }
      if (!Array.isArray(raw)) return null;
      for (const pr of raw) {
        if (pr.state === "closed" && !pr.merged_at) continue;
        anyOpen ||= pr.state === "open";
        const state = pr.merged_at ? "merged" : pr.draft ? "draft" : "open";
        const fork = (pr.head.repo?.full_name ?? repo).toLowerCase() !== repo.toLowerCase();
        for (const issue of issuesClosedBy(repo, pr.body)) {
          if (found.has(issue)) continue;
          found.set(issue, {
            number: pr.number,
            url: pr.html_url,
            state,
            checks: "ok",
            changesRequested: false,
            head: pr.head.sha,
            baseSha: pr.base.sha,
            fork,
            mergeable: "unknown",
            checkRuns: null,
          });
        }
      }
      if (raw.length < 100) break;
    }
    if (anyOpen) await addChecksAndReviews(repo, found);
    return found;
  }

  /** The pull request to show for each issue of this repository that one closes. */
  async function pullRequests(repo: string): Promise<Map<string, PullRequest>> {
    return reads.cached(`${repo}:pullRequests`, async () => {
      const found = (rest ? await restPullRequests(repo) : null) ?? await listPullRequests(repo);
      await addDetails(repo, found);
      return found;
    });
  }

  async function listPullRequests(repo: string): Promise<Map<string, PullRequest>> {
    const out = await run(["pr", "list", "--repo", repo, "--state", "all", "--limit", "100", "--json", PR_FIELDS]);
    // An open PR beats a merged one, then the newest wins. Abandoned PRs are left out.
    const ordered = (JSON.parse(out) as RawPullRequest[])
      .filter((raw) => raw.state !== "CLOSED")
      .sort((a, b) => Number(b.state === "OPEN") - Number(a.state === "OPEN") || b.number - a.number);
    const found = new Map<string, PullRequest>();
    for (const raw of ordered) {
      for (const reference of raw.closingIssuesReferences) {
        const issue = referencedIssue(repo, reference);
        if (issue === null || found.has(issue)) continue;
        found.set(issue, {
          number: raw.number,
          url: raw.url,
          state: raw.state === "MERGED" ? "merged" : raw.isDraft ? "draft" : "open",
          checks: checksOf(raw),
          changesRequested: raw.reviewDecision === "CHANGES_REQUESTED",
          head: raw.headRefOid,
          baseSha: raw.baseRefOid,
          fork: raw.isCrossRepository,
          mergeable: mergeability(raw.mergeable),
          checkRuns: null,
        });
      }
    }
    return found;
  }

  /** Whether the user can write to the repository. Throws when that cannot be read. */
  async function canWrite(repo: string, login: string): Promise<boolean> {
    const out = await run(["api", `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`]);
    return ["admin", "write"].includes((JSON.parse(out) as { permission: string }).permission);
  }

  /** Posts under an inline comment, or else on the pull request. Returns the new comment's ID. */
  async function reply(repo: string, pr: number, replyTo: string | null, text: string): Promise<string> {
    const path = replyTo
      ? `repos/${repo}/pulls/${pr}/comments/${replyTo}/replies`
      : `repos/${repo}/issues/${pr}/comments`;
    // -f takes the text as it is; -F would read a file named by a leading "@".
    const out = await run(["api", "--method", "POST", path, "-f", `body=${REPLY_MARKER}\n${text}`]);
    reads.invalidate(repo);
    return (JSON.parse(out) as { node_id: string }).node_id;
  }

  return { pullRequests, canWrite, reply };
}
