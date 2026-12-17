// What the stats page shows, computed from what was read of GitHub and the
// approval times. Pure: nothing here reads anything.
import { SIZES, type OpenStage, type Size } from "./board";
import { issueLabel } from "./dialect";
import type { MergedPull } from "./codehost";
import type { CostRole, IssueCost, RoleTokens, Tokens } from "./cost";
import type { Category } from "./interruptions";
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

export const CATEGORIES = ["question", "stalled", "failed", "loop", "other"] as const satisfies readonly Category[];
export const CATEGORY_TITLES: Record<Category, string> = {
  question: "A question for you",
  stalled: "Stalled",
  failed: "Thread failed or gone",
  loop: "Review or fix loop",
  other: "Other",
};

export const POINTS: Record<Size, number> = { S: 1, M: 2, L: 4 };
export const ROLE_NAMES: Record<CostRole, string> = { lead: "Lead", design: "Design", build: "Build", review: "Review" };
/** As `COST_ROLES`, which the page must not import with all that reads Burn. */
const COST_ORDER = Object.keys(ROLE_NAMES) as CostRole[];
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
export function doneUnits(issue: IssueData): Array<{ id: string; size: Size | null; url: string }> {
  if (issue.subIssues.length === 0) return [{ id: issue.id, size: issue.size, url: issue.url }];
  return issue.subIssues.filter((sub) => sub.local && sub.state !== "dropped")
    .map(({ id, size, url }) => ({ id, size, url }));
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
  /** What got, or would have got, a pull request of its own. */
  units: number;
  completedAt: number;
  cycle: number | null;
  /** Time waiting for approval and in Your review. */
  waiting: number | null;
  /** Null when no merged pull request of it was found. */
  added: number | null;
  removed: number | null;
  /** Of its units with a recorded review; null when none has one. */
  rounds: number | null;
  unreviewed: number;
  /** Null when it was completed before they were recorded. */
  interruptions: number | null;
}

export interface Rework {
  /** Units with a recorded review, and those left out for having none. */
  units: number;
  unreviewed: number;
  /** Units whose first reviewed commit passed. */
  firstPass: number;
  /** The median is null below the sample. */
  rounds: Array<{ group: "all" | Size; count: number; median: number | null }>;
  /** The unit with the most review rounds; null when none has a recorded review. */
  mostRounds: { unit: string; url: string; rounds: number } | null;
  /** Merged pull requests of the completed issues, and what happened on them. */
  pulls: number;
  conflicted: number;
  failedChecks: number;
  comments: number;
}

export interface Interruptions {
  /** Completed issues since recording began, and those left out for being older. */
  issues: number;
  before: number;
  total: number;
  uninterrupted: number;
  categories: Array<{ category: Category; count: number; time: number }>;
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
  rework: Rework;
  previousRework: Rework | null;
  /** Since when interruptions are recorded. */
  recordedSince: number;
  interruptions: Interruptions;
  previousInterruptions: Interruptions | null;
  /** Newest completed first. */
  issues: StatsIssue[];
}

export interface ReviewRecord {
  unit: string;
  verdict: string | null;
  /** Blocking verdicts on this commit before it was reviewed again. */
  earlierBlocking: number;
}

export interface EventRecord {
  unit: string;
  /** `conflict:<sha>`, `checks:<sha>`, `comment:<id>` or another. */
  key: string;
  /** The pull request of a comment. */
  pr: number | null;
}

export interface InterruptionRecord {
  issue: string;
  parent: string | null;
  category: Category;
  startedAt: number;
  /** Null while it lasts. */
  endedAt: number | null;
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
  /** In the order their commits were first handed over. */
  reviews: ReviewRecord[];
  events: EventRecord[];
  interruptions: InterruptionRecord[];
  recordedSince: number;
}

/** The pull requests that close a unit of the issue. */
export function pullsOf(issue: IssueData, pulls: MergedPull[]): MergedPull[] {
  const units = new Set(doneUnits(issue).map((unit) => unit.id));
  return pulls.filter((pull) => pull.issues.some((id) => units.has(id)));
}

interface UnitReviews {
  unit: string;
  url: string;
  size: Size | null;
  rounds: number;
  firstPass: boolean;
}

/** Null when the unit has no recorded review. */
function reviewsOf(
  { id, size, url }: { id: string; size: Size | null; url: string },
  reviews: ReviewRecord[],
): UnitReviews | null {
  const reviewed = reviews.filter((review) => review.unit === id && (review.verdict !== null || review.earlierBlocking > 0));
  const first = reviewed[0];
  if (!first) return null;
  return {
    unit: id,
    url,
    size,
    rounds: reviewed.reduce((total, review) => total + review.earlierBlocking + (review.verdict === null ? 0 : 1), 0),
    firstPass: first.earlierBlocking === 0 && first.verdict === "pass",
  };
}

/** Those of the issue and of its sub-issues; null when it was completed before they were recorded. */
function interruptionsOf(issue: IssueData, input: StatsInput): InterruptionRecord[] | null {
  if (closedAt(issue) < input.recordedSince) return null;
  // By parent: a sub-issue elsewhere may share its number with an issue here.
  return input.interruptions.filter((row) => (row.parent ?? row.issue) === issue.id);
}

interface Row extends StatsIssue {
  phases: IssueTimes["phases"];
  reviewed: UnitReviews[];
  needed: InterruptionRecord[] | null;
  merged: MergedPull[];
}

function rowOf(issue: IssueData, input: StatsInput): Row {
  const units = doneUnits(issue);
  const sized = units.flatMap((unit) => unit.size ? [POINTS[unit.size]] : []);
  const split = issue.subIssues.length > 0;
  const { cycle, phases } = timesOf(input.histories.get(issue.id) ?? [], input.approvals.get(issue.id) ?? []);
  const merged = pullsOf(issue, input.pulls);
  const lines = merged.flatMap((pull) => input.lines.get(pull.number) ?? []);
  const reviewed = units.flatMap((unit) => reviewsOf(unit, input.reviews) ?? []);
  const needed = interruptionsOf(issue, input);
  const sum = (key: "added" | "removed") => lines.length ? lines.reduce((total, line) => total + line[key], 0) : null;
  return {
    id: issue.id,
    title: issue.title,
    url: issue.url,
    size: split ? null : issue.size,
    split,
    points: sized.length ? sized.reduce((total, points) => total + points, 0) : null,
    unsized: units.length - sized.length,
    units: units.length,
    completedAt: closedAt(issue),
    cycle,
    waiting: phases && phases.approval + phases.review,
    added: sum("added"),
    removed: sum("removed"),
    rounds: reviewed.length ? reviewed.reduce((total, unit) => total + unit.rounds, 0) : null,
    unreviewed: units.length - reviewed.length,
    interruptions: needed && needed.length,
    phases,
    reviewed,
    needed,
    merged,
  };
}

function reworkOf(rows: Row[], events: EventRecord[]): Rework {
  const units = rows.flatMap((row) => row.reviewed);
  const pulls = new Map(rows.flatMap((row) => row.merged).map((pull) => [pull.number, pull]));
  const completed = new Set(rows.flatMap((row) => row.merged.flatMap((pull) => pull.issues)));
  const having = (prefix: string) => {
    const found = new Set(events.filter((event) => event.key.startsWith(prefix) && completed.has(event.unit))
      .map((event) => event.unit));
    return [...pulls.values()].filter((pull) => pull.issues.some((id) => found.has(id))).length;
  };
  return {
    units: units.length,
    unreviewed: rows.reduce((total, row) => total + row.unreviewed, 0),
    firstPass: units.filter((unit) => unit.firstPass).length,
    rounds: (["all", ...SIZES] as const).map((group) => {
      const rounds = units.filter((unit) => group === "all" || unit.size === group).map((unit) => unit.rounds);
      return { group, count: rounds.length, median: sampled(rounds) };
    }),
    mostRounds: units.reduce<Rework["mostRounds"]>((most, { unit, url, rounds }) =>
      most && most.rounds >= rounds ? most : { unit, url, rounds }, null),
    pulls: pulls.size,
    // A conflict or failed check is recorded for the unit, not the pull request.
    conflicted: having("conflict:"),
    failedChecks: having("checks:"),
    comments: events.filter((event) => event.key.startsWith("comment:") && event.pr !== null && pulls.has(event.pr)).length,
  };
}

/** `now` ends what still lasts. */
function summed(rows: Row[], now: number): Interruptions {
  const recorded = rows.flatMap((row) => row.needed ? [row.needed] : []);
  const all = recorded.flat();
  return {
    issues: recorded.length,
    before: rows.length - recorded.length,
    total: all.length,
    uninterrupted: recorded.filter((needed) => needed.length === 0).length,
    categories: CATEGORIES.map((category) => {
      const found = all.filter((row) => row.category === category);
      return {
        category,
        count: found.length,
        time: found.reduce((total, row) => total + Math.max(0, (row.endedAt ?? now) - row.startedAt), 0),
      };
    }),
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

/** The page needs the rest only summed up. */
function shownRow(row: Row): StatsIssue {
  const shown: StatsIssue & Partial<Row> = { ...row };
  delete shown.phases;
  delete shown.reviewed;
  delete shown.needed;
  delete shown.merged;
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
    return {
      rows,
      pulls,
      totals: totalsOf(rows, pulls.length, closed.length - rows.length),
      rework: reworkOf(rows, input.events),
      interruptions: summed(rows, now),
    };
  };
  const current = of(start, Infinity);
  const previous = start === null ? null : of(previousStart, start);
  const rows = current.rows.sort((a, b) => b.completedAt - a.completedAt);
  const timed = rows.flatMap((row) => row.phases ? [{ size: row.size, phases: row.phases }] : []);
  return {
    totals: current.totals,
    previous: previous && previous.totals,
    buckets: bucketsOf(window, now, rows, current.pulls),
    phases: [
      phaseGroup("all", timed.map((row) => row.phases)),
      ...SIZES.map((size) => phaseGroup(size, timed.filter((row) => row.size === size).map((row) => row.phases))),
    ],
    rework: current.rework,
    previousRework: previous && previous.rework,
    recordedSince: input.recordedSince,
    interruptions: current.interruptions,
    previousInterruptions: previous && previous.interruptions,
    issues: rows.map(shownRow),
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

export interface CostFigures {
  /** Of the completed issues with a cost; null when none has one. */
  total: number | null;
  /** Null below the sample. */
  medianPerIssue: number | null;
  /** Cost over points of the issues with a cost and every unit sized; null when there is none. */
  perPoint: number | null;
  /** Some of the cost is a list-price estimate. */
  estimated: boolean;
}

export interface CostStats extends CostFigures {
  previous: CostFigures | null;
  /** Completed issues, and those of them with no cost. */
  completed: number;
  unpriced: number;
  /** Issues behind `perPoint`. */
  pointed: number;
  /** Of the cost per point of each of those; null below the sample. */
  medianPerPoint: number | null;
  /** Units with a cost, by size. */
  bySize: Array<{ size: Size; count: number; median: number | null }>;
  roles: Array<{ role: CostRole; total: number }>;
  /** Completed issues with a cost, newest first. */
  issues: Array<{ id: string; url: string; completedAt: number; cost: number; estimated: boolean; perPoint: number | null }>;
  /** `units` is how many are behind the role's figures. */
  tokens: Array<Omit<RoleTokens, "issues"> & { units: number }>;
  /** Threads asked about their tokens, and those with no figures. */
  threads: number;
  unread: number;
}

export interface CostInput {
  /** The board's issues, open and closed. */
  issues: IssueData[];
  /** Of the completed issues and of the sub-issues of the split ones, by ID. */
  costs: IssueCost[];
  /** Of the threads of the issues completed in the current window. */
  tokens: Tokens;
}

export function costStatsOf(window: StatsWindow, now: number, input: CostInput): CostStats {
  const { start, previousStart } = periodOf(window, now);
  const costs = new Map(input.costs.map((cost) => [cost.id, cost]));

  const of = (from: number | null, to: number) => {
    const completed = input.issues.filter((issue) =>
      isCompleted(issue) && (from === null || closedAt(issue) >= from) && closedAt(issue) < to);
    const priced = completed.flatMap((issue) => {
      const cost = costs.get(issue.id);
      if (!cost) return [];
      const units = doneUnits(issue);
      // An unsized unit would make the issue look dear per point.
      const points = units.length && units.every((unit) => unit.size)
        ? units.reduce((total, unit) => total + POINTS[unit.size!], 0)
        : null;
      return [{ issue, cost, points }];
    });
    const sum = (rows: typeof priced) => rows.reduce((total, row) => total + row.cost.total, 0);
    const pointed = priced.filter((row) => row.points !== null);
    const points = pointed.reduce((total, row) => total + row.points!, 0);
    const figures: CostFigures = {
      total: priced.length ? sum(priced) : null,
      medianPerIssue: sampled(priced.map((row) => row.cost.total)),
      perPoint: points ? sum(pointed) / points : null,
      estimated: priced.some((row) => row.cost.estimated),
    };
    return { completed, priced, pointed, figures };
  };

  const current = of(start, Infinity);
  const units = current.completed.flatMap(doneUnits);
  const roles = new Map<CostRole, number>();
  for (const { cost } of current.priced) {
    for (const { role, total } of cost.roles) roles.set(role, (roles.get(role) ?? 0) + total);
  }
  return {
    ...current.figures,
    previous: start === null ? null : of(previousStart, start).figures,
    completed: current.completed.length,
    unpriced: current.completed.length - current.priced.length,
    pointed: current.pointed.length,
    medianPerPoint: sampled(current.pointed.map((row) => row.cost.total / row.points!)),
    bySize: SIZES.map((size) => {
      const found = units.flatMap((unit) => unit.size === size ? costs.get(unit.id)?.total ?? [] : []);
      return { size, count: found.length, median: sampled(found) };
    }),
    roles: COST_ORDER.flatMap((role) => roles.has(role) ? [{ role, total: roles.get(role)! }] : []),
    issues: current.priced
      .map(({ issue, cost, points }) => ({
        id: issue.id,
        url: issue.url,
        completedAt: closedAt(issue),
        cost: cost.total,
        estimated: cost.estimated,
        perPoint: points === null ? null : cost.total / points,
      }))
      .sort((a, b) => b.completedAt - a.completedAt),
    tokens: input.tokens.roles.map(({ issues, ...role }) => ({
      ...role,
      units: current.completed.filter((issue) => issues.includes(issue.id))
        .reduce((total, issue) => total + doneUnits(issue).length, 0),
    })),
    threads: input.tokens.threads,
    unread: input.tokens.unread,
  };
}

/** The cost of the issues completed in each bucket, in the order of the buckets. */
export function costPerBucket(buckets: Bucket[], issues: CostStats["issues"]): number[] {
  const found = buckets.map(() => 0);
  for (const { completedAt, cost } of issues) {
    // In order of time, so the last to have started by then.
    const index = buckets.filter((bucket) => bucket.start <= completedAt).length - 1;
    if (index >= 0) found[index]! += cost;
  }
  return found;
}

/** Cache reads over all that was read in; null when nothing was. */
export function hitRate({ input, cacheRead, cacheWrite }: { input: number; cacheRead: number; cacheWrite: number }): number | null {
  const read = input + cacheRead + cacheWrite;
  return read ? cacheRead / read : null;
}

export interface Callout {
  text: string;
  /** The issue it is about, when there is one. */
  issue: { id: string; url: string } | null;
}

const percentOf = (share: number): string => `${Math.round(share * 100)}%`;

/** Up to three things worth a look, by fixed rules in order of priority. `costs` is null without Burn. */
export function calloutsOf(stats: Stats, costs: CostStats | null): Callout[] {
  const found: Callout[] = [];
  const say = (text: string, issue: Callout["issue"] = null) => found.push({ text, issue });
  const { rework, interruptions } = stats;

  const all = stats.phases[0]!;
  const waiting = all.phases
    .filter(({ phase }) => phase === "approval" || phase === "review")
    .reduce((total, { share }) => total + (share ?? 0), 0);
  const timed = stats.issues.filter((issue) => issue.cycle !== null).reduce((total, issue) => total + issue.units, 0);
  if (timed >= SAMPLE && waiting > 0.4) {
    say(`Waiting for approval and Your review took ${percentOf(waiting)} of cycle time.`);
  }

  if (rework.units >= SAMPLE && rework.firstPass / rework.units < 0.6) {
    say(`Only ${percentOf(rework.firstPass / rework.units)} of units passed their first review (${rework.firstPass} of ${rework.units}).`);
  }

  const most = rework.mostRounds;
  if (most && most.rounds >= 3) say(`${issueLabel(most.unit)} took ${most.rounds} review rounds.`, { id: most.unit, url: most.url });

  const median = costs?.medianPerPoint ?? null;
  if (costs && median) {
    const dearest = costs.issues
      .filter((issue) => issue.perPoint !== null && issue.perPoint > 2 * median)
      .sort((a, b) => b.perPoint! - a.perPoint!)[0];
    if (dearest) {
      say(
        `${issueLabel(dearest.id)} cost ${(dearest.perPoint! / median).toFixed(1)} times the median per point.`,
        { id: dearest.id, url: dearest.url },
      );
    }
  }

  const cold = (costs?.tokens ?? [])
    .flatMap((tokens) => {
      const rate = hitRate(tokens);
      return rate !== null && rate < 0.5 && tokens.units >= SAMPLE ? [{ role: tokens.role, rate }] : [];
    })
    .sort((a, b) => a.rate - b.rate)[0];
  if (cold) say(`The ${ROLE_NAMES[cold.role]} role's cache hit rate is ${percentOf(cold.rate)}.`);

  if (rework.pulls >= SAMPLE && rework.conflicted / rework.pulls > 0.25) {
    say(`${percentOf(rework.conflicted / rework.pulls)} of pull requests had a merge conflict (${rework.conflicted} of ${rework.pulls}).`);
  }

  const common = [...interruptions.categories].sort((a, b) => b.count - a.count)[0];
  if (common && common.count >= 3) {
    say(`The most common interruption was “${CATEGORY_TITLES[common.category]}”, ${common.count} times.`);
  }

  return found.slice(0, 3);
}

/**
 * Makes the ids of one repository's stats input unique across repositories, so that inputs of
 * several can be put together: issue ids go through `scope`, and a pull request number `n`
 * becomes `n * PR_SLOTS + slot`, since it is only compared with others, never shown.
 */
export const PR_SLOTS = 1024;

export function scopeStatsInput(scope: (id: string) => string, slot: number, input: StatsInput): StatsInput {
  const pr = (number: number) => number * PR_SLOTS + slot;
  const keyed = <T>(map: ReadonlyMap<string, T>) => new Map([...map].map(([id, value]) => [scope(id), value]));
  return {
    issues: input.issues.map((issue) => ({
      ...issue,
      id: scope(issue.id),
      parent: issue.parent === null ? null : scope(issue.parent),
      subIssues: issue.subIssues.map((sub) => ({ ...sub, id: scope(sub.id) })),
    })),
    histories: keyed(input.histories),
    approvals: keyed(input.approvals),
    pulls: input.pulls.map((pull) => ({ ...pull, number: pr(pull.number), issues: pull.issues.map(scope) })),
    lines: new Map([...input.lines].map(([number, lines]) => [pr(number), lines])),
    reviews: input.reviews.map((review) => ({ ...review, unit: scope(review.unit) })),
    events: input.events.map((event) => ({
      ...event, unit: scope(event.unit), pr: event.pr === null ? null : pr(event.pr),
    })),
    interruptions: input.interruptions.map((row) => ({
      ...row, issue: scope(row.issue), parent: row.parent === null ? null : scope(row.parent),
    })),
    recordedSince: input.recordedSince,
  };
}

/** The inputs of several repositories, scoped, as one. */
export function joinStatsInputs(inputs: StatsInput[]): StatsInput {
  return {
    issues: inputs.flatMap((input) => input.issues),
    histories: new Map(inputs.flatMap((input) => [...input.histories])),
    approvals: new Map(inputs.flatMap((input) => [...input.approvals])),
    pulls: inputs.flatMap((input) => input.pulls),
    lines: new Map(inputs.flatMap((input) => [...input.lines])),
    reviews: inputs.flatMap((input) => input.reviews),
    events: inputs.flatMap((input) => input.events),
    interruptions: inputs.flatMap((input) => input.interruptions),
    recordedSince: Math.min(...inputs.map((input) => input.recordedSince)),
  };
}
