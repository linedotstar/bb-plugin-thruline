import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { issueCosts, type CostRole, type LinkedThread } from "../lib/cost";
import { costChip } from "../lib/list";
import { createThruline } from "../server";
import { graphql } from "./graphql";

type Spend = { cost?: number; familyCost?: number; estimated?: boolean };

/** Burn and the descendant listing, over a table of what threads cost. */
function fakeSdk(spend: Record<string, Spend>, children: Record<string, string[]> = {}) {
  const calls: { costs: string[][]; descendants: Array<Record<string, unknown>> } = { costs: [], descendants: [] };
  const plugins = {
    callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: { threadIds: string[] } }) => {
      expect([pluginId, method]).toEqual(["burn", "costs"]);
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

describe("the costs call", () => {
  async function setup(burn: ReturnType<typeof fakeSdk> | null) {
    const project = { id: "proj_1", name: "app", gitRemoteUrl: "https://github.com/me/app.git" };
    const issues = [{
      number: 1, title: "Dark mode", state: "OPEN" as const, labels: ["thruline:talking"], comments: [] as string[], body: "",
    }];
    const gh = async (args: string[]) => {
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
