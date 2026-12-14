// What the stats page shows, computed from what was read of GitHub and the
// approval times. Pure: nothing here reads anything.
import { SIZES, type OpenStage, type Size } from "./board";
import type { MergedPull } from "./codehost";
import type { HistoryEvent, IssueData } from "./tracker";

export const WINDOWS = ["7", "30", "all"] as const;
export type StatsWindow = (typeof WINDOWS)[number];

export const PHASES = ["talking", "approval", "blocked", "building", "review"] as const;
export type Phase = (typeof PHASES)[number];
export const PHASE_TITLES: Record<Phase, string> = {
  talking: "Talking",
  approval: "Waiting for approval",
  blocked: "Blocked",
  building: "Building",
  review: "Your review",
};

export const POINTS: Record<Size, number> = { S: 1, M: 2, L: 4 };
/** Closed issues read for the stats. */
export const CLOSED_LIMIT = 500;
/** A median of fewer than this many says too little to show. */
export const SAMPLE = 5;
/** How far GitHub's clock and this machine's may differ about an approval. */
const SKEW_MS = 60_000;

/** Where the current window and the one before it start; "all" has no start and nothing before. */
export interface Period {
  start: number | null;
  previousStart: number | null;
}

const startOfDay = (at: number): Date => {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day;
};

/** By the calendar, so that a change of clocks does not move midnight. */
const daysAfter = (day: Date, days: number): number => {
  const moved = new Date(day);
  moved.setDate(moved.getDate() + days);
  return moved.getTime();
};

/** The last so many days, today included, and as many before them. */
export function periodOf(window: StatsWindow, now: number): Period {
  if (window === "all") return { start: null, previousStart: null };
  const days = Number(window);
  const today = startOfDay(now);
  return { start: daysAfter(today, 1 - days), previousStart: daysAfter(today, 1 - 2 * days) };
}

const closedAt = (issue: IssueData): number => Date.parse(issue.closedAt ?? "");

/** A top-level issue on the board that was closed, which is what the stats count. */
const counts = (issue: IssueData): boolean => issue.onBoard && issue.parent === null && !issue.open;

export const isCompleted = (issue: IssueData): boolean => counts(issue) && issue.closeReason === "completed";

export const closedSince = (issue: IssueData, start: number | null): boolean => start === null || closedAt(issue) >= start;

/** What gets one pull request: each sub-issue built here, or else the issue itself. */
export function doneUnits(issue: IssueData): Array<{ id: string; size: Size | null }> {
  if (issue.subIssues.length === 0) return [{ id: issue.id, size: issue.size }];
  return issue.subIssues.filter((sub) => sub.local && sub.state !== "dropped").map(({ id, size }) => ({ id, size }));
}

/**
 * Every unit of the issues on the board, done or not, whose merged pull requests
 * count as merged. A sub-issue elsewhere may share its number with an issue here.
 */
export function boardUnits(issues: IssueData[]): Set<string> {
  return new Set(issues.filter((issue) => issue.onBoard && issue.parent === null).flatMap((issue) =>
    issue.subIssues.length === 0 ? [issue.id] : issue.subIssues.filter((sub) => sub.local).map((sub) => sub.id)));
}

export interface IssueTimes {
  /** From the first Thruline label to the last close; null when that cannot be told. */
  cycle: number | null;
  /** Null with `cycle`. */
  phases: Record<Phase, number> | null;
}

/** `history` is the issue's, and `approvals` when the user approved it. */
export function timesOf(history: HistoryEvent[], approvals: number[]): IssueTimes {
  const events = [...history].sort((a, b) => a.at - b.at);
  const start = events.find((event) => event.kind === "added")?.at;
  const end = events.filter((event) => event.kind === "closed").at(-1)?.at;
  if (start === undefined || end === undefined || end < start) return { cycle: null, phases: null };

  const phases: Record<Phase, number> = { talking: 0, approval: 0, blocked: 0, building: 0, review: 0 };
  const stages = new Set<OpenStage>();
  let closed = false;
  let from = start;
  /** The unbroken stretch in Ready that is running, which an approval splits. */
  let ready: { from: number; to: number } | null = null;

  const endReady = () => {
    if (!ready) return;
    const { from: since, to } = ready;
    const approved = approvals.filter((at) => at >= since - SKEW_MS && at <= to + SKEW_MS).sort((a, b) => a - b)[0];
    const split = approved === undefined ? to : Math.min(Math.max(approved, since), to);
    phases.approval += split - since;
    phases.blocked += to - split;
    ready = null;
  };

  const pass = (to: number) => {
    if (to <= from) return;
    // With more than one stage label, the furthest along applies.
    const stage = closed ? undefined : (["review", "building", "ready", "talking"] as const).find((s) => stages.has(s));
    if (stage === "ready") {
      ready = { from: ready?.from ?? from, to };
    } else {
      endReady();
      if (stage) phases[stage] += to - from;
    }
    from = to;
  };

  for (const event of events) {
    pass(Math.min(event.at, end));
    if (event.kind === "closed") closed = true;
    else if (event.kind === "reopened") closed = false;
    else if ("stage" in event && event.stage) {
      if (event.kind === "added") stages.add(event.stage);
      else stages.delete(event.stage);
    }
  }
  endReady();
  return { cycle: end - start, phases };
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const sampled = (values: number[]): number | null => values.length < SAMPLE ? null : median(values);

export interface StatsIssue {
  id: string;
  title: string;
  url: string;
  /** Null for a split issue, which has points only, and for an unsized one. */
  size: Size | null;
  split: boolean;
  /** Null when no unit is sized. */
  points: number | null;
  /** Units with no size, which add no points. */
  unsized: number;
  completedAt: number;
  cycle: number | null;
  /** Time waiting for approval and in Your review. */
  waiting: number | null;
  /** Null when no merged pull request of it was found. */
  added: number | null;
  removed: number | null;
}

export interface Totals {
  issues: number;
  pulls: number;
  points: number;
  unsized: number;
  /** Null below the sample. */
  medianCycle: number | null;
  abandoned: number;
}

export interface Bucket {
  /** The first day of the day or week, at midnight. */
  start: number;
  issues: number;
  pulls: number;
  points: number;
}

export interface PhaseGroup {
  group: "all" | Size;
  /** Issues whose time in each phase is known. */
  count: number;
  phases: Array<{ phase: Phase; share: number | null; median: number | null }>;
}

export interface Stats {
  totals: Totals;
  /** Null for "all". */
  previous: Totals | null;
  buckets: Bucket[];
  phases: PhaseGroup[];
  /** Newest completed first. */
  issues: StatsIssue[];
}

export interface StatsInput {
  /** The board's issues, open and closed. */
  issues: IssueData[];
  /** Of the completed issues in either window, by ID. */
  histories: ReadonlyMap<string, HistoryEvent[]>;
  approvals: ReadonlyMap<string, number[]>;
  /** Every merged pull request of the repository. */
  pulls: MergedPull[];
  /** Of the pull requests of the issues in the current window, by number. */
  lines: ReadonlyMap<number, { added: number; removed: number }>;
}

/** The pull requests that close a unit of the issue. */
export function pullsOf(issue: IssueData, pulls: MergedPull[]): MergedPull[] {
  const units = new Set(doneUnits(issue).map((unit) => unit.id));
  return pulls.filter((pull) => pull.issues.some((id) => units.has(id)));
}

function rowOf(issue: IssueData, input: StatsInput): StatsIssue & { phases: IssueTimes["phases"] } {
  const units = doneUnits(issue);
  const sized = units.flatMap((unit) => unit.size ? [POINTS[unit.size]] : []);
  const split = issue.subIssues.length > 0;
  const { cycle, phases } = timesOf(input.histories.get(issue.id) ?? [], input.approvals.get(issue.id) ?? []);
  const lines = pullsOf(issue, input.pulls).flatMap((pull) => input.lines.get(pull.number) ?? []);
  const sum = (key: "added" | "removed") => lines.length ? lines.reduce((total, line) => total + line[key], 0) : null;
  return {
    id: issue.id,
    title: issue.title,
    url: issue.url,
    size: split ? null : issue.size,
    split,
    points: sized.length ? sized.reduce((total, points) => total + points, 0) : null,
    unsized: units.length - sized.length,
    completedAt: closedAt(issue),
    cycle,
    waiting: phases && phases.approval + phases.review,
    added: sum("added"),
    removed: sum("removed"),
    phases,
  };
}

function totalsOf(rows: StatsIssue[], pulls: number, abandoned: number): Totals {
  return {
    issues: rows.length,
    pulls,
    points: rows.reduce((total, row) => total + (row.points ?? 0), 0),
    unsized: rows.reduce((total, row) => total + row.unsized, 0),
    medianCycle: sampled(rows.flatMap((row) => row.cycle ?? [])),
    abandoned,
  };
}

/** One per day, or per week from Monday for "all", from the start of the window or the first thing in it. */
function bucketsOf(window: StatsWindow, now: number, rows: StatsIssue[], merged: number[]): Bucket[] {
  const weekly = window === "all";
  const times = [...rows.map((row) => row.completedAt), ...merged];
  let first = periodOf(window, now).start;
  if (first === null) {
    if (times.length === 0) return [];
    const day = startOfDay(Math.min(...times));
    first = daysAfter(day, -((day.getDay() + 6) % 7));
  }
  const buckets: Bucket[] = [];
  for (let start = first; start <= now; start = daysAfter(new Date(start), weekly ? 7 : 1)) {
    buckets.push({ start, issues: 0, pulls: 0, points: 0 });
  }
  const of = (at: number) => buckets.filter((bucket) => bucket.start <= at).at(-1);
  for (const row of rows) {
    const bucket = of(row.completedAt);
    if (!bucket) continue;
    bucket.issues++;
    bucket.points += row.points ?? 0;
  }
  for (const at of merged) {
    const bucket = of(at);
    if (bucket) bucket.pulls++;
  }
  return buckets;
}

function phaseGroup(group: PhaseGroup["group"], times: Array<Record<Phase, number>>): PhaseGroup {
  const total = times.reduce((sum, each) => sum + PHASES.reduce((all, phase) => all + each[phase], 0), 0);
  return {
    group,
    count: times.length,
    phases: PHASES.map((phase) => ({
      phase,
      share: total ? times.reduce((sum, each) => sum + each[phase], 0) / total : null,
      median: sampled(times.map((each) => each[phase])),
    })),
  };
}

/** The page needs the phases only summed up. */
function withoutPhases(row: ReturnType<typeof rowOf>): StatsIssue {
  const shown: StatsIssue & { phases?: unknown } = { ...row };
  delete shown.phases;
  return shown;
}

export function statsOf(window: StatsWindow, now: number, input: StatsInput): Stats {
  const { start, previousStart } = periodOf(window, now);
  const units = boardUnits(input.issues);
  const merged = input.pulls.filter((pull) => pull.issues.some((id) => units.has(id)));
  const within = (at: number, from: number | null, to: number) => (from === null || at >= from) && at < to;

  const of = (from: number | null, to: number) => {
    const closed = input.issues.filter((issue) => counts(issue) && within(closedAt(issue), from, to));
    const rows = closed.filter(isCompleted).map((issue) => rowOf(issue, input));
    const pulls = merged.map((pull) => pull.mergedAt).filter((at) => within(at, from, to));
    return { rows, pulls, totals: totalsOf(rows, pulls.length, closed.length - rows.length) };
  };
  const current = of(start, Infinity);
  const rows = current.rows.sort((a, b) => b.completedAt - a.completedAt);
  const timed = rows.flatMap((row) => row.phases ? [{ size: row.size, phases: row.phases }] : []);
  return {
    totals: current.totals,
    previous: start === null ? null : of(previousStart, start).totals,
    buckets: bucketsOf(window, now, rows, current.pulls),
    phases: [
      phaseGroup("all", timed.map((row) => row.phases)),
      ...SIZES.map((size) => phaseGroup(size, timed.filter((row) => row.size === size).map((row) => row.phases))),
    ],
    issues: rows.map(withoutPhases),
  };
}

/** Such as "3d 4h", "5h 12m" or "8m". */
export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  const hours = Math.round(minutes / 60);
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
