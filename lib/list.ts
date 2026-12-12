// Pure list logic: issue rows, their subtasks and what is waiting on the user.
import {
  ROLE_TITLES, cardStatus,
  type PullRequest, type Role, type Stage, type Status, type ThreadState, type Tone,
} from "./board";

export interface ListThread {
  threadId: string;
  title: string;
  state: ThreadState;
  role: Role;
}

/** A piece of work that needs its own pull request. */
export interface Subtask {
  name: string;
  stage: Stage;
  /** Place in the build queue, 1 being next; null when not waiting to be built. */
  queued: number | null;
  threads: ListThread[];
  pr: PullRequest | null;
  blocker: string | null;
}

export interface IssueRow {
  number: number;
  title: string;
  url: string;
  stage: Stage;
  queued: number | null;
  /** Threads that belong to the whole issue rather than to one subtask. */
  threads: ListThread[];
  subtasks: Subtask[];
}

interface CardData extends Omit<Subtask, "name"> {
  number: number;
  title: string;
  url: string;
}

/** An issue has one build today, so it has one subtask that owns all its threads. */
export function rowOf({ number, title, url, ...work }: CardData): IssueRow {
  const { stage, queued } = work;
  return { number, title, url, stage, queued, threads: [], subtasks: [{ name: title, ...work }] };
}

export const subtaskStatus = (subtask: Subtask): Status =>
  cardStatus(subtask.stage, subtask.threads, subtask.pr, subtask.blocker, subtask.queued);

const URGENCY: Tone[] = ["you", "bad", "active", "quiet"];

/** The most urgent state among an issue's subtasks and its own threads. */
export function rowStatus(row: IssueRow): Status {
  const statuses = row.subtasks.map(subtaskStatus);
  if (row.threads.some((thread) => thread.state !== "idle")) {
    statuses.push(cardStatus(row.stage, row.threads));
  }
  return statuses.sort((a, b) => URGENCY.indexOf(a.tone) - URGENCY.indexOf(b.tone))[0]!;
}

/** "1 of 3 merged"; an issue with one subtask has nothing to count. */
export function progress(row: IssueRow): string | null {
  if (row.subtasks.length < 2) return null;
  const merged = row.subtasks.filter((subtask) => subtask.pr?.state === "merged").length;
  return `${merged} of ${row.subtasks.length} merged`;
}

export type Action =
  | { kind: "approve" }
  | { kind: "pr"; url: string }
  | { kind: "thread"; threadId: string }
  // Nothing else to open, such as when the Build thread is gone.
  | { kind: "issue" };

export interface Need {
  number: number;
  /** The issue, and the subtask when the issue has more than one. */
  name: string;
  action: Action;
  reason: string;
}

function threadNeed(threads: ListThread[]): Pick<Need, "action" | "reason"> | null {
  for (const [state, says] of [["waiting", "is waiting on you"], ["failed", "failed"]] as const) {
    const thread = threads.find((candidate) => candidate.state === state);
    if (thread) {
      return { action: { kind: "thread", threadId: thread.threadId }, reason: `${ROLE_TITLES[thread.role]} thread ${says}` };
    }
  }
  return null;
}

function subtaskNeed(subtask: Subtask): Pick<Need, "action" | "reason"> | null {
  const { stage, queued, threads, pr, blocker } = subtask;
  if (stage === "done") return null;
  const waiting = threadNeed(threads);
  if (waiting) return waiting;
  if (stage === "ready" && queued === null) return { action: { kind: "approve" }, reason: "Design is ready" };

  const open = pr && pr.state !== "merged" ? pr : null;
  const openPr: Action | null = open ? { kind: "pr", url: open.url } : null;
  const openThread = (role: Role): Action => {
    const thread = threads.find((candidate) => candidate.role === role) ?? threads[0];
    return thread ? { kind: "thread", threadId: thread.threadId } : openPr ?? { kind: "issue" };
  };
  if (blocker) {
    // These are settled on the pull request, not in a thread.
    if (open && openPr && /^Fork PR|blocking reviews$/.test(blocker)) {
      return { action: openPr, reason: `PR #${open.number}: ${blocker}` };
    }
    return { action: openThread(blocker.startsWith("Review") ? "review" : "build"), reason: blocker };
  }
  // Outside Your review, a working thread is still dealing with the pull request.
  if (open && openPr && (stage === "review" || !threads.some((thread) => thread.state === "working"))) {
    if (open.checks === "failing") return { action: openPr, reason: `PR #${open.number} has failing checks` };
    if (open.changesRequested) return { action: openPr, reason: `PR #${open.number} has requested changes` };
    if (stage === "review") return { action: openPr, reason: `PR #${open.number} needs your review` };
  }
  if (stage === "review" && !pr) return { action: openThread("build"), reason: "Ready for your review" };
  return null;
}

/** Everything waiting on the user, in the order of the rows given. */
export function needsYou(rows: IssueRow[]): Need[] {
  return rows.flatMap((row) => {
    if (row.stage === "done") return [];
    const own = threadNeed(row.threads);
    return [
      ...(own ? [{ number: row.number, name: row.title, ...own }] : []),
      ...row.subtasks.flatMap((subtask) => {
        const need = subtaskNeed(subtask);
        const name = row.subtasks.length > 1 ? `${row.title} › ${subtask.name}` : row.title;
        return need ? [{ number: row.number, name, ...need }] : [];
      }),
    ];
  });
}
