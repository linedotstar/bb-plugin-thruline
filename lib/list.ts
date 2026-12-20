// Pure list logic: issue rows, their subtasks and what is waiting on the user.
import {
  ROLE_TITLES, cardStatus,
  type Role, type Stage, type Status, type ThreadState, type Tone,
} from "./board";
import type { PullRequest } from "./codehost";
import { QUESTION, WAITING_ON_DESIGN } from "./labels";
import type { Unit } from "./sizes";
import type { Ancestor, Blocked } from "./tracker";

export interface ListThread {
  threadId: string;
  title: string;
  state: ThreadState;
  role: Role;
}

/** A piece of work that needs its own pull request. */
export interface Subtask {
  /** The sub-issue's ID, or the issue's own when it has none. */
  id: string;
  name: string;
  stage: Stage;
  /** In Ready and approved: the work has not started yet. */
  approved: boolean;
  threads: ListThread[];
  pr: PullRequest | null;
  /** Thruline sends what happens on the PR to its Build thread; `blocker` says when that needs the user. */
  handled: boolean;
  /** The commit last handed to review passed it. */
  reviewPassed: boolean;
  blocker: string | null;
  /** Why nothing is happening yet, when the user has nothing to do about it. */
  waiting: string | null;
  /** The thread a question or a wait on Design is about. */
  asking?: string | null;
  /** The sub-issue's page, when it is one. */
  url?: string;
  /** What "blocked by" holds it, approved or not. */
  blocked?: Blocked | null;
}

export type RowUnit = Pick<Unit, "id" | "size" | "sizable">;

export interface IssueRow {
  id: string;
  /** The repository and the bb project the issue is in: ids repeat between repositories. */
  repo: string;
  projectId: string;
  title: string;
  url: string;
  stage: Stage;
  approved: boolean;
  /** Why an approved issue has not started, when that needs nothing from the user. */
  waiting: string | null;
  /** Threads that belong to the whole issue rather than to one subtask. */
  threads: ListThread[];
  /** Why the issue itself needs the user, apart from its subtasks. */
  blocker: string | null;
  asking?: string | null;
  blocked?: Blocked | null;
  /** The chains of parents the issue is placed under, outermost first. Its subtasks follow it. */
  ancestry: Ancestor[][];
  subtasks: Subtask[];
  /** The size of each unit: each sub-issue, or the issue itself when it has none. */
  units?: RowUnit[];
  /** A Done row of an issue closed as not planned. */
  notPlanned?: boolean;
  /** Closed in its tracker while Thruline still has it open. */
  drifted?: boolean;
  /** A Done row with threads the Archive button would archive. */
  archivable?: boolean;
  /** Why something of a closed issue is left. */
  note?: string | null;
}

interface CardData extends Omit<Subtask, "name"> {
  repo?: string;
  projectId?: string;
  title: string;
  url: string;
  ancestry?: Ancestor[][];
  subtasks?: Subtask[];
  units?: RowUnit[];
  notPlanned?: boolean;
  drifted?: boolean;
  archivable?: boolean;
  note?: string | null;
}

/** An issue without sub-issues to show has one subtask that owns all its threads. */
export function rowOf(card: CardData): IssueRow {
  const { repo = "", projectId = "", title, url, ancestry = [], subtasks = [], units, notPlanned, drifted, archivable, note, ...work } = card;
  const { id, stage, approved, waiting, threads, blocker, asking, blocked } = work;
  const row = { id, repo, projectId, title, url, stage, approved, waiting, asking, blocked, ancestry, units, notPlanned, drifted, archivable, note };
  return subtasks.length > 0
    ? { ...row, threads, blocker, subtasks }
    : { ...row, threads: [], blocker: null, subtasks: [{ name: title, ...work }] };
}

export function subtaskStatus(subtask: Subtask): Status {
  const { stage, threads, pr, blocker, approved, waiting } = subtask;
  // A wait on Design is worth saying even with a pull request open.
  const quiet = !blocker && (!pr || waiting === WAITING_ON_DESIGN) && threads.every((thread) => thread.state === "idle");
  return waiting && quiet ? { label: waiting, tone: "quiet" } : cardStatus(stage, threads, pr, blocker, approved);
}

const URGENCY: Tone[] = ["you", "bad", "active", "quiet"];

/** The most urgent state among an issue's subtasks and its own threads. */
export function rowStatus(row: IssueRow): Status {
  if (row.notPlanned) return { label: "Not planned", tone: "quiet" };
  const statuses = row.subtasks.map(subtaskStatus);
  if (row.blocker || row.threads.some((thread) => thread.state !== "idle")) {
    statuses.push(cardStatus(row.stage, row.threads, null, row.blocker, row.approved));
  }
  return statuses.sort((a, b) => URGENCY.indexOf(a.tone) - URGENCY.indexOf(b.tone))[0]!;
}

/** What names a row across repositories: issue ids repeat between them. */
export const rowKey = (row: { repo: string; id: string }): string => `${row.repo.toLowerCase()}#${row.id}`;

/** "1 of 3 merged"; an issue with one subtask has nothing to count. */
// A closed sub-issue counts even when its pull request is too old to be listed.
export function progress(row: IssueRow): string | null {
  if (row.subtasks.length < 2) return null;
  const merged = row.subtasks.filter((subtask) => subtask.pr?.state === "merged" || subtask.stage === "done").length;
  return `${merged} of ${row.subtasks.length} merged`;
}

export type Action =
  // `subtask` is set to approve one sub-issue rather than the issue's design.
  | { kind: "approve"; subtask?: string }
  | { kind: "pr"; url: string }
  | { kind: "thread"; threadId: string }
  // Nothing else to open, such as when the Build thread is gone.
  | { kind: "issue" };

export interface Need {
  id: string;
  /** What the action sits beside: a sub-issue's ID, or the issue's own. */
  of: string;
  /** The issue, and the subtask when the issue has more than one. */
  name: string;
  action: Action;
  reason: string;
  /** The graph says all there is to the reason. */
  routine?: boolean;
}

type Found = Pick<Need, "action" | "reason" | "routine">;

function threadNeed(threads: ListThread[]): Found | null {
  for (const [state, says] of [["waiting", "is waiting on you"], ["failed", "failed"]] as const) {
    const thread = threads.find((candidate) => candidate.state === state);
    if (thread) {
      return { action: { kind: "thread", threadId: thread.threadId }, reason: `${ROLE_TITLES[thread.role]} thread ${says}` };
    }
  }
  return null;
}

/** The thread a question or a Design thread's trouble is about, to open. */
export function askingAbout(blocker: string | null, asking: string | null | undefined): string | null {
  return blocker && asking && (blocker === QUESTION || blocker.startsWith("Design")) ? asking : null;
}

const approveAction = (id: string, issue: string): Action =>
  id === issue ? { kind: "approve" } : { kind: "approve", subtask: id };

/** A design in Ready is offered for approval, whatever else needs the user. */
function approval({ id, stage, approved }: Pick<Subtask, "id" | "stage" | "approved">, issue: string): Found | null {
  if (stage !== "ready" || approved) return null;
  return { action: approveAction(id, issue), reason: "Design is ready", routine: true };
}

/** What one unit of work needs from the user most. */
export function subtaskNeed(subtask: Subtask, issue: string): Found | null {
  const { stage, threads, pr, blocker } = subtask;
  if (stage === "done") return null;
  const waiting = threadNeed(threads);
  if (waiting) return waiting;
  const ready = approval(subtask, issue);
  if (ready) return ready;

  const open = pr && pr.state !== "merged" ? pr : null;
  const openPr: Action | null = open ? { kind: "pr", url: open.url } : null;
  const openThread = (role: Role): Action => {
    const thread = threads.find((candidate) => candidate.role === role) ?? threads[0];
    return thread ? { kind: "thread", threadId: thread.threadId } : openPr ?? { kind: "issue" };
  };
  if (blocker) {
    const asked = askingAbout(blocker, subtask.asking);
    if (asked) return { action: { kind: "thread", threadId: asked }, reason: blocker };
    // These are settled on the pull request, not in a thread.
    if (open && openPr && /^Fork PR|^Unreviewed|^Checks failed|^Bot comments|blocking reviews$/.test(blocker)) {
      return { action: openPr, reason: `PR #${open.number}: ${blocker}` };
    }
    if (/^Design (change|check)/.test(blocker)) return { action: approveAction(subtask.id, issue), reason: blocker };
    const role = blocker.startsWith("Review") ? "review" : blocker.startsWith("Design") ? "design"
      : /^Lead|^Question/.test(blocker) ? "lead" : "build";
    return { action: openThread(role), reason: blocker };
  }
  // Outside Your review, a working thread is still dealing with the pull request.
  if (open && openPr && (stage === "review" || !threads.some((thread) => thread.state === "working"))) {
    const says = (what: string): Found => ({ action: openPr, reason: `PR #${open.number} ${what}`, routine: true });
    if (!subtask.handled && open.mergeable === "conflicting") return says("has merge conflicts");
    if (!subtask.handled && open.checks === "failing") return says("has failing checks");
    if (!subtask.handled && open.changesRequested) return says("has requested changes");
    if (stage === "review") return says("needs your review");
  }
  if (stage === "review" && !pr) return { action: openThread("build"), reason: "Ready for your review" };
  return null;
}

/** What the issue itself needs, apart from its subtasks. */
function issueNeed(row: IssueRow): Found | null {
  if (!row.blocker) return null;
  const lead = row.threads.find((thread) => thread.role === "lead");
  // A sub-issue closed without being done is settled on GitHub.
  const threadId = askingAbout(row.blocker, row.asking) ?? (row.blocker.startsWith("#") ? undefined : lead?.threadId);
  const action: Action = threadId
    ? { kind: "thread", threadId }
    : { kind: "issue" };
  return { action, reason: row.blocker };
}

/** Everything waiting on the user, in the order of the rows given. */
export function needsYou(rows: IssueRow[]): Need[] {
  return rows.flatMap((row) => {
    if (row.stage === "done") return [];
    const at = (of: string, name: string, ...found: Array<Found | null>): Need[] =>
      found.flatMap((need) => (need ? [{ id: row.id, of, name, ...need }] : []));
    // An issue without sub-issues is approved on its one subtask.
    const split = !row.subtasks.some((subtask) => subtask.id === row.id);
    return [
      ...at(row.id, row.title, split ? approval(row, row.id) : null, threadNeed(row.threads) ?? issueNeed(row)),
      ...row.subtasks.flatMap((subtask) => {
        const ready = approval(subtask, row.id);
        const name = row.subtasks.length > 1 ? `${row.title} › ${subtask.name}` : row.title;
        return at(subtask.id, name, ready, ready ? threadNeed(subtask.threads) : subtaskNeed(subtask, row.id));
      }),
    ];
  });
}

/** How long ago something was opened, in its largest whole unit, such as "3d". */
export function age(since: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  return days < 365 ? `${Math.floor(days / 30)}mo` : `${Math.floor(days / 365)}y`;
}

/** The filter value, and group, of the issues with no parent. No group ID looks like it. */
export const NO_PARENT = "none";

/** What joins the IDs of a chain into the ID of its group. */
const PATH = "/";

/** Anything placed under parents: an issue row, or an issue of the Inbox. */
export interface Parented {
  ancestry: Ancestor[][];
}

/** A group of rows under one parent, with the groups of the parents inside it. */
export interface GroupNode<T extends Parented = IssueRow> {
  /** The IDs of the chain down to this group, joined by "/". */
  id: string;
  title: string;
  kind: Ancestor["kind"] | null;
  /** Every row in the group or below it, once each, in the order given. */
  rows: T[];
  /** The rows whose chain ends here, in the order given. */
  own: T[];
  children: GroupNode<T>[];
}

const byTitle = (a: GroupNode<Parented>, b: GroupNode<Parented>) => a.title.localeCompare(b.title, "en") || a.id.localeCompare(b.id, "en");

/** The ID of the group the first `length` levels of a chain are. */
const groupId = (chain: Ancestor[], length = chain.length) => chain.slice(0, length).map((ancestor) => ancestor.id).join(PATH);

/**
 * The groups of rows by their chains of parents, to any depth, siblings in title order
 * and those with no parent last. A row with several chains is in each. `filter` is a
 * group's ID, NO_PARENT, or "" for every row; with one, only the path to that group
 * and what is below it is left. A filter no row matches leaves nothing.
 */
export function nestedGroups<T extends Parented>(rows: T[], filter = ""): GroupNode<T>[] {
  const roots: GroupNode<T>[] = [];
  const none: GroupNode<T> = { id: NO_PARENT, title: "No parent", kind: null, rows: [], own: [], children: [] };
  const find = (siblings: GroupNode<T>[], ancestor: Ancestor, id: string) => {
    let node = siblings.find((candidate) => candidate.id === id);
    if (!node) siblings.push(node = { id, title: ancestor.title, kind: ancestor.kind, rows: [], own: [], children: [] });
    return node;
  };
  const add = (node: GroupNode<T>, row: T, ends: boolean) => {
    if (!node.rows.includes(row)) node.rows.push(row);
    if (ends && !node.own.includes(row)) node.own.push(row);
  };
  for (const row of rows) {
    if (row.ancestry.length === 0) {
      if (filter === "" || filter === NO_PARENT) add(none, row, true);
      continue;
    }
    for (const chain of row.ancestry) {
      // Only a chain that passes through the filtered group is kept.
      if (filter !== "" && !chain.some((_, index) => groupId(chain, index + 1) === filter)) continue;
      let siblings = roots;
      chain.forEach((ancestor, index) => {
        const node = find(siblings, ancestor, groupId(chain, index + 1));
        add(node, row, index === chain.length - 1);
        siblings = node.children;
      });
    }
  }
  const sort = (nodes: GroupNode<T>[]) => {
    nodes.sort(byTitle);
    for (const node of nodes) sort(node.children);
  };
  sort(roots);
  return none.rows.length > 0 ? [...roots, none] : roots;
}

/** Every group at every depth, outermost first, for choosing one. The group of no parent is not in it. */
export function groupPaths(rows: Parented[]): Array<{ id: string; title: string; depth: number }> {
  const walk = (nodes: Array<GroupNode<Parented>>, depth: number): Array<{ id: string; title: string; depth: number }> =>
    nodes.flatMap((node) => [{ id: node.id, title: node.title, depth }, ...walk(node.children, depth + 1)]);
  return walk(nestedGroups(rows).filter((node) => node.id !== NO_PARENT), 0);
}

/** The places of a row other than the group it is shown in, as paths of titles. */
export function otherPlaces(row: Parented, group: string): string[] {
  return row.ancestry
    .filter((chain) => !chain.some((_, index) => groupId(chain, index + 1) === group))
    .map((chain) => chain.map((ancestor) => ancestor.title).join(" / "));
}

// Money reads as Burn writes it.
const usd = (amount: number): string => (amount > 0 && amount < 0.005 ? "<$0.01" : `$${amount.toFixed(2)}`);

/** An issue's cost chip: the total, with a tilde when estimated, and its split by role. */
export function costChip({ total, estimated, roles }: {
  total: number;
  estimated: boolean;
  roles: Array<{ role: Role; total: number }>;
}): { amount: string; split: string } {
  return {
    amount: `${estimated ? "~" : ""}${usd(total)}`,
    split: roles.map((role) => `${ROLE_TITLES[role.role]} ${usd(role.total)}`).join(" · "),
  };
}

/** Whether a subtask has an id of its own to show. An issue with no sub-issues has one implicit subtask that repeats its row. */
export const hasOwnId = (row: IssueRow, subtask: Subtask): boolean => subtask.id !== row.id;
