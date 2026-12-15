// The one worktree of an issue. The first thread started for the issue or one of
// its subtasks has bb create it; later ones reuse it. Only threads the plugin
// starts are recorded, so a hand-attached thread's environment, such as the main
// checkout, is never taken over.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { issueLabel } from "./dialect";

interface WorktreeRow {
  /** The thread that had it created. */
  thread_id: string;
  /** Null until bb has finished preparing it, which may change the id. */
  environment_id: string | null;
}

/** Null for something bb no longer has. Other failures are tried again later. */
const found = <T>(work: Promise<T>): Promise<T | null> =>
  work.catch((error: { status?: number }) => {
    if (error.status === 404) return null;
    throw error;
  });

export function createWorktrees(bb: BbPluginApi, db: ReturnType<BbPluginApi["storage"]["database"]>) {
  const rowOf = (repo: string, issue: string) =>
    db.prepare("SELECT thread_id, environment_id FROM worktrees WHERE repo = ? AND issue = ?").get(repo, issue) as
      | WorktreeRow
      | undefined;

  /** Remembers that this thread had the issue's worktree created, unless one is already known. */
  function created(repo: string, issue: string, threadId: string): void {
    db.prepare("INSERT OR IGNORE INTO worktrees (repo, issue, thread_id) VALUES (?, ?, ?)").run(repo, issue, threadId);
  }

  function forget(repo: string, issue: string): null {
    db.prepare("DELETE FROM worktrees WHERE repo = ? AND issue = ?").run(repo, issue);
    return null;
  }

  /**
   * The environment to reuse for the issue, or null when the next thread has to
   * create one. Throws while the first one is still being prepared.
   */
  async function find(repo: string, issue: string, projectId: string): Promise<string | null> {
    const row = rowOf(repo, issue);
    if (!row) return null;
    const notReady = () => new Error(`The worktree of ${issueLabel(issue)} is not ready yet.`);
    let environmentId = row.environment_id;
    if (!environmentId) {
      const creator = await found(bb.sdk.threads.get({ threadId: row.thread_id }));
      environmentId = creator?.environmentId ?? null;
      if (!environmentId) {
        // It will never get one.
        if (!creator || creator.status === "error" || creator.archivedAt !== null || creator.deletedAt !== null) {
          return forget(repo, issue);
        }
        throw notReady();
      }
    }
    const environment = await found(bb.sdk.environments.get({ environmentId }));
    if (
      !environment || environment.projectId !== projectId ||
      environment.status === "destroyed" || environment.status === "error" ||
      environment.lifecycle.phase === "teardown" || environment.lifecycle.phase === "destroyed"
    ) {
      return forget(repo, issue);
    }
    if (!row.environment_id) {
      if (environment.status !== "ready") throw notReady();
      // Its first thread was moved elsewhere, perhaps to the main checkout.
      if (!environment.managed || !environment.isWorktree) return forget(repo, issue);
      db.prepare("UPDATE worktrees SET environment_id = ? WHERE repo = ? AND issue = ?").run(environmentId, repo, issue);
    }
    return environmentId;
  }

  return { find, created };
}
