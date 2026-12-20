import { describe, expect, it } from "vitest";
import type { PullRequest } from "../lib/codehost";
import { issueLabel } from "../lib/dialect";
import { age, hasOwnId, needsYou, progress, rowOf, rowStatus, subtaskStatus, type IssueRow, type Subtask } from "../lib/list";

const pr = (patch: Partial<PullRequest> = {}): PullRequest => ({
  number: 9, url: "pr-url", state: "open", checks: "ok", changesRequested: false, head: "a", baseSha: "b", fork: false,
  mergeable: "clean", checkRuns: null, ...patch,
});
const thread = (state: "waiting" | "failed" | "working" | "idle", role: "design" | "build" | "review" = "build") => ({
  threadId: `thr_${role}`, title: role, state, role,
});
const work = (patch: Partial<Subtask> = {}): Subtask => ({
  id: "1", name: "Part", stage: "building", approved: false, threads: [], pr: null, blocker: null, waiting: null,
  reviewPassed: false,
  handled: false, ...patch,
});
const row = (patch: Partial<Subtask> = {}) => rowOf({ title: "Dark mode", url: "u", ...work(patch) });
const need = (patch: Partial<Subtask>) => needsYou([row(patch)]).map(({ action, reason }) => ({ action, reason }));

describe("needs you", () => {
  it("offers approval until the design is approved", () => {
    expect(need({ stage: "ready" })).toEqual([{ action: { kind: "approve" }, reason: "Design is ready" }]);
    expect(need({ stage: "ready", approved: true })).toEqual([]);
    expect(rowStatus(row({ stage: "ready", approved: true })).label).toBe("Starting");
    expect(rowStatus(row({ stage: "ready", approved: true, waiting: "Waits on #4" })).label).toBe("Waits on #4");
  });

  it("offers approval in Ready even when a thread needs you", () => {
    expect(need({ stage: "ready", threads: [thread("failed", "design")] })).toEqual([
      { action: { kind: "approve" }, reason: "Design is ready" },
      { action: { kind: "thread", threadId: "thr_design" }, reason: "Design thread failed" },
    ]);
    const split = { ...row({ stage: "ready" }), subtasks: [work({ id: "5", stage: "ready" })] };
    expect(needsYou([split])).toMatchObject([
      { of: "1", action: { kind: "approve" } },
      { of: "5", action: { kind: "approve", subtask: "5" } },
    ]);
  });

  it("names the pull request that is waiting", () => {
    const open = { kind: "pr", url: "pr-url" };
    expect(need({ stage: "review", pr: pr() })).toEqual([{ action: open, reason: "PR #9 needs your review" }]);
    expect(need({ stage: "review", pr: pr({ checks: "failing" }) })).toEqual([
      { action: open, reason: "PR #9 has failing checks" },
    ]);
    expect(need({ pr: pr(), blocker: "3 blocking reviews" })).toEqual([{ action: open, reason: "PR #9: 3 blocking reviews" }]);
    expect(need({ pr: pr({ checks: "failing" }), threads: [thread("working")] })).toEqual([]);
  });

  it("leaves conflicts and failing checks to Thruline where it handles them", () => {
    const conflicting = pr({ mergeable: "conflicting" });
    expect(need({ pr: conflicting })).toEqual([
      { action: { kind: "pr", url: "pr-url" }, reason: "PR #9 has merge conflicts" },
    ]);
    expect(need({ pr: conflicting, handled: true })).toEqual([]);
    expect(need({ pr: pr({ checks: "failing" }), handled: true })).toEqual([]);
    expect(rowStatus(row({ pr: conflicting, handled: true })).label).toBe("Merge conflict");
    expect(need({ pr: pr({ changesRequested: true }), handled: true })).toEqual([]);
    expect(need({ pr: pr(), handled: true, blocker: "Bot comments after 2 rounds" })).toEqual([
      { action: { kind: "pr", url: "pr-url" }, reason: "PR #9: Bot comments after 2 rounds" },
    ]);
    expect(need({ pr: conflicting, handled: true, blocker: "Checks failed on 3 commits" })).toEqual([
      { action: { kind: "pr", url: "pr-url" }, reason: "PR #9: Checks failed on 3 commits" },
    ]);
  });

  it("opens the thread that is waiting, failed or stuck", () => {
    expect(need({ threads: [thread("waiting", "design")] })).toEqual([
      { action: { kind: "thread", threadId: "thr_design" }, reason: "Design thread is waiting on you" },
    ]);
    expect(need({ threads: [thread("idle", "design"), thread("idle", "review")], blocker: "Review stalled" })).toEqual([
      { action: { kind: "thread", threadId: "thr_review" }, reason: "Review stalled" },
    ]);
    expect(need({ blocker: "Build thread is gone" })).toEqual([
      { action: { kind: "issue" }, reason: "Build thread is gone" },
    ]);
  });
});

describe("subtasks", () => {
  const split: IssueRow = {
    ...row(),
    subtasks: [
      work({ id: "2", name: "Schema", stage: "done", pr: pr({ state: "merged" }) }),
      work({ id: "3", name: "Screen", stage: "review", pr: pr({ number: 10 }) }),
      work({ id: "4", name: "Docs", threads: [thread("working")] }),
    ],
  };

  it("summarises progress and the most urgent state on the issue", () => {
    expect(progress(split)).toBe("1 of 3 merged");
    expect(rowStatus(split).label).toBe("Needs your review");
    expect(progress(row())).toBeNull();
  });

  it("approves a subtask added later, or a changed design, on its own", () => {
    const added = { ...split, subtasks: [work({ id: "5", name: "Extra", stage: "ready" })] };
    expect(needsYou([added])).toMatchObject([{ action: { kind: "approve", subtask: "5" } }]);
    const changed = { ...split, subtasks: [work({ id: "5", stage: "talking", blocker: "Design change needs your approval" })] };
    expect(needsYou([changed])).toMatchObject([{ action: { kind: "approve", subtask: "5" } }]);
  });

  it("shows why a subtask has not started, without asking for anything", () => {
    const waiting = work({ id: "5", waiting: "Waits on #4" });
    expect(subtaskStatus(waiting)).toEqual({ label: "Waits on #4", tone: "quiet" });
    expect(needsYou([{ ...split, subtasks: [waiting] }])).toEqual([]);
  });

  it("opens the Lead for what concerns the whole issue", () => {
    const lead = { threadId: "thr_lead", title: "Lead", state: "idle" as const, role: "lead" as const };
    const stuck = { ...split, threads: [lead], blocker: "Lead stalled", subtasks: [] };
    expect(needsYou([stuck])).toMatchObject([{ action: { kind: "thread", threadId: "thr_lead" }, reason: "Lead stalled" }]);
    expect(rowStatus(stuck).label).toBe("Lead stalled");
  });

  it("names the subtask that needs you", () => {
    expect(needsYou([split])).toMatchObject([{ name: "Dark mode › Screen", reason: "PR #10 needs your review" }]);
    expect(needsYou([row({ stage: "review", pr: pr() })])[0]!.name).toBe("Dark mode");
  });
});

describe("age", () => {
  it.each([
    [0, "0m"], [-5, "0m"], [59, "59m"], [60, "1h"], [23 * 60, "23h"], [24 * 60, "1d"],
    [29 * 1440, "29d"], [30 * 1440, "1mo"], [364 * 1440, "12mo"], [365 * 1440, "1y"],
  ])("says %i minutes as %s", (minutes, says) => {
    const now = Date.parse("2026-06-01T00:00:00Z");
    expect(age(new Date(now - minutes * 60_000).toISOString(), now)).toBe(says);
  });
});

describe("questions and the Design thread", () => {
  it("opens the thread that is asking", () => {
    for (const blocker of ["Question for you", "Design answer stalled"]) {
      expect(need({ blocker, asking: "thr_asking", threads: [thread("idle")] }))
        .toEqual([{ action: { kind: "thread", threadId: "thr_asking" }, reason: blocker }]);
    }
  });

  it("says a row is waiting on Design, also with a pull request open", () => {
    expect(subtaskStatus(work({ waiting: "Waiting on Design", pr: pr() })).label).toBe("Waiting on Design");
  });
});

describe("subtask ids", () => {
  const split = (parent: string, ids: string[]): IssueRow => ({
    ...row({ id: parent }),
    subtasks: ids.map((id) => work({ id, name: `Part ${id}` })),
  });

  it("shows the label of a GitHub or Jira subtask, and only of one with an id of its own", () => {
    const github = split("12", ["13", "14"]);
    const jira = split("PROJ-12", ["PROJ-15"]);
    const labels = [github, jira].flatMap((r) => r.subtasks.filter((s) => hasOwnId(r, s)).map((s) => issueLabel(s.id)));
    expect(labels).toEqual(["#13", "#14", "PROJ-15"]);
  });

  it("leaves the implicit subtask of an issue with no sub-issues alone", () => {
    const plain = row({ id: "12" });
    expect(plain.subtasks.map((s) => hasOwnId(plain, s))).toEqual([false]);
  });
});
