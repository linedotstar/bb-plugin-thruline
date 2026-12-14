// History the stats need that GitHub and the other tables cannot give later:
// each stretch of time a unit of work needed the user outside approving a design
// and reviewing a pull request, and when the user approved. Nothing here is
// deleted when an issue closes.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { QUESTION } from "./labels";
import type { InterruptionRecord } from "./stats";

export type Category = "question" | "stalled" | "failed" | "loop" | "other";

/** How the reason ends for a thread that is asking the user something. */
export const WAITING = "is waiting on you";

/** The category of a reason a card gives for needing the user. */
export function categoryOf(reason: string): Category {
  if (reason === QUESTION || reason.endsWith(WAITING)) return "question";
  if (/ thread (is gone|failed)$/.test(reason)) return "failed";
  // The last three are said of a Build thread that sits idle.
  if (/ stalled$|^(Conflict not resolved|Checks still failing|Comments not answered)$/.test(reason)) return "stalled";
  if (/ blocking reviews$|^(Checks failed on|Bot comments after) /.test(reason)) return "loop";
  return "other";
}

export interface Needs {
  issue: string;
  /** The issue this unit is a sub-issue of, or null. */
  parent: string | null;
  /** Why it needs the user now, the first of each category counting. */
  reasons: string[];
}

interface OpenRow {
  id: number;
  issue: string;
  category: Category;
  reason: string;
}

export function createInterruptions(db: ReturnType<BbPluginApi["storage"]["database"]>) {
  /** The repositories with a row still open. */
  const repos = (): string[] =>
    (db.prepare("SELECT DISTINCT repo FROM interruptions WHERE ended_at IS NULL").all() as Array<{ repo: string }>)
      .map((row) => row.repo);

  /**
   * Records what needs the user in a repository now: a row opens when a unit
   * first has a category and closes once it no longer does.
   */
  function record(repo: string, units: Needs[]): void {
    const key = (issue: string, category: Category) => `${issue} ${category}`;
    const wanted = new Map<string, Omit<OpenRow, "id"> & { parent: string | null }>();
    for (const { issue, parent, reasons } of units) {
      for (const reason of reasons) {
        const category = categoryOf(reason);
        if (!wanted.has(key(issue, category))) wanted.set(key(issue, category), { issue, parent, category, reason });
      }
    }
    db.transaction(() => {
      const now = Date.now();
      const open = db
        .prepare("SELECT rowid AS id, issue, category, reason FROM interruptions WHERE repo = ? AND ended_at IS NULL")
        .all(repo) as OpenRow[];
      for (const row of open) {
        const found = wanted.get(key(row.issue, row.category));
        wanted.delete(key(row.issue, row.category));
        if (!found) db.prepare("UPDATE interruptions SET ended_at = ? WHERE rowid = ?").run(now, row.id);
        else if (found.reason !== row.reason) {
          db.prepare("UPDATE interruptions SET reason = ? WHERE rowid = ?").run(found.reason, row.id);
        }
      }
      for (const { issue, parent, category, reason } of wanted.values()) {
        db.prepare(
          "INSERT INTO interruptions (repo, issue, parent, category, reason, started_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(repo, issue, parent, category, reason, now);
      }
    })();
  }

  /** The user approved an issue or a subtask. */
  function approved(repo: string, id: string): void {
    db.prepare("INSERT INTO approval_times (repo, issue, at) VALUES (?, ?, ?)").run(repo, id, Date.now());
  }

  /** When the user approved each issue or subtask. */
  function approvals(repo: string): Map<string, number[]> {
    const found = new Map<string, number[]>();
    const rows = db.prepare("SELECT issue, at FROM approval_times WHERE repo = ?").all(repo);
    for (const { issue, at } of rows as Array<{ issue: string; at: number }>) {
      found.set(issue, [...(found.get(issue) ?? []), at]);
    }
    return found;
  }

  /** Every interruption of the repository, open ones included. */
  const all = (repo: string): InterruptionRecord[] =>
    db.prepare(
      `SELECT issue, parent, category, started_at AS startedAt, ended_at AS endedAt
       FROM interruptions WHERE repo = ?`,
    ).all(repo) as InterruptionRecord[];

  const since = (): number => (db.prepare("SELECT since FROM recording").get() as { since: number }).since;

  return { repos, record, approved, approvals, all, since };
}
