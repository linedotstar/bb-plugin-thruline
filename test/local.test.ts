import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../lib/flow";
import { dialectFor, githubDialect, isIssueId, isLocal, issueLabel, jiraDialect, localDialect } from "../lib/dialect";
import { runIssue } from "../lib/issue-cli";
import { LINE_ITEM_MIGRATIONS, createLineItems } from "../lib/line-items";
import { localTracker } from "../lib/local-tracker";
import { ownedTrackers } from "../lib/owned";
import { publish } from "../lib/publish";
import { SNAPSHOTS_MIGRATION } from "../lib/store";
import type { Tracker } from "../lib/tracker";

const REPO = "me/local-app";
const MIGRATE = [
  `CREATE TABLE threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, repo TEXT, issue INTEGER, tracked INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `ALTER TABLE threads ADD COLUMN role TEXT NOT NULL DEFAULT 'design'`,
  ...MIGRATIONS,
  SNAPSHOTS_MIGRATION,
  "CREATE TABLE repo_trackers (repo TEXT PRIMARY KEY, kind TEXT NOT NULL, project_key TEXT)",
  ...LINE_ITEM_MIGRATIONS,
];

function setup() {
  const { bb } = createFakePluginHost({ pluginId: "thruline" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATE);
  const items = createLineItems(db);
  const touched: string[] = [];
  const guard = (name: string) => async (...args: unknown[]) => {
    touched.push(`${name} ${args.join(" ")}`);
    throw new Error("the tracker was reached");
  };
  const remote = {
    list: async () => [],
    view: guard("view"), body: guard("body"), history: guard("history"), setStage: guard("setStage"), setAside: guard("setAside"),
    setSize: guard("setSize"), comment: guard("comment"), clarify: guard("clarify"), close: guard("close"),
    create: vi.fn(async () => "42"),
    blocked: () => null,
  } as unknown as Tracker;
  const log = { warn: vi.fn() };
  const outdate = vi.fn();
  const owned = ownedTrackers({ trackerFor: () => remote, local: localTracker(items), items, log, outdate })(REPO);
  return { db, items, owned, remote, touched, log, outdate };
}

describe("local items", () => {
  it("numbers keys per repository and makes the key a local one, not a ref", () => {
    const { items } = setup();
    const first = items.createLocal(REPO, "One", "b");
    const second = items.createLocal(REPO, "Two", "b");
    expect(first).toMatchObject({ source: "local", ref: null, key: { repo: REPO, id: "L1" } });
    expect(second.key).toEqual({ repo: REPO, id: "L2" });
    expect(items.createLocal("other/repo", "Three", "b").key!.id).toBe("L1");
    expect(isLocal(REPO, "L1")).toBe(true);
    expect(dialectFor(REPO, "L1")).toBe(localDialect);
    expect(dialectFor(REPO, "1")).toBe(githubDialect);
  });

  it("is read, sized, commented, clarified and closed without reaching a tracker", async () => {
    const { items, owned, touched, outdate } = setup();
    const made = items.createLocal(REPO, "Fix it", "Body");
    expect(await owned.view(REPO, "L1")).toMatchObject({
      id: "L1", title: "Fix it", url: "", open: true, stage: "talking", onBoard: true, parent: null, subIssues: [],
    });
    await owned.setSize(REPO, "L1", "M");
    await owned.comment(REPO, "L1", "A note");
    await owned.clarify(REPO, "L1", { date: "2026-01-02", question: "Q?", answer: "A." });
    await owned.setStage(REPO, "L1", "ready");
    await owned.setAside(REPO, "L1");
    expect(await owned.body(REPO, "L1")).toContain("## Clarifications");
    expect(await owned.history(REPO, "L1")).toEqual([]);
    expect(await owned.view(REPO, "L1")).toMatchObject({ size: "M", stage: null, aside: true });
    expect(items.comments(made.id).map((c) => c.body)).toEqual(["A note"]);
    await items.resume(made.id, "ready");
    await owned.close(REPO, "L1");
    expect(await owned.view(REPO, "L1")).toMatchObject({ open: false, closeReason: "completed", stage: "done" });
    expect(await owned.mirrorClose(REPO, "L1")).toBeNull();
    expect(touched).toEqual([]);
    expect(outdate).toHaveBeenCalledWith(REPO);
  });

  it("is listed with the tracker's issues, open or closed", async () => {
    const { items, owned } = setup();
    items.createLocal(REPO, "A", "");
    items.createLocal(REPO, "B", "");
    await owned.close(REPO, "L2", "not planned");
    expect((await owned.list(REPO, "open", 10)).map((i) => i.id)).toEqual(["L1"]);
    expect((await owned.list(REPO, "closed", 10)).map((i) => [i.id, i.closeReason])).toEqual([["L2", "not_planned"]]);
  });

  it("is named for people without a link or an external reference", () => {
    expect(issueLabel("L3")).toBe("L3");
    expect(isIssueId("L3")).toBe(true);
    expect(localDialect.parseId("l3")).toBe("L3");
    expect(localDialect.parseId("3")).toBeNull();
    const body = "Summary\n\nThruline item: L3\n";
    expect(localDialect.closingKeyword("L3")).toBe("Thruline item: L3");
    expect(githubDialect.issuesClosedBy(REPO, `${body}\nCloses #4`).sort()).toEqual(["4", "L3"]);
    expect(jiraDialect.issuesClosedBy(REPO, body)).toEqual(["L3"]);
    expect(githubDialect.issuesClosedBy(REPO, "see Thruline item: L3 in prose")).toEqual([]);
  });

  it("is read and edited with bb thruline issue", async () => {
    const { items } = setup();
    items.createLocal(REPO, "Title", "Old");
    const run = (input: Parameters<typeof runIssue>[1]) =>
      runIssue({ jira: undefined as never, kindFor: () => "github", items, callerRepo: async () => REPO }, input);
    expect(await run({ action: "edit", issue: "l1", body: "New" })).toBe("L1 updated.");
    expect(await run({ action: "show", issue: "L1" })).toContain("L1  Title");
    expect(await run({ action: "show", issue: "L1" })).toMatch(/---\n\nNew$/);
    expect(await run({ action: "show", issue: "L1", comments: true })).toBe("No comments.");
    await expect(run({ action: "split", issue: "L1" })).rejects.toThrow("no sub-issues");
  });
});

describe("publishing a local item", () => {
  function published() {
    const made = setup();
    const item = made.items.createLocal(REPO, "Ship", "Design");
    made.items.setSize(item.id, "S");
    made.items.addComment(item.id, "Remember");
    made.db.exec(`
      INSERT INTO builds (repo, issue, thread_id, project_id, state, since, parent) VALUES ('${REPO}', 'L1', 'thr_1', 'p', 'spawned', 1, NULL);
      INSERT INTO builds (repo, issue, thread_id, project_id, state, since, parent) VALUES ('${REPO}', 'L9', 'thr_2', 'p', 'spawned', 1, 'L1');
      INSERT INTO priorities (repo, issue, position) VALUES ('${REPO}', 'L1', 1);
    `);
    const tracker = {
      create: made.remote.create,
      setSize: vi.fn(async () => {}), setAside: vi.fn(async () => {}), comment: vi.fn(async () => {}),
    } as unknown as Tracker;
    const deps = { items: made.items, tracker, kind: "github" as const, log: made.log, outdate: made.outdate };
    return { ...made, item, tracker, deps };
  }

  it("makes the issue first, then moves the item and every row onto it", async () => {
    const { db, items, item, tracker, deps } = published();
    expect(await publish(deps, REPO, "L1")).toBe("42");
    expect(tracker.create).toHaveBeenCalledWith(REPO, "Ship", "Design", "talking");
    expect(items.get(item.id)).toMatchObject({
      source: "github", ref: { repo: REPO, id: "42" }, stage: "talking", title: null, body: null, publishedId: null,
    });
    expect(db.prepare("SELECT issue, line_item, parent FROM builds ORDER BY thread_id").all()).toEqual([
      { issue: "42", line_item: item.id, parent: null },
      { issue: "L9", line_item: expect.any(String), parent: "42" },
    ]);
    expect(db.prepare("SELECT issue FROM priorities").all()).toEqual([{ issue: "42" }]);
    expect(tracker.setSize).toHaveBeenCalledWith(REPO, "42", "S");
    expect(tracker.comment).toHaveBeenCalledWith(REPO, "42", "Remember");
    await expect(publish(deps, REPO, "L1")).rejects.toThrow("not a local item");
  });

  it("leaves the item local when the issue cannot be made", async () => {
    const { items, item, remote, deps } = published();
    vi.mocked(remote.create).mockRejectedValueOnce(new Error("offline"));
    await expect(publish(deps, REPO, "L1")).rejects.toThrow("offline");
    expect(items.get(item.id)).toMatchObject({ source: "local", publishedId: null, title: "Ship" });
  });

  it("does not make a second issue when the move failed after the first", async () => {
    const { db, items, item, remote, deps } = published();
    // Something that stops the move after the issue was made.
    db.exec("CREATE TRIGGER stop BEFORE UPDATE ON builds BEGIN SELECT RAISE(ABORT, 'stopped'); END");
    await expect(publish(deps, REPO, "L1")).rejects.toThrow("stopped");
    expect(items.get(item.id)).toMatchObject({ source: "local", publishedId: "42" });
    expect(db.prepare("SELECT issue FROM priorities").all()).toEqual([{ issue: "L1" }]);
    expect(db.prepare("SELECT issue FROM builds WHERE thread_id = 'thr_1'").get()).toEqual({ issue: "L1" });
    db.exec("DROP TRIGGER stop");
    expect(await publish(deps, REPO, "L1")).toBe("42");
    expect(remote.create).toHaveBeenCalledTimes(1);
    expect(items.get(item.id)).toMatchObject({ source: "github", ref: { id: "42" } });
  });

  it("does not publish a closed item", async () => {
    const { items, item, deps } = published();
    items.closeLocal(item.id, "completed");
    await expect(publish(deps, REPO, "L1")).rejects.toThrow("is closed");
  });
});

describe("the source of new items", () => {
  it("is the project's tracker until the project says local", () => {
    const { items } = setup();
    expect(items.defaultSource(REPO, "github")).toBe("github");
    expect(items.defaultSource(REPO, "jira")).toBe("jira");
    items.setDefaultSource(REPO, "local");
    expect(items.defaultSource(REPO, "github")).toBe("local");
    expect(items.defaultSource("other/repo", "github")).toBe("github");
    items.setDefaultSource(REPO.toUpperCase(), "github");
    expect(items.defaultSource(REPO, "github")).toBe("github");
  });

  it("makes an item in Thruline when the source is local, and in the tracker otherwise", async () => {
    const { items, owned, remote } = setup();
    const local = await owned.create(REPO, "Mine", "Body", "talking", "local");
    expect(local).toBe("L1");
    expect(items.byRef({ repo: REPO, id: local })).toMatchObject({ source: "local", stage: "talking", title: "Mine" });
    expect(remote.create).not.toHaveBeenCalled();
    expect(await owned.create(REPO, "Theirs", "Body", "talking", "github")).toBe("42");
    expect(await owned.create(REPO, "Default", "Body", "talking")).toBe("42");
    expect(items.byRef({ repo: REPO, id: "42" })).toMatchObject({ source: "github", stage: "talking" });
  });

  it("makes a local item with no stage, for the Inbox", async () => {
    const { items, owned } = setup();
    const id = await owned.create(REPO, "Loose", "", null, "local");
    expect(items.byRef({ repo: REPO, id })!.stage).toBeNull();
  });
});
