// Setting an issue aside and resuming it. GitHub's label says that an issue is
// set aside; the table only records the stage it was in and the threads that
// were stopped, so that resuming can put both back.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { OpenStage } from "./board";
import { busy, type UnitThread } from "./cleanup";
import type { createQueue } from "./queue";
import { resumedMessage, resumedReviewMessage } from "./roles";
import type { githubTracker, IssueData } from "./tracker";

interface AsideRow {
  repo: string;
  issue: string;
  /** The stage it was set aside from. */
  stage: OpenStage;
  /** The threads that were stopped, as a JSON list. */
  stopped: string;
  since: number;
}

interface AsideDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  tracker: ReturnType<typeof githubTracker>;
  queue: ReturnType<typeof createQueue>;
  changed(): void;
  serial<T>(repo: string, id: string, work: () => Promise<T>): Promise<T>;
  /** The issue and its sub-issues, and the threads of them that are not archived. */
  unitThreads(repo: string, issue: IssueData): Promise<{ ids: string[]; threads: UnitThread[] }>;
  queueMessage(threadId: string, text: string): void;
  flush(): Promise<void>;
  forgetError(repo: string, id: string): void;
}

export const asideError = (id: string): Error => new Error(`#${id} is set aside.`);

/** Approved work, which is resumed to Ready and starts again once it is approved. */
const wasApproved = (row: AsideRow | undefined): boolean => row?.stage === "building" || row?.stage === "review";

export function createAside({
  bb, db, tracker, queue, changed, serial, unitThreads, queueMessage, flush, forgetError,
}: AsideDeps) {
  const rowOf = (repo: string, id: string) =>
    db.prepare("SELECT * FROM aside WHERE repo = ? AND issue = ?").get(repo, id) as AsideRow | undefined;
  const save = (repo: string, id: string, stage: OpenStage, stopped: readonly string[]) =>
    db.prepare("INSERT OR REPLACE INTO aside (repo, issue, stage, stopped, since) VALUES (?, ?, ?, ?, ?)").run(
      repo, id, stage, JSON.stringify(stopped), Date.now(),
    );
  const remove = (repo: string, id: string) =>
    db.prepare("DELETE FROM aside WHERE repo = ? AND issue = ?").run(repo, id);

  /**
   * True while nothing may be sent about an issue: it is set aside, or it was
   * resumed from approved work that has not been approved again. `issue` is the
   * top-level one, as GitHub has it now.
   */
  const paused = (repo: string, issue: IssueData): boolean =>
    issue.aside || (issue.stage === "ready" && wasApproved(rowOf(repo, issue.id)));

  /** As `paused`, for the unit a thread works on. */
  async function holds(repo: string, id: string): Promise<boolean> {
    const issue = await tracker.view(repo, id);
    return paused(repo, issue.parent === null ? issue : await tracker.view(repo, issue.parent));
  }

  /**
   * Whether an issue read a while ago has been set aside since. GitHub is only
   * asked about one that Thruline has set aside before.
   */
  async function setAsideSince(repo: string, issue: IssueData): Promise<boolean> {
    return issue.aside || (rowOf(repo, issue.id) !== undefined && (await tracker.view(repo, issue.id)).aside);
  }

  /** Nothing that waited through the pause counts as stalled because of it. */
  function restartClocks(repo: string, ids: readonly string[]): void {
    const now = Date.now();
    const restart = (table: string, column: string, id: string, only = "") =>
      db.prepare(`UPDATE ${table} SET ${column} = ? WHERE repo = ? AND issue = ?${only}`).run(now, repo, id);
    db.transaction(() => {
      for (const id of ids) {
        restart("reviews", "created_at", id, " AND verdict IS NULL");
        restart("reviews", "applied_at", id, " AND applied_at IS NOT NULL");
        restart("events", "delivered_at", id, " AND delivered_at IS NOT NULL");
        for (const table of ["builds", "leads", "subtasks", "consults", "questions"]) restart(table, "since", id);
      }
    })();
  }

  const unitIds = (repo: string, issue: IssueData): string[] => [
    ...new Set([
      issue.id,
      ...issue.subIssues.filter((sub) => sub.local).map((sub) => sub.id),
      ...(db.prepare("SELECT issue FROM builds WHERE repo = ? AND parent = ?").all(repo, issue.id) as Array<{
        issue: string;
      }>).map((row) => row.issue),
    ]),
  ];

  /** Tells the Design threads that were stopped to go on. */
  function continueDesigners(repo: string, row: AsideRow): void {
    const thread = db.prepare("SELECT issue FROM threads WHERE thread_id = ? AND repo = ? AND role = 'design'");
    for (const threadId of JSON.parse(row.stopped) as string[]) {
      const found = thread.get(threadId, repo) as { issue: string } | undefined;
      if (found) queueMessage(threadId, resumedMessage({ repo, id: found.issue }));
    }
  }

  /** The issue was approved again. Called once it is in Building. */
  function approved(repo: string, issue: IssueData): void {
    const row = rowOf(repo, issue.id);
    if (!row) return;
    const ids = unitIds(repo, issue);
    db.transaction(() => {
      continueDesigners(repo, row);
      for (const id of ids) {
        const unfinished = db
          .prepare("SELECT sha, thread_id FROM reviews WHERE repo = ? AND issue = ? AND verdict IS NULL")
          .all(repo, id) as Array<{ sha: string; thread_id: string }>;
        const parent = id === issue.id ? null : issue.id;
        for (const { sha, thread_id } of unfinished) {
          queueMessage(thread_id, resumedReviewMessage({ repo, id, parent }, sha));
        }
      }
      restartClocks(repo, ids);
      remove(repo, issue.id);
    })();
  }

  /**
   * Takes a thread's messages from Thruline out of bb's queue and puts them in
   * the outbox, which holds them. bb would otherwise send them after a turn the
   * user starts.
   */
  async function unqueue(threadId: string): Promise<void> {
    const queued = await bb.sdk.threads.queuedMessages.list({ threadId });
    for (const message of queued) {
      if (message.originPluginId !== bb.pluginId) continue;
      await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: message.id });
      const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      if (text) queueMessage(threadId, text);
    }
  }

  /** Stops the threads and returns those that were working, and the titles of those that could not be. */
  async function stop(threads: UnitThread[]): Promise<{ stopped: string[]; failed: string[] }> {
    const stopped: string[] = [];
    const failed: string[] = [];
    for (const thread of threads) {
      // bb pauses queued messages at a stop, so this failing does not keep the thread from being stopped.
      await unqueue(thread.id).catch((error) => bb.log.warn(`queue of ${thread.id} not read: ${String(error)}`));
      if (!busy(thread)) continue;
      try {
        await bb.sdk.threads.stop({ threadId: thread.id });
        stopped.push(thread.id);
      } catch (error) {
        bb.log.warn(`${thread.id} not stopped: ${String(error)}`);
        failed.push(thread.title ?? thread.titleFallback ?? "Untitled thread");
      }
    }
    return { stopped, failed };
  }

  /** Runs `work` inside the chain of each unit, and then the outbox's, so nothing is started or sent meanwhile. */
  function alone<T>(repo: string, ids: readonly string[], work: () => Promise<T>): Promise<T> {
    const [first, ...rest] = ids;
    if (first === undefined) return serial("outbox", "queue", work);
    return serial(repo, first, () => alone(repo, rest, work));
  }

  /** Returns the titles of the threads that could not be stopped. The issue is set aside either way. */
  function setAside(repo: string, id: string): Promise<{ failed: string[] }> {
    return serial(repo, id, async () => {
      const issue = await tracker.view(repo, id);
      if (issue.parent !== null) throw new Error(`#${id} is a sub-issue of #${issue.parent}. Set that one aside.`);
      if (!issue.open) throw new Error(`#${id} is closed.`);
      if (issue.aside) return { failed: [] };
      const { stage } = issue;
      if (stage === null || stage === "done") throw new Error(`#${id} is not in the list.`);
      const { ids, threads } = await unitThreads(repo, issue);
      return alone(repo, ids.filter((other) => other !== id), async () => {
        const before = rowOf(repo, id);
        // Set aside again before it was approved: it is still approved work.
        const from = stage === "ready" && wasApproved(before) ? before!.stage : stage;
        const earlier = before ? (JSON.parse(before.stopped) as string[]) : [];
        save(repo, id, from, earlier);
        try {
          await tracker.setAside(repo, id);
        } catch (error) {
          if (before) save(repo, id, before.stage, earlier);
          else remove(repo, id);
          throw error;
        }
        queue.unapprove(repo, id);
        forgetError(repo, id);
        changed();
        const { stopped, failed } = await stop(threads);
        save(repo, id, from, [...new Set([...earlier, ...stopped])]);
        return { failed };
      });
    });
  }

  async function resume(repo: string, id: string): Promise<void> {
    await serial(repo, id, async () => {
      const issue = await tracker.view(repo, id);
      if (!issue.aside) throw new Error(`#${id} is not set aside.`);
      if (issue.parent !== null) throw new Error(`#${id} is a sub-issue of #${issue.parent}.`);
      const row = rowOf(repo, id);
      const again = wasApproved(row);
      queue.unapprove(repo, id);
      await tracker.setStage(repo, id, again ? "ready" : row?.stage ?? "talking");
      // Approved work keeps its record until it is approved, which finishes resuming it.
      if (row && !again) {
        db.transaction(() => {
          continueDesigners(repo, row);
          restartClocks(repo, unitIds(repo, issue));
          remove(repo, id);
        })();
      }
      changed();
    });
    await flush();
  }

  return { paused, holds, setAsideSince, approved, setAside, resume };
}
