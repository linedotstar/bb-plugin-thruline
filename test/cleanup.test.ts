import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DIRTY_NOTE, FAILED_NOTE, UNCHECKED_NOTE } from "../lib/cleanup";
import { createThruline } from "../server";
import { graphql, type GraphqlIssue } from "./graphql";

const MINUTE = 60_000;
const CHECKOUT = "/repo/app";

type Thread = ReturnType<typeof makeThreadResponse> & { hasPendingInteraction?: boolean };

/** A closed issue's leftovers: a fake GitHub, bb threads and environments, and local git. */
function world(issues: GraphqlIssue[] = [{ number: 1, state: "OPEN", labels: ["thruline:building"] }]) {
  const threads: Thread[] = [];
  const environments = new Map<string, any>();
  const archiveCalls: string[] = [];
  const gitCalls: string[][] = [];
  // `unlisted` leaves the list of closed issues empty, as for ones closed long ago.
  const gh = { down: false, views: 0, unlisted: false };
  const bbState = { failing: new Set<string>(), host: "host_1" };
  /** Uncommitted changes by folder; a folder mapped to null cannot be read. */
  const changes = new Map<string, string | null>();
  /** Local branches: their tip and the worktree they are checked out in. */
  const branches = new Map<string, { tip: string; worktree: string }>();
  /** What GitHub answers about a commit's pull requests, by tip. An error is thrown. */
  const pulls = new Map<string, Array<{ merged_at: string | null }> | Error>();
  const checkout = { origin: "git@github.com:me/app.git" };
  type Pull = { number: number; ref: string; owner?: string };
  /** Open pull requests, the numbers of those closed and the issues closed, in order. */
  const github = { open: [] as Pull[], closed: [] as number[], closedIssues: [] as string[], failing: "" };
  const stops: string[] = [];

  const runGh = async (args: string[]): Promise<string> => {
    if (gh.down) throw new Error("GitHub: rate limited");
    const [area, path] = args;
    if (github.failing && args.join(" ").includes(github.failing)) throw new Error("GitHub: unavailable");
    const head = /\/pulls\?state=open&head=me:([^&]+)/.exec(path ?? "")?.[1];
    if (head) {
      // Every open one, as when GitHub ignores the filter.
      const from = (Number(/&page=(\d+)/.exec(path!)![1]) - 1) * 100;
      return JSON.stringify(github.open.slice(from, from + 100).map(({ number, ref, owner = "me" }) =>
        ({ number, head: { ref, sha: "a".repeat(40), repo: { full_name: `${owner}/app` } } })));
    }
    if (area === "pr" && path === "close") {
      github.closed.push(Number(args[2]));
      github.open = github.open.filter((pull) => pull.number !== Number(args[2]));
      return "";
    }
    if (area === "pr") return "[]";
    if (path?.startsWith("repos/me/app/pulls?state=all")) return "[]";
    const found = issues.find((issue) => issue.number === Number(args[2]));
    if (area === "issue" && path === "edit") {
      const values = (name: string) => args.flatMap((arg, i) => (arg === name ? [args[i + 1]!] : []));
      const removed = values("--remove-label");
      found!.labels = [...found!.labels.filter((label) => !removed.includes(label)), ...values("--add-label")];
      return "";
    }
    if (area === "issue" && path === "close") {
      const reason = args.at(-1)!;
      Object.assign(found!, { state: "CLOSED", stateReason: reason.replace(" ", "_").toUpperCase() });
      github.closedIssues.push(`${args[2]} ${reason}`);
      return "";
    }
    if (area === "label" || path === "comment") return "";
    const sha = /\/commits\/(\w+)\/pulls$/.exec(path ?? "")?.[1];
    if (sha) {
      const found = pulls.get(sha) ?? [];
      if (found instanceof Error) throw found;
      return JSON.stringify(found);
    }
    if (args.some((arg) => arg.includes("issue(number:") && !arg.includes("headRefName:"))) gh.views++;
    if (gh.unlisted && args.some((arg) => arg.includes("states: [CLOSED]"))) {
      return graphql(args, issues.filter((issue) => issue.state === "OPEN"));
    }
    return graphql(args, issues);
  };

  const runGit = async (args: string[]): Promise<string> => {
    gitCalls.push(args);
    const folder = args[1]!;
    if (args.includes("status")) {
      const found = changes.has(folder) ? changes.get(folder)! : "";
      if (found === null) throw new Error("git: cannot change to the folder");
      return found;
    }
    if (args[2] === "remote") return `${checkout.origin}\n`;
    if (args[2] === "for-each-ref") {
      const ref = args.at(-1)!;
      const found = branches.get(ref.replace("refs/heads/", ""));
      return found ? `${ref}\0${found.tip}\0${found.worktree}\n` : "";
    }
    if (args[2] === "branch") {
      branches.delete(args.at(-1)!);
      return "";
    }
    throw new Error(`unexpected git ${args.join(" ")}`);
  };

  const { bb, harness } = createFakePluginHost({
    pluginId: "thruline",
    sdk: {
      system: { config: async () => ({ primaryHostId: bbState.host }) as never },
      projects: {
        list: async () => [{
          id: "proj_1", name: "app", gitRemoteUrl: "https://github.com/me/app.git",
          sources: [{ isDefault: true, hostId: "host_1", path: CHECKOUT }],
        }] as never,
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => {
          const found = environments.get(environmentId);
          if (!found) throw Object.assign(new Error("not found"), { status: 404 });
          return found as never;
        },
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => threads.find((t) => t.id === threadId)!,
        stop: async ({ threadId }: { threadId: string }) => {
          stops.push(threadId);
          Object.assign(threads.find((t) => t.id === threadId)!, { status: "idle" });
          return {} as never;
        },
        queuedMessages: { list: async () => [] as never },
        list: async ({ archived }: { archived?: boolean }) =>
          threads.filter((t) => archived !== false || t.archivedAt === null) as never,
        archive: async ({ threadId }: { threadId: string }) => {
          if (bbState.failing.has(threadId)) throw new Error("offline");
          archiveCalls.push(threadId);
          const thread = threads.find((t) => t.id === threadId)!;
          thread.archivedAt = Date.now();
          return {} as never;
        },
      },
    },
  });
  createThruline(runGh, undefined, runGit)(bb);
  const db = () => bb.storage.database();

  /** A thread, linked to an issue unless `issue` is null. */
  function add(id: string, issue: string | null, patch: Partial<Thread> = {}, role = "build") {
    threads.push({ ...makeThreadResponse({ id, projectId: "proj_1", title: id }), ...patch });
    if (issue !== null) {
      db().prepare(
        "INSERT INTO threads (thread_id, project_id, repo, issue, tracked, updated_at, role) VALUES (?, 'proj_1', 'me/app', ?, 1, ?, ?)",
      ).run(id, issue, threads.length, role);
    }
  }
  function environment(id: string, patch: object = {}) {
    environments.set(id, {
      id, managed: true, isWorktree: true, status: "ready", lifecycle: { phase: "active" }, hostId: "host_1",
      path: `/worktrees/${id}`, additionalPaths: [], ...patch,
    });
    return id;
  }
  const close = (number = 1, stateReason = "COMPLETED") =>
    Object.assign(issues[number - 1]!, { state: "CLOSED", stateReason });
  const reopen = (number = 1) => Object.assign(issues[number - 1]!, { state: "OPEN", stateReason: null });
  const check = () => harness.behavior.runSchedule("check");
  const later = (minutes = 11) => vi.setSystemTime(Date.now() + minutes * MINUTE);
  /** Sees the closing, then runs the check once it is due. */
  const clean = async () => {
    await check();
    later();
    await check();
  };
  const archivedIds = () => threads.filter((t) => t.archivedAt !== null).map((t) => t.id).sort();
  const unarchive = (id: string) => {
    threads.find((t) => t.id === id)!.archivedAt = null;
  };
  const patch = (id: string, change: Partial<Thread>) => Object.assign(threads.find((t) => t.id === id)!, change);
  const cards = async () =>
    ((await harness.behavior.callRpc("board", { refresh: true })) as any).cards;
  const card = async () => (await cards())[0];
  const button = (confirmed?: string[], number = "1") =>
    harness.behavior.callRpc("archive", {
      repo: "me/app", id: number, ...(confirmed && { confirmed }),
    }) as Promise<{ left: number; unconfirmed: string[] }>;
  return {
    bb, harness, db, issues, threads, add, environment, close, reopen, check, later, clean, archivedIds, archiveCalls,
    unarchive, patch, card, cards, button, changes, branches, pulls, gitCalls, gh, bbState, checkout, github, stops,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("cleaning up a closed issue", () => {
  it("archives its threads and their helpers ten minutes after seeing it closed, children first", async () => {
    const w = world();
    w.add("design", "1", {}, "design");
    w.add("lead", "1", {}, "lead");
    w.add("old-build", "1", {}, "build");
    w.add("review", "1", { status: "error" }, "review");
    w.add("helper", null, { parentThreadId: "lead" });
    w.add("hidden", null, { parentThreadId: "helper", visibility: "hidden" });
    w.add("elsewhere", null);
    await w.check();
    expect(w.archivedIds()).toEqual([]);
    w.close();
    await w.check();
    w.later(9);
    await w.check();
    expect(w.archivedIds()).toEqual([]);
    w.later(2);
    await w.check();
    expect(w.archivedIds()).toEqual(["design", "helper", "hidden", "lead", "old-build", "review"]);
    expect(w.archiveCalls.indexOf("hidden")).toBeLessThan(w.archiveCalls.indexOf("helper"));
    expect(w.archiveCalls.indexOf("helper")).toBeLessThan(w.archiveCalls.indexOf("lead"));
  });

  it("does nothing by itself for an issue closed as not planned or duplicate", async () => {
    for (const reason of ["NOT_PLANNED", "DUPLICATE"]) {
      const w = world();
      w.add("design", "1", {}, "design");
      w.close(1, reason);
      await w.clean();
      await w.clean();
      expect(w.archivedIds()).toEqual([]);
      await w.button();
      expect(w.archivedIds()).toEqual(["design"]);
    }
  });

  it("does nothing when GitHub cannot be read", async () => {
    const w = world();
    w.add("build", "1");
    w.close();
    await w.check();
    w.later();
    w.gh.down = true;
    await w.check();
    expect(w.archivedIds()).toEqual([]);
    w.gh.down = false;
    await w.check();
    expect(w.archivedIds()).toEqual(["build"]);
  });

  it("cleans each closing once, and again after a reopening", async () => {
    const w = world();
    w.add("build", "1");
    w.add("review", "1", { status: "active" }, "review");
    w.close();
    await w.clean();
    expect(w.archivedIds()).toEqual(["build"]);
    // Still pending for the working thread, the one the user unarchives stays.
    w.unarchive("build");
    w.later();
    await w.check();
    expect(w.archivedIds()).toEqual([]);
    w.patch("review", { status: "idle" });
    await w.check();
    expect(w.archivedIds()).toEqual(["review"]);
    w.later();
    await w.check();
    expect(w.archivedIds()).toEqual(["review"]);

    w.reopen();
    await w.check();
    w.close();
    await w.check();
    w.later(9);
    await w.check();
    expect(w.archivedIds()).toEqual(["review"]);
    w.later(2);
    await w.check();
    expect(w.archivedIds()).toEqual(["build", "review"]);
  });

  it("notices a reopening after the issue's last thread is deleted", async () => {
    const w = world();
    w.add("first", "1", {}, "design");
    w.close();
    await w.clean();
    await w.harness.behavior.emitThreadEvent("thread.deleted", { thread: { id: "first" } } as never);
    w.threads.length = 0;
    w.reopen();
    await w.check();
    w.add("second", "1", {}, "design");
    w.close();
    await w.clean();
    expect(w.archivedIds()).toEqual(["second"]);
  });

  it("does not read a finished issue again", async () => {
    const w = world();
    w.add("build", "1");
    w.close();
    await w.clean();
    const views = w.gh.views;
    await w.clean();
    expect(w.gh.views).toBe(views);
  });

  it("leaves pinned threads and children linked to another issue, with theirs", async () => {
    const w = world([
      { number: 1, state: "OPEN", labels: ["thruline:building"] },
      { number: 2, state: "OPEN", labels: ["thruline:building"] },
    ]);
    w.add("lead", "1", {}, "lead");
    w.add("pinned", "1", { pinnedAt: 1 });
    w.add("other", "2", { parentThreadId: "lead" });
    w.add("under-other", null, { parentThreadId: "other" });
    w.close();
    await w.clean();
    expect(w.archivedIds()).toEqual(["lead"]);
    // Skips of these kinds finish the closing: unpinning does not bring it back.
    w.patch("pinned", { pinnedAt: null });
    w.later();
    await w.check();
    expect(w.archivedIds()).toEqual(["lead"]);
  });

  it("tries working and waiting threads again", async () => {
    const w = world();
    w.add("working", "1", { status: "active" });
    w.add("waiting", "1", { hasPendingInteraction: true });
    w.close();
    await w.clean();
    expect(w.archivedIds()).toEqual([]);
    expect(await w.button()).toEqual({ left: 2, unconfirmed: [] });
    w.patch("working", { status: "idle" });
    w.patch("waiting", { hasPendingInteraction: false });
    await w.check();
    expect(w.archivedIds()).toEqual(["waiting", "working"]);
  });

  it("cleans sub-issues with their issue, not while it is open", async () => {
    const w = world([
      { number: 1, state: "OPEN", labels: ["thruline:building"] },
      { number: 2, state: "OPEN", labels: [], parent: 1 },
    ]);
    w.add("lead", "1", {}, "lead");
    w.add("part", "2");
    w.db().prepare("INSERT INTO builds (repo, issue, thread_id, project_id, state, since, parent) VALUES ('me/app', '2', 'part', 'proj_1', 'spawned', 0, '1')").run();
    w.close(2);
    await w.clean();
    await w.clean();
    expect(w.archivedIds()).toEqual([]);
    w.close(1);
    await w.clean();
    expect(w.archivedIds()).toEqual(["lead", "part"]);
  });
});

describe("a closed sub-issue's own worktree", () => {
  const split = () => {
    const w = world([
      { number: 1, state: "OPEN", labels: ["thruline:building"] },
      { number: 2, state: "OPEN", labels: [], parent: 1 },
      { number: 3, state: "OPEN", labels: [], parent: 1 },
    ]);
    w.environment("env_1");
    w.environment("env_2");
    w.environment("env_3");
    w.add("lead", "1", { environmentId: "env_1" }, "lead");
    w.add("design2", "2", { environmentId: "env_1" }, "design");
    w.add("build2", "2", { environmentId: "env_2" });
    w.add("review2", "2", { environmentId: "env_2" }, "review");
    w.add("helper2", null, { environmentId: "env_2", parentThreadId: "build2" });
    w.add("build3", "3", { environmentId: "env_3" });
    const insert = w.db().prepare(
      "INSERT INTO worktrees (repo, issue, thread_id, environment_id) VALUES ('me/app', ?, ?, ?)",
    );
    insert.run("1", "lead", "env_1");
    insert.run("2", "build2", "env_2");
    insert.run("3", "build3", "env_3");
    return w;
  };

  it("is archived with its threads and helpers, and nothing of its siblings or the issue", async () => {
    const w = split();
    w.close(2);
    await w.check();
    w.later(9);
    await w.check();
    expect(w.archivedIds()).toEqual([]);
    w.later(2);
    await w.check();
    expect(w.archivedIds()).toEqual(["build2", "helper2", "review2"]);
  });

  it("waits for working threads, and keeps a dirty worktree until the issue is cleaned up", async () => {
    const w = split();
    w.patch("review2", { status: "active" });
    w.changes.set("/worktrees/env_2", " M app.ts\n");
    w.close(2);
    await w.clean();
    expect(w.archivedIds()).toEqual([]);
    w.patch("review2", { status: "idle" });
    await w.check();
    expect(w.archivedIds()).toEqual([]);
    w.close(3);
    w.close(1);
    await w.clean();
    expect(w.archivedIds()).toEqual(["build3", "design2", "lead"]);
    expect(await w.button(["env_2"])).toMatchObject({ unconfirmed: [] });
    expect(w.archivedIds()).toEqual(["build2", "build3", "design2", "helper2", "lead", "review2"]);
  });

  it("is left alone for a sub-issue closed as not planned, or reopened before its time", async () => {
    const w = split();
    w.close(2, "NOT_PLANNED");
    await w.clean();
    expect(w.archivedIds()).toEqual([]);
    w.reopen(2);
    w.close(2);
    await w.check();
    w.reopen(2);
    await w.check();
    w.later();
    await w.check();
    expect(w.archivedIds()).toEqual([]);
  });
});

describe("a linked issue that became a sub-issue", () => {
  it("is cleaned with its parent", async () => {
    const w = world([
      { number: 1, state: "OPEN", labels: ["thruline:building"] },
      { number: 2, state: "OPEN", labels: [], parent: 1 },
    ]);
    w.add("part", "2");
    w.close(2);
    w.close(1);
    w.gh.unlisted = true;
    await w.clean();
    await w.clean();
    expect(w.archivedIds()).toEqual(["part"]);
  });
});

describe("uncommitted changes", () => {
  it("skips a dirty worktree's threads until the user confirms", async () => {
    const w = world();
    w.environment("env_1");
    w.add("build", "1", { environmentId: "env_1" });
    w.add("design", "1", {}, "design");
    w.changes.set("/worktrees/env_1", " M app.ts\n");
    w.close();
    await w.clean();
    expect(w.archivedIds()).toEqual(["design"]);
    expect(await w.card()).toMatchObject({ archivable: true, note: DIRTY_NOTE });
    expect(await w.button()).toEqual({ left: 0, unconfirmed: ["env_1"] });
    expect(w.archivedIds()).toEqual(["design"]);
    expect(await w.button(["env_1"])).toEqual({ left: 0, unconfirmed: [] });
    expect(w.archivedIds()).toEqual(["build", "design"]);
    expect(await w.card()).toMatchObject({ archivable: false, note: null });
  });

  it("archives them once the worktree is clean", async () => {
    const w = world();
    w.environment("env_1", { additionalPaths: [{ path: "/worktrees/other", replaces: null }] });
    w.add("build", "1", { environmentId: "env_1" });
    w.changes.set("/worktrees/other", "?? notes\n");
    w.close();
    await w.clean();
    expect(w.archivedIds()).toEqual([]);
    w.changes.clear();
    await w.check();
    expect(w.archivedIds()).toEqual(["build"]);
  });

  it("skips a worktree that cannot be checked, but not a destroyed one or the project checkout", async () => {
    const w = world();
    w.environment("gone", { status: "destroyed" });
    w.environment("checkout", { managed: false, isWorktree: false });
    w.environment("remote", { hostId: "host_2" });
    w.environment("broken");
    w.changes.set("/worktrees/broken", null);
    w.add("in-gone", "1", { environmentId: "gone" });
    w.add("in-checkout", "1", { environmentId: "checkout" });
    w.add("in-remote", "1", { environmentId: "remote" });
    w.add("in-broken", "1", { environmentId: "broken" });
    w.add("in-missing", "1", { environmentId: "missing" });
    w.close();
    await w.clean();
    expect(w.archivedIds()).toEqual(["in-checkout", "in-gone", "in-missing"]);
    expect(await w.card()).toMatchObject({ note: UNCHECKED_NOTE });
    expect((await w.button()).unconfirmed.sort()).toEqual(["broken", "remote"]);
    expect(w.gitCalls.filter((args) => args.includes("status")).map((args) => args[1])).not.toContain("/worktrees/remote");
  });

  it("notes an archive call that failed, and retries it", async () => {
    const w = world();
    w.add("build", "1");
    w.bbState.failing.add("build");
    w.close();
    await w.clean();
    expect(await w.card()).toMatchObject({ note: FAILED_NOTE });
    w.bbState.failing.clear();
    await w.check();
    expect(w.archivedIds()).toEqual(["build"]);
  });
});

describe("branches", () => {
  const merged = [{ merged_at: "2026-12-01T00:00:00Z" }];
  const closed = () => {
    const w = world([
      { number: 1, state: "OPEN", labels: ["thruline:building"] },
      { number: 2, state: "OPEN", labels: [], parent: 1 },
    ]);
    w.add("lead", "1", {}, "lead");
    w.close(2);
    w.close(1);
    return w;
  };

  it("deletes a branch only when its tip is in a merged pull request", async () => {
    const w = closed();
    w.branches.set("thruline/1", { tip: "aaa", worktree: "" });
    w.branches.set("thruline/2", { tip: "bbb", worktree: "" });
    w.pulls.set("aaa", merged);
    w.pulls.set("bbb", [{ merged_at: null }]);
    await w.clean();
    expect([...w.branches.keys()]).toEqual(["thruline/2"]);
    expect(w.gitCalls).toContainEqual(["-C", CHECKOUT, "branch", "-D", "thruline/1"]);
    // Kept for good.
    w.pulls.set("bbb", merged);
    w.later();
    await w.check();
    expect([...w.branches.keys()]).toEqual(["thruline/2"]);
  });

  it("keeps one GitHub does not know, and retries a passing failure", async () => {
    const w = closed();
    w.branches.set("thruline/1", { tip: "aaa", worktree: "" });
    w.branches.set("thruline/2", { tip: "bbb", worktree: "" });
    w.pulls.set("aaa", new Error("GitHub: gh: No commit found for SHA: aaa (HTTP 422)"));
    w.pulls.set("bbb", new Error("GitHub: gh: Server Error (HTTP 502)"));
    await w.clean();
    expect([...w.branches.keys()]).toEqual(["thruline/1", "thruline/2"]);
    w.pulls.set("aaa", merged);
    w.pulls.set("bbb", merged);
    await w.check();
    expect([...w.branches.keys()]).toEqual(["thruline/1"]);
  });

  it("retries one that is still checked out, and waits for the threads", async () => {
    const w = closed();
    w.patch("lead", { status: "active" });
    w.branches.set("thruline/1", { tip: "aaa", worktree: "/worktrees/env_1" });
    w.pulls.set("aaa", merged);
    await w.clean();
    expect(w.gitCalls).toEqual([]);
    w.patch("lead", { status: "idle" });
    await w.check();
    expect([...w.branches.keys()]).toEqual(["thruline/1"]);
    w.branches.set("thruline/1", { tip: "aaa", worktree: "" });
    await w.check();
    expect([...w.branches.keys()]).toEqual([]);
  });

  it("leaves a checkout of another repository or machine alone", async () => {
    for (const change of [
      (w: ReturnType<typeof world>) => { w.checkout.origin = "git@github.com:me/fork.git"; },
      (w: ReturnType<typeof world>) => { w.bbState.host = "host_2"; },
    ]) {
      const w = closed();
      change(w);
      w.branches.set("thruline/1", { tip: "aaa", worktree: "" });
      w.pulls.set("aaa", merged);
      await w.clean();
      expect([...w.branches.keys()]).toEqual(["thruline/1"]);
    }
  });
});

describe("Done rows", () => {
  it("offers Archive for any close reason, and again after an earlier cleanup", async () => {
    const w = world();
    w.add("build", "1");
    w.add("pinned", "1", { pinnedAt: 1 });
    w.close();
    expect(await w.card()).toMatchObject({ stage: "done", archivable: true, notPlanned: false });
    await w.button();
    expect(await w.card()).toMatchObject({ archivable: false });
    w.unarchive("build");
    expect(await w.card()).toMatchObject({ archivable: true });
    await w.button();
    expect(w.archivedIds()).toEqual(["build"]);
  });

  it("marks an issue closed in its tracker while Thruline still has it open", async () => {
    const w = world();
    w.add("build", "1");
    expect(await w.card()).toMatchObject({ stage: "building", drifted: false });
    w.close();
    expect(await w.card()).toMatchObject({ stage: "building", drifted: true });
  });

  it("moves a split issue closed as completed outside Thruline to Done", async () => {
    const w = world([
      { number: 1, state: "OPEN", labels: ["thruline:building"] },
      { number: 2, state: "OPEN", labels: [], parent: 1 },
    ]);
    w.add("build", "1");
    await w.cards();
    w.close();
    await w.check();
    expect(await w.card()).toMatchObject({ id: "1", stage: "done", drifted: false, notPlanned: false });
    // The tracker is already closed, so nothing is written to it.
    expect(w.github.closedIssues).toEqual([]);
    // Reopened, it goes back to the stage it was in.
    w.reopen();
    await w.check();
    expect(await w.card()).toMatchObject({ id: "1", stage: "building", drifted: false });
  });

  it("leaves an issue closed as not planned outside Thruline in its stage", async () => {
    const w = world();
    w.add("build", "1");
    await w.cards();
    w.close(1, "NOT_PLANNED");
    await w.check();
    expect(await w.card()).toMatchObject({ id: "1", notPlanned: true, drifted: true });
  });

  it("marks an issue closed as not planned while Thruline has it open", async () => {
    const w = world();
    w.add("design", "1", {}, "design");
    // Read while open, so Thruline has the item and its stage.
    await w.cards();
    w.close(1, "NOT_PLANNED");
    expect(await w.card()).toMatchObject({ id: "1", stage: "done", notPlanned: true, drifted: true });
  });

  it("refuses to archive an open issue's threads", async () => {
    const w = world();
    w.add("build", "1");
    await expect(w.button()).rejects.toThrow("not closed");
    expect(w.archivedIds()).toEqual([]);
  });

  it("lists an issue closed as not planned while there is something to archive", async () => {
    const w = world();
    w.add("design", "1", {}, "design");
    w.close(1, "NOT_PLANNED");
    expect(await w.card()).toMatchObject({ id: "1", stage: "done", notPlanned: true, archivable: true });
    await w.button();
    expect(await w.cards()).toEqual([]);
  });

  it("keeps opening archived threads, after live ones, until they are deleted", async () => {
    const w = world();
    w.add("design", "1", {}, "design");
    w.add("old-build", "1", { archivedAt: 1 });
    w.add("build", "1", { pinnedAt: 1 });
    w.add("helper", null, { parentThreadId: "design" });
    w.close();
    await w.clean();
    const threads = (await w.card()).threads.map((t: any) => `${t.role} ${t.threadId}`);
    expect(threads[0]).toBe("build build");
    expect(threads.slice(1).sort()).toEqual(["build old-build", "design design", "helper helper"]);

    await w.harness.behavior.emitThreadEvent("thread.deleted", { thread: { id: "design" } } as never);
    w.threads.splice(w.threads.findIndex((t) => t.id === "design"), 1);
    expect((await w.card()).threads.map((t: any) => t.threadId)).not.toContain("design");
  });
});

describe("abandoning an issue", () => {
  type World = ReturnType<typeof world>;
  const abandon = (w: World, number = "1") =>
    w.harness.behavior.callRpc("abandon", { repo: "me/app", id: number }) as Promise<{ failed: string[] }>;
  const split = () =>
    world([
      { number: 1, state: "OPEN", labels: ["thruline:building"] },
      { number: 2, state: "OPEN", labels: [], parent: 1 },
      { number: 3, state: "CLOSED", stateReason: "COMPLETED", labels: [], parent: 1 },
    ]);

  it("closes its pull requests, then it and its sub-issues as not planned, and archives its threads", async () => {
    const w = split();
    w.add("lead", "1", { status: "active" }, "lead");
    w.add("part", "2", { status: "active" });
    w.github.open = [
      { number: 7, ref: "thruline/1" },
      { number: 8, ref: "thruline/2" },
      { number: 9, ref: "thruline/10" },
      { number: 10, ref: "thruline/2", owner: "fork" },
      { number: 11, ref: "my-fix" },
    ];

    expect(await abandon(w)).toEqual({ failed: [] });
    expect(w.stops.sort()).toEqual(["lead", "part"]);
    expect(w.github.closed.sort()).toEqual([7, 8]);
    expect(w.github.closedIssues).toEqual(["2 not planned", "1 not planned"]);
    expect(w.issues[2]!.stateReason).toBe("COMPLETED");
    expect(w.issues[0]!.labels).toEqual(["thruline:aside"]);
    expect(w.archivedIds()).toEqual(["lead", "part"]);
    expect(await w.cards()).toEqual([]);
  });

  it("closes the pull requests beyond the first page", async () => {
    const w = world();
    w.github.open = Array.from({ length: 201 }, (_, i) => ({ number: i + 1, ref: "thruline/1" }));
    await abandon(w);
    expect(w.github.closed).toHaveLength(201);
    expect(w.github.open).toEqual([]);
  });

  it("can be tried again after a step fails, and stays set aside meanwhile", async () => {
    const w = split();
    w.add("lead", "1", {}, "lead");
    w.github.open = [{ number: 7, ref: "thruline/1" }];
    w.github.failing = "pr close 7";

    await expect(abandon(w)).rejects.toThrow("is set aside, but was not abandoned");
    expect(w.issues[0]!).toMatchObject({ state: "OPEN", labels: ["thruline:aside"] });
    expect(w.archivedIds()).toEqual([]);

    w.github.failing = "";
    await abandon(w);
    expect(w.github.closed).toEqual([7]);
    expect(w.github.closedIssues).toEqual(["2 not planned", "1 not planned"]);
    expect(w.archivedIds()).toEqual(["lead"]);
    await expect(abandon(w)).rejects.toThrow("is closed");
  });

  it("keeps the threads of a worktree with uncommitted changes, for Done to archive anyway", async () => {
    const w = world();
    w.add("build", "1", { environmentId: w.environment("env_1") });
    w.changes.set("/worktrees/env_1", " M file\n");

    await abandon(w);
    expect(w.issues[0]!.stateReason).toBe("NOT_PLANNED");
    expect(w.archivedIds()).toEqual([]);
    expect(await w.card()).toMatchObject({ stage: "done", archivable: true, note: DIRTY_NOTE });
    expect(await w.button()).toEqual({ left: 0, unconfirmed: ["env_1"] });
    await w.button(["env_1"]);
    expect(w.archivedIds()).toEqual(["build"]);
  });

  it("archives a thread that was still working on a later check", async () => {
    const w = world();
    w.add("build", "1");
    await w.harness.behavior.callRpc("setAside", { repo: "me/app", id: "1" });
    w.patch("build", { status: "active" });

    await abandon(w);
    expect(w.archivedIds()).toEqual([]);
    w.patch("build", { status: "idle" });
    await w.check();
    expect(w.archivedIds()).toEqual(["build"]);
  });

  it("refuses a sub-issue and an issue that is not in the list", async () => {
    const w = split();
    await expect(abandon(w, "2")).rejects.toThrow("sub-issue");
    w.issues[0]!.labels = [];
    await expect(abandon(w)).rejects.toThrow("not in the list");
    expect(w.github.closedIssues).toEqual([]);
  });
});
