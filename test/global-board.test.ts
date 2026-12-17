import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createThruline } from "../server";
import { graphql, restPull, restPulls } from "./graphql";

const projects = [
  { id: "proj_a", name: "api", gitRemoteUrl: "https://github.com/acme/api.git" },
  { id: "proj_b", name: "app", gitRemoteUrl: "https://github.com/acme/app.git" },
];
const issue = (number: number, title: string, labels = ["thruline:talking"]) => ({
  number, title, state: "OPEN", labels,
});

function setup(
  perRepo: Record<string, ReturnType<typeof issue>[]>,
  { failing = [] }: { failing?: string[] } = {},
) {
  const run = async (args: string[]): Promise<string> => {
    const repo = args.includes("name=api") ? "api" : args.includes("name=app") ? "app" : /repos\/acme\/(\w+)/.exec(args[1] ?? "")?.[1];
    if (repo !== undefined && failing.includes(repo)) throw new Error(`GitHub: ${repo} is down`);
    if (args[0] === "label" || args[0] === "pr") return args[0] === "pr" ? "[]" : "";
    if (/\/pulls\?state=all/.test(args[1] ?? "")) return restPulls(args[1]!, [restPull(1)].slice(1));
    if (/\/commits\?per_page=1$/.test(args[1] ?? "")) return JSON.stringify([{ sha: "tip" }]);
    // The account-wide read names no repository: it is every repository's issues, each in its own.
    if (args.some((arg) => arg.startsWith("query=") && arg.includes("search("))) {
      return graphql(args, Object.entries(perRepo).flatMap(([name, list]) => list.map((found) => ({ ...found, repo: `acme/${name}` }))));
    }
    if (args[0] === "api" && (args[1] === "graphql" || args[1] === "user")) return graphql(args, perRepo[repo ?? ""] ?? []);
    if (args[0] === "api" && /\/events/.test(args[1] ?? "")) return "[]";
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "thruline",
    sdk: { projects: { list: async () => projects as never }, threads: { list: async () => [] as never } },
  });
  createThruline(run, () => {})(bb);
  const call = <T = any>(method: string, input: unknown = {}) => harness.behavior.callRpc(method, input) as Promise<T>;
  return { call, bb, harness };
}

const keys = (cards: Array<{ repo: string; id: string }>) => cards.map((card) => `${card.repo}#${card.id}`);

describe("the global board", () => {
  it("shows every project's repository in one Queue, each card saying where it is", async () => {
    const { call } = setup({
      api: [issue(1, "Audit log API"), issue(2, "Rate limits")],
      app: [issue(1, "Audit log screen")],
    });
    const board = await call("board");
    expect(board).not.toHaveProperty("repo");
    expect(board.cards.map((card: any) => [card.repo, card.projectId, card.id, card.title])).toEqual([
      ["acme/api", "proj_a", "1", "Audit log API"],
      ["acme/api", "proj_a", "2", "Rate limits"],
      ["acme/app", "proj_b", "1", "Audit log screen"],
    ]);
  });

  it("reorders across repositories, and keeps the order", async () => {
    const { call } = setup({ api: [issue(1, "A"), issue(2, "B")], app: [issue(1, "C")] });
    await call("board");
    // The app's #1 takes the place of the api's #1.
    await call("reorder", { repo: "acme/app", id: "1", target: "1", targetRepo: "acme/api" });
    expect(keys((await call("board")).cards)).toEqual(["acme/app#1", "acme/api#1", "acme/api#2"]);
    // Within one repository the place still moves, in the one order.
    await call("reorder", { repo: "acme/api", id: "2", target: "1" });
    expect(keys((await call("board")).cards)).toEqual(["acme/app#1", "acme/api#2", "acme/api#1"]);
  });

  it("keeps the board when one repository cannot be read, and says so", async () => {
    const { call } = setup({ api: [issue(1, "A")], app: [issue(1, "C")] }, { failing: ["app"] });
    const board = await call("board");
    expect(keys(board.cards)).toEqual(["acme/api#1"]);
    expect(board.sync.error).toContain("acme/app");
  });

  it("fails when no repository can be read", async () => {
    const { call } = setup({}, { failing: ["api", "app"] });
    await expect(call("board")).rejects.toThrow(/is down/);
  });

  it("counts the costs and the stats of all the repositories, naming each issue across them", async () => {
    const closed = (number: number, title: string) => ({
      number, title, state: "CLOSED", stateReason: "COMPLETED", closedAt: new Date().toISOString(),
      labels: ["thruline:building", "size:S"],
    });
    const { call } = setup({ api: [closed(1, "A")], app: [closed(1, "C")] });
    expect(await call("costs", null)).toEqual({ costs: [] });
    const found = await call("stats", { window: "7" });
    expect(found.totals.issues).toBe(2);
    expect(found.issues.map((row: { id: string }) => row.id).sort()).toEqual(["acme/api#1", "acme/app#1"]);
  });
});
