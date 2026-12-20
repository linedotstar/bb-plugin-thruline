// What is left of a closed issue: its threads are archived, so bb removes their
// worktrees, and its merged local branches are deleted. The unit is a top-level
// issue with its sub-issues. A sub-issue closed while its issue is open has its own
// worktree archived by itself, and its branch is deleted with the issue's.
// Nothing on GitHub changes.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isLocal, issueLabel } from "./dialect";
import { threadState, type Role } from "./board";
import { repoFromRemote } from "./codehost";
import type { RunGit } from "./git";
import type { RunGh } from "./gh";
import { OPEN_LIMIT, type Snapshot } from "./store";
import type { IssueData, SubIssue, TrackerFor } from "./tracker";

/** How long after an issue is first seen closed it is cleaned up without being asked. */
export const CLEANUP_DELAY_MS = 10 * 60_000;

export const DIRTY_NOTE = "A worktree has uncommitted changes";
export const UNCHECKED_NOTE = "A worktree could not be checked for uncommitted changes";
export const FAILED_NOTE = "An archive call failed";

interface CleanupRow {
  repo: string;
  issue: string;
  /** When this closing was first seen, or the user last asked. It tells one from the next. */
  seen_at: number;
  threads_done_at: number | null;
  branches_done_at: number | null;
  /** Why something is left. */
  note: string | null;
  /** The user asked, so it is not only closes as completed that are retried. */
  asked: number;
  /** Branches that stay for good, as a JSON list. */
  kept: string;
  /** The stage the item was in when it was moved to done for a close outside Thruline. */
  reopen_stage: string | null;
}

/** A thread that was archived, or found archived, when its issue was cleaned up. */
export interface Archived {
  threadId: string;
  /** The issue or sub-issue it belonged to. */
  issue: string;
  role: Role;
  title: string;
}

export type UnitThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type Thread = UnitThread;

interface Target {
  thread: Thread;
  issue: string;
  role: Role;
}

export interface ArchiveResult {
  /** Working or waiting threads, which are archived once they are idle. */
  left: number;
  /** Environments whose threads are only archived once the user confirms. */
  unconfirmed: string[];
}

interface CleanupDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  trackerFor: TrackerFor;
  current(repo: string): Promise<Snapshot>;
  serial<T>(repo: string, id: string, work: () => Promise<T>): Promise<T>;
  changed(): void;
  /** Sets the item of an issue closed outside Thruline to done. Nothing is written to the tracker. */
  markDone(repo: string, id: string): void;
  /** Puts the item back in `stage` when it is still done, as after a reopening. */
  restoreStage(repo: string, id: string, stage: string): boolean;
  runGh: RunGh;
  runGit: RunGit;
}

/** GitHub says these about a commit it does not have. Other failures may pass. */
const UNKNOWN_COMMIT = /HTTP (404|410|422)/;

/** Working or waiting, or about to work. */
export const busy = (thread: Thread) =>
  thread.status === "pending" || ["working", "waiting"].includes(threadState(thread));

export function createCleanup({ bb, db, trackerFor, current, serial, changed, markDone, restoreStage, runGh, runGit }: CleanupDeps) {
  const recordOf = (repo: string, issue: string) =>
    db.prepare("SELECT * FROM cleanups WHERE repo = ? AND issue = ?").get(repo, issue) as CleanupRow | undefined;
  const forget = (repo: string, issue: string) =>
    db.prepare("DELETE FROM cleanups WHERE repo = ? AND issue = ?").run(repo, issue);

  /**
   * The issues anything is recorded about, of every repository. Closings count:
   * a reopening has to be noticed even when nothing else about the issue is left.
   */
  const candidates = () =>
    db.prepare(
      `SELECT repo, issue FROM threads WHERE tracked = 1 AND repo IS NOT NULL AND issue IS NOT NULL
       UNION SELECT repo, issue FROM leads UNION SELECT repo, issue FROM builds
       UNION SELECT repo, issue FROM worktrees UNION SELECT repo, issue FROM cleanups`,
    ).all() as Array<{ repo: string; issue: string }>;

  const PARENTS = ["builds", "subtasks", "consults", "questions"];

  function recordedParent(repo: string, id: string): string | null {
    for (const table of PARENTS) {
      const row = db.prepare(`SELECT parent FROM ${table} WHERE repo = ? AND issue = ? AND parent IS NOT NULL`)
        .get(repo, id) as { parent: string } | undefined;
      if (row) return row.parent;
    }
    return null;
  }

  /** The top-level issue an issue is cleaned up with. */
  function topOf(repo: string, id: string, { open, closed }: Snapshot): string {
    const listed = [...open, ...closed];
    const holder = listed.find((issue) => issue.subIssues.some((sub) => sub.local && sub.id === id));
    const found = listed.find((issue) => issue.id === id);
    if (found) return found.parent ?? holder?.id ?? id;
    return holder?.id ?? recordedParent(repo, id) ?? id;
  }

  /** The issue and its subtasks. */
  function unit(repo: string, issue: IssueData, open: IssueData[]): Set<string> {
    const ids = new Set([issue.id, ...issue.subIssues.filter((sub) => sub.local).map((sub) => sub.id)]);
    for (const table of PARENTS) {
      const rows = db.prepare(`SELECT issue FROM ${table} WHERE repo = ? AND parent = ?`).all(repo, issue.id) as Array<{
        issue: string;
      }>;
      // One that is open and no longer listed as a sub-issue has left the issue.
      for (const row of rows) if (!open.some((other) => other.id === row.issue)) ids.add(row.issue);
    }
    return ids;
  }

  /**
   * The threads to archive for these issues, children before their parents:
   * those linked to them and the threads under those. A child linked to another
   * issue is left out, with everything under it.
   */
  function targets(repo: string, ids: ReadonlySet<string>, threads: Thread[]): Target[] {
    const rows = new Map(
      (db.prepare(
        "SELECT thread_id, repo, issue, role FROM threads WHERE tracked = 1 AND issue IS NOT NULL ORDER BY updated_at DESC",
      ).all() as Array<{ thread_id: string; repo: string; issue: string; role: Role }>)
        .map((row) => [row.thread_id, row]),
    );
    const own = (row: { repo: string; issue: string }) => row.repo === repo && ids.has(row.issue);
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    const children = new Map<string, string[]>();
    for (const { id, parentThreadId } of threads) {
      if (parentThreadId) children.set(parentThreadId, [...(children.get(parentThreadId) ?? []), id]);
    }
    const found: Target[] = [];
    const seen = new Set<string>();
    function visit(id: string, issue: string, role: Role): void {
      if (seen.has(id)) return;
      seen.add(id);
      for (const child of children.get(id) ?? []) {
        const row = rows.get(child);
        if (!row) visit(child, issue, "helper");
        else if (own(row)) visit(child, row.issue, row.role);
      }
      const thread = byId.get(id);
      if (thread) found.push({ thread, issue, role });
    }
    for (const row of rows.values()) if (own(row)) visit(row.thread_id, row.issue, row.role);
    return found;
  }

  /** The issue and its subtasks, and the threads of them that are not archived, helpers included. */
  async function unitThreads(repo: string, issue: IssueData): Promise<{ ids: string[]; threads: Thread[] }> {
    const ids = unit(repo, issue, (await current(repo)).open);
    const threads = targets(repo, ids, await everyThread())
      .flatMap(({ thread }) => (thread.archivedAt === null ? [thread] : []));
    return { ids: [...ids], threads };
  }

  /** True while there is something the Archive button would archive. `threads` are those not archived. */
  const archivable = (repo: string, ids: ReadonlySet<string>, threads: Thread[]): boolean =>
    targets(repo, ids, threads).some(({ thread }) => thread.archivedAt === null && thread.pinnedAt === null);

  const note = (repo: string, issue: string): string | null => recordOf(repo, issue)?.note ?? null;

  /** What was archived for a repository's issues, latest linked first. */
  const archived = (repo: string) =>
    db.prepare(
      `SELECT a.thread_id AS threadId, a.issue, a.role, a.title FROM archived a
       LEFT JOIN threads t ON t.thread_id = a.thread_id
       WHERE a.repo = ? ORDER BY t.updated_at DESC`,
    ).all(repo) as Archived[];

  const closingOf = (threadId: string) =>
    (db.prepare("SELECT closing FROM archived WHERE thread_id = ?").get(threadId) as { closing: number } | undefined)
      ?.closing;

  function remember(repo: string, { thread, issue, role }: Target, closing: number): void {
    db.prepare(
      "INSERT OR REPLACE INTO archived (thread_id, repo, issue, role, title, closing) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(thread.id, repo, issue, role, thread.title ?? thread.titleFallback ?? "Untitled thread", closing);
  }

  async function everyThread(): Promise<Thread[]> {
    const limit = 200;
    const found: Thread[] = [];
    for (let offset = 0; ; offset += limit) {
      const page = await bb.sdk.threads.list({ includeHidden: true, limit, offset });
      found.push(...page);
      if (page.length < limit) return found;
    }
  }

  /** The machine the bb server, and so this plugin's git, runs on. */
  const thisHost = async () => (await bb.sdk.system.config()).primaryHostId;

  /** Why the environment's threads may not be archived, or null. Removing a worktree cannot be undone. */
  async function unsafe(environmentId: string): Promise<string | null> {
    try {
      const environment = await bb.sdk.environments.get({ environmentId });
      const { status, lifecycle, managed, path, hostId, additionalPaths = [] } = environment;
      // bb never removes the project checkout.
      if (status === "destroyed" || lifecycle.phase === "destroyed" || !managed) return null;
      if (!path || hostId !== (await thisHost())) return UNCHECKED_NOTE;
      for (const folder of [path, ...additionalPaths.map((other) => other.path)]) {
        const changes = await runGit([
          "-C", folder, "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain",
          "--untracked-files=normal",
        ]);
        if (changes.trim() !== "") return DIRTY_NOTE;
      }
      return null;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      bb.log.warn(`environment ${environmentId} not checked: ${String(error)}`);
      return UNCHECKED_NOTE;
    }
  }

  async function archiveThreads(
    record: CleanupRow,
    ids: ReadonlySet<string>,
    confirmed: ReadonlySet<string>,
    /** When given, only the threads in these environments. */
    environments?: ReadonlySet<string>,
  ): Promise<ArchiveResult & { done: boolean }> {
    const { repo, issue, seen_at } = record;
    const checked = new Map<string, string | null>();
    const unconfirmed = new Set<string>();
    const reasons = new Set<string>();
    let left = 0;
    let archivedNow = 0;
    for (const target of targets(repo, ids, await everyThread())) {
      const { thread } = target;
      if (environments && !(thread.environmentId && environments.has(thread.environmentId))) continue;
      if (thread.archivedAt !== null) {
        remember(repo, target, seen_at);
        continue;
      }
      // Unarchived by the user since this closing was cleaned up.
      if (closingOf(thread.id) === seen_at || thread.pinnedAt !== null) continue;
      if (busy(thread)) {
        left++;
        continue;
      }
      const { environmentId } = thread;
      if (environmentId && !confirmed.has(environmentId)) {
        if (!checked.has(environmentId)) checked.set(environmentId, await unsafe(environmentId));
        const reason = checked.get(environmentId);
        if (reason) {
          reasons.add(reason);
          unconfirmed.add(environmentId);
          continue;
        }
      }
      try {
        await bb.sdk.threads.archive({ threadId: thread.id });
        remember(repo, target, seen_at);
        archivedNow++;
      } catch (error) {
        bb.log.warn(`${thread.id} not archived yet: ${String(error)}`);
        reasons.add(FAILED_NOTE);
      }
    }
    const said = reasons.size > 0 ? [...reasons].join(". ") : null;
    const done = left === 0 && reasons.size === 0;
    db.prepare("UPDATE cleanups SET note = ?, threads_done_at = ? WHERE repo = ? AND issue = ?").run(
      said, done ? Date.now() : null, repo, issue,
    );
    if (archivedNow > 0 || said !== record.note) changed();
    return { done, left, unconfirmed: [...unconfirmed] };
  }

  /** Whether the commit is in a merged pull request, or null when GitHub could not say just now. */
  async function merged(repo: string, sha: string): Promise<boolean | null> {
    try {
      const pulls = JSON.parse(await runGh(["api", `repos/${repo}/commits/${sha}/pulls`])) as Array<{
        merged_at?: string | null;
      }>;
      return pulls.some((pull) => Boolean(pull.merged_at));
    } catch (error) {
      if (UNKNOWN_COMMIT.test(String(error))) return false;
      bb.log.warn(`pull requests of ${sha} not read: ${String(error)}`);
      return null;
    }
  }

  /** The project checkouts of the repository on this machine. */
  async function checkouts(repo: string): Promise<string[]> {
    const host = await thisHost();
    const paths = (await bb.sdk.projects.list())
      .filter((project) => repoFromRemote(project.gitRemoteUrl)?.toLowerCase() === repo.toLowerCase())
      .flatMap((project) => (project.sources ?? []).filter((source) => source.hostId === host && source.path))
      .map((source) => source.path);
    const found: string[] = [];
    for (const path of new Set(paths)) {
      try {
        const origin = repoFromRemote((await runGit(["-C", path, "remote", "get-url", "origin"])).trim());
        if (origin?.toLowerCase() === repo.toLowerCase()) found.push(path);
      } catch (error) {
        bb.log.warn(`branches in ${path} left: ${String(error)}`);
      }
    }
    return found;
  }

  /** Deletes the issues' branches whose tip is in a merged pull request. */
  async function deleteBranches(record: CleanupRow, ids: ReadonlySet<string>): Promise<void> {
    const { repo, issue } = record;
    const kept = new Set(JSON.parse(record.kept) as string[]);
    let pending = false;
    for (const path of await checkouts(repo)) {
      for (const id of ids) {
        const branch = `thruline/${id}`;
        const ref = `refs/heads/${branch}`;
        if (kept.has(`${path}\n${branch}`)) continue;
        try {
          const listed = await runGit([
            "-C", path, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(worktreepath)", ref,
          ]);
          const [, tip, worktree] = listed.split("\n").map((line) => line.split("\0")).find(([name]) => name === ref) ?? [];
          if (!tip) continue;
          // bb removes a worktree a while after its last thread is archived.
          if (worktree) {
            pending = true;
            continue;
          }
          const gone = await merged(repo, tip);
          if (gone === null) pending = true;
          else if (!gone) kept.add(`${path}\n${branch}`);
          // Squash merges leave the branch unmerged as far as git can tell, so `-d` would refuse.
          else await runGit(["-C", path, "branch", "-D", branch]);
        } catch (error) {
          bb.log.warn(`${branch} in ${path} not deleted yet: ${String(error)}`);
          pending = true;
        }
      }
    }
    db.prepare("UPDATE cleanups SET kept = ?, branches_done_at = ? WHERE repo = ? AND issue = ?").run(
      JSON.stringify([...kept]), pending ? null : Date.now(), repo, issue,
    );
  }

  /** Archives what can be and, once the threads are done, deletes the branches. */
  async function run(
    record: CleanupRow,
    ids: ReadonlySet<string>,
    confirmed: ReadonlySet<string> = new Set(),
  ): Promise<ArchiveResult> {
    let result: ArchiveResult & { done: boolean } = { done: true, left: 0, unconfirmed: [] };
    if (record.threads_done_at === null) result = await archiveThreads(record, ids, confirmed);
    if (result.done && record.branches_done_at === null) {
      // Retried on the next check; what was archived stands.
      await deleteBranches(record, ids)
        .catch((error) => bb.log.warn(`branches of ${record.repo}#${record.issue} left: ${String(error)}`));
    }
    return { left: result.left, unconfirmed: result.unconfirmed };
  }

  /**
   * Records a closing, or notices a reopening, and cleans up once that is due.
   * Runs inside the issue's chain. Returns the parent of a closed sub-issue,
   * which is what is cleaned up.
   */
  async function sweep(repo: string, id: string, snapshot: Snapshot): Promise<string | void> {
    let record = recordOf(repo, id);
    const listed = snapshot.open.find((issue) => issue.id === id);
    const listedOpen = listed !== undefined;
    if (listed) {
      for (const sub of listed.subIssues) {
        if (!sub.local) continue;
        await sweepSubtask(repo, sub)
          .catch((error) => bb.log.warn(`cleanup of ${repo}#${sub.id} failed: ${String(error)}`));
      }
    }
    if (listedOpen && !record) return;
    // The open list is capped, so only a full one can miss a reopening.
    const finished = record && record.threads_done_at !== null && record.branches_done_at !== null;
    if (!listedOpen && finished && snapshot.open.length < OPEN_LIMIT) return;
    const issue = await trackerFor(repo).view(repo, id);
    if (issue.open) {
      // Closed outside Thruline and moved to done by the check: back to the stage it was in.
      if (record?.reopen_stage && restoreStage(repo, id, record.reopen_stage)) changed();
      forget(repo, id);
      return;
    }
    if (issue.parent !== null) return issue.parent;
    // Closed outside Thruline as completed: the stage moves to done, as `owned.close()` would
    // have. Aside and abandoned items show no stage, and a local item is set done when closed.
    const prior = issue.closeReason === "completed" && issue.stage !== null && issue.stage !== "done" && !isLocal(repo, id)
      ? issue.stage : null;
    if (prior) {
      markDone(repo, id);
      changed();
    }
    if (!record) {
      // Other closes wait for the button, so there is nothing to do by itself.
      const nothing = issue.closeReason === "completed" ? null : Date.now();
      db.prepare(
        "INSERT INTO cleanups (repo, issue, seen_at, threads_done_at, branches_done_at) VALUES (?, ?, ?, ?, ?)",
      ).run(repo, id, Date.now(), nothing, nothing);
      record = recordOf(repo, id)!;
    }
    if (prior) {
      db.prepare("UPDATE cleanups SET reopen_stage = ? WHERE repo = ? AND issue = ?").run(prior, repo, id);
    }
    if (!record.asked && Date.now() - record.seen_at < CLEANUP_DELAY_MS) return;
    if (record.threads_done_at !== null && record.branches_done_at !== null) return;
    await run(record, unit(repo, issue, snapshot.open));
  }

  /**
   * Archives the threads in a closed sub-issue's own worktree, the same way as an
   * issue's, once it has been closed as completed for a while. The Design thread
   * of a subtask is in the issue's worktree, so it is left to the issue. A dirty
   * worktree stays until the issue's Done row is confirmed. Runs inside the
   * issue's chain.
   */
  async function sweepSubtask(repo: string, sub: SubIssue): Promise<void> {
    let record = recordOf(repo, sub.id);
    if (sub.state === "open") {
      if (record) forget(repo, sub.id);
      return;
    }
    const worktree = db.prepare("SELECT thread_id, environment_id FROM worktrees WHERE repo = ? AND issue = ?")
      .get(repo, sub.id) as { thread_id: string; environment_id: string | null } | undefined;
    if (!record && (!worktree || sub.state !== "completed")) return;
    if (record?.threads_done_at != null) return;
    if (!record) {
      // Its branch is deleted with the issue's.
      db.prepare(
        "INSERT INTO cleanups (repo, issue, seen_at, branches_done_at) VALUES (?, ?, ?, ?)",
      ).run(repo, sub.id, Date.now(), Date.now());
      record = recordOf(repo, sub.id)!;
    }
    if (Date.now() - record.seen_at < CLEANUP_DELAY_MS) return;
    const threads = await everyThread();
    const environments = new Set<string>();
    const creator = threads.find((thread) => thread.id === worktree?.thread_id)?.environmentId;
    for (const environment of [worktree?.environment_id, creator]) if (environment) environments.add(environment);
    if (environments.size === 0) {
      db.prepare("UPDATE cleanups SET threads_done_at = ? WHERE repo = ? AND issue = ?").run(Date.now(), repo, sub.id);
      return;
    }
    await archiveThreads(record, new Set([sub.id]), new Set(), environments);
  }

  /** The background check's part: every repository with anything recorded. */
  async function check(): Promise<void> {
    const found = candidates();
    if (found.length === 0) return;
    const known = new Set((await bb.sdk.projects.list()).map((project) => repoFromRemote(project.gitRemoteUrl)));
    for (const repo of new Set(found.map((row) => row.repo))) {
      if (!known.has(repo)) continue;
      try {
        const snapshot = await current(repo);
        const tops = new Set(found.filter((row) => row.repo === repo).map((row) => topOf(repo, row.issue, snapshot)));
        // A Set visits parents added while it is being walked.
        for (const id of tops) {
          const parent = await serial(repo, id, () => sweep(repo, id, snapshot))
            .catch((error) => bb.log.warn(`cleanup of ${repo}#${id} failed: ${String(error)}`));
          if (parent) tops.add(parent);
        }
      } catch (error) {
        // A failed read does nothing.
        bb.log.warn(`cleanup of ${repo} failed: ${String(error)}`);
      }
    }
  }

  /** Records that the user asked, so that a check finishes what fails now. */
  function ask(repo: string, id: string): void {
    // A later time than before, so what was unarchived since is archived again.
    const seen = Math.max(Date.now(), (recordOf(repo, id)?.seen_at ?? 0) + 1);
    db.prepare(
      `INSERT INTO cleanups (repo, issue, seen_at, asked) VALUES (?, ?, ?, 1)
       ON CONFLICT(repo, issue) DO UPDATE SET seen_at = excluded.seen_at, asked = 1,
         threads_done_at = NULL, branches_done_at = NULL`,
    ).run(repo, id, seen);
  }

  /** The same cleanup for an issue just abandoned. Runs inside the issue's chain. */
  async function abandoned(repo: string, id: string): Promise<void> {
    ask(repo, id);
    const [{ open }, issue] = await Promise.all([current(repo), trackerFor(repo).view(repo, id)]);
    await run(recordOf(repo, id)!, unit(repo, issue, open));
    changed();
  }

  /** The Archive button: the same cleanup at once, for any reason the issue was closed. */
  function archive(repo: string, id: string, confirmed: string[] = []): Promise<ArchiveResult> {
    return serial(repo, id, async () => {
      const [{ open }, issue] = await Promise.all([current(repo), trackerFor(repo).view(repo, id)]);
      if (issue.open) throw new Error(`${issueLabel(id)} is not closed.`);
      if (issue.parent !== null) throw new Error(`${issueLabel(id)} is a sub-issue of ${issueLabel(issue.parent)}.`);
      ask(repo, id);
      const result = await run(recordOf(repo, id)!, unit(repo, issue, open), new Set(confirmed));
      changed();
      return result;
    });
  }

  return { check, archive, abandoned, unit, unitThreads, archivable, archived, note };
}
