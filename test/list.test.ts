import { describe, expect, it } from "vitest";
import type { PullRequest } from "../lib/board";
import { needsYou, progress, rowOf, rowStatus, type IssueRow, type Subtask } from "../lib/list";

const pr = (patch: Partial<PullRequest> = {}): PullRequest => ({
  number: 9, url: "pr-url", state: "open", checks: "ok", changesRequested: false, head: "a", baseSha: "b", fork: false, ...patch,
});
const thread = (state: "waiting" | "failed" | "working" | "idle", role: "design" | "build" | "review" = "build") => ({
  threadId: `thr_${role}`, title: role, state, role,
});
const work = (patch: Partial<Subtask> = {}): Subtask => ({
  name: "Part", stage: "building", queued: null, threads: [], pr: null, blocker: null, ...patch,
});
const row = (patch: Partial<Subtask> = {}) => rowOf({ number: 1, title: "Dark mode", url: "u", ...work(patch) });
const need = (patch: Partial<Subtask>) => needsYou([row(patch)]).map(({ action, reason }) => ({ action, reason }));

describe("needs you", () => {
  it("offers approval until the design is queued", () => {
    expect(need({ stage: "ready" })).toEqual([{ action: { kind: "approve" }, reason: "Design is ready" }]);
    expect(need({ stage: "ready", queued: 1 })).toEqual([]);
    expect(rowStatus(row({ stage: "ready", queued: 1 })).label).toBe("Queued, next");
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
      work({ name: "Schema", stage: "done", pr: pr({ state: "merged" }) }),
      work({ name: "Screen", stage: "review", pr: pr({ number: 10 }) }),
      work({ name: "Docs", threads: [thread("working")] }),
    ],
  };

  it("summarises progress and the most urgent state on the issue", () => {
    expect(progress(split)).toBe("1 of 3 merged");
    expect(rowStatus(split).label).toBe("Needs your review");
    expect(progress(row())).toBeNull();
  });

  it("names the subtask that needs you", () => {
    expect(needsYou([split])).toMatchObject([{ name: "Dark mode › Screen", reason: "PR #10 needs your review" }]);
    expect(needsYou([row({ stage: "review", pr: pr() })])[0]!.name).toBe("Dark mode");
  });
});
