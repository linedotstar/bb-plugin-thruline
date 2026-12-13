// The flow drawn under each row: its steps, where each stands and what it opens.
import type { Role, ThreadState } from "./board";
import { QUESTION, WAITING_ON_DESIGN } from "./labels";
import { askingAbout, subtaskNeed, type IssueRow, type ListThread, type Need, type Subtask } from "./list";

export type StepKind = "issue" | "design" | "lead" | "build" | "review" | "pr" | "prs";
export type StepState = "done" | "working" | "waiting" | "blocked" | "pending" | "unneeded";
export type Target = { kind: "url"; url: string } | { kind: "thread"; threadId: string };

export interface Step {
  kind: StepKind;
  label: string;
  state: StepState;
  note: string;
  /** What stays of the note when there is no room for text. */
  short?: string;
  /** What a click opens; null when there is nothing to open. */
  target: Target | null;
}

type Standing = Pick<Step, "state" | "note" | "target">;

const toThread = (thread: ListThread | undefined): Target | null =>
  thread ? { kind: "thread", threadId: thread.threadId } : null;

/** The threads of one role. Rows list the latest linked first. */
function following(threads: ListThread[], role: Role) {
  const own = threads.filter((thread) => thread.role === role);
  const find = (state: ThreadState) => own.find((thread) => thread.state === state);
  return { latest: own[0], waiting: find("waiting"), failed: find("failed"), working: find("working") };
}

const isReviewBlocker = (blocker: string) => /^Review|^Fork PR|^Unreviewed|blocking reviews$/.test(blocker);
const isDesignBlocker = (blocker: string) => blocker.startsWith("Design");

/** A blocker as a note: the step's own name goes without saying. */
function brief(label: string, blocker: string): string {
  if (blocker.startsWith("Fork PR")) return "fork PR";
  if (blocker.startsWith("Unreviewed")) return "unreviewed commit";
  // What went wrong with a failed start is spelled out under the row.
  return blocker.replace(new RegExp(`^${label} (thread )?(is )?`), "").replace(/: .*$/, "");
}

/** What a blocker's step opens: the thread asking, when it is about a question. */
const opening = (blocker: string | null, asking: string | null | undefined, otherwise: ListThread | undefined) => {
  const asked = askingAbout(blocker, asking);
  return asked ? { kind: "thread" as const, threadId: asked } : toThread(otherwise);
};

/** What needs the user on a step: a waiting thread, then a failed one or a blocker. */
function problem(
  label: string,
  waiting: ListThread | undefined,
  failed: ListThread | undefined,
  blocker: string | null,
  opens: Target | null,
): Standing | null {
  if (waiting) return { state: "waiting", note: "waiting on you", target: toThread(waiting) };
  if (blocker === QUESTION) return { state: "waiting", note: "question", target: opens };
  if (failed) return { state: "blocked", note: "failed", target: toThread(failed) };
  return blocker ? { state: "blocked", note: brief(label, blocker), target: opens } : null;
}

/** The Design step of a row or sub-issue whose design is still being written. */
function designing(threads: ListThread[], blocker: string | null, note: string | null): Standing {
  const found = following(threads, "design");
  const needs = problem("Design", found.waiting, found.failed, blocker, toThread(found.latest));
  if (needs) return needs;
  if (found.working) return { state: "working", note: note ?? "working", target: toThread(found.working) };
  return { state: "pending", note: note ?? (found.latest ? "idle" : "pending"), target: toThread(found.latest) };
}

const awaitingApproval = (threads: ListThread[]): Standing =>
  ({ state: "waiting", note: "approve", target: toThread(following(threads, "design").latest) });

const approved = (threads: ListThread[]): Standing =>
  ({ state: "done", note: "approved", target: toThread(following(threads, "design").latest) });

/**
 * The Design step of approved work that is with the Design thread again, or
 * null. `threads` are those of the row or sub-issue and of its issue.
 */
function consulted(work: Pick<Subtask, "blocker" | "waiting" | "asking">, threads: ListThread[]): Standing | null {
  const { blocker, waiting, asking } = work;
  const target: Target | null = asking ? { kind: "thread", threadId: asking } : null;
  if (blocker && isDesignBlocker(blocker)) return { state: "blocked", note: brief("Design", blocker), target };
  if (!asking || waiting !== WAITING_ON_DESIGN) return null;
  const busy = threads.some((thread) => thread.threadId === asking && thread.state === "working");
  return { state: busy ? "working" : "pending", note: "clarifying", target };
}

/**
 * The Build step. `leads` are the Lead threads, and `ownsLead` is set when the
 * flow has no Lead step, so that the Lead's problems show here.
 */
function building(
  work: Subtask,
  { blocker, note, leads, ownsLead }: {
    blocker: string | null;
    note: string | null;
    leads: ListThread[];
    ownsLead: boolean;
  },
): Standing {
  const found = following(work.threads, "build");
  const lead = following(leads, "lead");
  const needs = problem(
    "Build",
    found.waiting ?? (ownsLead ? lead.waiting : undefined),
    found.failed ?? (ownsLead ? lead.failed : undefined),
    blocker,
    opening(blocker, work.asking, blocker === QUESTION || blocker?.startsWith("Lead") ? lead.latest : found.latest),
  );
  if (needs) return needs;
  if (found.working) return { state: "working", note: "working", target: toThread(found.working) };
  const target = toThread(found.latest);
  // Handed over once its commit is under review, which is before there is a pull request.
  if (work.pr || (found.latest && following(work.threads, "review").latest)) return { state: "done", note: "done", target };
  return { state: "pending", note: note ?? (work.approved ? "starting" : found.latest ? "idle" : "pending"), target };
}

function reviewing(work: Subtask): Standing {
  const found = following(work.threads, "review");
  const target = toThread(found.latest);
  if (work.pr?.state === "merged") return { state: "done", note: "done", target };
  const blocker = work.blocker && isReviewBlocker(work.blocker) ? work.blocker : null;
  const needs = problem("Review", found.waiting, found.failed, blocker, toThread(found.latest));
  if (needs) return needs;
  if (found.working) return { state: "working", note: "working", target: toThread(found.working) };
  return work.stage === "review" || work.reviewPassed
    ? { state: "done", note: "done", target }
    : { state: "pending", note: "pending", target };
}

/** The user's part: the pull request. */
function pullRequest(work: Subtask, issue: string): Standing {
  const { pr, stage } = work;
  if (!pr) return { state: "pending", note: "pending", target: null };
  const target: Target = { kind: "url", url: pr.url };
  if (pr.state === "merged") return { state: "done", note: "merged", target };
  const broken = pr.mergeable === "conflicting" ? "merge conflict" : pr.checks === "failing" ? "checks failing" : null;
  const requested = pr.changesRequested ? "changes requested" : null;
  const trouble = broken ?? requested;
  // Blocked only when the row points here, not while an agent is still on it.
  const asked = work.handled ? null : trouble;
  if (asked && subtaskNeed(work, issue)?.action.kind === "pr") return { state: "blocked", note: asked, target };
  if (stage === "review" && pr.state !== "draft") return { state: "waiting", note: "review", target };
  const note = pr.state === "draft" ? "draft"
    : trouble ?? (pr.checks === "pending" ? "checks running" : stage === "building" ? "agent review" : "open");
  return { state: "pending", note, target };
}

/** True once the list has sub-issues for the row, however many. */
export const isSplit = (row: IssueRow): boolean => row.subtasks.some((subtask) => subtask.id !== row.id);

/** What an issue waits on stays readable when there is no room for text. */
const whenNarrow = (row: IssueRow) => (row.waiting ? { short: row.waiting } : {});

const step = (kind: StepKind, label: string, standing: Standing): Step => ({ kind, label, ...standing });

/** The row's own flow. A split issue's sub-issues have theirs from `subtaskSteps`. */
export function rowSteps(row: IssueRow): Step[] {
  const issue: Target = { kind: "url", url: row.url };
  const split = isSplit(row);
  const finished = row.stage === "done";
  const work = row.subtasks[0]!;
  const threads = split ? row.threads : work.threads;
  const blocker = split ? row.blocker : work.blocker;
  const opened = step("issue", "Issue", { state: "done", note: finished ? "closed" : "open", target: issue });
  if (finished && !split) return [opened, ...finishedSteps(work, row.id)];
  // Without a Lead the card was moved past Ready by hand. A Lead that is gone still counts.
  const byHand = !split && (row.stage === "building" || row.stage === "review") &&
    !threads.some((thread) => thread.role === "lead") && !(blocker && /^Lead|^Question/.test(blocker));
  const design: Standing = finished ? approved(threads)
    : row.stage === "talking" ? designing(threads, null, null)
    : row.stage === "ready" && !row.approved ? awaitingApproval(threads)
    : consulted(work, threads) ?? (byHand ? { ...approved(threads), state: "unneeded", note: "not needed" }
    : approved(threads));
  const start = [opened, step("design", "Design", design)];

  if (!split) {
    const own = blocker && !isReviewBlocker(blocker) && !isDesignBlocker(blocker) ? blocker : null;
    return [
      ...start,
      {
        ...step("build", "Build", building(work, { blocker: own, note: work.waiting, leads: threads, ownsLead: true })),
        ...whenNarrow(row),
      },
      step("review", "Review", reviewing(work)),
      step("pr", "PR", pullRequest(work, row.id)),
    ];
  }

  // As on the row's header before: a sub-issue closed without a pull request counts.
  const merged = row.subtasks.filter((subtask) => subtask.pr?.state === "merged" || subtask.stage === "done").length;
  const all = merged === row.subtasks.length;
  const lead = following(row.threads, "lead");
  const target = toThread(lead.latest);
  const opens = opening(row.blocker, row.asking, lead.latest);
  const leading: Standing = (finished ? null : problem("Lead", lead.waiting, lead.failed, row.blocker, opens)) ??
    (all || finished ? { state: "done", note: "done", target }
      : lead.working ? { state: "working", note: "working", target: toThread(lead.working) }
      : { state: "pending", note: row.waiting ?? (row.approved ? "starting" : lead.latest ? "idle" : "pending"), target });
  return [
    ...start,
    { ...step("lead", "Lead", leading), ...whenNarrow(row) },
    {
      ...step("prs", "PRs", {
        state: all ? "done" : finished ? "unneeded" : "pending",
        note: `${merged} of ${row.subtasks.length} merged`,
        target: issue,
      }),
      short: `${merged}/${row.subtasks.length}`,
    },
  ];
}

const unitSteps = (design: Standing, build: Standing, review: Standing, pr: Standing): Step[] => [
  step("design", "Design", design),
  step("build", "Build", build),
  step("review", "Review", review),
  step("pr", "PR", pr),
];

/** Work that is over has nothing pending, whether or not its pull request is still listed. */
function finishedSteps(work: Subtask, issue: string): Step[] {
  const { threads } = work;
  const latest = (role: Role) => toThread(following(threads, role).latest);
  const pr = pullRequest(work, issue);
  if (work.pr?.state === "merged") {
    return unitSteps(approved(threads), { state: "done", note: "done", target: latest("build") }, reviewing(work), pr);
  }
  const unneeded = (target: Target | null): Standing => ({ state: "unneeded", note: "not needed", target });
  return unitSteps(unneeded(latest("design")), unneeded(latest("build")), unneeded(latest("review")), unneeded(pr.target));
}

export function subtaskSteps(row: IssueRow, work: Subtask): Step[] {
  const { stage, threads, blocker, waiting } = work;
  // A sub-issue left open under a closed issue is over too.
  if (stage === "done" || row.stage === "done") return finishedSteps(work, row.id);

  const talking = stage === "talking";
  const design: Standing = talking
    ? blocker === "Design change needs your approval"
      ? awaitingApproval(threads)
      // Without `asking` the blocker is about the subtask's own design.
      : (work.asking ? consulted(work, [...threads, ...row.threads]) : null) ?? designing(threads, blocker, waiting)
    : stage === "ready" ? awaitingApproval(threads)
    : consulted(work, [...threads, ...row.threads]) ?? approved(threads);
  const build = building(work, {
    // While the design is being written, its blockers and notes belong to Design.
    blocker: talking || (blocker && (isReviewBlocker(blocker) || isDesignBlocker(blocker))) ? null : blocker,
    note: talking ? null : waiting,
    leads: row.threads,
    ownsLead: false,
  });
  return unitSteps(design, build, reviewing(work), pullRequest(work, row.id));
}

/** The text under an action: null when the graph beside it already says why. */
export function detail(need: Need, steps: Step[]): string | null {
  if (need.routine) return null;
  const { action, reason } = need;
  const shown = steps.some(({ note, target }) =>
    reason === QUESTION
      ? note === "question"
      : note === "waiting on you" && action.kind === "thread" && target?.kind === "thread" &&
        target.threadId === action.threadId);
  return shown ? null : reason;
}
