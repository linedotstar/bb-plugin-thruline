import { afterEach, describe, expect, it, vi } from "vitest";
import { needText, since, summary } from "../lib/banner";
import { onFocusRequest, requestFocus } from "../lib/focus";
import { needsYou, rowOf, type ListThread, type Subtask } from "../lib/list";

const thread = (threadId: string, role: ListThread["role"], state: ListThread["state"] = "idle"): ListThread =>
  ({ threadId, title: threadId, role, state });

const part = (id: string, patch: Partial<Subtask> = {}): Subtask => ({
  id, name: `Part ${id}`, stage: "building", approved: false, threads: [], pr: null, handled: false,
  reviewPassed: false, blocker: null, waiting: null, ...patch,
});

const row = (patch: Partial<Parameters<typeof rowOf>[0]> = {}) =>
  rowOf({ ...part("42"), title: "Control Thruline from its threads", url: "u", subtasks: [], ...patch });

describe("banner summary", () => {
  it("says the stage, how much is merged and what is running", () => {
    const split = row({
      subtasks: [
        part("43", { stage: "done" }),
        part("44", { threads: [thread("b", "build", "working"), thread("r", "review", "working")] }),
        part("45"),
      ],
      threads: [thread("l", "lead", "working")],
    });
    expect(summary(split, "l")).toEqual({
      text: "Building · 1 of 3 merged · review running on #44",
      thread: { threadId: "r", role: "review" },
    });
    // No button to the thread being looked at.
    expect(summary(split, "r").thread).toBeNull();
  });

  it("names no subtask when the issue is built as one", () => {
    const one = row({ threads: [thread("b", "build", "working")] });
    expect(summary(one, "l").text).toBe("Building · build running");
    expect(summary(row(), "l")).toEqual({ text: "Building", thread: null });
  });

  it("says what holds the work, with the thread it is about", () => {
    const waiting = row({ waiting: "Waiting on Design", asking: "d", threads: [thread("d", "design")] });
    expect(summary(waiting, "b")).toEqual({
      text: "Building · Waiting on Design",
      thread: { threadId: "d", role: "design" },
    });
    const blocked = row({ stage: "ready", approved: true, blocked: { by: [{ name: "#3", url: "u", local: true }], unread: false } });
    expect(summary(blocked, "d").text).toBe("Ready · Blocked by #3");
    expect(summary(row({ stage: "ready", approved: true }), "d").text).toBe("Ready · Starting");
    expect(summary(row({ stage: "done" }), "d").text).toBe("Done");
  });
});

describe("banner needs", () => {
  const text = (given: ReturnType<typeof row>, count: number) =>
    needsYou([given]).map((need) => needText(need, given, count));

  it("says how many subtasks a design waiting for approval has", () => {
    expect(text(row({ stage: "ready" }), 3)).toEqual(["Design is ready · 3 subtasks"]);
    expect(text(row({ stage: "ready" }), 1)).toEqual(["Design is ready · 1 subtask"]);
    expect(text(row({ stage: "ready" }), 0)).toEqual(["Design is ready"]);
  });

  it("offers a ready design even while its thread is waiting", () => {
    const asked = row({ stage: "ready", threads: [thread("d", "design", "waiting")] });
    expect(text(asked, 0)).toEqual(["Design is ready", "Design thread is waiting on you"]);
  });

  it("names the subtask that needs you", () => {
    const split = row({ subtasks: [part("43", { stage: "ready" }), part("44")] });
    expect(text(split, 2)).toEqual(["Control Thruline from its threads › Part 43: Design is ready"]);
  });
});

describe("design tab age", () => {
  it("counts in the largest whole unit", () => {
    expect([0, 10_500, 180_000, 7_200_000].map((ago) => since(0, ago))).toEqual(["0s", "10s", "3m", "2h"]);
  });
});

describe("focusing a thread's composer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reaches a composer already shown, or one shown soon after", () => {
    const focus = vi.fn();
    const stop = onFocusRequest("a", focus);
    requestFocus("a");
    requestFocus("b");
    expect(focus).toHaveBeenCalledTimes(1);
    const later = vi.fn();
    onFocusRequest("b", later)();
    expect(later).toHaveBeenCalledTimes(1);
    stop();
    onFocusRequest("a", later)();
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("forgets a request no composer took", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    requestFocus("c");
    vi.setSystemTime(Date.now() + 60_000);
    const focus = vi.fn();
    onFocusRequest("c", focus)();
    expect(focus).not.toHaveBeenCalled();
  });
});
