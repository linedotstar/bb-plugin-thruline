// The code host: GitHub pull requests, their checks and reviews. Which issues a
// pull request closes is the tracker's to say.
import { z } from "zod";
import type { Reads, RunGh } from "./gh";
import { dialectFor, localDialect } from "./dialect";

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

const checkSchema = z.object({
  name: z.string(), url: z.string(), finished: z.boolean(), failed: z.boolean(),
}) satisfies z.ZodType<Check>;

const commentSchema = z.object({
  id: z.string(), kind: z.enum(["review", "inline", "comment"]), author: z.string(), bot: z.boolean(),
  body: z.string(), at: z.number(), changesRequested: z.boolean(),
  file: z.string().nullable(), line: z.number().nullable(), replyTo: z.string().nullable(),
}) satisfies z.ZodType<PrComment>;

/** The shape of a stored pull request, to tell a usable one from one saved under other types. */
export const pullRequestSchema = z.object({
  number: z.number(), url: z.string(), state: z.enum(["draft", "open", "merged"]),
  checks: z.enum(["failing", "pending", "ok"]), changesRequested: z.boolean(),
  head: z.string(), baseSha: z.string(), fork: z.boolean(),
  mergeable: z.enum(["clean", "conflicting", "unknown"]),
  checkRuns: z.array(checkSchema).nullable(), comments: z.array(commentSchema).optional(),
}) satisfies z.ZodType<PullRequest>;

export interface MergedPull {
  number: number;
  /** The issues of this repository it closes. */
  issues: string[];
  createdAt: number;
  mergedAt: number;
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

const PR_FIELDS = "number,url,state,isDraft,reviewDecision,statusCheckRollup,closingIssuesReferences,body,headRefOid,baseRefOid,isCrossRepository,mergeable";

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
  body?: string | null;
}

interface RestPullRequest {
  number: number;
  html_url: string;
  created_at: string;
  updated_at: string;
  state: "open" | "closed";
  merged_at: string | null;
  draft: boolean;
  body: string | null;
  head: { ref: string; sha: string; repo?: { full_name?: string } | null };
  base: { sha: string };
}

function rolledUp(state: string | undefined): PullRequest["checks"] {
  if (state === "FAILURE" || state === "ERROR") return "failing";
  return state === "PENDING" || state === "EXPECTED" ? "pending" : "ok";
}

const mergeability = (value: string | undefined): PullRequest["mergeable"] =>
  value === "MERGEABLE" ? "clean" : value === "CONFLICTING" ? "conflicting" : "unknown";

// What REST cannot say about a pull request is read by GraphQL, which costs
// points even when nothing has changed. So one is read again only when something
// about it may have, and those to read share a query.
const BATCH = 20;
/** The longest one is left unread, which catches rerun checks and anything else missed. */
export const REFRESH_MS = 5 * 60_000;

/** Starts a Thruline reply, which carries the user's account. */
const REPLY_MARKER = "<!-- thruline -->";

const AUTHOR = "author { __typename login }";
const PAGE = "pageInfo { hasNextPage endCursor }";

const after = (cursor: string | null) => (cursor ? `, after: ${JSON.stringify(cursor)}` : "");

/** What is read of each pull request: the summary at once, the rest a page at a time. */
const PARTS = {
  // REST has neither a rolled-up check state nor a review decision.
  summary: () => `mergeable latestOpinionatedReviews(first: 100, writersOnly: true) { nodes { state } }
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`,
  // The checks by name, since the rolled-up state can read as failing while others still run.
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
/** For the pull request of a unit of work: its checks by name and what was said on it. */
const DETAILS: Cursors = { checks: null, reviews: null, comments: null, reviewThreads: null };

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
  mergeable?: string;
  latestOpinionatedReviews?: { nodes: Array<{ state: string }> } | null;
  commits?: { nodes: Array<{ commit: { statusCheckRollup: { state?: string; contexts?: Connection<RawCheck> } | null } }> };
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

/** What GraphQL says about one pull request. */
interface Answer {
  /** The first page, which the summary is on. */
  first: CheckedPullRequest;
  /** Every page of the details, or null when they were not all read about one head. */
  details: { checkRuns: Check[]; comments: PrComment[] } | null;
}

type Values = Partial<Pick<PullRequest, "checks" | "changesRequested" | "mergeable" | "checkRuns" | "comments">>;

/** Not about `pr.head` when it was pushed to since it was listed. */
function summaryOf({ first }: Answer, head: string): Values {
  const current = first.headRefOid === head;
  return {
    checks: current ? rolledUp(first.commits?.nodes[0]?.commit.statusCheckRollup?.state) : "pending",
    changesRequested: first.latestOpinionatedReviews?.nodes.some((r) => r.state === "CHANGES_REQUESTED") ?? false,
    mergeable: current ? mergeability(first.mergeable) : "unknown",
  };
}

const detailsOf = (answer: Answer | undefined, head: string) =>
  answer?.first.headRefOid === head ? answer.details : null;

/** GitHub will have something new to say without the pull request changing. */
const unsettled = ({ checks, mergeable, checkRuns }: Values): boolean =>
  checks === "pending" || mergeable === "unknown" || (checkRuns?.some((check) => !check.finished) ?? false);

/** What was last read about an open pull request. */
interface Known {
  /** The head, last change and default branch it was read at. */
  seen: string;
  at: number;
  detailed: boolean;
  values: Values;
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
 * What was read is kept in memory, so everything is read again after a restart.
 */
export function githubCodeHost(
  run: RunGh,
  reads: Reads,
  rest: boolean,
  units: (repo: string) => ReadonlySet<string> = () => new Set(),
) {
  const known = new Map<string, Map<number, Known>>();
  let refreshes = 0;

  async function ask(repo: string, wanted: ReadonlyMap<number, Cursors>): Promise<Map<number, Answer>> {
    const [owner, name] = repo.split("/") as [string, string];
    const answers = new Map<number, Answer>();
    const read = new Map<number, NonNullable<Answer["details"]>>();
    const queue = [...wanted];
    while (queue.length > 0) {
      const batch = queue.splice(0, BATCH);
      const out = await run([
        "api", "graphql", "-f",
        `query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
          ${batch.map(([number, cursors]) => pullRequestQuery(number, cursors)).join("\n")} } }`,
        "-f", `owner=${owner}`, "-f", `name=${name}`,
      ]);
      const { data } = JSON.parse(out) as { data: { repository: Record<string, CheckedPullRequest | null> } };
      for (const [number] of batch) {
        const node = data.repository[`p${number}`];
        if (!node) continue;
        const answer = answers.get(number) ?? { first: node, details: null };
        answers.set(number, answer);
        // Pushed to between two pages.
        if (node.headRefOid !== answer.first.headRefOid) continue;
        const details = read.get(number) ?? { checkRuns: [], comments: [] };
        read.set(number, details);
        details.checkRuns.push(...(node.commits?.nodes[0]?.commit.statusCheckRollup?.contexts?.nodes.map(toCheck) ?? []));
        details.comments.push(...commentsOf(node));
        const cursors = nextPages(node);
        if (cursors) queue.push([number, cursors]);
        else answer.details = details;
      }
    }
    return answers;
  }

  /** The open pull requests by number, and whether a unit of work needs their details. */
  function openPullRequests(repo: string, found: Map<string, PullRequest>) {
    const wanted = units(repo);
    const open = new Map<number, { head: string; detailed: boolean; entries: Array<{ pr: PullRequest; unit: boolean }> }>();
    for (const [issue, pr] of found) {
      if (pr.state === "merged") continue;
      const unit = wanted.has(issue) && !pr.fork;
      // A pull request that closes two issues is asked for once.
      const entry = open.get(pr.number) ?? { head: pr.head, detailed: false, entries: [] };
      entry.detailed ||= unit;
      entry.entries.push({ pr, unit });
      open.set(pr.number, entry);
    }
    return open;
  }

  /** Fills in what REST cannot say, from GraphQL or what it said before. */
  async function addSummaries(repo: string, found: Map<string, PullRequest>, updated: Map<number, string>): Promise<void> {
    // A push to the default branch can change what is mergeable without touching a pull request.
    const [tip] = JSON.parse(await run(["api", `repos/${repo}/commits?per_page=1`])) as Array<{ sha: string }>;
    const open = openPullRequests(repo, found);
    const kept = known.get(repo) ?? new Map<number, Known>();
    known.set(repo, kept);
    for (const number of kept.keys()) if (!open.has(number)) kept.delete(number);

    const at = Date.now();
    const seen = (number: number, head: string) => `${head} ${updated.get(number)} ${tip?.sha}`;
    const stale = new Map<number, Cursors>();
    for (const [number, { head, detailed }] of open) {
      const last = kept.get(number);
      if (
        !last || last.seen !== seen(number, head) || (detailed && !last.detailed) || unsettled(last.values) ||
        at - last.at >= REFRESH_MS
      ) stale.set(number, { summary: null, ...(detailed ? DETAILS : {}) });
    }
    const answers = await ask(repo, stale);

    for (const [number, { head, detailed, entries }] of open) {
      let values = kept.get(number)?.values;
      if (stale.has(number)) {
        const answer = answers.get(number);
        if (!answer) {
          kept.delete(number);
          continue;
        }
        const details = detailsOf(answer, head);
        values = { ...summaryOf(answer, head), ...details };
        // What was not all read about this head is asked for again.
        if (answer.first.headRefOid === head && (!detailed || details)) {
          kept.set(number, { seen: seen(number, head), at, detailed, values });
        } else kept.delete(number);
      }
      const { checkRuns = null, comments, ...summary } = values!;
      for (const { pr, unit } of entries) Object.assign(pr, summary, unit && checkRuns && { checkRuns, comments });
    }
  }

  /** For `gh pr list`, which has the summaries but not the details. */
  async function addDetails(repo: string, found: Map<string, PullRequest>): Promise<void> {
    const open = [...openPullRequests(repo, found)].filter(([, { detailed }]) => detailed);
    const answers = await ask(repo, new Map(open.map(([number]) => [number, DETAILS])));
    for (const [number, { head, entries }] of open) {
      const details = detailsOf(answers.get(number), head);
      for (const { pr, unit } of entries) if (unit) Object.assign(pr, details);
    }
  }

  async function restPullRequests(repo: string): Promise<Map<string, PullRequest> | null> {
    const found = new Map<string, PullRequest>();
    const updated = new Map<number, string>();
    let anyOpen = false;
    for (let page = 1; ; page++) {
      const out = await run(["api", `repos/${repo}/pulls?state=all&per_page=100&page=${page}`]);
      let raw: RestPullRequest[];
      try { raw = JSON.parse(out) as RestPullRequest[]; } catch { return null; }
      if (!Array.isArray(raw)) return null;
      for (const pr of raw) {
        if (pr.state === "closed" && !pr.merged_at) continue;
        anyOpen ||= pr.state === "open";
        updated.set(pr.number, pr.updated_at);
        const state = pr.merged_at ? "merged" : pr.draft ? "draft" : "open";
        const fork = (pr.head.repo?.full_name ?? repo).toLowerCase() !== repo.toLowerCase();
        for (const issue of dialectFor(repo).issuesClosedBy(repo, pr.body)) {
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
    if (anyOpen) await addSummaries(repo, found, updated);
    return found;
  }

  /** The pull request to show for each issue of this repository that one closes. */
  async function pullRequests(repo: string): Promise<Map<string, PullRequest>> {
    return reads.cached(`${repo}:pullRequests:${refreshes}`, async () => {
      const fromRest = rest ? await restPullRequests(repo) : null;
      if (fromRest) return fromRest;
      const found = await listPullRequests(repo);
      await addDetails(repo, found);
      return found;
    });
  }

  /** The user asked: the next read asks GraphQL about every open pull request. */
  function refresh(repo: string): void {
    known.delete(repo);
    // Nor does it join a read that began before this.
    refreshes++;
  }

  async function listPullRequests(repo: string): Promise<Map<string, PullRequest>> {
    const out = await run(["pr", "list", "--repo", repo, "--state", "all", "--limit", "100", "--json", PR_FIELDS]);
    // An open PR beats a merged one, then the newest wins. Abandoned PRs are left out.
    const ordered = (JSON.parse(out) as RawPullRequest[])
      .filter((raw) => raw.state !== "CLOSED")
      .sort((a, b) => Number(b.state === "OPEN") - Number(a.state === "OPEN") || b.number - a.number);
    const found = new Map<string, PullRequest>();
    for (const raw of ordered) {
      const dialect = dialectFor(repo);
      // GitHub's own closing references never name a Jira issue, so its pull requests say which one in the body.
      const issues = dialect.kind === "github"
        ? [
          ...raw.closingIssuesReferences.flatMap((reference) => dialect.referencedIssue(repo, reference) ?? []),
          ...localDialect.issuesClosedBy(repo, raw.body ?? null),
        ]
        : dialect.issuesClosedBy(repo, raw.body ?? null);
      for (const issue of issues) {
        if (found.has(issue)) continue;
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

  /** Every merged pull request that closes an issue of the repository. */
  async function mergedPulls(repo: string): Promise<MergedPull[]> {
    const found: MergedPull[] = [];
    for (let page = 1; ; page++) {
      const out = await run(["api", `repos/${repo}/pulls?state=closed&per_page=100&page=${page}`]);
      const raw = JSON.parse(out) as RestPullRequest[];
      for (const pr of raw) {
        const issues = pr.merged_at ? dialectFor(repo).issuesClosedBy(repo, pr.body) : [];
        if (issues.length === 0) continue;
        found.push({ number: pr.number, issues, createdAt: Date.parse(pr.created_at), mergedAt: Date.parse(pr.merged_at!) });
      }
      if (raw.length < 100) return found;
    }
  }

  /** The lines a pull request adds and removes, which only reading it alone says. */
  async function pullLines(repo: string, number: number): Promise<{ added: number; removed: number }> {
    const out = await run(["api", `repos/${repo}/pulls/${number}`]);
    const { additions, deletions } = JSON.parse(out) as { additions: number; deletions: number };
    return { added: additions, removed: deletions };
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

  /** Closes the open pull requests whose head is one of these branches of this repository. */
  async function closeBranches(repo: string, branches: string[], comment: string): Promise<void> {
    const owner = repo.split("/")[0]!;
    for (const branch of branches) {
      // Every page is read before anything is closed, which would move the later ones up.
      const found: RestPullRequest[] = [];
      for (let page = 1; ; page++) {
        const out = await run(["api", `repos/${repo}/pulls?state=open&head=${owner}:${branch}&per_page=100&page=${page}`]);
        const raw = JSON.parse(out) as RestPullRequest[];
        found.push(...raw);
        if (raw.length < 100) break;
      }
      for (const { number, head } of found) {
        // Closing cannot be taken back quietly, so the filter is not taken on trust.
        if (head.ref !== branch || head.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) continue;
        await run(["pr", "close", String(number), "--repo", repo, `--comment=${comment}`]);
        reads.invalidate(repo);
      }
    }
  }

  return { pullRequests, mergedPulls, pullLines, refresh, canWrite, reply, closeBranches };
}
