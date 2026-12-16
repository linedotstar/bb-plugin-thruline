import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import type { Stage } from "../lib/board";
import { MIGRATIONS } from "../lib/flow";
import { LINE_ITEM_MIGRATIONS, createLineItems } from "../lib/line-items";
import { localTracker } from "../lib/local-tracker";
import { ownedTrackers } from "../lib/owned";
import { SNAPSHOTS_MIGRATION } from "../lib/store";
import type { IssueSeed, Tracker, TrackedIssue } from "../lib/tracker";

const REPO = "me/app";
const MIGRATE = [
  `CREATE TABLE threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, repo TEXT, issue INTEGER, tracked INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `ALTER TABLE threads ADD COLUMN role TEXT NOT NULL DEFAULT 'design'`,
  ...MIGRATIONS,
  SNAPSHOTS_MIGRATION,
  "CREATE TABLE repo_trackers (repo TEXT PRIMARY KEY, kind TEXT NOT NULL, project_key TEXT)",
  ...LINE_ITEM_MIGRATIONS,
];

const seed = (stage: Stage | null, over: Partial<IssueSeed> = {}): IssueSeed => ({
  stage, onBoard: stage !== null, aside: false, abandoned: false, ...over,
});
const tracked = (id: string, issueSeed: IssueSeed, over: Partial<TrackedIssue> = {}): TrackedIssue => ({
  id, title: `Issue ${id}`, url: "u", author: "a", createdAt: "", closedAt: null, open: true, closeReason: null,
  parent: null, waitsOn: [], subIssues: [], size: null, seed: issueSeed, ...over,
});

function setup(issues: TrackedIssue[]) {
  const { bb } = createFakePluginHost({ pluginId: "thruline" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATE);
  const items = createLineItems(db);
  const calls: string[] = [];
  const failing = { writes: false };
  const write = (what: string) => async () => {
    calls.push(what);
    if (failing.writes) throw new Error("tracker is down");
  };
  const inner = {
    list: async () => issues,
    view: async (_repo: string, id: string) => issues.find((issue) => issue.id === id)!,
    create: async () => "9",
    setStage: async (_repo: string, id: string, stage: string) => write(`stage ${id} ${stage}`)(),
    setAside: async (_repo: string, id: string) => write(`aside ${id}`)(),
    close: async (_repo: string, id: string) => write(`close ${id}`)(),
  } as unknown as Tracker;
  const log = { warn: vi.fn() };
  const outdate = vi.fn();
  const owned = ownedTrackers({ trackerFor: () => inner, local: localTracker(items), items, log, outdate })(REPO);
  return { owned, items, calls, failing, log, outdate };
}

describe("owned trackers", () => {
  it("shows the stage of the item, not the labels", async () => {
    const issues = [tracked("1", seed("building"))];
    const { owned, items } = setup(issues);
    expect(await owned.view(REPO, "1")).toMatchObject({ stage: "building", onBoard: true });
    items.setStage(items.byRef({ repo: REPO, id: "1" })!.id, "review");
    expect(await owned.view(REPO, "1")).toMatchObject({ stage: "review" });
    expect((await owned.list(REPO, "open", 10))[0]).toMatchObject({ stage: "review" });
  });

  it("imports an issue once, and ignores its labels afterwards", async () => {
    const issues = [tracked("1", seed("ready"))];
    const { owned } = setup(issues);
    expect(await owned.view(REPO, "1")).toMatchObject({ stage: "ready" });
    issues[0] = tracked("1", seed("done", { aside: true }));
    expect(await owned.view(REPO, "1")).toMatchObject({ stage: "ready", aside: false });
  });

  it("makes no item for an issue that is not on the board", async () => {
    const { owned, items } = setup([tracked("1", seed(null))]);
    expect(await owned.view(REPO, "1")).toMatchObject({ stage: null, onBoard: false });
    expect(items.byRef({ repo: REPO, id: "1" })).toBeNull();
  });

  it("keeps the stage of an issue closed outside Thruline", async () => {
    const issues = [tracked("1", seed("building"))];
    const { owned } = setup(issues);
    await owned.view(REPO, "1");
    issues[0] = tracked("1", seed("done"), { open: false, closedAt: "2026-01-01", closeReason: "completed" });
    expect(await owned.view(REPO, "1")).toMatchObject({ open: false, stage: "building" });
  });

  it("moves the item when the tracker cannot be written", async () => {
    const { owned, items, failing, log, outdate } = setup([tracked("1", seed("building"))]);
    await owned.view(REPO, "1");
    failing.writes = true;
    await owned.setStage(REPO, "1", "review");
    expect(items.byRef({ repo: REPO, id: "1" })).toMatchObject({ stage: "review" });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("tracker is down"));
    expect(outdate).toHaveBeenCalledWith(REPO);
    expect(await owned.view(REPO, "1")).toMatchObject({ stage: "review" });
  });

  it("sets aside, resumes and abandons through the item", async () => {
    const { owned, calls, failing } = setup([tracked("1", seed("building"))]);
    await owned.view(REPO, "1");
    failing.writes = true;
    await owned.setAside(REPO, "1");
    expect(await owned.view(REPO, "1")).toMatchObject({ stage: null, aside: true, abandoned: false, onBoard: true });
    await owned.close(REPO, "1", "not planned");
    expect(await owned.view(REPO, "1")).toMatchObject({ stage: null, aside: false, abandoned: true });
    expect(calls).toEqual(["aside 1", "close 1"]);
  });

  it("sets an issue done when it is closed as completed", async () => {
    const { owned } = setup([tracked("1", seed("review"))]);
    await owned.view(REPO, "1");
    await owned.close(REPO, "1");
    expect(await owned.view(REPO, "1")).toMatchObject({ stage: "done" });
  });

  it("says why a close was not written", async () => {
    const { owned, failing } = setup([tracked("1", seed("review"))]);
    expect(await owned.mirrorClose(REPO, "1")).toBeNull();
    failing.writes = true;
    expect(await owned.mirrorClose(REPO, "1")).toBe("tracker is down");
  });

  it("gives a created issue its stage", async () => {
    const { owned, items } = setup([]);
    await owned.create(REPO, "t", "b", "talking");
    expect(items.byRef({ repo: REPO, id: "9" })).toMatchObject({ stage: "talking", seeded: true });
  });
});
