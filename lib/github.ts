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
const ISSUE_FIELDS = `number title url state stateReason
  labels(first: 50) { nodes { name } }
  parent { number repository { nameWithOwner } labels(first: 50) { nodes { name } } }
  subIssues(first: 100) { nodes {
    number title url state stateReason repository { nameWithOwner }
    blockedBy(first: ${BLOCKER_LIMIT}) { pageInfo { hasNextPage } nodes { number state stateReason repository { nameWithOwner } } }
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

interface RawIssue {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  labels: Labels;
  parent: { number: number; repository: { nameWithOwner: string }; labels: Labels } | null;
  subIssues: {
    nodes: Array<RawRef & {
      title: string;
      url: string;
      blockedBy: { pageInfo: { hasNextPage: boolean }; nodes: RawRef[] };
    }>;
  };
}

const sameRepo = (repo: string, other: { nameWithOwner: string }) =>
  other.nameWithOwner.toLowerCase() === repo.toLowerCase();

const names = (labels: Labels) => labels.nodes.map((label) => label.name);

function toSubIssue(repo: string, raw: RawIssue["subIssues"]["nodes"][number]): SubIssue {
  const waitsOn = raw.blockedBy.nodes
    .filter((blocker) => !(blocker.state === "CLOSED" && blocker.stateReason === "COMPLETED"))
    .map((blocker) => `${sameRepo(repo, blocker.repository) ? "" : blocker.repository.nameWithOwner}#${blocker.number}`);
  // Links that were not read must not count as unblocked.
  if (raw.blockedBy.pageInfo.hasNextPage) waitsOn.push("more issues");
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    state: raw.state,
    stateReason: raw.stateReason ?? "",
    local: sameRepo(repo, raw.repository),
    waitsOn,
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

export function github(run: RunGh) {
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

  /** Newest first. */
  async function list(repo: string, state: "open" | "closed", limit: number): Promise<IssueData[]> {
    return cached(`${repo}:list:${state}:${limit}`, async () => {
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
