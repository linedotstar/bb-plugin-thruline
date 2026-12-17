// The stored responses, and the checks and reviews that only the real `gh` reads.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubCodeHost } from "../lib/codehost";
import { restPull, restPulls, graphql, type FakeRestPull } from "./graphql";
import { MIGRATIONS } from "../lib/flow";
import { createReads } from "../lib/gh";
import { SNAPSHOTS_MIGRATION, SOURCE_SNAPSHOTS_MIGRATION, conditionalReads, createStore } from "../lib/store";

const RESPONSES = MIGRATIONS.find((migration) => migration.includes("CREATE TABLE responses"))!;

/** `gh api -i` for one path whose body and ETag the test sets. */
function github() {
  const server = { etag: 'W/"1"', body: '["one"]', calls: [] as string[][] };
  const run = async (args: string[]) => {
    server.calls.push(args);
    if (args.includes(`If-None-Match: ${server.etag}`)) {
      throw Object.assign(new Error("GitHub: gh: HTTP 304"), { stdout: "HTTP/2.0 304 Not Modified\r\n\r\n" });
    }
    return `HTTP/2.0 200 OK\nContent-Type: application/json\r\nEtag: ${server.etag}\r\n\r\n${server.body}`;
  };
  const { bb } = createFakePluginHost({ pluginId: "thruline" });
  const db = bb.storage.database();
  bb.storage.migrate(db, [RESPONSES]);
  return { server, read: conditionalReads(run, db) };
}

describe("stored responses", () => {
  it("answers a 304 with the stored body, and replaces it on a 200", async () => {
    const { server, read } = github();
    const path = ["api", "repos/me/app/issues"];
    expect(await read(path)).toBe('["one"]');
    expect(await read(path)).toBe('["one"]');
    expect(server.calls[1]).toEqual(["api", "-i", "repos/me/app/issues", "-H", 'If-None-Match: W/"1"']);
    Object.assign(server, { etag: 'W/"2"', body: '["two"]' });
    expect(await read(path)).toBe('["two"]');
    expect(await read(path)).toBe('["two"]');
  });

  it("leaves writes and GraphQL as they are", async () => {
    const { server, read } = github();
    for (const args of [["api", "graphql", "-f", "query={}"], ["issue", "close", "1"]]) {
      await read(args);
      expect(server.calls.at(-1)).toEqual(args);
    }
  });

  it("passes on other errors", async () => {
    const { bb } = createFakePluginHost({ pluginId: "thruline" });
    const db = bb.storage.database();
    bb.storage.migrate(db, [RESPONSES]);
    const read = conditionalReads(async () => { throw new Error("GitHub: Not Found (HTTP 404)"); }, db);
    await expect(read(["api", "repos/me/app/issues/9"])).rejects.toThrow("404");
  });
});

const rest = (number: number, patch: object = {}) => ({ ...restPull(number), ...patch }) as FakeRestPull;

/** What GraphQL says about a pull request unless a test says otherwise: passed and mergeable. */
const node = (number: number, checks: string | null = "SUCCESS", reviews: string[] = [], patch: object = {}) => ({
  headRefOid: `head${number}`,
  mergeable: "MERGEABLE",
  commits: { nodes: [{ commit: { statusCheckRollup: checks ? { state: checks } : null } }] },
  latestOpinionatedReviews: { nodes: reviews.map((state) => ({ state })) },
  ...patch,
});

/** The pull requests each query names. */
const asked = (query: string) => [...query.matchAll(/pullRequest\(number: (\d+)\)/g)].map(([, n]) => Number(n));

/** The REST reads and the GraphQL queries, about what a test sets. */
function repository(count: number, units: number[] = []) {
  const server = {
    pulls: Array.from({ length: count }, (_, i) => rest(i + 1)),
    tip: "tip1",
    answer: ((number) => node(number)) as (number: number, query: string) => object | null,
    /** The queries about pull requests by number, the lookups by branch and the REST reads of the list. */
    queries: [] as string[],
    lookups: [] as string[],
    listed: [] as string[],
    units: new Set(units.map(String)),
  };
  const newCodeHost = () => githubCodeHost(async (args) => {
    if (args[1] === "graphql") {
      const query = args[3]!;
      if (query.includes("headRefName:")) {
        server.lookups.push(query);
        return graphql(args, [], new Map(), server.pulls);
      }
      server.queries.push(query);
      return JSON.stringify({ data: { repository: Object.fromEntries(
        asked(query).map((number) => [`p${number}`, server.answer(number, query)]),
      ) } });
    }
    if (args[1] === "repos/me/app/commits?per_page=1") return JSON.stringify([{ sha: server.tip }]);
    server.listed.push(args[1]!);
    return restPulls(args[1]!, server.pulls);
  }, createReads(), () => server.units);
  const codeHost = newCodeHost();
  /** The issues asked about: those of every pull request there is, unless a test says. */
  let ids: string[] | null = null;
  const about = (found: string[] | null) => { ids = found; };
  const issuesOf = () => ids ?? server.pulls.map((pull) => String(pull.number));
  /** What one read asked GraphQL about, query by query. */
  const reads = async (host = codeHost) => {
    server.queries.length = 0;
    server.lookups.length = 0;
    server.listed.length = 0;
    const found = await host.pullRequests("me/app", issuesOf());
    return { found, asked: server.queries.map(asked) };
  };
  return { server, codeHost, reads, about, newCodeHost, issuesOf };
}

describe("checks and reviews", () => {
  it("rolls up check states and requested changes for open pull requests", async () => {
    const states = ["FAILURE", "ERROR", "PENDING", "EXPECTED", "SUCCESS", null];
    const { server, reads } = repository(8);
    server.answer = (number) => {
      if (number === 7) return node(7, "SUCCESS", ["APPROVED", "CHANGES_REQUESTED"]);
      // Pushed to since it was listed.
      if (number === 8) return node(8, "SUCCESS", [], { headRefOid: "pushed-since" });
      return node(number, states[number - 1]!);
    };
    const { found, asked } = await reads();
    expect(asked).toHaveLength(1);
    expect([...found.values()].map((pr) => pr.checks))
      .toEqual(["failing", "failing", "pending", "pending", "ok", "ok", "ok", "pending"]);
    expect([...found.values()].map((pr) => pr.changesRequested))
      .toEqual([false, false, false, false, false, false, true, false]);
  });

  it("reads the checks by name of the open pull requests of units, in batches and every page", async () => {
    const { server, reads } = repository(0, Array.from({ length: 24 }, (_, i) => i + 1));
    server.pulls = [
      ...Array.from({ length: 22 }, (_, i) => rest(i + 1)),
      rest(23, { head: { sha: "head23", repo: { full_name: "other/app" } } }),
      rest(24, { state: "closed", merged_at: "2026-01-01T00:00:00Z" }),
      rest(25),
    ];
    server.answer = (number, query) => {
      const more = number === 1 && !query.includes("after:");
      const contexts = {
        pageInfo: { hasNextPage: more, endCursor: "next" },
        nodes: more
          ? [{ name: "test", detailsUrl: "u1", status: "COMPLETED", conclusion: "FAILURE" }]
          : [{ context: "deploy", targetUrl: null, state: "PENDING" }],
      };
      return {
        ...node(number),
        ...(number === 1 ? { mergeable: "CONFLICTING" } : {}),
        // Pushed to since it was listed.
        ...(number === 2 ? { headRefOid: "newer" } : {}),
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts } } }] },
      };
    };
    const { found, asked } = await reads();

    expect(asked.map((numbers) => numbers.length)).toEqual([20, 5]);
    expect(found.get("1")).toMatchObject({
      mergeable: "conflicting",
      checkRuns: [
        { name: "test", url: "u1", finished: true, failed: true },
        { name: "deploy", url: "", finished: false, failed: false },
      ],
    });
    expect(found.get("2")).toMatchObject({ mergeable: "unknown", checkRuns: null });
    for (const issue of ["23", "24", "25"]) expect(found.get(issue)!.checkRuns).toBeNull();
    // The fork and the one with no unit of work are read for their summaries alone.
    for (const issue of ["23", "25"]) expect(found.get(issue)!.checks).toBe("failing");
  });

  it("reads every page of the reviews, comments and conversations", async () => {
    const { server, reads } = repository(1, [1]);
    server.answer = (_, query) => {
      const first = !query.includes("after:");
      const page = (nodes: object[], more: boolean) => ({ pageInfo: { hasNextPage: more, endCursor: "next" }, nodes });
      const comment = (id: string) => ({ id, body: id, author: { __typename: "User", login: "alice" }, createdAt: "2026-01-01T00:00:00Z" });
      return {
        ...node(1),
        ...(first ? { commits: { nodes: [] }, reviews: page([], false) } : {}),
        comments: page([comment(first ? "c1" : "c2")], first),
        ...(first ? { reviewThreads: page([], false) } : {}),
      };
    };
    const { found } = await reads();

    expect(server.queries).toHaveLength(2);
    // Only what has more to read is asked for again.
    expect(server.queries[1]).toContain('comments(first: 100, after: "next")');
    for (const part of ["commits", "reviews", "reviewThreads", "mergeable"]) {
      expect(server.queries[1]).not.toContain(part);
    }
    expect(found.get("1")!.comments!.map((comment) => comment.id)).toEqual(["c1", "c2"]);
    expect(found.get("1")!.checkRuns).toEqual([]);
  });

  it("asks nothing when no pull request is open", async () => {
    const { server, reads } = repository(0);
    server.pulls = [rest(1, { state: "closed", merged_at: "2026-01-01T00:00:00Z" })];
    expect((await reads()).asked).toEqual([]);
  });
});

describe("when a pull request is read again", () => {
  afterEach(() => vi.useRealTimers());

  /** Three open pull requests, read once. */
  async function read(units: number[] = []) {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    const world = repository(3, units);
    expect((await world.reads()).asked).toEqual([[1, 2, 3]]);
    return world;
  }

  it("asks nothing about an unchanged repository until 5 minutes have passed, and keeps what was read", async () => {
    const { server, reads } = await read();
    server.answer = (number) => node(number, "FAILURE");
    vi.setSystemTime(5 * 60_000 - 1);
    const kept = await reads();
    expect(kept.asked).toEqual([]);
    expect(kept.found.get("1")).toMatchObject({ checks: "ok", mergeable: "clean" });
    vi.setSystemTime(5 * 60_000);
    const read5 = await reads();
    expect(read5.asked).toEqual([[1, 2, 3]]);
    expect(read5.found.get("1")!.checks).toBe("failing");
    expect((await reads()).asked).toEqual([]);
  });

  it("reads those whose head or last change moved, in one query", async () => {
    const { server, reads } = await read();
    server.pulls = [
      rest(1, { updated_at: "2026-01-02T00:00:00Z" }), rest(2, { head: { sha: "new2" } }), rest(3),
    ];
    server.answer = (number) => node(number, "SUCCESS", [], number === 2 ? { headRefOid: "new2" } : {});
    expect((await reads()).asked).toEqual([[1, 2]]);
    expect((await reads()).asked).toEqual([]);
  });

  it("reads all of them when the default branch moved", async () => {
    const { server, reads } = await read();
    server.tip = "tip2";
    expect((await reads()).asked).toEqual([[1, 2, 3]]);
    expect((await reads()).asked).toEqual([]);
  });

  it.each([
    ["checks are pending", { commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] } }],
    ["mergeability is unknown", { mergeable: "UNKNOWN" }],
    ["one check of a unit still runs", {
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: {
        pageInfo: { hasNextPage: false, endCursor: "" },
        nodes: [{ name: "test", status: "IN_PROGRESS", conclusion: null }],
      } } } }] },
    }],
  ])("reads one again while its %s", async (_, patch) => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    const { server, reads } = repository(3, [2]);
    server.answer = (number) => ({ ...node(number), ...(number === 2 ? patch : {}) });
    await reads();
    expect((await reads()).asked).toEqual([[2]]);
    server.answer = (number) => node(number);
    expect((await reads()).asked).toEqual([[2]]);
    expect((await reads()).asked).toEqual([]);
  });

  it("reads all of them when the user refreshes, and after a restart", async () => {
    const { codeHost, reads } = await read();
    codeHost.refresh("me/app");
    expect((await reads()).asked).toEqual([[1, 2, 3]]);
    expect((await reads()).asked).toEqual([]);
    // A restart starts with nothing read.
    expect((await repository(3).reads()).asked).toEqual([[1, 2, 3]]);
  });

  it("reads one whose issue became a unit of work, and then keeps its details", async () => {
    const { server, reads } = await read();
    server.units.add("2");
    server.answer = (number) => ({
      ...node(number),
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: {
        pageInfo: { hasNextPage: false, endCursor: "" }, nodes: [],
      } } } }] },
    });
    expect((await reads()).asked).toEqual([[2]]);
    const kept = await reads();
    expect(kept.asked).toEqual([]);
    expect(kept.found.get("2")).toMatchObject({ checkRuns: [], comments: [] });
  });

  it("asks again after a query that failed", async () => {
    const { server, reads } = await read();
    server.tip = "tip2";
    server.answer = () => { throw new Error("GitHub: rate limited"); };
    await expect(reads()).rejects.toThrow("rate limited");
    server.answer = (number) => node(number);
    expect((await reads()).asked).toEqual([[1, 2, 3]]);
  });

  it("is told of Refresh by the store", async () => {
    const calls: string[] = [];
    const store = createStore(() => fakeTracker(async () => []), {
      pullRequests: async () => { calls.push("read"); return new Map(); },
      refresh: () => { calls.push("refresh"); },
    }, database());
    await store.read("me/app", false);
    await store.read("me/app", false);
    // One already running is not enough for the user who asks.
    const running = store.sync("me/app");
    await store.read("me/app", true);
    await running;
    // The running sync had not yet reached the code host, so it reads once the user has asked.
    expect(calls).toEqual(["read", "refresh", "read", "read"]);
  });
});

describe("looking pull requests up from the issues", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
  /** A repository of this many pull requests, the newest number the newest update, each closing the issue of its number. */
  const large = (count: number) => {
    const world = repository(0);
    world.server.pulls = Array.from({ length: count }, (_, i) => {
      const number = i + 1;
      // The oldest five are merged.
      return rest(number, number <= 5
        ? { state: "closed", merged_at: at(number), created_at: at(0), updated_at: at(number) }
        : { updated_at: at(number) });
    });
    return world;
  };
  const tracked = ["1", "2", "3", "4", "5"];

  it("reads a repository of 10,000 pull requests in a few bounded calls, and finds the oldest", async () => {
    const world = large(10_000);
    world.about(tracked);
    const { found } = await world.reads();
    expect([...found].map(([issue, pr]) => [issue, pr.number, pr.state])).toEqual(tracked.map((id) => [id, Number(id), "merged"]));
    const { server } = world;
    // The first page, one batch of lookups, and nothing else.
    expect(server.listed).toHaveLength(1);
    expect(server.lookups).toHaveLength(1);
    expect(server.listed.concat(server.lookups).length).toBeLessThanOrEqual(2);
    for (const path of server.listed) expect(Number(/[&?]page=(\d+)/.exec(path)?.[1] ?? 1)).toBeLessThanOrEqual(3);
  });

  it("asks nothing but the list when nothing changed", async () => {
    const world = large(10_000);
    world.about(tracked);
    await world.reads();
    const again = await world.reads();
    expect(again.found.size).toBe(5);
    expect(world.server.listed).toHaveLength(1);
    expect(world.server.lookups).toEqual([]);
    expect(again.asked).toEqual([]);
  });

  it("looks up in batches of 25 issues", async () => {
    const world = large(10_000);
    world.about(Array.from({ length: 60 }, (_, i) => String(i + 1)));
    await world.reads();
    expect(world.server.lookups).toHaveLength(3);
    world.about(Array.from({ length: 61 }, (_, i) => String(i + 1)));
    await world.reads();
    // Only the new one.
    expect(world.server.lookups).toHaveLength(1);
  });

  it("finds a tracked item's pull request by its branch after a restart, whatever its body says", async () => {
    const world = repository(0);
    world.server.pulls = [
      rest(7, { body: "No keyword here.", head: { ref: "thruline/3", sha: "h7" } }),
      // Its branch is a fork's, which is nobody's to name.
      rest(8, { body: "", head: { ref: "thruline/4", sha: "h8", repo: { full_name: "other/app" } } }),
    ];
    world.about(["3", "4"]);
    const first = await world.reads();
    expect([...first.found.keys()]).toEqual(["3"]);
    const restarted = await world.reads(world.newCodeHost());
    expect(restarted.found.get("3")).toMatchObject({ number: 7, fork: false });
  });

  it("finds a fork's pull request that closes the issue", async () => {
    const world = repository(0);
    world.server.pulls = [rest(7, { body: "Closes #3", head: { ref: "patch-1", sha: "h7", repo: { full_name: "other/app" } } })];
    world.about(["3"]);
    expect((await world.reads()).found.get("3")).toMatchObject({ number: 7, fork: true });
  });

  it("keeps the newest pull request of an issue, however it stands, and none that was closed without merging", async () => {
    const world = repository(0);
    world.server.pulls = [
      rest(4, { body: "Closes #1" }), rest(5, { body: "Closes #1", state: "closed", merged_at: at(1) }), rest(6, { body: "Closes #1", state: "closed" }),
      rest(8, { body: "Closes #2, closes #3", draft: true }),
    ];
    world.about(["1", "2", "3"]);
    const { found } = await world.reads();
    expect(found.get("1")).toMatchObject({ number: 5, state: "merged" });
    expect(found.get("2")).toMatchObject({ number: 8, state: "draft" });
    expect(found.get("3")).toMatchObject({ number: 8, state: "draft" });
  });

  it("applies pull requests updated, merged and closed since", async () => {
    const world = repository(3);
    world.about(["1", "2", "3", "4"]);
    const first = await world.reads();
    expect([...first.found].map(([issue, pr]) => [issue, pr.state])).toEqual([["1", "open"], ["2", "open"], ["3", "open"]]);
    world.server.pulls = [
      rest(1, { state: "closed", merged_at: at(10), updated_at: at(10) }),
      rest(2),
      rest(3, { state: "closed", updated_at: at(11) }),
      rest(4, { updated_at: at(12) }),
    ];
    const { found } = await world.reads();
    expect([...found].map(([issue, pr]) => [issue, pr.number, pr.state])).toEqual([["1", 1, "merged"], ["2", 2, "open"], ["4", 4, "open"]]);
  });

  it("starts again from the issues when more changed than a bounded read sees", async () => {
    const world = repository(3);
    world.about(["1", "2", "3", "4"]);
    await world.reads();
    world.server.pulls = [
      rest(2, { state: "closed", updated_at: at(1000) }),
      ...Array.from({ length: 400 }, (_, i) => rest(100 + i, { body: "", updated_at: at(10 + i) })),
      rest(1), rest(3),
      rest(4, { updated_at: at(5) }),
    ];
    const { found } = await world.reads();
    expect([...found.keys()]).toEqual(["1", "3", "4"]);
    expect(world.server.lookups.length).toBeGreaterThan(0);
    for (const path of world.server.listed) expect(Number(/[&?]page=(\d+)/.exec(path)?.[1] ?? 1)).toBeLessThanOrEqual(3);
  });

  it("returns the merged pull requests of the issues asked about, from the same 10,000", async () => {
    const world = large(10_000);
    const merged = await world.codeHost.mergedPulls("me/app", ["2", "3", "9000"]);
    expect(merged.sort((a, b) => a.number - b.number)).toEqual([
      { number: 2, issues: ["2"], createdAt: Date.parse(at(0)), mergedAt: Date.parse(at(2)) },
      { number: 3, issues: ["3"], createdAt: Date.parse(at(0)), mergedAt: Date.parse(at(3)) },
    ]);
    expect(world.server.listed).toHaveLength(1);
  });
});

function database() {
  const { bb } = createFakePluginHost({ pluginId: "thruline" });
  const db = bb.storage.database();
  bb.storage.migrate(db, [SNAPSHOTS_MIGRATION, SOURCE_SNAPSHOTS_MIGRATION]);
  return db;
}

function fakeTracker(list: () => Promise<never[]>) {
  return { list, projects: async () => ({ byIssue: {}, error: null }), refresh: () => {} };
}

describe("failing syncs", () => {
  it("doubles the wait up to five minutes, and returns to normal after a success", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    let down = true;
    const list = async () => {
      if (down) throw new Error("GitHub: rate limited");
      return [];
    };
    const store = createStore(() => fakeTracker(list), { pullRequests: async () => new Map(), refresh: () => {} }, database());
    for (const wait of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
      await store.sync("me/app");
      const failed = Date.now();
      vi.setSystemTime(failed + wait - 1);
      expect(store.due("me/app")).toBe(false);
      vi.setSystemTime(failed + wait);
      expect(store.due("me/app")).toBe(true);
    }
    down = false;
    await store.sync("me/app");
    expect(store.due("me/app")).toBe(true);
    vi.useRealTimers();
  });
});

describe("the stored snapshot", () => {
  const issue = (number: number) => ({
    id: `#${number}`, title: `Issue ${number}`, url: "", author: "me", createdAt: "2026-01-01T00:00:00Z",
    closedAt: null, open: true, closeReason: null, stage: "ready", onBoard: true, aside: false,
    abandoned: false, parent: null, waitsOn: [], subIssues: [], size: null,
  }) as never;
  function stores(db = database()) {
    const server = { pulls: new Map<string, unknown>(), issues: [issue(1)] as never[], listed: 0, gate: null as Promise<void> | null };
    const tracker = {
      list: async (_repo: string, state: string) => {
        server.listed++;
        await server.gate;
        return state === "open" ? server.issues : [];
      },
      projects: async () => ({ byIssue: {}, error: null }),
      refresh: () => {},
    };
    const codeHost = { pullRequests: async () => server.pulls as never, refresh: () => {} };
    return { server, db, make: () => createStore(() => tracker, codeHost, db) };
  }
  const changed = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

  it("is served by a second store before its first sync finishes, then replaced", async () => {
    const { server, make } = stores();
    const first = make();
    await first.read("me/app", false);
    server.issues = [issue(2)];
    let release!: () => void;
    server.gate = new Promise((resolve) => { release = resolve; });
    const listed = server.listed;
    const second = make();
    const shown = await second.read("me/app", false);
    expect(shown.open).toEqual([issue(1)]);
    expect(server.listed).toBe(listed + 2);
    expect(second.state("me/app").version).toBe(0);
    release();
    await changed();
    expect(second.state("me/app").version).toBe(1);
    expect((await second.read("me/app", false)).open).toEqual([issue(2)]);
    expect((await make().read("me/app", false)).open).toEqual([issue(2)]);
  });

  it("does not raise a change when GitHub agrees with the stored one", async () => {
    const { make } = stores();
    await make().read("me/app", false);
    const second = make();
    await second.read("me/app", false);
    await changed();
    expect(second.state("me/app").version).toBe(0);
  });

  it("falls back to a live read when the row does not parse", async () => {
    const { server, db, make } = stores();
    await make().read("me/app", false);
    db.prepare("UPDATE source_snapshots SET body = ? WHERE source = ?").run("{nope", "github:me/app");
    server.issues = [issue(3)];
    expect((await make().read("me/app", false)).open).toEqual([issue(3)]);
  });

  it("falls back to a live read when the stored shape is wrong or of another version", async () => {
    const { server, db, make } = stores();
    const pull = {
      number: 1, url: "", state: "open", checks: "ok", changesRequested: false, head: "a", baseSha: "b",
      fork: false, mergeable: "clean", checkRuns: null,
    };
    server.pulls = new Map([["#1", pull]]);
    await make().read("me/app", false);
    const good = JSON.parse((db.prepare("SELECT body FROM source_snapshots").get() as { body: string }).body);
    const without = (field: string) => ({
      ...good,
      open: good.open.map((entry: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(entry).filter(([key]) => key !== field))),
    });
    for (const bad of [
      without("parent"), without("stage"), without("aside"),
      { ...good, projects: { error: null } },
      { ...good, pullRequests: [["#1"]] },
      { ...good, pullRequests: [["#1", { number: 1 }]] },
      { ...good, version: 0 },
    ]) {
      db.prepare("UPDATE source_snapshots SET body = ?").run(JSON.stringify(bad));
      server.issues = [issue(9)];
      expect((await make().read("me/app", false)).open).toEqual([issue(9)]);
    }
  });

  it("waits for a live sync on refresh and after a write", async () => {
    const { server, make } = stores();
    await make().read("me/app", false);
    server.issues = [issue(2)];
    expect((await make().read("me/app", true)).open).toEqual([issue(2)]);
    server.issues = [issue(3)];
    const third = make();
    third.outdate("me/app");
    expect((await third.read("me/app", false)).open).toEqual([issue(3)]);
  });

  it("drops snapshots of repositories not read in 30 days when saving", async () => {
    const { db, make } = stores();
    db.prepare("INSERT INTO source_snapshots (source, body, synced_at) VALUES (?, ?, ?)").run("github:old/repo", "[]", 1);
    await make().read("me/app", false);
    expect(db.prepare("SELECT source FROM source_snapshots").all()).toEqual([{ source: "github:me/app" }]);
  });
});
