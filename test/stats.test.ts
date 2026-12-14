import { describe, expect, it } from "vitest";
import type { MergedPull } from "../lib/codehost";
import { createReads, mapLimited } from "../lib/gh";
import { duration, periodOf, statsOf, timesOf, type StatsInput } from "../lib/stats";
import { githubTracker, type HistoryEvent, type IssueData, type SubIssue } from "../lib/tracker";

const HOUR = 3_600_000;
/** Local time, as the days of the page are. */
const at = (day: number, hour = 0) => new Date(2026, 2, day, hour).getTime();

const added = (stage: "talking" | "ready" | "building" | "review" | null, time: number): HistoryEvent =>
  ({ kind: "added", stage, at: time });
const removed = (stage: "talking" | "ready" | "building" | "review" | null, time: number): HistoryEvent =>
  ({ kind: "removed", stage, at: time });
const closed = (time: number): HistoryEvent => ({ kind: "closed", at: time });

/** Talking 1h, Ready 3h, Building 4h, Your review 2h, from `start`. */
const straight = (start: number): HistoryEvent[] => [
  added("talking", start),
  removed("talking", start + HOUR),
  added("ready", start + HOUR),
  removed("ready", start + 4 * HOUR),
  added("building", start + 4 * HOUR),
  removed("building", start + 8 * HOUR),
  added("review", start + 8 * HOUR),
  closed(start + 10 * HOUR),
];

const issue = (id: number, closedOn: number | null, patch: Partial<IssueData> = {}): IssueData => ({
  id: String(id), title: `Issue ${id}`, url: `u${id}`, author: "me", createdAt: "",
  closedAt: closedOn === null ? null : new Date(closedOn).toISOString(),
  open: closedOn === null, closeReason: closedOn === null ? null : "completed", stage: "done", onBoard: true,
  aside: false, abandoned: false, parent: null, waitsOn: [], subIssues: [], size: "S", ...patch,
});
const sub = (id: number, patch: Partial<SubIssue> = {}): SubIssue => ({
  id: String(id), title: "", url: "", state: "completed", local: true, waitsOn: [], size: "M", ...patch,
});
const pull = (number: number, closes: number[], mergedAt: number): MergedPull => ({
  number, issues: closes.map(String), createdAt: mergedAt - HOUR, mergedAt,
});
const input = (issues: IssueData[], patch: Partial<StatsInput> = {}): StatsInput => ({
  issues, histories: new Map(), approvals: new Map(), pulls: [], lines: new Map(), ...patch,
});

describe("time in each phase", () => {
  it("runs from the first label to the close, splitting Ready at the approval", () => {
    expect(timesOf(straight(0), [2 * HOUR])).toEqual({
      cycle: 10 * HOUR,
      phases: { talking: HOUR, approval: HOUR, blocked: 2 * HOUR, building: 4 * HOUR, review: 2 * HOUR },
    });
  });

  it("counts all of Ready as waiting for approval when none was recorded then", () => {
    expect(timesOf(straight(0), []).phases).toMatchObject({ approval: 3 * HOUR, blocked: 0 });
    expect(timesOf(straight(0), [9 * HOUR]).phases).toMatchObject({ approval: 3 * HOUR, blocked: 0 });
  });

  it("takes an approval a moment off GitHub's clock for that of the stretch", () => {
    expect(timesOf(straight(0), [4 * HOUR + 900]).phases).toMatchObject({ approval: 3 * HOUR, blocked: 0 });
  });

  it("takes the furthest stage present, and none while set aside or closed", () => {
    const history = [
      added("talking", 0),
      added("building", HOUR),
      removed("talking", 2 * HOUR),
      removed("building", 3 * HOUR),
      added(null, 3 * HOUR),
      removed(null, 5 * HOUR),
      added("review", 5 * HOUR),
      closed(6 * HOUR),
      { kind: "reopened" as const, at: 8 * HOUR },
      closed(9 * HOUR),
    ];
    expect(timesOf(history, [])).toEqual({
      cycle: 9 * HOUR,
      phases: { talking: HOUR, approval: 0, blocked: 0, building: 2 * HOUR, review: 2 * HOUR },
    });
  });

  it("tells nothing without a label before the close", () => {
    expect(timesOf([closed(HOUR)], [])).toEqual({ cycle: null, phases: null });
    expect(timesOf([closed(HOUR), added("talking", 2 * HOUR)], [])).toEqual({ cycle: null, phases: null });
  });
});

describe("stats", () => {
  const now = at(20, 12);

  it("takes the last 7 days, today included, and the 7 before", () => {
    expect(periodOf("7", now)).toEqual({ start: at(14), previousStart: at(7) });
    expect(periodOf("all", now)).toEqual({ start: null, previousStart: null });
  });

  it("counts completed top-level issues by close date, and abandoned ones apart", () => {
    const found = statsOf("7", now, input([
      issue(1, at(14)),
      issue(2, at(13, 23)),
      issue(3, at(15), { closeReason: "not_planned", stage: null }),
      issue(4, at(15), { closeReason: "duplicate" }),
      issue(5, at(15), { parent: "1" }),
      issue(6, at(15), { onBoard: false }),
      issue(7, null),
    ]));
    expect(found.issues.map((row) => row.id)).toEqual(["1"]);
    expect(found.totals).toMatchObject({ issues: 1, points: 1, abandoned: 2 });
    expect(found.previous).toMatchObject({ issues: 1, abandoned: 0 });
    expect(statsOf("all", now, input([issue(1, at(14))])).previous).toBeNull();
  });

  it("adds up the points and lines of a split issue's units", () => {
    const split = issue(1, at(19), {
      size: "L",
      subIssues: [sub(2), sub(3, { size: null }), sub(4, { state: "dropped" }), sub(5, { local: false })],
    });
    const found = statsOf("7", now, input([split, issue(6, at(19), { size: null })], {
      pulls: [pull(10, [2], at(18)), pull(11, [2, 3], at(19)), pull(12, [99], at(19))],
      lines: new Map([[10, { added: 5, removed: 1 }], [11, { added: 7, removed: 2 }]]),
    }));
    expect(found.issues[0]).toMatchObject({ split: true, size: null, points: 2, unsized: 1, added: 12, removed: 3 });
    expect(found.issues[1]).toMatchObject({ points: null, unsized: 1, added: null, removed: null, cycle: null, waiting: null });
    expect(found.totals).toMatchObject({ points: 2, unsized: 2, pulls: 2 });
  });

  it("counts pull requests on the day they merged, those of open split issues too", () => {
    const open = issue(1, null, { stage: "building", subIssues: [sub(2), sub(3, { state: "open" })] });
    const found = statsOf("7", now, input([open], { pulls: [pull(10, [2], at(16, 5)), pull(11, [2], at(8))] }));
    expect(found.totals.pulls).toBe(1);
    expect(found.previous!.pulls).toBe(1);
    expect(found.buckets).toHaveLength(7);
    expect(found.buckets[2]).toEqual({ start: at(16), issues: 0, pulls: 1, points: 0 });
  });

  it("counts each merged pull request of any unit on the board once", () => {
    const split = issue(1, null, { subIssues: [sub(2, { state: "dropped" }), sub(3), sub(4, { local: false })] });
    const abandoned = issue(5, at(15), { closeReason: "not_planned", stage: null, abandoned: true });
    const found = statsOf("7", now, input([split, abandoned, issue(6, at(15), { onBoard: false })], {
      pulls: [pull(10, [2, 3], at(16)), pull(11, [5], at(16)), pull(12, [4], at(16)), pull(13, [6], at(16)), pull(14, [1], at(16))],
    }));
    expect(found.totals.pulls).toBe(2);
    expect(found.issues).toEqual([]);
  });

  it("buckets all time by the week, from Monday", () => {
    const found = statsOf("all", now, input([issue(1, at(4, 9)), issue(2, at(20))]));
    expect(found.buckets.map(({ start, issues }) => [start, issues])).toEqual([[at(2), 1], [at(9), 0], [at(16), 1]]);
    expect(statsOf("all", now, input([])).buckets).toEqual([]);
  });

  it("withholds medians below five, and shares out the time overall and by size", () => {
    const five = (count: number) => Array.from({ length: count }, (_, i) => issue(i + 1, at(19)));
    const histories = (issues: IssueData[]) => new Map(issues.map(({ id }) => [id, straight(at(18))]));
    const four = five(4);
    const few = statsOf("7", now, input(four, { histories: histories(four) }));
    expect(few.totals.medianCycle).toBeNull();
    expect(few.phases[0]!.phases[0]).toEqual({ phase: "talking", share: 0.1, median: null });

    const enough = five(5);
    const found = statsOf("7", now, input(enough, { histories: histories(enough) }));
    expect(found.totals.medianCycle).toBe(10 * HOUR);
    expect(found.phases.map(({ group, count }) => [group, count])).toEqual([["all", 5], ["S", 5], ["M", 0], ["L", 0]]);
    expect(found.phases[1]!.phases[3]).toEqual({ phase: "building", share: 0.4, median: 4 * HOUR });
    expect(found.phases[2]!.phases[3]).toEqual({ phase: "building", share: null, median: null });
    expect(found.issues[0]).toMatchObject({ cycle: 10 * HOUR, waiting: 5 * HOUR });
  });

  it("writes durations", () => {
    expect([8 * 60_000, 5.2 * HOUR, 76 * HOUR].map(duration)).toEqual(["8m", "5h 12m", "3d 4h"]);
  });
});

describe("reading for the stats", () => {
  it("reads every page of an issue's events, keeping labels, closes and reopenings", async () => {
    const event = (name: string, label?: string) =>
      ({ event: name, created_at: "2026-03-01T10:00:00Z", ...(label ? { label: { name: label } } : {}) });
    const pages = [
      [event("labeled", "thruline:talking"), event("labeled", "size:S"), ...Array(98).fill(event("mentioned"))],
      [event("unlabeled", "thruline:aside"), event("closed"), event("reopened")],
    ];
    const tracker = githubTracker(async (args) => {
      const page = Number(/&page=(\d+)/.exec(args[1]!)![1]);
      expect(args[1]).toContain("repos/me/app/issues/1/events?");
      return JSON.stringify(pages[page - 1]);
    }, createReads(), true);
    const time = Date.parse("2026-03-01T10:00:00Z");
    expect(await tracker.history("me/app", "1")).toEqual([
      { kind: "added", stage: "talking", at: time },
      { kind: "removed", stage: null, at: time },
      { kind: "closed", at: time },
      { kind: "reopened", at: time },
    ]);
  });

  it("runs a few at once, in order, and stops at a failure", async () => {
    let running = 0;
    let most = 0;
    const items = Array.from({ length: 30 }, (_, i) => i);
    const found = await mapLimited(items, async (i) => {
      most = Math.max(most, ++running);
      await Promise.resolve();
      running--;
      return i * 2;
    });
    expect(found).toEqual(items.map((i) => i * 2));
    expect(most).toBe(8);
    let started = 0;
    await expect(mapLimited(items, async () => {
      started++;
      throw new Error("rate limited");
    })).rejects.toThrow("rate limited");
    expect(started).toBe(8);
  });
});
