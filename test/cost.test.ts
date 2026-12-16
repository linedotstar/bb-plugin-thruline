import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { issueCosts, issueTokens, type CostRole, type LinkedThread, type UsageCache } from "../lib/cost";
import { costChip } from "../lib/list";
import { createThruline } from "../server";
import { graphql } from "./graphql";

type Spend = { cost?: number; familyCost?: number; estimated?: boolean };

/** Burn and the descendant listing, over a table of what threads cost. */
function fakeSdk(spend: Record<string, Spend>, children: Record<string, string[]> = {}, reports: Record<string, object> = {}) {
  const calls: { costs: string[][]; descendants: Array<Record<string, unknown>>; usage: string[] } =
    { costs: [], descendants: [], usage: [] };
  const plugins = {
    callRpc: async ({ pluginId, method, input }: {
      pluginId: string; method: string; input: { threadIds: string[]; threadId: string };
    }) => {
      expect(pluginId).toBe("burn");
      if (method === "usage") {
        calls.usage.push(input.threadId);
        if (reports[input.threadId] instanceof Error) throw reports[input.threadId];
        return { report: reports[input.threadId] ?? null };
      }
      expect(method).toBe("costs");
      expect(input.threadIds.length).toBeLessThanOrEqual(200);
      calls.costs.push(input.threadIds);
      return {
        threads: input.threadIds.map((threadId) => ({
          threadId,
          cost: spend[threadId]?.cost ?? null,
          familyCost: spend[threadId]?.familyCost ?? null,
          estimated: spend[threadId]?.estimated ?? false,
        })),
      };
    },
  };
  const experimental_listDescendants = async (args: { threadIds: string[] }) => {
    expect(args.threadIds.length).toBeLessThanOrEqual(200);
    calls.descendants.push(args);
    return { threads: args.threadIds.map((threadId) => ({ threadId, descendantIds: children[threadId] ?? [] })) };
  };
  return { calls, plugins, experimental_listDescendants };
}

const run = (fake: ReturnType<typeof fakeSdk>, issues: Array<{ id: string; subIssueIds: string[] }>, linked: LinkedThread[]) =>
  issueCosts(issues, linked, {
    plugins: fake.plugins,
    threads: { experimental_listDescendants: fake.experimental_listDescendants },
  } as never);

const link = (threadId: string, issue: string, role: CostRole): LinkedThread => ({ threadId, issue, role });

describe("issue costs", () => {
  it("totals the threads of an issue and its sub-issues by role", async () => {
    const fake = fakeSdk({
      // The family cost wins over the thread's own.
      build: { cost: 1, familyCost: 2.32 },
      design: { cost: 1.2 },
      lead: { cost: 0.4 },
      review: { familyCost: 0.9, estimated: true },
    });
    const costs = await run(fake, [{ id: "1", subIssueIds: ["2", "3"] }], [
      link("build", "2", "build"), link("review", "3", "review"), link("design", "1", "design"), link("lead", "1", "lead"),
    ]);
    expect(costs).toEqual([{
      id: "1",
      total: expect.closeTo(4.82),
      estimated: true,
      roles: [
        { role: "lead", total: 0.4 }, { role: "design", total: 1.2 },
        { role: "build", total: 2.32 }, { role: "review", total: 0.9 },
      ],
    }]);
  });

  it("counts a linked thread below another linked one once", async () => {
    const fake = fakeSdk(
      { lead: { familyCost: 3 }, build: { familyCost: 2, estimated: true } },
      { lead: ["helper", "build"] },
    );
    const costs = await run(fake, [{ id: "1", subIssueIds: [] }], [link("lead", "1", "lead"), link("build", "1", "build")]);
    // Its estimate is Burn's to report on the parent.
    expect(costs).toEqual([{ id: "1", total: 3, estimated: false, roles: [{ role: "lead", total: 3 }] }]);
    expect(fake.calls.descendants).toMatchObject([{ includeArchived: true, includeHidden: true }]);
  });

  it("counts a thread below one of another issue in both", async () => {
    const fake = fakeSdk({ a: { familyCost: 3 }, b: { familyCost: 2 } }, { a: ["b"] });
    const costs = await run(fake, [{ id: "1", subIssueIds: [] }, { id: "2", subIssueIds: [] }], [
      link("a", "1", "design"), link("b", "2", "build"),
    ]);
    expect(costs.map(({ id, total }) => [id, total])).toEqual([["1", 3], ["2", 2]]);
  });

  it("asks about more than 200 threads in batches, once for all issues", async () => {
    const linked = Array.from({ length: 450 }, (_, i) => link(`t${i}`, String(1 + (i % 2)), "build"));
    const fake = fakeSdk(Object.fromEntries(linked.map(({ threadId }) => [threadId, { cost: 1 }])));
    const costs = await run(fake, [{ id: "1", subIssueIds: [] }, { id: "2", subIssueIds: [] }], linked);
    expect(costs.map((cost) => cost.total)).toEqual([225, 225]);
    expect(fake.calls.costs.map((ids) => ids.length)).toEqual([200, 200, 50]);
    expect(fake.calls.descendants).toHaveLength(3);
  });

  it("leaves out issues with nothing spent, and asks nothing with no threads", async () => {
    const issues = [{ id: "1", subIssueIds: [] }, { id: "2", subIssueIds: [] }];
    const fake = fakeSdk({ a: { cost: 0 } });
    expect(await run(fake, issues, [link("a", "1", "design"), link("b", "2", "design")])).toEqual([]);
    expect(await run(fake, issues, [])).toEqual([]);
    expect(fake.calls.costs).toHaveLength(1);
  });

  it("keeps a reported cost of nothing apart from none, when asked to", async () => {
    const fake = fakeSdk({ a: { cost: 0 } });
    const issues = [{ id: "1", subIssueIds: [] }, { id: "2", subIssueIds: [] }];
    const linked = [link("a", "1", "design"), link("b", "2", "design")];
    const sdk = { plugins: fake.plugins, threads: { experimental_listDescendants: fake.experimental_listDescendants } };
    expect(await issueCosts(issues, linked, sdk as never, { free: true }))
      .toEqual([{ id: "1", total: 0, estimated: false, roles: [] }]);
  });

  it("writes money as Burn does", () => {
    const chip = (total: number, estimated: boolean) => costChip({ total, estimated, roles: [] }).amount;
    expect([chip(4.82, false), chip(4.8, true), chip(0.001, false), chip(0.005, false)]).toEqual([
      "$4.82", "~$4.80", "<$0.01", "$0.01",
    ]);
    expect(chip(0.001, true)).toBe("~<$0.01");
    expect(costChip({ total: 1.6, estimated: true, roles: [{ role: "lead", total: 0.4 }, { role: "design", total: 1.2 }] }).split)
      .toBe("Lead $0.40 · Design $1.20");
  });
});

const report = (input: number, model: string, running = false) => ({
  running,
  tokens: { input, output: 2 * input, cacheRead: 3 * input, cacheWrite: 4 * input },
  byModel: [{ key: model, cost: input }],
});

describe("issue tokens", () => {
  const issues = [{ id: "1", subIssueIds: ["2"], done: "then" }];
  const read = (fake: ReturnType<typeof fakeSdk>, linked: LinkedThread[], cache: UsageCache = new Map(), of = issues) =>
    issueTokens(of, linked, {
      plugins: fake.plugins,
      threads: { experimental_listDescendants: fake.experimental_listDescendants },
    } as never, cache);

  it("adds up each role's threads and those below them, each once", async () => {
    const fake = fakeSdk(
      {},
      { design: ["helper", "build", "deeper"], build: ["deeper"] },
      { design: report(1, "a"), helper: report(10, "b"), build: report(100, "c"), deeper: report(1000, "c") },
    );
    const found = await read(fake, [link("design", "1", "design"), link("build", "2", "build"), link("other", "7", "lead")]);
    expect(found).toEqual({
      threads: 4,
      unread: 0,
      roles: [
        { role: "design", input: 11, output: 22, cacheRead: 33, cacheWrite: 44, model: "b", issues: ["1"] },
        { role: "build", input: 1100, output: 2200, cacheRead: 3300, cacheWrite: 4400, model: "c", issues: ["1"] },
      ],
    });
    expect(fake.calls.usage.sort()).toEqual(["build", "deeper", "design", "helper"]);
  });

  it("counts the threads with no figures, and keeps only what will not change", async () => {
    const fake = fakeSdk({}, {}, { a: report(1, "m"), b: report(1, "m", true), c: new Error("gone") });
    const linked = [link("a", "1", "build"), link("b", "1", "build"), link("c", "1", "build"), link("d", "1", "build")];
    const cache: UsageCache = new Map();
    expect(await read(fake, linked, cache)).toMatchObject({ threads: 4, unread: 2, roles: [{ input: 2 }] });
    fake.calls.usage.length = 0;
    await read(fake, linked, cache);
    expect(fake.calls.usage.sort()).toEqual(["b", "c", "d"]);
    // Reopened and completed again, it may have spent more.
    fake.calls.usage.length = 0;
    await read(fake, linked, cache, [{ ...issues[0]!, done: "later" }]);
    expect(fake.calls.usage).toContain("a");
  });
});

describe("the costs call", () => {
  async function setup(burn: ReturnType<typeof fakeSdk> | null) {
    const project = { id: "proj_1", name: "app", gitRemoteUrl: "https://github.com/me/app.git" };
    const issues = [{
      number: 1, title: "Dark mode", state: "OPEN" as const, labels: ["thruline:talking"], comments: [] as string[], body: "",
    }];
    const gh = async (args: string[]) => {
      if (args[1]?.startsWith("repos/")) return "[]";
      if (args[0] === "api") return graphql(args, issues);
      if (args[0] === "pr") return "[]";
      return "";
    };
    // Archived, so it is in no thread list.
    const thread = makeThreadResponse({ id: "thr_1", projectId: "proj_1", archivedAt: 1 });
    const { bb, harness } = createFakePluginHost({
      pluginId: "thruline",
      sdk: {
        projects: { list: async () => [project] as never },
        threads: {
          get: async () => thread,
          list: async () => [],
          ...(burn && { experimental_listDescendants: burn.experimental_listDescendants as never }),
        },
        ...(burn && { plugins: { callRpc: burn.plugins.callRpc as never } }),
      },
    });
    createThruline(gh)(bb);
    const call = <T = any>(method: string, input: unknown) => harness.behavior.callRpc(method, input) as Promise<T>;
    await call("track", { threadId: "thr_1" });
    await call("attach", { threadId: "thr_1", projectId: "proj_1", id: "1", role: "design" });
    return call;
  }

  it("reports the board's repository, archived threads included", async () => {
    const call = await setup(fakeSdk({ thr_1: { familyCost: 1.5 } }));
    expect(await call("costs", { projectId: "proj_1" })).toEqual({
      repo: "me/app",
      costs: [{ id: "1", total: 1.5, estimated: false, roles: [{ role: "design", total: 1.5 }] }],
    });
  });

  it("is empty without Burn, and the board still works", async () => {
    const call = await setup(null);
    expect(await call("costs", { projectId: "proj_1" })).toEqual({ repo: "me/app", costs: [] });
    expect((await call("board", { projectId: "proj_1" })).cards).toMatchObject([{ id: "1" }]);
  });
});

describe("the stats costs call", () => {
  async function setup(burn: ReturnType<typeof fakeSdk> | null) {
    const project = { id: "proj_1", name: "app", gitRemoteUrl: "https://github.com/me/app.git" };
    const closedAt = new Date().toISOString();
    const issue = {
      number: 1, title: "Dark mode", state: "CLOSED" as const, stateReason: "COMPLETED", closedAt,
      labels: ["thruline:building", "size:M"], comments: [] as string[], body: "",
    };
    const gh = async (args: string[]) => {
      const closed = args.some((arg) => arg.startsWith("query=") && arg.includes("states: [CLOSED]"));
      return args[0] === "api" ? graphql(args, closed ? [issue] : []) : "[]";
    };
    const { bb, harness } = createFakePluginHost({
      pluginId: "thruline",
      sdk: {
        projects: { list: async () => [project] as never },
        ...(burn && {
          threads: { experimental_listDescendants: burn.experimental_listDescendants as never },
          plugins: { callRpc: burn.plugins.callRpc as never },
        }),
      },
    });
    createThruline(gh, () => {})(bb);
    bb.storage.database().prepare(
      "INSERT INTO threads (thread_id, project_id, repo, issue, role, tracked, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("thr_1", "proj_1", "me/app", "1", "design", 1, 0);
    return () => harness.behavior.callRpc("statsCosts", { projectId: "proj_1", window: "7" });
  }

  it("reads the cost and tokens of completed issues", async () => {
    const call = await setup(fakeSdk({ thr_1: { familyCost: 1.5 } }, {}, { thr_1: report(5, "m") }));
    expect(await call()).toMatchObject({
      costs: {
        total: 1.5, perPoint: 0.75, completed: 1, unpriced: 0, threads: 1, unread: 0,
        roles: [{ role: "design", total: 1.5 }],
        tokens: [{ role: "design", input: 5, model: "m", units: 1 }],
      },
    });
  });

  it("shows the tokens of work that cost nothing", async () => {
    const call = await setup(fakeSdk({ thr_1: { cost: 0 } }, {}, { thr_1: report(5, "free") }));
    expect(await call()).toMatchObject({
      costs: { total: 0, perPoint: 0, unpriced: 0, tokens: [{ role: "design", input: 5, model: "free" }] },
    });
  });

  it("counts work Burn has no cost for as missing, and still reads its tokens", async () => {
    const call = await setup(fakeSdk({}, {}, { thr_1: report(5, "m") }));
    expect(await call()).toMatchObject({ costs: { total: null, unpriced: 1, tokens: [{ input: 5 }] } });
  });

  it("has none without Burn", async () => {
    const call = await setup(null);
    expect(await call()).toEqual({ costs: null });
  });
});
