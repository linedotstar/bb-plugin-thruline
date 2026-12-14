// What each issue has cost, as the Burn plugin reports it. Burn is optional and
// reached only over its RPC, so only the fields read here are declared.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { LinkRole } from "./board";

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

/**
 * The cost of each issue that has one, counting the threads linked to it or to its
 * sub-issues with everything below them. Fails when Burn or the listing does.
 */
export async function issueCosts(
  issues: Array<{ id: string; subIssueIds: string[] }>,
  linked: LinkedThread[],
  sdk: BbPluginApi["sdk"],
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
      spent.set(threadId, { total: familyCost ?? cost ?? 0, estimated });
    }
  }
  if (![...spent.values()].some(({ total }) => total > 0)) return [];

  const below = new Map<string, string[]>();
  for (const answer of await Promise.all(batches(threadIds).map((ids) => sdk.threads.experimental_listDescendants({
    threadIds: ids, includeArchived: true, includeHidden: true,
  })))) {
    for (const { threadId, descendantIds } of answer.threads) below.set(threadId, descendantIds);
  }

  return units.flatMap(({ id, threads }) => {
    // A thread below another of this issue is already in that one's family cost.
    const counted = new Set(
      threads.flatMap(({ threadId }) => (below.get(threadId) ?? []).filter((other) => other !== threadId)),
    );
    const byRole = new Map<CostRole, number>();
    let estimated = false;
    for (const thread of threads) {
      const cost = spent.get(thread.threadId);
      if (!cost || counted.has(thread.threadId)) continue;
      byRole.set(thread.role, (byRole.get(thread.role) ?? 0) + cost.total);
      estimated ||= cost.estimated;
    }
    const roles = COST_ROLES.flatMap((role) => {
      const total = byRole.get(role) ?? 0;
      return total > 0 ? [{ role, total }] : [];
    });
    const total = roles.reduce((sum, role) => sum + role.total, 0);
    return total > 0 ? [{ id, total, estimated, roles }] : [];
  });
}
