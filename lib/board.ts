// Pure issue logic: stages, labels and the text written into issues.

export const OPEN_STAGES = ["talking", "ready", "building", "review"] as const;
export type OpenStage = (typeof OPEN_STAGES)[number];
export type Stage = OpenStage | "done";

export const STAGE_TITLES: Record<Stage, string> = {
  talking: "Talking",
  ready: "Ready",
  building: "Building",
  review: "Your review",
  done: "Done",
};

export const stageLabel = (stage: OpenStage): string => `thruline:${stage}`;

export const LINK_ROLES = ["design", "build", "review"] as const;
export type LinkRole = (typeof LINK_ROLES)[number];
/** The plugin starts the Lead. Helpers are the child threads of a linked thread. Neither is linked by hand. */
export type Role = LinkRole | "lead" | "helper";
export const ROLE_TITLES: Record<Role, string> = {
  lead: "Lead", design: "Design", build: "Build", review: "Review", helper: "Helper",
};

export type ThreadState = "waiting" | "failed" | "working" | "idle";

export function threadState(thread: { status: string; hasPendingInteraction?: boolean }): ThreadState {
  if (thread.hasPendingInteraction) return "waiting";
  if (thread.status === "error") return "failed";
  return ["starting", "active", "stopping"].includes(thread.status) ? "working" : "idle";
}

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

/** "you" needs the user, "bad" is broken, "active" is running, "quiet" is neither. */
export type Tone = "you" | "bad" | "active" | "quiet";
export interface Status {
  label: string;
  tone: Tone;
}

/** The one thing most worth saying about a card. Earlier checks win. */
export function cardStatus(
  stage: Stage,
  threads: ReadonlyArray<{ state: ThreadState }>,
  pr: PullRequest | null = null,
  blocker: string | null = null,
  queued: number | null = null,
): Status {
  const any = (state: ThreadState) => threads.some((thread) => thread.state === state);
  const open = pr && pr.state !== "merged" ? pr : null;
  if (stage === "done") return { label: pr?.state === "merged" ? "Merged" : "Closed", tone: "quiet" };
  if (any("waiting")) return { label: "Waiting on you", tone: "you" };
  if (any("failed")) return { label: "Thread failed", tone: "you" };
  if (any("working")) return { label: "Working", tone: "active" };
  if (blocker) return { label: blocker, tone: "you" };
  if (open?.checks === "failing") return { label: "Checks failing", tone: "bad" };
  if (open?.changesRequested) return { label: "Changes requested", tone: "bad" };
  if (open?.checks === "pending") return { label: "Checks running", tone: "active" };
  if (pr?.state === "merged") return { label: "PR merged", tone: "quiet" };
  if (stage === "ready") {
    if (queued === null) return { label: "Approve design", tone: "you" };
    return { label: queued === 1 ? "Queued, next" : `Queued, number ${queued}`, tone: "quiet" };
  }
  if (stage === "review") {
    return open?.state === "draft" ? { label: "Draft PR", tone: "quiet" } : { label: "Needs your review", tone: "you" };
  }
  return { label: "Idle", tone: "quiet" };
}

export interface IssueData {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED";
  stateReason: string;
  labels: string[];
  /** The issue of this repository it is a sub-issue of, when that one is on the board. */
  parent: number | null;
  /** In the order GitHub keeps them. */
  subIssues: SubIssue[];
}

/** A subtask: one sub-issue, worked in one pull request. */
export interface SubIssue {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED";
  stateReason: string;
  /** False when it lives in another repository, where nothing can be built for it. */
  local: boolean;
  /** What "blocked by" still waits on, such as "#12". */
  waitsOn: string[];
}

export const isOnBoard = (issue: Pick<IssueData, "labels">): boolean =>
  issue.labels.some((label) => label.startsWith("thruline:"));

/** The stage an issue is in, or null when it is not on the board. */
export function stageOf(issue: IssueData): Stage | null {
  if (!isOnBoard(issue)) return null;
  if (issue.state === "CLOSED") {
    return issue.stateReason === "NOT_PLANNED" ? null : "done";
  }
  // With more than one stage label, the furthest along wins.
  const found = [...OPEN_STAGES].reverse().find((stage) => issue.labels.includes(stageLabel(stage)));
  return found ?? null;
}

/** "owner/repo" for a GitHub remote URL, otherwise null. */
export function repoFromRemote(url: string | null | undefined): string | null {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
    url ?? "",
  );
  return match ? `${match[1]}/${match[2]}` : null;
}

export const threadNote = (threadId: string): string =>
  `bb thread: ${threadId}\n<!-- thruline:thread ${threadId} -->`;
