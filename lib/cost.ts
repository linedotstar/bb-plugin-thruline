// What each issue has cost, as the Burn plugin reports it. Burn is optional and
// reached only over its RPC, so only the fields read here are declared.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { LinkRole } from "./board";
import { mapLimited } from "./gh";

/** Both Burn and the descendant listing take at most this many threads a call. */
const BATCH = 200;
/** The order roles are named in. */
export const COST_ROLES = ["lead", "design", "build", "review"] as const satisfies ReadonlyArray<LinkRole | "lead">;
export type CostRole = (typeof COST_ROLES)[number];

export interface IssueCost {
  id: string;
  total: number;
  /** Some of the total is a list-price estimate. */
  estimated: boolean;
  /** The roles that cost something, in the order of COST_ROLES. */
  roles: Array<{ role: CostRole; total: number }>;
}

/** A row of Thruline's `threads` table that is linked to an issue of the board's repository. */
export interface LinkedThread {
  threadId: string;
  issue: string;
  role: CostRole;
}

const burnCosts = z.object({
  threads: z.array(z.object({
    threadId: z.string(),
    cost: z.number().nullable(),
    // The thread and all its descendants.
    familyCost: z.number().nullable(),
    estimated: z.boolean(),
  })),
});

const batches = <T>(items: T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / BATCH) }, (_, i) => items.slice(i * BATCH, (i + 1) * BATCH));

/** Every thread below each of these, archived and hidden ones included. */
async function descendantsOf(threadIds: string[], sdk: BbPluginApi["sdk"]): Promise<Map<string, string[]>> {
  const below = new Map<string, string[]>();
  for (const answer of await Promise.all(batches(threadIds).map((ids) => sdk.threads.experimental_listDescendants({
    threadIds: ids, includeArchived: true, includeHidden: true,
  })))) {
    for (const { threadId, descendantIds } of answer.threads) below.set(threadId, descendantIds);
  }
  return below;
}

/**
 * The cost of each issue that has one, counting the threads linked to it or to its
 * sub-issues with everything below them. Fails when Burn or the listing does.
 * An issue with nothing spent is left out, unless `free` asks for those Burn
 * reports as costing nothing: only one it has no figure for is left out then.
 */
export async function issueCosts(
  issues: Array<{ id: string; subIssueIds: string[] }>,
  linked: LinkedThread[],
  sdk: BbPluginApi["sdk"],
  { free = false } = {},
): Promise<IssueCost[]> {
  const byIssue = new Map<string, LinkedThread[]>();
  for (const thread of linked) byIssue.set(thread.issue, [...(byIssue.get(thread.issue) ?? []), thread]);
  const units = issues.map(({ id, subIssueIds }) => ({
    id,
    threads: [id, ...subIssueIds].flatMap((issue) => byIssue.get(issue) ?? []),
  }));
  const threadIds = [...new Set(units.flatMap((unit) => unit.threads.map((thread) => thread.threadId)))];

  // Burn first: without it, nothing else is worth asking.
  const spent = new Map<string, { total: number; estimated: boolean }>();
  for (const answer of await Promise.all(batches(threadIds).map((ids) => sdk.plugins.callRpc({
    pluginId: "burn", method: "costs", input: { threadIds: ids }, outputSchema: burnCosts,
  })))) {
    for (const { threadId, cost, familyCost, estimated } of answer.threads) {
      const total = familyCost ?? cost;
      if (total !== null) spent.set(threadId, { total, estimated });
    }
  }
  if (!free && ![...spent.values()].some(({ total }) => total > 0)) return [];

  const below = await descendantsOf(threadIds, sdk);

  return units.flatMap(({ id, threads }) => {
    // A thread below another of this issue is already in that one's family cost.
    const counted = new Set(
      threads.flatMap(({ threadId }) => (below.get(threadId) ?? []).filter((other) => other !== threadId)),
    );
    const byRole = new Map<CostRole, number>();
    let estimated = false;
    let reported = false;
    for (const thread of threads) {
      const cost = spent.get(thread.threadId);
      if (!cost || counted.has(thread.threadId)) continue;
      reported = true;
      byRole.set(thread.role, (byRole.get(thread.role) ?? 0) + cost.total);
      estimated ||= cost.estimated;
    }
    const roles = COST_ROLES.flatMap((role) => {
      const total = byRole.get(role) ?? 0;
      return total > 0 ? [{ role, total }] : [];
    });
    const total = roles.reduce((sum, role) => sum + role.total, 0);
    return total > 0 || (free && reported) ? [{ id, total, estimated, roles }] : [];
  });
}

// Only what is read of `usage`, which is one thread's own, without its descendants.
const burnUsage = z.object({
  report: z.object({
    running: z.boolean().optional(),
    tokens: z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() }),
    byModel: z.array(z.object({ key: z.string(), cost: z.number() })),
  }).nullable(),
});
type Usage = NonNullable<z.infer<typeof burnUsage>["report"]>;
/** What was read of threads that will spend no more, by a key of the caller's. */
export type UsageCache = Map<string, Usage>;

export interface RoleTokens {
  role: CostRole;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The one with the most cost; null when nothing names one. */
  model: string | null;
  /** The issues these figures are from. */
  issues: string[];
}

export interface Tokens {
  /** In the order of COST_ROLES, those with figures. */
  roles: RoleTokens[];
  /** Threads asked about, and those Burn had nothing for. */
  threads: number;
  unread: number;
}

/**
 * The tokens of the threads linked to these issues or their sub-issues, and of all
 * below them, by the role of the linked thread. `done` is when the issue was
 * completed: what is read of a thread then is kept in `cache`.
 */
export async function issueTokens(
  issues: Array<{ id: string; subIssueIds: string[]; done: string }>,
  linked: LinkedThread[],
  sdk: BbPluginApi["sdk"],
  cache: UsageCache,
): Promise<Tokens> {
  const issueOf = new Map(issues.flatMap((issue) => [issue.id, ...issue.subIssueIds].map((id) => [id, issue] as const)));
  const own = linked.filter((thread) => issueOf.has(thread.issue));
  const below = await descendantsOf(own.map((thread) => thread.threadId), sdk);

  const roles = new Map(linked.map((thread) => [thread.threadId, thread.role]));
  const found = new Map(own.map(({ threadId, issue, role }) => [threadId, { role, issue: issueOf.get(issue)! }]));
  // The smallest family first, so a thread takes the role of its nearest linked ancestor.
  const bySize = [...own].sort((a, b) => (below.get(a.threadId)?.length ?? 0) - (below.get(b.threadId)?.length ?? 0));
  for (const { threadId, issue, role } of bySize) {
    for (const child of below.get(threadId) ?? []) {
      if (!found.has(child)) found.set(child, { role: roles.get(child) ?? role, issue: issueOf.get(issue)! });
    }
  }

  const read = await mapLimited([...found], async ([threadId, { role, issue }]) => {
    const key = `${threadId}:${issue.done}`;
    let usage = cache.get(key) ?? null;
    if (!usage) {
      try {
        usage = (await sdk.plugins.callRpc({
          pluginId: "burn", method: "usage", input: { threadId }, outputSchema: burnUsage,
        })).report;
      } catch {
        // Counted as having no figures: one thread must not lose the rest.
      }
      if (usage && !usage.running) cache.set(key, usage);
    }
    return { role, issue: issue.id, usage };
  });

  return {
    roles: COST_ROLES.flatMap((role) => {
      const rows = read.flatMap((row) => row.role === role && row.usage ? [{ issue: row.issue, usage: row.usage }] : []);
      if (rows.length === 0) return [];
      const sum = (key: keyof Usage["tokens"]) => rows.reduce((total, row) => total + row.usage.tokens[key], 0);
      const models = new Map<string, number>();
      for (const { key, cost } of rows.flatMap((row) => row.usage.byModel)) models.set(key, (models.get(key) ?? 0) + cost);
      return [{
        role,
        input: sum("input"),
        output: sum("output"),
        cacheRead: sum("cacheRead"),
        cacheWrite: sum("cacheWrite"),
        model: [...models].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
        issues: [...new Set(rows.map((row) => row.issue))],
      }];
    }),
    threads: read.length,
    unread: read.filter((row) => !row.usage).length,
  };
}
