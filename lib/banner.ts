// What a thread's banner says about its issue. What is waiting on the user comes
// from needsYou, as on the list page; this is the rest.
import { ROLE_TITLES, STAGE_TITLES, type Role } from "./board";
import { issueLabel } from "./dialect";
import { progress, rowStatus, type IssueRow, type ListThread, type Need } from "./list";

export interface Summary {
  /** Such as "Building · 1 of 3 merged · review running on #44". */
  text: string;
  /** The thread the text is about, unless it is the one being looked at. */
  thread: { threadId: string; role: Role } | null;
}

// The order in which working threads are worth naming.
const BUSIEST: Role[] = ["review", "build", "design", "lead", "helper"];

/** `here` is the thread the banner is on. */
export function summary(row: IssueRow, here: string): Summary {
  const on = (id: string) => (id === row.id ? "" : ` on ${issueLabel(id)}`);
  const link = (thread: ListThread) =>
    thread.threadId === here ? null : { threadId: thread.threadId, role: thread.role };
  const working = [
    ...row.subtasks.flatMap(({ id, threads }) => threads.map((thread) => ({ id, thread }))),
    ...row.threads.map((thread) => ({ id: row.id, thread })),
  ]
    .filter(({ thread }) => thread.state === "working")
    .sort((a, b) => BUSIEST.indexOf(a.thread.role) - BUSIEST.indexOf(b.thread.role))[0];
  const say = (activity: string | null, thread: Summary["thread"] = null): Summary => ({
    text: [STAGE_TITLES[row.stage], progress(row), activity].filter(Boolean).join(" · "),
    thread,
  });
  if (row.stage === "done") return say(null);
  if (working) {
    const { id, thread } = working;
    const doing = thread.role === "lead" ? "Lead working" : `${ROLE_TITLES[thread.role].toLowerCase()} running`;
    return say(`${doing}${on(id)}`, link(thread));
  }
  const held = [row, ...row.subtasks].find((unit) => unit.waiting);
  if (held) {
    const thread = [...row.threads, ...row.subtasks.flatMap((subtask) => subtask.threads)]
      .find((candidate) => candidate.threadId === held.asking);
    return say(`${held.waiting}${on(held.id)}`, thread ? link(thread) : null);
  }
  const blockers = row.blocked?.by.map((blocker) => blocker.name) ?? [];
  if (row.blocked) return say(blockers.length > 0 ? `Blocked by ${blockers.join(", ")}` : "Blocked: links unreadable");
  const { label, tone } = rowStatus(row);
  return say(tone === "bad" || tone === "active" || label === "Starting" || label === "Draft PR" ? label : null);
}

/** A need in the banner's words: a design waiting for approval also says how big it is. */
export function needText(need: Need, row: IssueRow, subIssueCount: number): string {
  const name = row.subtasks.length > 1 ? `${need.name}: ` : "";
  const whole = need.action.kind === "approve" && need.action.subtask === undefined;
  const size = whole && subIssueCount > 0 && row.stage === "ready"
    ? ` · ${subIssueCount} ${subIssueCount === 1 ? "subtask" : "subtasks"}`
    : "";
  return `${name}${need.reason}${size}`;
}

/** How long ago the design was read, such as "10s" or "3m". */
export function since(read: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - read) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h`;
}
