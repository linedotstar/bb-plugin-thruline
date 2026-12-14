// A disposable local copy of what GitHub says, in two layers: REST responses in
// the plugin database, revalidated on every read, and a snapshot of each
// repository in memory. GitHub stays authoritative and all writes go to it.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { githubCodeHost, PullRequest } from "./codehost";
import type { RunGh } from "./gh";
import type { githubTracker, IssueData, IssueProjects } from "./tracker";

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
}

export function createStore(
  tracker: Pick<ReturnType<typeof githubTracker>, "list" | "projects" | "refresh">,
  codeHost: Pick<ReturnType<typeof githubCodeHost>, "pullRequests" | "refresh">,
) {
  const repositories = new Map<string, Repository>();

  function of(repo: string): Repository {
    let found = repositories.get(repo);
    if (!found) {
      found = {
        snapshot: null, version: 0, syncedAt: 0, error: null, failures: 0, triedAt: 0,
        writes: 0, included: 0, viewedAt: -Infinity, running: null,
      };
      repositories.set(repo, found);
    }
    return found;
  }

  async function build(repo: string, entry: Repository): Promise<void> {
    for (;;) {
      const writes = entry.writes;
      let snapshot: Snapshot | null = null;
      let failure: unknown;
      try {
        const [open, closed, pullRequests, projects] = await Promise.all([
          tracker.list(repo, "open", OPEN_LIMIT),
          tracker.list(repo, "closed", 30),
          codeHost.pullRequests(repo),
          tracker.projects(repo, OPEN_LIMIT),
        ]);
        snapshot = { open, closed, pullRequests, projects };
      } catch (error) {
        failure = error;
      }
      // Written to while this was reading, so it may show what was there before.
      if (entry.writes !== writes) continue;
      entry.triedAt = Date.now();
      if (!snapshot) {
        entry.failures++;
        entry.error = (failure instanceof Error ? failure.message : String(failure)).split("\n")[0]!.slice(0, 200);
        return;
      }
      const serial = ({ open, closed, pullRequests, projects }: Snapshot) =>
        JSON.stringify([open, closed, [...pullRequests], projects]);
      if (!entry.snapshot || serial(entry.snapshot) !== serial(snapshot)) entry.version++;
      Object.assign(entry, { snapshot, syncedAt: entry.triedAt, included: writes, error: null, failures: 0 });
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
      tracker.refresh(repo);
      // One already running may have read before the user asked.
      await entry.running;
    }
    if (refresh || !entry.snapshot || entry.included !== entry.writes) await sync(repo);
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

  return { sync, current, read, outdate, viewedRecently, due, state };
}
