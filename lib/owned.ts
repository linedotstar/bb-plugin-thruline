// Where Thruline's ownership of an issue's state is enforced. A tracker says what
// an issue is: its title, body, sub-issues and what it waits on. Which stage it is
// in, and whether it is set aside or abandoned, is the LineItem's. This wraps the
// trackers so that every read overlays the item, and every write of that state
// goes to the item first and then to the tracker as a mirror that may fail.
import { trackerOfId } from "./dialect";
import type { createLineItems, LineItem } from "./line-items";
import type { IssueData, OwnedTracker, RawTrackerFor, Tracker, TrackedIssue, TrackerFor } from "./tracker";

type Items = ReturnType<typeof createLineItems>;

export interface OwnedDeps {
  trackerFor: RawTrackerFor;
  /** The tracker of local items. */
  local: Tracker;
  items: Items;
  /** The trackers by kind, for creating in the one a source names. `trackerFor` is by issue. */
  kinds?: Partial<Record<"github" | "jira", Tracker>>;
  log: { warn(message: string): void };
  /** A write changed what a repository's snapshot shows, whether or not the tracker took it. */
  outdate?(repo: string): void;
}

/** The issue as Thruline has it: the tracker's, with the stage of its item. */
export function overlay(issue: TrackedIssue, item: LineItem | null): IssueData {
  const rest: Partial<TrackedIssue> = { ...issue };
  delete rest.seed;
  const aside = item !== null && item.aside && !item.abandoned;
  const abandoned = item !== null && item.abandoned;
  const stage = item === null || aside || abandoned ? null : item.stage;
  return { ...(rest as Omit<TrackedIssue, "seed">), stage, aside, abandoned, onBoard: stage !== null || aside || abandoned };
}

export function ownedTrackers({ trackerFor, local, items, kinds, log, outdate }: OwnedDeps): TrackerFor {
  const owned = new Map<Tracker, OwnedTracker>();

  function wrap(repoTracker: Tracker): OwnedTracker {
    /** Where an issue is kept: its item's source says, whatever the repository's tracker is. A local item never reaches a tracker. */
    const keeper = (repo: string, id: string): Tracker => (items.byRef({ repo, id })?.source === "local" ? local : repoTracker);
    // What is read or written for one issue goes to its keeper; the rest is the repository's tracker's.
    const inner: Tracker = {
      ...repoTracker,
      history: (repo, id) => keeper(repo, id).history(repo, id),
      view: (repo, id) => keeper(repo, id).view(repo, id),
      body: (repo, id) => keeper(repo, id).body(repo, id),
      setStage: (repo, id, stage) => keeper(repo, id).setStage(repo, id, stage),
      setAside: (repo, id) => keeper(repo, id).setAside(repo, id),
      close: (repo, id, reason) => keeper(repo, id).close(repo, id, reason),
      async setSize(repo, id, size) {
        const kept = keeper(repo, id);
        await kept.setSize(repo, id, size);
        if (kept === local) outdate?.(repo);
      },
      async comment(repo, id, body) {
        const kept = keeper(repo, id);
        await kept.comment(repo, id, body);
        if (kept === local) outdate?.(repo);
      },
      async clarify(repo, id, clarification) {
        const kept = keeper(repo, id);
        await kept.clarify(repo, id, clarification);
        if (kept === local) outdate?.(repo);
      },
      list: async (repo, state, limit) => [...(await repoTracker.list(repo, state, limit)), ...(await local.list(repo, state, limit))],
    };

    /**
     * The item of an issue, taken from the tracker's labels or status the first time it is seen
     * on the board. An issue that is not on the board gets none.
     */
    function itemOf(repo: string, issue: TrackedIssue): LineItem | null {
      const found = items.byRef({ repo, id: issue.id });
      if (found?.seeded) return found;
      if (!issue.seed.onBoard) return found;
      return items.importIssue(trackerOfId(issue.id), repo, issue.id, issue.seed);
    }

    const own = (repo: string, issue: TrackedIssue): IssueData => overlay(issue, itemOf(repo, issue));

    /** Writes the tracker, which only mirrors: a failure is said, never raised. */
    async function mirror(repo: string, what: string, write: () => Promise<void>): Promise<string | null> {
      try {
        await write();
        return null;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        log.warn(`${repo}: ${what} not written to the tracker: ${reason}`);
        return reason;
      } finally {
        outdate?.(repo);
      }
    }

    const ensure = (repo: string, id: string) => items.ensure(trackerOfId(id), { repo, id });

    async function setStage(repo: string, id: string, stage: Parameters<Tracker["setStage"]>[2]): Promise<void> {
      items.setStage(ensure(repo, id).id, stage);
      outdate?.(repo);
      await mirror(repo, `#${id} stage ${stage}`, () => inner.setStage(repo, id, stage));
    }

    async function setAside(repo: string, id: string): Promise<void> {
      items.setAside(ensure(repo, id).id);
      outdate?.(repo);
      await mirror(repo, `#${id} set aside`, () => inner.setAside(repo, id));
    }

    async function mirrorClose(repo: string, id: string, reason?: "completed" | "not planned"): Promise<string | null> {
      return mirror(repo, `#${id} close`, () => inner.close(repo, id, reason));
    }

    async function close(repo: string, id: string, reason: "completed" | "not planned" = "completed"): Promise<void> {
      const item = items.byRef({ repo, id });
      // Only an issue on the board has a state to end. A sub-issue's closing is the tracker's.
      if (item) {
        if (reason === "not planned") {
          if (item.aside) items.abandon(item.id);
        } else if (item.stage !== null && !item.aside && !item.abandoned) {
          items.setStage(item.id, "done");
        }
        outdate?.(repo);
      }
      await mirrorClose(repo, id, reason);
    }

    async function create(
      repo: string, title: string, body: string, stage: Parameters<Tracker["create"]>[3], source?: "local" | "github" | "jira",
    ) {
      if (source === "local") {
        const id = await local.create(repo, title, body, stage);
        outdate?.(repo);
        return id;
      }
      const target = (source ? kinds?.[source] : undefined) ?? inner;
      const id = await target.create(repo, title, body, stage);
      if (stage !== null) items.importIssue(trackerOfId(id), repo, id, { stage, aside: false, abandoned: false });
      return id;
    }

    return {
      ...inner,
      list: async (repo, state, limit) => (await inner.list(repo, state, limit)).map((issue) => own(repo, issue)),
      view: async (repo, id) => own(repo, await inner.view(repo, id)),
      create, setStage, setAside, close, mirrorClose,
    };
  }

  return (repo) => {
    const raw = trackerFor(repo);
    let found = owned.get(raw);
    if (!found) owned.set(raw, (found = wrap(raw)));
    return found;
  };
}
