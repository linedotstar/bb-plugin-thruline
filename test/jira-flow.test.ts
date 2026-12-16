import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindRepo } from "../lib/dialect";
import { createThruline } from "../server";
import { SITE, TOKEN, fakeJira, type Fake } from "./fake-jira";
import { graphql, restPull, restPulls } from "./graphql";

const SHA = "a".repeat(40);

/** A Jira board for me/app with PROJ-1 ready, a fake GitHub that only lists pull requests, and a fake bb. */
async function world(extra: Fake[] = []) {
  const fake = fakeJira([{ key: "PROJ-1", labels: ["thruline:ready"], description: undefined }, ...extra]);
  vi.stubGlobal("fetch", fake.fetchImpl);
  const prs: Array<{ number: number; state: string; body: string; head?: string }> = [];
  const closed: number[] = [];
  /** A pull request's last update moves with what it says, for those that change. */
  const listed = () => prs.map((pr) => restPull(pr.number, {
    state: pr.state === "OPEN" ? "open" : "closed",
    merged_at: pr.state === "MERGED" ? "2026-01-02T00:00:00Z" : null,
    body: pr.body,
    updated_at: pr.state === "MERGED" ? "2026-01-03T00:00:00Z" : "2026-01-01T00:00:00Z",
    head: { ref: `branch${pr.number}`, sha: pr.head ?? SHA },
  }));
  const runGh = async (args: string[]): Promise<string> => {
    if (args[0] === "api" && args[1]?.startsWith("repos/me/app/pulls?state=all")) return restPulls(args[1], listed());
    if (args[0] === "pr" && args[1] === "close") { closed.push(Number(args[2])); return ""; }
    if (args[0] === "api" && /pulls\?state=open&head=/.test(args[1] ?? "")) return "[]";
    if (args[0] === "api" && args[1] === "graphql") return graphql(args, [], new Map(), listed());
    if (args[0] === "api" && args[1] === "repos/me/app/commits?per_page=1") return "[]";
    if (args[0] === "label") return "";
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const threads = [makeThreadResponse({ id: "thr_design", projectId: "proj_1", title: "Design chat" })];
  const spawns: any[] = [];
  const environments = new Map<string, any>();
  const metadata = new Map<string, Record<string, unknown>>();
  const { bb, harness } = createFakePluginHost({
    pluginId: "thruline",
    settings: { jiraSite: SITE, jiraEmail: "a@b.c", jiraToken: TOKEN },
    sdk: {
      environments: { get: async ({ environmentId }: { environmentId: string }) => environments.get(environmentId) as never },
      projects: {
        list: async () => [{ id: "proj_1", name: "app", gitRemoteUrl: "https://github.com/me/app.git", sources: [{ isDefault: true, hostId: "host_1" }] }] as never,
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => threads.find((t) => t.id === threadId)!,
        list: async () => threads as never,
        getPluginMetadata: async ({ threadId }: { threadId: string }) => (metadata.get(threadId) ?? {}) as never,
        spawn: async (args: any) => {
          spawns.push(args);
          const id = `thr_${spawns.length}`;
          const environmentId = args.environment.type === "reuse" ? args.environment.environmentId : `env_${spawns.length}`;
          environments.set(environmentId, { id: environmentId, projectId: args.projectId, status: "ready", managed: true, isWorktree: true, lifecycle: { phase: "active" } });
          const thread = makeThreadResponse({ id, projectId: args.projectId, title: args.title, originPluginId: "thruline", status: "active", updatedAt: Date.now(), environmentId });
          threads.push(thread);
          metadata.set(id, args.pluginMetadata);
          return thread;
        },
        stop: async () => ({ ok: true, status: "idle" }) as never,
        queuedMessages: { list: async () => [] as never, delete: async () => ({ ok: true }) as never },
        send: async () => ({ ok: true, delivery: "sent" }) as never,
      },
    },
  });
  createThruline(runGh)(bb);
  const call = <T = any>(method: string, input: unknown = null) => harness.behavior.callRpc(method, input) as Promise<T>;
  await call("setTrackerBinding", { projectId: "proj_1", kind: "jira", projectKey: "PROJ" });
  const cli = (threadId: string, ...argv: string[]) => harness.behavior.runCli(argv, { threadId });
  const check = () => harness.behavior.runSchedule("check");
  const card = async () => ((await call("board", { projectId: "proj_1", refresh: true })).cards as any[])[0];
  /** Approves PROJ-1 and lets its Lead start the Build thread. */
  const build = async () => {
    await call("approve", { projectId: "proj_1", id: "PROJ-1" });
    await cli("thr_1", "start", "PROJ-1");
  };
  const issue = (key = "PROJ-1") => fake.issues.find((candidate) => candidate.key === key)!;
  return { fake, prs, closed, spawns, call, cli, check, card, build, issue };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  bindRepo("me/app", "github");
});

describe("a Jira issue through its pull request", () => {
  it("tells the Build thread to name the issue and the Resolves line", async () => {
    const w = await world();
    await w.build();
    expect(w.issue().labels).toContain("thruline:building");
    const prompt = w.spawns[1].prompt as string;
    expect(prompt).toContain("`thruline/PROJ-1`");
    expect(prompt).toContain("Resolves PROJ-1");
    expect(prompt).not.toContain("Closes #");
    expect(prompt).not.toContain("gh issue");
  });

  it("finds the pull request by its Resolves line, and leaves the issue open until it merges", async () => {
    const w = await world();
    await w.build();
    w.prs.push({ number: 7, state: "OPEN", body: "Work on PROJ-1\n\nResolves PROJ-1" });
    await w.check();
    expect(await w.card()).toMatchObject({ id: "PROJ-1", pr: { number: 7 } });
    expect(w.issue().category).not.toBe("done");
  });

  it("closes the issue when its pull request merges", async () => {
    const w = await world();
    await w.build();
    w.prs.push({ number: 7, state: "MERGED", body: "Resolves PROJ-1" });
    await w.check();
    expect(w.issue()).toMatchObject({ category: "done", resolution: "Done" });
    expect((await w.card())?.blocker ?? null).toBeNull();
  });

  it("does not close an issue its pull request only mentions", async () => {
    const w = await world();
    await w.build();
    w.prs.push({ number: 7, state: "MERGED", body: "Follow-up to PROJ-1, no keyword" });
    await w.check();
    expect(w.issue().category).not.toBe("done");
  });

  it("flags the card, once, when Jira has no transition to Done", async () => {
    const w = await world();
    w.fake.state.transitions.length = 0;
    await w.build();
    w.prs.push({ number: 7, state: "MERGED", body: "Resolves PROJ-1" });
    await w.check();
    expect(await w.card()).toMatchObject({
      blocker: "Merged, but not closed: Jira has no transition to a Done status for PROJ-1 from its current status. Close it in Jira.",
    });
    // The ticket could not be closed, but the issue is done: the state is Thruline's.
    expect((await w.card())?.stage).toBe("done");
    const reads = () => w.fake.requests.filter((r) => r.url.pathname.endsWith("/transitions")).length;
    const before = reads();
    await w.check();
    await w.check();
    expect(reads()).toBe(before);
    // Closed in Jira by hand: the flag goes.
    w.issue().category = "done";
    await w.check();
    expect((await w.card())?.blocker ?? null).toBeNull();
  });

  it("tries again for a new pull request", async () => {
    const w = await world();
    w.fake.state.transitions.length = 0;
    await w.build();
    w.prs.push({ number: 7, state: "MERGED", body: "Resolves PROJ-1" });
    await w.check();
    w.fake.state.transitions.push({ id: "31", name: "Done", to: { statusCategory: { key: "done" } } });
    await w.check();
    expect(w.issue().category).not.toBe("done");
    w.prs.push({ number: 8, state: "MERGED", body: "Resolves PROJ-1" });
    await w.check();
    expect(w.issue().category).toBe("done");
  });
});

describe("set aside and abandon on Jira", () => {
  it("sets the issue aside with its label and brings it back", async () => {
    const w = await world();
    expect(await w.call("setAside", { repo: "me/app", id: "PROJ-1" })).toEqual({ failed: [] });
    expect(w.issue().labels).toEqual(["thruline:aside"]);
    await w.call("resume", { repo: "me/app", id: "PROJ-1" });
    expect(w.issue().labels).toEqual(["thruline:ready"]);
  });

  it("closes the pull request of the issue's branch and the issue as not planned", async () => {
    const w = await world();
    await w.build();
    await w.call("abandon", { repo: "me/app", id: "PROJ-1" });
    expect(w.issue()).toMatchObject({ category: "done", resolution: "Won't Do" });
  });
});
