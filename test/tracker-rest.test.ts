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
