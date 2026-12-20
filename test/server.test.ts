import { createHash } from "node:crypto";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cardStatus } from "../lib/board";
import { NO_PARENT, nestedGroups, rowOf } from "../lib/list";
import { repoFromRemote, type PullRequest } from "../lib/codehost";
import { githubDialect } from "../lib/dialect";
import { SOURCE_CONFIG_MIGRATIONS } from "../lib/sources";
import { stageOf } from "../lib/tracker";
import { createThruline } from "../server";
import { MIGRATIONS } from "../lib/flow";
import { createInterruptions } from "../lib/interruptions";
import { graphql, restPull, restPulls, type FakeRestPull, type GraphqlPull } from "./graphql";

interface FakeIssue {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  labels: string[];
  comments: string[];
  body: string;
  projects?: Array<{ id: string; title: string; closed?: boolean }>;
}

/** An in-memory stand-in for the `gh` commands the plugin runs. */
function fakeGh(issues: FakeIssue[] = [], prs: FakeRestPull[] = [], details = new Map<number, GraphqlPull>()) {
  const calls: string[][] = [];
  const flag = (args: string[], name: string) =>
    args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
  const values = (args: string[], name: string) => args.flatMap((arg, i) => (arg === name ? [args[i + 1]!] : []));
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    const [area, verb, id] = args;
    const issue = issues.find((candidate) => candidate.number === Number(id));
    if (area === "label") return "";
    if (area === "pr") return "[]";
    // The second project's repository has no issues of its own: the fixtures are `me/app`'s.
    if (area === "api" && (args.includes("name=site") || verb?.startsWith("repos/me/site/"))) {
      return verb?.includes("/pulls?") ? "[]" : verb?.startsWith("repos/") ? JSON.stringify([{ sha: "tip" }]) : graphql(args, [], new Map(), []);
    }
    if (/^repos\/[^/]+\/[^/]+\/pulls\?state=all/.test(verb ?? "")) return restPulls(verb!, prs);
    if (/^repos\/[^/]+\/[^/]+\/commits\?per_page=1$/.test(verb ?? "")) return JSON.stringify([{ sha: "tip" }]);
    if (area === "api") return graphql(args, issues, details, prs);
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

async function setup(
  issues: FakeIssue[] = [], prs: FakeRestPull[] = [], extra: ReturnType<typeof makeThreadResponse>[] = [],
  settings: Record<string, string> = {}, details = new Map<number, GraphqlPull>(),
) {
  const gh = fakeGh(issues, prs, details);
  // While `down`, every call fails. A read of `hold.path` waits, after reading, until released.
  const state: { down: boolean; hold: { path: string; until: Promise<void> } | null } = { down: false, hold: null };
  const run = async (args: string[]) => {
    if (state.down) throw new Error("GitHub: rate limited");
    const out = await gh.run(args);
    if (state.hold && args[1]?.startsWith(state.hold.path)) await state.hold.until;
    return out;
  };
  const threads = [
    makeThreadResponse({ id: "thr_1", projectId: "proj_1", title: "Dark mode" }),
    makeThreadResponse({ id: "thr_2", projectId: "proj_1", title: "Helper", parentThreadId: "thr_1" }),
    makeThreadResponse({ id: "thr_3", projectId: "proj_personal", title: "Loose idea" }),
    ...extra,
  ];
  const { bb, harness } = createFakePluginHost({
    pluginId: "thruline",
    settings,
    sdk: {
      projects: { list: async () => [project, second] as never },
      threads: {
        get: async ({ threadId }: { threadId: string }) => threads.find((t) => t.id === threadId)!,
        list: async () => threads as never,
      },
    },
  });
  let poll!: () => Promise<void>;
  createThruline(run, (round) => { poll = round; })(bb);
  const call = <T = any>(method: string, input: unknown = null) =>
    harness.behavior.callRpc(method, input) as Promise<T>;
  const board = (refresh?: boolean) => call("board", { refresh });
  const cli = (threadId: string, ...argv: string[]) =>
    harness.behavior.runCli(argv, { threadId, projectId: threads.find((t) => t.id === threadId)?.projectId });
  return { gh, call, board, cli, harness, state, poll, bb };
}

const open = (number: number, labels: string[] = []): FakeIssue => ({
  number, title: `Issue ${number}`, state: "OPEN", labels, comments: [], body: "",
});

describe("card logic", () => {
  it("places issues by label and state", () => {
    expect(stageOf([], true, "")).toBeNull();
    expect(stageOf(["thruline:ready", "thruline:review"], true, "")).toBe("review");
    expect(stageOf(["thruline:review"], false, "")).toBe("done");
    expect(stageOf(["thruline:talking"], false, "NOT_PLANNED")).toBeNull();
  });

  it("reads issue IDs as they are typed", () => {
    expect(["12", "#12", "012"].map(githubDialect.parseId)).toEqual(["12", "12", "12"]);
    expect(["", "#", "0", "-1", "1.5", "abc"].map(githubDialect.parseId)).toEqual([null, null, null, null, null, null]);
    expect(["12", "012", "1/../2"].map(githubDialect.isId)).toEqual([true, false, false]);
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

  it("shows a tracked thread of any project on the one board, with its repository", async () => {
    const { call, board } = await setup();
    await call("track", { threadId: "thr_1" });
    const result = await board();
    expect(result.inbox).toMatchObject([{ threadId: "thr_1", projectId: "proj_1", repo: "me/app" }]);
    expect(result).not.toHaveProperty("elsewhere");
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
    expect((await board()).offBoard).toEqual([{ id: "1", title: "Issue 1", repo: "me/app", projectId: "proj_1" }]);
    await call("attach", { threadId: "thr_1", projectId: "proj_1", id: "1", role: "design" });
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
    expect((await call("tracked")).threads).toEqual([{ threadId: "thr_3" }]);
  });

  it("refuses to promote an untracked thread", async () => {
    const { gh, call } = await setup();
    await expect(call("promote", { threadId: "thr_1", projectId: "proj_1", title: "x", body: "" })).rejects.toThrow("Track this thread");
    expect(gh.issues).toHaveLength(0);
  });
});

describe("filing and attaching from a thread", () => {
  it("files an issue from an untracked thread, which becomes its Design thread", async () => {
    const { gh, cli, call, board } = await setup();
    const result = await cli("thr_1", "new", "--title", " Dark mode ", "--body", "- Use the system setting.");
    expect(result).toMatchObject({ exitCode: 0 });
    expect(result.stdout).toContain("Created #1 in me/app, and linked this thread");
    expect(result.stdout).toContain("You are the Design thread for me/app#1.");
    expect(gh.issues[0]).toMatchObject({ title: "Dark mode", labels: ["thruline:talking"] });
    expect(gh.issues[0]!.body).toMatch(/^- Use the system setting\.\n\nbb thread: thr_1\n/);
    const listed = await board();
    expect(listed.inbox).toEqual([]);
    expect(listed.issues).toEqual([]);
    expect(listed.cards).toMatchObject([{ id: "1", stage: "talking", threads: [{ threadId: "thr_1", role: "design" }, { threadId: "thr_2" }] }]);
    expect((await call("tracked")).threads).toEqual([{ threadId: "thr_1" }]);
  });

  it("files a local item when --source says so or the project's default does", async () => {
    const { gh, cli, call, board } = await setup();
    expect(await call("creationSources", { projectId: "proj_1" })).toEqual({ default: "github", tracker: "github" });
    const result = await cli("thr_1", "new", "--title", "Private", "--source", "local");
    expect(result.stdout).toContain("Created L1 in me/app, and linked");
    expect(gh.issues).toHaveLength(0);
    expect((await board()).cards).toMatchObject([{ id: "L1", stage: "talking" }]);

    await call("setDefaultSource", { projectId: "proj_1", source: "local" });
    expect(await call("creationSources", { projectId: "proj_1" })).toEqual({ default: "local", tracker: "github" });
    await cli("thr_1", "new", "--title", "Follow-up");
    expect(gh.issues).toHaveLength(0);
    await cli("thr_1", "new", "--title", "On GitHub", "--source", "github");
    expect(gh.issues).toMatchObject([{ title: "On GitHub" }]);
  });

  it("makes items in any tracker the person set up, and refuses an unknown source", async () => {
    const { gh, cli, call } = await setup();
    // Jira is a source like any other, so it needs no binding; it needs its account.
    expect((await cli("thr_1", "new", "--title", "x", "--source", "jira")).stderr).toContain("Choose a Jira project for new issues in Sources");
    expect((await cli("thr_1", "new", "--title", "x", "--source", "nope")).stderr).toContain("local, github or jira");
    await expect(call("setDefaultSource", { projectId: "proj_1", source: "jira" })).resolves.toEqual({ ok: true });
    expect(gh.issues).toHaveLength(0);
  });

  it("files an issue from a tracked thread, which leaves the Inbox", async () => {
    const { cli, call, board } = await setup();
    await call("track", { threadId: "thr_1" });
    expect((await cli("thr_1", "new", "--title", "Dark mode")).exitCode).toBe(0);
    const listed = await board();
    expect(listed.inbox).toEqual([]);
    expect(listed.cards).toHaveLength(1);
  });

  it.each(["thr_1", "thr_2", "thr_4"])("leaves a follow-up from %s unlinked, its thread being linked", async (from) => {
    const grandchild = makeThreadResponse({ id: "thr_4", projectId: "proj_1", parentThreadId: "thr_2" });
    const { gh, cli, call, board } = await setup([], [], [grandchild]);
    await cli("thr_1", "new", "--title", "Dark mode");
    const result = await cli(from, "new", "--title", "Follow-up", "--body", "Later.");
    expect(result.stdout).toBe("Created #2 in me/app. It was left unlinked because this thread already belongs to #1.");
    expect(gh.issues[1]).toMatchObject({ labels: [], body: "Later.", comments: [] });
    const listed = await board();
    expect(listed.issues).toMatchObject([{ id: "2" }]);
    expect(listed.cards).toMatchObject([{ id: "1" }]);
    expect((await call("tracked")).threads).toEqual([{ threadId: "thr_1" }]);
  });

  it("refuses what cannot be filed", async () => {
    const { gh, cli, harness } = await setup();
    expect((await cli("thr_1", "new")).stderr).toContain("--title");
    expect((await cli("thr_1", "new", "--title", "x".repeat(201))).stderr).toContain("under 200");
    expect((await cli("thr_1", "new", "--title", "x", "--body", "x".repeat(60_001))).stderr).toContain("under 60000");
    expect((await cli("thr_3", "new", "--title", "x")).stderr).toContain("GitHub repository");
    expect((await harness.behavior.runCli(["new", "--title", "x"], { projectId: "proj_1" })).stderr).toContain("from a thread");
    expect((await harness.behavior.runCli(["attach", "1"], { projectId: "proj_1" })).stderr).toContain("from a thread");
    expect(gh.issues).toHaveLength(0);
  });

  it("attaches a thread, tracking it, and changes nothing the second time", async () => {
    const { gh, cli, board } = await setup([open(1)]);
    const result = await cli("thr_1", "attach", "#1");
    expect(result.stdout).toContain("Linked this thread as the Design thread of #1.\nYou are the Design thread for me/app#1.");
    expect(gh.issues[0]!.labels).toEqual(["thruline:talking"]);
    expect(gh.issues[0]!.comments).toHaveLength(1);
    expect(gh.issues[0]!.comments[0]).toContain("bb thread: thr_1");
    expect((await board()).cards[0].threads).toMatchObject([{ threadId: "thr_1", role: "design" }, { threadId: "thr_2" }]);

    const again = await cli("thr_1", "attach", "1");
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain("already the Design thread of #1");
    expect(gh.issues[0]!.comments).toHaveLength(1);
  });

  it("keeps the role of a thread already linked to the issue", async () => {
    const { cli, call } = await setup([open(1)]);
    await call("track", { threadId: "thr_1" });
    await call("attach", { threadId: "thr_1", projectId: "proj_1", id: "1", role: "build" });
    const result = await cli("thr_1", "attach", "1");
    expect(result.stdout).toBe("This thread is already linked to #1 as its build thread. Nothing changed.");
  });

  it("lets a child of a linked thread attach", async () => {
    const { cli, board } = await setup([open(1), open(2)]);
    await cli("thr_1", "attach", "1");
    expect((await cli("thr_2", "attach", "2")).exitCode).toBe(0);
    const { cards } = await board();
    expect(cards).toMatchObject([
      { id: "1", threads: [{ threadId: "thr_1" }] },
      { id: "2", threads: [{ threadId: "thr_2", role: "design" }] },
    ]);
  });

  it("refuses a second issue, naming the first", async () => {
    const { gh, cli } = await setup([open(1), open(2)]);
    await cli("thr_1", "attach", "1");
    const result = await cli("thr_1", "attach", "2");
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("already linked to #1");
    expect(gh.issues[1]!.comments).toEqual([]);
  });

  it.each([
    ["a closed issue", [{ ...open(1), state: "CLOSED" as const }], "#1 is closed"],
    ["an issue in Building", [open(1, ["thruline:building"])], "#1 is in Building. To link this thread, use Attach in the Thruline Inbox."],
    ["an issue in Your review", [open(1, ["thruline:review"])], "#1 is in Your review. To link this thread, use Attach"],
  ])("refuses %s, leaving the thread untracked", async (_, issues, says) => {
    const { gh, cli, call } = await setup(issues);
    const result = await cli("thr_1", "attach", "1");
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(says);
    expect(gh.issues[0]!.comments).toEqual([]);
    expect((await call("tracked")).threads).toEqual([]);
  });

  it("refuses a sub-issue", async () => {
    const { gh, cli } = await setup([open(1, ["thruline:talking"]), { ...open(2), parent: 1 } as FakeIssue]);
    const result = await cli("thr_1", "attach", "2");
    expect(result.stderr).toContain("#2 is a sub-issue of #1");
    expect(gh.issues[1]!.comments).toEqual([]);
  });

  it("tells threads with no issue how to file one", async () => {
    const { cli, harness } = await setup([open(1)]);
    const told = async (id: string, gitRemoteUrl: string | null = project.gitRemoteUrl, pluginId: string | null = null) => {
      const configured = await harness.behavior.resolveAgentConfiguration({
        pluginMetadata: {},
        thread: { id, title: null, parentThreadId: null, sourceThreadId: null },
        project: { id: "proj_1", kind: "standard", name: "app", gitRemoteUrl },
        environment: null,
        host: null,
        provider: { id: "claude-code", model: "m", capabilities: { supportsNativeUserQuestion: true } },
        origin: { kind: null, pluginId },
      });
      expect([configured.tools, configured.skills]).toEqual([[], []]);
      return configured.instructions;
    };
    expect(await told("thr_1")).toContain("bb thruline new --title");
    expect(await told("thr_1")).toContain("bb thruline attach <number>");
    expect(await told("thr_1", null)).toBeNull();
    expect(await told("thr_1", "https://gitlab.com/me/app.git")).toBeNull();
    expect(await told("thr_1", project.gitRemoteUrl, "side-chat")).toBeNull();
    expect(await told("thr_1", project.gitRemoteUrl, "thruline")).toBeNull();
    await cli("thr_1", "attach", "1");
    expect(await told("thr_1")).toBeNull();
  });
});

describe("changing cards", () => {
  it("swaps the stage label and keeps other labels", async () => {
    const { gh, harness } = await setup([open(1, ["bug", "thruline:talking"])]);
    await harness.behavior.runCli(["ready", "1"], { projectId: "proj_1" });
    expect(gh.issues[0]!.labels).toEqual(["bug", "thruline:ready"]);
  });

  it("refuses repositories outside bb's projects", async () => {
    const { gh, call } = await setup();
    await expect(call("reorder", { repo: "someone/else", id: "1", target: "2" })).rejects.toThrow("No bb project for");
    expect(gh.calls).toEqual([]);
  });
});

describe("GitHub projects", () => {
  const reporting = { id: "PVT_reporting", title: "Reporting" };
  const accounts = { id: "PVT_accounts", title: "Accounts" };
  const inProjects = (number: number, ...projects: NonNullable<FakeIssue["projects"]>) => ({
    ...open(number, ["thruline:talking"]), projects,
  });
  const listed = (cards: Parameters<typeof rowOf>[0][], filter = "") =>
    nestedGroups(cards.map(rowOf), filter).map((group) => [group.title, group.rows.map((row) => row.id)]);
  // Of `me/app`: the other project's repository has none.
  const projectReads = (calls: string[][]) =>
    calls.filter((args) => args.join(" ").includes("projectItems(") && args.includes("name=app")).length;

  it("groups an issue under each of its open projects, and those in none last", async () => {
    const { board } = await setup([
      inProjects(1, reporting, accounts),
      inProjects(2, { id: "PVT_old", title: "Archive", closed: true }),
      inProjects(3, reporting),
    ]);
    const { cards, projectsError } = await board();
    expect(projectsError).toBeNull();
    expect(listed(cards)).toEqual([["Accounts", ["1"]], ["Reporting", ["1", "3"]], ["No parent", ["2"]]]);
    expect(listed(cards, reporting.id)).toEqual([["Reporting", ["1", "3"]]]);
    expect(listed(cards, NO_PARENT)).toEqual([["No parent", ["2"]]]);
  });

  it("places the issues of the Inbox, and the closed ones of Done, by their projects", async () => {
    const { board } = await setup([
      inProjects(1, reporting),
      { ...open(2, ["thruline:aside"]), projects: [accounts] },
      { ...open(3), projects: [reporting] },
      open(4),
    ]);
    const { aside, issues } = await board();
    expect(aside).toMatchObject([{ id: "2", ancestry: [[{ id: accounts.id, title: "Accounts", kind: "github-project" }]] }]);
    expect(issues.map((issue: { id: string; ancestry: unknown[] }) => [issue.id, issue.ancestry.length])).toEqual([["3", 1], ["4", 0]]);
    expect(nestedGroups<{ id: string; ancestry: never[][] }>(issues).map((group) => [group.title, group.rows.map((row) => row.id)])).toEqual([
      ["Reporting", ["3"]], ["No parent", ["4"]],
    ]);
  });

  it("groups a closed issue in Done by its projects too", async () => {
    const { board } = await setup([inProjects(1, reporting), { ...inProjects(2, reporting), state: "CLOSED" }]);
    const { cards } = await board();
    expect(cards.find((card: { id: string }) => card.id === "2")).toMatchObject({ stage: "done", ancestry: [[{ id: reporting.id }]] });
    expect(listed(cards.filter((card: { stage: string }) => card.stage === "done"), reporting.id)).toEqual([["Reporting", ["2"]]]);
  });

  it("reads the projects of every closed issue Done lists, down to the last", async () => {
    // Newest first: #31 is the newest, and #2 the 30th. #1 is not listed.
    const closed = Array.from({ length: 31 }, (_, i) => ({ ...inProjects(i + 1, reporting), state: "CLOSED" as const }));
    const { board } = await setup(closed);
    const done = (await board()).cards.filter((card: { stage: string }) => card.stage === "done");
    expect(done).toHaveLength(30);
    expect(done.every((card: { ancestry: unknown[] }) => card.ancestry.length === 1)).toBe(true);
  });

  it("reads every page of an issue's projects", async () => {
    const many = Array.from({ length: 125 }, (_, i) => ({ id: `PVT_${i}`, title: `Project ${i}` }));
    const { board, gh } = await setup([inProjects(1, ...many)]);
    expect((await board()).cards[0].ancestry).toEqual(many.map((project) => [{ ...project, kind: "github-project" }]));
    // The list, then 100 more, then the last 5; and the closed list.
    expect(projectReads(gh.calls)).toBe(4);
  });

  it("keeps projects with the same name apart", async () => {
    const { board } = await setup([inProjects(1, reporting), inProjects(2, { id: "PVT_twin", title: "Reporting" })]);
    expect(listed((await board()).cards)).toEqual([["Reporting", ["1"]], ["Reporting", ["2"]]]);
  });

  it("reorders within a group, keeping one order for the repository", async () => {
    const { call, board } = await setup([inProjects(1, reporting), inProjects(2), inProjects(3, reporting)]);
    await board();
    // #3 moves up in its group, to the place of #1.
    await call("reorder", { repo: "me/app", id: "3", target: "1" });
    const { cards } = await board();
    expect(cards.map((card: { id: string }) => card.id)).toEqual(["3", "1", "2"]);
    expect(listed(cards)).toEqual([["Reporting", ["3", "1"]], ["No parent", ["2"]]]);
  });

  it("reads them less often than issues, and again on Refresh", async () => {
    const { board, gh, poll } = await setup([inProjects(1)]);
    expect(listed((await board()).cards)).toEqual([["No parent", ["1"]]]);
    gh.issues[0]!.projects = [reporting];
    await poll();
    // One read of the open issues and one of the closed.
    expect(projectReads(gh.calls)).toBe(2);
    expect(listed((await board(true)).cards)).toEqual([["Reporting", ["1"]]]);
    expect(projectReads(gh.calls)).toBe(4);
  });

  it.each([
    [
      "GitHub: gh: Your token has not been granted the required scopes to execute this query. ['read:project']",
      "GitHub projects need the read:project scope. Run `gh auth refresh -s read:project`, then Refresh.",
    ],
    [
      "GitHub: gh: Something went wrong\nmore",
      "GitHub projects could not be read: GitHub: gh: Something went wrong " +
        "If the read:project scope is missing, run `gh auth refresh -s read:project`.",
    ],
  ])("lists issues ungrouped and says why when projects cannot be read", async (failure, says) => {
    const { board, gh } = await setup([inProjects(1, reporting)]);
    const answer = gh.run;
    gh.run = async (args) => {
      if (args.join(" ").includes("projectItems(")) throw new Error(failure);
      return answer(args);
    };
    const result = await board();
    expect(result.projectsError).toBe(says);
    expect(result.sync.error).toBeNull();
    expect(result.cards).toMatchObject([{ id: "1", ancestry: [] }]);
  });
});

describe("card status and chips", () => {
  const pr: PullRequest = { number: 9, url: "u", state: "open", checks: "ok", changesRequested: false, head: "a", baseSha: "b", fork: false,
    mergeable: "clean", checkRuns: null };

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
    const sha = "a".repeat(40);
    const raw = (number: number, patch: Partial<FakeRestPull> = {}) =>
      restPull(number, { body: "Closes #1", head: { ref: `feature${number}`, sha }, ...patch });
    const prs = [
      raw(3, { state: "closed", merged_at: "2026-01-02T00:00:00Z" }),
      raw(4),
      raw(6, { state: "closed" }),
      raw(7, { body: "Closes me/other#1" }),
    ];
    const failing = new Map([[4, { head: sha, checks: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] }]]);
    const grandchild = makeThreadResponse({ id: "thr_4", projectId: "proj_1", parentThreadId: "thr_2", status: "error" });
    const { call, board } = await setup([open(1)], prs, [grandchild], {}, failing);
    await call("track", { threadId: "thr_1" });
    await call("attach", { threadId: "thr_1", projectId: "proj_1", id: "1", role: "build" });
    const [card] = (await board()).cards;
    // Neither the pull request closed without merging nor the one that closes another repository's issue.
    expect(card.pr).toMatchObject({ number: 4, state: "open", checks: "failing" });
    expect(card.threads).toMatchObject([
      { threadId: "thr_1", role: "build" },
      { threadId: "thr_2", role: "helper" },
      { threadId: "thr_4", role: "helper", state: "failed" },
    ]);
  });
});

describe("reading GitHub from the store", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const stages = (result: { cards: Array<{ stage: string }> }) => result.cards.map((card) => card.stage);
  const titles = (result: { cards: Array<{ title: string }> }) => result.cards.map((card) => card.title);

  it("shows the board without calling GitHub while the snapshot is current", async () => {
    const { gh, board } = await setup([open(1, ["thruline:talking"])]);
    await board();
    const calls = gh.calls.length;
    gh.issues[0]!.title = "Renamed";
    expect(titles(await board())).toEqual(["Issue 1"]);
    expect(gh.calls).toHaveLength(calls);
    expect(titles(await board(true))).toEqual(["Renamed"]);
  });

  it("shows a write on the next read, one made during a sync too", async () => {
    const { board, harness, state } = await setup([open(1, ["thruline:talking"]), open(2, ["thruline:talking"])]);
    const ready = (id: string) => harness.behavior.runCli(["ready", id], { projectId: "proj_1" });
    await board();
    await ready("1");
    expect(stages(await board())).toEqual(["ready", "talking"]);

    let release!: () => void;
    state.hold = { path: "repos/me/app/pulls", until: new Promise<void>((resolve) => { release = resolve; }) };
    const reading = board(true);
    // Long enough for the sync to have read the issues as they were.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await ready("2");
    const next = board();
    state.hold = null;
    release();
    expect(stages(await next)).toEqual(["ready", "ready"]);
    expect(stages(await reading)).toEqual(["ready", "ready"]);
  });

  it("lets an action see a change made on GitHub since the last read", async () => {
    const { gh, board, call } = await setup([open(1)]);
    await call("track", { threadId: "thr_1" });
    await board();
    gh.issues[0]!.state = "CLOSED";
    await expect(call("attach", { threadId: "thr_1", projectId: "proj_1", id: "1", role: "design" }))
      .rejects.toThrow("#1 is closed");
  });

  it("keeps the last snapshot after a failed sync, and says why and since when", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1000 });
    const { board, state } = await setup([open(1, ["thruline:talking"])]);
    expect((await board()).sync).toEqual({ syncedAt: 1000, error: null });
    state.down = true;
    vi.setSystemTime(5000);
    const failed = await board(true);
    expect(failed.sync).toEqual({ syncedAt: 1000, error: "GitHub: rate limited" });
    expect(stages(failed)).toEqual(["talking"]);
    state.down = false;
    expect((await board(true)).sync).toEqual({ syncedAt: 5000, error: null });
  });

  it("reports a first read that fails", async () => {
    const { board, state } = await setup();
    state.down = true;
    await expect(board()).rejects.toThrow("rate limited");
  });

  it("polls repositories with Thruline work, or whose board was just read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { gh, board, call, poll, harness } = await setup([open(1)]);
    await poll();
    expect(gh.calls).toEqual([]);

    await board();
    const published = () => harness.inspection.realtimeSignals.length;
    await poll();
    // The board reads every project's repository, and the poller announces each once.
    expect(published()).toBe(2);
    await poll();
    expect(published()).toBe(2);
    gh.issues[0]!.title = "Renamed";
    await poll();
    expect(published()).toBe(3);

    vi.setSystemTime(Date.now() + 3 * 60_000);
    const calls = gh.calls.length;
    await poll();
    expect(gh.calls).toHaveLength(calls);
    await call("track", { threadId: "thr_1" });
    await poll();
    expect(gh.calls.length).toBeGreaterThan(calls);
  });

  it("polls until the service is stopped", async () => {
    const { gh, call, harness } = await setup([open(1)]);
    await call("track", { threadId: "thr_1" });
    const service = harness.behavior.runService("poller");
    await vi.waitFor(() => expect(gh.calls.length).toBeGreaterThan(0));
    service.controller.abort();
    await service.done;
  });
});

describe("stats", () => {
  it("takes the start of recording interruptions from when their table was made", () => {
    const { bb } = createFakePluginHost({ pluginId: "thruline" });
    createThruline(fakeGh().run, () => {})(bb);
    const db = bb.storage.database();
    const rows = db.prepare("SELECT id, statement_hash AS hash FROM _bb_migrations").all() as
      Array<{ id: number; hash: string }>;
    const created = MIGRATIONS.find((statement) => statement.startsWith("CREATE TABLE interruptions"))!;
    const { id } = rows.find((row) => row.hash === createHash("sha256").update(created).digest("hex"))!;
    // As on an install that has recorded since long before this version, with nothing recorded yet.
    db.prepare("UPDATE _bb_migrations SET applied_at = 1234 WHERE id = ?").run(id);
    db.prepare("DELETE FROM recording").run();
    db.exec(MIGRATIONS.find((statement) => statement.startsWith("INSERT INTO recording"))!);
    expect(createInterruptions(db).since()).toBe(1234);
  });

  it("reads completed issues, their history and their pull requests' lines", async () => {
    const now = new Date().toISOString();
    const gh = fakeGh();
    const run = async (args: string[]) => {
      const path = args[1] ?? "";
      if (path.startsWith("repos/me/app/issues/1/events")) {
        return JSON.stringify([
          { event: "labeled", created_at: new Date(Date.now() - 3_600_000).toISOString(), label: { name: "thruline:building" } },
          { event: "closed", created_at: now },
        ]);
      }
      const pulls = [
        restPull(9, { state: "closed", created_at: now, merged_at: now, updated_at: now, body: "Closes #1" }),
        restPull(10, { state: "closed", created_at: now, updated_at: now, body: "Closes #1" }),
      ];
      if (path.startsWith("repos/me/app/pulls?state=all")) return restPulls(path, pulls);
      if (path === "repos/me/app/pulls/9") return JSON.stringify({ additions: 12, deletions: 3 });
      if (args[0] === "api" && args[1] === "graphql") {
        const states = args.find((arg) => arg.startsWith("query="))!.includes("states: [CLOSED]") || args.some((arg) => arg.includes("state:closed")) ? "CLOSED" : "OPEN";
        return graphql(args, states === "CLOSED" ? [{ number: 1, state: "CLOSED", stateReason: "COMPLETED", closedAt: now, labels: ["thruline:building", "size:M"] }] : [], new Map(), pulls);
      }
      return gh.run(args);
    };
    const { bb, harness } = createFakePluginHost({
      pluginId: "thruline",
      sdk: { projects: { list: async () => [project] as never } },
    });
    createThruline(run, () => {})(bb);
    const db = bb.storage.database();
    db.prepare("INSERT INTO reviews (repo, issue, sha, thread_id, verdict, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("me/app", "1", "a".repeat(40), "thr_r", "pass", 0);
    db.prepare("INSERT INTO events (repo, issue, key, pr) VALUES (?, ?, ?, ?)").run("me/app", "1", "comment:5", 9);
    db.prepare("INSERT INTO interruptions (repo, issue, category, reason, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("me/app", "1", "question", "?", 0, 60_000);
    // The issue closed before the database was made.
    db.prepare("UPDATE recording SET since = 0").run();
    const found = await harness.behavior.callRpc("stats", { window: "7" }) as any;
    expect(found.rework).toMatchObject({ units: 1, firstPass: 1, pulls: 1, comments: 1 });
    expect(found.interruptions).toMatchObject({ issues: 1, total: 1 });
    expect(found).toMatchObject({ more: false, totals: { issues: 1, pulls: 1, points: 2 } });
    // Named across repositories, as the one stats page counts them all.
    expect(found.issues).toMatchObject([{ id: "me/app#1", size: "M", added: 12, removed: 3 }]);
    expect(found.issues[0].cycle).toBeGreaterThan(3_500_000);
  });

  it("counts the pull request of an open issue older than the list shows", async () => {
    const merged = new Date().toISOString();
    const issues = Array.from({ length: 201 }, (_, i) => ({ number: i + 1, state: "OPEN", labels: ["thruline:building"] }));
    const run = async (args: string[]) => {
      const pulls = [restPull(900, { state: "closed", created_at: merged, merged_at: merged, updated_at: merged, body: "Closes #201" })];
      if (args[1]?.startsWith("repos/me/app/pulls?state=all")) return restPulls(args[1], pulls);
      const closedList = args.some((arg) => arg.startsWith("query=") && arg.includes("states: [CLOSED]"));
      return graphql(args, closedList ? [] : issues, new Map(), pulls);
    };
    const { bb, harness } = createFakePluginHost({
      pluginId: "thruline",
      sdk: { projects: { list: async () => [project] as never } },
    });
    createThruline(run, () => {})(bb);
    const found = await harness.behavior.callRpc("stats", { window: "7" }) as any;
    expect(found.totals.pulls).toBe(1);
  });
});

describe("sources", () => {
  const jiraSettings = { jiraSite: "https://Acme.atlassian.net/", jiraEmail: "a@b.c", jiraToken: "tok-123" };

  /** A Jira that knows the account and the project PROJ, which has a sub-task type unless `subtasks` is false. */
  function stubJira(subtasks = true) {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname.replace("/rest/api/3", "");
      seen.push(path);
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (path === "/status") return json([]);
      if (path === "/project/PROJ") return json({ name: "Project", issueTypes: [{ subtask: false }, { subtask: subtasks }] });
      if (path === "/search/jql") return json({ issues: [], isLast: true });
      return json({}, 404);
    });
    return seen;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts with GitHub on, Jira on once it is set up, and never shows the token", async () => {
    const set = await setup([], [], [], jiraSettings);
    const state = await set.call("sources", {});
    expect(state).toEqual({
      github: { enabled: true },
      jira: {
        enabled: true, jql: "", newProject: "", configured: true, site: "https://acme.atlassian.net", email: "a@b.c", hasToken: true,
      },
      defaults: { tracker: "github", repo: "" },
    });
    expect(JSON.stringify(state)).not.toContain("tok-123");
    const unset = await (await setup()).call("sources", {});
    expect(unset.jira).toMatchObject({ enabled: false, configured: false, site: null, email: null, hasToken: false });
  });

  it("seeds the extra JQL from the old setting, once, and keeps what is saved", async () => {
    stubJira();
    const { call } = await setup([], [], [], { ...jiraSettings, jiraJql: "labels = web" });
    expect((await call("sources", {})).jira.jql).toBe("labels = web");
    const saved = {
      github: { enabled: true }, jira: { enabled: true, jql: "", newProject: "proj" },
      defaults: { tracker: "jira", repo: "me/app" },
    };
    await call("setSources", saved);
    expect(await call("sources", {})).toMatchObject({ jira: { jql: "", newProject: "PROJ" }, defaults: { tracker: "jira", repo: "me/app" } });
  });

  it("refuses an extra JQL with ORDER BY, a long one, a bad key and a bad repository", async () => {
    const { call } = await setup();
    const input = (jira: object, defaults: object = {}) => ({
      github: { enabled: true }, jira: { enabled: true, jql: "", newProject: "", ...jira },
      defaults: { tracker: "github", repo: "", ...defaults },
    });
    await expect(call("setSources", input({ jql: "a = b order by created" }))).rejects.toThrow("ORDER BY");
    await expect(call("setSources", input({ jql: "x".repeat(2001) }))).rejects.toThrow();
    await expect(call("setSources", input({ newProject: "p" }))).rejects.toThrow("two to ten capital letters");
    await expect(call("setSources", input({}, { repo: "nope" }))).rejects.toThrow("owner/repo");
  });

  it("seeds the default Jira project from the old per-repository bindings", async () => {
    const { bb } = await setup();
    const db = bb.storage.database();
    db.prepare("DELETE FROM source_config").run();
    for (const [repo, key] of [["a/a", "PROJ"], ["b/b", "OTHER"], ["c/c", "OTHER"]]) {
      db.prepare("INSERT INTO repo_trackers (repo, kind, project_key) VALUES (?, 'jira', ?)").run(repo, key);
    }
    db.prepare(SOURCE_CONFIG_MIGRATIONS[1]!).run();
    expect(db.prepare("SELECT key, value FROM source_config").all()).toEqual([{ key: "jira.newProject", value: "OTHER" }]);
  });

  it("lists a Jira issue that has no repository, and gives it one", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname.replace("/rest/api/3", "");
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (path === "/search/jql") {
        return json({ isLast: true, issues: [{
          key: "PROJ-7", fields: {
            summary: "Export", created: "2026-01-01T00:00:00.000+0000", status: { name: "To Do", statusCategory: { key: "new" } },
            creator: { displayName: "Ann" }, labels: [], issuelinks: [], subtasks: [], updated: "2026-01-01T00:00:00.000+0000",
          },
        }] });
      }
      if (path === "/issue/PROJ-7") {
        return json({ key: "PROJ-7", fields: {
          summary: "Export", created: "2026-01-01T00:00:00.000+0000", status: { name: "To Do", statusCategory: { key: "new" } },
          creator: { displayName: "Ann" }, labels: [], issuelinks: [], subtasks: [], updated: "2026-01-01T00:00:00.000+0000",
        } });
      }
      return json({});
    });
    const { call } = await setup([], [], [], jiraSettings);
    const before = await call("board", {});
    expect(before.needsRepo).toMatchObject([{ id: "PROJ-7", title: "Export" }]);
    expect(before.cards).toEqual([]);
    await expect(call("setItemRepo", { id: "PROJ-7", repo: "me/nowhere" })).rejects.toThrow("No bb project for me/nowhere");
    await expect(call("setItemRepo", { id: "12", repo: "me/app" })).rejects.toThrow("Only a Jira item");
    await call("setItemRepo", { id: "PROJ-7", repo: "me/app" });
    const after = await call("board", {});
    expect(after.needsRepo).toEqual([]);
    expect(after.issues.map((found: { id: string; repo: string }) => [found.repo, found.id])).toEqual([["me/app", "PROJ-7"]]);
  });

  it("lists an assigned issue of a repository with no bb project, flagged, and keeps the others", async () => {
    const orphan = (args: string[]) => args.some((arg) => arg.startsWith("query=") && arg.includes("search("));
    const { bb, harness } = createFakePluginHost({
      pluginId: "thruline",
      sdk: { projects: { list: async () => [project] as never }, threads: { list: async () => [] as never } },
    });
    const gh = fakeGh([open(1, ["thruline:talking"])]);
    createThruline(async (args) => {
      if (!orphan(args)) return gh.run(args);
      const found = JSON.parse(graphql(args, gh.issues.map((issue) => issue as never))) as any;
      found.data.search.nodes.push({ ...found.data.search.nodes[0], number: 41, title: "Rounding bug", repository: { nameWithOwner: "acme/billing" }, url: "https://github.com/acme/billing/issues/41" });
      return JSON.stringify(found);
    }, () => {})(bb);
    const board = await harness.behavior.callRpc("board", {}) as any;
    expect(board.cards.map((card: { id: string }) => card.id)).toEqual(["1"]);
    expect(board.noProject).toMatchObject([{ repo: "acme/billing", id: "41", title: "Rounding bug" }]);
    await expect(harness.behavior.callRpc("dismissIssue", { repo: "acme/billing", id: "41" }))
      .rejects.toThrow("No bb project for acme/billing. Add one, then Refresh.");
  });

  it("lists assigned issues even when no bb project has a repository", async () => {
    const { harness } = (() => {
      const { bb, harness } = createFakePluginHost({
        pluginId: "thruline",
        sdk: { projects: { list: async () => [] as never }, threads: { list: async () => [] as never } },
      });
      const gh = fakeGh([open(1, ["thruline:talking"])]);
      createThruline(async (args) => gh.run(args), () => {})(bb);
      return { harness };
    })();
    const board = await harness.behavior.callRpc("board", {}) as any;
    expect(board.cards).toEqual([]);
    expect(board.noProject).toMatchObject([{ repo: "me/app", id: "1" }]);
  });

  it("shows nothing of a source that is turned off", async () => {
    const { call } = await setup([open(1, ["thruline:talking"])]);
    expect((await call("board", {})).cards).toHaveLength(1);
    await call("setSources", {
      github: { enabled: false }, jira: { enabled: false, jql: "", newProject: "" }, defaults: { tracker: "github", repo: "" },
    });
    expect((await call("board", { refresh: true })).cards).toEqual([]);
  });

  it("checks the connection and says what is wrong", async () => {
    const seen = stubJira();
    const { call } = await setup([], [], [], jiraSettings);
    expect(await call("checkJira", {})).toEqual({ ok: true, subtaskType: false, problems: [] });
    expect(await call("checkJira", { projectKey: "proj" })).toEqual({
      ok: true, project: "Project", subtaskType: true, problems: [],
    });
    expect(seen).toEqual(["/status", "/status", "/project/PROJ"]);
    expect(await call("checkJira", { projectKey: "NOPE" })).toMatchObject({ ok: false, problems: ["The project NOPE was not found or is not visible to this user."] });
    expect(await call("checkJira", { projectKey: "x y" })).toMatchObject({ ok: false });

    stubJira(false);
    expect(await call("checkJira", { projectKey: "PROJ" })).toEqual({
      ok: true, project: "Project", subtaskType: false,
      problems: ["This project has no sub-task type, so Thruline cannot split issues there."],
    });

    vi.stubGlobal("fetch", async () => new Response("", { status: 401 }));
    expect(await call("checkJira", {})).toMatchObject({ ok: false, problems: ["Jira rejected the email or API token."] });
    vi.stubGlobal("fetch", async () => { throw new Error("down"); });
    expect(await call("checkJira", {})).toMatchObject({ ok: false, problems: ["Jira: could not reach acme.atlassian.net"] });
  });

  it("reaches the secret token only to send it to Jira", async () => {
    const headers: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      headers.push(new Headers(init.headers).get("Authorization")!);
      return new Response(JSON.stringify({ displayName: "Ann" }), { status: 200 });
    });
    const { call } = await setup([], [], [], jiraSettings);
    const out = await call("checkJira", {});
    expect(headers).toEqual([`Basic ${Buffer.from("a@b.c:tok-123").toString("base64")}`]);
    expect(JSON.stringify(out)).not.toContain("tok-123");
  });
});
