// The stored responses, and the checks and reviews that only the real `gh` reads.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { githubCodeHost } from "../lib/codehost";
import { MIGRATIONS } from "../lib/flow";
import { createReads } from "../lib/gh";
import { conditionalReads, createStore } from "../lib/store";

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
  bb.storage.migrate(db, [MIGRATIONS.at(-1)!]);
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
    bb.storage.migrate(db, [MIGRATIONS.at(-1)!]);
    const read = conditionalReads(async () => { throw new Error("GitHub: Not Found (HTTP 404)"); }, db);
    await expect(read(["api", "repos/me/app/issues/9"])).rejects.toThrow("404");
  });
});

describe("checks and reviews", () => {
  const rest = (number: number, patch: object = {}) => ({
    number,
    html_url: `https://github.com/me/app/pull/${number}`,
    state: "open",
    merged_at: null,
    draft: false,
    body: `Closes #${number}`,
    head: { sha: `head${number}` },
    base: { sha: "base" },
    ...patch,
  });
  const node = (number: number, state: string | null, reviews: string[] = [], head = `head${number}`) => ({
    number,
    headRefOid: head,
    commits: { nodes: [{ commit: { statusCheckRollup: state ? { state } : null } }] },
    latestOpinionatedReviews: { nodes: reviews.map((review) => ({ state: review })) },
  });

  async function read(pulls: object[], nodes: object[]) {
    let queries = 0;
    const codeHost = githubCodeHost(async (args) => {
      if (args[1] !== "graphql") return JSON.stringify(pulls);
      queries++;
      return JSON.stringify({ data: { repository: { pullRequests: { nodes } } } });
    }, createReads(), true);
    return { found: await codeHost.pullRequests("me/app"), queries };
  }

  it("rolls up check states and requested changes for open pull requests", async () => {
    const states = ["FAILURE", "ERROR", "PENDING", "EXPECTED", "SUCCESS", null];
    const { found, queries } = await read(
      [...states.map((_, i) => rest(i + 1)), rest(7), rest(8)],
      [
        ...states.map((state, i) => node(i + 1, state)),
        node(7, "SUCCESS", ["APPROVED", "CHANGES_REQUESTED"]),
        node(8, "SUCCESS", [], "pushed-since"),
      ],
    );
    expect(queries).toBe(1);
    expect([...found.values()].map((pr) => pr.checks))
      .toEqual(["failing", "failing", "pending", "pending", "ok", "ok", "ok", "pending"]);
    expect([...found.values()].map((pr) => pr.changesRequested))
      .toEqual([false, false, false, false, false, false, true, false]);
  });

  it("asks nothing when no pull request is open", async () => {
    const { queries } = await read([rest(1, { state: "closed", merged_at: "2026-01-01T00:00:00Z" })], []);
    expect(queries).toBe(0);
  });
});

describe("failing syncs", () => {
  it("doubles the wait up to five minutes, and returns to normal after a success", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    let down = true;
    const list = async () => {
      if (down) throw new Error("GitHub: rate limited");
      return [];
    };
    const store = createStore({ list }, { pullRequests: async () => new Map() });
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
