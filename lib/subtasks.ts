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

/** How many subtasks of one issue are built at once unless the setting says otherwise. */
export const DEFAULT_PARALLEL = 2;

/** The setting as a count of at least one. */
export const parallelLimit = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : DEFAULT_PARALLEL;

/**
 * `active` are the subtasks under way. Up to `limit` run at once, so `next` are
 * the first ones in GitHub's order that are approved, not started and not
 * blocked, as many as there is room for. A subtask blocked by a sibling still
 * under way is blocked by an open issue, so chains stay in order.
 */
export function pickSubtasks(
  subtasks: SubIssue[],
  approved: ReadonlySet<string>,
  started: ReadonlySet<string>,
  limit: number,
): { active: string[]; next: string[] } {
  const open = subtasks.filter((sub) => sub.state === "open" && sub.local);
  const active = open.filter((sub) => started.has(sub.id)).map((sub) => sub.id);
  const next = open
    .filter((sub) => !started.has(sub.id) && approved.has(sub.id) && sub.waitsOn.length === 0)
    .slice(0, Math.max(0, limit - active.length))
    .map((sub) => sub.id);
  return { active, next };
}
