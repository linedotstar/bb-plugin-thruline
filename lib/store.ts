// A disposable local copy of what GitHub says, in two layers: REST responses in
// the plugin database, revalidated on every read, and a snapshot of each
// repository in memory. GitHub stays authoritative and all writes go to it.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { pullRequestSchema, type githubCodeHost, type PullRequest } from "./codehost";
import type { RunGh } from "./gh";
import { DONE_LIMIT, issueDataSchema, issueProjectsSchema, type IssueData, type IssueProjects, type OwnedTracker } from "./tracker";

export const POLL_MS = 15_000;
export const MAX_POLL_MS = 5 * 60_000;
/** How long a repository stays polled after its board was read. */
export const VIEWED_MS = 2 * 60_000;
export const OPEN_LIMIT = 200;

const STATUS = /^HTTP\/[\d.]+ (\d+)/;
const HEADERS_END = /\r?\n\r?\n/;
const ETAG = /^etag:[ \t]*(.*?)\r?$/im;

/**
 * Makes every REST read conditional. GitHub answers an unchanged one with 304,
 * which does not count against the rate limit, and the stored body is used.
 * Only the real `gh` answers these arguments.
 */
export function conditionalReads(run: RunGh, db: ReturnType<BbPluginApi["storage"]["database"]>): RunGh {
  return async (args) => {
    const [area, path] = args;
    if (args.length !== 2 || area !== "api" || !path!.startsWith("repos/")) return run(args);
    const stored = db.prepare("SELECT etag, body FROM responses WHERE path = ?").get(path) as
      | { etag: string; body: string }
      | undefined;
    let out: string;
    try {
      out = await run(["api", "-i", path!, ...(stored ? ["-H", `If-None-Match: ${stored.etag}`] : [])]);
    } catch (error) {
      // `gh` exits with an error on a 304.
      const status = STATUS.exec((error as { stdout?: string }).stdout ?? "")?.[1];
      if (stored && status === "304") return stored.body;
      throw error;
    }
    const end = HEADERS_END.exec(out);
    if (!end) throw new Error(`GitHub: could not read the response to ${path}`);
    const body = out.slice(end.index + end[0].length);
    const etag = ETAG.exec(out.slice(0, end.index))?.[1];
    if (etag) db.prepare("INSERT OR REPLACE INTO responses (path, etag, body) VALUES (?, ?, ?)").run(path, etag, body);
    else db.prepare("DELETE FROM responses WHERE path = ?").run(path);
    return body;
  };
}

/** The last snapshot of each repository, so that a restart does not start from nothing. */
export const SNAPSHOTS_MIGRATION =
  "CREATE TABLE snapshots (repo TEXT PRIMARY KEY, body TEXT NOT NULL, synced_at INTEGER NOT NULL)";
/**
 * Snapshots keyed by source rather than by repository: `<tracker>:<repo>` for now, which account
 * level sources replace. Added at the end of the migrations; `snapshots` stays, unused.
 */
export const SOURCE_SNAPSHOTS_MIGRATION =
  "CREATE TABLE source_snapshots (source TEXT PRIMARY KEY, body TEXT NOT NULL, synced_at INTEGER NOT NULL)";
/** The source a repository's issues are read from. */
export const sourceKey = (kind: string, repo: string): string => `${kind}:${repo.toLowerCase()}`;
/** How long a stored snapshot is kept without its repository being read. */
export const KEPT_MS = 30 * 24 * 60 * 60_000;

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** The IDs of these issues and of their sub-issues, which are the units pull requests are built for. */
export const unitIds = (issues: IssueData[]): string[] =>
  issues.flatMap((issue) => [issue.id, ...issue.subIssues.filter((sub) => sub.local).map((sub) => sub.id)]);

export interface Snapshot {
  open: IssueData[];
  closed: IssueData[];
  pullRequests: Map<string, PullRequest>;
  projects: IssueProjects;
}

interface Repository {
  snapshot: Snapshot | null;
  /** Goes up each time the snapshot changes. */
  version: number;
  /** When the snapshot was last read from GitHub. */
  syncedAt: number;
  /** Why the last sync failed, or null. */
  error: string | null;
  failures: number;
  triedAt: number;
  /** Thruline's writes to the repository, and how many the snapshot includes. */
  writes: number;
  included: number;
  viewedAt: number;
  running: Promise<void> | null;
  /** Loaded from the database and not yet read from GitHub in this run. */
  stored: boolean;
}

const serial = ({ open, closed, pullRequests, projects }: Snapshot) =>
  JSON.stringify([open, closed, [...pullRequests], projects]);

/** Goes up whenever the types of a snapshot change, so that rows saved under others are not loaded. */
export const SNAPSHOT_VERSION = 2;

const storedSchema = z.object({
  version: z.literal(SNAPSHOT_VERSION),
  open: z.array(issueDataSchema),
  closed: z.array(issueDataSchema),
  pullRequests: z.array(z.tuple([z.string(), pullRequestSchema])),
  projects: issueProjectsSchema,
});

const stored = ({ open, closed, pullRequests, projects }: Snapshot) =>
  JSON.stringify({ version: SNAPSHOT_VERSION, open, closed, pullRequests: [...pullRequests], projects });

/** The stored snapshot, or null when it is missing, of another version or not of the right shape. */
function parse(body: string): Snapshot | null {
  try {
    const found = storedSchema.safeParse(JSON.parse(body));
    if (!found.success) return null;
    const { open, closed, pullRequests, projects } = found.data;
    return { open, closed, pullRequests: new Map(pullRequests), projects };
  } catch {
    return null;
  }
}

export function createStore(
  trackerFor: (repo: string) => Pick<OwnedTracker, "list" | "projects" | "refresh">,
  codeHost: Pick<ReturnType<typeof githubCodeHost>, "pullRequests" | "refresh">,
  db: Database,
  sourceOf: (repo: string) => string = (repo) => sourceKey("github", repo),
  allSources: (repo: string) => string[] = (repo) => [sourceOf(repo)],
) {
  // Keyed by source: what the poller loops over.
  const repositories = new Map<string, Repository>();

  /** Starts the repository from its stored snapshot, if there is a usable one. */
  function load(source: string, entry: Repository): void {
    try {
      const row = db.prepare("SELECT body, synced_at AS syncedAt FROM source_snapshots WHERE source = ?").get(source) as
        | { body: string; syncedAt: number }
        | undefined;
      if (!row) return;
      const snapshot = parse(row.body);
      if (!snapshot) {
        db.prepare("DELETE FROM source_snapshots WHERE source = ?").run(source);
        return;
      }
      Object.assign(entry, { snapshot, syncedAt: row.syncedAt, stored: true });
      // Read now, so it is kept.
      db.prepare("UPDATE source_snapshots SET synced_at = ? WHERE source = ?").run(Date.now(), source);
    } catch {
      // The database is only a starting point.
    }
  }

  function save(source: string, snapshot: Snapshot): void {
    try {
      const now = Date.now();
      db.prepare("INSERT OR REPLACE INTO source_snapshots (source, body, synced_at) VALUES (?, ?, ?)")
        .run(source, stored(snapshot), now);
      db.prepare("DELETE FROM source_snapshots WHERE synced_at < ? AND source != ?").run(now - KEPT_MS, source);
    } catch {
      // Not keeping it costs only the next start.
    }
  }

  function of(repo: string): Repository {
    const source = sourceOf(repo);
    let found = repositories.get(source);
    if (!found) {
      found = {
        snapshot: null, version: 0, syncedAt: 0, error: null, failures: 0, triedAt: 0,
        writes: 0, included: 0, viewedAt: -Infinity, running: null, stored: false,
      };
      load(source, found);
      repositories.set(source, found);
    }
    return found;
  }

  async function build(repo: string, entry: Repository): Promise<void> {
    for (;;) {
      const writes = entry.writes;
      let snapshot: Snapshot | null = null;
      let failure: unknown;
      try {
        // The pull requests are looked up from the issues, so these are read first.
        const [open, closed, projects] = await Promise.all([
          trackerFor(repo).list(repo, "open", OPEN_LIMIT),
          trackerFor(repo).list(repo, "closed", DONE_LIMIT),
          trackerFor(repo).projects(repo, OPEN_LIMIT),
        ]);
        const pullRequests = await codeHost.pullRequests(repo, unitIds([...open, ...closed]));
        snapshot = { open, closed, pullRequests, projects };
      } catch (error) {
        failure = error;
      }
      // Forgotten while this was reading: it belongs to a tracker the repository no longer uses.
      if (repositories.get(sourceOf(repo)) !== entry) return;
      // Written to while this was reading, so it may show what was there before.
      if (entry.writes !== writes) continue;
      entry.triedAt = Date.now();
      if (!snapshot) {
        entry.failures++;
        entry.error = (failure instanceof Error ? failure.message : String(failure)).split("\n")[0]!.slice(0, 200);
        return;
      }
      if (!entry.snapshot || serial(entry.snapshot) !== serial(snapshot)) {
        entry.version++;
        save(sourceOf(repo), snapshot);
      }
      Object.assign(entry, {
        snapshot, syncedAt: entry.triedAt, included: writes, error: null, failures: 0, stored: false,
      });
      return;
    }
  }

  /** Reads the repository into its snapshot. A failure is recorded, not thrown. */
  function sync(repo: string): Promise<void> {
    const entry = of(repo);
    entry.running ??= build(repo, entry).finally(() => {
      entry.running = null;
    });
    return entry.running;
  }

  /** The repository as GitHub has it now, for the background check. */
  async function current(repo: string): Promise<Snapshot> {
    await sync(repo);
    const { snapshot, error } = of(repo);
    if (error !== null) throw new Error(error);
    return snapshot!;
  }

  /**
   * What the board shows: the snapshot as it is, unless there is none, Thruline
   * has written since or the user asked. After a failed sync, the last one.
   */
  async function read(repo: string, refresh: boolean) {
    const entry = of(repo);
    entry.viewedAt = Date.now();
    if (refresh) {
      codeHost.refresh(repo);
      trackerFor(repo).refresh(repo);
      // One already running may have read before the user asked.
      await entry.running;
    }
    if (refresh || !entry.snapshot || entry.included !== entry.writes) await sync(repo);
    else if (entry.stored) {
      // Shown at once; the poller raises `changed` if GitHub says otherwise.
      entry.stored = false;
      void sync(repo);
    }
    const { snapshot, syncedAt, error } = entry;
    if (!snapshot) throw new Error(error!);
    return { ...snapshot, syncedAt, error };
  }

  /** After a write, the board must not show the snapshot from before it. */
  function outdate(repo: string): void {
    of(repo).writes++;
  }

  const viewedRecently = (repo: string): boolean => Date.now() - of(repo).viewedAt < VIEWED_MS;

  /** Repeated failures, rate limits included, double the wait. */
  function due(repo: string): boolean {
    const { failures, triedAt } = of(repo);
    return failures === 0 || Date.now() - triedAt >= Math.min(POLL_MS * 2 ** failures, MAX_POLL_MS);
  }

  /** What has changed about the repository since it was last looked at. */
  const state = (repo: string) => {
    const { version, error } = of(repo);
    return { version, failed: error !== null };
  };

  /** Drops what is known of the repository, so that nothing of another tracker's issues is shown. */
  function forget(repo: string): void {
    for (const source of allSources(repo)) {
      repositories.delete(source);
      try {
        db.prepare("DELETE FROM source_snapshots WHERE source = ?").run(source);
      } catch {
        // The database is only a starting point.
      }
    }
    try {
      db.prepare("DELETE FROM snapshots WHERE repo = ?").run(repo);
    } catch {
      // The database is only a starting point.
    }
  }

  return { sync, current, read, outdate, viewedRecently, due, state, forget };
}
