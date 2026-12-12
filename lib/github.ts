// Every GitHub call goes through `gh`, with arguments passed as an array (no shell).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { OPEN_STAGES, stageLabel, type IssueData, type OpenStage, type PullRequest } from "./board";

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

const FIELDS = "number,title,url,state,stateReason,labels";

type RawIssue = Omit<IssueData, "labels" | "stateReason"> & {
  stateReason: string | null;
  labels: Array<{ name: string }>;
};

const toIssue = (raw: RawIssue): IssueData => ({
  number: raw.number,
  title: raw.title,
  url: raw.url,
  state: raw.state,
  stateReason: raw.stateReason ?? "",
  labels: raw.labels.map((label) => label.name),
});

const PR_FIELDS = "number,url,state,isDraft,reviewDecision,statusCheckRollup,closingIssuesReferences,headRefOid,baseRefName,isCrossRepository";

interface RawPullRequest {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headRefOid: string;
  baseRefName: string;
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

  async function ensureLabels(repo: string): Promise<void> {
    if (labelled.has(repo)) return;
    for (const stage of OPEN_STAGES) {
      await run(["label", "create", stageLabel(stage), "--repo", repo, "--color", "5319e7", "--force"]);
    }
    labelled.add(repo);
  }

  async function list(repo: string, state: "open" | "closed", limit: number): Promise<IssueData[]> {
    const out = await run(["issue", "list", "--repo", repo, "--state", state, "--limit", String(limit), "--json", FIELDS]);
    return (JSON.parse(out) as RawIssue[]).map(toIssue);
  }

  async function view(repo: string, number: number): Promise<IssueData> {
    const out = await run(["issue", "view", String(number), "--repo", repo, "--json", FIELDS]);
    return toIssue(JSON.parse(out) as RawIssue);
  }

  async function create(repo: string, title: string, body: string): Promise<number> {
    await ensureLabels(repo);
    const out = await run([
      "issue", "create", "--repo", repo, `--title=${title}`, `--body=${body}`, "--label", stageLabel("talking"),
    ]);
    const match = /\/issues\/(\d+)\s*$/.exec(out.trim());
    if (!match) throw new Error(`GitHub: could not read the new issue number from "${out.trim()}"`);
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
  }

  async function comment(repo: string, number: number, body: string): Promise<void> {
    await run(["issue", "comment", String(number), "--repo", repo, `--body=${body}`]);
  }

  /** The pull request to show for each issue of this repository that one closes. */
  async function pullRequests(repo: string): Promise<Map<number, PullRequest>> {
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
          base: raw.baseRefName,
          fork: raw.isCrossRepository,
        });
      }
    }
    return found;
  }

  return { list, view, create, setStage, comment, pullRequests };
}
