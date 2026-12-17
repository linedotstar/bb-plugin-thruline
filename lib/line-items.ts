// The work item Thruline owns, whatever tracker it came from. A LineItem has a
// stable id, a source, an optional reference to a tracker's issue, its stage
// and, when it is local, its own title and body. The tables keyed by issue also
// carry the id of their LineItem (`line_item`), kept filled by triggers.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Size, Stage } from "./board";
import { markLocal, unmarkLocal } from "./dialect";
import { MAX_DEPTH, parseGithubDisplay, uniqueSlug } from "./identity";
import type { IssueSeed } from "./tracker";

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
  /** The tracker's issue. Absent for a local item, until it is published. */
  ref: LineItemRef | null;
  /** What the tables keyed by (repo, issue) call the item: its `ref`, or for a local item its internal `L<n>`. */
  key: LineItemRef | null;
  stage: Stage | null;
  aside: boolean;
  abandoned: boolean;
  /** Only a local item stores its content; a linked one is read from its tracker. */
  title: string | null;
  body: string | null;
  /** Whether the stage was taken from the tracker, which happens once. */
  seeded: boolean;
  createdAt: number;
  /** A local item's own size, comments and ending. A linked one has them in its tracker. */
  size: Size | null;
  closedAt: number | null;
  closeReason: "completed" | "not planned" | null;
  /** The id of the issue published for a local item, recorded before the item is moved onto it. */
  publishedId: string | null;
  /** Unique across repos; null until first asked for. */
  slug: string | null;
  parentId: string | null;
  position: number | null;
  homeProject: string | null;
}

export interface LocalComment {
  body: string;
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

/** Not an INSERT OR IGNORE: the statement that fires a trigger decides the conflict handling of the ones in it. */
const createTrigger = (table: string) => `CREATE TRIGGER ${table}_line_item AFTER INSERT ON ${table}
    WHEN NEW.line_item IS NULL AND NEW.repo IS NOT NULL AND NEW.issue IS NOT NULL
    BEGIN
      INSERT INTO line_items (id, source, repo, issue, created_at)
        SELECT ${NEW_ID}, ${SOURCE_OF("NEW.repo")}, NEW.repo, NEW.issue, CAST(strftime('%s','now') AS INTEGER) * 1000
        WHERE NOT EXISTS (SELECT 1 FROM line_items WHERE repo = NEW.repo AND issue = NEW.issue);
      UPDATE ${table} SET line_item = (SELECT id FROM line_items WHERE repo = NEW.repo AND issue = NEW.issue)
        WHERE rowid = NEW.rowid;
    END`;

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
  // The triggers of the first version used INSERT OR IGNORE, which an INSERT OR REPLACE of the row they
  // fire on overrides: replacing a row replaced its item, and the stage with it.
  ...ISSUE_TABLES.flatMap((table) => [`DROP TRIGGER ${table}_line_item`, createTrigger(table)]),
  // Local items: what they keep for themselves, and the numbering of their keys per repository.
  `ALTER TABLE line_items ADD COLUMN size TEXT`,
  `ALTER TABLE line_items ADD COLUMN closed_at INTEGER`,
  `ALTER TABLE line_items ADD COLUMN close_reason TEXT`,
  `ALTER TABLE line_items ADD COLUMN published_id TEXT`,
  `CREATE TABLE line_item_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    line_item TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE local_keys (repo TEXT PRIMARY KEY, last INTEGER NOT NULL)`,
  // The source a project's new items get unless the one creating them chooses. A project with no row
  // uses its tracker, as it did before.
  `CREATE TABLE repo_sources (repo TEXT PRIMARY KEY, source TEXT NOT NULL)`,
];

/** The tracker an issue is in, from its id as SQL: a number is GitHub's, `L<n>` is local, and any other key is Jira's. */
const SOURCE_OF_ISSUE = (issue: string) =>
  `CASE WHEN ${issue} GLOB '*[^0-9]*' THEN (CASE WHEN ${issue} GLOB 'L[0-9]*' AND ${issue} NOT GLOB 'L*[^0-9]*' THEN 'local' ELSE 'jira' END) ELSE 'github' END`;

/**
 * An item made for a row that has none takes its tracker from its id: a repository has no tracker
 * binding any more. Run after the migrations that made the triggers.
 */
export const SOURCE_BY_ID_MIGRATIONS: string[] = ISSUE_TABLES.flatMap((table) => [
  `DROP TRIGGER ${table}_line_item`,
  `CREATE TRIGGER ${table}_line_item AFTER INSERT ON ${table}
    WHEN NEW.line_item IS NULL AND NEW.repo IS NOT NULL AND NEW.issue IS NOT NULL
    BEGIN
      INSERT INTO line_items (id, source, repo, issue, created_at)
        SELECT ${NEW_ID}, ${SOURCE_OF_ISSUE("NEW.issue")}, NEW.repo, NEW.issue, CAST(strftime('%s','now') AS INTEGER) * 1000
        WHERE NOT EXISTS (SELECT 1 FROM line_items WHERE repo = NEW.repo AND issue = NEW.issue);
      UPDATE ${table} SET line_item = (SELECT id FROM line_items WHERE repo = NEW.repo AND issue = NEW.issue)
        WHERE rowid = NEW.rowid;
    END`,
]);

/**
 * Global identity and place of an item, added to `line_items` (which already is the table of work
 * items: source is the tracker, repo may be null). Statements are only ever appended, and this list
 * goes last of all of them.
 */
export const IDENTITY_MIGRATIONS: string[] = [
  // Stored, unique, for branch names, CLI arguments and file names; never parsed back.
  `ALTER TABLE line_items ADD COLUMN slug TEXT`,
  `CREATE UNIQUE INDEX line_items_slug ON line_items (slug) WHERE slug IS NOT NULL`,
  // The per-repo id the item had before ids were global.
  `ALTER TABLE line_items ADD COLUMN legacy_id TEXT`,
  `UPDATE line_items SET legacy_id = issue WHERE issue IS NOT NULL`,
  // The tracker's own issue type, as text; not interpreted yet.
  `ALTER TABLE line_items ADD COLUMN kind TEXT`,
  // A cache of the tracker's own parent link, refreshed on each sync.
  `ALTER TABLE line_items ADD COLUMN parent_id TEXT`,
  // Order among the items of one parent; the top level is the one global Queue.
  `ALTER TABLE line_items ADD COLUMN position INTEGER`,
  // The bb project of the item's Design and Lead threads, where it is not its repo's.
  `ALTER TABLE line_items ADD COLUMN home_project TEXT`,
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
  size: Size | null;
  closed_at: number | null;
  close_reason: "completed" | "not planned" | null;
  published_id: string | null;
  slug: string | null;
  parent_id: string | null;
  position: number | null;
  home_project: string | null;
}

const toItem = (row: Row): LineItem => ({
  id: row.id,
  source: row.source,
  ref: row.source !== "local" && row.repo !== null && row.issue !== null ? { repo: row.repo, id: row.issue } : null,
  key: row.repo !== null && row.issue !== null ? { repo: row.repo, id: row.issue } : null,
  stage: row.stage,
  aside: row.aside === 1,
  abandoned: row.abandoned === 1,
  title: row.title,
  body: row.body,
  seeded: row.seeded === 1,
  createdAt: row.created_at,
  size: row.size,
  closedAt: row.closed_at,
  closeReason: row.close_reason,
  publishedId: row.published_id,
  slug: row.slug,
  parentId: row.parent_id,
  position: row.position,
  homeProject: row.home_project,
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
  function importIssue(
    source: Exclude<LineItemSource, "local">,
    repo: string,
    issueId: string,
    issue: Pick<IssueSeed, "stage" | "aside" | "abandoned">,
  ): LineItem {
    const ref = { repo, id: issueId };
    const found = byRef(ref);
    if (found?.seeded) return found;
    const seeded = { stage: issue.stage, aside: issue.aside ? 1 : 0, abandoned: issue.abandoned ? 1 : 0 };
    if (!found) {
      const id = newId();
      db.prepare(
        `INSERT INTO line_items (id, source, repo, issue, stage, aside, abandoned, seeded, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(id, source, repo, issueId, seeded.stage, seeded.aside, seeded.abandoned, now());
      return get(id)!;
    }
    // A stage already known, such as the one a set-aside issue was in, is kept.
    db.prepare("UPDATE line_items SET stage = COALESCE(stage, ?), aside = ?, abandoned = ?, source = ?, seeded = 1 WHERE id = ?")
      .run(seeded.stage, found.aside ? 1 : seeded.aside, seeded.abandoned, source, found.id);
    return get(found.id)!;
  }

  /**
   * An item with no tracker, which keeps its own title and body. Its key, `L<n>`, is only the
   * internal one of the tables keyed by (repo, issue): it is no reference to a tracker's issue.
   */
  function createLocal(repo: string, title: string, body: string): LineItem {
    const id = newId();
    const issue = db.transaction(() => {
      db.prepare("INSERT INTO local_keys (repo, last) VALUES (?, 1) ON CONFLICT(repo) DO UPDATE SET last = last + 1").run(repo);
      const { last } = db.prepare("SELECT last FROM local_keys WHERE repo = ?").get(repo) as { last: number };
      const key = `L${last}`;
      db.prepare(
        "INSERT INTO line_items (id, source, repo, issue, stage, title, body, seeded, created_at) VALUES (?, 'local', ?, ?, 'talking', ?, ?, 1, ?)",
      ).run(id, repo, key, title, body, now());
      return key;
    })();
    markLocal(repo, issue);
    return get(id)!;
  }

  /** The local items of a repository, oldest first. */
  function locals(repo: string): LineItem[] {
    return (db.prepare("SELECT * FROM line_items WHERE source = 'local' AND repo = ? ORDER BY created_at, rowid").all(repo) as Row[])
      .map(toItem);
  }

  /** Tells `dialectFor` which keys are local, as the database says. */
  function loadLocals(): void {
    for (const { repo, issue } of db.prepare("SELECT repo, issue FROM line_items WHERE source = 'local' AND repo IS NOT NULL").all() as Array<{ repo: string; issue: string }>) {
      markLocal(repo, issue);
    }
  }

  const localOnly = (id: string): LineItem => {
    const item = get(id);
    if (item?.source !== "local") throw new Error("Only a local item keeps its own content.");
    return item;
  };

  function setBody(id: string, body: string): void {
    localOnly(id);
    db.prepare("UPDATE line_items SET body = ? WHERE id = ?").run(body, id);
  }

  function setTitle(id: string, title: string): void {
    localOnly(id);
    db.prepare("UPDATE line_items SET title = ? WHERE id = ?").run(title, id);
  }

  function setSize(id: string, size: Size): void {
    localOnly(id);
    db.prepare("UPDATE line_items SET size = ? WHERE id = ?").run(size, id);
  }

  function addComment(id: string, body: string): void {
    localOnly(id);
    db.prepare("INSERT INTO line_item_comments (line_item, body, created_at) VALUES (?, ?, ?)").run(id, body, now());
  }

  function comments(id: string): LocalComment[] {
    return (db.prepare("SELECT body, created_at FROM line_item_comments WHERE line_item = ? ORDER BY id").all(id) as Array<{ body: string; created_at: number }>)
      .map((row) => ({ body: row.body, createdAt: row.created_at }));
  }

  /** Ends a local item: it is done, and closed with the reason. */
  function closeLocal(id: string, reason: "completed" | "not planned"): void {
    localOnly(id);
    db.prepare("UPDATE line_items SET closed_at = COALESCE(closed_at, ?), close_reason = ? WHERE id = ?").run(now(), reason, id);
  }

  /** The id of the issue published for the item, written down before anything else moves. */
  function recordPublished(id: string, issueId: string): void {
    localOnly(id);
    db.prepare("UPDATE line_items SET published_id = ? WHERE id = ?").run(issueId, id);
  }

  /**
   * Moves a local item onto the issue made for it, in one transaction: the item takes the
   * reference and the source, and every table keyed by issue follows from its local key to the
   * new id. It keeps its own id, and what it kept for itself is dropped, as the tracker has it now.
   */
  function relink(id: string, source: Exclude<LineItemSource, "local">, issueId: string): LineItem {
    const item = localOnly(id);
    const { repo, id: key } = item.key!;
    db.transaction(() => {
      for (const table of ISSUE_TABLES) {
        db.prepare(`UPDATE ${table} SET issue = ? WHERE repo = ? AND issue = ?`).run(issueId, repo, key);
      }
      for (const table of PARENT_TABLES) {
        db.prepare(`UPDATE ${table} SET parent = ? WHERE repo = ? AND parent = ?`).run(issueId, repo, key);
      }
      db.prepare(
        `UPDATE line_items SET source = ?, issue = ?, published_id = NULL, title = NULL, body = NULL, size = NULL,
           closed_at = NULL, close_reason = NULL WHERE id = ?`,
      ).run(source, issueId, id);
      db.prepare("DELETE FROM line_item_comments WHERE line_item = ?").run(id);
    })();
    unmarkLocal(repo, key);
    return get(id)!;
  }

  // Whatever sets the state also ends the one seeding from the tracker.
  function setStage(id: string, stage: Stage | null, flags: { aside?: boolean; abandoned?: boolean } = {}): void {
    db.prepare("UPDATE line_items SET stage = ?, aside = ?, abandoned = ?, seeded = 1 WHERE id = ?")
      .run(stage, flags.aside ? 1 : 0, flags.abandoned ? 1 : 0, id);
  }

  /** Sets the item aside from the stage it is in, which it keeps for resuming. */
  const setAside = (id: string): void => setStage(id, get(id)?.stage ?? null, { aside: true });

  /** Takes it back out of aside, into `stage`. */
  const resume = (id: string, stage: Stage): void => setStage(id, stage);

  /** Ends the item, which keeps the stage it was set aside from. */
  const abandon = (id: string): void => setStage(id, get(id)?.stage ?? null, { abandoned: true });

  /**
   * The item of an issue, made when it has none. A new one has no stage and
   * will not be shown until it is given one.
   */
  function ensure(source: Exclude<LineItemSource, "local">, ref: LineItemRef): LineItem {
    return byRef(ref) ?? importIssue(source, ref.repo, ref.id, { stage: null, aside: false, abandoned: false });
  }

  /** The source new items of the project get: `local` when it says so, else the project's tracker. */
  function defaultSource(repo: string, tracker: Exclude<LineItemSource, "local">): LineItemSource {
    const row = db.prepare("SELECT source FROM repo_sources WHERE repo = ?").get(repo.toLowerCase()) as { source: string } | undefined;
    return row?.source === "local" ? "local" : tracker;
  }

  function setDefaultSource(repo: string, source: LineItemSource): void {
    if (source === "local") db.prepare("INSERT OR REPLACE INTO repo_sources (repo, source) VALUES (?, 'local')").run(repo.toLowerCase());
    else db.prepare("DELETE FROM repo_sources WHERE repo = ?").run(repo.toLowerCase());
  }

  const slugTaken = (slug: string) =>
    db.prepare("SELECT 1 FROM line_items WHERE slug = ?").get(slug) !== undefined;

  /** The item's slug, made and stored on first use. */
  function slugOf(item: LineItem): string {
    if (item.slug) return item.slug;
    const key = item.key;
    const slug = uniqueSlug(item.source, key?.repo ?? "", key?.id ?? item.id, slugTaken);
    db.prepare("UPDATE line_items SET slug = ? WHERE id = ? AND slug IS NULL").run(slug, item.id);
    return get(item.id)!.slug ?? slug;
  }

  /** Gives every item a slug and a legacy id. Safe to run again. */
  function backfillIdentity(): void {
    const rows = db.prepare("SELECT * FROM line_items WHERE slug IS NULL ORDER BY created_at, rowid").all() as Row[];
    db.transaction(() => {
      for (const row of rows) slugOf(toItem(row));
      db.prepare("UPDATE line_items SET legacy_id = issue WHERE legacy_id IS NULL AND issue IS NOT NULL").run();
    })();
  }

  /**
   * The item a slug, a display id (`owner/repo#12`), a local `local-<n>` or a tracker key names, or
   * null. A bare number or `L<n>` belongs to the caller's repo and is not this function's.
   */
  function resolve(value: string, callerRepo?: string): { repo: string; id: string } | null {
    const text = value.trim();
    const github = parseGithubDisplay(text);
    if (github) return github;
    const bySlug = db.prepare("SELECT * FROM line_items WHERE slug = ?").get(text.toLowerCase()) as Row | undefined
      ?? db.prepare("SELECT * FROM line_items WHERE slug = ?").get(text) as Row | undefined;
    if (bySlug?.repo && bySlug.issue) return { repo: bySlug.repo, id: bySlug.issue };
    const local = /^local-(\d+)$/i.exec(text);
    if (local && callerRepo) {
      const own = byRef({ repo: callerRepo, id: `L${local[1]}` });
      if (own?.source === "local") return { repo: callerRepo, id: `L${local[1]}` };
    }
    if (/^[A-Za-z][A-Za-z0-9_]+-[1-9]\d*$/.test(text)) {
      const key = text.toUpperCase();
      const found = db.prepare("SELECT repo, issue FROM line_items WHERE source = 'jira' AND issue = ? AND repo IS NOT NULL")
        .all(key) as Array<{ repo: string; issue: string }>;
      const own = found.find((row) => row.repo.toLowerCase() === callerRepo?.toLowerCase()) ?? found[0];
      if (own) return { repo: own.repo, id: own.issue };
    }
    return null;
  }

  /** Records that `child` is under `parent` in its tracker, for items that exist. A loop or a too deep chain is ignored. */
  function setParent(child: LineItemRef, parent: LineItemRef | null): void {
    const item = byRef(child);
    if (!item) return;
    const parentItem = parent ? byRef(parent) : null;
    if (parent && !parentItem) return;
    if (parentItem) {
      let depth = 1;
      for (let up: LineItem | null = parentItem; up; up = up.parentId ? get(up.parentId) : null, depth++) {
        if (up.id === item.id || depth >= MAX_DEPTH) return;
      }
    }
    db.prepare("UPDATE line_items SET parent_id = ? WHERE id = ? AND parent_id IS NOT ?")
      .run(parentItem?.id ?? null, item.id, parentItem?.id ?? null);
  }

  return {
    slugOf, backfillIdentity, resolve, setParent,
    defaultSource, setDefaultSource, get, byRef, importIssue, createLocal, locals, loadLocals, setBody, setTitle, setSize, addComment, comments, closeLocal,
    recordPublished, relink, setStage, setAside, resume, abandon, ensure,
  };
}
