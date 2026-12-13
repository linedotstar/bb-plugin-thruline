// Pure subtask logic. The tracker holds the list and its order; which of them were
// approved and started is passed in.
import type { IssueData, SubIssue } from "./tracker";

export const completed = (sub: SubIssue): boolean => sub.state === "completed";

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
  approved: ReadonlySet<string>,
  started: ReadonlySet<string>,
): { active: string | null; next: string | null } {
  const open = subtasks.filter((sub) => sub.state === "open" && sub.local);
  const active = open.find((sub) => started.has(sub.id))?.id ?? null;
  const next = active === null
    ? open.find((sub) => approved.has(sub.id) && sub.waitsOn.length === 0)?.id ?? null
    : null;
  return { active, next };
}
