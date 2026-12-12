import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { cardStatus, repoFromRemote, stageOf, type IssueData, type PullRequest } from "../lib/board";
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
function fakeGh(issues: FakeIssue[] = [], prs: object[] = []) {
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
    if (area === "pr") return JSON.stringify(prs);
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

async function setup(issues: FakeIssue[] = [], prs: object[] = [], extra: ReturnType<typeof makeThreadResponse>[] = []) {
  const gh = fakeGh(issues, prs);
  const threads = [
    makeThreadResponse({ id: "thr_1", projectId: "proj_1", title: "Dark mode" }),
    makeThreadResponse({ id: "thr_2", projectId: "proj_1", title: "Helper", parentThreadId: "thr_1" }),
    makeThreadResponse({ id: "thr_3", projectId: "proj_personal", title: "Loose idea" }),
    ...extra,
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
    expect(result.cards[0]).toMatchObject({ stage: "talking", threads: [{ threadId: "thr_1", role: "design" }, { threadId: "thr_2", role: "helper" }] });
  });

  it("attaches to an existing issue, adding it to the board", async () => {
    const { gh, call, board } = await setup([open(1)]);
    await call("track", { threadId: "thr_1" });
    expect((await board()).offBoard).toEqual([{ number: 1, title: "Issue 1" }]);
    await call("attach", { threadId: "thr_1", projectId: "proj_1", number: 1, role: "design" });
    expect(gh.issues[0]!.labels).toEqual(["thruline:talking"]);
    expect(gh.issues[0]!.comments[0]).toContain("thr_1");
    expect((await board()).cards[0].threads).toMatchObject([{ threadId: "thr_1" }, { threadId: "thr_2" }]);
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

describe("card status and chips", () => {
  const pr: PullRequest = { number: 9, url: "u", state: "open", checks: "ok", changesRequested: false, head: "a", baseSha: "b", fork: false };

  it("puts the most pressing thing first", () => {
    const label = (...args: Parameters<typeof cardStatus>) => cardStatus(...args).label;
    expect(label("building", [{ state: "working" }, { state: "waiting" }])).toBe("Waiting on you");
    expect(label("building", [{ state: "working" }, { state: "failed" }])).toBe("Thread failed");
    expect(label("review", [{ state: "working" }], { ...pr, checks: "failing" })).toBe("Working");
    expect(label("review", [], { ...pr, checks: "failing" })).toBe("Checks failing");
    expect(label("review", [], { ...pr, changesRequested: true })).toBe("Changes requested");
    expect(label("review", [], { ...pr, state: "draft" })).toBe("Draft PR");
    expect(label("review", [], pr)).toBe("Needs your review");
    expect(label("ready", [])).toBe("Approve design");
    expect(label("done", [{ state: "failed" }], { ...pr, state: "merged" })).toBe("Merged");
  });

  it("shows each thread's role, helpers included, and the pull request that closes the issue", async () => {
    const raw = (number: number, state: string, repo = "me/app") => ({
      number,
      url: `https://github.com/me/app/pull/${number}`,
      state,
      isDraft: false,
      headRefOid: "a".repeat(40),
      baseRefOid: "b".repeat(40),
      isCrossRepository: false,
      reviewDecision: "",
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
      closingIssuesReferences: [{ number: 1, url: `https://github.com/${repo}/issues/1` }],
    });
    const prs = [raw(5, "MERGED"), raw(4, "OPEN"), raw(6, "CLOSED"), raw(7, "OPEN", "me/other")];
    const grandchild = makeThreadResponse({ id: "thr_4", projectId: "proj_1", parentThreadId: "thr_2", status: "error" });
    const { call, board } = await setup([open(1)], prs, [grandchild]);
    await call("track", { threadId: "thr_1" });
    await call("attach", { threadId: "thr_1", projectId: "proj_1", number: 1, role: "build" });
    const [card] = (await board()).cards;
    expect(card.pr).toMatchObject({ number: 4, state: "open", checks: "failing" });
    expect(card.threads).toMatchObject([
      { threadId: "thr_1", role: "build" },
      { threadId: "thr_2", role: "helper" },
      { threadId: "thr_4", role: "helper", state: "failed" },
    ]);
  });
});
