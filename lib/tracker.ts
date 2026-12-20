// The issue tracker: GitHub Issues. Only this module knows how issues are stored
// there, including stages (labels), sub-issues, "blocked by" links, and the
// commands and closing keywords that threads are told to use. The rest of the
// plugin treats an issue ID as opaque text.
import { z } from "zod";
import { OPEN_STAGES, SIZES, type OpenStage, type Size, type Stage } from "./board";
import { sameRepo, trackerOfId, JIRA_ID, type TrackerKind } from "./dialect";
import type { Reads, RunGh } from "./gh";

/** How many of the newest closed issues the board lists in Done, and so how many have their projects read. */
export const DONE_LIMIT = 30;

export interface IssueData {
  id: string;
  title: string;
  url: string;
  author: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601, or null while it is open. */
  closedAt: string | null;
  open: boolean;
  /** Why it is closed, or null while it is open. */
  closeReason: CloseReason | null;
  /** Null when the issue is not shown in the list. */
  stage: Stage | null;
  /** Thruline manages it, whether or not it has a stage to show. */
  onBoard: boolean;
  /** Open and set aside by the user: it has no stage. */
  aside: boolean;
  /** Closed as not planned while set aside, which is how Abandon leaves it. */
  abandoned: boolean;
  /** The issue of this repository it is a sub-issue of, when that one is on the board. */
  parent: string | null;
  /** What "blocked by" still waits on, such as "#12". */
  waitsOn: string[];
  /** In the order the tracker keeps them. */
  subIssues: SubIssue[];
  /** From its size label. Means nothing on an issue with sub-issues. */
  size: Size | null;
}

/**
 * What an issue's labels or status say about its stage. Only the first read of an
 * issue uses it, to seed its LineItem; after that Thruline owns the stage.
 */
export interface IssueSeed {
  stage: Stage | null;
  onBoard: boolean;
  aside: boolean;
  abandoned: boolean;
}

/** An issue as a tracker has it: everything but the state Thruline owns, which is only seeded. */
export type TrackedIssue = Omit<IssueData, "stage" | "onBoard" | "aside" | "abandoned"> & { seed: IssueSeed };

export type CloseReason = "completed" | "not_planned" | "duplicate";

/** A subtask: one sub-issue, worked in one pull request. */
export interface SubIssue {
  id: string;
  title: string;
  url: string;
  /** "dropped" is closed without being done. */
  state: "open" | "completed" | "dropped";
  /** False when it lives in another repository, where nothing can be built for it. */
  local: boolean;
  /** What "blocked by" still waits on, such as "#12". */
  waitsOn: string[];
  size: Size | null;
}

/** The open "blocked by" links of an issue, to show on its row. */
export interface Blocked {
  by: Array<{
    /** Such as "#12", or "other/repo#3" when it is another repository's. */
    name: string;
    url: string;
    local: boolean;
  }>;
  /** There are links beyond these that were not read. */
  unread: boolean;
}

const sizeSchema = z.enum(SIZES);

export const subIssueSchema = z.object({
  id: z.string(), title: z.string(), url: z.string(),
  state: z.enum(["open", "completed", "dropped"]),
  local: z.boolean(), waitsOn: z.array(z.string()), size: sizeSchema.nullable(),
}) satisfies z.ZodType<SubIssue>;

/** The shape of a stored issue, to tell a usable one from one saved under other types. */
export const issueDataSchema = z.object({
  id: z.string(), title: z.string(), url: z.string(), author: z.string(), createdAt: z.string(),
  closedAt: z.string().nullable(), open: z.boolean(),
  closeReason: z.enum(["completed", "not_planned", "duplicate"]).nullable(),
  stage: z.enum([...OPEN_STAGES, "done"]).nullable(),
  onBoard: z.boolean(), aside: z.boolean(), abandoned: z.boolean(),
  parent: z.string().nullable(), waitsOn: z.array(z.string()),
  subIssues: z.array(subIssueSchema), size: sizeSchema.nullable(),
}) satisfies z.ZodType<IssueData>;

/**
 * One level above an issue in its tracker: a GitHub project or a Jira epic. Two can
 * share a title, so it is known by its ID, which no other kind shares.
 */
export interface Ancestor {
  id: string;
  title: string;
  kind: "github-project" | "jira-epic";
}

export const ancestorSchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.enum(["github-project", "jira-epic"]),
}) satisfies z.ZodType<Ancestor>;

/** The chains each open issue is placed under, outermost first, or why they could not be read. */
export interface IssueProjects {
  byIssue: Record<string, Ancestor[][]>;
  error: string | null;
}

export const issueProjectsSchema = z.object({
  byIssue: z.record(z.string(), z.array(z.array(ancestorSchema))),
  error: z.string().nullable(),
}) satisfies z.ZodType<IssueProjects>;

/** A change to an issue that says which stage it was in. `stage` is null for Thruline's other labels. */
export type HistoryEvent =
  | { kind: "added" | "removed"; stage: OpenStage | null; at: number }
  | { kind: "closed" | "reopened"; at: number };

// What is written into issues, and what threads are told to do with them.

const THREAD_NOTE_PREFIX = "bb thread:";

/** How an issue records which bb thread it came from. */
export const threadNote = (threadId: string): string =>
  `${THREAD_NOTE_PREFIX} ${threadId}\n<!-- thruline:thread ${threadId} -->`;

export const keepThreadNotes = `Keep any "${THREAD_NOTE_PREFIX}" lines already in the issue.`;

// What Thruline writes into a design: clarifications, under one heading.

export const CLARIFICATIONS = "## Clarifications";

export interface Clarification {
  /** YYYY-MM-DD. */
  date: string;
  question: string;
  answer: string;
}

const HEADING = new RegExp(`^${CLARIFICATIONS}[ \\t]*\\r?$`, "m");
const NEXT_SECTION = /^#{1,2} /m;

/**
 * The description with the clarification added to its section, the rest as it
 * was, or null when it is there already.
 */
export function withClarification(body: string, { date, question, answer }: Clarification): string | null {
  // Indented, so that nothing in the texts ends the list item or the section.
  const indent = (text: string) => text.trim().split(/\r\n?|\n/).join("\n  ");
  const said = `  **Question:** ${indent(question)}\n  **Answer:** ${indent(answer)}`;
  if (body.replace(/\r\n?/g, "\n").includes(said)) return null;
  const entry = `- ${date}\n${said}`;
  const heading = HEADING.exec(body);
  if (!heading) return [body.trimEnd(), CLARIFICATIONS, entry].filter(Boolean).join("\n\n");
  const from = heading.index + heading[0].length;
  const next = NEXT_SECTION.exec(body.slice(from));
  const end = next ? from + next.index : body.length;
  const rest = body.slice(end);
  return `${body.slice(0, end).trimEnd()}\n\n${entry}${rest ? `\n\n${rest}` : ""}`;
}

// Stages are labels.

export const LABEL_PREFIX = "thruline:";
export const stageLabel = (stage: OpenStage): string => `${LABEL_PREFIX}${stage}`;

export const ASIDE_LABEL = `${LABEL_PREFIX}aside`;

export const isOnBoard = (labels: string[]): boolean => labels.some((label) => label.startsWith(LABEL_PREFIX));

/** The stage an issue is in, or null when it is not shown. */
export function stageOf(labels: string[], open: boolean, stateReason: string): Stage | null {
  if (!isOnBoard(labels)) return null;
  if (!open) return stateReason === "NOT_PLANNED" ? null : "done";
  // With more than one stage label, the furthest along wins.
  return [...OPEN_STAGES].reverse().find((stage) => labels.includes(stageLabel(stage))) ?? null;
}

/** A stage label added by hand wins. */
export const isAside = (labels: string[], open: boolean): boolean =>
  open && labels.includes(ASIDE_LABEL) && stageOf(labels, open, "") === null;

export const isAbandoned = (labels: string[], open: boolean, stateReason: string): boolean =>
  !open && stateReason === "NOT_PLANNED" && labels.includes(ASIDE_LABEL);

/** What the labels, and whether it is open and why it was closed, say of an issue's stage. */
export const seedOf = (labels: string[], open: boolean, stateReason: string): IssueSeed => ({
  stage: stageOf(labels, open, stateReason),
  onBoard: isOnBoard(labels),
  aside: isAside(labels, open),
  abandoned: isAbandoned(labels, open, stateReason),
});

/** A close with no reason recorded counts as completed, as GitHub shows it. */
export const closeReasonOf = (open: boolean, stateReason: string): CloseReason | null =>
  open ? null : stateReason === "NOT_PLANNED" ? "not_planned" : stateReason === "DUPLICATE" ? "duplicate" : "completed";

const subState = (state: string, stateReason: string | null): SubIssue["state"] =>
  state === "OPEN" ? "open" : stateReason === "COMPLETED" ? "completed" : "dropped";

// Sizes are labels too, without the prefix, which would put an issue on the board.

const SIZE_PREFIX = "size:";
export const sizeLabel = (size: Size): string => `${SIZE_PREFIX}${size}`;
// GitHub does not tell labels apart by case.
export const isSizeLabel = (label: string): boolean => label.toLowerCase().startsWith(SIZE_PREFIX);

/** With more than one size label, the largest wins. */
export const sizeOf = (labels: string[]): Size | null => {
  const found = new Set(labels.map((label) => label.toLowerCase()));
  return [...SIZES].reverse().find((size) => found.has(sizeLabel(size).toLowerCase())) ?? null;
};

// Projects. Only GraphQL has them, which costs points even when nothing has
// changed, so they are read less often than issues.

export const PROJECTS_REFRESH_MS = 5 * 60_000;
const PROJECTS_COMMAND = "`gh auth refresh -s read:project`";
const MISSING_SCOPE = /read:project|required scopes|INSUFFICIENT_SCOPES/i;

function projectsError(error: unknown): string {
  const said = error instanceof Error ? error.message : String(error);
  if (MISSING_SCOPE.test(said)) {
    return `GitHub projects need the read:project scope. Run ${PROJECTS_COMMAND}, then Refresh.`;
  }
  return `GitHub projects could not be read: ${said.split("\n")[0]!.slice(0, 200)} ` +
    `If the read:project scope is missing, run ${PROJECTS_COMMAND}.`;
}

interface RawProjectItems {
  pageInfo: { hasNextPage: boolean; endCursor: string };
  nodes: Array<{ project: { id: string; title: string; closed: boolean } | null } | null>;
}

const projectItems = (size: number, after = "") =>
  `projectItems(first: ${size}, includeArchived: false${after}) { pageInfo { hasNextPage endCursor } nodes { project { id title closed } } }`;

// Reading. `gh issue` has no fields for sub-issues, so GraphQL and REST are used.

const BLOCKER_LIMIT = 20;
const BLOCKED_BY = `blockedBy(first: ${BLOCKER_LIMIT}) { pageInfo { hasNextPage } nodes { number state stateReason repository { nameWithOwner } } }`;
const ISSUE_FIELDS = `number title url state stateReason createdAt closedAt author { login }
  ${BLOCKED_BY}
  labels(first: 50) { nodes { name } }
  parent { number repository { nameWithOwner } labels(first: 50) { nodes { name } } }
  subIssues(first: 100) { nodes {
    number title url state stateReason repository { nameWithOwner }
    labels(first: 20) { nodes { name } }
    ${BLOCKED_BY}
  } }`;

interface Labels {
  nodes: Array<{ name: string }>;
}

interface RawRef {
  number: number;
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  repository: { nameWithOwner: string };
}

interface RawBlockers {
  pageInfo: { hasNextPage: boolean };
  nodes: RawRef[];
}

interface RawIssue {
  number: number;
  title: string;
  url: string;
  /** Null when the account was deleted. */
  author: { login: string } | null;
  createdAt: string;
  closedAt?: string | null;
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  labels: Labels;
  blockedBy: RawBlockers;
  parent: { number: number; repository: { nameWithOwner: string }; labels: Labels } | null;
  subIssues: {
    nodes: Array<RawRef & {
      title: string;
      url: string;
      labels: Labels;
      blockedBy: RawBlockers;
    }>;
  };
}

interface RestIssue {
  number: number;
  title: string;
  html_url: string;
  url: string;
  user?: { login: string } | null;
  created_at: string;
  closed_at?: string | null;
  state: "open" | "closed";
  state_reason: string | null;
  labels: Array<{ name: string }>;
  parent_issue_url?: string | null;
  repository?: { full_name?: string } | null;
  pull_request?: unknown;
  sub_issues_summary?: { total?: number };
  issue_dependencies_summary?: { total_blocked_by?: number } | null;
}

interface RestBlocker {
  number: number;
  state: "open" | "closed";
  state_reason?: string | null;
  repository?: { full_name?: string } | null;
  repository_url?: string;
}

// What REST returns for one page.
const REST_PAGE = 100;
const UNREADABLE = "unreadable links";

/** What GitHub shows for a deleted account. */
const DELETED_AUTHOR = "ghost";

const names = (labels: Labels) => labels.nodes.map((label) => label.name);

/** How `openBlockers` names one. */
const BLOCKER = /^([\w.-]+\/[\w.-]+)?#(\d+)$/;

/** The blockers not yet closed as completed, such as "#12" or "other/repo#3". */
const openBlockers = (repo: string, blockers: RawRef[]): string[] =>
  blockers
    .filter((blocker) => !(blocker.state === "CLOSED" && blocker.stateReason === "COMPLETED"))
    .map((blocker) => {
      const other = blocker.repository.nameWithOwner;
      return `${sameRepo(repo, other) ? "" : other}#${blocker.number}`;
    });

function waitsOnOf(repo: string, { pageInfo, nodes }: RawBlockers): string[] {
  // Links that were not read must not count as unblocked.
  return [...openBlockers(repo, nodes), ...(pageInfo.hasNextPage ? ["more issues"] : [])];
}

/** A `waitsOn` list as links, or null when nothing blocks. */
export function blockedOf(repo: string, waitsOn: string[]): Blocked | null {
  if (waitsOn.length === 0) return null;
  const by = waitsOn.flatMap((name) => {
    const [, other, number] = BLOCKER.exec(name) ?? [];
    return number ? [{ name, url: `https://github.com/${other ?? repo}/issues/${number}`, local: !other }] : [];
  });
  // What is not an issue's name stands for links that were not read.
  return { by, unread: by.length < waitsOn.length };
}

function toSubIssue(repo: string, raw: RawIssue["subIssues"]["nodes"][number]): SubIssue {
  return {
    id: String(raw.number),
    title: raw.title,
    url: raw.url,
    state: subState(raw.state, raw.stateReason),
    local: sameRepo(repo, raw.repository.nameWithOwner),
    waitsOn: waitsOnOf(repo, raw.blockedBy),
    size: sizeOf(names(raw.labels)),
  };
}

function toIssue(repo: string, raw: RawIssue): TrackedIssue {
  const parent = raw.parent && sameRepo(repo, raw.parent.repository.nameWithOwner) ? raw.parent : null;
  const labels = names(raw.labels);
  const open = raw.state === "OPEN";
  return {
    id: String(raw.number),
    title: raw.title,
    url: raw.url,
    author: raw.author?.login ?? DELETED_AUTHOR,
    createdAt: raw.createdAt,
    closedAt: raw.closedAt ?? null,
    open,
    closeReason: closeReasonOf(open, raw.stateReason ?? ""),
    seed: seedOf(labels, open, raw.stateReason ?? ""),
    parent: parent && isOnBoard(names(parent.labels)) ? String(parent.number) : null,
    waitsOn: waitsOnOf(repo, raw.blockedBy),
    subIssues: raw.subIssues.nodes.map((node) => toSubIssue(repo, node)),
    size: sizeOf(labels),
  };
}

const PARENT_URL = /\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/;

const restRepository = (repo: string, raw: { repository?: { full_name?: string } | null; repository_url?: string }) =>
  raw.repository?.full_name ?? /\/repos\/([^/]+\/[^/]+)$/.exec(raw.repository_url ?? "")?.[1] ?? repo;

// REST spells in lower case what GraphQL, and so the rest of the module, spells in upper.
const restState = (raw: { state: "open" | "closed"; state_reason?: string | null }) => ({
  state: raw.state.toUpperCase() as RawRef["state"],
  stateReason: raw.state_reason?.toUpperCase() ?? "",
});

const isBlocker = (value: unknown): value is RestBlocker => {
  const blocker = value as Partial<RestBlocker> | null;
  return typeof blocker?.number === "number" && (blocker.state === "open" || blocker.state === "closed");
};

function restSubIssue(repo: string, raw: RestIssue, waitsOn: string[]): SubIssue {
  const { state, stateReason } = restState(raw);
  return {
    id: String(raw.number),
    title: raw.title,
    url: raw.html_url,
    state: subState(state, stateReason),
    local: sameRepo(repo, raw.repository?.full_name ?? repo),
    waitsOn,
    size: sizeOf((raw.labels ?? []).map((label) => label.name)),
  };
}

function restIssue(raw: RestIssue, waitsOn: string[], subIssues: SubIssue[]): Omit<TrackedIssue, "parent"> {
  const labels = raw.labels.map((label) => label.name);
  const open = raw.state === "open";
  return {
    id: String(raw.number),
    title: raw.title,
    url: raw.html_url,
    author: raw.user?.login ?? DELETED_AUTHOR,
    createdAt: raw.created_at,
    closedAt: open ? null : raw.closed_at ?? null,
    open,
    closeReason: closeReasonOf(open, restState(raw).stateReason),
    seed: seedOf(labels, open, restState(raw).stateReason),
    waitsOn,
    subIssues,
    size: sizeOf(labels),
  };
}

/** What the plugin needs of an issue tracker. Issue IDs are opaque text to the caller. */
export interface Tracker {
  /** When the issue was labelled, closed and reopened. */
  history(repo: string, id: string): Promise<HistoryEvent[]>;
  list(repo: string, state: "open" | "closed", limit: number): Promise<TrackedIssue[]>;
  view(repo: string, id: string): Promise<TrackedIssue>;
  /** The description as the tracker has it now. */
  body(repo: string, id: string): Promise<string>;
  /** The projects of the newest open issues. A failure is returned, not thrown. */
  projects(repo: string, limit: number): Promise<IssueProjects>;
  /** The next read of the projects asks the tracker again. */
  refresh(repo: string): void;
  /** Creates an issue in the stage, or in none, which leaves it off the board. Returns its ID. */
  create(repo: string, title: string, body: string, stage: OpenStage | null): Promise<string>;
  /** The mirror of a stage Thruline owns: a label or a status. Never read back as state. */
  setStage(repo: string, id: string, stage: OpenStage): Promise<void>;
  setAside(repo: string, id: string): Promise<void>;
  setSize(repo: string, id: string, size: Size): Promise<void>;
  comment(repo: string, id: string, body: string): Promise<void>;
  clarify(repo: string, id: string, clarification: Clarification): Promise<void>;
  close(repo: string, id: string, reason?: "completed" | "not planned"): Promise<void>;
  /** A `waitsOn` list as links, or null when nothing blocks. */
  blocked(repo: string, waitsOn: string[]): Blocked | null;
}

/** The tracker that holds a repository's issues, as it has them. Only `ownedTrackers` holds these. */
export type RawTrackerFor = (repo: string) => Tracker;

/**
 * A tracker as the rest of the plugin sees it: the issues carry the stage, aside
 * and abandoned state of their LineItem, and writes of that state are mirrors.
 */
export interface OwnedTracker extends Omit<Tracker, "list" | "view" | "create"> {
  /** `source` chooses where the item lives: `local` keeps it in Thruline, anything else is the repository's tracker. */
  create(repo: string, title: string, body: string, stage: OpenStage | null, source?: "local" | "github" | "jira"): Promise<string>;
  list(repo: string, state: "open" | "closed", limit: number): Promise<IssueData[]>;
  view(repo: string, id: string): Promise<IssueData>;
  /** As `close`, but says why the tracker could not be written, which `close` only logs. Null when it was. */
  mirrorClose(repo: string, id: string, reason?: "completed" | "not planned"): Promise<string | null>;
}

/** The trackers the rest of the plugin uses, whose state is Thruline's. */
export type TrackerFor = (repo: string) => OwnedTracker;

/**
 * One tracker over all of them. What is asked about one issue goes to the tracker its id belongs to
 * (a number is GitHub's, a key such as PROJ-12 is Jira's); a repository's list is both lists, since
 * a repository has no binding to one tracker. Creating is GitHub's here: a caller that means
 * another one asks that tracker, as `ownedTrackers` does for the source it is given.
 */
export function createTrackers(
  trackers: Record<TrackerKind, Tracker>,
  /** Says how a source's read went, so that one failing never hides the other's issues. */
  report?: (kind: TrackerKind, error: string | null) => void,
): RawTrackerFor {
  const of = (id: string) => trackers[trackerOfId(id)];
  const isJira = (waits: string) => JIRA_ID.test(waits);
  const composite: Tracker = {
    history: (repo, id) => of(id).history(repo, id),
    list: async (repo, state, limit) => {
      const [github, jira] = await Promise.allSettled([trackers.github.list(repo, state, limit), trackers.jira.list(repo, state, limit)]);
      const said = (result: PromiseRejectedResult) => (result.reason instanceof Error ? result.reason.message : String(result.reason));
      // GitHub failing is the repository's failure, as it was; Jira failing is its own, and GitHub's issues still show.
      if (github.status === "rejected") throw github.reason;
      report?.("github", null);
      if (jira.status === "rejected") {
        report?.("jira", said(jira));
        return github.value;
      }
      report?.("jira", null);
      return [...github.value, ...jira.value];
    },
    view: (repo, id) => of(id).view(repo, id),
    body: (repo, id) => of(id).body(repo, id),
    projects: async (repo, limit) => {
      const [github, jira] = await Promise.all([trackers.github.projects(repo, limit), trackers.jira.projects(repo, limit)]);
      // GitHub numbers and Jira keys never collide, and Jira failing leaves GitHub's projects as they were.
      return { byIssue: { ...github.byIssue, ...jira.byIssue }, error: github.error };
    },
    refresh(repo) {
      trackers.github.refresh(repo);
      trackers.jira.refresh(repo);
    },
    create: (repo, title, body, stage) => trackers.github.create(repo, title, body, stage),
    setStage: (repo, id, stage) => of(id).setStage(repo, id, stage),
    setAside: (repo, id) => of(id).setAside(repo, id),
    setSize: (repo, id, size) => of(id).setSize(repo, id, size),
    comment: (repo, id, body) => of(id).comment(repo, id, body),
    clarify: (repo, id, clarification) => of(id).clarify(repo, id, clarification),
    close: (repo, id, reason) => of(id).close(repo, id, reason),
    blocked(repo, waitsOn) {
      const parts = [
        trackers.github.blocked(repo, waitsOn.filter((waits) => !isJira(waits))),
        trackers.jira.blocked(repo, waitsOn.filter(isJira)),
      ].filter((found): found is Blocked => found !== null);
      if (parts.length === 0) return null;
      return { by: parts.flatMap((part) => part.by), unread: parts.some((part) => part.unread) };
    },
  };
  return () => composite;
}

/** With a scope, a list is the account's assigned issues (in the repository), plus those tracked. Without one, all of a repository's. */
export interface GithubScope {
  /** The issue numbers Thruline tracks in the repository: always read, assigned or not. */
  tracked(repo: string): string[];
}

/** `rest` chooses the REST reads, which the real `gh` uses. */
/** An issue assigned to the account, with the repository it is in. */
export interface AssignedIssue {
  repo: string;
  id: string;
  title: string;
  url: string;
  author: string;
  createdAt: string;
  open: boolean;
}

export function githubTracker(run: RunGh, reads: Reads, rest: boolean, scope?: GithubScope): Tracker & { assigned(state: "open" | "closed"): Promise<AssignedIssue[]> } {
  const labelled = new Set<string>();

  async function ensureSizeLabels(repo: string): Promise<void> {
    if (labelled.has(`${repo}:size`)) return;
    for (const size of SIZES) {
      await run(["label", "create", sizeLabel(size), "--repo", repo, "--color", "c5def5", "--force"]);
    }
    labelled.add(`${repo}:size`);
  }

  async function ensureLabels(repo: string): Promise<void> {
    if (labelled.has(repo)) return;
    for (const label of [...OPEN_STAGES.map(stageLabel), ASIDE_LABEL]) {
      await run(["label", "create", label, "--repo", repo, "--color", "5319e7", "--force"]);
    }
    labelled.add(repo);
  }

  /** The tracked issues the list did not already have, in the state asked for. */
  async function trackedIssues(repo: string, state: "open" | "closed", have: TrackedIssue[]): Promise<TrackedIssue[]> {
    const known = new Set(have.map((issue) => issue.id));
    const numbers = [...new Set(scope!.tracked(repo).filter((id) => /^\d+$/.test(id) && !known.has(id)))];
    const loaded = await Promise.all(numbers.map((id) => view(repo, id).catch(() => null)));
    return loaded.filter((issue): issue is TrackedIssue => issue !== null && issue.open === (state === "open"));
  }

  async function query<T>(repo: string, document: string, variables: string[]): Promise<T> {
    const [owner, name] = repo.split("/") as [string, string];
    const out = await run([
      "api", "graphql", "-f", `query=${document}`, "-f", `owner=${owner}`, "-f", `name=${name}`, ...variables,
    ]);
    return (JSON.parse(out) as { data: { repository: T } }).data.repository;
  }

  /** What an open issue still waits on. Links that cannot be read count as a blocker. */
  async function restWaitsOn(repo: string, issue: RestIssue): Promise<string[]> {
    const total = issue.issue_dependencies_summary?.total_blocked_by;
    if (issue.state !== "open" || total === 0) return [];
    try {
      const out = await run(["api", `repos/${repo}/issues/${issue.number}/dependencies/blocked_by?per_page=${REST_PAGE}`]);
      const found: unknown = JSON.parse(out);
      if (!Array.isArray(found) || !found.every(isBlocker)) return [UNREADABLE];
      const refs = found.map((blocker) => {
        const { state, stateReason } = restState(blocker);
        return { number: blocker.number, state, stateReason, repository: { nameWithOwner: restRepository(repo, blocker) } };
      });
      // Without a total to compare with, a full page may not be the last.
      const unread = total === undefined ? found.length === REST_PAGE : found.length < total;
      return [...openBlockers(repo, refs), ...(unread ? [UNREADABLE] : [])];
    } catch {
      return [UNREADABLE];
    }
  }

  /** REST avoids the expensive GraphQL connection-cost calculation. */
  async function restList(repo: string, state: "open" | "closed", limit: number, who: string | null): Promise<TrackedIssue[] | null> {
    const found: Array<Omit<TrackedIssue, "parent">> = [];
    const listed: RestIssue[] = [];
    // Pages of one size: REST mixes pull requests in, so a smaller later page would overlap the one before.
    for (let page = 1; found.length < limit; page++) {
      const out = await run(["api", `repos/${repo}/issues?state=${state}${who ? `&assignee=${encodeURIComponent(who)}` : ""}&per_page=${REST_PAGE}&page=${page}`]);
      let raw: RestIssue[];
      try { raw = JSON.parse(out) as RestIssue[]; } catch { return null; }
      if (!Array.isArray(raw)) return null;
      const issues = raw.filter((issue) => !issue.pull_request).slice(0, limit - found.length);
      const converted = await Promise.all(issues.map(async (issue) => {
        const waitsOn = await restWaitsOn(repo, issue);
        if (!(issue.sub_issues_summary?.total ?? 0)) return restIssue(issue, waitsOn, []);
        const subIssues = await restSubIssues(repo, issue.number);
        return subIssues && restIssue(issue, waitsOn, subIssues);
      }));
      if (converted.some((issue) => issue === null)) return null;
      found.push(...converted as Array<Omit<TrackedIssue, "parent">>);
      listed.push(...issues);
      if (raw.length < REST_PAGE) break;
    }
    const parents = await restParents(repo, listed);
    return parents && found.map((issue, index) => ({ ...issue, parent: parents[index]! }));
  }

  /** As in TrackedIssue: REST names every parent, but only one of this repository that is on the board counts. */
  async function restParents(repo: string, issues: RestIssue[]): Promise<Array<string | null> | null> {
    const parents = issues.map((issue) => {
      const [, other, number] = PARENT_URL.exec(issue.parent_issue_url ?? "") ?? [];
      return other && sameRepo(repo, other) ? Number(number) : null;
    });
    const labels = new Map(issues.map((issue) => [issue.number, issue.labels]));
    for (const number of new Set(parents)) {
      if (number === null || labels.has(number)) continue;
      const out = await run(["api", `repos/${repo}/issues/${number}`]);
      let parent: RestIssue;
      try { parent = JSON.parse(out) as RestIssue; } catch { return null; }
      if (!Array.isArray(parent?.labels)) return null;
      labels.set(number, parent.labels);
    }
    return parents.map((number) =>
      number !== null && isOnBoard(labels.get(number)!.map((label) => label.name)) ? String(number) : null);
  }

  async function restSubIssues(repo: string, number: number): Promise<SubIssue[] | null> {
    const out = await run(["api", `repos/${repo}/issues/${number}/sub_issues`]);
    let subs: RestIssue[];
    try { subs = JSON.parse(out) as RestIssue[]; } catch { return null; }
    if (!Array.isArray(subs)) return null;
    return Promise.all(subs.map(async (sub) => {
      // One in another repository waits for that reason alone, so its links are not read.
      const local = sameRepo(repo, sub.repository?.full_name ?? repo);
      return restSubIssue(repo, sub, local ? await restWaitsOn(repo, sub) : []);
    }));
  }

  /** An issue, with the labels its stage is read from. */
  type Loaded = { issue: TrackedIssue; labels: string[] };

  async function restView(repo: string, id: string): Promise<Loaded | null> {
    const out = await run(["api", `repos/${repo}/issues/${id}`]);
    let issue: RestIssue;
    try { issue = JSON.parse(out) as RestIssue; } catch { return null; }
    if (!issue || typeof issue.number !== "number") return null;
    const subIssues = await restSubIssues(repo, issue.number);
    if (!subIssues) return null;
    const waitsOn = await restWaitsOn(repo, issue);
    const parents = await restParents(repo, [issue]);
    return parents && {
      issue: { ...restIssue(issue, waitsOn, subIssues), parent: parents[0]! },
      labels: issue.labels.map((label) => label.name),
    };
  }

  /** Newest first. */
  async function list(repo: string, state: "open" | "closed", limit: number): Promise<TrackedIssue[]> {
    return reads.cached(`${repo}:list:${state}:${limit}`, async () => {
      const found = await listAssigned(repo, state, limit);
      if (!scope) return found;
      const extra = await trackedIssues(repo, state, found);

      if (extra.length === 0) return found;
      // Tracked issues take their places first; the newest of the others fill what is left.
      const tracked = new Set(scope.tracked(repo));
      const kept = [...found.filter((issue) => tracked.has(issue.id)), ...extra];
      const rest = found.filter((issue) => !tracked.has(issue.id)).slice(0, Math.max(0, limit - kept.length));
      return [...kept, ...rest].sort(byNewest);
    });
  }

  const byNewest = (a: TrackedIssue, b: TrackedIssue) => b.createdAt.localeCompare(a.createdAt) || Number(b.id) - Number(a.id);

  async function listAssigned(repo: string, state: "open" | "closed", limit: number): Promise<TrackedIssue[]> {
    if (scope) return listOfAccount(repo, state, limit);
    const who: string | null = null;
    const fromRest = rest ? await restList(repo, state, limit, who) : null;
    if (fromRest) return fromRest;
    const found: TrackedIssue[] = [];
    let cursor: string | null = null;
    do {
      const size = Math.min(100, limit - found.length);
      const page: { issues: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: RawIssue[] } } = await query(
        repo,
        `query($owner: String!, $name: String!, $size: Int!, $cursor: String${who ? ", $assignee: String" : ""}) { repository(owner: $owner, name: $name) {
          issues(first: $size, after: $cursor, states: [${state.toUpperCase()}],${who ? " filterBy: { assignee: $assignee }," : ""} orderBy: { field: CREATED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor }
            nodes { ${ISSUE_FIELDS} }
          } } }`,
        ["-F", `size=${size}`, ...(cursor ? ["-f", `cursor=${cursor}`] : []), ...(who ? ["-f", `assignee=${who}`] : [])],
      );
      found.push(...page.issues.nodes.map((raw) => toIssue(repo, raw)));
      cursor = page.issues.pageInfo.hasNextPage ? page.issues.pageInfo.endCursor : null;
    } while (cursor && found.length < limit);
    return found;
  }


  /** Open issues are read whole; a closed read takes the newest `limit`, as the closed lists do. */
  const capOf = (state: "open" | "closed", limit: number) => (state === "open" ? Infinity : limit);

  /** Pull requests are dropped; GraphQL's search is asked for issues only. */
  interface AccountRead {
    /** Set when REST answered. */
    rest: RestIssue[] | null;
    graphql: Array<RawIssue & { repository: { nameWithOwner: string } }>;
  }

  /**
   * The issues assigned to the signed-in user in any repository they can see, newest first. One
   * read for the whole account, shared by every repository's list that asks while it is running.
   */
  const lastRead = new Map<"open" | "closed", { at: number; read: AccountRead }>();
  /** How long the last account-wide read stands for the issues of repositories that have no board. */
  const ASSIGNED_MS = 5 * 60_000;

  function readAccount(state: "open" | "closed", limit = 100): Promise<AccountRead> {
    const cap = capOf(state, limit);
    return reads.cached(`github:assigned:${state}:${cap}`, async () => {
      const read = await readAccountNow(state, cap);
      lastRead.set(state, { at: Date.now(), read });
      return read;
    });
  }

  async function readAccountNow(state: "open" | "closed", cap: number): Promise<AccountRead> {
    return (async () => {
      if (rest) {
        const found: RestIssue[] = [];
        for (let page = 1; found.length < cap; page++) {
          const out = await run(["api", `issues?filter=assigned&state=${state}&per_page=${REST_PAGE}&page=${page}`]);
          let raw: RestIssue[];
          try { raw = JSON.parse(out) as RestIssue[]; } catch { raw = null as never; }
          if (!Array.isArray(raw)) break;
          found.push(...raw.filter((issue) => !issue.pull_request));
          if (raw.length < REST_PAGE) return { rest: found, graphql: [] };
        }
        if (found.length > 0) return { rest: found.slice(0, cap), graphql: [] };
      }
      const nodes: AccountRead["graphql"] = [];
      let cursor: string | null = null;
      do {
        const out: string = await run([
          "api", "graphql", "-f",
          `query=query($q: String!, $size: Int!, $cursor: String) { search(query: $q, type: ISSUE, first: $size, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes { ... on Issue { repository { nameWithOwner } ${ISSUE_FIELDS} } }
          } }`,
          "-f", `q=is:issue assignee:@me state:${state} archived:false sort:created-desc`,
          "-F", `size=${Math.min(100, cap - nodes.length)}`,
          ...(cursor ? ["-f", `cursor=${cursor}`] : []),
        ]);
        const { search } = (JSON.parse(out) as { data: { search: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: AccountRead["graphql"] } } }).data;
        nodes.push(...search.nodes.filter((node) => node?.repository));
        cursor = search.pageInfo.hasNextPage ? search.pageInfo.endCursor : null;
      } while (cursor && nodes.length < cap);
      return { rest: null, graphql: nodes };
    })();
  }

  /** Converts REST issues of one repository, as `restList` does for a page. */
  async function convertRest(repo: string, issues: RestIssue[]): Promise<TrackedIssue[] | null> {
    const converted = await Promise.all(issues.map(async (issue) => {
      const waitsOn = await restWaitsOn(repo, issue);
      if (!(issue.sub_issues_summary?.total ?? 0)) return restIssue(issue, waitsOn, []);
      const subIssues = await restSubIssues(repo, issue.number);
      return subIssues && restIssue(issue, waitsOn, subIssues);
    }));
    if (converted.some((issue) => issue === null)) return null;
    const parents = await restParents(repo, issues);
    return parents && (converted as Array<Omit<TrackedIssue, "parent">>).map((issue, index) => ({ ...issue, parent: parents[index]! }));
  }

  const inRepo = (repo: string, name: string | undefined) => name !== undefined && sameRepo(repo, name);

  /** The account's assigned issues that are in this repository. */
  async function listOfAccount(repo: string, state: "open" | "closed", limit: number): Promise<TrackedIssue[]> {
    const read = await readAccount(state, limit);
    if (read.rest) {
      const mine = read.rest.filter((issue) => inRepo(repo, issue.repository?.full_name)).slice(0, limit);
      const converted = await convertRest(repo, mine);
      if (converted) return converted;
    }
    return read.graphql.filter((node) => inRepo(repo, node.repository.nameWithOwner)).slice(0, limit)
      .map((raw) => toIssue(repo, raw));
  }

  /** What the account's assigned issues are, for the repositories, whether or not Thruline has a project for them. */
  async function assigned(state: "open" | "closed"): Promise<AssignedIssue[]> {
    // The boards read the account as they sync; this adds no read of its own while that is recent.
    const last = lastRead.get(state);
    const read = last && Date.now() - last.at < ASSIGNED_MS ? last.read : await readAccount(state);
    if (read.rest) {
      return read.rest.flatMap((issue) => issue.repository?.full_name ? [{
        repo: issue.repository.full_name, id: String(issue.number), title: issue.title, url: issue.html_url ?? issue.url,
        author: issue.user?.login ?? DELETED_AUTHOR, createdAt: issue.created_at, open: issue.state === "open",
      }] : []);
    }
    return read.graphql.map((raw) => ({
      repo: raw.repository.nameWithOwner, id: String(raw.number), title: raw.title, url: raw.url,
      author: raw.author?.login ?? DELETED_AUTHOR, createdAt: raw.createdAt, open: raw.state === "OPEN",
    }));
  }

  async function load(repo: string, id: string): Promise<Loaded> {
    return reads.cached(`${repo}:view:${id}`, async () => {
      const fromRest = rest ? await restView(repo, id) : null;
      if (fromRest) return fromRest;
      const found = await query<{ issue: RawIssue }>(
        repo,
        `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
          issue(number: $number) { ${ISSUE_FIELDS} } } }`,
        ["-F", `number=${id}`],
      );
      return { issue: toIssue(repo, found.issue), labels: names(found.issue.labels) };
    });
  }

  const view = async (repo: string, id: string): Promise<TrackedIssue> => (await load(repo, id)).issue;

  /** The pages of an issue's projects after the first. */
  async function moreProjectItems(repo: string, number: number, first: RawProjectItems) {
    const nodes = [...first.nodes];
    let { pageInfo } = first;
    while (pageInfo.hasNextPage) {
      const found: { issue: { projectItems: RawProjectItems } } = await query(
        repo,
        `query($owner: String!, $name: String!, $number: Int!, $cursor: String) { repository(owner: $owner, name: $name) {
          issue(number: $number) { ${projectItems(100, ", after: $cursor")} } } }`,
        ["-F", `number=${number}`, "-f", `cursor=${pageInfo.endCursor}`],
      );
      nodes.push(...found.issue.projectItems.nodes);
      pageInfo = found.issue.projectItems.pageInfo;
    }
    return nodes;
  }

  async function readProjects(repo: string, limit: number, state: "OPEN" | "CLOSED"): Promise<IssueProjects["byIssue"]> {
    const byIssue: IssueProjects["byIssue"] = {};
    let cursor: string | null = null;
    let read = 0;
    do {
      const size = Math.min(100, limit - read);
      const page: {
        issues: {
          pageInfo: { hasNextPage: boolean; endCursor: string };
          nodes: Array<{ number: number; projectItems: RawProjectItems }>;
        };
      } = await query(
          repo,
          `query($owner: String!, $name: String!, $size: Int!, $cursor: String) { repository(owner: $owner, name: $name) {
            issues(first: $size, after: $cursor, states: [${state}], orderBy: { field: CREATED_AT, direction: DESC }) {
              pageInfo { hasNextPage endCursor }
              nodes { number ${projectItems(20)} }
            } } }`,
          ["-F", `size=${size}`, ...(cursor ? ["-f", `cursor=${cursor}`] : [])],
        );
      for (const { number, projectItems: first } of page.issues.nodes) {
        const found = (await moreProjectItems(repo, number, first)).flatMap((item) =>
          item?.project && !item.project.closed
            ? [[{ id: item.project.id, title: item.project.title, kind: "github-project" as const }]]
            : []);
        if (found.length > 0) byIssue[String(number)] = found;
      }
      read += page.issues.nodes.length;
      cursor = page.issues.pageInfo.hasNextPage ? page.issues.pageInfo.endCursor : null;
    } while (cursor && read < limit);
    return byIssue;
  }

  const projectReads = new Map<string, { at: number; found: Promise<IssueProjects> }>();

  /** The projects of the newest open issues, and of the recently closed ones that Done lists. A failure is returned, not thrown: the list works without them. */
  function projects(repo: string, limit: number): Promise<IssueProjects> {
    const last = projectReads.get(repo);
    if (last && Date.now() - last.at < PROJECTS_REFRESH_MS) return last.found;
    const found = Promise.all([readProjects(repo, limit, "OPEN"), readProjects(repo, DONE_LIMIT, "CLOSED")]).then(
      ([open, closed]) => ({ ...closed, ...open }),
    ).then(
      (byIssue) => ({ byIssue, error: null }),
      (error) => ({ byIssue: {}, error: projectsError(error) }),
    );
    projectReads.set(repo, { at: Date.now(), found });
    return found;
  }

  /** The next read of the projects asks GitHub again. */
  const refresh = (repo: string): void => {
    projectReads.delete(repo);
  };

  async function close(repo: string, id: string, reason: "completed" | "not planned" = "completed"): Promise<void> {
    await run(["issue", "close", id, "--repo", repo, "--reason", reason]);
    reads.invalidate(repo);
  }

  /** Creates an issue in the stage, or in none, which leaves it off the board. */
  async function create(repo: string, title: string, body: string, stage: OpenStage | null): Promise<string> {
    if (stage) await ensureLabels(repo);
    const out = await run([
      "issue", "create", "--repo", repo, `--title=${title}`, `--body=${body}`,
      ...(stage ? ["--label", stageLabel(stage)] : []),
    ]);
    const match = /\/issues\/(\d+)\s*$/.exec(out.trim());
    if (!match) throw new Error(`GitHub: could not read the new issue number from "${out.trim()}"`);
    reads.invalidate(repo);
    return match[1]!;
  }

  /** Gives the issue this label of Thruline's in place of any other. */
  async function relabel(repo: string, id: string, wanted: string): Promise<void> {
    await ensureLabels(repo);
    const current = (await load(repo, id)).labels;
    const stale = current.filter((label) => label.startsWith(LABEL_PREFIX) && label !== wanted);
    await run([
      "issue", "edit", id, "--repo", repo, "--add-label", wanted,
      ...stale.flatMap((label) => ["--remove-label", label]),
    ]);
    reads.invalidate(repo);
  }

  /** Gives the issue this size label in place of any other. */
  async function setSize(repo: string, id: string, size: Size): Promise<void> {
    await ensureSizeLabels(repo);
    const wanted = sizeLabel(size);
    const stale = (await load(repo, id)).labels
      .filter((label) => isSizeLabel(label) && label.toLowerCase() !== wanted.toLowerCase());
    await run([
      "issue", "edit", id, "--repo", repo, "--add-label", wanted,
      ...stale.flatMap((label) => ["--remove-label", label]),
    ]);
    reads.invalidate(repo);
  }

  const setStage = (repo: string, id: string, stage: OpenStage) => relabel(repo, id, stageLabel(stage));
  const setAside = (repo: string, id: string) => relabel(repo, id, ASIDE_LABEL);

  async function comment(repo: string, id: string, body: string): Promise<void> {
    await run(["issue", "comment", id, "--repo", repo, `--body=${body}`]);
    reads.invalidate(repo);
  }

  /** The description as GitHub has it now. */
  async function body(repo: string, id: string): Promise<string> {
    const out = await run(["issue", "view", id, "--repo", repo, "--json", "body"]);
    return (JSON.parse(out) as { body: string }).body;
  }

  async function clarify(repo: string, id: string, clarification: Clarification): Promise<void> {
    const changed = withClarification(await body(repo, id), clarification);
    if (changed === null) return;
    await run(["issue", "edit", id, "--repo", repo, `--body=${changed}`]);
    reads.invalidate(repo);
  }

  /** When the issue was labelled, closed and reopened. REST only: GitHub keeps this for closed issues too. */
  async function history(repo: string, id: string): Promise<HistoryEvent[]> {
    const found: HistoryEvent[] = [];
    for (let page = 1; ; page++) {
      const out = await run(["api", `repos/${repo}/issues/${id}/events?per_page=${REST_PAGE}&page=${page}`]);
      const raw = JSON.parse(out) as Array<{ event: string; created_at: string; label?: { name: string } }>;
      for (const { event, created_at, label } of raw) {
        const at = Date.parse(created_at);
        if (event === "closed" || event === "reopened") found.push({ kind: event, at });
        else if ((event === "labeled" || event === "unlabeled") && label?.name.startsWith(LABEL_PREFIX)) {
          found.push({
            kind: event === "labeled" ? "added" : "removed",
            stage: OPEN_STAGES.find((stage) => stageLabel(stage) === label.name) ?? null,
            at,
          });
        }
      }
      if (raw.length < REST_PAGE) return found;
    }
  }

  return { history, list, view, body, projects, refresh, create, setStage, setAside, setSize, comment, clarify, close, blocked: blockedOf, assigned };
}
