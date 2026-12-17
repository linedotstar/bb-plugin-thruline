import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../lib/flow";
import { baseSlug, displayId, parseGithubDisplay, shortHash, uniqueSlug } from "../lib/identity";
import { IDENTITY_MIGRATIONS, LINE_ITEM_MIGRATIONS, createLineItems } from "../lib/line-items";
import { createQueue } from "../lib/queue";
import { SNAPSHOTS_MIGRATION } from "../lib/store";

describe("identity", () => {
  it("writes display ids by tracker", () => {
    expect(displayId("github", "acme/api", "7")).toBe("acme/api#7");
    expect(displayId("jira", "acme/api", "PROJ-12")).toBe("PROJ-12");
    expect(displayId("local", "acme/api", "L3")).toBe("local-3");
  });
  it("makes slugs of letters, digits and dashes", () => {
    expect(baseSlug("github", "Acme/api.v2", "7")).toBe("acme-api-v2-7");
    expect(baseSlug("jira", "acme/api", "PROJ-12")).toBe("PROJ-12");
    expect(baseSlug("local", "acme/api", "L3")).toBe("local-3");
  });
  it("appends a hash on a clash, and never parses a slug back", () => {
    const taken = new Set([baseSlug("github", "a-b/c", "1")]);
    const slug = uniqueSlug("github", "a/b-c", "1", (s) => taken.has(s));
    expect(slug).toBe(`a-b-c-1-${shortHash("github:a/b-c#1")}`);
    expect(slug).not.toBe("a-b-c-1");
  });
  it("reads a GitHub display id", () => {
    expect(parseGithubDisplay("acme/api#7")).toEqual({ repo: "acme/api", id: "7" });
    expect(parseGithubDisplay("#7")).toBeNull();
    expect(parseGithubDisplay("PROJ-7")).toBeNull();
  });
});

const THREADS = [
  `CREATE TABLE threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, repo TEXT, issue INTEGER, tracked INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `ALTER TABLE threads ADD COLUMN role TEXT NOT NULL DEFAULT 'design'`,
];
const REPO_TRACKERS = "CREATE TABLE repo_trackers (repo TEXT PRIMARY KEY, kind TEXT NOT NULL, project_key TEXT)";
const BASE = [...THREADS, ...MIGRATIONS, SNAPSHOTS_MIGRATION, REPO_TRACKERS, ...LINE_ITEM_MIGRATIONS];

function database(seed?: (db: any) => void) {
  const { bb } = createFakePluginHost({ pluginId: "thruline" });
  const db = bb.storage.database();
  bb.storage.migrate(db, BASE);
  seed?.(db);
  bb.storage.migrate(db, [...BASE, ...IDENTITY_MIGRATIONS]);
  return db;
}
const seen = { stage: "building" as const, aside: false, abandoned: false };

describe("the identity migration", () => {
  it("is additive: existing items keep every column and gain a legacy id", () => {
    const db = database((db) => {
      const items = createLineItems(db);
      items.importIssue("github", "acme/api", "7", seen);
      items.createLocal("acme/api", "t", "b");
    });
    const rows = db.prepare("SELECT repo, issue, legacy_id, slug, stage FROM line_items ORDER BY rowid").all() as any[];
    expect(rows).toEqual([
      { repo: "acme/api", issue: "7", legacy_id: "7", slug: null, stage: "building" },
      { repo: "acme/api", issue: "L1", legacy_id: "L1", slug: null, stage: "talking" },
    ]);
  });
  it("gives every item a unique slug, and keeps it", () => {
    const db = database((db) => {
      const items = createLineItems(db);
      items.importIssue("github", "acme/api", "7", seen);
      items.createLocal("acme/api", "t", "b");
      items.createLocal("acme/app", "t", "b");
      items.importIssue("jira", "acme/api", "PROJ-9", seen);
    });
    const items = createLineItems(db);
    items.backfillIdentity();
    const slugs = (db.prepare("SELECT slug FROM line_items ORDER BY rowid").all() as any[]).map((row) => row.slug);
    expect(slugs.slice(0, 2)).toEqual(["acme-api-7", "local-1"]);
    expect(slugs[3]).toBe("PROJ-9");
    expect(new Set(slugs).size).toBe(4);
    expect(slugs[2]).toMatch(/^local-1-/);
    items.backfillIdentity();
    expect((db.prepare("SELECT slug FROM line_items ORDER BY rowid").all() as any[]).map((row) => row.slug)).toEqual(slugs);
  });
  it("resolves a display id, a slug, a local id and a Jira key", () => {
    const db = database((db) => {
      const items = createLineItems(db);
      items.importIssue("github", "acme/api", "7", seen);
      items.createLocal("acme/api", "t", "b");
      items.importIssue("jira", "acme/app", "PROJ-9", seen);
    });
    const items = createLineItems(db);
    items.backfillIdentity();
    expect(items.resolve("acme/api#7")).toEqual({ repo: "acme/api", id: "7" });
    expect(items.resolve("acme-api-7")).toEqual({ repo: "acme/api", id: "7" });
    expect(items.resolve("local-1", "acme/api")).toEqual({ repo: "acme/api", id: "L1" });
    expect(items.resolve("proj-9", "acme/api")).toEqual({ repo: "acme/app", id: "PROJ-9" });
    expect(items.resolve("nothing")).toBeNull();
  });
  it("keeps a parent link, and ignores a loop or a chain that is too deep", () => {
    const db = database();
    const items = createLineItems(db);
    const ref = (id: string) => ({ repo: "acme/api", id });
    for (let n = 1; n <= 10; n++) items.importIssue("github", "acme/api", String(n), seen);
    items.setParent(ref("2"), ref("1"));
    expect(items.byRef(ref("2"))!.parentId).toBe(items.byRef(ref("1"))!.id);
    items.setParent(ref("1"), ref("2"));
    expect(items.byRef(ref("1"))!.parentId).toBeNull();
    for (let n = 3; n <= 10; n++) items.setParent(ref(String(n)), ref(String(n - 1)));
    expect(items.byRef(ref("8"))!.parentId).not.toBeNull();
    expect(items.byRef(ref("9"))!.parentId).toBeNull();
  });
});

describe("the global Queue order", () => {
  it("orders items of different repos by one position, and moves across repos", () => {
    const db = database((db) => {
      const items = createLineItems(db);
      for (const [repo, id] of [["a/x", "1"], ["a/x", "2"], ["b/y", "1"]] as const) items.importIssue("github", repo, id, seen);
    });
    const queue = createQueue(db);
    queue.rankGlobal("a/x", ["1", "2"]);
    queue.rankGlobal("b/y", ["1"]);
    const order = () => [...queue.places()].sort((a, b) => a[1] - b[1]).map(([key]) => key);
    expect(order()).toEqual(["a/x#1", "a/x#2", "b/y#1"]);
    queue.moveGlobal({ repo: "b/y", id: "1" }, { repo: "a/x", id: "1" });
    expect(order()).toEqual(["b/y#1", "a/x#1", "a/x#2"]);
  });
});
