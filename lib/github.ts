// Every GitHub call goes through `gh`, with arguments passed as an array (no shell).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  OPEN_STAGES, isOnBoard, stageLabel,
  type IssueData, type OpenStage, type PullRequest, type SubIssue,
} from "./board";

export type RunGh = (args: string[]) => Promise<string>;

export const execGh: RunGh = (args) => {
  // bb may be launched without Homebrew on PATH.
  const bin = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"].find((path) => existsSync(path)) ?? "gh";
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`GitHub: ${stderr.trim() || error.message}`));
      else resolve(stdout);
    });
  });
};

// `gh issue` has no fields for sub-issues, so issues are read with GraphQL.
const BLOCKER_LIMIT = 20;
const BLOCKED_BY = `blockedBy(first: ${BLOCKER_LIMIT}) { pageInfo { hasNextPage } nodes { number state stateReason repository { nameWithOwner } } }`;
const ISSUE_FIELDS = `number title url state stateReason
  ${BLOCKED_BY}
  labels(first: 50) { nodes { name } }
  parent { number repository { nameWithOwner } labels(first: 50) { nodes { name } } }
  subIssues(first: 100) { nodes {
    number title url state stateReason repository { nameWithOwner }
    ${BLOCKED_BY}
  } }`;

interface Labels {
  nodes: Array<{ name: string }>;
}

interface RawRef {
  number: number;
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  repository: { nameWithOwner: string };
}

interface RawBlockers {
  pageInfo: { hasNextPage: boolean };
  nodes: RawRef[];
}

interface RawIssue {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  labels: Labels;
  blockedBy: RawBlockers;
  parent: { number: number; repository: { nameWithOwner: string }; labels: Labels } | null;
  subIssues: {
    nodes: Array<RawRef & {
      title: string;
      url: string;
      blockedBy: RawBlockers;
    }>;
  };
}

interface RestIssue {
  number: number;
  title: string;
  html_url: string;
  url: string;
  state: "open" | "closed";
  state_reason: string | null;
  labels: Array<{ name: string }>;
  parent_issue_url?: string | null;
  repository?: { full_name?: string } | null;
  pull_request?: unknown;
  sub_issues_summary?: { total?: number };
  issue_dependencies_summary?: { total_blocked_by?: number } | null;
}

interface RestBlocker {
  number: number;
  state: "open" | "closed";
  state_reason?: string | null;
  repository?: { full_name?: string } | null;
  repository_url?: string;
}

// What REST returns for one page; an issue with this many may have more.
const REST_PAGE = 100;
const UNREADABLE = "unreadable links";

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

const sameRepo = (repo: string, other: { nameWithOwner: string }) =>
  other.nameWithOwner.toLowerCase() === repo.toLowerCase();

const names = (labels: Labels) => labels.nodes.map((label) => label.name);

/** The blockers not yet closed as completed, such as "#12" or "other/repo#3". */
const openBlockers = (repo: string, blockers: RawRef[]): string[] =>
  blockers
    .filter((blocker) => !(blocker.state === "CLOSED" && blocker.stateReason === "COMPLETED"))
    .map((blocker) => `${sameRepo(repo, blocker.repository) ? "" : blocker.repository.nameWithOwner}#${blocker.number}`);

function waitsOnOf(repo: string, { pageInfo, nodes }: RawBlockers): string[] {
  // Links that were not read must not count as unblocked.
  return [...openBlockers(repo, nodes), ...(pageInfo.hasNextPage ? ["more issues"] : [])];
}

function toSubIssue(repo: string, raw: RawIssue["subIssues"]["nodes"][number]): SubIssue {
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    state: raw.state,
    stateReason: raw.stateReason ?? "",
    local: sameRepo(repo, raw.repository),
    waitsOn: waitsOnOf(repo, raw.blockedBy),
  };
}

function toIssue(repo: string, raw: RawIssue): IssueData {
  const parent = raw.parent && sameRepo(repo, raw.parent.repository) ? raw.parent : null;
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    state: raw.state,
    stateReason: raw.stateReason ?? "",
    labels: names(raw.labels),
    parent: parent && isOnBoard({ labels: names(parent.labels) }) ? parent.number : null,
    waitsOn: waitsOnOf(repo, raw.blockedBy),
    subIssues: raw.subIssues.nodes.map((node) => toSubIssue(repo, node)),
  };
}

const PR_FIELDS = "number,url,state,isDraft,reviewDecision,statusCheckRollup,closingIssuesReferences,headRefOid,baseRefOid,isCrossRepository";

interface RawPullRequest {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headRefOid: string;
  baseRefOid: string;
  isCrossRepository: boolean;
  reviewDecision: string | null;
  // Check runs carry status and conclusion; commit statuses carry state.
  statusCheckRollup: Array<{ status?: string; conclusion?: string; state?: string }> | null;
  closingIssuesReferences: Array<{ number: number; url: string }>;
}

const FAILED = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];

function checksOf(raw: RawPullRequest): PullRequest["checks"] {
  const checks = raw.statusCheckRollup ?? [];
  if (checks.some((c) => FAILED.includes(c.conclusion || c.state || ""))) return "failing";
  const running = checks.some((c) => (c.status ? c.status !== "COMPLETED" : c.state === "PENDING" || c.state === "EXPECTED"));
  return running ? "pending" : "ok";
}

const issueNumberFromUrl = (url: string | null | undefined): number | null => {
  const match = url && /\/issues\/(\d+)$/.exec(url);
  return match ? Number(match[1]) : null;
};

const restRepository = (repo: string, raw: { repository?: { full_name?: string } | null; repository_url?: string }) =>
  raw.repository?.full_name ?? /\/repos\/([^/]+\/[^/]+)$/.exec(raw.repository_url ?? "")?.[1] ?? repo;

// REST spells in lower case what GraphQL, and so the rest of the plugin, spells in upper.
const restState = (raw: { state: "open" | "closed"; state_reason?: string | null }) => ({
  state: raw.state.toUpperCase() as "OPEN" | "CLOSED",
  stateReason: raw.state_reason?.toUpperCase() ?? "",
});

const isBlocker = (value: unknown): value is RestBlocker => {
  const blocker = value as Partial<RestBlocker> | null;
  return typeof blocker?.number === "number" && (blocker.state === "open" || blocker.state === "closed");
};

function restSubIssue(repo: string, raw: RestIssue, waitsOn: string[]): SubIssue {
  const repository = raw.repository?.full_name ?? repo;
  return {
    number: raw.number,
    title: raw.title,
    url: raw.html_url,
    ...restState(raw),
    local: sameRepo(repo, { nameWithOwner: repository }),
    waitsOn,
  };
}

function restIssue(raw: RestIssue, waitsOn: string[], subIssues: SubIssue[]): IssueData {
  return {
    number: raw.number,
    title: raw.title,
    url: raw.html_url,
    ...restState(raw),
    labels: raw.labels.map((label) => label.name),
    parent: issueNumberFromUrl(raw.parent_issue_url),
    waitsOn,
    subIssues,
  };
}

/** Tests and embedders may give a command-shaped fake that only knows the GraphQL fixture. */
export function github(run: RunGh, useRest = run === execGh) {
  const labelled = new Set<string>();
  // Board refreshes and the background check can ask for the same expensive
  // GraphQL/`gh pr list` data at the same time. Share only in-flight requests:
  // this prevents bursts without making completed reads stale.
  const reads = new Map<string, Promise<unknown>>();

  async function cached<T>(key: string, work: () => Promise<T>): Promise<T> {
    const existing = reads.get(key);
    if (existing) return existing as Promise<T>;
    const value = work();
    reads.set(key, value);
    try {
      return await value;
    } catch (error) {
      // A failed request must not poison subsequent attempts.
      if (reads.get(key) === value) reads.delete(key);
      throw error;
    } finally {
      // Completed reads are intentionally not cached: GitHub is authoritative
      // and callers may observe a write between two checks.
      if (reads.get(key) === value) reads.delete(key);
    }
  }

  function invalidate(repo: string): void {
    for (const key of reads.keys()) if (key.startsWith(`${repo}:`)) reads.delete(key);
  }

  async function ensureLabels(repo: string): Promise<void> {
    if (labelled.has(repo)) return;
    for (const stage of OPEN_STAGES) {
      await run(["label", "create", stageLabel(stage), "--repo", repo, "--color", "5319e7", "--force"]);
    }
    labelled.add(repo);
  }

  async function query<T>(repo: string, document: string, variables: string[]): Promise<T> {
    const [owner, name] = repo.split("/") as [string, string];
    const out = await run([
      "api", "graphql", "-f", `query=${document}`, "-f", `owner=${owner}`, "-f", `name=${name}`, ...variables,
    ]);
    return (JSON.parse(out) as { data: { repository: T } }).data.repository;
  }

  /** What an open issue still waits on. Links that cannot be read count as a blocker. */
  async function restWaitsOn(repo: string, issue: RestIssue): Promise<string[]> {
    const total = issue.issue_dependencies_summary?.total_blocked_by;
    if (issue.state !== "open" || total === 0) return [];
    try {
      const out = await run(["api", `repos/${repo}/issues/${issue.number}/dependencies/blocked_by?per_page=${REST_PAGE}`]);
      const found: unknown = JSON.parse(out);
      if (!Array.isArray(found) || !found.every(isBlocker)) return [UNREADABLE];
      const refs = found.map((blocker) => {
        const { state, stateReason } = restState(blocker);
        return { number: blocker.number, state, stateReason, repository: { nameWithOwner: restRepository(repo, blocker) } };
      });
      // Without a total to compare with, a full page may not be the last.
      const unread = total === undefined ? found.length === REST_PAGE : found.length < total;
      return [...openBlockers(repo, refs), ...(unread ? [UNREADABLE] : [])];
    } catch {
      return [UNREADABLE];
    }
  }

  /** A sub-issue of another repository waits for that reason alone, so its links are not read. */
  async function restSub(repo: string, sub: RestIssue): Promise<SubIssue> {
    const local = sameRepo(repo, { nameWithOwner: sub.repository?.full_name ?? repo });
    return restSubIssue(repo, sub, local ? await restWaitsOn(repo, sub) : []);
  }

  /** REST avoids the expensive GraphQL connection-cost calculation. */
  async function restList(repo: string, state: "open" | "closed", limit: number): Promise<IssueData[] | null> {
    const found: IssueData[] = [];
    for (let page = 1; found.length < limit; page++) {
      const size = Math.min(100, limit - found.length);
      const out = await run([
        "api", "-X", "GET", `repos/${repo}/issues`, "-f", `state=${state}`, "-f", `per_page=${size}`, "-f", `page=${page}`,
      ]);
      let raw: RestIssue[];
      try { raw = JSON.parse(out) as RestIssue[]; } catch { return null; }
      if (!Array.isArray(raw)) return null;
      const issues = raw.filter((issue) => !issue.pull_request);
      const converted = await Promise.all(issues.map(async (issue) => {
        const waitsOn = await restWaitsOn(repo, issue);
        if (!(issue.sub_issues_summary?.total ?? 0)) return restIssue(issue, waitsOn, []);
        const subOut = await run(["api", `repos/${repo}/issues/${issue.number}/sub_issues`]);
        let subs: RestIssue[];
        try { subs = JSON.parse(subOut) as RestIssue[]; } catch { return null; }
        if (!Array.isArray(subs)) return null;
        return restIssue(issue, waitsOn, await Promise.all(subs.map((sub) => restSub(repo, sub))));
      }));
      if (converted.some((issue) => issue === null)) return null;
      found.push(...converted as IssueData[]);
      if (raw.length < size) break;
    }
    return found.slice(0, limit);
  }

  async function restView(repo: string, number: number): Promise<IssueData | null> {
    const out = await run(["api", `repos/${repo}/issues/${number}`]);
    let issue: RestIssue;
    try { issue = JSON.parse(out) as RestIssue; } catch { return null; }
    if (!issue || typeof issue.number !== "number") return null;
      const subOut = await run(["api", `repos/${repo}/issues/${number}/sub_issues`]);
    let subs: RestIssue[];
    try { subs = JSON.parse(subOut) as RestIssue[]; } catch { return null; }
    if (!Array.isArray(subs)) return null;
    const subIssues = await Promise.all(subs.map((sub) => restSub(repo, sub)));
    return restIssue(issue, await restWaitsOn(repo, issue), subIssues);
  }

  function closingIssues(repo: string, body: string | null): number[] {
    if (!body) return [];
    const numbers = new Set<number>();
    const keyword = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:(?:[\w.-]+\/[\w.-]+)#)?(\d+)/gi;
    for (const match of body.matchAll(keyword)) numbers.add(Number(match[1]));
    const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const match of body.matchAll(new RegExp(`github\\.com/${escaped}/issues/(\\d+)`, "gi"))) numbers.add(Number(match[1]));
    return [...numbers];
  }

  async function restPullRequests(repo: string): Promise<Map<number, PullRequest> | null> {
    const found = new Map<number, PullRequest>();
    for (let page = 1; ; page++) {
      const out = await run([
        "api", "-X", "GET", `repos/${repo}/pulls`, "-f", "state=all", "-f", "per_page=100", "-f", `page=${page}`,
      ]);
      let raw: RestPullRequest[];
      try { raw = JSON.parse(out) as RestPullRequest[]; } catch { return null; }
      if (!Array.isArray(raw)) return null;
      for (const pr of raw) {
        if (pr.state === "closed" && !pr.merged_at) continue;
        const state = pr.merged_at ? "merged" : pr.draft ? "draft" : "open";
        const fork = !sameRepo(repo, { nameWithOwner: pr.head.repo?.full_name ?? repo });
        for (const number of closingIssues(repo, pr.body)) {
          if (found.has(number)) continue;
          found.set(number, {
            number: pr.number,
            url: pr.html_url,
            state,
            checks: "ok",
            changesRequested: false,
            head: pr.head.sha,
            baseSha: pr.base.sha,
            fork,
          });
        }
      }
      if (raw.length < 100) break;
    }
    return found;
  }

  /** Newest first. */
  async function list(repo: string, state: "open" | "closed", limit: number): Promise<IssueData[]> {
    return cached(`${repo}:list:${state}:${limit}`, async () => {
      const rest = useRest ? await restList(repo, state, limit) : null;
      if (rest) return rest;
      const found: IssueData[] = [];
      let cursor: string | null = null;
      do {
        const size = Math.min(100, limit - found.length);
        const page: { issues: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: RawIssue[] } } = await query(
          repo,
          `query($owner: String!, $name: String!, $size: Int!, $cursor: String) { repository(owner: $owner, name: $name) {
            issues(first: $size, after: $cursor, states: [${state.toUpperCase()}], orderBy: { field: CREATED_AT, direction: DESC }) {
              pageInfo { hasNextPage endCursor }
              nodes { ${ISSUE_FIELDS} }
            } } }`,
          ["-F", `size=${size}`, ...(cursor ? ["-f", `cursor=${cursor}`] : [])],
        );
        found.push(...page.issues.nodes.map((raw) => toIssue(repo, raw)));
        cursor = page.issues.pageInfo.hasNextPage ? page.issues.pageInfo.endCursor : null;
      } while (cursor && found.length < limit);
      return found;
    });
  }

  async function view(repo: string, number: number): Promise<IssueData> {
    return cached(`${repo}:view:${number}`, async () => {
      const rest = useRest ? await restView(repo, number) : null;
      if (rest) return rest;
      const found = await query<{ issue: RawIssue }>(
        repo,
        `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
          issue(number: $number) { ${ISSUE_FIELDS} } } }`,
        ["-F", `number=${number}`],
      );
      return toIssue(repo, found.issue);
    });
  }

  async function close(repo: string, number: number): Promise<void> {
    await run(["issue", "close", String(number), "--repo", repo, "--reason", "completed"]);
    invalidate(repo);
  }

  async function create(repo: string, title: string, body: string): Promise<number> {
    await ensureLabels(repo);
    const out = await run([
      "issue", "create", "--repo", repo, `--title=${title}`, `--body=${body}`, "--label", stageLabel("talking"),
    ]);
    const match = /\/issues\/(\d+)\s*$/.exec(out.trim());
    if (!match) throw new Error(`GitHub: could not read the new issue number from "${out.trim()}"`);
    invalidate(repo);
    return Number(match[1]);
  }

  async function setStage(repo: string, number: number, stage: OpenStage): Promise<void> {
    await ensureLabels(repo);
    const current = (await view(repo, number)).labels;
    const stale = current.filter((label) => label.startsWith("thruline:") && label !== stageLabel(stage));
    await run([
      "issue", "edit", String(number), "--repo", repo, "--add-label", stageLabel(stage),
      ...stale.flatMap((label) => ["--remove-label", label]),
    ]);
    invalidate(repo);
  }

  async function comment(repo: string, number: number, body: string): Promise<void> {
    await run(["issue", "comment", String(number), "--repo", repo, `--body=${body}`]);
    invalidate(repo);
  }

  /** The pull request to show for each issue of this repository that one closes. */
  async function pullRequests(repo: string): Promise<Map<number, PullRequest>> {
    return cached(`${repo}:pullRequests`, async () => {
      const rest = useRest ? await restPullRequests(repo) : null;
      if (rest) return rest;
      const out = await run(["pr", "list", "--repo", repo, "--state", "all", "--limit", "100", "--json", PR_FIELDS]);
      // An open PR beats a merged one, then the newest wins. Abandoned PRs are left out.
      const ordered = (JSON.parse(out) as RawPullRequest[])
        .filter((raw) => raw.state !== "CLOSED")
        .sort((a, b) => Number(b.state === "OPEN") - Number(a.state === "OPEN") || b.number - a.number);
      const found = new Map<number, PullRequest>();
      const prefix = `https://github.com/${repo}/issues/`.toLowerCase();
      for (const raw of ordered) {
        for (const issue of raw.closingIssuesReferences) {
          if (found.has(issue.number) || !issue.url.toLowerCase().startsWith(prefix)) continue;
          found.set(issue.number, {
            number: raw.number,
            url: raw.url,
            state: raw.state === "MERGED" ? "merged" : raw.isDraft ? "draft" : "open",
            checks: checksOf(raw),
            changesRequested: raw.reviewDecision === "CHANGES_REQUESTED",
            head: raw.headRefOid,
            baseSha: raw.baseRefOid,
            fork: raw.isCrossRepository,
          });
        }
      }
      return found;
    });
  }

  return { list, view, create, setStage, comment, close, pullRequests };
}
