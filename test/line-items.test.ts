import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../lib/flow";
import { ISSUE_TABLES, LINE_ITEM_MIGRATIONS, createLineItems } from "../lib/line-items";
import { SNAPSHOTS_MIGRATION } from "../lib/store";
import type { IssueData } from "../lib/tracker";

const REPO_TRACKERS = "CREATE TABLE repo_trackers (repo TEXT PRIMARY KEY, kind TEXT NOT NULL, project_key TEXT)";
const THREADS = [
  `CREATE TABLE threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, repo TEXT, issue INTEGER, tracked INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `ALTER TABLE threads ADD COLUMN role TEXT NOT NULL DEFAULT 'design'`,
];

function database(seed?: (db: any) => void) {
  const { bb } = createFakePluginHost({ pluginId: "thruline" });
  const db = bb.storage.database();
  // The line item migrations run after the others, as in server.ts, so seed between.
  bb.storage.migrate(db, [...THREADS, ...MIGRATIONS, SNAPSHOTS_MIGRATION, REPO_TRACKERS]);
  seed?.(db);
  bb.storage.migrate(db, [...THREADS, ...MIGRATIONS, SNAPSHOTS_MIGRATION, REPO_TRACKERS, ...LINE_ITEM_MIGRATIONS]);
  return db;
}

const issue = (over: Partial<IssueData> = {}): IssueData => ({
  id: "7", title: "t", url: "u", author: "a", createdAt: "", closedAt: null, open: true, closeReason: null,
  stage: "building", onBoard: true, aside: false, abandoned: false, parent: null, waitsOn: [], subIssues: [],
  size: null, ...over,
});

describe("line items backfill", () => {
  it("gives every issue-keyed row the id of one item per issue", () => {
    const db = database((db) => {
      db.exec(`
        INSERT INTO repo_trackers VALUES ('JIRA', 'jira', 'K');
        INSERT INTO builds (repo, issue, thread_id, project_id, state, since, parent) VALUES ('me/app', '2', 'thr_1', 'p', 'spawned', 1, '1');
        INSERT INTO priorities VALUES ('me/app', '2', 1), ('JIRA', 'K-1', 2);
        INSERT INTO threads (thread_id, project_id, repo, issue, tracked, updated_at, role) VALUES ('thr_x', 'p', NULL, NULL, 1, 1, 'design');
        INSERT INTO aside VALUES ('me/app', '3', 'ready', '[]', 1);
      `);
    });
    const items = db.prepare("SELECT * FROM line_items ORDER BY repo, issue").all() as any[];
    expect(items.map((i) => [i.repo, i.issue, i.source, i.stage, i.aside, i.seeded])).toEqual([
      ["JIRA", "K-1", "jira", null, 0, 0],
      ["me/app", "1", "github", null, 0, 0],
      ["me/app", "2", "github", null, 0, 0],
      ["me/app", "3", "github", "ready", 1, 0],
    ]);
    const id = items.find((i) => i.issue === "2").id;
    expect(db.prepare("SELECT line_item FROM builds").get()).toEqual({ line_item: id });
    expect(db.prepare("SELECT line_item FROM priorities WHERE issue = '2'").get()).toEqual({ line_item: id });
    expect(db.prepare("SELECT line_item FROM threads").get()).toEqual({ line_item: null });
    for (const table of ISSUE_TABLES) expect(() => db.prepare(`SELECT line_item FROM ${table}`).all()).not.toThrow();
  });

  it("fills in the id of rows added afterwards", () => {
    const db = database();
    db.exec("INSERT INTO approvals (repo, issue, project_id) VALUES ('me/app', '5', 'p')");
    const row = db.prepare("SELECT line_item FROM approvals").get() as { line_item: string };
    expect(db.prepare("SELECT repo, issue FROM line_items WHERE id = ?").get(row.line_item)).toEqual({
      repo: "me/app", issue: "5",
    });
  });
});

describe("line items", () => {
  it("seeds the stage from the tracker once", () => {
    const items = createLineItems(database());
    const made = items.importIssue("github", "me/app", issue({ stage: "review" }));
    expect(made).toMatchObject({ source: "github", ref: { repo: "me/app", id: "7" }, stage: "review", seeded: true });
    items.setStage(made.id, "done");
    expect(items.importIssue("github", "me/app", issue({ stage: "talking" })).stage).toBe("done");
  });

  it("seeds an item the backfill made", () => {
    const db = database((db) => db.exec("INSERT INTO approvals (repo, issue, project_id) VALUES ('me/app', '7', 'p')"));
    const items = createLineItems(db);
    expect(items.byRef({ repo: "me/app", id: "7" })).toMatchObject({ stage: null, seeded: false });
    const seeded = items.importIssue("github", "me/app", issue({ stage: "ready", aside: true }));
    expect(seeded).toMatchObject({ stage: "ready", aside: true, seeded: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM line_items").get()).toEqual({ n: 1 });
  });

  it("keeps the content of a local item", () => {
    const items = createLineItems(database());
    const local = items.createLocal("Title", "Body");
    expect(items.get(local.id)).toMatchObject({ source: "local", ref: null, stage: "talking", title: "Title", body: "Body" });
  });
});
