// Priority order and approved issues whose work has not started. Both live only in the
// plugin database: the tracker's issues have no order of their own.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { dialectFor } from "./dialect";

export interface Approval {
  issue: string;
  project_id: string;
}

export function createQueue(db: ReturnType<BbPluginApi["storage"]["database"]>) {
  const order = (repo: string): string[] =>
    (db.prepare("SELECT issue FROM priorities WHERE repo = ? ORDER BY position").all(repo) as Array<{ issue: string }>)
      .map((row) => row.issue);

  /** Puts issues that have no priority yet at the bottom, oldest first. */
  function rank(repo: string, ids: string[]): void {
    const insert = db.prepare(
      `INSERT OR IGNORE INTO priorities (repo, issue, position)
       SELECT ?, ?, COALESCE(MAX(position), 0) + 1 FROM priorities WHERE repo = ?`,
    );
    db.transaction(() => {
      for (const id of [...ids].sort(dialectFor(repo).compareIds)) insert.run(repo, id, repo);
    })();
  }

  /** Gives an issue the target's place; the issues between them shift by one. */
  function move(repo: string, id: string, target: string): void {
    rank(repo, [id, target]);
    const ids = order(repo);
    const to = ids.indexOf(target);
    ids.splice(ids.indexOf(id), 1);
    ids.splice(to, 0, id);
    const update = db.prepare("UPDATE priorities SET position = ? WHERE repo = ? AND issue = ?");
    db.transaction(() => ids.forEach((issue, index) => update.run(index + 1, repo, issue)))();
  }

  /** Approved issues that are blocked or failed to start, highest priority first. */
  const approved = (repo: string) =>
    db
      .prepare(
        `SELECT a.issue, a.project_id FROM approvals a
         JOIN priorities p ON p.repo = a.repo AND p.issue = a.issue
         WHERE a.repo = ? ORDER BY p.position`,
      )
      .all(repo) as Approval[];

  const approvedRepos = () =>
    (db.prepare("SELECT DISTINCT repo FROM approvals").all() as Array<{ repo: string }>).map((row) => row.repo);

  function approve(repo: string, id: string, projectId: string): void {
    rank(repo, [id]);
    db.prepare("INSERT OR REPLACE INTO approvals (repo, issue, project_id) VALUES (?, ?, ?)").run(repo, id, projectId);
  }

  const unapprove = (repo: string, id: string) =>
    db.prepare("DELETE FROM approvals WHERE repo = ? AND issue = ?").run(repo, id).changes > 0;

  // The order of the Queue across repos: `position` of the items with no parent.
  /** Gives the items that have no place in the Queue yet one at the bottom, in the order given. */
  function rankGlobal(repo: string, ids: string[]): void {
    const give = db.prepare(
      `UPDATE line_items SET position = (SELECT COALESCE(MAX(position), 0) + 1 FROM line_items WHERE parent_id IS NULL)
       WHERE repo = ? COLLATE NOCASE AND issue = ? AND position IS NULL AND parent_id IS NULL`,
    );
    db.transaction(() => {
      for (const id of ids) give.run(repo, id);
    })();
  }

  /** Each item's place in the Queue, by `repo#id`, for those that have one. */
  function places(): Map<string, number> {
    const rows = db.prepare(
      "SELECT repo, issue, position FROM line_items WHERE position IS NOT NULL AND repo IS NOT NULL AND issue IS NOT NULL",
    ).all() as Array<{ repo: string; issue: string; position: number }>;
    return new Map(rows.map((row) => [`${row.repo.toLowerCase()}#${row.issue}`, row.position]));
  }

  /** Gives an item the target's place in the Queue, whatever repo each is in; the ones between shift by one. */
  function moveGlobal(from: { repo: string; id: string }, to: { repo: string; id: string }): void {
    rankGlobal(from.repo, [from.id]);
    rankGlobal(to.repo, [to.id]);
    const rows = db.prepare(
      "SELECT id, repo, issue FROM line_items WHERE position IS NOT NULL AND parent_id IS NULL ORDER BY position, rowid",
    ).all() as Array<{ id: string; repo: string; issue: string }>;
    const same = (row: { repo: string; issue: string }, at: { repo: string; id: string }) =>
      row.repo.toLowerCase() === at.repo.toLowerCase() && row.issue === at.id;
    const moving = rows.findIndex((row) => same(row, from));
    const target = rows.findIndex((row) => same(row, to));
    if (moving < 0 || target < 0) return;
    // Taking the target's place, as `move` does: down passes it, up goes before it.
    rows.splice(target, 0, ...rows.splice(moving, 1));
    const update = db.prepare("UPDATE line_items SET position = ? WHERE id = ?");
    db.transaction(() => rows.forEach((other, index) => update.run(index + 1, other.id)))();
  }

  return { order, rank, move, approved, approvedRepos, approve, unapprove, rankGlobal, places, moveGlobal };
}
