import { describe, expect, it } from "vitest";
import { adfHash } from "../lib/adf";
import {
  FULL_READ_MS, JiraError, JiraRateLimited, NOT_SET_UP, createJiraClient, normaliseSite, type JiraScope,
} from "../lib/jira";
import { SITE, TOKEN, setup } from "./fake-jira";

describe("normaliseSite", () => {
  it("keeps https origins only", () => {
    expect(normaliseSite(" https://Acme.Atlassian.net/jira/x?y=1 ")).toBe("https://acme.atlassian.net");
    expect(normaliseSite("http://acme.atlassian.net")).toBeNull();
    expect(normaliseSite("acme")).toBeNull();
    expect(normaliseSite("")).toBeNull();
  });
});

describe("the Jira client", () => {
  it("sends Basic auth and JSON to the REST API of the site", async () => {
    const { client, fake } = setup([]);
    await client.request("POST", "/search/jql", { body: { jql: "x" }, query: { a: "b c" } });
    const [request] = fake.requests;
    expect(request!.url.href).toBe(`${SITE}/rest/api/3/search/jql?a=b+c`);
    expect(request!.headers.get("Authorization")).toBe(`Basic ${Buffer.from(`a@b.c:${TOKEN}`).toString("base64")}`);
    expect(request!.headers.get("Content-Type")).toBe("application/json");
  });

  it("sends every request to the API gateway when a cloud ID is set", async () => {
    const { client, fake } = setup([], { site: SITE, email: "a@b.c", token: TOKEN, cloudId: "abc-123" });
    await client.request("GET", "/status");
    expect(fake.requests[0]!.url.href).toBe("https://api.atlassian.com/ex/jira/abc-123/rest/api/3/status");
  });

  it("says Jira is not set up", async () => {
    const { client } = setup([], null);
    await expect(client.request("GET", "/status")).rejects.toThrow(NOT_SET_UP);
  });

  it("waits for Retry-After and retries, then gives up", async () => {
    const { client, fake, sleeps } = setup([]);
    fake.limit(new Response("", { status: 429, headers: { "Retry-After": "7" } }), new Response("", { status: 503, headers: { "Retry-After": "2" } }));
    await expect(client.request("GET", "/status")).resolves.toHaveLength(3);
    expect(sleeps).toEqual([7000, 2000]);

    const again = setup([]);
    again.fake.limit(...Array.from({ length: 4 }, () => new Response("", { status: 429, headers: { "Retry-After": "99" } })));
    const failed = await again.client.request("GET", "/status").catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(JiraRateLimited);
    expect((failed as JiraRateLimited).waitSeconds).toBe(30);
    expect(again.sleeps).toEqual([30_000, 30_000, 30_000]);
  });

  it("never puts the token or the header in an error", async () => {
    for (const status of [401, 403, 404, 500]) {
      const failing = createJiraClient(() => ({ site: SITE, email: "a@b.c", token: TOKEN }), async () => new Response("", { status }));
      const error = await failing.request("GET", "/status").catch((e: unknown) => e as JiraError);
      expect(error).toBeInstanceOf(JiraError);
      expect((error as JiraError).status).toBe(status);
      expect(String((error as Error).message + (error as Error).stack)).not.toMatch(new RegExp(`${TOKEN}|Basic|Authorization`));
    }
    const network = createJiraClient(() => ({ site: SITE, email: "a@b.c", token: TOKEN }), async () => {
      throw new Error(`boom ${TOKEN}`);
    });
    const error = await network.request("GET", "/x").catch((e: unknown) => e as JiraError);
    expect((error as Error).message).toBe("Jira: could not reach acme.atlassian.net");
  });
});

describe("reading issues", () => {
  const dated = "2026-03-01T10:00:00.000+0100";

  it("maps open and closed issues", async () => {
    const { tracker } = setup([
      { key: "PROJ-1", category: "indeterminate", labels: ["thruline:review", "size:M"], created: "2026-01-02T10:00:00.000+0000" },
      { key: "PROJ-2", category: "done", resolution: "Done", resolved: dated, labels: ["thruline:building"], reporter: null },
      { key: "PROJ-3", category: "done", resolution: "Won't Do", resolved: dated, labels: ["thruline:aside"] },
      { key: "PROJ-4", category: "done", resolution: "Duplicate", resolved: dated },
      { key: "PROJ-5", category: "done", resolution: null, resolved: dated },
      { key: "PROJ-6", labels: ["thruline:aside"] },
      { key: "PROJ-7" },
    ]);
    const open = await tracker.list("me/app", "open", 50);
    expect(open.map((i) => i.id)).toEqual(["PROJ-1", "PROJ-7", "PROJ-6"]);
    expect(open.find((i) => i.id === "PROJ-1")).toMatchObject({
      url: `${SITE}/browse/PROJ-1`, author: "Ann", createdAt: "2026-01-02T10:00:00.000Z", closedAt: null, open: true,
      closeReason: null, seed: { stage: "review", onBoard: true, aside: false, abandoned: false }, size: "M",
      parent: null, waitsOn: [], subIssues: [],
    });
    expect(open.find((i) => i.id === "PROJ-6")).toMatchObject({ seed: { aside: true, stage: null, onBoard: true } });
    expect(open.find((i) => i.id === "PROJ-7")).toMatchObject({ seed: { onBoard: false, stage: null } });

    const closed = await tracker.list("me/app", "closed", 50);
    expect(closed.map((i) => [i.id, i.closeReason, i.seed.stage, i.seed.abandoned, i.open])).toEqual([
      ["PROJ-5", "completed", null, false, false],
      ["PROJ-4", "duplicate", null, false, false],
      ["PROJ-3", "not_planned", null, true, false],
      ["PROJ-2", "completed", "done", false, false],
    ]);
    expect(closed.find((i) => i.id === "PROJ-2")).toMatchObject({ author: "Creator", closedAt: "2026-03-01T09:00:00.000Z" });
  });

  it("limits the newest closed issues", async () => {
    const { tracker } = setup([
      { key: "PROJ-1", category: "done", resolved: "2026-01-01T00:00:00.000+0000" },
      { key: "PROJ-2", category: "done", resolved: "2026-02-01T00:00:00.000+0000" },
      { key: "PROJ-3", category: "done", resolved: "2026-03-01T00:00:00.000+0000" },
    ]);
    expect((await tracker.list("me/app", "closed", 2)).map((i) => i.id)).toEqual(["PROJ-3", "PROJ-2"]);
  });

  it("follows pages of results", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }, { key: "PROJ-2" }, { key: "PROJ-3" }]);
    fake.pageSize(2);
    expect(await tracker.list("me/app", "open", 50)).toHaveLength(3);
    expect(fake.requests.filter((r) => r.url.pathname.endsWith("/search/jql")).map((r) => r.body.nextPageToken)).toEqual([undefined, "2"]);
  });

  it("reads blockers that are not done, as links", async () => {
    const { tracker } = setup([
      { key: "PROJ-1", blockedBy: [{ key: "PROJ-3", category: "new" }, { key: "PROJ-4", category: "done" }, { key: "OTHER-9", category: "indeterminate" }] },
    ]);
    const [issue] = await tracker.list("me/app", "open", 10);
    expect(issue!.waitsOn).toEqual(["PROJ-3", "OTHER-9"]);
    expect(tracker.blocked("me/app", issue!.waitsOn)).toEqual({
      by: [
        { name: "PROJ-3", url: `${SITE}/browse/PROJ-3`, local: true },
        { name: "OTHER-9", url: `${SITE}/browse/OTHER-9`, local: true },
      ],
      unread: false,
    });
    expect(tracker.blocked("me/app", [])).toBeNull();
  });

  it("reads a parent only when it is on the board, and sub-tasks including closed ones missing from the listing", async () => {
    const { tracker, fake } = setup([
      { key: "PROJ-1", labels: ["thruline:ready"], subtasks: ["PROJ-2", "PROJ-3"] },
      { key: "PROJ-2", parent: "PROJ-1", labels: ["size:S"], blockedBy: [{ key: "PROJ-3", category: "done" }] },
      { key: "PROJ-3", parent: "PROJ-1", category: "done", resolution: "Done", resolved: "2025-01-01T00:00:00.000+0000", labels: ["size:L"] },
      { key: "PROJ-8", parent: "PROJ-9" },
      { key: "PROJ-9", labels: [], subtasks: ["PROJ-8"], category: "done", resolved: "2020-01-01T00:00:00.000+0000" },
      { key: "PROJ-10", parent: "PROJ-11" },
      { key: "PROJ-11", labels: ["thruline:talking"], category: "done", resolved: "2020-01-01T00:00:00.000+0000", subtasks: ["PROJ-10"] },
    ]);
    const open = await tracker.list("me/app", "open", 50);
    const parent = open.find((i) => i.id === "PROJ-1")!;
    expect(parent.subIssues).toEqual([
      { id: "PROJ-2", title: "Issue PROJ-2", url: `${SITE}/browse/PROJ-2`, state: "open", local: true, waitsOn: [], size: "S" },
      { id: "PROJ-3", title: "Issue PROJ-3", url: `${SITE}/browse/PROJ-3`, state: "completed", local: true, waitsOn: [], size: "L" },
    ]);
    expect(open.find((i) => i.id === "PROJ-2")!.parent).toBe("PROJ-1");
    expect(open.find((i) => i.id === "PROJ-8")!.parent).toBeNull();
    expect(open.find((i) => i.id === "PROJ-10")!.parent).toBe("PROJ-11");
    // The closed sub-tasks and parents were fetched by key.
    expect(fake.searches.some((jql) => /key in \(.*"PROJ-3"/.test(jql) || /key in \(.*"PROJ-9"/.test(jql))).toBe(true);
  });

  it("views one issue", async () => {
    const { tracker } = setup([{ key: "PROJ-1", labels: ["thruline:ready"], subtasks: ["PROJ-2"] }, { key: "PROJ-2", parent: "PROJ-1", category: "done", resolution: "Won't Fix" }]);
    const issue = await tracker.view("me/app", "PROJ-1");
    expect(issue.subIssues.map((s) => [s.id, s.state])).toEqual([["PROJ-2", "dropped"]]);
    await expect(tracker.view("me/app", "PROJ-99")).rejects.toThrow("PROJ-99 was not found");
  });

  it("has no projects when there are no issues", async () => {
    const { tracker } = setup([]);
    expect(await tracker.projects("me/app", 10)).toEqual({ byIssue: {}, error: null });
  });

  it("puts an issue under its epic as a one-element chain, whether or not the epic is on the board", async () => {
    const { tracker } = setup([
      { key: "PROJ-1", epic: { key: "PROJ-90", summary: "Checkout" } },
      { key: "PROJ-2", epic: { key: "PROJ-91", summary: "Search" }, labels: ["thruline:ready"] },
      { key: "PROJ-3" },
    ]);
    expect(await tracker.projects("me/app", 10)).toEqual({
      byIssue: {
        "PROJ-1": [[{ id: "PROJ-90", title: "Checkout", kind: "jira-epic" }]],
        "PROJ-2": [[{ id: "PROJ-91", title: "Search", kind: "jira-epic" }]],
      },
      error: null,
    });
  });

  it("leaves a sub-task of an epic's child, and a closed issue, with no chain", async () => {
    const { tracker } = setup([
      { key: "PROJ-1", epic: { key: "PROJ-90", summary: "Checkout" }, subtasks: ["PROJ-2"] },
      { key: "PROJ-2", parent: "PROJ-1" },
      { key: "PROJ-4", epic: { key: "PROJ-90", summary: "Checkout" }, category: "done" },
    ]);
    const { byIssue } = await tracker.projects("me/app", 10);
    expect(Object.keys(byIssue)).toEqual(["PROJ-1"]);
  });
});

describe("polling", () => {
  it("reads in full once, then only what was updated, and merges a status flip", async () => {
    const { tracker, fake, advance } = setup([{ key: "PROJ-1" }, { key: "PROJ-2" }]);
    expect((await tracker.list("me/app", "open", 50)).map((i) => i.id)).toEqual(["PROJ-2", "PROJ-1"]);
    expect(fake.searches).toEqual(["assignee = currentUser() AND statusCategory != Done ORDER BY created DESC"]);

    fake.issues[0] = { key: "PROJ-1", category: "done", resolution: "Done", resolved: "2026-06-01T12:01:00.000+0000", labels: ["touched"] };
    advance(15_000);
    const open = await tracker.list("me/app", "open", 50);
    expect(open.map((i) => i.id)).toEqual(["PROJ-2"]);
    expect(fake.searches.slice(1)).toEqual(["assignee = currentUser() AND updated >= -3m"]);
    advance(15_000);
    expect(fake.searches).toHaveLength(2);
    expect((await tracker.list("me/app", "closed", 10)).map((i) => i.id)).toEqual(["PROJ-1"]);
    // Asking for closed issues the first time reads them in full.
    expect(fake.searches[2]).toBe("assignee = currentUser() AND statusCategory != Done ORDER BY created DESC");
    expect(fake.searches[3]).toBe("assignee = currentUser() AND statusCategory = Done ORDER BY resolutiondate DESC");
  });

  it("reads in full again after ten minutes and after a refresh", async () => {
    const { tracker, fake, advance } = setup([{ key: "PROJ-1" }]);
    await tracker.list("me/app", "open", 50);
    advance(FULL_READ_MS - 1000);
    await tracker.list("me/app", "open", 50);
    expect(fake.searches.at(-1)).toMatch(/updated >= -/);
    advance(2000);
    await tracker.list("me/app", "open", 50);
    expect(fake.searches.at(-1)).toMatch(/statusCategory != Done/);
    tracker.refresh("me/app");
    await tracker.list("me/app", "open", 50);
    expect(fake.searches.at(-1)).toMatch(/statusCategory != Done/);
    expect(fake.searches).toHaveLength(4);
  });

  it("shares a read that is in flight", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    await Promise.all([tracker.list("me/app", "open", 50), tracker.list("me/app", "open", 50)]);
    expect(fake.searches).toHaveLength(1);
  });

  it("keeps the previous issues and does not advance when a read fails", async () => {
    const { tracker, fake, advance } = setup([{ key: "PROJ-1" }]);
    await tracker.list("me/app", "open", 50);
    advance(120_000);
    fake.limit(...Array.from({ length: 4 }, () => new Response("", { status: 429 })));
    await expect(tracker.list("me/app", "open", 50)).rejects.toBeInstanceOf(JiraRateLimited);
    expect((await tracker.list("me/app", "open", 50)).map((i) => i.id)).toEqual(["PROJ-1"]);
    // Four minutes since the last good read: two plus the two of overlap.
    expect(fake.searches.at(-1)).toBe("assignee = currentUser() AND updated >= -4m");
  });

  it("does not leak the token through a failed read", async () => {
    const { tracker, fake } = setup([]);
    fake.limit(new Response("", { status: 401 }));
    const error = await tracker.list("me/app", "open", 5).catch((e: Error) => e);
    expect((error as Error).message).toBe("Jira: Jira rejected the email or API token");
  });
});

describe("a description", () => {
  const adf = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }] };

  it("is converted from ADF, and empty when there is none", async () => {
    const { tracker } = setup([{ key: "PROJ-1", description: adf }, { key: "PROJ-2" }]);
    expect(await tracker.body("me/app", "PROJ-1")).toBe("Hello");
    expect(await tracker.body("me/app", "PROJ-2")).toBe("");
  });

  it("is the stored markdown while the ADF still matches its hash", async () => {
    const stored = { markdown: "# Written by Thruline\n\nHello", adfHash: adfHash(adf) };
    const { tracker } = setup([{ key: "PROJ-1", description: adf, property: stored }]);
    expect(await tracker.body("me/app", "PROJ-1")).toBe(stored.markdown);
    const edited = setup([{ key: "PROJ-1", description: { ...adf, content: [] }, property: stored }]);
    expect(await edited.tracker.body("me/app", "PROJ-1")).toBe("");
    const other = setup([{ key: "PROJ-1", description: adf, property: { markdown: "x", adfHash: "other" } }]);
    expect(await other.tracker.body("me/app", "PROJ-1")).toBe("Hello");
  });
});

describe("history", () => {
  it("reads labels and status category changes from the changelog", async () => {
    const at = (n: number) => `2026-01-0${n}T10:00:00.000+0000`;
    const { tracker } = setup([{
      key: "PROJ-1",
      changelog: [
        { created: at(1), items: [{ field: "labels", fromString: "", toString: "thruline:talking size:S" }] },
        { created: at(2), items: [{ field: "labels", fromString: "thruline:talking size:S", toString: "thruline:ready size:S" }] },
        { created: at(3), items: [{ field: "labels", fromString: "thruline:ready", toString: "thruline:aside other" }] },
        { created: at(4), items: [{ field: "status", from: "1", to: "3", fromString: "To Do", toString: "In Progress" }] },
        { created: at(5), items: [{ field: "status", from: "3", to: "2", fromString: "In Progress", toString: "Done" }] },
        { created: at(6), items: [{ field: "status", from: "2", to: "1", fromString: "Done", toString: "To Do" }, { field: "summary" }] },
      ],
    }]);
    const ms = (n: number) => Date.parse(at(n));
    expect(await tracker.history("me/app", "PROJ-1")).toEqual([
      { kind: "added", stage: "talking", at: ms(1) },
      { kind: "removed", stage: "talking", at: ms(2) },
      { kind: "added", stage: "ready", at: ms(2) },
      { kind: "removed", stage: "ready", at: ms(3) },
      { kind: "added", stage: null, at: ms(3) },
      { kind: "closed", at: ms(5) },
      { kind: "reopened", at: ms(6) },
    ]);
  });

  it("reads status categories once an hour", async () => {
    const { tracker, fake, advance } = setup([{ key: "PROJ-1", changelog: [{ created: "2026-01-01T00:00:00.000+0000", items: [{ field: "status", from: "1", to: "2" }] }] }]);
    await tracker.history("me/app", "PROJ-1");
    await tracker.history("me/app", "PROJ-1");
    const statuses = () => fake.requests.filter((r) => r.url.pathname.endsWith("/status")).length;
    expect(statuses()).toBe(1);
    advance(61 * 60_000);
    await tracker.history("me/app", "PROJ-1");
    expect(statuses()).toBe(2);
  });
});

describe("scope", () => {
  const mine = (tracked: string[] = [], extra = ""): JiraScope => ({ extra: () => extra, tracked: () => tracked });
  const issues = () => [{ key: "PROJ-1" }, { key: "PROJ-2", mine: false }, { key: "PROJ-3", mine: false }];

  it("reads only the user's issues, and a tracked unassigned one too", async () => {
    const { tracker, fake } = setup(issues(), undefined, mine(["PROJ-3"]));
    expect((await tracker.list("me/app", "open", 50)).map((i) => i.id)).toEqual(["PROJ-3", "PROJ-1"]);
    expect(fake.searches[0]).toBe("assignee = currentUser() AND statusCategory != Done ORDER BY created DESC");
    expect(fake.searches[1]).toBe('key in ("PROJ-3")');
  });

  it("keeps a tracked issue fresh and finds a newly tracked one on the incremental read", async () => {
    const tracked = ["PROJ-3"];
    const { tracker, fake, advance } = setup(issues(), undefined, { tracked: () => tracked });
    await tracker.list("me/app", "open", 50);
    fake.issues[2] = { key: "PROJ-3", mine: false, category: "done", resolution: "Done", resolved: "2026-06-01T12:01:00.000+0000", touched: true };
    tracked.push("PROJ-2");
    advance(15_000);
    expect((await tracker.list("me/app", "open", 50)).map((i) => i.id)).toEqual(["PROJ-2", "PROJ-1"]);
    expect(fake.searches.slice(-3)).toEqual([
      "assignee = currentUser() AND updated >= -3m",
      'key in ("PROJ-3") AND updated >= -3m',
      'key in ("PROJ-2")',
    ]);
  });

  it("ANDs in the extra JQL before the ordering", async () => {
    const { tracker, fake } = setup(issues(), undefined, mine([], "sprint in openSprints()"));
    await tracker.list("me/app", "open", 50);
    expect(fake.searches[0]).toBe(
      "assignee = currentUser() AND (sprint in openSprints()) AND statusCategory != Done ORDER BY created DESC",
    );
  });

  it("keeps a tracked issue in a full list", async () => {
    const { tracker } = setup([{ key: "PROJ-1" }, { key: "PROJ-2" }, { key: "PROJ-3", mine: false }], undefined, mine(["PROJ-3"]));
    expect((await tracker.list("me/app", "open", 2)).map((i) => i.id)).toEqual(["PROJ-3", "PROJ-2"]);
  });
});

describe("a site-wide read with no project binding", () => {
  const scope = (repos: Record<string, string | null>, tracked: string[] = []): JiraScope => ({
    tracked: () => tracked, repoOf: (key) => repos[key] ?? null,
  });

  it("reads the issues of any project assigned to the user, with no project clause", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }, { key: "ACME-2" }, { key: "OTHER-3", mine: false }], undefined, scope({ "PROJ-1": "me/app", "ACME-2": "me/app" }));
    expect((await tracker.list("me/app", "open", 50)).map((i) => i.id).sort()).toEqual(["ACME-2", "PROJ-1"]);
    expect(fake.searches[0]).toBe("assignee = currentUser() AND statusCategory != Done ORDER BY created DESC");
    expect(fake.searches.some((jql) => jql.includes("project ="))).toBe(false);
  });

  it("gives each repository the issues given to it, and the rest are unplaced", async () => {
    const { tracker } = setup(
      [{ key: "PROJ-1" }, { key: "PROJ-2" }, { key: "ACME-3" }],
      undefined, scope({ "PROJ-1": "me/app", "PROJ-2": "me/site" }),
    );
    expect((await tracker.list("me/app", "open", 50)).map((i) => i.id)).toEqual(["PROJ-1"]);
    expect((await tracker.list("ME/SITE", "open", 50)).map((i) => i.id)).toEqual(["PROJ-2"]);
    expect((await tracker.unplaced("open", 50)).map((i) => i.id)).toEqual(["ACME-3"]);
  });

  it("reads tracked keys of any project besides, by key", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }, { key: "ACME-2", mine: false }], undefined, scope({ "PROJ-1": "me/app", "ACME-2": "me/app" }, ["ACME-2"]));
    expect((await tracker.list("me/app", "open", 50)).map((i) => i.id).sort()).toEqual(["ACME-2", "PROJ-1"]);
    expect(fake.searches).toContain('key in ("ACME-2")');
  });

  it("creates in the default project of Sources, and says to choose one when there is none", async () => {
    const { tracker } = setup([], undefined, { tracked: () => [], newProject: () => "ACME" });
    expect(await tracker.create("me/app", "New", "", null)).toMatch(/^ACME-/);
    const none = setup([], undefined, { tracked: () => [], newProject: () => null });
    await expect(none.tracker.create("me/app", "New", "", null)).rejects.toThrow("Choose a Jira project for new issues in Sources");
  });

  it("makes a sub-task in the project of its parent", async () => {
    const { tracker, fake } = setup([{ key: "ACME-1" }], undefined, { tracked: () => [], newProject: () => "PROJ" });
    const made = await tracker.createSubtask("me/app", "ACME-1", "Part", "");
    expect(made).toMatch(/^ACME-/);
    expect(fake.issues.find((i) => i.key === made)).toMatchObject({ parent: "ACME-1" });
  });
});
