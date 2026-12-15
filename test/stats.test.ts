import { describe, expect, it } from "vitest";
import type { MergedPull } from "../lib/codehost";
import { createReads, mapLimited } from "../lib/gh";
import type { IssueCost, RoleTokens } from "../lib/cost";
import {
  calloutsOf, costPerBucket, costStatsOf, duration, hitRate, periodOf, statsOf, timesOf, type CostInput, type StatsInput,
} from "../lib/stats";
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
  issues, histories: new Map(), approvals: new Map(), pulls: [], lines: new Map(),
  reviews: [], events: [], interruptions: [], recordedSince: 0, ...patch,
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

  const review = (unit: number, verdict: string | null, earlierBlocking = 0) =>
    ({ unit: String(unit), verdict, earlierBlocking });

  it("takes rounds and the first pass from each unit's reviews", () => {
    const split = issue(1, at(19), { subIssues: [sub(2), sub(3, { size: "L" }), sub(4)] });
    const found = statsOf("7", now, input([split, issue(5, at(19)), issue(6, at(19)), issue(7, at(8))], {
      reviews: [
        review(2, "pass"),
        review(3, "blocking"), review(3, "pass"),
        // No verdict yet, so no recorded review.
        review(4, null),
        // Blocked once, then passed when the same commit was reviewed again.
        review(5, "pass", 1),
        // The first one never got a verdict.
        review(6, null), review(6, "pass"),
        review(7, "blocking"),
      ],
    }));
    expect(found.rework).toMatchObject({ units: 4, unreviewed: 1, firstPass: 2 });
    expect(found.rework.rounds.map(({ group, count, median }) => [group, count, median]))
      .toEqual([["all", 4, null], ["S", 2, null], ["M", 1, null], ["L", 1, null]]);
    expect(found.previousRework).toMatchObject({ units: 1, firstPass: 0 });
    expect(found.issues.map(({ id, rounds, unreviewed }) => [id, rounds, unreviewed]))
      .toEqual([["1", 3, 1], ["5", 2, 0], ["6", 1, 0]]);

    const five = Array.from({ length: 5 }, (_, i) => issue(i + 1, at(19)));
    const enough = statsOf("7", now, input(five, {
      reviews: five.flatMap(({ id }) => Number(id) > 3 ? [review(Number(id), "pass")]
        : [review(Number(id), "blocking"), review(Number(id), "pass")]),
    }));
    expect(enough.rework.rounds[0]).toEqual({ group: "all", count: 5, median: 2 });
  });

  it("counts conflicts, failed checks and comments of the completed issues' pull requests", () => {
    const event = (unit: number, key: string, pr: number | null = null) => ({ unit: String(unit), key, pr });
    const found = statsOf("7", now, input([issue(1, at(19)), issue(2, at(19)), issue(3, null)], {
      pulls: [pull(10, [1], at(18)), pull(11, [2], at(18)), pull(12, [3], at(18))],
      events: [
        event(1, "conflict:a"), event(1, "conflict:b"), event(1, "checks:a"), event(2, "checks:c"),
        event(1, "comment:5", 10), event(1, "comment:6", 10), event(1, "own:7"),
        event(3, "conflict:d"), event(3, "comment:8", 12),
      ],
    }));
    expect(found.rework).toMatchObject({ pulls: 2, conflicted: 1, failedChecks: 2, comments: 2 });
  });

  it("sums interruptions by cause, leaving out issues completed before they were recorded", () => {
    const stop = (id: number, parent: number | null, category: "question" | "stalled", hours: number | null) => ({
      issue: String(id), parent: parent === null ? null : String(parent), category,
      startedAt: at(18), endedAt: hours === null ? null : at(18, hours),
    });
    const split = issue(1, at(19), { subIssues: [sub(2)] });
    const found = statsOf("7", now, input([split, issue(3, at(19)), issue(4, at(15))], {
      recordedSince: at(16),
      interruptions: [
        stop(1, null, "question", 1), stop(2, 1, "question", 2), stop(2, 1, "stalled", 3),
        // A sub-issue elsewhere numbered like the issue here.
        stop(3, 9, "stalled", 4), stop(4, null, "stalled", 5),
      ],
    }));
    expect(found.interruptions).toMatchObject({ issues: 2, before: 1, total: 3, uninterrupted: 1 });
    expect(found.interruptions.categories.slice(0, 3)).toEqual([
      { category: "question", count: 2, time: 3 * HOUR },
      { category: "stalled", count: 1, time: 3 * HOUR },
      { category: "failed", count: 0, time: 0 },
    ]);
    expect(found.issues.map((row) => [row.id, row.interruptions])).toEqual([["1", 3], ["3", 0], ["4", null]]);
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

const cost = (id: number, total: number, estimated = false): IssueCost =>
  ({ id: String(id), total, estimated, roles: [{ role: "build", total }] });
const costInput = (issues: IssueData[], patch: Partial<CostInput> = {}): CostInput =>
  ({ issues, costs: [], tokens: { roles: [], threads: 0, unread: 0 }, ...patch });
const roleTokens = (patch: Partial<RoleTokens> = {}): RoleTokens =>
  ({ role: "build", input: 60, output: 5, cacheRead: 30, cacheWrite: 10, model: "m", issues: [], ...patch });

describe("cost figures", () => {
  const now = at(20, 12);

  it("sums the completed issues of each window, leaving out those with no cost", () => {
    const issues = [
      issue(1, at(19)), issue(2, at(18), { size: "L" }), issue(3, at(17), { size: null }), issue(4, at(16)),
      issue(5, at(10)),
    ];
    const found = costStatsOf("7", now, costInput(issues, {
      costs: [cost(1, 2), cost(2, 4, true), cost(3, 9), cost(5, 1)],
    }));
    expect(found).toMatchObject({
      total: 15, estimated: true, completed: 4, unpriced: 1, medianPerIssue: null,
      // The unsized one counts in the total but not per point.
      pointed: 2, perPoint: 6 / 5, medianPerPoint: null,
      previous: { total: 1, perPoint: 1, estimated: false },
      roles: [{ role: "build", total: 15 }],
    });
    expect(found.issues.map(({ id, perPoint }) => [id, perPoint])).toEqual([["1", 2], ["2", 1], ["3", null]]);
    expect(costStatsOf("all", now, costInput(issues)).previous).toBeNull();
  });

  it("takes medians per issue and per unit of each size from five", () => {
    const split = issue(9, at(19), { size: null, subIssues: [sub(10), sub(11), sub(12, { state: "dropped" })] });
    const issues = [1, 2, 3, 4].map((id) => issue(id, at(19), { size: "M" }));
    const found = costStatsOf("7", now, costInput([...issues, split], {
      costs: [cost(1, 1), cost(2, 2), cost(3, 3), cost(4, 4), cost(9, 20), cost(10, 5), cost(11, 6), cost(12, 100)],
    }));
    expect(found.medianPerIssue).toBe(3);
    expect(found.medianPerPoint).toBe(1.5);
    expect(found.bySize).toEqual([
      { size: "S", count: 0, median: null }, { size: "M", count: 6, median: 3.5 }, { size: "L", count: 0, median: null },
    ]);
    // The split issue's two units make four points.
    expect(found.issues.find((each) => each.id === "9")!.perPoint).toBe(5);
  });

  it("counts the units behind each role's tokens and puts cost in its bucket", () => {
    const issues = [issue(1, at(19)), issue(9, at(18), { subIssues: [sub(10), sub(11)] })];
    const found = costStatsOf("7", now, costInput(issues, {
      costs: [cost(1, 2), cost(9, 3)],
      tokens: { roles: [roleTokens({ issues: ["1", "9"] })], threads: 4, unread: 1 },
    }));
    expect(found).toMatchObject({ tokens: [{ role: "build", units: 3 }], threads: 4, unread: 1 });
    const buckets = [17, 18, 19].map((day) => ({ start: at(day), issues: 0, pulls: 0, points: 0 }));
    expect(costPerBucket(buckets, found.issues)).toEqual([0, 3, 2]);
    expect(hitRate(roleTokens())).toBe(0.3);
    expect(hitRate({ input: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  });
});

describe("callouts", () => {
  const now = at(20, 12);
  const five = [1, 2, 3, 4, 5].map((id) => issue(id, at(19)));
  const reviews = (verdicts: string[], earlierBlocking = 0) =>
    verdicts.map((verdict, index) => ({ unit: String(index + 1), verdict, earlierBlocking }));
  const texts = (found: ReturnType<typeof calloutsOf>) => found.map((callout) => callout.text);

  it("says nothing with nothing to say", () => {
    expect(calloutsOf(statsOf("7", now, input([])), null)).toEqual([]);
    expect(calloutsOf(statsOf("7", now, input(five)), costStatsOf("7", now, costInput(five)))).toEqual([]);
  });

  it("names waiting, first reviews and many rounds, in that order, and no more than three", () => {
    const stats = statsOf("7", now, input(five, {
      histories: new Map(five.map((each) => [each.id, straight(at(18))])),
      reviews: [
        ...reviews(["blocking", "blocking", "blocking", "pass", "pass"]),
        { unit: "1", verdict: "blocking", earlierBlocking: 0 },
        { unit: "1", verdict: "pass", earlierBlocking: 0 },
      ],
      interruptions: [1, 2, 3].map((id) =>
        ({ issue: String(id), parent: null, category: "stalled" as const, startedAt: 0, endedAt: 1 })),
    }));
    expect(calloutsOf(stats, null)).toEqual([
      { text: "Waiting for approval and Your review took 50% of cycle time.", issue: null },
      { text: "Only 40% of units passed their first review (2 of 5).", issue: null },
      { text: "#1 took 3 review rounds.", issue: { id: "1", url: "u1" } },
    ]);
  });

  it("withholds shares of fewer than five units, but not rounds or interruptions", () => {
    const few = five.slice(0, 4);
    const stats = statsOf("7", now, input(few, {
      histories: new Map(few.map((each) => [each.id, straight(at(18))])),
      reviews: [{ unit: "2", verdict: "pass", earlierBlocking: 3 }],
      interruptions: [1, 2, 3].map((id) =>
        ({ issue: String(id), parent: null, category: "question" as const, startedAt: 0, endedAt: 1 })),
    }));
    expect(texts(calloutsOf(stats, null))).toEqual([
      "#2 took 4 review rounds.",
      "The most common interruption was “A question for you”, 3 times.",
    ]);
  });

  it("names a dear issue, a cold cache and merge conflicts", () => {
    const stats = statsOf("7", now, input(five, {
      pulls: five.map((each, index) => pull(index + 1, [Number(each.id)], at(19))),
      events: [{ unit: "1", key: "conflict:a", pr: null }, { unit: "2", key: "conflict:b", pr: null }],
    }));
    const costs = costStatsOf("7", now, costInput(five, {
      costs: [cost(1, 1), cost(2, 1), cost(3, 1), cost(4, 2.5), cost(5, 3)],
      tokens: {
        roles: [roleTokens({ issues: five.map((each) => each.id) }), roleTokens({ role: "lead", cacheRead: 0, issues: ["1"] })],
        threads: 2,
        unread: 0,
      },
    }));
    expect(calloutsOf(stats, costs)).toEqual([
      { text: "#5 cost 3.0 times the median per point.", issue: { id: "5", url: "u5" } },
      { text: "The Build role's cache hit rate is 30%.", issue: null },
      { text: "40% of pull requests had a merge conflict (2 of 5).", issue: null },
    ]);
  });
});
