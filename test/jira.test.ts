import { describe, expect, it } from "vitest";
import { adfHash } from "../lib/adf";
import { createReads } from "../lib/gh";
import {
  FULL_READ_MS, JiraError, JiraRateLimited, NOT_SET_UP, createJiraClient, jiraTracker, normaliseSite,
} from "../lib/jira";

const SITE = "https://acme.atlassian.net";
const TOKEN = "s3cret-token";

interface Fake {
  key: string;
  summary?: string;
  category?: "new" | "indeterminate" | "done";
  resolution?: string | null;
  labels?: string[];
  created?: string;
  resolved?: string | null;
  reporter?: string | null;
  parent?: string;
  subtasks?: string[];
  blockedBy?: Array<{ key: string; category: string }>;
  description?: unknown;
  property?: unknown;
  changelog?: Array<{ created: string; items: object[] }>;
}

const raw = (f: Fake) => ({
  key: f.key,
  fields: {
    summary: f.summary ?? `Issue ${f.key}`,
    status: { name: f.category === "done" ? "Done" : "To Do", statusCategory: { key: f.category ?? "new" } },
    resolution: f.resolution ? { name: f.resolution } : null,
    resolutiondate: f.resolved ?? null,
    labels: f.labels ?? [],
    created: f.created ?? "2026-01-01T10:00:00.000+0200",
    creator: { displayName: "Creator" },
    reporter: f.reporter === null ? null : { displayName: f.reporter ?? "Ann" },
    parent: f.parent ? { key: f.parent } : undefined,
    subtasks: (f.subtasks ?? []).map((key) => ({ key })),
    issuelinks: (f.blockedBy ?? []).map(({ key, category }) => ({
      type: { name: "Blocks" }, inwardIssue: { key, fields: { status: { statusCategory: { key: category } } } },
    })),
  },
});

function fakeJira(issues: Fake[]) {
  const requests: Array<{ method: string; url: URL; headers: Headers; body: any }> = [];
  const searches: string[] = [];
  let pageSize = 100;
  let rateLimits: Response[] = [];
  const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    requests.push({ method: init.method!, url, headers: new Headers(init.headers), body });
    const limited = rateLimits.shift();
    if (limited) return limited;
    const path = url.pathname.replace("/rest/api/3", "");
    const issue = (key: string) => issues.find((candidate) => candidate.key === key);
    if (path === "/search/jql") {
      const jql: string = body.jql;
      searches.push(jql);
      let found = issues;
      if (/statusCategory != Done/.test(jql)) found = found.filter((i) => i.category !== "done");
      else if (/statusCategory = Done/.test(jql)) {
        found = found.filter((i) => i.category === "done").sort((a, b) => (b.resolved ?? "").localeCompare(a.resolved ?? ""));
      }
      else if (/updated >=/.test(jql)) found = found.filter((i) => i.labels?.includes("touched"));
      else if (/key in \(/.test(jql)) {
        const keys = [...jql.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        found = found.filter((i) => keys.includes(i.key));
      }
      const from = Number(body.nextPageToken ?? 0);
      const size = Math.min(body.maxResults, pageSize);
      const page = found.slice(from, from + size);
      const last = from + size >= found.length;
      return respond({ issues: page.map(raw), isLast: last, ...(last ? {} : { nextPageToken: String(from + size) }) });
    }
    if (path === "/myself") return respond({ displayName: "Ann" });
    if (path === "/status") return respond([
      { id: "1", name: "To Do", statusCategory: { key: "new" } }, { id: "2", name: "Done", statusCategory: { key: "done" } },
      { id: "3", name: "In Progress", statusCategory: { key: "indeterminate" } },
    ]);
    const match = /^\/issue\/([^/]+)(\/.*)?$/.exec(path);
    if (match) {
      const found = issue(match[1]!);
      if (!found) return respond({}, 404);
      if (match[2] === "/changelog") {
        const all = found.changelog ?? [];
        const from = Number(url.searchParams.get("startAt"));
        return respond({ values: all.slice(from, from + 100), total: all.length });
      }
      if (match[2] === "/properties/thruline.description") {
        return found.property === undefined ? respond({}, 404) : respond({ key: "thruline.description", value: found.property });
      }
      if (url.searchParams.get("fields") === "description") return respond({ fields: { description: found.description ?? null } });
      return respond(raw(found));
    }
    return respond({}, 404);
  }) as unknown as typeof fetch;
  return {
    fetchImpl, requests, searches, issues,
    pageSize: (n: number) => { pageSize = n; },
    limit: (...responses: Response[]) => { rateLimits = responses; },
  };
}

function setup(issues: Fake[], config: { site: string; email: string; token: string } | null = { site: SITE, email: "a@b.c", token: TOKEN }) {
  const fake = fakeJira(issues);
  const sleeps: number[] = [];
  const client = createJiraClient(() => config, fake.fetchImpl, async (ms) => { sleeps.push(ms); });
  let time = Date.parse("2026-06-01T12:00:00Z");
  const reads = createReads();
  const tracker = jiraTracker(client, () => "PROJ", reads, () => time);
  return { fake, tracker, client, sleeps, advance: (ms: number) => { time += ms; }, reads };
}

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

  it("says Jira is not set up", async () => {
    const { client } = setup([], null);
    await expect(client.request("GET", "/myself")).rejects.toThrow(NOT_SET_UP);
  });

  it("waits for Retry-After and retries, then gives up", async () => {
    const { client, fake, sleeps } = setup([]);
    fake.limit(new Response("", { status: 429, headers: { "Retry-After": "7" } }), new Response("", { status: 503, headers: { "Retry-After": "2" } }));
    await expect(client.request("GET", "/myself")).resolves.toEqual({ displayName: "Ann" });
    expect(sleeps).toEqual([7000, 2000]);

    const again = setup([]);
    again.fake.limit(...Array.from({ length: 4 }, () => new Response("", { status: 429, headers: { "Retry-After": "99" } })));
    const failed = await again.client.request("GET", "/myself").catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(JiraRateLimited);
    expect((failed as JiraRateLimited).waitSeconds).toBe(30);
    expect(again.sleeps).toEqual([30_000, 30_000, 30_000]);
  });

  it("never puts the token or the header in an error", async () => {
    for (const status of [401, 403, 404, 500]) {
      const failing = createJiraClient(() => ({ site: SITE, email: "a@b.c", token: TOKEN }), async () => new Response("", { status }));
      const error = await failing.request("GET", "/myself").catch((e: unknown) => e as JiraError);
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
      closeReason: null, stage: "review", onBoard: true, aside: false, abandoned: false, size: "M", parent: null,
      waitsOn: [], subIssues: [],
    });
    expect(open.find((i) => i.id === "PROJ-6")).toMatchObject({ aside: true, stage: null, onBoard: true });
    expect(open.find((i) => i.id === "PROJ-7")).toMatchObject({ onBoard: false, stage: null });

    const closed = await tracker.list("me/app", "closed", 50);
    expect(closed.map((i) => [i.id, i.closeReason, i.stage, i.abandoned, i.open])).toEqual([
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
        { name: "OTHER-9", url: `${SITE}/browse/OTHER-9`, local: false },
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

  it("views one issue and refuses another project's", async () => {
    const { tracker } = setup([{ key: "PROJ-1", labels: ["thruline:ready"], subtasks: ["PROJ-2"] }, { key: "PROJ-2", parent: "PROJ-1", category: "done", resolution: "Won't Fix" }]);
    const issue = await tracker.view("me/app", "PROJ-1");
    expect(issue.subIssues.map((s) => [s.id, s.state])).toEqual([["PROJ-2", "dropped"]]);
    await expect(tracker.view("me/app", "OTHER-1")).rejects.toThrow("OTHER-1 is not in the Jira project PROJ.");
    await expect(tracker.view("me/app", "PROJ-99")).rejects.toThrow("PROJ-99 was not found");
  });

  it("has no projects, and cannot write yet", async () => {
    const { tracker } = setup([]);
    expect(await tracker.projects("me/app", 10)).toEqual({ byIssue: {}, error: null });
    await expect(tracker.setStage("me/app", "PROJ-1", "ready")).rejects.toThrow("Thruline cannot change Jira issues yet");
    await expect(tracker.create("me/app", "t", "b", null)).rejects.toThrow("Thruline cannot change Jira issues yet");
  });

  it("is an error for a repository with no Jira project", async () => {
    const client = createJiraClient(() => ({ site: SITE, email: "e", token: "t" }), fakeJira([]).fetchImpl);
    const tracker = jiraTracker(client, () => null, createReads());
    await expect(tracker.list("me/app", "open", 5)).rejects.toThrow("not bound to a Jira project");
  });
});

describe("polling", () => {
  it("reads in full once, then only what was updated, and merges a status flip", async () => {
    const { tracker, fake, advance } = setup([{ key: "PROJ-1" }, { key: "PROJ-2" }]);
    expect((await tracker.list("me/app", "open", 50)).map((i) => i.id)).toEqual(["PROJ-2", "PROJ-1"]);
    expect(fake.searches).toEqual(["project = PROJ AND statusCategory != Done ORDER BY created DESC"]);

    fake.issues[0] = { key: "PROJ-1", category: "done", resolution: "Done", resolved: "2026-06-01T12:01:00.000+0000", labels: ["touched"] };
    advance(15_000);
    const open = await tracker.list("me/app", "open", 50);
    expect(open.map((i) => i.id)).toEqual(["PROJ-2"]);
    expect(fake.searches.slice(1)).toEqual(["project = PROJ AND updated >= -3m"]);
    advance(15_000);
    expect(fake.searches).toHaveLength(2);
    expect((await tracker.list("me/app", "closed", 10)).map((i) => i.id)).toEqual(["PROJ-1"]);
    // Asking for closed issues the first time reads them in full.
    expect(fake.searches[2]).toBe("project = PROJ AND statusCategory != Done ORDER BY created DESC");
    expect(fake.searches[3]).toBe("project = PROJ AND statusCategory = Done ORDER BY resolutiondate DESC");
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
    expect(fake.searches.at(-1)).toBe("project = PROJ AND updated >= -4m");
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
