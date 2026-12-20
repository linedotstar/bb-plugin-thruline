// Thruline backend. The issue tracker owns each card's stage and its sub-issues
// are its subtasks; the plugin database remembers which threads are tracked, what they
// link to and what the automation in lib/flow.ts has already done. The page and
// the background check read GitHub from the copy in lib/store.ts.
import { createHash } from "node:crypto";
import { PluginCliError, cliCommand, defineCli, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  LINK_ROLES, OPEN_STAGES, SIZES, STAGE_TITLES, threadState,
  type LinkRole, type Role, type Size,
} from "./lib/board";
import { createCleanup, type Archived } from "./lib/cleanup";
import { githubCodeHost, repoFromRemote } from "./lib/codehost";
import { COST_ROLES, issueCosts, issueTokens, type LinkedThread, type UsageCache } from "./lib/cost";
import { botName, createEvents } from "./lib/events";
import { MIGRATIONS, SUBTASK_WORKTREE_MIGRATIONS, createFlow, reviewRecords } from "./lib/flow";
import { IDENTITY_MIGRATIONS, ISSUE_TABLES, LINE_ITEM_MIGRATIONS, SOURCE_BY_ID_MIGRATIONS, createLineItems } from "./lib/line-items";
import { MAX_JQL, SOURCE_CONFIG_MIGRATIONS, createSourceConfig, sourcesProblem } from "./lib/sources";
import { localTracker } from "./lib/local-tracker";
import { ownedTrackers } from "./lib/owned";
import { publish } from "./lib/publish";
import { asideError } from "./lib/aside";
import { createInterruptions } from "./lib/interruptions";
import { createQueue } from "./lib/queue";
import { waitsNote } from "./lib/subtasks";
import { createReads, execGh, mapLimited, type RunGh } from "./lib/gh";
import { execGit, type RunGit } from "./lib/git";
import { filingNote, designRules } from "./lib/roles";
import {
  CATEGORIES, CLOSED_LIMIT, PHASES, WINDOWS, closedSince, costStatsOf, isCompleted, joinStatsInputs, periodOf, pullsOf, scopeStatsInput, statsOf,
  type StatsWindow,
} from "./lib/stats";
import { OPEN_LIMIT, POLL_MS, SNAPSHOTS_MIGRATION, SOURCE_SNAPSHOTS_MIGRATION, conditionalReads, createStore, sourceKey, unitIds } from "./lib/store";
import { PROJECT_KEY, dialectFor, githubDialect, isIssueId, isLocal, issueLabel, jiraDialect, localDialect } from "./lib/dialect";
import { looksQualified } from "./lib/identity";
import {
  JiraError, NOT_SET_UP, createJiraClient, jiraTracker, normaliseSite, type JiraConfig,
} from "./lib/jira";
import { MAX_BODY, MAX_TITLE, runIssue } from "./lib/issue-cli";
import { ancestorSchema, createTrackers, githubTracker, threadNote, type IssueData } from "./lib/tracker";

const CHANGED = "changed";
/** The old per-repository tracker binding. Kept, and read once to seed the default Jira project for new issues. */
const REPO_TRACKERS_MIGRATION = "CREATE TABLE repo_trackers (repo TEXT PRIMARY KEY, kind TEXT NOT NULL, project_key TEXT)";
const MAX_FINDINGS = 30_000;
const MAX_REPLY = 30_000;

const threadRef = z.object({
  threadId: z.string(),
  title: z.string(),
  state: z.enum(["waiting", "failed", "working", "idle"]),
});
const cardThread = threadRef.extend({ role: z.enum([...LINK_ROLES, "lead", "helper"]) });
const pullRequest = z.object({
  number: z.number(),
  url: z.string(),
  state: z.enum(["draft", "open", "merged"]),
  checks: z.enum(["failing", "pending", "ok"]),
  changesRequested: z.boolean(),
  head: z.string(),
  baseSha: z.string(),
  fork: z.boolean(),
  mergeable: z.enum(["clean", "conflicting", "unknown"]),
  checkRuns: z.array(z.object({ name: z.string(), url: z.string(), finished: z.boolean(), failed: z.boolean() })).nullable(),
});
const size = z.enum(SIZES);
// What gets one pull request: each sub-issue, or an issue without any.
const unit = z.object({
  id: z.string(),
  size: size.nullable(),
  // The user may set it until the unit is approved.
  sizable: z.boolean(),
});
// The open "blocked by" links, approved or not; null when nothing blocks.
const blocked = z.object({
  by: z.array(z.object({ name: z.string(), url: z.string(), local: z.boolean() })),
  unread: z.boolean(),
}).nullable();
const subtask = z.object({
  id: z.string(),
  name: z.string(),
  stage: z.enum([...OPEN_STAGES, "done"]),
  approved: z.boolean(),
  threads: z.array(cardThread),
  pr: pullRequest.nullable(),
  // What happens on the pull request goes to the Build thread, not to the user.
  handled: z.boolean(),
  // The commit last handed to review passed it.
  reviewPassed: z.boolean(),
  blocker: z.string().nullable(),
  // Why nothing is happening yet, when the user has nothing to do about it.
  waiting: z.string().nullable(),
  // The thread a question or a wait on Design is about.
  asking: z.string().nullable(),
  url: z.string(),
  blocked,
});
// Where an item is: its repository, and the bb project that has it.
const where = { repo: z.string(), projectId: z.string() };
const card = z.object({
  id: z.string(),
  ...where,
  title: z.string(),
  url: z.string(),
  stage: z.enum([...OPEN_STAGES, "done"]),
  threads: z.array(cardThread),
  pr: pullRequest.nullable(),
  handled: z.boolean(),
  reviewPassed: z.boolean(),
  // Why the card needs the user, when the automation is stuck.
  blocker: z.string().nullable(),
  // In Ready and approved: the work has not started yet.
  approved: z.boolean(),
  // Why it has not, or what a started one waits on, when that needs nothing from the user.
  waiting: z.string().nullable(),
  // The thread a question or a wait on Design is about.
  asking: z.string().nullable(),
  blocked,
  // The chains of parents (GitHub projects) of an open issue, outermost first. One chain for each way it is placed.
  ancestry: z.array(z.array(ancestorSchema)),
  // How many sub-issues the issue has, approved or not.
  subIssueCount: z.number(),
  // Sub-issues, once the design is approved. Empty when there are none to show.
  subtasks: z.array(subtask),
  // Every unit, approved or not.
  units: z.array(unit),
  // A Done row of an issue closed as not planned, listed while it can be archived.
  notPlanned: z.boolean(),
  // Closed in its tracker while Thruline still has it open (drift). Its stage is unchanged.
  drifted: z.boolean(),
  // A Done row with threads the Archive button would archive.
  archivable: z.boolean(),
  // Why something of a closed issue is left.
  note: z.string().nullable(),
});
export type Card = z.infer<typeof card>;
export type ThreadRef = z.infer<typeof threadRef>;
export type CardThread = z.infer<typeof cardThread>;

// A set-aside issue, which has no stage to show a card in.
const asideIssue = z.object({ id: z.string(), title: z.string(), url: z.string() });
// Where an issue of the Inbox is placed, as a card's `ancestry` says.
const placed = { ancestry: z.array(z.array(ancestorSchema)) };
export type AsideIssue = z.infer<typeof asideIssue>;

// What a thread's banner and design tab show.
const threadCard = z.discriminatedUnion("kind", [
  // Neither tracked nor linked to an issue.
  z.object({ kind: z.literal("none") }),
  // Tracked, with no issue yet.
  z.object({
    kind: z.literal("inbox"),
    thread: threadRef,
    // The repository New issue and Attach act on, and the others to choose from
    // when the thread's own project has none.
    projectId: z.string().nullable(),
    projects: z.array(z.object({ id: z.string(), name: z.string() })),
    attachable: z.array(z.object({ id: z.string(), title: z.string() })),
    error: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("issue"),
    projectId: z.string(),
    repo: z.string(),
    card,
    designThreadId: z.string().nullable(),
  }),
  z.object({ kind: z.literal("aside"), repo: z.string(), issue: asideIssue }),
]);
export type ThreadCard = z.infer<typeof threadCard>;

// An issue's description and subtasks, as GitHub has them now.
const design = z.object({
  title: z.string(),
  url: z.string(),
  body: z.string(),
  // Sent with an approval, which is refused if the design is not this one any more.
  version: z.string(),
  subtasks: z.array(z.object({
    id: z.string(),
    title: z.string(),
    url: z.string(),
    state: z.enum(["open", "completed", "dropped"]),
    blocked,
  })),
});
export type Design = z.infer<typeof design>;

/**
 * Changes with what the design tab shows: the description and, of each subtask,
 * its title, state and blockers. A closed one's blockers are not shown.
 */
const designVersion = (body: string, { subIssues }: IssueData): string =>
  createHash("sha256")
    .update(JSON.stringify([body.replace(/\r\n?/g, "\n").trim(), subIssues.map((sub) =>
      [sub.id, sub.title, sub.state, sub.state === "open" ? [...sub.waitsOn].sort() : []])]))
    .digest("hex");

class DesignChanged extends Error {}

const repoName = z.string().regex(/^[\w.-]+\/[\w.-]+$/);
const issueId = z.string().refine(isIssueId, "Not an issue ID");
const ok = z.object({ ok: z.literal(true) });
const itemSource = z.enum(["local", "github", "jira"]);
type ItemSource = z.infer<typeof itemSource>;
const isItemSource = (value: string): value is ItemSource => itemSource.safeParse(value).success;

const totals = z.object({
  issues: z.number(),
  pulls: z.number(),
  points: z.number(),
  unsized: z.number(),
  medianCycle: z.number().nullable(),
  abandoned: z.number(),
});
const rework = z.object({
  units: z.number(),
  unreviewed: z.number(),
  firstPass: z.number(),
  mostRounds: z.object({ unit: z.string(), url: z.string(), rounds: z.number() }).nullable(),
  rounds: z.array(z.object({ group: z.enum(["all", ...SIZES]), count: z.number(), median: z.number().nullable() })),
  pulls: z.number(),
  conflicted: z.number(),
  failedChecks: z.number(),
  comments: z.number(),
});
const interruptions = z.object({
  issues: z.number(),
  before: z.number(),
  total: z.number(),
  uninterrupted: z.number(),
  categories: z.array(z.object({ category: z.enum(CATEGORIES), count: z.number(), time: z.number() })),
});
const statsResult = z.object({
  // There are closed issues beyond those read.
  more: z.boolean(),
  totals,
  previous: totals.nullable(),
  buckets: z.array(z.object({ start: z.number(), issues: z.number(), pulls: z.number(), points: z.number() })),
  phases: z.array(z.object({
    group: z.enum(["all", ...SIZES]),
    count: z.number(),
    phases: z.array(z.object({ phase: z.enum(PHASES), share: z.number().nullable(), median: z.number().nullable() })),
  })),
  rework,
  previousRework: rework.nullable(),
  recordedSince: z.number(),
  interruptions,
  previousInterruptions: interruptions.nullable(),
  issues: z.array(z.object({
    id: z.string(),
    title: z.string(),
    url: z.string(),
    size: size.nullable(),
    split: z.boolean(),
    points: z.number().nullable(),
    unsized: z.number(),
    units: z.number(),
    completedAt: z.number(),
    cycle: z.number().nullable(),
    waiting: z.number().nullable(),
    added: z.number().nullable(),
    removed: z.number().nullable(),
    rounds: z.number().nullable(),
    unreviewed: z.number(),
    interruptions: z.number().nullable(),
  })),
});
export type StatsResult = z.infer<typeof statsResult>;
const costFigures = z.object({
  total: z.number().nullable(),
  medianPerIssue: z.number().nullable(),
  perPoint: z.number().nullable(),
  estimated: z.boolean(),
});
const statsCostResult = z.object({
  ...costFigures.shape,
  previous: costFigures.nullable(),
  completed: z.number(),
  unpriced: z.number(),
  pointed: z.number(),
  medianPerPoint: z.number().nullable(),
  bySize: z.array(z.object({ size, count: z.number(), median: z.number().nullable() })),
  roles: z.array(z.object({ role: z.enum(COST_ROLES), total: z.number() })),
  issues: z.array(z.object({
    id: z.string(), url: z.string(), completedAt: z.number(), cost: z.number(), estimated: z.boolean(),
    perPoint: z.number().nullable(),
  })),
  tokens: z.array(z.object({
    role: z.enum(COST_ROLES), input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number(),
    model: z.string().nullable(), units: z.number(),
  })),
  threads: z.number(),
  unread: z.number(),
});

const issueSummary = z.object({ id: z.string(), title: z.string(), url: z.string(), author: z.string(), createdAt: z.string() });
const sourcesInput = z.object({
  github: z.object({ enabled: z.boolean() }),
  jira: z.object({ enabled: z.boolean(), jql: z.string().max(MAX_JQL), newProject: z.string().max(40) }),
  defaults: z.object({ tracker: z.enum(["github", "jira", "local"]), repo: z.string().max(200) }),
});
const sourcesState = sourcesInput.extend({
  // What the Jira account is set up with: the settings, never the token.
  jira: sourcesInput.shape.jira.extend({
    configured: z.boolean(), site: z.string().nullable(), email: z.string().nullable(), hasToken: z.boolean(),
  }),
});

export const rpcContract = defineRpcContract({
  projects: {
    input: z.null(),
    output: z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), repo: z.string() })) }),
  },
  // The threads on the board, which is one for everyone.
  tracked: {
    input: z.null(),
    output: z.object({ threads: z.array(z.object({ threadId: z.string() })) }),
  },
  board: {
    // `refresh` reads GitHub again first. There is one board: every project's repository, in one Queue.
    input: z.object({ refresh: z.boolean().optional() }),
    output: z.object({
      // When GitHub was last read, and why it could not be since.
      sync: z.object({ syncedAt: z.number(), error: z.string().nullable() }),
      // Why the GitHub projects of the issues could not be read.
      projectsError: z.string().nullable(),
      // Open issues in priority order, then closed ones.
      cards: z.array(card),
      // Tracked threads with no issue yet, with the repository they belong to when they have one.
      inbox: z.array(threadRef.extend({ projectId: z.string(), repo: z.string().nullable() })),
      // Set-aside issues, in priority order.
      aside: z.array(asideIssue.extend(where).extend(placed)),
      // Open issues with no stage that the user can import, newest first.
      issues: z.array(z.object({
        id: z.string(), title: z.string(), url: z.string(), author: z.string(), createdAt: z.string(), ...where, ...placed,
      })),
      // Open issues that are not on the board, offered when attaching.
      offBoard: z.array(z.object({ id: z.string(), title: z.string(), ...where })),
      // Recent threads that are not tracked.
      recent: z.array(threadRef),
      // Assigned Jira issues with no repository yet: each needs one chosen before it can be designed.
      needsRepo: z.array(issueSummary),
      // Assigned GitHub issues in a repository that has no bb project, which cannot be built until one is added.
      noProject: z.array(issueSummary.extend({ repo: z.string() })),
      // A source that could not be read, with why; the others still show.
      sourceErrors: z.array(z.object({ source: z.enum(["github", "jira"]), error: z.string() })),
    }),
  },
  // What the Burn plugin says each issue has cost; none without it.
  costs: {
    input: z.null(),
    output: z.object({
      costs: z.array(z.object({
        repo: z.string(),
        id: z.string(),
        total: z.number(),
        estimated: z.boolean(),
        roles: z.array(z.object({ role: z.enum(COST_ROLES), total: z.number() })),
      })),
    }),
  },
  // How the work has gone, for the stats page.
  stats: {
    input: z.object({ window: z.enum(WINDOWS) }),
    output: statsResult,
  },
  // Apart from `stats`, so that a slow Burn never delays the page. Null without Burn, or with no thread to ask about.
  statsCosts: {
    input: z.object({ window: z.enum(WINDOWS) }),
    output: z.object({ costs: statsCostResult.nullable() }),
  },
  track: { input: z.object({ threadId: z.string() }), output: ok },
  dismiss: { input: z.object({ threadId: z.string() }), output: ok },
  promote: {
    // projectId picks the repository for a thread whose own project has none.
    input: z.object({
      threadId: z.string(),
      projectId: z.string(),
      title: z.string().trim().min(1).max(MAX_TITLE),
      body: z.string().max(20_000),
      source: itemSource.optional(),
    }),
    output: z.object({ id: z.string() }),
  },
  // Where new items of a project go, and what it can choose between: local, and its tracker.
  creationSources: {
    input: z.object({ projectId: z.string() }),
    output: z.object({ default: itemSource, tracker: z.enum(["github", "jira"]) }),
  },
  setDefaultSource: { input: z.object({ projectId: z.string(), source: itemSource }), output: ok },
  attach: {
    input: z.object({ threadId: z.string(), projectId: z.string(), id: issueId, role: z.enum(LINK_ROLES) }),
    output: ok,
  },
  threadCard: {
    // projectId picks the repository for a tracked thread whose own project has none.
    // An archived thread, or one whose environment is gone, has nothing unless the design tab asks.
    input: z.object({ threadId: z.string(), projectId: z.string().optional(), tab: z.boolean().optional() }),
    output: threadCard,
  },
  issueDesign: {
    input: z.object({ repo: repoName, id: issueId }),
    output: design,
  },
  approve: {
    // `seen` is the version of the design the user read.
    input: z.object({ projectId: z.string(), id: issueId, seen: z.string().optional() }),
    // Null while the issue is blocked. `stale`: nothing was approved, the design has changed.
    output: z.object({ threadId: z.string().nullable(), stale: z.boolean().optional() }),
  },
  // Importing an issue written outside Thruline.
  design: {
    input: z.object({ projectId: z.string(), id: issueId }),
    output: z.object({ threadId: z.string() }),
  },
  readyAsIs: { input: z.object({ projectId: z.string(), id: issueId }), output: ok },
  dismissIssue: { input: z.object({ repo: repoName, id: issueId }), output: ok },
  // A sub-issue added since the design was approved, or with a changed design.
  approveSubtask: {
    input: z.object({ repo: repoName, parent: issueId, id: issueId, seen: z.string().optional() }),
    output: z.object({ ok: z.boolean(), stale: z.boolean().optional() }),
  },
  // Cleans up a closed issue at once. `confirmed` are the environments to
  // archive the threads of even with uncommitted changes.
  archive: {
    input: z.object({ repo: repoName, id: issueId, confirmed: z.array(z.string()).optional() }),
    output: z.object({ left: z.number(), unconfirmed: z.array(z.string()) }),
  },
  // Pauses an issue and stops its threads. `failed` are those that could not be stopped.
  setAside: {
    input: z.object({ repo: repoName, id: issueId }),
    output: z.object({ failed: z.array(z.string()) }),
  },
  resume: { input: z.object({ repo: repoName, id: issueId }), output: ok },
  // Ends an issue: closes it as not planned, with its pull requests, and archives its threads.
  abandon: {
    input: z.object({ repo: repoName, id: issueId }),
    output: z.object({ failed: z.array(z.string()) }),
  },
  // Sizes a unit of `issue`, which is `id` itself when it has no sub-issues.
  setSize: {
    input: z.object({ repo: repoName, issue: issueId, id: issueId, size }),
    output: ok,
  },
  // What Thruline reads to find work, and what new items default to. Never the Jira token.
  sources: { input: z.object({}), output: sourcesState },
  setSources: { input: sourcesInput, output: ok },
  // Gives an item that has no repository one: a Jira item is made at the repository of a bb project.
  setItemRepo: { input: z.object({ id: issueId, repo: repoName }), output: ok },
  // Whether the Jira account works and, when a project key is given, that it exists and can have sub-tasks.
  checkJira: {
    input: z.object({ projectKey: z.string().max(40).optional() }),
    output: z.object({
      ok: z.boolean(),
      project: z.string().optional(),
      subtaskType: z.boolean(),
      problems: z.array(z.string()),
    }),
  },
  // Gives an issue the priority of the target.
  reorder: {
    // `targetRepo` is the target's repository when it is another one: the Queue is one order across them.
    input: z.object({ repo: repoName, id: issueId, target: issueId, targetRepo: repoName.optional() }),
    output: ok,
  },
});

interface Row {
  thread_id: string;
  project_id: string;
  repo: string | null;
  issue: string | null;
  role: LinkRole | "lead";
  tracked: number;
}

/** `expose` gives tests one round of the poller. */
export function createThruline(
  runGh: RunGh,
  expose?: (poll: () => Promise<void>) => void,
  runGit: RunGit = execGit,
) {
  return function thruline(bb: BbPluginApi) {
    const db = bb.storage.database();
    const reads = createReads((repo) => store.outdate(repo));
    // Tests provide a command-shaped fake that only knows the GraphQL fixture.
    const rest = runGh === execGh;
    const run = rest ? conditionalReads(runGh, db) : runGh;
    const jira = createJiraClient(readJiraConfig);
    /** The issues Thruline works on in a repository, which a scoped read still shows: not the finished ones. */
    const trackedIds = (repo: string): string[] =>
      (db.prepare(
        `SELECT issue FROM (
           SELECT issue FROM threads WHERE tracked = 1 AND repo = $repo COLLATE NOCASE AND issue IS NOT NULL
           UNION SELECT issue FROM line_items WHERE repo = $repo COLLATE NOCASE AND source != 'local' AND issue IS NOT NULL
         ) WHERE issue NOT IN (
           SELECT issue FROM line_items WHERE repo = $repo COLLATE NOCASE AND issue IS NOT NULL
             AND (source = 'local' OR stage = 'done' OR closed_at IS NOT NULL)
         )`,
      ).all({ repo }) as Array<{ issue: string | number }>).map((row) => String(row.issue));
    const sourceConfig = createSourceConfig(db);
    /** The Jira keys Thruline works on, in any repository: always read, assigned or not. */
    const trackedJiraIds = (): string[] =>
      (db.prepare(
        `SELECT issue FROM (
           SELECT issue FROM threads WHERE tracked = 1 AND issue IS NOT NULL
           UNION SELECT issue FROM line_items WHERE source = 'jira' AND issue IS NOT NULL
         ) WHERE issue NOT IN (
           SELECT issue FROM line_items WHERE issue IS NOT NULL AND (stage = 'done' OR closed_at IS NOT NULL)
         )`,
      ).all() as Array<{ issue: string | number }>).map((row) => String(row.issue)).filter((id) => jiraDialect.isId(id));
    /** The repository an issue key was given, or null while it has none. */
    const repoOfKey = (key: string): string | null =>
      (db.prepare("SELECT repo FROM line_items WHERE issue = ? AND repo IS NOT NULL ORDER BY rowid LIMIT 1").get(key) as
        | { repo: string }
        | undefined)?.repo ?? null;
    /** What the sources are set to; Jira is on by default once its site, email and token are set. */
    async function sourcesNow() {
      const settled = await settings.get();
      sourceConfig.seedJql(settled.jiraJql);
      return sourceConfig.read((await readJiraConfig()) !== null);
    }
    // What each source last failed with, so that the board says which one, and the others still show.
    const sourceErrors = new Map<"github" | "jira", string>();
    const jiraIssues = jiraTracker(jira, reads, Date.now, {
      extra: async () => (await sourcesNow()).jira.jql,
      tracked: trackedJiraIds,
      repoOf: repoOfKey,
      newProject: async () => (await sourcesNow()).jira.newProject || null,
    });
    const githubIssues = githubTracker(run, reads, rest, { tracked: trackedIds });
    // A source turned off, or not set up, shows nothing of its own; the issues Thruline tracks are still read by key.
    const gatedGithub: typeof githubIssues = {
      ...githubIssues,
      list: async (repo, state, limit) => ((await sourcesNow()).github.enabled ? githubIssues.list(repo, state, limit) : []),
      assigned: async (state) => ((await sourcesNow()).github.enabled ? githubIssues.assigned(state) : []),
    };
    const gatedJira: typeof jiraIssues = {
      ...jiraIssues,
      async list(repo, state, limit) {
        if (!(await sourcesNow()).jira.enabled || !(await readJiraConfig())) return [];
        return jiraIssues.list(repo, state, limit);
      },
      async unplaced(state, limit) {
        if (!(await sourcesNow()).jira.enabled || !(await readJiraConfig())) return [];
        return jiraIssues.unplaced(state, limit);
      },
    };
    const rawTrackerFor = createTrackers({ github: gatedGithub, jira: gatedJira }, (kind, error) => {
      if (error === null) sourceErrors.delete(kind);
      else sourceErrors.set(kind, error);
    });
    const codeHost = githubCodeHost(run, reads, (repo) => new Set(
      (db.prepare("SELECT issue FROM builds WHERE repo = ?").all(repo) as Array<{ issue: string }>)
        .map((row) => row.issue),
    ));
    bb.storage.migrate(db, [
      `CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        repo TEXT,
        issue INTEGER,
        tracked INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `ALTER TABLE threads ADD COLUMN role TEXT NOT NULL DEFAULT 'design'`,
      ...MIGRATIONS,
      SNAPSHOTS_MIGRATION,
      REPO_TRACKERS_MIGRATION,
      ...LINE_ITEM_MIGRATIONS,
      // New statements go at the end of this list: migrations are numbered by position.
      ...SUBTASK_WORKTREE_MIGRATIONS,
      // Global identity, and snapshots by source. Additive: nothing is dropped or rewritten.
      SOURCE_SNAPSHOTS_MIGRATION,
      ...IDENTITY_MIGRATIONS,
      // Account-level sources, and a tracker that follows from an issue's id and not from its repository.
      ...SOURCE_CONFIG_MIGRATIONS,
      ...SOURCE_BY_ID_MIGRATIONS,
      // The stage an issue closed outside Thruline was in, for a reopening to restore (lib/cleanup.ts).
      `ALTER TABLE cleanups ADD COLUMN reopen_stage TEXT`,
    ]);
    // Thruline owns the stage of every issue; the trackers only mirror it.
    const items = createLineItems(db);
    const trackerFor = ownedTrackers({
      trackerFor: rawTrackerFor, local: localTracker(items), items, kinds: { github: gatedGithub, jira: gatedJira }, log: bb.log, outdate: (repo) => store.outdate(repo),
    });
    const store = createStore(
      trackerFor, codeHost, db,
      // One snapshot per repository: what the account-wide reads give for it, whichever tracker.
      (repo) => sourceKey("github", repo),
      (repo) => (["github", "jira", "local"] as const).map((kind) => sourceKey(kind, repo)),
    );
    try {
      items.loadLocals();
      items.backfillIdentity();
    } catch {
      // A database migrated only part way, as the upgrade tests leave one, has no items yet.
    }
    const settings = bb.settings.define({
      buildProvider: {
        type: "string",
        label: "Build provider",
        description: "Provider id for build threads (see `bb provider list`).",
        default: "claude-code",
      },
      buildModel: {
        type: "string",
        label: "Build model",
        description: "Leave empty for the provider's default.",
        default: "",
      },
      reviewProvider: {
        type: "string",
        label: "Review provider",
        description: "Provider id for review threads (see `bb provider list`).",
        default: "codex",
      },
      reviewModel: {
        type: "string",
        label: "Review model",
        description: "Leave empty for the provider's default.",
        default: "",
      },
      leadProvider: {
        type: "string",
        label: "Lead provider",
        description: "Provider id for Lead threads and the Design threads Thruline starts (see `bb provider list`).",
        default: "claude-code",
      },
      leadModel: {
        type: "string",
        label: "Lead model",
        description: "Leave empty for the provider's default.",
        default: "",
      },
      parallelSubtasks: {
        type: "number",
        label: "Subtasks built at once",
        description: "How many independent subtasks of one issue are built at the same time, each in its own worktree. 1 builds them one at a time.",
        default: 2,
      },
      reviewBots: {
        type: "string",
        label: "Review bots",
        description: "Logins of bots whose pull request reviews and comments go to Build threads, separated by commas.",
        default: "",
      },
      jiraSite: {
        type: "string",
        label: "Jira site URL",
        description: "The site Thruline reads your assigned Jira issues from, such as https://acme.atlassian.net. Turn Jira on or off, and set its extra JQL, in Sources.",
        default: "",
      },
      jiraEmail: {
        type: "string",
        label: "Jira email",
        description: "The email of the Atlassian account the API token belongs to.",
        default: "",
      },
      jiraToken: {
        type: "string",
        label: "Jira API token",
        description: "Stored apart from the database and never given to threads. Create a scoped token with only read:jira-work and write:jira-work, for an account that sees only the projects Thruline works in; a scoped token also needs the Jira cloud ID.",
        secret: true,
        default: "",
      },
      jiraJql: {
        type: "string",
        label: "Jira extra JQL (moved to Sources)",
        description: "Edit this in Sources. What is set here is used once, to fill in the extra JQL there.",
        default: "",
      },
      jiraCloudId: {
        type: "string",
        label: "Jira cloud ID",
        description: "Needed for a scoped API token: the cloudId from https://<your-site>/_edge/tenant_info. When set, requests go to api.atlassian.com instead of the site. Leave empty for an unscoped token.",
        default: "",
      },
    });

    /** The Jira site, email and token, read each time so that edits apply at once. Null when not all are set. */
    async function readJiraConfig(): Promise<JiraConfig | null> {
      const { jiraSite, jiraEmail, jiraToken, jiraCloudId } = await settings.get();
      const site = normaliseSite(jiraSite);
      const email = jiraEmail.trim();
      const token = jiraToken.trim();
      const cloudId = jiraCloudId.trim();
      return site && email && token ? { site, email, token, ...(cloudId && { cloudId }) } : null;
    }

    const changed = () => bb.realtime.publish(CHANGED, {});
    const trackedRows = () =>
      db.prepare("SELECT * FROM threads WHERE tracked = 1 ORDER BY updated_at DESC").all() as Row[];
    const rowFor = (threadId: string) =>
      db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId) as Row | undefined;

    async function projects() {
      const all = await bb.sdk.projects.list();
      return all.flatMap((project) => {
        const repo = repoFromRemote(project.gitRemoteUrl);
        const hostId = (project.sources?.find((source) => source.isDefault) ?? project.sources?.[0])?.hostId;
        return repo ? [{ id: project.id, name: project.name, repo, hostId }] : [];
      });
    }

    async function repoFor(projectId: string): Promise<string | null> {
      return (await projects()).find((project) => project.id === projectId)?.repo ?? null;
    }

    async function track(threadId: string): Promise<void> {
      const thread = await bb.sdk.threads.get({ threadId });
      const repo = await repoFor(thread.projectId);
      db.prepare(
        `INSERT INTO threads (thread_id, project_id, repo, issue, tracked, updated_at)
         VALUES (?, ?, ?, NULL, 1, ?)
         ON CONFLICT(thread_id) DO UPDATE SET tracked = 1, repo = COALESCE(threads.repo, excluded.repo),
           updated_at = excluded.updated_at`,
      ).run(threadId, thread.projectId, repo, Date.now());
      changed();
    }

    /** The tracked, not-yet-linked row for a thread, with its repository. */
    async function inboxRow(threadId: string, projectId: string): Promise<Row & { repo: string }> {
      const row = rowFor(threadId);
      if (!row) throw new Error("Track this thread first.");
      const repo = row.repo ?? (await repoFor(row.project_id)) ?? (await repoFor(projectId));
      if (!repo) throw new Error("That project has no GitHub repository.");
      return { ...row, repo };
    }

    function link(threadId: string, repo: string, id: string, role: LinkRole): void {
      db.prepare("UPDATE threads SET repo = ?, issue = ?, role = ?, tracked = 1, updated_at = ? WHERE thread_id = ?").run(
        repo, id, role, Date.now(), threadId,
      );
      changed();
    }

    // One GitHub write per thread at a time, so a double click cannot create two issues.
    const busy = new Set<string>();
    async function once<T>(key: string, work: () => Promise<T>): Promise<T> {
      if (busy.has(key)) throw new Error("Still working on this thread.");
      busy.add(key);
      try {
        return await work();
      } finally {
        busy.delete(key);
      }
    }

    /**
     * Where a new item of the repository goes: the one chosen, else the project's default, which is
     * the default tracker of Sources unless the project keeps its new items local.
     */
    function sourceFor(repo: string, chosen?: ItemSource): ItemSource {
      if (chosen) return chosen;
      const wanted = sourceConfig.get("defaults.tracker");
      if (wanted === "local") return "local";
      return items.defaultSource(repo, wanted === "jira" ? "jira" : "github");
    }

    /**
     * Files a new issue in Talking with the thread as its Design thread, for New
     * issue and `new`. The thread has a row and no issue.
     */
    async function fileDesigned(threadId: string, repo: string, title: string, body: string, source?: ItemSource): Promise<string> {
      const text = [body.trim(), threadNote(threadId)].filter(Boolean).join("\n\n");
      const id = await trackerFor(repo).create(repo, title, text, "talking", sourceFor(repo, source));
      queue.rank(repo, [id]);
      link(threadId, repo, id, "design");
      return id;
    }

    /**
     * Links a thread to an open issue, for Attach and `attach`. `admit` runs once
     * the issue has passed the checks, and leaves the thread with a row.
     */
    function attachThread(
      threadId: string, repo: string, id: string, role: LinkRole, admit?: (issue: IssueData) => Promise<void>,
    ): Promise<void> {
      return flow.serial(repo, id, async () => {
        const issue = await trackerFor(repo).view(repo, id);
        if (!issue.open) throw new Error(`${issueLabel(id)} is closed.`);
        if (issue.parent !== null) throw new Error(`${issueLabel(id)} is a sub-issue of ${issueLabel(issue.parent)}. Attach to that one.`);
        if (issue.aside) throw asideError(id);
        if (role !== "design" && issue.subIssues.length > 0) {
          throw new Error(`${issueLabel(id)} has sub-issues, which get their own ${role} threads.`);
        }
        if (role === "build" && (await flow.liveBuild(repo, id))) {
          throw new Error(`${issueLabel(id)} already has a Build thread.`);
        }
        await admit?.(issue);
        if (!issue.onBoard) await trackerFor(repo).setStage(repo, id, "talking");
        queue.rank(repo, [id]);
        await trackerFor(repo).comment(repo, id, threadNote(threadId));
        link(threadId, repo, id, role);
        if (role === "build") flow.adoptBuild(repo, id, threadId, rowFor(threadId)!.project_id);
      });
    }

    /** The issue a thread already belongs to: its own link, or that of a thread above it. */
    async function ownerIssue(threadId: string): Promise<string | null> {
      const seen = new Set<string>();
      for (let id: string | null = threadId; id !== null && !seen.has(id);) {
        const issue = rowFor(id)?.issue ?? null;
        if (issue !== null) return issue;
        seen.add(id);
        id = (await bb.sdk.threads.get({ threadId: id })).parentThreadId;
      }
      return null;
    }

    /** `bb thruline new`: what it says to the thread that ran it. */
    function fileFromThread(threadId: string, repo: string, title: string, body: string, source?: ItemSource): Promise<string> {
      return once(threadId, async () => {
        const owner = await ownerIssue(threadId);
        if (owner !== null) {
          const id = await trackerFor(repo).create(repo, title, body.trim(), null, sourceFor(repo, source));
          changed();
          return `Created ${issueLabel(id)} in ${repo}. It was left unlinked because this thread already belongs to ${issueLabel(owner)}.`;
        }
        await track(threadId);
        const id = await fileDesigned(threadId, repo, title, body, source);
        return `Created ${issueLabel(id)} in ${repo}, and linked this thread as its Design thread.\n${designRules({ repo, id })}`;
      });
    }

    /** `bb thruline attach`: what it says to the thread that ran it. */
    function attachFromThread(threadId: string, repo: string, id: string): Promise<string> {
      return once(threadId, async () => {
        const rules = designRules({ repo, id });
        const row = rowFor(threadId);
        if (row && row.issue !== null) {
          if (row.issue !== id) throw new Error(`This thread is already linked to ${issueLabel(row.issue)}.`);
          // A thread with another role keeps it, so it is not told to design.
          return row.role === "design"
            ? `This thread is already the Design thread of ${issueLabel(id)}. Nothing changed.\n${rules}`
            : `This thread is already linked to ${issueLabel(id)} as its ${row.role} thread. Nothing changed.`;
        }
        await attachThread(threadId, repo, id, "design", async ({ stage }) => {
          // An approved design gets another Design thread only when the user says so.
          if (stage === "building" || stage === "review") {
            throw new Error(`${issueLabel(id)} is in ${STAGE_TITLES[stage]}. To link this thread, use Attach in the Thruline Inbox.`);
          }
          await track(threadId);
        });
        return `Linked this thread as the Design thread of ${issueLabel(id)}.\n${rules}`;
      });
    }

    async function allThreads(includeHidden = false) {
      const limit = 200;
      const found = [];
      for (let offset = 0; ; offset += limit) {
        const page = await bb.sdk.threads.list({
          archived: false, limit, offset, ...(includeHidden && { includeHidden }),
        });
        found.push(...page);
        if (page.length < limit) return found;
      }
    }

    const queue = createQueue(db);
    const flow = createFlow({
      queue,
      bb,
      trackerFor,
      items,
      codeHost,
      current: store.current,
      db,
      projects,
      allThreads: () => allThreads(),
      unitThreads: (repo, issue) => cleanup.unitThreads(repo, issue),
      cleanUp: (repo, id) => cleanup.abandoned(repo, id),
      changed,
      async builder() {
        const { buildProvider, buildModel } = await settings.get();
        return { providerId: buildProvider.trim(), model: buildModel.trim() };
      },
      async reviewer() {
        const { reviewProvider, reviewModel } = await settings.get();
        return { providerId: reviewProvider.trim(), model: reviewModel.trim() };
      },
      async leader() {
        const { leadProvider, leadModel } = await settings.get();
        return { providerId: leadProvider.trim(), model: leadModel.trim() };
      },
      async parallelLimit() {
        return (await settings.get()).parallelSubtasks;
      },
      async reviewBots() {
        return new Set((await settings.get()).reviewBots.split(",").map(botName).filter(Boolean));
      },
    });
    const cleanup = createCleanup({
      bb, db, trackerFor, current: store.current, serial: flow.serial, changed, runGh: run, runGit,
      markDone: (repo, id) => {
        const item = items.byRef({ repo, id });
        if (item) items.setStage(item.id, "done");
        store.outdate(repo);
      },
      restoreStage: (repo, id, stage) => {
        const item = items.byRef({ repo, id });
        if (!item || item.stage !== "done" || item.aside || item.abandoned) return false;
        items.setStage(item.id, stage as NonNullable<typeof item.stage>);
        store.outdate(repo);
        return true;
      },
    });
    // One check at a time. A change seen while one runs starts another after it.
    let checking: Promise<void> | null = null;
    let again = false;
    function check(): Promise<void> {
      again = checking !== null;
      checking ??= (async () => {
        try {
          do {
            again = false;
            await flow.check();
            await cleanup.check();
          } while (again);
        } finally {
          checking = null;
        }
      })();
      return checking;
    }
    bb.background.schedule("check", "* * * * *", check);

    /** Repositories of bb projects with Thruline work, and those whose board is being read. */
    async function polled(): Promise<string[]> {
      const busy = new Set([
        ...trackedRows().map((row) => row.repo),
        ...(db.prepare("SELECT repo FROM builds UNION SELECT repo FROM leads").all() as Array<{ repo: string }>)
          .map((row) => row.repo),
        ...queue.approvedRepos(),
      ]);
      const repos = new Set((await projects()).map((project) => project.repo));
      return [...repos].filter((repo) => busy.has(repo) || store.viewedRecently(repo));
    }

    // What the poller last announced. A board read or a check may see a change
    // first, so this is compared with, not with the sync before.
    const announced = new Map<string, ReturnType<typeof store.state>>();
    async function poll(): Promise<void> {
      await Promise.all((await polled()).filter(store.due).map(async (repo) => {
        await store.sync(repo);
        const now = store.state(repo);
        const before = announced.get(repo) ?? { version: 0, failed: false };
        announced.set(repo, now);
        if (now.version === before.version && now.failed === before.failed) return;
        changed();
        if (now.version !== before.version) {
          void check().catch((error) => bb.log.warn(`check failed: ${String(error)}`));
        }
      }));
    }
    expose?.(poll);

    bb.background.service("poller", {
      async start(signal) {
        while (!signal.aborted) {
          // Waiting only after a round, so syncs never overlap.
          await poll().catch((error) => bb.log.warn(`poll failed: ${String(error)}`));
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            const done = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", done);
              resolve();
            };
            const timer = setTimeout(done, POLL_MS);
            signal.addEventListener("abort", done);
          });
        }
      },
    });

    const unitsOfIssue = (repo: string, issue: IssueData) =>
      flow.units(repo, issue).map(({ id, size, sizable }) => ({ id, size, sizable }));

    /** What one repository adds to the board: its cards, and the issues the user may import or attach. */
    function repoBoard(
      project: { id: string; repo: string },
      read: Awaited<ReturnType<typeof store.read>>,
      context: BoardContext,
    ) {
      const { open, closed, pullRequests: prs, projects: githubProjects, syncedAt, error } = read;
      const { live, rows, helpers, threads } = context;
      const archived = cleanup.archived(project.repo);
      /** `past` adds the archived threads of a Done row, after the live ones. */
      const linked = (id: string, past = false) => {
        const own = rows.filter((row) => row.repo === project.repo && row.issue === id);
        const direct = own.flatMap((row) => {
          const found = live.get(row.thread_id);
          return found ? [{ ...found.ref, role: row.role as Role }] : [];
        });
        const above = past ? own.map((row) => row.thread_id) : direct.map((thread) => thread.threadId);
        const found = [...direct, ...helpers(new Set(above))];
        if (!past) return found;
        const shown = new Set(found.map((thread) => thread.threadId));
        const gone = ({ issue, threadId }: Archived) => issue === id && !live.has(threadId) && !shown.has(threadId);
        return [
          ...found,
          ...archived.filter(gone).map(({ threadId, title, role }) => ({ threadId, title, role, state: "idle" as const })),
        ];
      };
      // Sub-issues are rows under their issue, never issues of their own.
      const top = (issues: IssueData[]) => issues.filter((issue) => issue.parent === null);
      const issues = top(open);
      queue.rank(project.repo, issues.filter((issue) => issue.onBoard).map((issue) => issue.id));
      const rank = new Map(queue.order(project.repo).map((id, index) => [id, index]));
      const approvals = new Set(queue.approved(project.repo).map((approval) => approval.issue));
      const ordered = [...issues].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
      // The place in the one Queue, for what has none yet; and the parent links the trackers hold, for what is tracked.
      queue.rankGlobal(project.repo, ordered.filter((issue) => issue.onBoard && issue.open).map((issue) => issue.id));
      for (const issue of open) {
        for (const sub of issue.subIssues) {
          if (sub.local) items.setParent({ repo: project.repo, id: sub.id }, { repo: project.repo, id: issue.id });
        }
      }
      /** The issue's sub-issues, once there is an approval for them to show. */
      const subtasksOf = (issue: IssueData, past: boolean) => {
        const approved = flow.lead.leadRow(project.repo, issue.id) !== undefined;
        // An earlier approval's rows are not shown once it is back in Talking or Ready.
        if (!approved || issue.stage === "talking" || issue.stage === "ready") return [];
        return issue.subIssues.map((sub) => {
          const pr = prs.get(sub.id);
          return {
            ...flow.lead.subtaskState(project.repo, issue.id, sub, pr, live),
            approved: false,
            threads: linked(sub.id, past),
            pr: pr ?? null,
            url: sub.url,
            blocked: sub.state === "open" ? trackerFor(project.repo).blocked(project.repo, sub.waitsOn) : null,
            handled: flow.handles(project.repo, sub.id, issue.stage),
            reviewPassed: flow.reviewPassed(project.repo, sub.id),
          };
        });
      };
      const cards = [...ordered, ...top(closed)].flatMap((issue) => {
        const { id, title, url } = issue;
        const archivable = !issue.open && (issue.stage === "done" || issue.closeReason === "not_planned") &&
          cleanup.archivable(project.repo, cleanup.unit(project.repo, issue, open), threads);
        // Closed as not planned, it is listed only while there is something to archive.
        const notPlanned = issue.closeReason === "not_planned" && archivable;
        const stage = notPlanned ? "done" : issue.stage;
        if (!stage) return [];
        const note = archivable ? cleanup.note(project.repo, id) : null;
        const past = stage === "done";
        const pr = prs.get(id);
        const blocker = flow.cardBlocker(project.repo, issue, stage, pr, live);
        const approved = stage === "ready" && approvals.has(id);
        const pending = stage === "building" || stage === "review"
          ? flow.lead.consults.pending(project.repo, id, live)
          : null;
        const waiting = approved ? waitsNote(issue.waitsOn) : pending?.waiting ?? null;
        const asking = pending?.asking ?? null;
        const blocked = issue.open ? trackerFor(project.repo).blocked(project.repo, issue.waitsOn) : null;
        const subtasks = subtasksOf(issue, past);
        const reviewPassed = flow.reviewPassed(project.repo, id);
        const cardThreads = linked(id, past);
        const handled = flow.handles(project.repo, id, stage);
        return [{
          id, title, url, stage, threads: cardThreads, pr: pr ?? null, handled, reviewPassed, blocker, approved, waiting,
          asking, blocked, ancestry: githubProjects.byIssue[id] ?? [], subIssueCount: issue.subIssues.length, subtasks,
          units: unitsOfIssue(project.repo, issue),
          notPlanned, archivable, note,
          // By Thruline's own stage, not the shown one: a not-planned close is shown as done. A local item has no tracker to drift from, and closing it sets it done.
          drifted: !issue.open && issue.stage !== null && issue.stage !== "done" && !isLocal(project.repo, id),
        }];
      });
      const offBoard = issues.filter((issue) => !issue.onBoard).map(({ id, title }) => ({ id, title, repo: project.repo, projectId: project.id }));
      const hidden = flow.dismissed(project.repo);
      const importable = issues
        .filter((issue) => issue.stage === null && !issue.aside && !hidden.has(issue.id))
        .map(({ id, title, url, author, createdAt }) => ({
          id, title, url, author, createdAt, repo: project.repo, projectId: project.id, ancestry: githubProjects.byIssue[id] ?? [],
        }));
      const aside = ordered.filter((issue) => issue.aside).map(({ id, title, url }) => ({
        id, title, url, repo: project.repo, projectId: project.id, ancestry: githubProjects.byIssue[id] ?? [],
      }));
      return {
        syncedAt, error, projectsError: githubProjects.error, aside, offBoard, issues: importable,
        cards: cards.map((card) => ({ ...card, repo: project.repo, projectId: project.id })),
      };
    }

    interface BoardContext {
      live: Map<string, { thread: Awaited<ReturnType<typeof allThreads>>[number]; updatedAt: number; state: ThreadRef["state"]; ref: ThreadRef }>;
      rows: Row[];
      helpers: (parents: Set<string>) => CardThread[];
      threads: Awaited<ReturnType<typeof allThreads>>;
    }

    /** The one board: every bb project's repository, in one Queue. */
    async function board(refresh = false, only?: { repo: string }) {
      const all = await projects();
      // Two bb projects of one repository show it once. A thread's banner asks for its own repository's.
      const repos = [...new Map(all.filter((project) => !only || project.repo === only.repo)
        .map((project) => [project.repo.toLowerCase(), project])).values()];
      // With no bb project there is no repository board, but the assigned issues still show, flagged.
      const [settled, threads] = await Promise.all([
        Promise.allSettled(repos.map((project) => store.read(project.repo, refresh))),
        // Cleaning up takes hidden threads too.
        allThreads(true),
      ]);
      const live = new Map(
        threads.filter((thread) => thread.visibility !== "hidden").map((thread) => [
          thread.id,
          {
            thread,
            updatedAt: thread.updatedAt,
            state: threadState(thread),
            ref: {
              threadId: thread.id,
              title: thread.title ?? thread.titleFallback ?? "Untitled thread",
              state: threadState(thread),
            },
          },
        ]),
      );
      const rows = trackedRows();
      const trackedIds = new Set(rows.map((row) => row.thread_id));
      // Untracked descendants of a linked thread follow its card.
      const helpers = (parents: Set<string>) => {
        const found = [];
        // A Set visits entries added while it is being walked.
        for (const parent of parents) {
          for (const { thread, ref } of live.values()) {
            if (thread.parentThreadId !== parent || thread.visibility === "hidden") continue;
            if (parents.has(thread.id) || trackedIds.has(thread.id)) continue;
            parents.add(thread.id);
            found.push({ ...ref, role: "helper" as const });
          }
        }
        return found;
      };
      const context: BoardContext = { live, rows, helpers, threads };
      const failures: string[] = [];
      const parts = settled.flatMap((result, index) => {
        const project = repos[index]!;
        if (result.status === "rejected") {
          failures.push(`${project.repo}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
          return [];
        }
        return [repoBoard(project, result.value, context)];
      });
      // With nothing to show, the failure is the answer.
      if (parts.length === 0 && repos.length > 0) throw new Error(failures[0]);
      const places = queue.places();
      const position = (card: { repo: string; id: string }) => places.get(`${card.repo.toLowerCase()}#${card.id}`) ?? Infinity;
      const all_cards = parts.flatMap((part) => part.cards);
      // One Queue: open work by its place across repos; the finished after it, as each repo listed them.
      const cards = [
        ...all_cards.filter((card) => card.stage !== "done")
          .map((card, index) => ({ card, index }))
          .sort((a, b) => position(a.card) - position(b.card) || a.index - b.index)
          .map(({ card }) => card),
        ...all_cards.filter((card) => card.stage === "done"),
      ];
      // A thread with no issue yet is on the one board, whichever repository it belongs to.
      const inbox = rows.flatMap((row) => {
        const found = row.issue === null ? live.get(row.thread_id) : undefined;
        const repo = row.repo ?? all.find((project) => project.id === row.project_id)?.repo ?? null;
        return found ? [{ ...found.ref, projectId: row.project_id, repo }] : [];
      });
      const recent = [...live.values()]
        .filter(({ thread }) =>
          !trackedIds.has(thread.id) && !thread.parentThreadId && !thread.originPluginId && thread.visibility !== "hidden")
        .sort((a, b) => b.thread.updatedAt - a.thread.updatedAt)
        .slice(0, 50)
        .map(({ ref }) => ref);
      const errors = [...failures, ...parts.flatMap((part) => part.error === null ? [] : [part.error])];
      const sync = {
        // The oldest read: the board is no fresher than its stalest repository.
        syncedAt: parts.length > 0 ? Math.min(...parts.map((part) => part.syncedAt)) : Date.now(),
        error: errors.length > 0 ? errors[0]! : null,
      };
      // What no repository's board holds: Jira issues with no repository, and issues of repositories with no bb project.
      const [needsRepo, noProject] = only ? [[], []] : await Promise.all([
        gatedJira.unplaced("open", OPEN_LIMIT).then(
          (found) => found.map(({ id, title, url, author, createdAt }) => ({ id, title, url, author, createdAt })),
          (cause) => { sourceErrors.set("jira", cause instanceof Error ? cause.message : String(cause)); return []; },
        ),
        gatedGithub.assigned("open").then(
          (found) => found
            .filter((issue) => !all.some((project) => project.repo.toLowerCase() === issue.repo.toLowerCase()))
            .map(({ repo, id, title, url, author, createdAt }) => ({ repo, id, title, url, author, createdAt })),
          (cause) => { sourceErrors.set("github", cause instanceof Error ? cause.message : String(cause)); return []; },
        ),
      ]);
      return {
        sync, projectsError: parts.find((part) => part.projectsError !== null)?.projectsError ?? null,
        needsRepo, noProject,
        sourceErrors: [...sourceErrors].map(([source, error]) => ({ source, error })),
        cards, inbox,
        aside: parts.flatMap((part) => part.aside),
        issues: parts.flatMap((part) => part.issues),
        offBoard: parts.flatMap((part) => part.offBoard),
        recent,
      };
    }

    async function requireProject(repo: string): Promise<void> {
      if (!(await projects()).some((project) => project.repo === repo)) {
        throw new Error(`No bb project for ${repo}. Add one, then Refresh.`);
      }
    }

    /** The tracked row a thread belongs to: its own, or for a helper its parent's. */
    async function threadRow(threadId: string) {
      const thread = await bb.sdk.threads.get({ threadId });
      let current = thread;
      const seen = new Set<string>();
      while (!seen.has(current.id)) {
        seen.add(current.id);
        const row = rowFor(current.id);
        if (row?.tracked) {
          // A helper of a thread with no issue has nothing to show.
          return current === thread || row.issue !== null ? { thread, row } : null;
        }
        if (!current.parentThreadId || current.visibility === "hidden") return null;
        current = await bb.sdk.threads.get({ threadId: current.parentThreadId });
      }
      return null;
    }

    /** Archived, or left without the environment it had. */
    async function ended({ archivedAt, environmentId }: { archivedAt: number | null; environmentId: string | null }) {
      if (archivedAt !== null) return true;
      // None yet while a new thread is being prepared.
      if (environmentId === null) return false;
      try {
        const { status, lifecycle } = await bb.sdk.environments.get({ environmentId });
        return status === "destroyed" || lifecycle.phase === "teardown" || lifecycle.phase === "destroyed";
      } catch (error) {
        // Any other failure does not say that it is gone.
        return (error as { status?: number }).status === 404;
      }
    }

    async function cardOfThread(threadId: string, chosen?: string, tab?: boolean): Promise<ThreadCard> {
      // Most threads are not Thruline's, so GitHub is not read for them.
      const found = await threadRow(threadId).catch(() => null);
      if (!found) return { kind: "none" };
      const { thread, row } = found;
      if (!tab && (await ended(thread))) return { kind: "none" };
      const all = await projects();
      const own = row.repo ?? all.find((project) => project.id === row.project_id)?.repo ?? null;
      const usable = own ? all.filter((project) => project.repo === own) : all;
      const project = usable.find((candidate) => candidate.id === chosen) ??
        usable.find((candidate) => candidate.id === row.project_id) ?? usable[0];
      if (row.issue === null) {
        let attachable: Array<{ id: string; title: string }> = [];
        let error: string | null = null;
        if (project) {
          try {
            const { cards, offBoard } = await board(false, project);
            attachable = [...cards.filter((candidate) => candidate.stage !== "done"), ...offBoard]
              .map(({ id, title }) => ({ id, title }));
          } catch (cause) {
            error = cause instanceof Error ? cause.message : String(cause);
          }
        }
        return {
          kind: "inbox",
          thread: {
            threadId,
            title: thread.title ?? thread.titleFallback ?? "Untitled thread",
            state: threadState(thread),
          },
          projectId: project?.id ?? null,
          projects: usable.map(({ id, name }) => ({ id, name })),
          attachable,
          error,
        };
      }
      if (!project) return { kind: "none" };
      const { repo } = project;
      const { cards } = await board(false, project);
      const holds = (id: string) =>
        // A banner says nothing about an issue closed as not planned.
        cards.find((candidate) =>
          !candidate.notPlanned && (candidate.id === id || candidate.subtasks.some((sub) => sub.id === id)));
      let shown = holds(row.issue);
      if (!shown) {
        // A subtask not listed yet, or an issue closed too long ago to be listed.
        const linked = await trackerFor(repo).view(repo, row.issue);
        const issue = linked.parent === null ? linked : await trackerFor(repo).view(repo, linked.parent);
        if (issue.aside) {
          return { kind: "aside", repo, issue: { id: issue.id, title: issue.title, url: issue.url } };
        }
        shown = holds(issue.id);
        if (!shown && issue.stage === "done") {
          const { id, title, url } = issue;
          shown = {
            id, title, url, stage: "done", threads: [], pr: null, handled: false, reviewPassed: false, blocker: null,
            approved: false, waiting: null, asking: null, blocked: null, ancestry: [],
            subIssueCount: issue.subIssues.length, subtasks: [], units: unitsOfIssue(repo, issue),
            notPlanned: false, drifted: false, archivable: false, note: null, repo, projectId: project.id,
          };
        }
      }
      if (!shown) return { kind: "none" };
      const live = new Set((await allThreads()).map((candidate) => candidate.id));
      const designThreadId = flow.lead.designers(repo, shown.id).find((id) => live.has(id)) ?? null;
      return { kind: "issue", projectId: project.id, repo, card: shown, designThreadId };
    }

    async function readDesign(repo: string, id: string): Promise<Design> {
      const [issue, body] = await Promise.all([trackerFor(repo).view(repo, id), trackerFor(repo).body(repo, id)]);
      return {
        title: issue.title,
        url: issue.url,
        body,
        version: designVersion(body, issue),
        subtasks: issue.subIssues.map((sub) => ({
          id: sub.id,
          title: sub.title,
          url: sub.url,
          state: sub.state,
          blocked: sub.state === "open" ? trackerFor(repo).blocked(repo, sub.waitsOn) : null,
        })),
      };
    }

    /** Refuses an approval of a design that has changed since it was read. */
    const unchanged = (repo: string, seen: string | undefined) =>
      seen === undefined
        ? undefined
        : async (issue: IssueData) => {
          if (designVersion(await trackerFor(repo).body(repo, issue.id), issue) !== seen) throw new DesignChanged();
        };

    /** The threads ever linked to an issue of the repository. */
    const linkedThreads = (repo: string) => db.prepare(
      "SELECT thread_id AS threadId, issue, role FROM threads WHERE repo = ? AND issue IS NOT NULL",
    ).all(repo) as LinkedThread[];
    /** A sub-issue elsewhere may share its number with an issue here. */
    const localSubIssueIds = (issue: IssueData) => issue.subIssues.filter((sub) => sub.local).map((sub) => sub.id);

    /** Each repository of a bb project once, with its place among them. */
    async function repositories() {
      const found = [...new Map((await projects()).map((project) => [project.repo.toLowerCase(), project.repo])).values()];
      if (found.length === 0) throw new Error("No bb project has a GitHub repository.");
      return found.map((repo, slot) => ({ repo, slot }));
    }

    /** Names an issue across repositories: a Jira key is its own, anything else is qualified by its repository. */
    const nameAcross = (repo: string) => (id: string) =>
      jiraDialect.isId(id) && !isLocal(repo, id) ? id : `${repo}#${id}`;

    /** Apart from `board`, so that a slow Burn never delays the list. */
    async function costs() {
      const found = await Promise.all((await repositories()).map(async ({ repo }) => {
        try {
          const { open, closed } = await store.read(repo, false);
          const issues = [...open, ...closed].filter((issue) => issue.parent === null).map((issue) => ({
            id: issue.id,
            subIssueIds: localSubIssueIds(issue),
          }));
          return (await issueCosts(issues, linkedThreads(repo), bb.sdk)).map((cost) => ({ ...cost, repo }));
        } catch (error) {
          // Burn is not installed or is off, or its answer changed; or one repository could not be read.
          bb.log.debug(`no costs: ${String(error)}`);
          return [];
        }
      }));
      return { costs: found.flat() };
    }

    async function stats(window: StatsWindow) {
      const now = Date.now();
      const found = await Promise.all((await repositories()).map(async ({ repo, slot }) => {
        const [open, closed] = await Promise.all([
          // All of them, however many the list shows: any may have a pull request that merged.
          trackerFor(repo).list(repo, "open", Infinity),
          // One more than is used, to tell whether there are more.
          trackerFor(repo).list(repo, "closed", CLOSED_LIMIT + 1),
        ]);
        const issues = [...open, ...closed.slice(0, CLOSED_LIMIT)];
        const pulls = await codeHost.mergedPulls(repo, unitIds(issues));
        const { start, previousStart } = periodOf(window, now);
        const completed = issues.filter((issue) => isCompleted(issue) && closedSince(issue, previousStart));
        const histories = await mapLimited(completed, async (issue) =>
          [issue.id, await trackerFor(repo).history(repo, issue.id)] as const);
        const numbers = new Set(completed
          .filter((issue) => closedSince(issue, start))
          .flatMap((issue) => pullsOf(issue, pulls).map((pull) => pull.number)));
        const lines = await mapLimited([...numbers], async (number) =>
          [number, await codeHost.pullLines(repo, number)] as const);
        const recorded = createInterruptions(db);
        const input = scopeStatsInput(nameAcross(repo), slot, {
          issues,
          histories: new Map(histories),
          approvals: recorded.approvals(repo),
          reviews: reviewRecords(db, repo),
          events: createEvents(db).history(repo),
          interruptions: recorded.all(repo),
          recordedSince: recorded.since(),
          pulls,
          lines: new Map(lines),
        });
        return { input, more: closed.length > CLOSED_LIMIT };
      }));
      return { more: found.some((each) => each.more), ...statsOf(window, now, joinStatsInputs(found.map((each) => each.input))) };
    }

    /** Threads of completed issues, so each is asked about its tokens only once while the server runs. */
    const usage: UsageCache = new Map();

    async function statsCosts(window: StatsWindow) {
      const now = Date.now();
      const { start, previousStart } = periodOf(window, now);
      const found = await Promise.all((await repositories()).map(async ({ repo }) => {
        // As `stats` reads them, so that the two share one read when they run together.
        const closed = (await trackerFor(repo).list(repo, "closed", CLOSED_LIMIT + 1)).slice(0, CLOSED_LIMIT);
        const scope = nameAcross(repo);
        const completed = closed.filter((issue) => isCompleted(issue) && closedSince(issue, previousStart))
          .map((issue) => ({
            ...issue, id: scope(issue.id), parent: null,
            subIssues: issue.subIssues.map((sub) => ({ ...sub, id: scope(sub.id) })),
          }));
        const linked = linkedThreads(repo).map((thread) => ({ ...thread, issue: scope(thread.issue) }));
        return { completed, linked };
      }));
      const completed = found.flatMap((each) => each.completed);
      const linked = found.flatMap((each) => each.linked);
      const entries = completed.flatMap((issue) => {
        const subIssueIds = localSubIssueIds(issue);
        // The sub-issues on their own too, for what each unit cost.
        return [{ id: issue.id, subIssueIds }, ...subIssueIds.map((id) => ({ id, subIssueIds: [] }))];
      });
      // With no thread to ask Burn about, there is no telling that it is there.
      const asked = new Set(entries.map((entry) => entry.id));
      if (!linked.some((thread) => asked.has(thread.issue))) return { costs: null };
      try {
        const costs = await issueCosts(entries, linked, bb.sdk, { free: true });
        const tokens = await issueTokens(
          completed.filter((issue) => closedSince(issue, start))
            .map((issue) => ({ id: issue.id, subIssueIds: localSubIssueIds(issue), done: issue.closedAt! })),
          linked,
          bb.sdk,
          usage,
        );
        return { costs: costStatsOf(window, now, { issues: completed, costs, tokens }) };
      } catch (error) {
        // Burn is not installed or is off, or its answer changed.
        bb.log.debug(`no costs: ${String(error)}`);
        return { costs: null };
      }
    }

    const problemOf = (error: unknown, what: string): string => {
      if (error instanceof JiraError) {
        if (error.status === 401) return "Jira rejected the email or API token.";
        if (error.status === 403 || error.status === 404) return `${what} was not found or is not visible to this user.`;
      }
      return error instanceof Error ? error.message : "Jira could not be read.";
    };

    async function checkJira(projectKey: string | undefined) {
      const key = projectKey?.trim().toUpperCase();
      if (key !== undefined && key !== "" && !PROJECT_KEY.test(key)) {
        return { ok: false, subtaskType: false, problems: ["A Jira project key is two to ten capital letters or digits, such as PROJ."] };
      }
      if (!(await readJiraConfig())) return { ok: false, subtaskType: false, problems: [NOT_SET_UP] };
      try {
        await jira.request("GET", "/status");
      } catch (error) {
        return { ok: false, subtaskType: false, problems: [problemOf(error, "The account")] };
      }
      if (!key) return { ok: true, subtaskType: false, problems: [] };
      try {
        const found = await jira.request<{ name?: string; issueTypes?: Array<{ subtask?: boolean }> }>(
          "GET", `/project/${encodeURIComponent(key)}`);
        const subtaskType = (found?.issueTypes ?? []).some((type) => type.subtask === true);
        return {
          ok: true, project: found?.name ?? key, subtaskType,
          problems: subtaskType ? [] : ["This project has no sub-task type, so Thruline cannot split issues there."],
        };
      } catch (error) {
        return { ok: false, subtaskType: false, problems: [problemOf(error, `The project ${key}`)] };
      }
    }

    bb.rpc.register(rpcContract, {
      async sources() {
        const { jiraSite, jiraEmail, jiraToken } = await settings.get();
        const state = await sourcesNow();
        return {
          ...state,
          jira: {
            ...state.jira,
            configured: (await readJiraConfig()) !== null,
            site: normaliseSite(jiraSite),
            email: jiraEmail.trim() || null,
            hasToken: jiraToken.trim() !== "",
          },
        };
      },
      async setSources(input) {
        const problem = sourcesProblem(input);
        if (problem) throw new Error(problem);
        const before = await sourcesNow();
        // A project for new issues has to exist where Jira can see it, which the dialog's Verify checks.
        sourceConfig.write(input);
        // What a source reads changed, so it is read again whole.
        if (before.jira.jql.trim() !== input.jira.jql.trim() || before.jira.enabled !== input.jira.enabled) {
          jiraIssues.refresh("");
        }
        for (const { repo } of await projects()) {
          trackerFor(repo).refresh(repo);
          store.outdate(repo);
        }
        changed();
        return { ok: true as const };
      },
      async setItemRepo({ id, repo }) {
        await requireProject(repo);
        const key = jiraDialect.parseId(id);
        if (key === null) throw new Error("Only a Jira item gets its repository chosen: a GitHub issue has its own.");
        const found = db.prepare("SELECT repo FROM line_items WHERE issue = ? AND repo IS NOT NULL ORDER BY rowid LIMIT 1").get(key) as
          | { repo: string }
          | undefined;
        if (found && found.repo.toLowerCase() === repo.toLowerCase()) return { ok: true as const };
        if (found) {
          // Threads and worktrees are made in the repository, so it cannot change under them.
          const lower = found.repo.toLowerCase();
          const worked = ["threads", "builds", "reviews", "leads"].some((table) =>
            db.prepare(`SELECT 1 FROM ${table} WHERE lower(repo) = ? AND issue = ? LIMIT 1`).get(lower, key) !== undefined);
          if (worked) throw new Error(`${key} has threads in ${found.repo}: finish or dismiss that work before choosing another repository.`);
          db.transaction(() => {
            for (const table of ISSUE_TABLES) db.prepare(`UPDATE ${table} SET repo = ? WHERE lower(repo) = ? AND issue = ?`).run(repo, lower, key);
            db.prepare("UPDATE line_items SET repo = ? WHERE lower(repo) = ? AND issue = ?").run(repo, lower, key);
          })();
          store.outdate(found.repo);
        } else {
          // Read once, so that the stage its labels say is kept, as the first read of the board would.
          const issue = await rawTrackerFor(repo).view(repo, key);
          items.importIssue("jira", repo, key, issue.seed);
        }
        store.outdate(repo);
        changed();
        return { ok: true as const };
      },
      checkJira({ projectKey }) {
        return checkJira(projectKey);
      },
      statsCosts({ window }) {
        return statsCosts(window);
      },
      stats({ window }) {
        return stats(window);
      },
      threadCard({ threadId, projectId, tab }) {
        return cardOfThread(threadId, projectId, tab);
      },
      async issueDesign({ repo, id }) {
        await requireProject(repo);
        return readDesign(repo, id);
      },
      async projects() {
        return { projects: await projects() };
      },
      tracked() {
        return { threads: trackedRows().map((row) => ({ threadId: row.thread_id })) };
      },
      costs() {
        return costs();
      },
      board({ refresh }) {
        return board(refresh);
      },
      async track({ threadId }) {
        await track(threadId);
        return { ok: true as const };
      },
      dismiss({ threadId }) {
        db.prepare("UPDATE threads SET tracked = 0, updated_at = ? WHERE thread_id = ?").run(Date.now(), threadId);
        changed();
        return { ok: true as const };
      },
      async creationSources({ projectId }) {
        const repo = await repoFor(projectId);
        if (!repo) throw new Error("That project has no GitHub repository.");
        return { default: sourceFor(repo), tracker: sourceConfig.get("defaults.tracker") === "jira" ? "jira" as const : "github" as const };
      },
      async setDefaultSource({ projectId, source }) {
        const repo = await repoFor(projectId);
        if (!repo) throw new Error("That project has no GitHub repository.");
        items.setDefaultSource(repo, sourceFor(repo, source));
        changed();
        return { ok: true as const };
      },
      promote({ threadId, projectId, title, body, source }) {
        return once(threadId, async () => {
          const row = await inboxRow(threadId, projectId);
          if (row.issue !== null) return { id: row.issue };
          const id = await fileDesigned(threadId, row.repo, title, body, source);
          await flow.sendRole(threadId, "design", { repo: row.repo, id });
          return { id };
        });
      },
      attach({ threadId, projectId, id, role }) {
        return once(threadId, async () => {
          const row = await inboxRow(threadId, projectId);
          if (row.issue === id) return { ok: true as const };
          if (row.issue !== null) throw new Error(`This thread is already linked to ${issueLabel(row.issue)}.`);
          await attachThread(threadId, row.repo, id, role);
          await flow.sendRole(threadId, role, { repo: row.repo, id });
          return { ok: true as const };
        });
      },
      async design({ projectId, id }) {
        const repo = await repoFor(projectId);
        if (!repo) throw new Error("That project has no GitHub repository.");
        return flow.design(projectId, repo, id);
      },
      async readyAsIs({ projectId, id }) {
        const repo = await repoFor(projectId);
        if (!repo) throw new Error("That project has no GitHub repository.");
        await flow.readyAsIs(repo, id);
        return { ok: true as const };
      },
      async dismissIssue({ repo, id }) {
        await requireProject(repo);
        flow.dismiss(repo, id);
        return { ok: true as const };
      },
      async approve({ projectId, id, seen }) {
        const repo = await repoFor(projectId);
        if (!repo) throw new Error("That project has no GitHub repository.");
        try {
          return await flow.approve(projectId, repo, id, unchanged(repo, seen));
        } catch (error) {
          if (error instanceof DesignChanged) return { threadId: null, stale: true };
          throw error;
        }
      },
      async approveSubtask({ repo, parent, id, seen }) {
        await requireProject(repo);
        try {
          await flow.approveSubtask(repo, parent, id, unchanged(repo, seen));
        } catch (error) {
          if (error instanceof DesignChanged) return { ok: false, stale: true };
          throw error;
        }
        return { ok: true };
      },
      async archive({ repo, id, confirmed }) {
        await requireProject(repo);
        return cleanup.archive(repo, id, confirmed);
      },
      async setAside({ repo, id }) {
        await requireProject(repo);
        return flow.setAside(repo, id);
      },
      async resume({ repo, id }) {
        await requireProject(repo);
        await flow.resume(repo, id);
        return { ok: true as const };
      },
      async abandon({ repo, id }) {
        await requireProject(repo);
        return flow.abandon(repo, id);
      },
      async setSize({ repo, issue, id, size }) {
        await requireProject(repo);
        await flow.size(repo, issue, id, size);
        return { ok: true as const };
      },
      async reorder({ repo, id, target, targetRepo }) {
        await requireProject(repo);
        if (targetRepo !== undefined && targetRepo.toLowerCase() !== repo.toLowerCase()) {
          await requireProject(targetRepo);
          queue.moveGlobal({ repo, id }, { repo: targetRepo, id: target });
        } else {
          queue.move(repo, id, target);
          queue.moveGlobal({ repo, id }, { repo, id: target });
        }
        changed();
        return { ok: true as const };
      },
    });

    /** The subtasks of an issue as the Lead sees them. */
    async function status(repo: string, id: string): Promise<string> {
      const [issue, threads] = await Promise.all([trackerFor(repo).view(repo, id), allThreads()]);
      const prs = await codeHost.pullRequests(repo, [id, ...issue.subIssues.filter((sub) => sub.local).map((sub) => sub.id)]);
      const live = new Map(threads.map((t) => [t.id, { state: threadState(t), updatedAt: t.updatedAt }]));
      if (issue.subIssues.length === 0) return `${issueLabel(id)} has no sub-issues: it is built as one pull request.`;
      return issue.subIssues
        .map((sub) => {
          const pr = prs.get(sub.id);
          const { stage, blocker, waiting } = flow.lead.subtaskState(repo, id, sub, pr, live);
          const says = stage === "done" ? "closed"
            : stage === "ready" ? "waits for the user's approval"
            : blocker ?? waiting ?? { talking: "being designed", building: "being built", review: "PR ready for the user" }[stage];
          return `${issueLabel(sub.id)} ${says}${pr ? ` (PR #${pr.number} ${pr.state})` : ""}`;
        })
        .join("\n");
    }

    /** The repository an agent's command is about: its thread's, else its project's. */
    async function callerRepo(ctx: { threadId?: string; projectId?: string }): Promise<string> {
      const repo = (ctx.threadId ? rowFor(ctx.threadId)?.repo : null) ??
        (ctx.projectId ? await repoFor(ctx.projectId) : null);
      if (!repo) throw new PluginCliError("Run this from a thread in a project with a GitHub repository.");
      return repo;
    }
    const issueArgument = async (value: string, ctx: { threadId?: string; projectId?: string }): Promise<string> => {
      const repo = await callerRepo(ctx);
      const local = localDialect.parseId(value);
      const id = local !== null && isLocal(repo, local) ? local : githubDialect.parseId(value) ?? jiraDialect.parseId(value);
      if (id !== null && !looksQualified(value)) return id;
      // Otherwise the global name of an item: its display id (`owner/repo#12`), its slug or a tracker key.
      const found = items.resolve(value, repo);
      if (found === null) throw new PluginCliError(`"${value}" is not an issue ID.`);
      if (found.repo.toLowerCase() !== repo.toLowerCase()) {
        throw new PluginCliError(`"${value}" is in ${found.repo}: run this from a thread of that repository.`);
      }
      return found.id;
    };
    const positionals = [{ name: "issue", description: "GitHub issue number", required: true }] as const;
    const textPositionals = [...positionals, { name: "text", description: "The text, in quotes", required: true }] as const;
    const failed = (error: unknown): never => {
      throw new PluginCliError(error instanceof Error ? error.message : String(error));
    };
    const thread = (ctx: { threadId?: string }): string => {
      if (!ctx.threadId) throw new PluginCliError("Run this from a thread.");
      return ctx.threadId;
    };
    const sizeArgument = (value: string): Size => {
      const found = SIZES.find((size) => size === value.toUpperCase());
      if (!found) throw new PluginCliError(`"${value}" is not a size. Give ${SIZES.join(", ")}.`);
      return found;
    };
    /** The issue Design thread's row, when the thread is one of `repo`'s. */
    const designerRow = (threadId: string | undefined, repo: string) => {
      const row = threadId ? rowFor(threadId) : undefined;
      return row?.tracked && row.role === "design" && row.repo === repo && row.issue !== null ? row.issue : null;
    };

    /** `bb thruline size`: only the issue's Design thread sizes it and its sub-issues. */
    async function sizeFromThread(threadId: string, repo: string, id: string, value: Size): Promise<string> {
      const top = designerRow(threadId, repo);
      if (top === null) throw new Error("Only the issue's Design thread sets a size.");
      // A thread linked to a sub-issue designs that subtask only.
      if ((await trackerFor(repo).view(repo, top)).parent !== null) throw new Error("A subtask's Design thread does not resize.");
      await flow.size(repo, top, id, value);
      return `${issueLabel(id)} is size ${value}.`;
    }

    const reply = async (work: Promise<string>) => ({ exitCode: 0, stdout: await work.catch(failed) });
    /** A command that passes an issue number and a text from the calling thread. */
    const textCommand = (summary: string, send: (threadId: string, id: string, text: string) => Promise<string>) =>
      cliCommand({
        summary,
        positionals: textPositionals,
        async run(input, ctx) {
          const id = await issueArgument(input.positionals.issue, ctx);
          return reply(send(thread(ctx), id, input.positionals.text));
        },
      });

    bb.cli.register(
      defineCli({
        name: "thruline",
        summary: "File Thruline issues and report progress on them",
        commands: {
          new: cliCommand({
            summary: "File an issue from this thread, which becomes its Design thread",
            options: {
              title: { type: "string", description: "The issue's title" },
              body: { type: "string", description: "The issue's description" },
              source: { type: "string", description: "Where the item lives: local, or the project's tracker (github or jira). The project's default" },
            },
            async run(input, ctx) {
              const threadId = thread(ctx);
              const given = input.options.source?.trim();
              if (given && !isItemSource(given)) throw new PluginCliError("--source is local, github or jira.");
              const source = given ? (given as ItemSource) : undefined;
              const title = input.options.title?.trim();
              const body = input.options.body ?? "";
              if (!title) throw new PluginCliError("Give --title.");
              if (title.length > MAX_TITLE) throw new PluginCliError(`Keep the title under ${MAX_TITLE} characters.`);
              if (body.length > MAX_BODY) throw new PluginCliError(`Keep the body under ${MAX_BODY} characters.`);
              return reply(fileFromThread(threadId, await callerRepo(ctx), title, body, source));
            },
          }),
          issue: cliCommand({
            summary: "Read and change a Jira issue: show, edit, create or split",
            positionals: [
              { name: "action", description: "show, edit, create or split", required: true },
              { name: "issue", description: "The issue key, such as PROJ-12", required: false },
            ] as const,
            options: {
              repo: { type: "string", description: "The repository, owner/repo; this thread's own" },
              comments: { type: "boolean", description: "show: print only the comments" },
              title: { type: "string", description: "create: the title" },
              parent: { type: "string", description: "create: the issue to make this a sub-task of" },
              body: { type: "string", description: "edit and create: the description, from standard input with --body-stdin", stdin: true },
              tasks: { type: "string", description: `split: a JSON list of {"title","body"} from standard input with --tasks-stdin`, stdin: true },
            },
            async run(input, ctx) {
              return reply(runIssue(
                { jira: jiraIssues, items, callerRepo: () => callerRepo(ctx) },
                { action: input.positionals.action, issue: input.positionals.issue, ...input.options },
              ));
            },
          }),
          attach: cliCommand({
            summary: "Make this thread the Design thread of an existing issue",
            positionals,
            async run(input, ctx) {
              const threadId = thread(ctx);
              const id = await issueArgument(input.positionals.issue, ctx);
              return reply(attachFromThread(threadId, await callerRepo(ctx), id));
            },
          }),
          publish: cliCommand({
            summary: "Publish a local item to this repository's tracker, which makes its issue",
            positionals,
            async run(input, ctx) {
              const id = await issueArgument(input.positionals.issue, ctx);
              const repo = await callerRepo(ctx);
              return reply((async () => {
                const kind = sourceConfig.get("defaults.tracker") === "jira" ? "jira" as const : "github" as const;
                const published = kind === "jira" ? gatedJira : gatedGithub;
                const created = await publish(
                  { items, tracker: published, kind, log: bb.log, outdate: (name) => store.outdate(name) },
                  repo, id,
                );
                return `${issueLabel(id)} is published as ${dialectFor(repo).qualified(repo, created)}.`;
              })());
            },
          }),
          size: cliCommand({
            summary: "Set the size of an issue or sub-issue, from the issue's Design thread",
            positionals: [...positionals, { name: "size", description: "S, M or L", required: true }] as const,
            async run(input, ctx) {
              const id = await issueArgument(input.positionals.issue, ctx);
              const value = sizeArgument(input.positionals.size);
              return reply(sizeFromThread(thread(ctx), await callerRepo(ctx), id, value));
            },
          }),
          ready: cliCommand({
            summary: "Report that a design is written in the issue or sub-issue",
            positionals,
            options: { size: { type: "string", description: "S, M or L, for an issue without sub-issues" } },
            async run(input, ctx) {
              const id = await issueArgument(input.positionals.issue, ctx);
              const value = input.options.size === undefined ? undefined : sizeArgument(input.options.size);
              const repo = await callerRepo(ctx);
              const subtask = ctx.threadId && !value
                ? await flow.lead.designReady(ctx.threadId, repo, id).catch(failed)
                : null;
              if (subtask) return { exitCode: 0, stdout: subtask };
              const designer = designerRow(ctx.threadId, repo) === id;
              if (value && !designer) throw new PluginCliError("Only the issue's Design thread sets a size.");
              await flow.ready(repo, id, { designer, value }).catch(failed);
              return { exitCode: 0, stdout: `${issueLabel(id)} is in Ready, waiting for approval.` };
            },
          }),
          status: cliCommand({
            summary: "List an issue's subtasks in order",
            positionals,
            async run(input, ctx) {
              const id = await issueArgument(input.positionals.issue, ctx);
              const repo = await callerRepo(ctx);
              return reply(status(repo, id));
            },
          }),
          start: cliCommand({
            summary: "Start a subtask, from the Lead thread",
            positionals,
            options: { design: { type: "boolean", description: "Give it a detailed design first" } },
            async run(input, ctx) {
              const id = await issueArgument(input.positionals.issue, ctx);
              return reply(flow.lead.request(thread(ctx), id, Boolean(input.options.design)));
            },
          }),
          check: cliCommand({
            summary: "Report on a subtask's design, from the issue's Design thread",
            positionals,
            options: {
              pass: { type: "boolean", description: "It fits the approved design" },
              revise: { type: "string", description: "What its Design thread has to fix" },
              "changes-design": { type: "boolean", description: "It changes the approved design" },
            },
            async run(input, ctx) {
              const id = await issueArgument(input.positionals.issue, ctx);
              const { pass, revise, "changes-design": changes } = input.options;
              if ([pass, revise, changes].filter(Boolean).length !== 1) {
                throw new PluginCliError("Give exactly one of --pass, --revise or --changes-design.");
              }
              const check = revise
                ? { result: "revise" as const, reason: revise }
                : { result: pass ? ("pass" as const) : ("changes-design" as const) };
              return reply(flow.lead.designChecked(thread(ctx), id, check));
            },
          }),
          question: textCommand("Ask the Lead, from a subtask's thread", flow.lead.question),
          answer: cliCommand({
            summary: "Answer a question, from the Lead thread, or clarify the design, from its Design thread",
            positionals: textPositionals,
            options: {
              parent: { type: "boolean", description: "Write the clarification on the issue, not the sub-issue" },
            },
            async run(input, ctx) {
              const id = await issueArgument(input.positionals.issue, ctx);
              return reply(flow.lead.answer(thread(ctx), id, input.positionals.text, Boolean(input.options.parent)));
            },
          }),
          consult: textCommand("Pass a question about the design to the Design thread, from the Lead thread", flow.lead.consult),
          escalate: textCommand("Pass a question on to the user, from the Lead or Design thread", flow.lead.escalate),
          stands: cliCommand({
            summary: "Say that blocking reviews do not come from the design, from the Design thread",
            positionals,
            async run(input, ctx) {
              const id = await issueArgument(input.positionals.issue, ctx);
              return reply(flow.lead.consults.stands(thread(ctx), id));
            },
          }),
          submit: cliCommand({
            summary: "Hand a commit to review before pushing it, from the Build thread",
            positionals,
            options: { commit: { type: "string", description: "The full id of the commit to review" } },
            async run(input, ctx) {
              const { commit } = input.options;
              if (!commit) throw new PluginCliError("Give --commit.");
              const id = await issueArgument(input.positionals.issue, ctx);
              return reply(flow.submit(thread(ctx), id, commit));
            },
          }),
          reply: cliCommand({
            summary: "Reply to a pull request comment or review you were sent, from the Build thread",
            positionals,
            options: {
              to: { type: "string", description: "The id of the comment or review" },
              text: { type: "string", description: "The reply" },
            },
            async run(input, ctx) {
              const { to } = input.options;
              const text = input.options.text?.trim();
              if (!to || !text) throw new PluginCliError("Give --to and --text.");
              if (text.length > MAX_REPLY) throw new PluginCliError(`Keep the reply under ${MAX_REPLY} characters.`);
              const id = await issueArgument(input.positionals.issue, ctx);
              return reply(flow.reply(thread(ctx), id, to, text));
            },
          }),
          verdict: cliCommand({
            summary: "Report a review result, from the review thread",
            positionals,
            options: {
              commit: { type: "string", description: "The commit that was reviewed" },
              pass: { type: "boolean", description: "No blocking findings" },
              blocking: { type: "boolean", description: "There are blocking findings" },
              findings: { type: "string", description: "What the review found" },
            },
            async run(input, ctx) {
              const { commit, pass, blocking } = input.options;
              const findings = input.options.findings?.trim();
              if (!ctx.threadId) throw new PluginCliError("Run this from the review thread.");
              if (!commit || Boolean(pass) === Boolean(blocking)) {
                throw new PluginCliError("Give --commit and exactly one of --pass or --blocking.");
              }
              if (!findings) throw new PluginCliError("Give the findings with --findings, or say there are none.");
              // They are posted as one GitHub comment, which has a size limit.
              if (findings.length > MAX_FINDINGS) {
                throw new PluginCliError(`Keep the findings under ${MAX_FINDINGS} characters.`);
              }
              const id = await issueArgument(input.positionals.issue, ctx);
              return reply(flow.verdict(ctx.threadId, id, commit, pass ? "pass" : "blocking", findings));
            },
          }),
        },
      }),
    );

    // Threads that may still file an issue are told how to. A plugin's threads,
    // side chats and Thruline's own among them, are left alone.
    bb.agents.configure(({ thread, project, origin }) => {
      const repo = repoFromRemote(project.gitRemoteUrl);
      return {
        tools: [],
        skills: [],
        ...(origin.pluginId === null && repo !== null && (rowFor(thread.id)?.issue ?? null) === null &&
          { instructions: filingNote(repo) }),
      };
    });

    // Helpers have no row of their own, so their parent's row counts.
    const onBoard = (thread: { id: string; parentThreadId: string | null }) =>
      rowFor(thread.id) !== undefined || (thread.parentThreadId !== null && rowFor(thread.parentThreadId) !== undefined);
    for (const event of [
      "thread.created", "thread.active", "thread.idle", "thread.failed", "thread.archived", "thread.unarchived",
      "interaction.pending",
    ] as const) {
      bb.events.on(event, ({ thread }) => {
        if (onBoard(thread)) changed();
      });
    }
    bb.events.on("thread.deleted", ({ thread }) => {
      const removed = ["threads", "archived"]
        .map((table) => db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(thread.id).changes);
      if (removed.some((count) => count > 0)) changed();
    });
  };
}

export default createThruline(execGh);
