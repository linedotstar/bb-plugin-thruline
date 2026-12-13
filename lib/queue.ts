// Priority order and approved issues whose work has not started. Both live only in the
// plugin database: GitHub issues have no order of their own.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export interface Approval {
  issue: number;
  project_id: string;
}

export function createQueue(db: ReturnType<BbPluginApi["storage"]["database"]>) {
  const order = (repo: string): number[] =>
    (db.prepare("SELECT issue FROM priorities WHERE repo = ? ORDER BY position").all(repo) as Array<{ issue: number }>)
      .map((row) => row.issue);

  /** Puts issues that have no priority yet at the bottom, oldest first. */
  function rank(repo: string, numbers: number[]): void {
    const insert = db.prepare(
      `INSERT OR IGNORE INTO priorities (repo, issue, position)
       SELECT ?, ?, COALESCE(MAX(position), 0) + 1 FROM priorities WHERE repo = ?`,
    );
    db.transaction(() => {
      for (const number of [...numbers].sort((a, b) => a - b)) insert.run(repo, number, repo);
    })();
  }

  /** Gives an issue the target's place; the issues between them shift by one. */
  function move(repo: string, number: number, target: number): void {
    rank(repo, [number, target]);
    const numbers = order(repo);
    const to = numbers.indexOf(target);
    numbers.splice(numbers.indexOf(number), 1);
    numbers.splice(to, 0, number);
    const update = db.prepare("UPDATE priorities SET position = ? WHERE repo = ? AND issue = ?");
    db.transaction(() => numbers.forEach((issue, index) => update.run(index + 1, repo, issue)))();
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

  function approve(repo: string, number: number, projectId: string): void {
    rank(repo, [number]);
    db.prepare("INSERT OR REPLACE INTO approvals (repo, issue, project_id) VALUES (?, ?, ?)").run(repo, number, projectId);
  }

  const unapprove = (repo: string, number: number) =>
    db.prepare("DELETE FROM approvals WHERE repo = ? AND issue = ?").run(repo, number).changes > 0;

  return { order, rank, move, approved, approvedRepos, approve, unapprove };
}
