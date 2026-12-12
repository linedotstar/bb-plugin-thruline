// Every GitHub call goes through `gh`, with arguments passed as an array (no shell).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { OPEN_STAGES, stageLabel, type IssueData, type OpenStage } from "./board";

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

  return { list, view, create, setStage, comment };
}
