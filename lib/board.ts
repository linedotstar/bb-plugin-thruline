// Pure list logic: stages, roles, thread states and card status.
import type { PullRequest } from "./codehost";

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

/** How big a unit of work is, judged from its design. */
export const SIZES = ["S", "M", "L"] as const;
export type Size = (typeof SIZES)[number];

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
  approved = false,
): Status {
  const any = (state: ThreadState) => threads.some((thread) => thread.state === state);
  const open = pr && pr.state !== "merged" ? pr : null;
  if (stage === "done") return { label: pr?.state === "merged" ? "Merged" : "Closed", tone: "quiet" };
  if (any("waiting")) return { label: "Waiting on you", tone: "you" };
  if (any("failed")) return { label: "Thread failed", tone: "you" };
  if (any("working")) return { label: "Working", tone: "active" };
  if (blocker) return { label: blocker, tone: "you" };
  if (open?.mergeable === "conflicting") return { label: "Merge conflict", tone: "bad" };
  if (open?.checks === "failing") return { label: "Checks failing", tone: "bad" };
  if (open?.changesRequested) return { label: "Changes requested", tone: "bad" };
  if (open?.checks === "pending") return { label: "Checks running", tone: "active" };
  if (pr?.state === "merged") return { label: "PR merged", tone: "quiet" };
  if (stage === "ready") {
    return approved ? { label: "Starting", tone: "quiet" } : { label: "Approve design", tone: "you" };
  }
  if (stage === "review") {
    return open?.state === "draft" ? { label: "Draft PR", tone: "quiet" } : { label: "Needs your review", tone: "you" };
  }
  return { label: "Idle", tone: "quiet" };
}
