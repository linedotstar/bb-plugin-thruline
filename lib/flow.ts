// The automatic part of Thruline: approve, start the Lead, build, review
// each commit before it is pushed and send findings back. GitHub owns the stage
// and the subtasks; the tables here only record what was already started or acted
// on, so a repeated trigger or a restart does nothing twice. A unit of work is one sub-issue, or an issue that
// has none, and each has its own Build thread, reviews, pull request and worktree.
// The issue's Lead and Design threads share the issue's own.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { issueLabel, trackerOfId } from "./dialect";
import { ROLE_TITLES, STAGE_TITLES, threadState, type Role, type Size, type ThreadState } from "./board";
import type { githubCodeHost, PrComment, PullRequest } from "./codehost";
import type { createLineItems } from "./line-items";
import type { IssueData, TrackerFor } from "./tracker";
import { sizeCommand, unitsOf } from "./sizes";
import type { createQueue, Approval } from "./queue";
import { WAITING, createInterruptions, type Needs } from "./interruptions";
import type { ReviewRecord } from "./stats";
import { createLead } from "./lead";
import { asideError, createAside } from "./aside";
import type { UnitThread } from "./cleanup";
import {
  MAX_BOT_ROUNDS, MAX_FAILING_HEADS, QUIET_MS, botName, checksPassed, createEvents,
} from "./events";
import { createWorktrees } from "./worktree";
import {
  attachedReviewRules, buildRules, designRules, findingsMessage, importedDesignRules, leadRules, passedMessage,
  replacementRules, rereviewMessage, reviewComment, reviewRules, troubleMessage, type Blocked, type IssueRef,
} from "./roles";

/** Blocking findings go back to the Build thread this many times in a row; the next ones need the user. */
export const MAX_SEND_BACKS = 2;
export const STALL_MS = 10 * 60_000;

export type Verdict = "pass" | "blocking";

interface BuildRow {
  repo: string;
  issue: string;
  thread_id: string;
  project_id: string;
  // "started" while it still has to be told to build: attached by hand, or approved again.
  state: "spawned" | "started";
  since: number;
  /** The issue this unit is a sub-issue of, or null. */
  parent: string | null;
  /** The commit last handed to review. Only one that passed may be pushed. */
  submitted: string | null;
  /** Set once the Design thread was asked about blocking reviews, until a pass or an approval. */
  checked: number;
}

interface ReviewRow {
  repo: string;
  issue: string;
  sha: string;
  thread_id: string;
  verdict: Verdict | null;
  findings: string | null;
  /** Set once the findings are on the issue. */
  commented: number;
  applied_at: number | null;
  /** Set once the card has reacted to the pull request having this commit. */
  opened: number;
  /** Set when the design was clarified since, so a blocking review may be done again. */
  clarified: number;
  /** Blocking verdicts cleared by reviewing the commit again. */
  earlier_blocking: number;
  created_at: number;
}

/** Recreates a table with new column types, keeping its rows and their order. */
function retype(table: string, columns: string): string {
  return `CREATE TABLE ${table}_retyped (${columns}
  );
  INSERT INTO ${table}_retyped SELECT * FROM ${table} ORDER BY rowid;
  DROP TABLE ${table};
  ALTER TABLE ${table}_retyped RENAME TO ${table}`;
}

/** The place of `CREATE TABLE interruptions`; statements are only ever appended. */
const INTERRUPTIONS_MIGRATION = 45;

export const MIGRATIONS = [
  `CREATE TABLE builds (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    state TEXT NOT NULL,
    since INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
  `CREATE TABLE reviews (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    sha TEXT NOT NULL,
    pr INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    verdict TEXT,
    applied_at INTEGER,
    counted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (repo, issue, sha)
  )`,
  // Build threads attached before this version.
  `INSERT OR IGNORE INTO builds (repo, issue, thread_id, project_id, state, since)
   SELECT repo, issue, thread_id, project_id, 'started', updated_at FROM threads
   WHERE tracked = 1 AND role = 'build' AND repo IS NOT NULL AND issue IS NOT NULL
   ORDER BY updated_at DESC`,
  `CREATE TABLE priorities (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
  // Designs the user approved whose work has not started yet.
  `CREATE TABLE approvals (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
  `ALTER TABLE builds ADD COLUMN parent INTEGER`,
  `CREATE TABLE leads (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    state TEXT NOT NULL,
    notified INTEGER,
    since INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
  // Which sub-issues were approved and how far their designs are. GitHub holds the list.
  `CREATE TABLE subtasks (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    parent INTEGER NOT NULL,
    approved INTEGER NOT NULL DEFAULT 0,
    design TEXT,
    design_thread TEXT,
    since INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (repo, issue)
  )`,
  `CREATE TABLE questions (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    parent INTEGER NOT NULL,
    escalated TEXT,
    since INTEGER NOT NULL,
    PRIMARY KEY (repo, issue, thread_id)
  )`,
  `CREATE TABLE outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    text TEXT NOT NULL
  )`,
  // The worktree of an issue, or later of a subtask.
  `CREATE TABLE worktrees (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    environment_id TEXT,
    PRIMARY KEY (repo, issue)
  )`,
  // Issue IDs are text. SQLite cannot change a column's type, so each table is
  // rebuilt with its columns in the same order.
  retype("threads", `
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    repo TEXT,
    issue TEXT,
    tracked INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    role TEXT NOT NULL DEFAULT 'design'`),
  retype("builds", `
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    state TEXT NOT NULL,
    since INTEGER NOT NULL,
    parent TEXT,
    PRIMARY KEY (repo, issue)`),
  retype("reviews", `
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    sha TEXT NOT NULL,
    pr INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    verdict TEXT,
    applied_at INTEGER,
    counted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (repo, issue, sha)`),
  retype("priorities", `
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)`),
  retype("approvals", `
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    project_id TEXT NOT NULL,
    PRIMARY KEY (repo, issue)`),
  retype("leads", `
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    state TEXT NOT NULL,
    notified TEXT,
    since INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)`),
  retype("subtasks", `
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    parent TEXT NOT NULL,
    approved INTEGER NOT NULL DEFAULT 0,
    design TEXT,
    design_thread TEXT,
    since INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (repo, issue)`),
  retype("questions", `
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    parent TEXT NOT NULL,
    escalated TEXT,
    since INTEGER NOT NULL,
    PRIMARY KEY (repo, issue, thread_id)`),
  retype("worktrees", `
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    environment_id TEXT,
    PRIMARY KEY (repo, issue)`),
  // Commits are reviewed before they are pushed, so a review has no pull request.
  `ALTER TABLE builds ADD COLUMN submitted TEXT`,
  `UPDATE builds SET submitted = (SELECT sha FROM reviews r
     WHERE r.repo = builds.repo AND r.issue = builds.issue ORDER BY r.created_at DESC LIMIT 1)`,
  `ALTER TABLE reviews DROP COLUMN pr`,
  `ALTER TABLE reviews ADD COLUMN findings TEXT`,
  `ALTER TABLE reviews ADD COLUMN commented INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE reviews ADD COLUMN opened INTEGER NOT NULL DEFAULT 0`,
  // Their cards have already moved.
  `UPDATE reviews SET opened = 1 WHERE verdict = 'pass' AND applied_at IS NOT NULL`,
  // Issues the user does not want offered for import. GitHub is not told.
  `CREATE TABLE dismissed (
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
  // REST responses, to revalidate with their ETags (lib/store.ts).
  `CREATE TABLE responses (
    path TEXT PRIMARY KEY,
    etag TEXT NOT NULL,
    body TEXT NOT NULL
  )`,
  // What happened on pull requests and when it was sent and answered (lib/events.ts).
  `CREATE TABLE events (
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    key TEXT NOT NULL,
    delivered_at INTEGER,
    answered_at INTEGER,
    counted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (repo, issue, key)
  )`,
  // For comments: the commit they were sent at, and where a reply goes.
  `ALTER TABLE events ADD COLUMN head TEXT`,
  `ALTER TABLE events ADD COLUMN pr INTEGER`,
  `ALTER TABLE events ADD COLUMN reply_to TEXT`,
  // Messages of bot comments alone, and whether more are being held back.
  `CREATE TABLE bot_rounds (
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    rounds INTEGER NOT NULL,
    held INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
  // What the Design thread is asked about an approved design (lib/consults.ts).
  `CREATE TABLE consults (
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    parent TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    question TEXT,
    askers TEXT NOT NULL,
    findings TEXT,
    escalated TEXT,
    since INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
  `ALTER TABLE questions ADD COLUMN text TEXT`,
  `ALTER TABLE questions ADD COLUMN lead TEXT`,
  `ALTER TABLE questions ADD COLUMN consulted INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE builds ADD COLUMN checked INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE reviews ADD COLUMN clarified INTEGER NOT NULL DEFAULT 0`,
  // What was cleaned up after an issue was closed (lib/cleanup.ts).
  `CREATE TABLE cleanups (
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    threads_done_at INTEGER,
    branches_done_at INTEGER,
    note TEXT,
    asked INTEGER NOT NULL DEFAULT 0,
    kept TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (repo, issue)
  )`,
  // The threads archived then, for their Done rows to keep opening.
  `CREATE TABLE archived (
    thread_id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    role TEXT NOT NULL,
    title TEXT NOT NULL,
    closing INTEGER NOT NULL
  )`,
  // The stage a set-aside issue was in and the threads stopped then (lib/aside.ts).
  `CREATE TABLE aside (
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    stage TEXT NOT NULL,
    stopped TEXT NOT NULL,
    since INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
  // History for the stats (lib/interruptions.ts).
  `CREATE TABLE interruptions (
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    parent TEXT,
    category TEXT NOT NULL,
    reason TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  )`,
  `CREATE TABLE approval_times (
    repo TEXT NOT NULL,
    issue TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  `ALTER TABLE reviews ADD COLUMN earlier_blocking INTEGER NOT NULL DEFAULT 0`,
  // Since when interruptions are recorded: when the migration creating their table ran, which the
  // plugin SDK notes by its place among all the statements, the two in server.ts before these included.
  `CREATE TABLE recording (since INTEGER NOT NULL)`,
  `INSERT INTO recording SELECT applied_at FROM _bb_migrations WHERE id = ${INTERRUPTIONS_MIGRATION}`,
];

/**
 * A subtask has a worktree of its own. Those already under way keep the issue's, where their threads are.
 * Kept in a list of its own, after the others in server.ts: the plugin SDK numbers migrations by position
 * across all the lists, so a statement added to the middle shifts those after it and the reload fails.
 * New statements go at the end of the full list.
 */
export const SUBTASK_WORKTREE_MIGRATIONS = [
  `INSERT OR IGNORE INTO worktrees (repo, issue, thread_id, environment_id)
   SELECT b.repo, b.issue, w.thread_id, w.environment_id FROM builds b
   JOIN worktrees w ON w.repo = b.repo AND w.issue = b.parent WHERE b.parent IS NOT NULL`,
];

/** Every review of the repository's units, in the order their commits were first handed over. */
export function reviewRecords(db: ReturnType<BbPluginApi["storage"]["database"]>, repo: string): ReviewRecord[] {
  return db.prepare(
    "SELECT issue AS unit, verdict, earlier_blocking AS earlierBlocking FROM reviews WHERE repo = ? ORDER BY rowid",
  ).all(repo) as ReviewRecord[];
}

interface FlowDeps {
  bb: BbPluginApi;
  trackerFor: TrackerFor;
  /** The items that own the stage of each issue. */
  items: ReturnType<typeof createLineItems>;
  codeHost: ReturnType<typeof githubCodeHost>;
  /** The repository as GitHub has it now. Throws when it cannot be read. */
  current(repo: string): Promise<{ open: IssueData[]; pullRequests: Map<string, PullRequest> }>;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  projects(): Promise<Array<{ id: string; repo: string; hostId?: string }>>;
  allThreads(): Promise<Array<{ id: string; status: string; hasPendingInteraction?: boolean; updatedAt: number }>>;
  /** The issue and its sub-issues, and the threads of them that are not archived. */
  unitThreads(repo: string, issue: IssueData): Promise<{ ids: string[]; threads: UnitThread[] }>;
  /** Archives the threads of an issue just abandoned. Runs inside the card's chain. */
  cleanUp(repo: string, id: string): Promise<void>;
  changed(): void;
  queue: ReturnType<typeof createQueue>;
  builder(): Promise<{ providerId: string; model: string }>;
  reviewer(): Promise<{ providerId: string; model: string }>;
  leader(): Promise<{ providerId: string; model: string }>;
  /** The bots whose reviews and comments are sent, as `botName` gives them. */
  reviewBots(): Promise<ReadonlySet<string>>;
  /** How many subtasks of one issue are built at once. */
  parallelLimit(): Promise<number>;
}

export interface LiveThread {
  state: ThreadState;
  updatedAt: number;
}

type Spawned = {
  role: "lead" | "design" | "build" | "review";
  repo: string;
  issue: string;
  sha?: string;
  /** A Design thread started to answer about an approved design. */
  consult?: true;
};

/** What the Lead's side (lib/lead.ts) needs from here. */
export interface FlowContext extends Pick<FlowDeps, "bb" | "trackerFor" | "db" | "changed" | "allThreads" | "parallelLimit"> {
  serial<T>(repo: string, id: string | "queue", work: () => Promise<T>): Promise<T>;
  /** What is held and refused while an issue is set aside. */
  aside: Pick<ReturnType<typeof createAside>, "paused" | "holds">;
  buildRow(repo: string, id: string): BuildRow | undefined;
  resetRounds(repo: string, id: string): void;
  reviewedPr(build: BuildRow, pr: PullRequest | undefined): boolean;
  spawn(
    projectId: string,
    title: string,
    prompt: string,
    metadata: Spawned,
    /** The unit whose worktree the thread uses: a subtask's own, else the issue's. */
    owner: string,
    execution?: { providerId?: string; model?: string },
  ): Promise<string>;
  leadExecution(): Promise<{ providerId?: string; model?: string }>;
  send(threadId: string, text: string): Promise<unknown>;
  linkThread(threadId: string, projectId: string, repo: string, id: string, role: Spawned["role"]): void;
  startBuild(repo: string, work: Work, parent: string | null, projectId: string): Promise<boolean>;
  stalled(thread: LiveThread, since: number): boolean;
  blocker(
    repo: string,
    id: string,
    stage: string,
    pr: PullRequest | undefined,
    live: ReadonlyMap<string, LiveThread>,
  ): string | null;
}

/** The issue or sub-issue a thread is started for. Its title only names the thread. */
export interface Work {
  id: string;
  title: string;
}

const execution = ({ providerId, model }: { providerId: string; model: string }) => ({
  ...(providerId && { providerId }),
  ...(model && { model }),
});

const stalled = (thread: LiveThread, since: number) =>
  thread.state === "idle" && Date.now() - Math.max(thread.updatedAt, since) >= STALL_MS;

export function createFlow({
  bb, trackerFor, items, codeHost, current, db, projects, allThreads, unitThreads, cleanUp, changed, queue, builder, reviewer, leader, reviewBots, parallelLimit,
}: FlowDeps) {
  // The latest thing that went wrong on a card, shown until it next succeeds.
  const errors = new Map<string, string>();
  // Why an issue whose pull request merged could not be closed in its tracker, with the pull request. It is not retried.
  const closeFlags = new Map<string, { pr: number; reason: string }>();
  const chains = new Map<string, Promise<unknown>>();
  const worktrees = createWorktrees(bb, db);
  const events = createEvents(db);
  const interruptions = createInterruptions(db);
  const keyOf = (repo: string, id: string) => `${repo}#${id}`;
  const leadKey = (repo: string, id: string) => `${keyOf(repo, id)}:lead`;

  /** Runs one piece of work at a time for a card, the outbox or a unit's worktree. */
  function serial<T>(repo: string, id: string | "queue" | `worktree:${string}`, work: () => Promise<T>): Promise<T> {
    const key = `${repo}#${id}`;
    const next = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    chains.set(key, next);
    void next
      .finally(() => {
        if (chains.get(key) === next) chains.delete(key);
      })
      .catch(() => {});
    return next;
  }

  const buildRow = (repo: string, id: string) =>
    db.prepare("SELECT * FROM builds WHERE repo = ? AND issue = ?").get(repo, id) as BuildRow | undefined;
  const reviewRow = (repo: string, id: string, sha: string) =>
    db.prepare("SELECT * FROM reviews WHERE repo = ? AND issue = ? AND sha = ?").get(repo, id, sha) as
      | ReviewRow
      | undefined;
  const passed = (repo: string, id: string, sha: string) => reviewRow(repo, id, sha)?.verdict === "pass";
  /** The commit last handed to review has passed. */
  const reviewPassed = (repo: string, id: string): boolean => {
    const sha = buildRow(repo, id)?.submitted;
    return Boolean(sha) && passed(repo, id, sha!);
  };
  /** The open pull request is at a commit that passed, with nothing newer waiting for a review or a push. */
  const reviewedPr = ({ repo, issue, submitted }: BuildRow, pr: PullRequest | undefined): boolean =>
    pr !== undefined && pr.state !== "merged" && !pr.fork && (submitted ?? pr.head) === pr.head &&
    passed(repo, issue, pr.head);
  const sendBacks = (repo: string, id: string) =>
    (db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE repo = ? AND issue = ? AND counted = 1").get(repo, id) as {
      n: number;
    }).n;
  const resetRounds = (repo: string, id: string) =>
    db.prepare("UPDATE reviews SET counted = 0 WHERE repo = ? AND issue = ?").run(repo, id);

  /** The card's Build thread, unless it was deleted or archived. */
  async function liveBuild(repo: string, id: string): Promise<BuildRow | null> {
    const row = buildRow(repo, id);
    if (!row) return null;
    return (await allThreads()).some((thread) => thread.id === row.thread_id) ? row : null;
  }

  function linkThread(threadId: string, projectId: string, repo: string, id: string, role: Spawned["role"]) {
    db.prepare(
      `INSERT INTO threads (thread_id, project_id, repo, issue, tracked, updated_at, role) VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET repo = excluded.repo, issue = excluded.issue, tracked = 1,
         role = excluded.role, updated_at = excluded.updated_at`,
    ).run(threadId, projectId, repo, id, Date.now(), role);
  }

  function saveBuild(
    repo: string,
    id: string,
    parent: string | null,
    threadId: string,
    projectId: string,
    state: BuildRow["state"],
  ) {
    db.prepare(
      "INSERT OR REPLACE INTO builds (repo, issue, parent, thread_id, project_id, state, since) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(repo, id, parent, threadId, projectId, state, Date.now());
  }

  /**
   * The thread already started for this, if the server stopped before recording
   * it. Its metadata says what it was for, whatever the tables hold. Callers only
   * ask when no build is live, or no review of the commit is recorded.
   */
  async function alreadyStarted(wanted: Spawned): Promise<string | null> {
    const limit = 200;
    for (let offset = 0; ; offset += limit) {
      const page = await bb.sdk.threads.list({ originPluginId: bb.pluginId, limit, offset });
      for (const thread of page) {
        // An archived thread is replaced, except that a commit is never reviewed twice.
        if (wanted.role !== "review" && thread.archivedAt !== null) continue;
        // bb returns the metadata object itself.
        const found = (await bb.sdk.threads.getPluginMetadata({ threadId: thread.id })) as Partial<Spawned>;
        if (
          // Threads started before issue IDs were text recorded a number.
          found.role === wanted.role && found.repo === wanted.repo && String(found.issue) === wanted.issue &&
          found.sha === wanted.sha && found.consult === wanted.consult
        ) {
          return thread.id;
        }
      }
      if (page.length < limit) return null;
    }
  }

  async function spawn(
    projectId: string,
    title: string,
    prompt: string,
    metadata: Spawned,
    owner: string,
    execution: { providerId?: string; model?: string } = {},
  ): Promise<string> {
    const { repo } = metadata;
    // One at a time, so two starts cannot each create the unit's worktree.
    return serial(repo, `worktree:${owner}`, async () => {
      const existing = await alreadyStarted(metadata);
      if (existing) {
        worktrees.created(repo, owner, existing);
        return existing;
      }
      const environmentId = await worktrees.find(repo, owner, projectId);
      // Without a machine bb cannot choose a default model for a new worktree.
      const hostId = (await projects()).find((project) => project.id === projectId)?.hostId;
      const thread = await bb.sdk.threads.spawn({
        projectId,
        title: title.slice(0, 200),
        prompt,
        environment: environmentId
          ? { type: "reuse", environmentId }
          : {
              type: "provider",
              environmentProviderId: "git-worktree",
              inputs: { branch: { kind: "default" }, folders: [] },
              ...(hostId && { machine: { type: "existing" as const, hostId } }),
            },
        pluginMetadata: { ...metadata },
        ...execution,
      });
      if (!environmentId) worktrees.created(repo, owner, thread.id);
      return thread.id;
    });
  }

  const send = (threadId: string, text: string) =>
    bb.sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] });

  /** Tells a thread the user linked by hand what its role is. */
  async function sendRole(threadId: string, role: "design" | "build" | "review", issue: IssueRef) {
    const rules = { design: designRules, build: buildRules, review: attachedReviewRules }[role];
    try {
      await send(threadId, rules(issue));
    } catch (error) {
      bb.log.warn(`could not send ${threadId} its role: ${String(error)}`);
      errors.set(keyOf(issue.repo, issue.id), "Role not sent to thread");
    }
  }

  /** Records a hand-attached Build thread as the card's one Build thread. */
  function adoptBuild(repo: string, id: string, threadId: string, projectId: string) {
    saveBuild(repo, id, null, threadId, projectId, "started");
  }

  /** Gives a unit its Build thread, or tells an attached one to build. False when that was already done. */
  async function startBuild(repo: string, work: Work, parent: string | null, projectId: string): Promise<boolean> {
    const { id, title } = work;
    const ref = { repo, id, parent };
    const build = await liveBuild(repo, id);
    if (!build) {
      const threadId = await spawn(
        projectId,
        `Build ${issueLabel(id)}: ${title}`,
        buildRules(ref),
        { role: "build", repo, issue: id },
        id,
        execution(await builder()),
      );
      db.transaction(() => {
        linkThread(threadId, projectId, repo, id, "build");
        saveBuild(repo, id, parent, threadId, projectId, "spawned");
      })();
    } else if (build.state === "started") {
      await send(build.thread_id, `The design is approved.\n${buildRules(ref)}`);
      // Told already, so a retry does not tell it again.
      saveBuild(repo, id, parent, build.thread_id, build.project_id, "spawned");
    } else {
      return false;
    }
    resetRounds(repo, id);
    lead.consults.passed(repo, id);
    events.approved(repo, id);
    errors.delete(keyOf(repo, id));
    changed();
    return true;
  }

  const aside = createAside({
    bb, db, trackerFor, items, codeHost, cleanUp, queue, changed, serial, unitThreads,
    queueMessage: (threadId, text) => lead.queueMessage(threadId, text),
    flush: () => lead.flush(),
    forgetError: (repo, id) => {
      errors.delete(keyOf(repo, id));
      errors.delete(leadKey(repo, id));
    },
  });

  const lead = createLead({
    aside,
    bb, trackerFor, db, changed, allThreads, serial, buildRow, resetRounds, reviewedPr, spawn, send, linkThread,
    startBuild, stalled,
    blocker: (...args) => blocker(...args),
    leadExecution: async () => execution(await leader()),
    parallelLimit,
  });

  /** The units of an issue, each with whether its size may still be set. */
  const units = (repo: string, issue: IssueData) =>
    unitsOf(issue, {
      queued: approval(repo, issue.id) !== undefined,
      approvedSubtask: (id) => lead.isApproved(repo, id, issue.id),
    });

  /** Labels one unit of an issue with its size. Runs inside the card's chain. */
  async function resize(repo: string, issue: IssueData, id: string, size: Size): Promise<void> {
    if (issue.parent !== null) throw new Error(`${issueLabel(issue.id)} is a sub-issue of ${issueLabel(issue.parent)}.`);
    if (issue.aside) throw asideError(issue.id);
    const unit = units(repo, issue).find((found) => found.id === id);
    if (!unit) {
      throw new Error(
        id === issue.id ? `${issueLabel(id)} is split: size its sub-issues.` : `${issueLabel(id)} is not a subtask of ${issueLabel(issue.id)}.`,
      );
    }
    if (!unit.local) throw new Error(`${issueLabel(id)} is in another repository.`);
    if (!unit.open) throw new Error(`${issueLabel(id)} is closed.`);
    if (!unit.sizable) throw new Error(`${issueLabel(id)} is already approved, so its size stays.`);
    await trackerFor(repo).setSize(repo, id, size);
    changed();
  }

  /** Sets the size of a unit of issue `top`, which is `id` itself when it is not split. */
  const size = (repo: string, top: string, id: string, value: Size): Promise<void> =>
    serial(repo, top, async () => resize(repo, await trackerFor(repo).view(repo, top), id, value));

  /**
   * Moves a designed issue to Ready. From its Design thread (`designer`) every
   * unit needs a size; `value` sizes an issue without sub-issues first.
   */
  async function ready(repo: string, id: string, { designer = false, value }: { designer?: boolean; value?: Size } = {}) {
    await serial(repo, id, async () => {
      let issue = await trackerFor(repo).view(repo, id);
      if (issue.parent !== null) throw new Error(`${issueLabel(id)} is a sub-issue of ${issueLabel(issue.parent)}.`);
      if (issue.aside) throw asideError(id);
      const stage = issue.stage;
      if (stage !== "ready" && stage !== "talking") throw new Error(`${issueLabel(id)} is not in Talking.`);
      if (value) {
        await resize(repo, issue, id, value);
        issue = await trackerFor(repo).view(repo, id);
      }
      if (designer) {
        const unsized = units(repo, issue).filter((unit) => unit.sizable && unit.size === null);
        if (unsized.length > 0) {
          const commands = unsized.map((unit) => `\`${sizeCommand(unit.id)}\``).join(", ");
          throw new Error(
            `${unsized.map((unit) => `${issueLabel(unit.id)}`).join(", ")} ${unsized.length > 1 ? "have" : "has"} no size. Run ${commands}, then \`bb thruline ready ${id}\` again.`,
          );
        }
      }
      if (stage === "ready") return;
      // An approval from an earlier design does not carry over to this one.
      queue.unapprove(repo, id);
      await trackerFor(repo).setStage(repo, id, "ready");
      changed();
    });
  }

  // Importing an issue written outside Thruline. Only the user does this.

  /** The issue, if it can be added in this stage or already was. Runs inside the card's chain. */
  async function importable(repo: string, id: string, target: "talking" | "ready"): Promise<IssueData> {
    const issue = await trackerFor(repo).view(repo, id);
    if (!issue.open) throw new Error(`${issueLabel(id)} is closed.`);
    if (issue.parent !== null) throw new Error(`${issueLabel(id)} is a sub-issue of ${issueLabel(issue.parent)}.`);
    // Resume is the only way back.
    if (issue.aside) throw asideError(id);
    const { stage } = issue;
    if (stage !== null && stage !== target) throw new Error(`${issueLabel(id)} is already in ${STAGE_TITLES[stage]}.`);
    return issue;
  }

  /** Puts an imported issue at the bottom of the queue. */
  async function add(repo: string, id: string, stage: "talking" | "ready"): Promise<void> {
    // An approval from before the issue left the list does not carry over.
    queue.unapprove(repo, id);
    await trackerFor(repo).setStage(repo, id, stage);
    queue.rank(repo, [id]);
    changed();
  }

  /**
   * Adds the issue as Talking with a Design thread. The thread comes first, so
   * an issue whose thread cannot start stays in the Inbox to be tried again.
   */
  async function design(projectId: string, repo: string, id: string): Promise<{ threadId: string }> {
    return serial(repo, id, async () => {
      const issue = await importable(repo, id, "talking");
      const live = new Set((await allThreads()).map((thread) => thread.id));
      let threadId = lead.designers(repo, id).find((designer) => live.has(designer));
      if (!threadId) {
        threadId = await spawn(
          projectId,
          `Design ${issueLabel(id)}: ${issue.title}`,
          importedDesignRules({ repo, id }),
          { role: "design", repo, issue: id },
          id,
          execution(await leader()),
        );
        linkThread(threadId, projectId, repo, id, "design");
        changed();
      }
      if (issue.stage === null) await add(repo, id, "talking");
      return { threadId };
    });
  }

  /** Adds the issue as Ready, for the user to approve. */
  async function readyAsIs(repo: string, id: string): Promise<void> {
    await serial(repo, id, async () => {
      const issue = await importable(repo, id, "ready");
      if (issue.stage === null) await add(repo, id, "ready");
    });
  }

  const dismiss = (repo: string, id: string): void => {
    db.prepare("INSERT OR IGNORE INTO dismissed (repo, issue) VALUES (?, ?)").run(repo, id);
    changed();
  };
  const dismissed = (repo: string): Set<string> =>
    new Set(
      (db.prepare("SELECT issue FROM dismissed WHERE repo = ?").all(repo) as Array<{ issue: string }>)
        .map((row) => row.issue),
    );

  /** Starts the Lead of an approved card. Runs inside the card's chain. */
  async function start({ issue: id, project_id }: Approval, repo: string, issue: IssueData): Promise<void> {
    const ref = { repo, id };
    let current = await lead.liveLead(repo, id);
    if (current?.state !== "spawned") {
      // Approved again, or a new Lead: existing Build threads have to be told to build again.
      db.prepare("UPDATE builds SET state = 'started' WHERE repo = ? AND (issue = ? OR parent = ?)").run(repo, id, id);
    }
    await lead.refreshLimit();
    const next = lead.wanted(repo, issue);
    if (!current) {
      const threadId = await spawn(
        project_id,
        `Lead ${issueLabel(id)}: ${issue.title}`,
        leadRules(ref, next),
        { role: "lead", repo, issue: id },
        id,
        execution(await leader()),
      );
      db.transaction(() => {
        linkThread(threadId, project_id, repo, id, "lead");
        lead.saveLead(repo, id, { thread_id: threadId, project_id, state: "spawned", notified: next.join(",") || null });
      })();
      current = lead.leadRow(repo, id)!;
    } else if (current.state === "started") {
      await send(current.thread_id, `The design is approved.\n${leadRules(ref, next)}`);
      // Told already, so a retry does not tell it again.
      lead.saveLead(repo, id, { ...current, state: "spawned", notified: next.join(",") || null });
      current = lead.leadRow(repo, id)!;
    }
    resetRounds(repo, id);
    lead.consults.passed(repo, id);
    events.approved(repo, id);
    await trackerFor(repo).setStage(repo, id, "building");
    lead.saveLead(repo, id, { ...current, state: "started" });
    aside.approved(repo, issue);
    queue.unapprove(repo, id);
    errors.delete(keyOf(repo, id));
    changed();
  }

  const approval = (repo: string, id: string) => queue.approved(repo).find((found) => found.issue === id);

  /**
   * Starts an approved issue unless it is blocked, which keeps the approval for a
   * later check. Returns what went wrong with a start that failed, which the next
   * check retries. Runs inside the card's chain.
   */
  async function tryStart(repo: string, id: string): Promise<{ error: unknown } | null> {
    const approved = approval(repo, id);
    if (!approved) return null;
    const key = keyOf(repo, id);
    try {
      const issue = await trackerFor(repo).view(repo, id);
      // Closed, moved out of Ready or made a sub-issue since it was approved.
      if (issue.stage !== "ready" || issue.parent !== null) {
        queue.unapprove(repo, id);
        errors.delete(key);
        changed();
      } else if (issue.waitsOn.length === 0) {
        await start(approved, repo, issue);
      } else if (errors.delete(key)) {
        changed();
      }
      return null;
    } catch (error) {
      bb.log.warn(`work on ${key} did not start: ${String(error)}`);
      const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);
      errors.set(key, `Build could not start, retrying: ${reason}`);
      changed();
      return { error };
    }
  }

  /** Approving starts the work at once. Returns the Lead thread, or null while the issue is blocked. */
  async function approve(
    projectId: string,
    repo: string,
    id: string,
    // Throws when the issue is not what the user approved.
    guard?: (issue: IssueData) => Promise<void>,
  ): Promise<{ threadId: string | null }> {
    const failure = await serial(repo, id, async () => {
      const issue = await trackerFor(repo).view(repo, id);
      const stage = issue.stage;
      // A second click arrives after the first one has moved the card.
      if (stage === "building" && ((await lead.liveLead(repo, id)) || (await liveBuild(repo, id)))) return null;
      if (stage !== "ready") throw new Error(`${issueLabel(id)} is not in Ready.`);
      if (issue.parent !== null) throw new Error(`${issueLabel(id)} is a sub-issue of ${issueLabel(issue.parent)}. Approve that one.`);
      // The subtasks approved below are the ones checked here.
      await guard?.(issue);
      lead.approveSubtasks(repo, issue);
      queue.approve(repo, id, projectId);
      interruptions.approved(repo, id);
      errors.delete(keyOf(repo, id));
      changed();
      return tryStart(repo, id);
    });
    if (failure) throw failure.error;
    // What a resume left for this approval to send. A check retries it.
    await lead.flush().catch((error) => bb.log.warn(`messages not sent yet: ${String(error)}`));
    return { threadId: approval(repo, id) ? null : lead.leadRow(repo, id)?.thread_id ?? null };
  }

  /** Approves one subtask: added since the approval, or with a changed design. */
  async function approveSubtask(
    repo: string,
    parent: string,
    id: string,
    guard?: (issue: IssueData) => Promise<void>,
  ): Promise<void> {
    await lead.approveSubtask(repo, parent, id, guard);
    interruptions.approved(repo, id);
    await serial(repo, parent, async () => lead.tick(repo, await trackerFor(repo).view(repo, parent)))
      .then(() => lead.flush())
      .catch((error) => bb.log.warn(`${keyOf(repo, parent)} not advanced yet: ${String(error)}`));
  }

  /** Acts on a recorded verdict. Left unapplied when this throws, so the next check retries. */
  async function apply({ repo, issue: id, sha }: ReviewRow, pr: PullRequest | undefined): Promise<void> {
    const review = reviewRow(repo, id, sha);
    // No verdict: the review was opened again.
    if (!review?.verdict || review.applied_at !== null) return;
    const build = buildRow(repo, id);
    const parent = build?.parent ?? null;
    const issue = await trackerFor(repo).view(repo, id);
    // A subtask has no stage label: its issue's says whether it is still being worked.
    const owner = parent === null ? issue : await trackerFor(repo).view(repo, parent);
    // Held until the issue resumes, posting it included.
    if (aside.paused(repo, owner)) return;
    const { stage } = owner;
    const where = "repo = ? AND issue = ? AND sha = ?";
    if (review.findings && !review.commented) {
      await trackerFor(repo).comment(repo, id, reviewComment(sha, review.verdict!, review.findings));
      db.prepare(`UPDATE reviews SET commented = 1 WHERE ${where}`).run(repo, id, sha);
    }
    const done = (counted: boolean) => {
      db.prepare(`UPDATE reviews SET applied_at = ?, counted = ? WHERE ${where}`).run(
        Date.now(), counted ? 1 : 0, repo, id, sha,
      );
      changed();
    };
    // A newer commit gets its own review, and a card moved elsewhere is left alone.
    const dropped = parent !== null && !issue.open;
    if (build?.submitted !== sha || dropped || (stage !== "building" && stage !== "review")) return done(false);
    const ref = { repo, id, parent };
    if (review.verdict === "pass") {
      resetRounds(repo, id);
      lead.consults.passed(repo, id);
      const builder = pr?.head === sha ? null : await liveBuild(repo, id);
      if (builder) await send(builder.thread_id, passedMessage(ref, sha, review.findings ?? ""));
      return done(false);
    }
    if (parent === null && stage === "review") await trackerFor(repo).setStage(repo, id, "building");
    const builder = await liveBuild(repo, id);
    const rounds = sendBacks(repo, id);
    // The second in a row may come from how the design reads.
    if (builder && rounds === 1 && !builder.checked) {
      const earlier = db
        .prepare("SELECT sha, findings FROM reviews WHERE repo = ? AND issue = ? AND counted = 1")
        .all(repo, id) as Blocked[];
      const reviews = [...earlier, { sha, findings: review.findings ?? "" }];
      await lead.consults.check({ repo, id, parent: parent ?? id }, builder, reviews, () => done(true));
      await lead.flush();
      return;
    }
    if (builder && rounds < MAX_SEND_BACKS) {
      await send(builder.thread_id, findingsMessage(ref, sha, review.findings ?? ""));
    }
    done(true);
  }

  /** Records what a review thread reports for the commit it was started for. */
  async function verdict(
    threadId: string,
    id: string,
    commit: string,
    result: Verdict,
    findings: string,
  ): Promise<string> {
    const review = db.prepare("SELECT * FROM reviews WHERE thread_id = ? AND issue = ?").get(threadId, id) as
      | ReviewRow
      | undefined;
    if (!review) throw new Error(`This thread is not a review thread for ${issueLabel(id)}.`);
    if (commit.length < 7 || !review.sha.startsWith(commit)) {
      throw new Error(`This thread reviews commit ${review.sha}.`);
    }
    const { repo, sha } = review;
    return serial(repo, id, async () => {
      const current = reviewRow(repo, id, sha)!;
      if (current.verdict && current.verdict !== result) {
        throw new Error(`A "${current.verdict}" verdict is already recorded for this commit.`);
      }
      db.prepare(
        "UPDATE reviews SET verdict = ?, findings = COALESCE(findings, ?) WHERE repo = ? AND issue = ? AND sha = ?",
      ).run(result, findings, repo, id, sha);
      try {
        await apply(current, (await codeHost.pullRequests(repo, [id])).get(id));
        return "Verdict recorded.";
      } catch (error) {
        bb.log.warn(`verdict for ${keyOf(repo, id)} not applied yet: ${String(error)}`);
        return "Verdict recorded. The card will update on the next check.";
      }
    });
  }

  /** Starts the Review thread of a commit that has none. Runs inside the unit's chain. */
  async function startReview(build: BuildRow, sha: string): Promise<void> {
    const { repo, issue: id, parent } = build;
    const threadId = await spawn(
      build.project_id,
      `Review ${issueLabel(id)}: ${sha.slice(0, 7)}`,
      reviewRules({ repo, id, parent }, sha),
      { role: "review", repo, issue: id, sha },
      id,
      execution(await reviewer()),
    );
    db.transaction(() => {
      linkThread(threadId, build.project_id, repo, id, "review");
      db.prepare("INSERT INTO reviews (repo, issue, sha, thread_id, created_at) VALUES (?, ?, ?, ?, ?)").run(
        repo, id, sha, threadId, Date.now(),
      );
    })();
    changed();
  }

  /** The Build thread hands a commit to review, before it is pushed anywhere. */
  async function submit(threadId: string, id: string, commit: string): Promise<string> {
    const found = db.prepare("SELECT * FROM builds WHERE thread_id = ? AND issue = ?").get(threadId, id) as
      | BuildRow
      | undefined;
    if (!found) throw new Error(`This thread is not the Build thread of ${issueLabel(id)}.`);
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("Give the full commit id, from `git rev-parse HEAD`.");
    const { repo, parent } = found;
    return serial(repo, id, async () => {
      const issue = await trackerFor(repo).view(repo, id);
      const top = parent === null ? issue : await trackerFor(repo).view(repo, parent);
      if (top.aside) throw asideError(top.id);
      const { stage } = top;
      if (!issue.open || (stage !== "building" && stage !== "review")) throw new Error(`${issueLabel(id)} is not in Building.`);
      db.prepare("UPDATE builds SET submitted = ? WHERE repo = ? AND issue = ?").run(commit, repo, id);
      changed();
      const short = commit.slice(0, 7);
      const review = reviewRow(repo, id, commit);
      if (!review) {
        try {
          await startReview(buildRow(repo, id)!, commit);
        } catch (error) {
          bb.log.warn(`review of ${keyOf(repo, id)} did not start: ${String(error)}`);
          errors.set(keyOf(repo, id), "Review could not start, retrying");
          return `Recorded ${short}. Its review starts on a later check. Do not push it.`;
        }
        return `Review of ${short} started. Wait for the result. Do not push it.`;
      }
      if (!review.verdict) return `${short} is being reviewed. Wait for the result. Do not push it.`;
      if (review.verdict === "blocking") {
        if (!review.clarified || review.applied_at === null) {
          return `${short} had blocking findings, which are on the issue. Fix them in a new commit and submit that.`;
        }
        if (!(await allThreads()).some((thread) => thread.id === review.thread_id)) {
          return `The design was clarified since ${short} was reviewed, but its Review thread is gone. Submit a new commit; an empty one is fine.`;
        }
        db.transaction(() => {
          db.prepare(
            `UPDATE reviews SET verdict = NULL, findings = NULL, commented = 0, applied_at = NULL, counted = 0,
               opened = 0, clarified = 0, earlier_blocking = earlier_blocking + 1, created_at = ?
             WHERE repo = ? AND issue = ? AND sha = ?`,
          ).run(Date.now(), repo, id, commit);
          lead.queueMessage(review.thread_id, rereviewMessage({ repo, id, parent }, commit));
        })();
        changed();
        await lead.flush();
        return `The design was clarified, so ${short} is being reviewed again. Wait for the result. Do not push it.`;
      }
      // Asked again, such as after a failed push.
      db.prepare("UPDATE reviews SET opened = 0 WHERE repo = ? AND issue = ? AND sha = ?").run(repo, id, commit);
      return passedMessage({ repo, id, parent }, commit, review.findings ?? "");
    });
  }

  /** Posts the Build thread's answer to a comment it was sent. */
  async function reply(threadId: string, id: string, to: string, text: string): Promise<string> {
    const found = db.prepare("SELECT * FROM builds WHERE thread_id = ? AND issue = ?").get(threadId, id) as
      | BuildRow
      | undefined;
    if (!found) throw new Error(`This thread is not the Build thread of ${issueLabel(id)}.`);
    const { repo } = found;
    return serial(repo, id, async () => {
      const comment = events.sentComment(repo, id, to);
      if (!comment) throw new Error(`No comment or review "${to}" of ${issueLabel(id)} was sent to this thread.`);
      events.answered(repo, id, to, await codeHost.reply(repo, comment.pr, comment.reply_to, text));
      changed();
      return "Reply posted.";
    });
  }

  /**
   * Keeps an issue without sub-issues in Your review only while its pull request
   * has the reviewed commit. It moves there once per commit, so a card moved back
   * by hand stays.
   */
  async function place(build: BuildRow, pr: PullRequest | undefined, stage: "building" | "review"): Promise<void> {
    const { repo, issue: id, parent } = build;
    if (parent !== null || pr?.state === "merged" || pr?.fork) return;
    if (reviewedPr(build, pr)) {
      if (reviewRow(repo, id, pr!.head)!.opened) return;
      if (stage === "building") await trackerFor(repo).setStage(repo, id, "review");
      db.prepare("UPDATE reviews SET opened = 1 WHERE repo = ? AND issue = ? AND sha = ?").run(repo, id, pr!.head);
      changed();
    } else if (stage === "review" && (pr || build.submitted)) {
      await trackerFor(repo).setStage(repo, id, "building");
      changed();
    }
  }

  /** Starts a new Build thread for work whose pull request exists and whose thread is gone. */
  async function replacementBuild(build: BuildRow, title: string, pr: PullRequest): Promise<string> {
    const { repo, issue: id, parent, submitted } = build;
    return spawn(
      build.project_id,
      `Build ${issueLabel(id)}: ${title}`,
      replacementRules({ repo, id, parent }, pr.url, submitted),
      { role: "build", repo, issue: id },
      id,
      execution(await builder()),
    );
  }

  /**
   * The comments to send now: those of people who can write to the repository
   * and of listed bots, once no new one has arrived for a while.
   */
  async function readyComments(repo: string, id: string, pr: PullRequest): Promise<PrComment[]> {
    const unsent = events.unsent(repo, id, pr.comments ?? []);
    if (unsent.length === 0) return [];
    const bots = await reviewBots();
    const writers = new Map<string, boolean>();
    const wanted: PrComment[] = [];
    for (const comment of unsent) {
      if (comment.bot) {
        if (bots.has(botName(comment.author))) wanted.push(comment);
        continue;
      }
      let writes = writers.get(comment.author);
      if (writes === undefined) {
        try {
          writes = await codeHost.canWrite(repo, comment.author);
        } catch (error) {
          // It waits for a later check.
          bb.log.warn(`permission of a commenter on ${keyOf(repo, id)} not read: ${String(error)}`);
          writes = false;
        }
        writers.set(comment.author, writes);
      }
      if (writes) wanted.push(comment);
    }
    return wanted.every((comment) => Date.now() - comment.at >= QUIET_MS)
      ? wanted.sort((a, b) => a.at - b.at)
      : [];
  }

  /**
   * Sends the Build thread what is wrong with its pull request and what was said
   * on it. Until the head is one that passed review, with nothing newer on its
   * way, it all waits.
   */
  async function follow(build: BuildRow, title: string, pr: PullRequest | undefined): Promise<void> {
    const { repo, issue: id, parent } = build;
    if (!pr || pr.state === "merged" || pr.fork) return;
    if (checksPassed(pr)) events.reset(repo, id);
    if (!reviewedPr(build, pr)) return;
    const found = events.unrecorded(repo, id, pr);
    const comments = await readyComments(repo, id, pr);
    const heads = events.failingHeads(repo, id);
    // Nothing more is sent once the user has been asked. After the checks limit that lasts until approval
    // or passing checks; after the bot limit, until approval or a person's comment, not passing checks.
    if (found.length + comments.length === 0 || heads > MAX_FAILING_HEADS) return;
    if (events.botsCapped(repo, id, comments)) {
      if (events.holdBots(repo, id)) changed();
      return;
    }
    const checks = found.find((trouble) => trouble.kind === "checks");
    if (checks && heads === MAX_FAILING_HEADS) {
      events.record(repo, id, checks, false);
      changed();
      return;
    }
    const live = await liveBuild(repo, id);
    const threadId = live?.thread_id ?? await replacementBuild(build, title, pr);
    db.transaction(() => {
      if (!live) {
        linkThread(threadId, build.project_id, repo, id, "build");
        // The record stays, with the commit that was submitted.
        db.prepare("UPDATE builds SET thread_id = ?, since = ? WHERE repo = ? AND issue = ?").run(
          threadId, Date.now(), repo, id,
        );
      }
      lead.queueMessage(threadId, troubleMessage({ repo, id, parent }, pr, found, comments));
      for (const trouble of found) events.record(repo, id, trouble, true);
      events.recordComments(repo, id, pr, comments);
    })();
    changed();
  }

  /**
   * A merged pull request finishes the issue: Thruline sets it done, then closes the ticket as a
   * mirror write. That does not depend on a closing keyword, which Jira has none of, or on the
   * ticket still being open in the list. Only for issues Thruline built. When the tracker cannot
   * close it (no transition to Done, a screen that needs more), the card is flagged with the reason
   * instead of retrying forever, and the issue stays done.
   */
  async function closeMerged(repo: string, build: BuildRow, open: IssueData[], pr: PullRequest | undefined): Promise<void> {
    const id = build.issue;
    const key = keyOf(repo, id);
    if (pr?.state !== "merged") {
      if (closeFlags.delete(key)) changed();
      return;
    }
    // A subtask is done by its tracker's state, until the stages are keyed by item.
    if (build.parent === null) {
      const item = items.ensure(trackerOfId(id), { repo, id });
      if (item.stage !== "done" && !item.aside && !item.abandoned) {
        items.setStage(item.id, "done");
        changed();
      }
    }
    // Closed already, by a closing keyword or by hand: there is nothing to flag.
    if (!open.some((candidate) => candidate.id === id)) {
      if (closeFlags.delete(key)) changed();
      return;
    }
    if (closeFlags.get(key)?.pr === pr.number) return;
    const reason = await trackerFor(repo).mirrorClose(repo, id);
    if (reason === null) closeFlags.delete(key);
    else closeFlags.set(key, { pr: pr.number, reason: `Merged, but not closed: ${reason}` });
    changed();
  }

  /** One card: apply any waiting verdict, otherwise review its submitted commit and follow its pull request. */
  async function advance(repo: string, id: string, open: IssueData[], pr: PullRequest | undefined): Promise<void> {
    const waiting = db
      .prepare("SELECT * FROM reviews WHERE repo = ? AND issue = ? AND verdict IS NOT NULL AND applied_at IS NULL")
      .all(repo, id) as ReviewRow[];
    for (const review of waiting) await apply(review, pr);
    const build = buildRow(repo, id);
    if (build) await closeMerged(repo, build, open, pr);
    const find = (wanted: string) => open.find((candidate) => candidate.id === wanted);
    const issue = find(id);
    const owner = build?.parent ? find(build.parent) : issue;
    if (waiting.length > 0 || !build || !issue || !owner) return;
    const { stage } = owner;
    if (stage !== "building" && stage !== "review") return;
    // `open` may be from before the issue was set aside.
    if (aside.setAsideSince(repo, owner)) return;
    if (build.submitted && !reviewRow(repo, id, build.submitted)) await startReview(build, build.submitted);
    await place(build, pr, stage);
    await follow(build, issue.title, pr);
  }

  /**
   * Records which units of the issues in Building or Your review need the user:
   * what their cards and subtask rows say, and threads that are asking something.
   */
  async function recordInterruptions(repo: string, open: IssueData[], prs: Map<string, PullRequest>): Promise<void> {
    const live = new Map(
      (await allThreads()).map((thread) => [thread.id, { state: threadState(thread), updatedAt: thread.updatedAt }]),
    );
    const linked = db
      .prepare("SELECT thread_id, issue, role FROM threads WHERE repo = ? AND issue IS NOT NULL AND tracked = 1")
      .all(repo) as Array<{ thread_id: string; issue: string; role: Role }>;
    const needs = (issue: string, parent: string | null, blocked: string | null): Needs => ({
      issue,
      parent,
      reasons: [
        ...(blocked ? [blocked] : []),
        ...linked
          .filter((row) => row.issue === issue && live.get(row.thread_id)?.state === "waiting")
          .map((row) => `${ROLE_TITLES[row.role]} thread ${WAITING}`),
      ],
    });
    const units: Needs[] = [];
    for (const issue of open) {
      const { id, parent, stage } = issue;
      if (parent !== null || (stage !== "building" && stage !== "review")) continue;
      // `open` may be from before the issue was set aside.
      if (aside.setAsideSince(repo, issue)) continue;
      units.push(needs(id, null, cardBlocker(repo, issue, stage, prs.get(id), live)));
      for (const sub of issue.subIssues.filter((sub) => sub.local && sub.state === "open")) {
        units.push(needs(sub.id, id, lead.subtaskState(repo, id, sub, prs.get(sub.id), live).blocker));
      }
    }
    interruptions.record(repo, units);
  }

  /** The background check: GitHub has no events for plugins. */
  async function check(): Promise<void> {
    await lead.flush();
    const builds = db.prepare("SELECT * FROM builds").all() as BuildRow[];
    const leads = db.prepare("SELECT repo, issue FROM leads").all() as Array<{ repo: string; issue: string }>;
    const repos = new Set([
      ...[...builds, ...leads].map((row) => row.repo),
      ...queue.approvedRepos(),
      // So that a row closes even when nothing else is left of its issue.
      ...interruptions.repos(),
    ]);
    if (repos.size === 0) return;
    const known = new Set((await projects()).map((project) => project.repo));
    for (const repo of repos) {
      if (!known.has(repo)) continue;
      try {
        const { open, pullRequests: prs } = await current(repo);
        const attempt = async (key: string, id: string, work: () => Promise<void>) => {
          try {
            await serial(repo, id, work);
            if (errors.delete(key)) changed();
          } catch (error) {
            bb.log.warn(`check of ${key} failed: ${String(error)}`);
            errors.set(key, "Automation failed, retrying");
            changed();
          }
        };
        for (const { issue: id } of builds.filter((build) => build.repo === repo)) {
          await attempt(keyOf(repo, id), id, () => advance(repo, id, open, prs.get(id)));
        }
        for (const { issue: id } of leads.filter((row) => row.repo === repo)) {
          const issue = open.find((candidate) => candidate.id === id);
          if (!issue) continue;
          await attempt(leadKey(repo, id), id, async () => {
            if (!(aside.setAsideSince(repo, issue))) await lead.tick(repo, issue);
          });
        }
        await lead.flush();
        // All at once, so one slow or failing start holds back no other. After the
        // cards have moved, so an issue they unblocked starts now.
        await Promise.all(queue.approved(repo).map(({ issue }) => serial(repo, issue, () => tryStart(repo, issue))));
        await recordInterruptions(repo, open, prs);
      } catch (error) {
        // Rate limits and outages: try again on the next run.
        bb.log.warn(`check of ${repo} failed: ${String(error)}`);
      }
    }
  }

  /** Why a card needs the user, or null. */
  function blocker(
    repo: string,
    id: string,
    stage: string,
    pr: PullRequest | undefined,
    live: ReadonlyMap<string, LiveThread>,
  ): string | null {
    const error = closeFlags.get(keyOf(repo, id))?.reason ?? errors.get(keyOf(repo, id)) ?? null;
    const build = buildRow(repo, id);
    if (error !== null && closeFlags.has(keyOf(repo, id))) return error;
    if (!build || (stage !== "building" && stage !== "review")) return error;
    const asks = lead.consults.pending(repo, id, live);
    if (asks?.blocker) return asks.blocker;
    const builder = live.get(build.thread_id);
    const rounds = sendBacks(repo, id);
    // While the Design thread has it, the user is not asked about what it decides.
    const consulting = lead.consults.open(repo, id);
    // Nor is a thread stalled while it waits for that, or for the Lead's answer.
    const held = consulting || db
      .prepare("SELECT 1 FROM questions WHERE repo = ? AND issue = ? AND thread_id = ?")
      .get(repo, id, build.thread_id) !== undefined;
    if (stage === "building") {
      if (!builder) return "Build thread is gone";
      if (!consulting && rounds > MAX_SEND_BACKS) return `${rounds} blocking reviews`;
    }
    const open = pr && pr.state !== "merged" ? pr : undefined;
    // A fork is not something Thruline's Build thread pushes to, so the user has to look.
    if (open?.fork) return "Fork PR, not reviewed";
    const { submitted } = build;
    const review = submitted ? reviewRow(repo, id, submitted) : undefined;
    if (review && !review.verdict) {
      const thread = live.get(review.thread_id);
      if (!thread) return "Review thread is gone";
      if (thread.state === "failed") return "Review thread failed";
      if (stalled(thread, review.created_at)) return "Review stalled";
    }
    // Nothing may be pushed before it passes, so this was pushed around the review.
    if (open && !passed(repo, id, open.head)) return "Unreviewed commit on PR";
    if (open) {
      const heads = events.failingHeads(repo, id);
      if (heads > MAX_FAILING_HEADS) return `Checks failed on ${heads} commits`;
      if (events.botsHeld(repo, id)) return `Bot comments after ${MAX_BOT_ROUNDS} rounds`;
      const trouble = reviewedPr(build, open)
        ? events.blocker(repo, id, open, builder, (since) => !held && stalled(builder!, since))
        : null;
      if (trouble) return trouble;
    }
    // Waiting on the Build thread: for a commit, a fix or the push of a passed one.
    const unpushed = review?.verdict === "pass" && pr?.head !== submitted;
    const owed = !submitted ? (pr ? null : build.since)
      : review?.verdict === "blocking" || unpushed ? review!.applied_at
      : null;
    if (stage === "building" && builder && !held && owed !== null && stalled(builder, owed)) {
      return unpushed ? "Push stalled" : "Build stalled";
    }
    return error;
  }

  /** What happens on this unit's pull request is Thruline's to send, and its blocker says when the user is needed. */
  const handles = (repo: string, id: string, stage: string | null): boolean =>
    (stage === "building" || stage === "review") && buildRow(repo, id) !== undefined;

  /** Why the card needs the user: its own work, its Lead or a failed check. */
  function cardBlocker(
    repo: string,
    issue: IssueData,
    stage: string,
    pr: PullRequest | undefined,
    live: ReadonlyMap<string, LiveThread>,
  ): string | null {
    // A split issue's work is shown on its subtasks.
    const work = issue.subIssues.length > 0
      ? errors.get(keyOf(repo, issue.id)) ?? null
      : blocker(repo, issue.id, stage, pr, live);
    return work ?? lead.blocker(repo, issue, live) ?? errors.get(leadKey(repo, issue.id)) ?? null;
  }

  return {
    ready, design, readyAsIs, dismiss, dismissed, approve, approveSubtask, submit, verdict, reply, reviewPassed, check,
    cardBlocker, handles, sendRole, adoptBuild, liveBuild, serial,
    units, size, lead, setAside: aside.setAside, resume: aside.resume, abandon: aside.abandon,
  };
}
