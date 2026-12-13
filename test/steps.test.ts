import { describe, expect, it } from "vitest";
import type { Role, ThreadState } from "../lib/board";
import type { PullRequest } from "../lib/codehost";
import { rowOf, type IssueRow, type ListThread, type Subtask } from "../lib/list";
import { isSplit, rowSteps, subtaskSteps, type Step, type StepKind } from "../lib/steps";

const pr = (patch: Partial<PullRequest> = {}): PullRequest => ({
  number: 9, url: "pr-url", state: "open", checks: "ok", changesRequested: false, head: "a", baseSha: "b", fork: false,
  mergeable: "clean", checkRuns: null, ...patch,
});
const thread = (role: Role, state: ThreadState = "idle", threadId = `thr_${role}`): ListThread => ({
  threadId, title: role, state, role,
});
const work = (patch: Partial<Subtask> = {}): Subtask => ({
  id: "1", name: "Part", stage: "building", approved: false, threads: [thread("lead")], pr: null, blocker: null,
  waiting: null, reviewPassed: false, handled: false, ...patch,
});
const row = (patch: Partial<Subtask> = {}) => rowOf({ title: "Dark mode", url: "issue-url", ...work(patch) });
const split = (subtasks: Subtask[], patch: Partial<IssueRow> = {}): IssueRow => ({
  ...row(), threads: [thread("design"), thread("lead")], subtasks, ...patch,
});
const part = (patch: Partial<Subtask> = {}) => work({ id: "2", threads: [], ...patch });

const at = (steps: Step[], kind: StepKind) => steps.find((step) => step.kind === kind)!;
const summary = (steps: Step[]) => steps.map((step) => `${step.kind} ${step.state}: ${step.note}`);
const single = (patch: Partial<Subtask>, kind: StepKind) => {
  const { state, note } = at(rowSteps(row(patch)), kind);
  return `${state}: ${note}`;
};

describe("an issue without sub-issues", () => {
  it("has five steps", () => {
    expect(summary(rowSteps(row({ stage: "talking", threads: [thread("design", "working")] })))).toEqual([
      "issue done: open",
      "design working: working",
      "build pending: pending",
      "review pending: pending",
      "pr pending: pending",
    ]);
  });

  it("follows the Design thread in Talking, then asks for approval", () => {
    expect(single({ stage: "talking", threads: [] }, "design")).toBe("pending: pending");
    expect(single({ stage: "talking", threads: [thread("design", "working"), thread("design", "failed")] }, "design"))
      .toBe("blocked: failed");
    expect(single({ stage: "talking", threads: [thread("design", "failed"), thread("design", "waiting")] }, "design"))
      .toBe("waiting: waiting on you");
    expect(single({ stage: "ready", threads: [] }, "design")).toBe("waiting: approve");
    expect(single({ stage: "ready", approved: true, threads: [] }, "design")).toBe("done: approved");
  });

  it("does not need a design when moved past Ready by hand", () => {
    expect(single({ threads: [thread("build")] }, "design")).toBe("unneeded: not needed");
    expect(single({ threads: [], blocker: "Lead thread is gone" }, "design")).toBe("done: approved");
  });

  it("says what an approved issue is doing before it starts", () => {
    const approved = { stage: "ready" as const, approved: true, threads: [] };
    expect(single(approved, "build")).toBe("pending: starting");
    expect(single({ ...approved, waiting: "Waits on #4" }, "build")).toBe("pending: Waits on #4");
    expect(at(rowSteps(row({ ...approved, waiting: "Waits on #4" })), "build").short).toBe("Waits on #4");
    expect(single({ ...approved, blocker: "Build could not start, retrying: no such provider" }, "build"))
      .toBe("blocked: could not start, retrying");
  });

  it("is built once there is a pull request and the builder has stopped", () => {
    const builder = (state: ThreadState) => [thread("lead"), thread("build", state)];
    expect(single({ pr: pr(), threads: builder("working") }, "build")).toBe("working: working");
    expect(single({ pr: pr(), threads: builder("idle") }, "build")).toBe("done: done");
    expect(single({ pr: pr(), threads: builder("idle"), blocker: "Build stalled" }, "build")).toBe("blocked: stalled");
  });

  it("shows Build and Review done before there is a pull request, and PR pending", () => {
    const threads = [thread("lead"), thread("build"), thread("review")];
    expect(single({ threads }, "build")).toBe("done: done");
    expect(single({ threads }, "review")).toBe("pending: pending");
    expect(single({ threads, reviewPassed: true }, "review")).toBe("done: done");
    expect(single({ threads, reviewPassed: true }, "pr")).toBe("pending: pending");
  });

  it("shows the Lead's problems, questions and errors on Build", () => {
    expect(single({ threads: [thread("lead", "waiting")] }, "build")).toBe("waiting: waiting on you");
    expect(single({ threads: [thread("lead", "failed")] }, "build")).toBe("blocked: failed");
    expect(single({ blocker: "Lead stalled" }, "build")).toBe("blocked: Lead stalled");
    expect(single({ blocker: "Automation failed, retrying" }, "build")).toBe("blocked: Automation failed, retrying");
    const asked = at(rowSteps(row({ blocker: "Question for you", threads: [thread("lead"), thread("build")] })), "build");
    expect(asked).toMatchObject({ state: "waiting", note: "question", target: { threadId: "thr_lead" } });
  });

  it("shows review blockers on Review only", () => {
    for (const [blocker, note] of [
      ["Review stalled", "stalled"],
      ["Review thread is gone", "gone"],
      ["Review thread failed", "failed"],
      ["3 blocking reviews", "3 blocking reviews"],
      ["Fork PR, not reviewed", "fork PR"],
      ["Unreviewed commit on PR", "unreviewed commit"],
    ]) {
      expect(single({ pr: pr(), blocker }, "review")).toBe(`blocked: ${note}`);
      expect(single({ pr: pr(), blocker }, "build")).toBe("done: done");
    }
    expect(single({ pr: pr(), threads: [thread("review", "working")] }, "review")).toBe("working: working");
    expect(single({ stage: "review", pr: pr() }, "review")).toBe("done: done");
    expect(single({ pr: pr({ state: "merged" }) }, "review")).toBe("done: done");
  });

  it("asks for you on the pull request only when the row does", () => {
    const failing = pr({ checks: "failing" });
    expect(single({ stage: "review", pr: pr() }, "pr")).toBe("waiting: review");
    expect(single({ stage: "review", pr: failing }, "pr")).toBe("blocked: checks failing");
    expect(single({ pr: pr({ changesRequested: true }) }, "pr")).toBe("blocked: changes requested");
    expect(single({ pr: failing, threads: [thread("build", "working")] }, "pr")).toBe("pending: checks failing");
    expect(single({ pr: pr({ state: "draft" }) }, "pr")).toBe("pending: draft");
    expect(single({ stage: "review", pr: pr({ state: "draft" }) }, "pr")).toBe("pending: draft");
    expect(single({ pr: pr() }, "pr")).toBe("pending: agent review");
    expect(single({ pr: pr({ state: "merged" }) }, "pr")).toBe("done: merged");
  });

  it("shows a merge conflict, asking for you only where Thruline does not handle it", () => {
    const conflicting = pr({ mergeable: "conflicting" });
    expect(single({ pr: conflicting }, "pr")).toBe("blocked: merge conflict");
    expect(single({ pr: conflicting, handled: true }, "pr")).toBe("pending: merge conflict");
    expect(single({ stage: "review", pr: conflicting, handled: true }, "pr")).toBe("waiting: review");
    expect(single({ pr: pr({ changesRequested: true }) }, "pr")).toBe("blocked: changes requested");
    expect(single({ pr: pr({ changesRequested: true }), handled: true }, "pr")).toBe("pending: changes requested");
  });

  it("opens the issue, the pull request or the thread that set the state", () => {
    const steps = rowSteps(row({
      pr: pr(),
      threads: [
        thread("build", "idle", "new"), thread("build", "working", "busy"), thread("design"), thread("design", "idle", "old"),
      ],
    }));
    expect(steps.map((step) => step.target)).toEqual([
      { kind: "url", url: "issue-url" },
      { kind: "thread", threadId: "thr_design" },
      { kind: "thread", threadId: "busy" },
      null,
      { kind: "url", url: "pr-url" },
    ]);
  });
});

describe("a split issue", () => {
  const merged = part({ stage: "done", pr: pr({ state: "merged" }) });

  it("is split by the sub-issue's number, not by the count", () => {
    expect(isSplit(row())).toBe(false);
    expect(isSplit(split([part()]))).toBe(true);
  });

  it("counts merged pull requests", () => {
    const steps = rowSteps(split([merged, part({ id: "3" })]));
    expect(summary(steps)).toEqual([
      "issue done: open",
      "design done: approved",
      "lead pending: idle",
      "prs pending: 1 of 2 merged",
    ]);
    expect(at(steps, "prs")).toMatchObject({ short: "1/2", target: { kind: "url", url: "issue-url" } });
    expect(summary(rowSteps(split([merged]))).slice(2)).toEqual(["lead done: done", "prs done: 1 of 1 merged"]);
  });

  it("follows the Lead and the issue's blocker", () => {
    const lead = (patch: Partial<IssueRow>) => summary(rowSteps(split([part()], patch)))[2];
    expect(lead({ threads: [thread("lead", "working")] })).toBe("lead working: working");
    expect(lead({ blocker: "Lead stalled" })).toBe("lead blocked: stalled");
    expect(lead({ blocker: "Question for you" })).toBe("lead waiting: question");
    expect(lead({ stage: "ready", approved: true })).toBe("lead pending: starting");
    expect(lead({ stage: "ready", approved: true, waiting: "Waits on #4" })).toBe("lead pending: Waits on #4");
  });

  const steps = (patch: Partial<Subtask>) => summary(subtaskSteps(split([]), part(patch)));

  it("keeps a merged sub-issue's flow, and needs none for a dropped one", () => {
    expect(summary(subtaskSteps(split([]), merged))).toEqual([
      "design done: approved", "build done: done", "review done: done", "pr done: merged",
    ]);
    expect(steps({ stage: "done" })).toEqual([
      "design unneeded: not needed", "build unneeded: not needed", "review unneeded: not needed", "pr unneeded: not needed",
    ]);
  });

  it("puts approval and the design check on Design", () => {
    expect(steps({ stage: "ready" })[0]).toBe("design waiting: approve");
    expect(steps({ stage: "talking", blocker: "Design change needs your approval" })[0]).toBe("design waiting: approve");
    expect(steps({ stage: "talking", waiting: "Checking design" }).slice(0, 2)).toEqual([
      "design pending: Checking design", "build pending: pending",
    ]);
    expect(steps({ stage: "talking", blocker: "Design stalled" }).slice(0, 2)).toEqual([
      "design blocked: stalled", "build pending: pending",
    ]);
  });

  it("says on Build why nothing has started", () => {
    expect(steps({ waiting: "Waits on #12" })[1]).toBe("build pending: Waits on #12");
    expect(steps({ waiting: "Not started" })[1]).toBe("build pending: Not started");
  });

  it("opens the Lead for a sub-issue's question", () => {
    const build = at(subtaskSteps(split([]), part({ blocker: "Question for you", threads: [thread("build")] })), "build");
    expect(build.target).toEqual({ kind: "thread", threadId: "thr_lead" });
  });
});

describe("questions and the Design thread", () => {
  const to = (threadId: string) => ({ kind: "thread", threadId });
  const asked = { blocker: "Question for you", asking: "thr_asking" };
  const waiting = { waiting: "Waiting on Design", asking: "thr_asking" };
  const gone = { blocker: "Design answer stalled", asking: "thr_asking" };

  it("opens the thread that is asking, on a row's steps", () => {
    const threads = [thread("lead"), thread("build")];
    expect(at(rowSteps(row({ threads, ...asked })), "build").target).toEqual(to("thr_asking"));
    expect(at(rowSteps(row({ threads, ...gone })), "design"))
      .toMatchObject({ state: "blocked", note: "answer stalled", target: to("thr_asking") });
    expect(at(rowSteps(row({ threads, ...waiting })), "design"))
      .toMatchObject({ state: "pending", note: "clarifying", target: to("thr_asking") });
  });

  it("does the same on a sub-issue's steps", () => {
    const steps = (patch: Partial<Subtask>) => subtaskSteps(split([part(patch)]), part(patch));
    expect(at(steps(asked), "build").target).toEqual(to("thr_asking"));
    expect(at(steps(gone), "design")).toMatchObject({ state: "blocked", target: to("thr_asking") });
    expect(at(steps(waiting), "design")).toMatchObject({ note: "clarifying", target: to("thr_asking") });
    expect(at(steps({ stage: "talking", ...waiting }), "design")).toMatchObject({ note: "clarifying" });
  });
});
