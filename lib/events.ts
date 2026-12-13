// What happens on a unit's pull request that its Build thread has to deal with:
// merge conflicts and failing checks, each once per head commit. The table
// records what was sent; lib/flow.ts decides when it may be.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Check, PullRequest } from "./codehost";

/** Failing checks are sent for this many heads in a row; the next one needs the user. */
export const MAX_FAILING_HEADS = 2;

export type Trouble = { key: string } & ({ kind: "conflict" } | { kind: "checks"; failed: Check[] });

/** Every check on the head, once there are some and all have finished. */
const finishedChecks = (pr: PullRequest): Check[] =>
  pr.checkRuns?.every((check) => check.finished) ? pr.checkRuns : [];

export const checksPassed = (pr: PullRequest): boolean => {
  const checks = finishedChecks(pr);
  return checks.length > 0 && !checks.some((check) => check.failed);
};

/** What is wrong with the pull request at its head, each under the key it is sent once by. */
export function troubles(pr: PullRequest): Trouble[] {
  const failed = finishedChecks(pr).filter((check) => check.failed);
  return [
    ...(pr.mergeable === "conflicting" ? [{ kind: "conflict" as const, key: `conflict:${pr.head}` }] : []),
    ...(failed.length > 0 ? [{ kind: "checks" as const, key: `checks:${pr.head}`, failed }] : []),
  ];
}

export function createEvents(db: ReturnType<BbPluginApi["storage"]["database"]>) {
  const row = (repo: string, id: string, key: string) =>
    db.prepare("SELECT delivered_at FROM events WHERE repo = ? AND issue = ? AND key = ?").get(repo, id, key) as
      | { delivered_at: number | null }
      | undefined;

  const unrecorded = (repo: string, id: string, pr: PullRequest): Trouble[] =>
    troubles(pr).filter((trouble) => !row(repo, id, trouble.key));

  /** How many heads in a row have had failing checks. */
  const failingHeads = (repo: string, id: string): number =>
    (db.prepare("SELECT COUNT(*) AS n FROM events WHERE repo = ? AND issue = ? AND counted = 1").get(repo, id) as {
      n: number;
    }).n;

  /** `delivered` is false for a failing head that is left to the user. */
  function record(repo: string, id: string, { kind, key }: Trouble, delivered: boolean): void {
    db.prepare("INSERT INTO events (repo, issue, key, delivered_at, counted) VALUES (?, ?, ?, ?, ?)").run(
      repo, id, key, delivered ? Date.now() : null, kind === "checks" ? 1 : 0,
    );
  }

  /** The checks passed or the work was approved again: the count restarts and what was held back can be sent. */
  function reset(repo: string, id: string): void {
    db.prepare("DELETE FROM events WHERE repo = ? AND issue = ? AND delivered_at IS NULL").run(repo, id);
    db.prepare("UPDATE events SET counted = 0 WHERE repo = ? AND issue = ?").run(repo, id);
  }

  /** Why what was sent about this head needs the user, or null. */
  function blocker(
    repo: string,
    id: string,
    pr: PullRequest,
    builder: { state: string } | undefined,
    stalled: (since: number) => boolean,
  ): string | null {
    const sent = troubles(pr).flatMap(({ kind, key }) => {
      const at = row(repo, id, key)?.delivered_at;
      return at == null ? [] : [{ kind, at }];
    });
    if (sent.length === 0) return null;
    if (!builder) return "Build thread is gone";
    if (builder.state === "failed") return "Build thread failed";
    if (!stalled(Math.max(...sent.map(({ at }) => at)))) return null;
    return sent.some(({ kind }) => kind === "conflict") ? "Conflict not resolved" : "Checks still failing";
  }

  return { unrecorded, failingHeads, record, reset, blocker };
}
