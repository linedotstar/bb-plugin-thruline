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

const FAILED = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];

function checksOf(raw: RawPullRequest): PullRequest["checks"] {
  const checks = raw.statusCheckRollup ?? [];
  if (checks.some((c) => FAILED.includes(c.conclusion || c.state || ""))) return "failing";
  const running = checks.some((c) => (c.status ? c.status !== "COMPLETED" : c.state === "PENDING" || c.state === "EXPECTED"));
  return running ? "pending" : "ok";
}

/** `rest` chooses the REST reads, which the real `gh` uses. */
export function githubCodeHost(run: RunGh, reads: Reads, rest: boolean) {
  async function restPullRequests(repo: string): Promise<Map<string, PullRequest> | null> {
    const found = new Map<string, PullRequest>();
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
          });
        }
      }
      if (raw.length < 100) break;
    }
    return found;
  }

  /** The pull request to show for each issue of this repository that one closes. */
  async function pullRequests(repo: string): Promise<Map<string, PullRequest>> {
    return reads.cached(`${repo}:pullRequests`, async () => {
      const fromRest = rest ? await restPullRequests(repo) : null;
      if (fromRest) return fromRest;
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
          });
        }
      }
      return found;
    });
  }

  return { pullRequests };
}
