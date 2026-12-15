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

  return { order, rank, move, approved, approvedRepos, approve, unapprove };
}
