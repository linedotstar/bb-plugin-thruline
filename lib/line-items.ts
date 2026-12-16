// The work item Thruline owns, whatever tracker it came from. A LineItem has a
// stable id, a source, an optional reference to a tracker's issue, its stage
// and, when it is local, its own title and body. The tables keyed by issue also
// carry the id of their LineItem (`line_item`), kept filled by triggers.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Stage } from "./board";
import type { IssueData } from "./tracker";

export type LineItemSource = "local" | "github" | "jira";

/** The tracker's issue behind a LineItem. */
export interface LineItemRef {
  repo: string;
  /** Opaque, as in `IssueData.id`. */
  id: string;
}

export interface LineItem {
  id: string;
  source: LineItemSource;
  ref: LineItemRef | null;
  stage: Stage | null;
  aside: boolean;
  abandoned: boolean;
  /** Only a local item stores its content; a linked one is read from its tracker. */
  title: string | null;
  body: string | null;
  /** Whether the stage was taken from the tracker, which happens once. */
  seeded: boolean;
  createdAt: number;
}

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** The tables keyed by (repo, issue), which gain the id of their LineItem. */
export const ISSUE_TABLES = [
  "threads", "builds", "reviews", "priorities", "approvals", "leads", "subtasks", "questions", "worktrees",
  "dismissed", "events", "bot_rounds", "consults", "cleanups", "archived", "aside", "interruptions", "approval_times",
] as const;

/** Tables that also name another issue as their parent. */
const PARENT_TABLES = ["builds", "subtasks", "questions", "consults", "interruptions"] as const;

const NEW_ID = "'li_' || lower(hex(randomblob(8)))";
/** No row in `repo_trackers` means GitHub. */
const SOURCE_OF = (repo: string) => `COALESCE((SELECT kind FROM repo_trackers WHERE repo = ${repo}), 'github')`;

/**
 * Run after `repo_trackers` exists. Creates `line_items`, gives every issue-keyed
 * row the id of its item (making the item when there is none yet) and keeps new
 * rows filled in.
 */
export const LINE_ITEM_MIGRATIONS: string[] = [
  `CREATE TABLE line_items (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    repo TEXT,
    issue TEXT,
    stage TEXT,
    aside INTEGER NOT NULL DEFAULT 0,
    abandoned INTEGER NOT NULL DEFAULT 0,
    title TEXT,
    body TEXT,
    seeded INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX line_items_ref ON line_items (repo, issue) WHERE repo IS NOT NULL AND issue IS NOT NULL`,
  ...ISSUE_TABLES.map((table) => `ALTER TABLE ${table} ADD COLUMN line_item TEXT`),
  ...[
    ...ISSUE_TABLES.map((table) => ({ table, column: "issue" })),
    ...PARENT_TABLES.map((table) => ({ table, column: "parent" })),
  ].map(({ table, column }) => `INSERT OR IGNORE INTO line_items (id, source, repo, issue, created_at)
      SELECT ${NEW_ID}, ${SOURCE_OF("found.repo")}, found.repo, found.item, CAST(strftime('%s','now') AS INTEGER) * 1000
      FROM (SELECT DISTINCT repo, ${column} AS item FROM ${table} WHERE repo IS NOT NULL AND ${column} IS NOT NULL) found`),
  `UPDATE line_items SET stage = (SELECT stage FROM aside a WHERE a.repo = line_items.repo AND a.issue = line_items.issue),
     aside = 1
   WHERE EXISTS (SELECT 1 FROM aside a WHERE a.repo = line_items.repo AND a.issue = line_items.issue)`,
  ...ISSUE_TABLES.map((table) => `UPDATE ${table} SET line_item = (
    SELECT id FROM line_items l WHERE l.repo = ${table}.repo AND l.issue = ${table}.issue)`),
  ...ISSUE_TABLES.map((table) => `CREATE TRIGGER ${table}_line_item AFTER INSERT ON ${table}
    WHEN NEW.line_item IS NULL AND NEW.repo IS NOT NULL AND NEW.issue IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO line_items (id, source, repo, issue, created_at)
        VALUES (${NEW_ID}, ${SOURCE_OF("NEW.repo")}, NEW.repo, NEW.issue, CAST(strftime('%s','now') AS INTEGER) * 1000);
      UPDATE ${table} SET line_item = (SELECT id FROM line_items WHERE repo = NEW.repo AND issue = NEW.issue)
        WHERE rowid = NEW.rowid;
    END`),
];

interface Row {
  id: string;
  source: LineItemSource;
  repo: string | null;
  issue: string | null;
  stage: Stage | null;
  aside: number;
  abandoned: number;
  title: string | null;
  body: string | null;
  seeded: number;
  created_at: number;
}

const toItem = (row: Row): LineItem => ({
  id: row.id,
  source: row.source,
  ref: row.repo !== null && row.issue !== null ? { repo: row.repo, id: row.issue } : null,
  stage: row.stage,
  aside: row.aside === 1,
  abandoned: row.abandoned === 1,
  title: row.title,
  body: row.body,
  seeded: row.seeded === 1,
  createdAt: row.created_at,
});

export function createLineItems(db: Database, now: () => number = Date.now) {
  const newId = () => `li_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

  const get = (id: string): LineItem | null => {
    const row = db.prepare("SELECT * FROM line_items WHERE id = ?").get(id) as Row | undefined;
    return row ? toItem(row) : null;
  };

  const byRef = (ref: LineItemRef): LineItem | null => {
    const row = db.prepare("SELECT * FROM line_items WHERE repo = ? AND issue = ?").get(ref.repo, ref.id) as
      | Row
      | undefined;
    return row ? toItem(row) : null;
  };

  /**
   * Brings a tracker's issue under Thruline. A new item takes its stage from the
   * issue's labels or status; an item that exists without one (made by the
   * backfill) takes it once. After that the tracker is never read for state.
   */
  function importIssue(source: Exclude<LineItemSource, "local">, repo: string, issue: IssueData): LineItem {
    const ref = { repo, id: issue.id };
    const found = byRef(ref);
    if (found?.seeded) return found;
    const seeded = { stage: issue.stage, aside: issue.aside ? 1 : 0, abandoned: issue.abandoned ? 1 : 0 };
    if (!found) {
      const id = newId();
      db.prepare(
        `INSERT INTO line_items (id, source, repo, issue, stage, aside, abandoned, seeded, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(id, source, repo, issue.id, seeded.stage, seeded.aside, seeded.abandoned, now());
      return get(id)!;
    }
    // A stage already known, such as the one a set-aside issue was in, is kept.
    db.prepare("UPDATE line_items SET stage = COALESCE(stage, ?), aside = ?, abandoned = ?, source = ?, seeded = 1 WHERE id = ?")
      .run(seeded.stage, found.aside ? 1 : seeded.aside, seeded.abandoned, source, found.id);
    return get(found.id)!;
  }

  /** An item with no tracker, which keeps its own title and body. */
  function createLocal(title: string, body: string): LineItem {
    const id = newId();
    db.prepare(
      "INSERT INTO line_items (id, source, stage, title, body, seeded, created_at) VALUES (?, 'local', 'talking', ?, ?, 1, ?)",
    ).run(id, title, body, now());
    return get(id)!;
  }

  function setStage(id: string, stage: Stage | null, flags: { aside?: boolean; abandoned?: boolean } = {}): void {
    db.prepare("UPDATE line_items SET stage = ?, aside = ?, abandoned = ? WHERE id = ?")
      .run(stage, flags.aside ? 1 : 0, flags.abandoned ? 1 : 0, id);
  }

  return { get, byRef, importIssue, createLocal, setStage };
}
