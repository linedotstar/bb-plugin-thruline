// The Design thread's part once a design is approved: questions the Lead cannot
// answer and reviews that keep blocking go to it, and its clarifications are
// written into the design. A unit of work has at most one open consultation,
// recorded so that restarts and repeated commands send nothing twice.
import { asideError } from "./aside";
import { issueLabel } from "./dialect";
import type { FlowContext, LiveThread } from "./flow";
import { QUESTION, WAITING_ON_DESIGN } from "./labels";
import {
  clarifiedMessage, consultMessage, consultRules, leadClarifiedMessage, reviewCheckMessage, standsMessage, waitMessage,
  type Blocked,
} from "./roles";

interface ConsultRow {
  repo: string;
  issue: string;
  parent: string;
  /** The Design thread. */
  thread_id: string;
  /** What the Lead asked, if it did. */
  question: string | null;
  /** The threads that asked, as a JSON list. */
  askers: string;
  /** The blocking reviews being checked, as a JSON list, or null. */
  findings: string | null;
  /** What the Design thread asks the user. */
  escalated: string | null;
  since: number;
}

/** What an open question or check means for its unit of work. */
export interface Pending {
  /** Why the user is needed, or null. */
  blocker: string | null;
  /** Why nothing is happening, when the user is not needed. */
  waiting: string | null;
  /** The thread to open about it. */
  asking: string | null;
}

/** What of the Lead's side this needs. */
interface Outbox {
  leadThread(repo: string, id: string): string | undefined;
  designers(repo: string, id: string): string[];
  queueMessage(threadId: string, text: string): void;
  flush(): Promise<void>;
}

export interface Unit {
  repo: string;
  id: string;
  /** The issue: the unit itself, or the one it is a sub-issue of. */
  parent: string;
}

export function createConsults(context: FlowContext, outbox: Outbox) {
  const { db, trackerFor, changed, serial, allThreads } = context;

  const consultRow = (repo: string, id: string) =>
    db.prepare("SELECT * FROM consults WHERE repo = ? AND issue = ?").get(repo, id) as ConsultRow | undefined;
  const alive = async (threadId: string) => (await allThreads()).some((thread) => thread.id === threadId);
  const askersOf = (row: ConsultRow | undefined): string[] => (row ? (JSON.parse(row.askers) as string[]) : []);
  const reviewsOf = (row: ConsultRow): Blocked[] => (row.findings ? (JSON.parse(row.findings) as Blocked[]) : []);
  const remove = (repo: string, id: string) =>
    db.prepare("DELETE FROM consults WHERE repo = ? AND issue = ?").run(repo, id);

  function save(row: Omit<ConsultRow, "since">): void {
    db.prepare(
      `INSERT OR REPLACE INTO consults (repo, issue, parent, thread_id, question, askers, findings, escalated, since)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.repo, row.issue, row.parent, row.thread_id, row.question, row.askers, row.findings, row.escalated, Date.now(),
    );
  }

  /** The issue's newest live Design thread, or a new one in the issue's worktree. */
  async function designer(repo: string, parent: string, projectId: string): Promise<string> {
    const live = new Set((await allThreads()).map((thread) => thread.id));
    const found = outbox.designers(repo, parent).find((threadId) => live.has(threadId));
    if (found) return found;
    const { title } = await trackerFor(repo).view(repo, parent);
    const threadId = await context.spawn(
      projectId,
      `Design ${issueLabel(parent)}: ${title}`,
      consultRules({ repo, id: parent }),
      { role: "design", repo, issue: parent, consult: true },
      parent,
      await context.leadExecution(),
    );
    context.linkThread(threadId, projectId, repo, parent, "design");
    return threadId;
  }

  /** Sends the Lead's question to the Design thread. `askers` are the threads it came from. */
  async function ask(
    { repo, id, parent }: Unit,
    projectId: string,
    text: string,
    askers: string[],
    fresh: boolean,
  ): Promise<string> {
    const before = consultRow(repo, id);
    const reachable = before !== undefined && (await alive(before.thread_id));
    if (reachable && !fresh) return `${issueLabel(id)} is already with the Design thread. Wait for it.`;
    const threadId = await designer(repo, parent, projectId);
    db.transaction(() => {
      const open = consultRow(repo, id);
      save({
        repo, issue: id, parent, thread_id: threadId,
        question: reachable && open?.question ? `${open.question}\n${text}` : text,
        askers: JSON.stringify([...new Set([...askersOf(open), ...askers])]),
        findings: open?.findings ?? null,
        escalated: null,
      });
      db.prepare("UPDATE questions SET consulted = 1, escalated = NULL WHERE repo = ? AND issue = ?").run(repo, id);
      outbox.queueMessage(threadId, consultMessage(id, parent, text));
      // A new thread has not seen the reviews it was to check.
      if (!reachable && open?.findings) outbox.queueMessage(threadId, reviewCheckMessage(id, parent, reviewsOf(open)));
    })();
    changed();
    return "Sent to the Design thread. The threads that asked are told its clarification.";
  }

  /**
   * Has the Design thread check whether blocking reviews come from the design,
   * with the Build thread waiting. `record` marks the review as acted on, in the
   * same transaction. Runs inside the unit's chain.
   */
  async function check(
    { repo, id, parent }: Unit,
    build: { thread_id: string; project_id: string },
    reviews: Blocked[],
    record: () => void,
  ): Promise<void> {
    const threadId = await designer(repo, parent, build.project_id);
    db.transaction(() => {
      const open = consultRow(repo, id);
      save({
        repo, issue: id, parent, thread_id: threadId,
        question: open?.question ?? null,
        askers: open?.askers ?? "[]",
        findings: JSON.stringify(reviews),
        escalated: open?.escalated ?? null,
      });
      db.prepare("UPDATE builds SET checked = 1 WHERE repo = ? AND issue = ?").run(repo, id);
      outbox.queueMessage(build.thread_id, waitMessage(id, reviews.at(-1)!));
      outbox.queueMessage(threadId, reviewCheckMessage(id, parent, reviews));
      record();
    })();
  }

  /** Ends a check, keeping a question that is open with it. */
  function endCheck(row: ConsultRow): void {
    if (askersOf(row).length === 0) remove(row.repo, row.issue);
    else {
      db.prepare("UPDATE consults SET findings = NULL, escalated = NULL WHERE repo = ? AND issue = ?").run(
        row.repo, row.issue,
      );
    }
  }

  /** A commit passed or the design was approved again: there is nothing left to check. */
  function passed(repo: string, id: string): void {
    db.prepare("UPDATE builds SET checked = 0 WHERE repo = ? AND issue = ?").run(repo, id);
    const row = consultRow(repo, id);
    if (row?.findings) endCheck(row);
  }

  /** The open consultation about `id`, for one of the issue's Design threads. */
  function consulted(threadId: string, id: string): ConsultRow {
    const row = db
      .prepare(
        `SELECT c.* FROM consults c JOIN threads t ON t.repo = c.repo AND t.issue = c.parent
         WHERE t.thread_id = ? AND t.role = 'design' AND c.issue = ?`,
      )
      .get(threadId, id) as ConsultRow | undefined;
    if (!row) {
      throw new Error(`Only a Lead thread answers questions, and nothing about ${issueLabel(id)} waits on this thread as the issue's Design thread.`);
    }
    return row;
  }

  /** Writes the Design thread's clarification into the design, then passes it on. */
  async function answer(threadId: string, id: string, text: string, onParent: boolean): Promise<string> {
    const { repo, parent } = consulted(threadId, id);
    const target = onParent ? parent : id;
    const write = async () => {
      const row = consulted(threadId, id);
      // Nothing is sent and it all stays open unless this succeeds.
      await trackerFor(repo).clarify(repo, target, {
        date: new Date().toISOString().slice(0, 10),
        question: row.question ?? row.escalated ?? `Do the blocking reviews of ${issueLabel(id)} come from how the design reads?`,
        answer: text,
      });
      db.transaction(() => {
        const open = consultRow(repo, id) ?? row;
        // A commit blocked before this may be handed to review again.
        db.prepare(
          `UPDATE reviews SET clarified = 1 WHERE repo = ? AND
             (issue = ? OR issue IN (SELECT issue FROM builds WHERE repo = ? AND parent = ?))`,
        ).run(repo, target, repo, target);
        const builder = context.buildRow(repo, id)?.thread_id;
        const recipients = new Set(askersOf(open));
        if (open.findings) {
          if (builder) recipients.add(builder);
          context.resetRounds(repo, id);
        }
        for (const recipient of recipients) {
          outbox.queueMessage(recipient, clarifiedMessage(id, target, text, recipient === builder));
        }
        const lead = outbox.leadThread(repo, parent);
        if (lead && !recipients.has(lead)) outbox.queueMessage(lead, leadClarifiedMessage(id, target, text));
        db.prepare("DELETE FROM questions WHERE repo = ? AND issue = ? AND consulted = 1").run(repo, id);
        remove(repo, id);
      })();
      changed();
      return `Written into ${issueLabel(target)} and sent on.`;
    };
    // The unit's chain too, so no review check joins while this is being written.
    const reply = await serial(repo, parent, () => (id === parent ? write() : serial(repo, id, write)));
    await outbox.flush();
    return reply;
  }

  async function escalate(threadId: string, id: string, text: string): Promise<string> {
    const { repo } = consulted(threadId, id);
    db.prepare("UPDATE consults SET escalated = ?, since = ? WHERE repo = ? AND issue = ?").run(
      text, Date.now(), repo, id,
    );
    changed();
    return "The user is shown that a question waits here. Ask it in this thread, then record the outcome with `answer`.";
  }

  /** The reviews do not come from how the design reads. */
  async function stands(threadId: string, id: string): Promise<string> {
    const { repo, parent } = consulted(threadId, id);
    const reply = await serial(repo, parent, async () => {
      if ((await trackerFor(repo).view(repo, parent)).aside) throw asideError(parent);
      const row = consulted(threadId, id);
      if (!row.findings) throw new Error(`No reviews of ${issueLabel(id)} are waiting to be checked. Use \`answer\`.`);
      const build = context.buildRow(repo, id);
      db.transaction(() => {
        endCheck(row);
        if (build) {
          const ref = { repo, id, parent: build.parent };
          outbox.queueMessage(build.thread_id, standsMessage(ref, reviewsOf(row).at(-1)!));
        }
      })();
      changed();
      return "The Build thread is told to fix the findings.";
    });
    await outbox.flush();
    return reply;
  }

  /** Whether the unit is waiting on the Design thread, or on the user for it. */
  const open = (repo: string, id: string): boolean => consultRow(repo, id) !== undefined;

  /** What an escalated question or an open consultation shows for a unit, or null. */
  function pending(repo: string, id: string, live: ReadonlyMap<string, LiveThread>): Pending | null {
    const escalated = db
      .prepare("SELECT parent FROM questions WHERE repo = ? AND issue = ? AND escalated IS NOT NULL")
      .get(repo, id) as { parent: string } | undefined;
    if (escalated) {
      return { blocker: QUESTION, waiting: null, asking: outbox.leadThread(repo, escalated.parent) ?? null };
    }
    const row = consultRow(repo, id);
    if (!row) return null;
    const needs = (blocker: string, asking: string | null = row.thread_id) => ({ blocker, waiting: null, asking });
    if (row.escalated !== null) return needs(QUESTION);
    const thread = live.get(row.thread_id);
    if (!thread) {
      // The Lead can ask again.
      const lead = outbox.leadThread(repo, row.parent);
      return needs("Design thread is gone", lead && live.has(lead) ? lead : null);
    }
    if (thread.state === "failed") return needs("Design thread failed");
    if (context.stalled(thread, row.since)) return needs("Design answer stalled");
    return { blocker: null, waiting: WAITING_ON_DESIGN, asking: row.thread_id };
  }

  return { consultRow, ask, check, passed, answer, escalate, stands, open, pending };
}
