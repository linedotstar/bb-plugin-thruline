// The Lead and its subtasks: what the Lead may start, subtask designs, questions
// from subtask threads and closing a split issue. Messages go through an outbox
// and every start is recorded, so restarts and repeated requests change nothing.
import { stageOf, type IssueData, type PullRequest, type Stage, type SubIssue } from "./board";
import type { FlowContext, LiveThread } from "./flow";
import { allCompleted, completed, pickSubtask, waitingOn } from "./subtasks";
import {
  answerMessage, checkMessage, nextMessage, questionMessage, reviseMessage, subDesignRules,
} from "./roles";

export interface LeadRow {
  repo: string;
  issue: number;
  thread_id: string;
  project_id: string;
  // "started" once its issue has reached Building.
  state: "spawned" | "started";
  /** The last subtask the Lead was told it can start. */
  notified: number | null;
  since: number;
}

interface SubtaskRow {
  repo: string;
  issue: number;
  parent: number;
  approved: number;
  // "writing" and "checking" are with a thread, "ask" is with the user.
  design: "writing" | "checking" | "ask" | "approved" | null;
  design_thread: string | null;
  since: number;
}

interface QuestionRow {
  issue: number;
  thread_id: string;
  escalated: string | null;
  since: number;
}

export type DesignCheck = { result: "pass" } | { result: "changes-design" } | { result: "revise"; reason: string };

export interface SubtaskState {
  number: number;
  name: string;
  stage: Stage;
  /** Why nothing is happening yet, when that needs nothing from the user. */
  waiting: string | null;
  blocker: string | null;
}

export function createLead(context: FlowContext) {
  const { bb, gh, db, changed, serial, allThreads } = context;

  const leadRow = (repo: string, number: number) =>
    db.prepare("SELECT * FROM leads WHERE repo = ? AND issue = ?").get(repo, number) as LeadRow | undefined;
  const leadBy = (threadId: string) =>
    db.prepare("SELECT * FROM leads WHERE thread_id = ?").get(threadId) as LeadRow | undefined;
  const subtaskRow = (repo: string, number: number) =>
    db.prepare("SELECT * FROM subtasks WHERE repo = ? AND issue = ?").get(repo, number) as SubtaskRow | undefined;
  const questions = (repo: string, number: number) =>
    db.prepare("SELECT * FROM questions WHERE repo = ? AND issue = ? ORDER BY since").all(repo, number) as QuestionRow[];

  const alive = async (threadId: string) => (await allThreads()).some((thread) => thread.id === threadId);

  function saveLead(repo: string, number: number, lead: Omit<LeadRow, "repo" | "issue" | "since">): void {
    db.prepare(
      `INSERT OR REPLACE INTO leads (repo, issue, thread_id, project_id, state, notified, since)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(repo, number, lead.thread_id, lead.project_id, lead.state, lead.notified, Date.now());
  }

  /** The issue's Lead, unless it was deleted or archived. */
  async function liveLead(repo: string, number: number): Promise<LeadRow | null> {
    const row = leadRow(repo, number);
    return row && (await alive(row.thread_id)) ? row : null;
  }

  function saveDesign(repo: string, number: number, parent: number, design: SubtaskRow["design"], thread: string | null) {
    db.prepare(
      `INSERT INTO subtasks (repo, issue, parent, design, design_thread, since) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo, issue) DO UPDATE SET parent = excluded.parent, design = excluded.design,
         design_thread = excluded.design_thread, since = excluded.since`,
    ).run(repo, number, parent, design, thread, Date.now());
  }

  function markApproved(repo: string, number: number, parent: number): void {
    db.prepare(
      `INSERT INTO subtasks (repo, issue, parent, approved) VALUES (?, ?, ?, 1)
       ON CONFLICT(repo, issue) DO UPDATE SET parent = excluded.parent, approved = 1`,
    ).run(repo, number, parent);
  }

  const isApproved = (repo: string, number: number, parent: number) => {
    const row = subtaskRow(repo, number);
    return row?.parent === parent && row.approved === 1;
  };

  /** The user approved the design, along with the subtasks the issue has now. */
  function approveSubtasks(repo: string, issue: IssueData): void {
    db.transaction(() => {
      db.prepare("UPDATE subtasks SET approved = 0 WHERE repo = ? AND parent = ?").run(repo, issue.number);
      for (const sub of issue.subIssues) markApproved(repo, sub.number, issue.number);
      db.prepare(
        "UPDATE subtasks SET design = 'approved' WHERE repo = ? AND parent = ? AND design IN ('ask', 'checking')",
      ).run(repo, issue.number);
    })();
  }

  function pick(repo: string, issue: IssueData) {
    const approved = new Set<number>();
    const started = new Set<number>();
    for (const { number } of issue.subIssues) {
      if (isApproved(repo, number, issue.number)) approved.add(number);
      if (context.buildRow(repo, number) || subtaskRow(repo, number)?.design) started.add(number);
    }
    return pickSubtask(issue.subIssues, approved, started);
  }

  /** The subtask the Lead has to start, if it has to start one. */
  function wanted(repo: string, issue: IssueData): number | null {
    let target = issue.number;
    if (issue.subIssues.length > 0) {
      const { active, next } = pick(repo, issue);
      const found = active ?? next;
      if (found === null) return null;
      target = found;
    }
    const build = context.buildRow(repo, target);
    // An attached or re-approved Build thread has not been told to build yet.
    if (build) return build.state === "started" ? target : null;
    return target !== issue.number && subtaskRow(repo, target)?.design ? null : target;
  }

  function queueMessage(threadId: string, text: string): void {
    db.prepare("INSERT INTO outbox (thread_id, text) VALUES (?, ?)").run(threadId, text);
  }

  /** Sends what is waiting, oldest first. Anything that fails is tried again on the next check. */
  function flush(): Promise<void> {
    return serial("outbox", "queue", async () => {
      const rows = db.prepare("SELECT id, thread_id, text FROM outbox ORDER BY id").all() as Array<{
        id: number;
        thread_id: string;
        text: string;
      }>;
      if (rows.length === 0) return;
      const live = new Set((await allThreads()).map((thread) => thread.id));
      const failed = new Set<string>();
      for (const row of rows) {
        if (failed.has(row.thread_id)) continue;
        try {
          if (live.has(row.thread_id)) await context.send(row.thread_id, row.text);
          db.prepare("DELETE FROM outbox WHERE id = ?").run(row.id);
        } catch (error) {
          failed.add(row.thread_id);
          bb.log.warn(`message to ${row.thread_id} not sent yet: ${String(error)}`);
        }
      }
    });
  }

  /** Why the Lead cannot start this subtask now, or null. */
  function refusal(repo: string, issue: IssueData, number: number): string | null {
    if (issue.subIssues.length === 0) {
      return number === issue.number ? null : `#${number} is not a subtask of #${issue.number}.`;
    }
    const sub = issue.subIssues.find((candidate) => candidate.number === number && candidate.local);
    if (!sub) return `#${number} is not a subtask of #${issue.number}.`;
    if (sub.state !== "OPEN") return `#${number} is closed.`;
    if (!isApproved(repo, number, issue.number)) return `#${number} waits for the user's approval.`;
    if (sub.waitsOn.length > 0) return `#${number} waits on ${sub.waitsOn.join(", ")}.`;
    const { active, next } = pick(repo, issue);
    if (active !== null && active !== number) return `#${active} is under way. Subtasks are worked one at a time.`;
    if (active === null && next !== number) return `#${next} comes first.`;
    return null;
  }

  async function startDesign(repo: string, sub: SubIssue, parent: number, projectId: string): Promise<string> {
    const { number } = sub;
    if (context.buildRow(repo, number)) throw new Error(`#${number} is already being built.`);
    const row = subtaskRow(repo, number);
    if (row?.design_thread && (await alive(row.design_thread))) return `#${number} already has a Design thread.`;
    const threadId = await context.spawn(
      projectId,
      `Design #${number}: ${sub.title}`,
      subDesignRules({ repo, number, parent }),
      { role: "design", repo, issue: number },
      parent,
      await context.leadExecution(),
    );
    db.transaction(() => {
      context.linkThread(threadId, projectId, repo, number, "design");
      saveDesign(repo, number, parent, "writing", threadId);
    })();
    changed();
    return `Started the Design thread of #${number}. Its build follows once the design is checked.`;
  }

  /** The Lead's request to start a subtask, or the issue itself when it has no sub-issues. */
  async function request(threadId: string, number: number, design: boolean): Promise<string> {
    const lead = leadBy(threadId);
    if (!lead) throw new Error("Only a Lead thread starts subtasks.");
    const { repo } = lead;
    return serial(repo, lead.issue, async () => {
      const issue = await gh.view(repo, lead.issue);
      const sub = issue.subIssues.find((candidate) => candidate.number === number);
      const split = issue.subIssues.length > 0;
      const stage = stageOf(issue);
      // A repeated request for a finished build arrives when the card is already in Your review.
      if (issue.state !== "OPEN" || (stage !== "building" && stage !== "review")) {
        throw new Error(`#${issue.number} is not in Building.`);
      }
      const refused = refusal(repo, issue, number);
      if (refused) throw new Error(refused);
      if (design) {
        if (!sub) throw new Error("An issue without sub-issues already has its design.");
        return startDesign(repo, sub, issue.number, lead.project_id);
      }
      const row = split ? subtaskRow(repo, number) : undefined;
      if (row?.design && row.design !== "approved" && row.design_thread && (await alive(row.design_thread))) {
        throw new Error(`The design of #${number} is not approved yet.`);
      }
      const started = await context.startBuild(repo, sub ?? issue, split ? issue.number : null, lead.project_id);
      return started ? `Started the build of #${number}.` : `#${number} already has a Build thread.`;
    });
  }

  /** The issue's Design threads, newest first. */
  const designers = (repo: string, number: number) =>
    (db
      .prepare(
        "SELECT thread_id FROM threads WHERE repo = ? AND issue = ? AND role = 'design' AND tracked = 1 ORDER BY updated_at DESC",
      )
      .all(repo, number) as Array<{ thread_id: string }>).map((row) => row.thread_id);

  /** `bb thruline ready` from a subtask's Design thread. Returns null for any other thread. */
  async function designReady(threadId: string, repo: string, number: number): Promise<string | null> {
    const found = subtaskRow(repo, number);
    if (!found || found.design_thread !== threadId) return null;
    const { parent } = found;
    const reply = await serial(repo, parent, async () => {
      const row = subtaskRow(repo, number)!;
      if (row.design === "checking" || row.design === "approved") return `The design of #${number} is already in.`;
      const live = new Set((await allThreads()).map((thread) => thread.id));
      const checker = designers(repo, parent).find((designer) => live.has(designer));
      db.transaction(() => {
        saveDesign(repo, number, parent, checker ? "checking" : "ask", threadId);
        if (checker) queueMessage(checker, checkMessage({ repo, number, parent }));
      })();
      changed();
      return checker
        ? `The design of #${number} is being checked.`
        : `#${parent} has no Design thread, so the user has to approve the design of #${number}.`;
    });
    await flush();
    return reply;
  }

  /** Starts a subtask whose checked or approved design has no build yet. Runs inside the issue's chain. */
  async function buildDesigned(repo: string, issue: IssueData, projectId: string): Promise<void> {
    if (issue.state !== "OPEN" || stageOf(issue) !== "building" || issue.subIssues.length === 0) return;
    const { active } = pick(repo, issue);
    if (active === null || context.buildRow(repo, active) || subtaskRow(repo, active)?.design !== "approved") return;
    const sub = issue.subIssues.find((candidate) => candidate.number === active)!;
    if (!refusal(repo, issue, active)) await context.startBuild(repo, sub, issue.number, projectId);
  }

  /** The issue Design thread's answer about a subtask's design. */
  async function designChecked(threadId: string, number: number, check: DesignCheck): Promise<string> {
    const found = db
      .prepare(
        `SELECT s.repo, s.parent FROM subtasks s JOIN threads t ON t.repo = s.repo AND t.issue = s.parent
         WHERE t.thread_id = ? AND t.role = 'design' AND s.issue = ?`,
      )
      .get(threadId, number) as { repo: string; parent: number } | undefined;
    if (!found) throw new Error(`Only the issue's Design thread checks the design of #${number}.`);
    const { repo, parent } = found;
    const reply = await serial(repo, parent, async () => {
      const row = subtaskRow(repo, number)!;
      if (row.design === "approved" && check.result === "pass") return "Already recorded.";
      if (row.design !== "checking" || !row.design_thread) {
        throw new Error(`The design of #${number} is not waiting for a check.`);
      }
      const design = ({ pass: "approved", revise: "writing", "changes-design": "ask" } as const)[check.result];
      db.transaction(() => {
        saveDesign(repo, number, parent, design, row.design_thread);
        if (check.result === "revise") {
          queueMessage(row.design_thread!, reviseMessage({ repo, number, parent }, check.reason));
        }
      })();
      changed();
      if (check.result === "pass") {
        // The check retries a build that cannot start now.
        try {
          const lead = leadRow(repo, parent);
          if (lead) await buildDesigned(repo, await gh.view(repo, parent), lead.project_id);
        } catch (error) {
          bb.log.warn(`build of ${repo}#${number} not started yet: ${String(error)}`);
        }
      }
      return "Recorded.";
    });
    await flush();
    return reply;
  }

  /** The user approves a subtask added since the design was approved, or a changed design. */
  async function approveSubtask(repo: string, parent: number, number: number): Promise<void> {
    await serial(repo, parent, async () => {
      const issue = await gh.view(repo, parent);
      if (!issue.subIssues.some((sub) => sub.number === number && sub.local)) {
        throw new Error(`#${number} is not a subtask of #${parent}.`);
      }
      db.transaction(() => {
        markApproved(repo, number, parent);
        db.prepare(
          "UPDATE subtasks SET design = 'approved' WHERE repo = ? AND issue = ? AND design IN ('ask', 'checking')",
        ).run(repo, number);
      })();
      changed();
    });
  }

  /** What the plugin does for an issue without asking anyone, and telling the Lead when it is its turn. */
  async function tick(repo: string, issue: IssueData): Promise<void> {
    const lead = leadRow(repo, issue.number);
    const stage = stageOf(issue);
    if (!lead || issue.state !== "OPEN" || (stage !== "building" && stage !== "review")) return;
    if (allCompleted(issue)) {
      await gh.close(repo, issue.number);
      changed();
      return;
    }
    if (stage !== "building") return;
    await buildDesigned(repo, issue, lead.project_id);
    const next = wanted(repo, issue);
    if (next === null || next === lead.notified) return;
    db.transaction(() => {
      queueMessage(lead.thread_id, nextMessage(next));
      db.prepare("UPDATE leads SET notified = ?, since = ? WHERE repo = ? AND issue = ?").run(
        next, Date.now(), repo, issue.number,
      );
    })();
  }

  /** The repository, issue and role of a thread working on a unit of work. */
  function unitThread(threadId: string, number: number) {
    return db
      .prepare("SELECT repo, role FROM threads WHERE thread_id = ? AND issue = ? AND role != 'lead'")
      .get(threadId, number) as { repo: string; role: string } | undefined;
  }

  async function question(threadId: string, number: number, text: string): Promise<string> {
    const thread = unitThread(threadId, number);
    if (!thread) throw new Error(`This thread does not work on #${number}.`);
    const { repo, role } = thread;
    const parent = context.buildRow(repo, number)?.parent ?? subtaskRow(repo, number)?.parent ?? number;
    const lead = await liveLead(repo, parent);
    if (!lead) throw new Error(`#${number} has no Lead to ask. Ask the user here.`);
    db.transaction(() => {
      db.prepare(
        `INSERT OR REPLACE INTO questions (repo, issue, thread_id, parent, escalated, since)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      ).run(repo, number, threadId, parent, Date.now());
      queueMessage(lead.thread_id, questionMessage(number, role, text));
    })();
    changed();
    await flush();
    return "Sent to the Lead. Wait for the answer.";
  }

  function asked(threadId: string, number: number): { lead: LeadRow; rows: QuestionRow[] } {
    const lead = leadBy(threadId);
    if (!lead) throw new Error("Only a Lead thread answers questions.");
    const rows = db
      .prepare("SELECT * FROM questions WHERE repo = ? AND issue = ? AND parent = ?")
      .all(lead.repo, number, lead.issue) as QuestionRow[];
    if (rows.length === 0) throw new Error(`Nobody has asked about #${number}.`);
    return { lead, rows };
  }

  async function answer(threadId: string, number: number, text: string): Promise<string> {
    const { lead, rows } = asked(threadId, number);
    db.transaction(() => {
      for (const row of rows) {
        queueMessage(row.thread_id, answerMessage(number, text));
        db.prepare("DELETE FROM questions WHERE repo = ? AND issue = ? AND thread_id = ?").run(
          lead.repo, number, row.thread_id,
        );
      }
    })();
    changed();
    await flush();
    return "Answer sent.";
  }

  async function escalate(threadId: string, number: number, text: string): Promise<string> {
    const { lead } = asked(threadId, number);
    db.prepare("UPDATE questions SET escalated = ? WHERE repo = ? AND issue = ? AND parent = ?").run(
      text, lead.repo, number, lead.issue,
    );
    changed();
    return "The user is shown that a question waits here. Ask it in this thread.";
  }

  const escalated = (repo: string, number: number) =>
    questions(repo, number).some((row) => row.escalated !== null) ? "Question for you" : null;

  /** Why the issue as a whole needs the user because of its Lead or its questions, or null. */
  function blocker(repo: string, issue: IssueData, live: ReadonlyMap<string, LiveThread>): string | null {
    const lead = leadRow(repo, issue.number);
    const stage = stageOf(issue);
    if (!lead || (stage !== "building" && stage !== "review")) return null;
    const dropped = issue.subIssues.find((sub) => sub.state === "CLOSED" && !completed(sub));
    if (dropped) return `#${dropped.number} closed as not planned`;
    const thread = live.get(lead.thread_id);
    if (stage === "building") {
      if (!thread) return "Lead thread is gone";
      if (thread.state === "failed") return "Lead thread failed";
    }
    const asks = db.prepare("SELECT * FROM questions WHERE repo = ? AND parent = ?").all(repo, issue.number) as QuestionRow[];
    // Questions about a subtask show on its own row.
    if (escalated(repo, issue.number)) return "Question for you";
    const owed = [
      ...(stage === "building" && wanted(repo, issue) !== null ? [lead.since] : []),
      ...asks.filter((row) => row.escalated === null).map((row) => row.since),
    ];
    return thread && owed.length > 0 && context.stalled(thread, Math.min(...owed)) ? "Lead stalled" : null;
  }

  function subtaskState(
    repo: string,
    parent: number,
    sub: SubIssue,
    pr: PullRequest | undefined,
    live: ReadonlyMap<string, LiveThread>,
  ): SubtaskState {
    const { number, title: name } = sub;
    const state = { number, name, waiting: null, blocker: null };
    if (sub.state === "CLOSED") return { ...state, stage: "done" };
    if (!sub.local) return { ...state, stage: "building", waiting: waitingOn(sub) };
    // Until approved it is shown like a design waiting in Ready.
    if (!isApproved(repo, number, parent)) return { ...state, stage: "ready" };
    const asks = escalated(repo, number);
    const build = context.buildRow(repo, number);
    if (build) {
      const clean = pr && pr.state !== "merged" && context.reviewRow(repo, number, pr.head)?.verdict === "pass";
      const stage = clean ? "review" : "building";
      return { ...state, stage, blocker: asks ?? context.blocker(repo, number, stage, pr, live) };
    }
    const row = subtaskRow(repo, number);
    if (row?.design && row.design !== "approved") {
      const stage = "talking";
      if (asks) return { ...state, stage, blocker: asks };
      if (row.design === "ask") return { ...state, stage, blocker: "Design change needs your approval" };
      const designer = live.get(row.design_thread!);
      if (row.design === "writing") {
        if (!designer) return { ...state, stage, blocker: "Design thread is gone" };
        if (context.stalled(designer, row.since)) return { ...state, stage, blocker: "Design stalled" };
      }
      if (row.design === "writing") return { ...state, stage };
      const checker = designers(repo, parent).map((id) => live.get(id)).find((thread) => thread !== undefined);
      // The user can approve the design when the check will not come.
      if (!checker || context.stalled(checker, row.since)) return { ...state, stage, blocker: "Design check stalled" };
      return { ...state, stage, waiting: "Checking design" };
    }
    return { ...state, stage: "building", blocker: asks, waiting: waitingOn(sub) ?? "Not started" };
  }

  return {
    leadRow, liveLead, saveLead, approveSubtasks, wanted, flush, request, designReady, designChecked,
    approveSubtask, tick, question, answer, escalate, blocker, subtaskState,
  };
}
