// What happens on a unit's pull request that its Build thread has to deal with:
// merge conflicts and failing checks, each once per head commit, and reviews and
// comments, each once. The tables record what was sent and answered; lib/flow.ts
// decides when it may be.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Check, PrComment, PullRequest } from "./codehost";
import type { EventRecord } from "./stats";

/** Failing checks are sent for this many heads in a row; the next one needs the user. */
export const MAX_FAILING_HEADS = 2;
/** Bot comments are sent this many times with no person's comment between; more need the user. */
export const MAX_BOT_ROUNDS = 2;
/** Comments are sent together once no new one has arrived for this long. */
export const QUIET_MS = 60_000;

/** A bot's login as `reviewBots` names it: GitHub adds "[bot]" in some places only. */
export const botName = (login: string): string => login.trim().toLowerCase().replace(/\[bot\]$/, "");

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

  /**
   * The checks passed or the work was approved again: the failing-heads count
   * restarts and what that limit held back can be sent. The bot limit is not
   * lifted by passing checks, which most fixes end in, so it would never apply:
   * only a person's comment or an approval does that.
   */
  function reset(repo: string, id: string): void {
    db.prepare("DELETE FROM events WHERE repo = ? AND issue = ? AND delivered_at IS NULL").run(repo, id);
    db.prepare("UPDATE events SET counted = 0 WHERE repo = ? AND issue = ?").run(repo, id);
  }

  /** The user approved the work again, which restarts the bot rounds too. */
  function approved(repo: string, id: string): void {
    reset(repo, id);
    db.prepare("DELETE FROM bot_rounds WHERE repo = ? AND issue = ?").run(repo, id);
  }

  /** The comments that were neither sent nor posted by Thruline. */
  const unsent = (repo: string, id: string, comments: PrComment[]): PrComment[] =>
    comments.filter((comment) => !row(repo, id, `comment:${comment.id}`) && !row(repo, id, `own:${comment.id}`));

  const botRounds = (repo: string, id: string) =>
    (db.prepare("SELECT rounds, held FROM bot_rounds WHERE repo = ? AND issue = ?").get(repo, id) as
      | { rounds: number; held: number }
      | undefined) ?? { rounds: 0, held: 0 };

  const saveRounds = (repo: string, id: string, rounds: number, held: boolean) =>
    db.prepare("INSERT OR REPLACE INTO bot_rounds (repo, issue, rounds, held) VALUES (?, ?, ?, ?)").run(
      repo, id, rounds, held ? 1 : 0,
    );

  /** True when bot comments may not be sent until a person comments or the user approves again. */
  function botsCapped(repo: string, id: string, comments: PrComment[]): boolean {
    if (comments.some((comment) => !comment.bot)) return false;
    const { rounds, held } = botRounds(repo, id);
    return held === 1 || (comments.length > 0 && rounds >= MAX_BOT_ROUNDS);
  }

  /** Leaves it to the user. False when that was done already. */
  function holdBots(repo: string, id: string): boolean {
    const { rounds, held } = botRounds(repo, id);
    if (held) return false;
    saveRounds(repo, id, rounds, true);
    return true;
  }

  const botsHeld = (repo: string, id: string): boolean => botRounds(repo, id).held === 1;

  /** Records the comments of one message, which counts as a bot round when no person wrote any. */
  function recordComments(repo: string, id: string, pr: PullRequest, comments: PrComment[]): void {
    if (comments.length === 0) return;
    const insert = db.prepare(
      "INSERT INTO events (repo, issue, key, delivered_at, head, pr, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const comment of comments) {
      insert.run(repo, id, `comment:${comment.id}`, Date.now(), pr.head, pr.number, comment.replyTo);
    }
    const person = comments.some((comment) => !comment.bot);
    saveRounds(repo, id, person ? 0 : botRounds(repo, id).rounds + 1, false);
  }

  /** Where a reply to a comment that was sent goes, or undefined when it was not. */
  const sentComment = (repo: string, id: string, comment: string) =>
    db.prepare(
      "SELECT pr, reply_to FROM events WHERE repo = ? AND issue = ? AND key = ? AND delivered_at IS NOT NULL",
    ).get(repo, id, `comment:${comment}`) as { pr: number; reply_to: string | null } | undefined;

  /** Records the reply, so it is never sent back. */
  function answered(repo: string, id: string, comment: string, reply: string): void {
    db.transaction(() => {
      const now = Date.now();
      db.prepare("UPDATE events SET answered_at = ? WHERE repo = ? AND issue = ? AND key = ?").run(
        now, repo, id, `comment:${comment}`,
      );
      db.prepare("INSERT OR IGNORE INTO events (repo, issue, key, delivered_at, answered_at) VALUES (?, ?, ?, ?, ?)").run(
        repo, id, `own:${reply}`, now, now,
      );
    })();
  }

  /** Why what was sent about this head needs the user, or null. */
  function blocker(
    repo: string,
    id: string,
    pr: PullRequest,
    builder: { state: string } | undefined,
    stalled: (since: number) => boolean,
  ): string | null {
    const unanswered = db.prepare(
      `SELECT delivered_at AS at FROM events
       WHERE repo = ? AND issue = ? AND key LIKE 'comment:%' AND answered_at IS NULL AND head = ?`,
    ).all(repo, id, pr.head) as Array<{ at: number }>;
    const sent = [
      ...troubles(pr).flatMap(({ kind, key }) => {
        const at = row(repo, id, key)?.delivered_at;
        return at == null ? [] : [{ kind, at }];
      }),
      // A new commit moves the head on, so these were not followed by one.
      ...unanswered.map(({ at }) => ({ kind: "comment" as const, at })),
    ];
    if (sent.length === 0) return null;
    if (!builder) return "Build thread is gone";
    if (builder.state === "failed") return "Build thread failed";
    if (!stalled(Math.max(...sent.map(({ at }) => at)))) return null;
    if (sent.some(({ kind }) => kind === "conflict")) return "Conflict not resolved";
    return sent.some(({ kind }) => kind === "checks") ? "Checks still failing" : "Comments not answered";
  }

  /** What was recorded about the repository's pull requests, for the stats. */
  const history = (repo: string): EventRecord[] =>
    db.prepare("SELECT issue AS unit, key, pr FROM events WHERE repo = ?").all(repo) as EventRecord[];

  return {
    history, unrecorded, failingHeads, record, reset, approved, unsent, botsCapped, holdBots, botsHeld, recordComments,
    sentComment, answered, blocker,
  };
}
