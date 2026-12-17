// The REST reader, which the GraphQL-shaped fakes of the other tests do not reach.
import { describe, expect, it } from "vitest";
import { createReads } from "../lib/gh";
import { blockedOf, githubTracker } from "../lib/tracker";

const issue = (number: number, patch: object = {}) => ({
  number,
  title: `Issue ${number}`,
  html_url: `https://github.com/me/app/issues/${number}`,
  state: "open",
  state_reason: null,
  labels: [{ name: "thruline:ready" }],
  issue_dependencies_summary: { total_blocked_by: 1 },
  ...patch,
});
const blocker = (number: number, state: string, reason: string | null = null, repo = "me/app") => ({
  number, state, state_reason: reason, repository_url: `https://api.github.com/repos/${repo}`,
});

/** Issues #1 (with sub-issue #2) and whatever GitHub answers for their "blocked by" links. */
function rest(links: (number: number) => string, patch: object = {}) {
  const calls: string[] = [];
  const parent = issue(1, { sub_issues_summary: { total: 1 }, ...patch });
  const sub = issue(2, { labels: [], ...patch });
  const tracker = githubTracker(async (args) => {
    const path = args.find((arg) => arg.startsWith("repos/"))!.split("?")[0]!;
    calls.push(path);
    const blocked = /issues\/(\d+)\/dependencies\/blocked_by$/.exec(path);
    if (blocked) return links(Number(blocked[1]));
    if (path.endsWith("/sub_issues")) return JSON.stringify([sub]);
    if (path.endsWith("/issues")) return JSON.stringify([parent]);
    return JSON.stringify(parent);
  }, createReads(), true);
  /** What the issue and its sub-issue wait on, however they are read. */
  const waitsOn = async () => {
    const viewed = await tracker.view("me/app", "1");
    const [listed] = await tracker.list("me/app", "open", 10);
    expect(listed).toEqual(viewed);
    return [viewed.waitsOn, viewed.subIssues[0]!.waitsOn];
  };
  /** The links the issue's row shows. */
  const blocked = async () => blockedOf("me/app", (await waitsOn())[0]!);
  return { tracker, calls, waitsOn, blocked };
}

describe("blocked-by links read over REST", () => {
  it("leaves out blockers closed as completed, and names other repositories", async () => {
    const { waitsOn } = rest(
      () => JSON.stringify([
        blocker(3, "closed", "completed"),
        blocker(4, "closed", "not_planned"),
        blocker(5, "open"),
        blocker(6, "open", null, "other/lib"),
      ]),
      { issue_dependencies_summary: { total_blocked_by: 4 } },
    );
    const open = ["#4", "#5", "other/lib#6"];
    expect(await waitsOn()).toEqual([open, open]);
  });

  it("links each blocker, saying which are another repository's", async () => {
    const { blocked } = rest(
      () => JSON.stringify([blocker(4, "closed", "not_planned"), blocker(6, "open", null, "other/lib")]),
      { issue_dependencies_summary: { total_blocked_by: 2 } },
    );
    expect(await blocked()).toEqual({
      by: [
        { name: "#4", url: "https://github.com/me/app/issues/4", local: true },
        { name: "other/lib#6", url: "https://github.com/other/lib/issues/6", local: false },
      ],
      unread: false,
    });
  });

  it("says that links could not be read, alone or beside the ones that were", async () => {
    expect(await rest(() => "<html>").blocked()).toEqual({ by: [], unread: true });
    const some = rest(() => JSON.stringify([blocker(3, "open")]), { issue_dependencies_summary: { total_blocked_by: 2 } });
    expect(await some.blocked()).toMatchObject({ by: [{ name: "#3" }], unread: true });
  });

  it.each([
    ["not JSON", () => "<html>"],
    ["not a list", () => JSON.stringify({ message: "Not Found" })],
    ["not links", () => JSON.stringify([{}])],
    ["short of the total", () => "[]"],
    ["failing", () => { throw new Error("GitHub: rate limited"); }],
  ])("counts an answer that is %s as a blocker", async (_, links) => {
    const { waitsOn } = rest(links);
    expect(await waitsOn()).toEqual([["unreadable links"], ["unreadable links"]]);
  });

  it.each([
    ["all of the reported total", { total_blocked_by: 100 }, []],
    ["short of a larger total", { total_blocked_by: 101 }, ["unreadable links"]],
    ["without a total", null, ["unreadable links"]],
  ])("reads a full page that is %s", async (_, summary, expected) => {
    const full = Array.from({ length: 100 }, (_, i) => blocker(i + 3, "closed", "completed"));
    const { waitsOn } = rest(() => JSON.stringify(full), { issue_dependencies_summary: summary });
    expect(await waitsOn()).toEqual([expected, expected]);
  });

  it("reads no links for an issue that has none", async () => {
    const { waitsOn, calls } = rest(() => "[]", { issue_dependencies_summary: { total_blocked_by: 0 } });
    expect(await waitsOn()).toEqual([[], []]);
    expect(calls.filter((path) => path.endsWith("blocked_by"))).toEqual([]);
  });

  it("spells states as the rest of the plugin reads them", async () => {
    const { tracker } = rest(() => "[]", { state: "closed", state_reason: "completed" });
    expect(await tracker.view("me/app", "1")).toMatchObject({
      open: false, seed: { stage: "done" }, subIssues: [{ state: "completed" }],
    });
    const dropped = rest(() => "[]", { state: "closed", state_reason: "not_planned" });
    expect(await dropped.tracker.view("me/app", "1")).toMatchObject({ seed: { stage: null }, subIssues: [{ state: "dropped" }] });
  });
});

describe("the issue list read over REST", () => {
  it("repeats nothing on later pages, though pull requests take places in them", async () => {
    // Every third entry is a pull request.
    const all = Array.from({ length: 250 }, (_, i) =>
      issue(i + 1, { issue_dependencies_summary: null, ...(i % 3 === 0 && { pull_request: {} }) }));
    const tracker = githubTracker(async (args) => {
      const [, path] = args;
      if (path!.includes("blocked_by")) return "[]";
      const query = new URLSearchParams(path!.split("?")[1]);
      const size = Number(query.get("per_page"));
      const from = (Number(query.get("page")) - 1) * size;
      return JSON.stringify(all.slice(from, from + size));
    }, createReads(), true);
    for (const limit of [30, 150]) {
      const ids = (await tracker.list("me/app", "closed", limit)).map((found) => Number(found.id));
      expect(ids).toEqual(all.flatMap((raw) => ("pull_request" in raw ? [] : [raw.number])).slice(0, limit));
    }
  });
});

describe("size labels read over REST", () => {
  it("reads them on an issue and its sub-issues, whatever their case", async () => {
    const tracker = githubTracker(async (args) => {
      const path = args[1]!.split("?")[0]!;
      const parent = issue(1, { labels: [{ name: "Size:l" }], sub_issues_summary: { total: 1 } });
      if (path.endsWith("/sub_issues")) return JSON.stringify([issue(2, { labels: [{ name: "size:S" }] })]);
      return path.endsWith("blocked_by") ? "[]" : JSON.stringify(parent);
    }, createReads(), true);
    const found = await tracker.view("me/app", "1");
    expect(found).toMatchObject({ size: "L", seed: { stage: null, onBoard: false }, subIssues: [{ size: "S" }] });
  });
});

describe("the account-wide list of assigned issues", () => {
  // GitHub dates every issue, which the sort of the merged list needs. Each names its repository.
  const dated = (found: object, repo: string) => ({ ...found, created_at: "2026-01-02T00:00:00Z", repository: { full_name: repo } });
  /** The user has #1 here and #9 in other/lib assigned, and a pull request #5; #2 is somebody else's. */
  function scoped(tracked: string[] = [], assigned = [dated(issue(1), "me/app"), dated(issue(5, { pull_request: {} }), "me/app"), dated(issue(9), "other/lib")]) {
    const calls: string[] = [];
    const tracker = githubTracker(async (args) => {
      const path = args[1]!;
      calls.push(path);
      const bare = path.split("?")[0]!;
      if (bare.endsWith("blocked_by") || bare.endsWith("sub_issues")) return "[]";
      if (bare === "issues") {
        const query = new URLSearchParams(path.split("?")[1]);
        const wanted = query.get("state");
        return JSON.stringify(query.get("page") === "1" && query.get("filter") === "assigned"
          ? assigned.filter((found) => ((found as { state?: string }).state ?? "open") === wanted) : []);
      }
      return JSON.stringify(dated(issue(Number(/issues\/(\d+)/.exec(bare)![1]), { created_at: "2026-01-01T00:00:00Z" }), "me/app"));
    }, createReads(), true, { tracked: () => tracked });
    return { tracker, calls };
  }

  it("reads the whole account once, for every repository, and drops pull requests", async () => {
    const { tracker, calls } = scoped();
    const [app, lib] = await Promise.all([tracker.list("me/app", "open", 10), tracker.list("other/lib", "open", 10)]);
    expect(app.map((found) => found.id)).toEqual(["1"]);
    expect(lib.map((found) => found.id)).toEqual(["9"]);
    expect(calls.filter((call) => call.startsWith("issues?"))).toEqual(["issues?filter=assigned&state=open&per_page=100&page=1"]);
    // Nothing is listed repository by repository any more.
    expect(calls.some((call) => /^repos\/[^/]+\/[^/]+\/issues\?/.test(call))).toBe(false);
  });

  it("says which repository each assigned issue is in, with or without a project for it", async () => {
    const { tracker } = scoped();
    expect((await tracker.assigned("open")).map((found) => `${found.repo}#${found.id}`)).toEqual(["me/app#1", "other/lib#9"]);
  });

  it("still returns a tracked issue that is not assigned to the user, read by its key", async () => {
    const { tracker, calls } = scoped(["2", "1"]);
    expect((await tracker.list("me/app", "open", 10)).map((found) => found.id).sort()).toEqual(["1", "2"]);
    expect(calls).toContain("repos/me/app/issues/2");
    expect(calls).not.toContain("repos/me/app/issues/1");
  });

  it("keeps a tracked issue in a full list", async () => {
    const { tracker } = scoped(["2"]);
    expect((await tracker.list("me/app", "open", 1)).map((found) => found.id)).toEqual(["2"]);
  });

  it("reads closed ones with their own state", async () => {
    const { tracker, calls } = scoped([], [dated(issue(3, { state: "closed" }), "me/app")]);
    expect((await tracker.list("me/app", "closed", 10)).map((found) => found.id)).toEqual(["3"]);
    expect(calls).toContain("issues?filter=assigned&state=closed&per_page=100&page=1");
  });

  it("reads every open assigned issue, however many, and only the newest closed ones asked for", async () => {
    const many = Array.from({ length: 650 }, (_, i) => dated(issue(i + 1), "me/app"));
    const calls: string[] = [];
    const tracker = githubTracker(async (args) => {
      const path = args[1]!;
      const bare = path.split("?")[0]!;
      if (bare.endsWith("blocked_by") || bare.endsWith("sub_issues")) return "[]";
      calls.push(path);
      const query = new URLSearchParams(path.split("?")[1]);
      const page = Number(query.get("page"));
      return JSON.stringify(many.slice((page - 1) * 100, page * 100));
    }, createReads(), true, { tracked: () => [] });
    expect(await tracker.assigned("open")).toHaveLength(650);
    expect(calls.filter((call) => call.startsWith("issues?"))).toHaveLength(7);
    calls.length = 0;
    await tracker.list("me/app", "closed", 120);
    expect(calls.filter((call) => call.startsWith("issues?"))).toHaveLength(2);
  });
});
