// Publishing a local item to the repository's tracker, one way: the issue is made first, and only
// then is the item moved onto it. The tracker's issue id is written down before anything else moves,
// so a failed move is retried onto the same issue and never makes a second.
import { OPEN_STAGES, type OpenStage } from "./board";
import type { LineItemSource, createLineItems } from "./line-items";
import type { Tracker } from "./tracker";

export interface PublishDeps {
  items: ReturnType<typeof createLineItems>;
  /** The repository's own tracker, which is the one a published item goes to. */
  tracker: Tracker;
  kind: Exclude<LineItemSource, "local">;
  log: { warn(message: string): void };
  /** The repository's snapshot shows something else now. */
  outdate?(repo: string): void;
}

/** Returns the id of the issue the item now is. */
export async function publish({ items, tracker, kind, log, outdate }: PublishDeps, repo: string, id: string): Promise<string> {
  const item = items.byRef({ repo, id });
  if (item?.source !== "local") throw new Error(`${id} is not a local item of ${repo}.`);
  if (item.closedAt !== null) throw new Error(`${id} is closed.`);
  const size = item.size;
  const comments = items.comments(item.id);
  const stage: OpenStage | null = OPEN_STAGES.find((open) => open === item.stage) ?? null;

  let issueId = item.publishedId;
  if (issueId === null) {
    issueId = await tracker.create(repo, item.title ?? "", item.body ?? "", item.aside || item.abandoned ? null : stage);
    items.recordPublished(item.id, issueId);
  }
  items.relink(item.id, kind, issueId);
  outdate?.(repo);

  // What the tracker has no field for in the first write. The item is Thruline's now, so a failure is only said.
  const mirror = async (what: string, write: () => Promise<void>) => {
    try {
      await write();
    } catch (error) {
      log.warn(`${repo}: ${what} of ${id} not written to ${issueId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (size !== null) await mirror("size", () => tracker.setSize(repo, issueId, size));
  if (item.aside) await mirror("aside", () => tracker.setAside(repo, issueId));
  for (const comment of comments) await mirror("comment", () => tracker.comment(repo, issueId, comment.body));
  outdate?.(repo);
  return issueId;
}
