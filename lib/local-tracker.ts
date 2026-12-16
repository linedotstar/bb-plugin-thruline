// The tracker of local items: work that has no ticket. A local item keeps its own title, body,
// size and comments in Thruline, so this reads and writes them there. Its mirror is a no-op: there
// is nowhere to write a stage to.
import type { createLineItems, LineItem } from "./line-items";
import { withClarification, type Tracker, type TrackedIssue } from "./tracker";

type Items = ReturnType<typeof createLineItems>;

export function localTracker(items: Items): Tracker {
  const iso = (at: number) => new Date(at).toISOString();

  /** The item of the key. Nothing here is done for an issue of a tracker. */
  function local(repo: string, id: string): LineItem {
    const item = items.byRef({ repo, id });
    if (item?.source !== "local") throw new Error(`${id} is not a local item of ${repo}.`);
    return item;
  }

  function tracked(item: LineItem): TrackedIssue {
    return {
      id: item.key!.id,
      title: item.title ?? "",
      url: "",
      author: "local",
      createdAt: iso(item.createdAt),
      closedAt: item.closedAt === null ? null : iso(item.closedAt),
      open: item.closedAt === null,
      closeReason: item.closeReason === null ? null : item.closeReason === "completed" ? "completed" : "not_planned",
      parent: null,
      waitsOn: [],
      subIssues: [],
      size: item.size,
      seed: { stage: item.stage, onBoard: item.stage !== null || item.aside || item.abandoned, aside: item.aside, abandoned: item.abandoned },
    };
  }

  return {
    history: async () => [],
    list: async (repo, state, limit) =>
      items.locals(repo).filter((item) => (item.closedAt === null) === (state === "open")).slice(0, limit).map(tracked),
    view: async (repo, id) => tracked(local(repo, id)),
    body: async (repo, id) => local(repo, id).body ?? "",
    projects: async () => ({ byIssue: {}, error: null }),
    refresh: () => {},
    async create(repo, title, body, stage) {
      const item = items.createLocal(repo, title, body);
      if (stage !== "talking") items.setStage(item.id, stage);
      return item.key!.id;
    },
    setStage: async () => {},
    setAside: async () => {},
    async setSize(repo, id, size) { items.setSize(local(repo, id).id, size); },
    async comment(repo, id, body) { items.addComment(local(repo, id).id, body); },
    async clarify(repo, id, clarification) {
      const item = local(repo, id);
      const changed = withClarification(item.body ?? "", clarification);
      if (changed !== null) items.setBody(item.id, changed);
    },
    async close(repo, id, reason = "completed") { items.closeLocal(local(repo, id).id, reason); },
    blocked: () => null,
  };
}
