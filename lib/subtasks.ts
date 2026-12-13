// Pure subtask logic. GitHub holds the list and its order; which of them were
// approved and started is passed in.
import type { IssueData, SubIssue } from "./board";

export const completed = (sub: SubIssue): boolean => sub.state === "CLOSED" && sub.stateReason === "COMPLETED";

/** True once an issue that was split has nothing left to do. */
export const allCompleted = (issue: IssueData): boolean =>
  issue.subIssues.length > 0 && issue.subIssues.every(completed);

/** What a row says while open "blocked by" links hold its work, or null. */
export const waitsNote = (waitsOn: string[]): string | null =>
  waitsOn.length > 0 ? `Waits on ${waitsOn.join(", ")}` : null;

/** Why a subtask cannot be started, or null. */
export function waitingOn(sub: SubIssue): string | null {
  if (!sub.local) return "In another repository";
  return waitsNote(sub.waitsOn);
}

/**
 * Subtasks are worked one at a time. `active` is the one under way; otherwise
 * `next` is the first in GitHub's order that is approved and not blocked.
 */
export function pickSubtask(
  subtasks: SubIssue[],
  approved: ReadonlySet<number>,
  started: ReadonlySet<number>,
): { active: number | null; next: number | null } {
  const open = subtasks.filter((sub) => sub.state === "OPEN" && sub.local);
  const active = open.find((sub) => started.has(sub.number))?.number ?? null;
  const next = active === null
    ? open.find((sub) => approved.has(sub.number) && sub.waitsOn.length === 0)?.number ?? null
    : null;
  return { active, next };
}
