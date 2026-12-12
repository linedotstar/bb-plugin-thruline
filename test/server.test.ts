import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { repoFromRemote, stageOf, type IssueData } from "../lib/board";
import { createThruline } from "../server";

interface FakeIssue {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  labels: string[];
  comments: string[];
  body: string;
}

/** An in-memory stand-in for the `gh` commands the plugin runs. */
function fakeGh(issues: FakeIssue[] = []) {
  const calls: string[][] = [];
  const json = (issue: FakeIssue) => ({
    number: issue.number,
    title: issue.title,
    url: `https://github.com/me/app/issues/${issue.number}`,
    state: issue.state,
    stateReason: null,
    labels: issue.labels.map((name) => ({ name })),
  });
  const flag = (args: string[], name: string) =>
    args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
  const values = (args: string[], name: string) => args.flatMap((arg, i) => (arg === name ? [args[i + 1]!] : []));
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    const [area, verb, id] = args;
    const issue = issues.find((candidate) => candidate.number === Number(id));
    if (area === "label") return "";
    if (verb === "list") {
      const state = values(args, "--state")[0]!.toUpperCase();
      return JSON.stringify(issues.filter((candidate) => candidate.state === state).map(json));
    }
    if (verb === "create") {
      const number = issues.length + 1;
      issues.push({
        number,
        title: flag(args, "--title"),
        body: flag(args, "--body"),
        state: "OPEN",
        labels: values(args, "--label"),
        comments: [],
      });
      return `https://github.com/me/app/issues/${number}\n`;
    }
    if (verb === "view") return JSON.stringify(json(issue!));
    if (verb === "edit") {
      const removed = values(args, "--remove-label");
      issue!.labels = [...issue!.labels.filter((l) => !removed.includes(l)), ...values(args, "--add-label")];
      return "";
    }
    if (verb === "comment") {
      issue!.comments.push(flag(args, "--body"));
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { run, calls, issues };
}

const project = { id: "proj_1", name: "app", gitRemoteUrl: "https://github.com/me/app.git" };
const second = { id: "proj_2", name: "site", gitRemoteUrl: "https://github.com/me/site.git" };

async function setup(issues: FakeIssue[] = []) {
  const gh = fakeGh(issues);
  const threads = [
    makeThreadResponse({ id: "thr_1", projectId: "proj_1", title: "Dark mode" }),
    makeThreadResponse({ id: "thr_2", projectId: "proj_1", title: "Helper", parentThreadId: "thr_1" }),
    makeThreadResponse({ id: "thr_3", projectId: "proj_personal", title: "Loose idea" }),
  ];
  const { bb, harness } = createFakePluginHost({
    pluginId: "thruline",
    sdk: {
      projects: { list: async () => [project, second] as never },
      threads: {
        get: async ({ threadId }: { threadId: string }) => threads.find((t) => t.id === threadId)!,
        list: async () => threads as never,
      },
    },
  });
  createThruline(gh.run)(bb);
  const call = <T = any>(method: string, input: unknown = null) =>
    harness.behavior.callRpc(method, input) as Promise<T>;
  const board = () => call("board", { projectId: "proj_1" });
  return { gh, call, board, harness };
}

const open = (number: number, labels: string[] = []): FakeIssue => ({
  number, title: `Issue ${number}`, state: "OPEN", labels, comments: [], body: "",
});

describe("card logic", () => {
  const issue = (patch: Partial<IssueData>): IssueData => ({
    number: 1, title: "t", url: "u", state: "OPEN", stateReason: "", labels: [], ...patch,
  });

  it("places issues by label and state", () => {
    expect(stageOf(issue({}))).toBeNull();
    expect(stageOf(issue({ labels: ["thruline:ready", "thruline:review"] }))).toBe("review");
    expect(stageOf(issue({ state: "CLOSED", labels: ["thruline:review"] }))).toBe("done");
    expect(stageOf(issue({ state: "CLOSED", stateReason: "NOT_PLANNED", labels: ["thruline:talking"] }))).toBeNull();
  });

  it("reads GitHub remotes only", () => {
    expect(repoFromRemote("https://github.com/me/app.git")).toBe("me/app");
    expect(repoFromRemote("git@github.com:me/my.app")).toBe("me/my.app");
    expect(repoFromRemote("https://gitlab.com/me/app.git")).toBeNull();
    expect(repoFromRemote(null)).toBeNull();
  });
});

describe("tracking", () => {
  it("keeps untracked threads off the board and helpers out of the recent list", async () => {
    const { board } = await setup();
    const result = await board();
    expect(result.inbox).toEqual([]);
    expect(result.recent.map((t: { threadId: string }) => t.threadId).sort()).toEqual(["thr_1", "thr_3"]);
  });

  it("says when tracked threads are on another board", async () => {
    const { call, board } = await setup();
    await call("track", { threadId: "thr_1" });
    expect((await board()).elsewhere).toEqual([]);
    const other = await call("board", { projectId: "proj_2" });
    expect(other.inbox).toEqual([]);
    expect(other.elsewhere).toEqual([{ projectId: "proj_1", name: "app", count: 1 }]);
  });

  it("tracks and dismisses a thread", async () => {
    const { call, board } = await setup();
    await call("track", { threadId: "thr_1" });
    expect((await board()).inbox).toHaveLength(1);
    await call("dismiss", { threadId: "thr_1" });
    expect((await board()).inbox).toEqual([]);
    expect((await call("tracked")).threads).toEqual([]);
  });
});

describe("promote and attach", () => {
  it("creates one labelled issue that links back to the thread", async () => {
    const { gh, call, board } = await setup();
    await call("track", { threadId: "thr_1" });
    const input = { threadId: "thr_1", projectId: "proj_1", title: "-Dark mode", body: "Use the system setting." };
    const both = await Promise.allSettled([call("promote", input), call("promote", input)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await call("promote", input);
    expect(gh.issues).toHaveLength(1);
    expect(gh.issues[0]).toMatchObject({ title: "-Dark mode", labels: ["thruline:talking"] });
    expect(gh.issues[0]!.body).toContain("bb thread: thr_1");
    const result = await board();
    expect(result.inbox).toEqual([]);
    expect(result.cards[0]).toMatchObject({ stage: "talking", threads: [{ threadId: "thr_1" }] });
  });

  it("attaches to an existing issue, adding it to the board", async () => {
    const { gh, call, board } = await setup([open(1)]);
    await call("track", { threadId: "thr_1" });
    expect((await board()).offBoard).toEqual([{ number: 1, title: "Issue 1" }]);
    await call("attach", { threadId: "thr_1", projectId: "proj_1", number: 1 });
    expect(gh.issues[0]!.labels).toEqual(["thruline:talking"]);
    expect(gh.issues[0]!.comments[0]).toContain("thr_1");
    expect((await board()).cards[0].threads).toHaveLength(1);
  });

  it("promotes a thread from a project without a repository into the board's repository", async () => {
    const { gh, call, board } = await setup();
    await call("track", { threadId: "thr_3" });
    expect((await board()).inbox).toHaveLength(1);
    await call("promote", { threadId: "thr_3", projectId: "proj_1", title: "Loose idea", body: "" });
    expect(gh.issues).toHaveLength(1);
    expect((await board()).cards[0].threads).toMatchObject([{ threadId: "thr_3" }]);
    expect((await call("tracked")).threads).toEqual([{ threadId: "thr_3", boardId: "proj_1" }]);
  });

  it("refuses to promote an untracked thread", async () => {
    const { gh, call } = await setup();
    await expect(call("promote", { threadId: "thr_1", projectId: "proj_1", title: "x", body: "" })).rejects.toThrow("Track this thread");
    expect(gh.issues).toHaveLength(0);
  });
});

describe("moving cards", () => {
  it("swaps the stage label and keeps other labels", async () => {
    const { gh, call } = await setup([open(1, ["bug", "thruline:talking"])]);
    await call("move", { repo: "me/app", number: 1, stage: "ready" });
    expect(gh.issues[0]!.labels).toEqual(["bug", "thruline:ready"]);
  });

  it("refuses repositories outside bb's projects", async () => {
    const { gh, call } = await setup();
    await expect(call("move", { repo: "someone/else", number: 1, stage: "ready" })).rejects.toThrow("does not belong");
    expect(gh.calls).toEqual([]);
  });
});
