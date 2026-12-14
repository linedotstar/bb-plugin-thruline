// Pure size logic. A unit is what gets one pull request: each sub-issue of a
// split issue, otherwise the issue itself.
import type { Size } from "./board";
import type { IssueData } from "./tracker";

export const sizeCommand = (id: string): string => `bb thruline size ${id} <S|M|L>`;

export interface Unit {
  id: string;
  size: Size | null;
  open: boolean;
  /** False when it lives in another repository, whose labels Thruline does not write. */
  local: boolean;
  /** Its size may still be set: it is open and its design is not approved. */
  sizable: boolean;
}

/**
 * `queued` says the issue's approval waits for its work to start, and
 * `approvedSubtask` that a sub-issue was among those approved.
 */
export function unitsOf(
  issue: IssueData,
  { queued, approvedSubtask }: { queued: boolean; approvedSubtask(id: string): boolean },
): Unit[] {
  // An approval from before the issue went back to Talking or Ready no longer counts.
  const approved = issue.stage === "building" || issue.stage === "review" || issue.stage === "done" ||
    (issue.stage === "ready" && queued);
  const unit = (id: string, size: Size | null, open: boolean, local: boolean, taken: boolean): Unit =>
    ({ id, size, open, local, sizable: open && local && !taken });
  return issue.subIssues.length === 0
    ? [unit(issue.id, issue.size, issue.open, true, approved)]
    : issue.subIssues.map((sub) =>
      unit(sub.id, sub.size, issue.open && sub.state === "open", sub.local, approved && approvedSubtask(sub.id)));
}
