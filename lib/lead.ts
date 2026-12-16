// The Lead and its subtasks: what the Lead may start, subtask designs, questions
// from subtask threads and closing a split issue. Messages go through an outbox
// and every start is recorded, so restarts and repeated requests change nothing.
import type { Stage } from "./board";
import { issueLabel } from "./dialect";
import type { PullRequest } from "./codehost";
import type { IssueData, SubIssue } from "./tracker";
import type { FlowContext, LiveThread } from "./flow";
import { asideError } from "./aside";
import { createConsults } from "./consults";
import { QUESTION } from "./labels";
import { DEFAULT_PARALLEL, allCompleted, parallelLimit, pickSubtasks, waitingOn } from "./subtasks";
import {
  answerMessage, checkMessage, nextMessage, questionMessage, reviseMessage, subDesignRules,
} from "./roles";

export interface LeadRow {
  repo: string;
  issue: string;
  thread_id: string;
  project_id: string;
  // "started" once its issue has reached Building.
  state: "spawned" | "started";
  /** The subtasks the Lead was last told it can start, separated by commas. */
  notified: string | null;
  since: number;
}

interface SubtaskRow {
  repo: string;
  issue: string;
  parent: string;
  approved: number;
  // "writing" and "checking" are with a thread, "ask" is with the user.
  design: "writing" | "checking" | "ask" | "approved" | null;
  design_thread: string | null;
  since: number;
}

interface QuestionRow {
  issue: string;
  thread_id: string;
  escalated: string | null;
  since: number;
  text: string | null;
  /** The Lead it was sent to. */
  lead: string | null;
  /** Set once it went to the Design thread. */
  consulted: number;
}

export type DesignCheck = { result: "pass" } | { result: "changes-design" } | { result: "revise"; reason: string };

export interface SubtaskState {
  id: string;
  name: string;
  stage: Stage;
  /** Why nothing is happening yet, when that needs nothing from the user. */
  waiting: string | null;
  blocker: string | null;
  /** The thread a question or a wait on Design is about. */
  asking: string | null;
}

export function createLead(context: FlowContext) {
  const { bb, trackerFor, db, changed, serial, allThreads } = context;

  const leadRow = (repo: string, id: string) =>
    db.prepare("SELECT * FROM leads WHERE repo = ? AND issue = ?").get(repo, id) as LeadRow | undefined;
  const leadBy = (threadId: string) =>
    db.prepare("SELECT * FROM leads WHERE thread_id = ?").get(threadId) as LeadRow | undefined;
  const subtaskRow = (repo: string, id: string) =>
    db.prepare("SELECT * FROM subtasks WHERE repo = ? AND issue = ?").get(repo, id) as SubtaskRow | undefined;
  const questions = (repo: string, id: string) =>
    db.prepare("SELECT * FROM questions WHERE repo = ? AND issue = ? ORDER BY since").all(repo, id) as QuestionRow[];

  const alive = async (threadId: string) => (await allThreads()).some((thread) => thread.id === threadId);

  /** For commands that would start or message threads of a set-aside issue. */
  async function refuseAside(repo: string, id: string): Promise<void> {
    if ((await trackerFor(repo).view(repo, id)).aside) throw asideError(id);
  }

  function saveLead(repo: string, id: string, lead: Omit<LeadRow, "repo" | "issue" | "since">): void {
    db.prepare(
      `INSERT OR REPLACE INTO leads (repo, issue, thread_id, project_id, state, notified, since)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(repo, id, lead.thread_id, lead.project_id, lead.state, lead.notified, Date.now());
  }

  /** The issue's Lead, unless it was deleted or archived. */
  async function liveLead(repo: string, id: string): Promise<LeadRow | null> {
    const row = leadRow(repo, id);
    return row && (await alive(row.thread_id)) ? row : null;
  }

  function saveDesign(repo: string, id: string, parent: string, design: SubtaskRow["design"], thread: string | null) {
    db.prepare(
      `INSERT INTO subtasks (repo, issue, parent, design, design_thread, since) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo, issue) DO UPDATE SET parent = excluded.parent, design = excluded.design,
         design_thread = excluded.design_thread, since = excluded.since`,
    ).run(repo, id, parent, design, thread, Date.now());
  }

  function markApproved(repo: string, id: string, parent: string): void {
    db.prepare(
      `INSERT INTO subtasks (repo, issue, parent, approved) VALUES (?, ?, ?, 1)
       ON CONFLICT(repo, issue) DO UPDATE SET parent = excluded.parent, approved = 1`,
    ).run(repo, id, parent);
  }

  const isApproved = (repo: string, id: string, parent: string) => {
    const row = subtaskRow(repo, id);
    return row?.parent === parent && row.approved === 1;
  };

  /** The user approved the design, along with the subtasks the issue has now. */
  function approveSubtasks(repo: string, issue: IssueData): void {
    db.transaction(() => {
      db.prepare("UPDATE subtasks SET approved = 0 WHERE repo = ? AND parent = ?").run(repo, issue.id);
      for (const sub of issue.subIssues) markApproved(repo, sub.id, issue.id);
      db.prepare(
        "UPDATE subtasks SET design = 'approved' WHERE repo = ? AND parent = ? AND design IN ('ask', 'checking')",
      ).run(repo, issue.id);
    })();
  }

  // The most subtasks of an issue built at once, as last read from the setting.
  let limit = DEFAULT_PARALLEL;
  /** Reads the setting. Call it before anything that picks subtasks, so that an edit applies at once. */
  async function refreshLimit(): Promise<void> {
    limit = parallelLimit(await context.parallelLimit());
  }

  function pick(repo: string, issue: IssueData) {
    const approved = new Set<string>();
    const started = new Set<string>();
    for (const { id } of issue.subIssues) {
      if (isApproved(repo, id, issue.id)) approved.add(id);
      if (context.buildRow(repo, id) || subtaskRow(repo, id)?.design) started.add(id);
    }
    return pickSubtasks(issue.subIssues, approved, started, limit);
  }

  /** The subtasks the Lead has to start, or the issue itself when it has none. */
  function wanted(repo: string, issue: IssueData): string[] {
    const split = issue.subIssues.length > 0;
    const targets = split ? Object.values(pick(repo, issue)).flat() : [issue.id];
    return targets.filter((target) => {
      const build = context.buildRow(repo, target);
      // An attached or re-approved Build thread has not been told to build yet.
      if (build) return build.state === "started";
      return target === issue.id || !subtaskRow(repo, target)?.design;
    });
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
      // Read once per unit of work.
      const held = new Map<string, Promise<boolean>>();
      const heldFor = (threadId: string): Promise<boolean> => {
        const unit = db.prepare("SELECT repo, issue FROM threads WHERE thread_id = ?").get(threadId) as
          | { repo: string | null; issue: string | null }
          | undefined;
        if (!unit?.repo || !unit.issue) return Promise.resolve(false);
        const key = `${unit.repo}#${unit.issue}`;
        let found = held.get(key);
        if (!found) held.set(key, found = context.aside.holds(unit.repo, unit.issue));
        return found;
      };
      for (const row of rows) {
        if (failed.has(row.thread_id)) continue;
        try {
          if (live.has(row.thread_id)) {
            if (await heldFor(row.thread_id)) continue;
            await context.send(row.thread_id, row.text);
          }
          db.prepare("DELETE FROM outbox WHERE id = ?").run(row.id);
        } catch (error) {
          failed.add(row.thread_id);
          bb.log.warn(`message to ${row.thread_id} not sent yet: ${String(error)}`);
        }
      }
    });
  }

  /** The issue's Design threads, newest first. */
  const designers = (repo: string, id: string) =>
    (db
      .prepare(
        "SELECT thread_id FROM threads WHERE repo = ? AND issue = ? AND role = 'design' AND tracked = 1 ORDER BY updated_at DESC",
      )
      .all(repo, id) as Array<{ thread_id: string }>).map((row) => row.thread_id);

  const consults = createConsults(context, {
    leadThread: (repo, id) => leadRow(repo, id)?.thread_id,
    designers,
    queueMessage,
    flush,
  });

  /** Why the Lead cannot start this subtask now, or null. */
  function refusal(repo: string, issue: IssueData, id: string): string | null {
    if (issue.subIssues.length === 0) {
      return id === issue.id ? null : `${issueLabel(id)} is not a subtask of ${issueLabel(issue.id)}.`;
    }
    const sub = issue.subIssues.find((candidate) => candidate.id === id && candidate.local);
    if (!sub) return `${issueLabel(id)} is not a subtask of ${issueLabel(issue.id)}.`;
    if (sub.state !== "open") return `${issueLabel(id)} is closed.`;
    if (!isApproved(repo, id, issue.id)) return `${issueLabel(id)} waits for the user's approval.`;
    if (sub.waitsOn.length > 0) return `${issueLabel(id)} waits on ${sub.waitsOn.join(", ")}.`;
    const { active, next } = pick(repo, issue);
    if (active.includes(id) || next.includes(id)) return null;
    if (active.length >= limit) {
      return `${active.map(issueLabel).join(", ")} ${active.length === 1 ? "is" : "are"} under way. ${
        limit === 1 ? "Subtasks are worked one at a time" : `Up to ${limit} subtasks are worked at once`}.`;
    }
    return `${issueLabel(next[0]!)} comes first.`;
  }

  async function startDesign(repo: string, sub: SubIssue, parent: string, projectId: string): Promise<string> {
    const { id } = sub;
    if (context.buildRow(repo, id)) throw new Error(`${issueLabel(id)} is already being built.`);
    const row = subtaskRow(repo, id);
    if (row?.design_thread && (await alive(row.design_thread))) return `${issueLabel(id)} already has a Design thread.`;
    const threadId = await context.spawn(
      projectId,
      `Design ${issueLabel(id)}: ${sub.title}`,
      subDesignRules({ repo, id, parent }),
      { role: "design", repo, issue: id },
      parent,
      await context.leadExecution(),
    );
    db.transaction(() => {
      context.linkThread(threadId, projectId, repo, id, "design");
      saveDesign(repo, id, parent, "writing", threadId);
    })();
    changed();
    return `Started the Design thread of ${issueLabel(id)}. Its build follows once the design is checked.`;
  }

  /** The Lead's request to start a subtask, or the issue itself when it has no sub-issues. */
  async function request(threadId: string, id: string, design: boolean): Promise<string> {
    const lead = leadBy(threadId);
    if (!lead) throw new Error("Only a Lead thread starts subtasks.");
    const { repo } = lead;
    return serial(repo, lead.issue, async () => {
      await refreshLimit();
      const issue = await trackerFor(repo).view(repo, lead.issue);
      const sub = issue.subIssues.find((candidate) => candidate.id === id);
      const split = issue.subIssues.length > 0;
      if (issue.aside) throw asideError(issue.id);
      const stage = issue.stage;
      // A repeated request for a finished build arrives when the card is already in Your review.
      if (!issue.open || (stage !== "building" && stage !== "review")) {
        throw new Error(`${issueLabel(issue.id)} is not in Building.`);
      }
      const refused = refusal(repo, issue, id);
      if (refused) throw new Error(refused);
      if (design) {
        if (!sub) throw new Error("An issue without sub-issues already has its design.");
        return startDesign(repo, sub, issue.id, lead.project_id);
      }
      const row = split ? subtaskRow(repo, id) : undefined;
      if (row?.design && row.design !== "approved" && row.design_thread && (await alive(row.design_thread))) {
        throw new Error(`The design of ${issueLabel(id)} is not approved yet.`);
      }
      const started = await context.startBuild(repo, sub ?? issue, split ? issue.id : null, lead.project_id);
      return started ? `Started the build of ${issueLabel(id)}.` : `${issueLabel(id)} already has a Build thread.`;
    });
  }

  /** `bb thruline ready` from a subtask's Design thread. Returns null for any other thread. */
  async function designReady(threadId: string, repo: string, id: string): Promise<string | null> {
    const found = subtaskRow(repo, id);
    if (!found || found.design_thread !== threadId) return null;
    const { parent } = found;
    const reply = await serial(repo, parent, async () => {
      await refuseAside(repo, parent);
      const row = subtaskRow(repo, id)!;
      if (row.design === "checking" || row.design === "approved") return `The design of ${issueLabel(id)} is already in.`;
      const live = new Set((await allThreads()).map((thread) => thread.id));
      const checker = designers(repo, parent).find((designer) => live.has(designer));
      db.transaction(() => {
        saveDesign(repo, id, parent, checker ? "checking" : "ask", threadId);
        if (checker) queueMessage(checker, checkMessage({ repo, id, parent }));
      })();
      changed();
      return checker
        ? `The design of ${issueLabel(id)} is being checked.`
        : `${issueLabel(parent)} has no Design thread, so the user has to approve the design of ${issueLabel(id)}.`;
    });
    await flush();
    return reply;
  }

  /** Starts a subtask whose checked or approved design has no build yet. Runs inside the issue's chain. */
  async function buildDesigned(repo: string, issue: IssueData, projectId: string): Promise<void> {
    if (!issue.open || issue.stage !== "building" || issue.subIssues.length === 0) return;
    await refreshLimit();
    for (const id of pick(repo, issue).active) {
      if (context.buildRow(repo, id) || subtaskRow(repo, id)?.design !== "approved") continue;
      const sub = issue.subIssues.find((candidate) => candidate.id === id)!;
      if (!refusal(repo, issue, id)) await context.startBuild(repo, sub, issue.id, projectId);
    }
  }

  /** The issue Design thread's answer about a subtask's design. */
  async function designChecked(threadId: string, id: string, check: DesignCheck): Promise<string> {
    const found = db
      .prepare(
        `SELECT s.repo, s.parent FROM subtasks s JOIN threads t ON t.repo = s.repo AND t.issue = s.parent
         WHERE t.thread_id = ? AND t.role = 'design' AND s.issue = ?`,
      )
      .get(threadId, id) as { repo: string; parent: string } | undefined;
    if (!found) throw new Error(`Only the issue's Design thread checks the design of ${issueLabel(id)}.`);
    const { repo, parent } = found;
    const reply = await serial(repo, parent, async () => {
      await refuseAside(repo, parent);
      const row = subtaskRow(repo, id)!;
      if (row.design === "approved" && check.result === "pass") return "Already recorded.";
      if (row.design !== "checking" || !row.design_thread) {
        throw new Error(`The design of ${issueLabel(id)} is not waiting for a check.`);
      }
      const design = ({ pass: "approved", revise: "writing", "changes-design": "ask" } as const)[check.result];
      db.transaction(() => {
        saveDesign(repo, id, parent, design, row.design_thread);
        if (check.result === "revise") {
          queueMessage(row.design_thread!, reviseMessage({ repo, id, parent }, check.reason));
        }
      })();
      changed();
      if (check.result === "pass") {
        // The check retries a build that cannot start now.
        try {
          const lead = leadRow(repo, parent);
          if (lead) await buildDesigned(repo, await trackerFor(repo).view(repo, parent), lead.project_id);
        } catch (error) {
          bb.log.warn(`build of ${repo}#${id} not started yet: ${String(error)}`);
        }
      }
      return "Recorded.";
    });
    await flush();
    return reply;
  }

  /** The user approves a subtask added since the design was approved, or a changed design. */
  async function approveSubtask(
    repo: string,
    parent: string,
    id: string,
    // Throws when the issue is not what the user approved.
    guard?: (issue: IssueData) => Promise<void>,
  ): Promise<void> {
    await serial(repo, parent, async () => {
      const issue = await trackerFor(repo).view(repo, parent);
      await guard?.(issue);
      if (!issue.subIssues.some((sub) => sub.id === id && sub.local)) {
        throw new Error(`${issueLabel(id)} is not a subtask of ${issueLabel(parent)}.`);
      }
      db.transaction(() => {
        markApproved(repo, id, parent);
        db.prepare(
          "UPDATE subtasks SET design = 'approved' WHERE repo = ? AND issue = ? AND design IN ('ask', 'checking')",
        ).run(repo, id);
      })();
      changed();
    });
  }

  /** What the plugin does for an issue without asking anyone, and telling the Lead when it is its turn. */
  async function tick(repo: string, issue: IssueData): Promise<void> {
    const lead = leadRow(repo, issue.id);
    const stage = issue.stage;
    if (!lead || !issue.open || (stage !== "building" && stage !== "review")) return;
    if (allCompleted(issue)) {
      await trackerFor(repo).close(repo, issue.id);
      changed();
      return;
    }
    if (stage !== "building") return;
    await buildDesigned(repo, issue, lead.project_id);
    const next = wanted(repo, issue);
    const told = new Set(lead.notified?.split(",") ?? []);
    const fresh = next.filter((id) => !told.has(id));
    if (fresh.length === 0) return;
    db.transaction(() => {
      queueMessage(lead.thread_id, nextMessage(fresh));
      db.prepare("UPDATE leads SET notified = ?, since = ? WHERE repo = ? AND issue = ?").run(
        next.join(","), Date.now(), repo, issue.id,
      );
    })();
  }

  /** The repository, issue and role of a thread working on a unit of work. */
  function unitThread(threadId: string, id: string) {
    return db
      .prepare("SELECT repo, role FROM threads WHERE thread_id = ? AND issue = ? AND role != 'lead'")
      .get(threadId, id) as { repo: string; role: string } | undefined;
  }

  async function question(threadId: string, id: string, text: string): Promise<string> {
    const thread = unitThread(threadId, id);
    if (!thread) throw new Error(`This thread does not work on ${issueLabel(id)}.`);
    const { repo, role } = thread;
    const parent = context.buildRow(repo, id)?.parent ?? subtaskRow(repo, id)?.parent ?? id;
    await refuseAside(repo, parent);
    const lead = await liveLead(repo, parent);
    if (!lead) throw new Error(`${issueLabel(id)} has no Lead to ask. Ask the user here.`);
    const sent = questions(repo, id).some((row) =>
      row.thread_id === threadId && row.text === text && row.lead === lead.thread_id);
    if (!sent) {
      db.transaction(() => {
        db.prepare(
          `INSERT OR REPLACE INTO questions (repo, issue, thread_id, parent, escalated, since, text, lead, consulted)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 0)`,
        ).run(repo, id, threadId, parent, Date.now(), text, lead.thread_id);
        queueMessage(lead.thread_id, questionMessage(id, role, text));
      })();
      changed();
    }
    await flush();
    return "Sent to the Lead. Wait for the answer.";
  }

  function asked(threadId: string, id: string): { lead: LeadRow; rows: QuestionRow[] } {
    const lead = leadBy(threadId);
    if (!lead) throw new Error("Only a Lead thread answers questions.");
    const rows = db
      .prepare("SELECT * FROM questions WHERE repo = ? AND issue = ? AND parent = ?")
      .all(lead.repo, id, lead.issue) as QuestionRow[];
    if (rows.length === 0) throw new Error(`Nobody has asked about ${issueLabel(id)}.`);
    return { lead, rows };
  }

  /** The questions the Lead may still settle: not those a live Design thread has. */
  async function own(threadId: string, id: string) {
    const { lead, rows } = asked(threadId, id);
    const consult = consults.consultRow(lead.repo, id);
    const reachable = consult !== undefined && (await alive(consult.thread_id));
    const mine = reachable ? rows.filter((row) => !row.consulted) : rows;
    if (mine.length === 0) throw new Error(`${issueLabel(id)} is with the Design thread. Wait for it.`);
    return { lead, rows: mine, abandoned: !reachable && consult !== undefined && consult.findings === null };
  }

  /** From the Lead, or from a Design thread clarifying the design. */
  async function answer(threadId: string, id: string, text: string, onParent = false): Promise<string> {
    if (!leadBy(threadId)) return consults.answer(threadId, id, text, onParent);
    if (onParent) throw new Error("Only a Design thread writes into the design.");
    const asking = asked(threadId, id).lead;
    await refuseAside(asking.repo, asking.issue);
    const { lead, rows, abandoned } = await own(threadId, id);
    db.transaction(() => {
      for (const row of rows) {
        queueMessage(row.thread_id, answerMessage(id, text));
        db.prepare("DELETE FROM questions WHERE repo = ? AND issue = ? AND thread_id = ?").run(
          lead.repo, id, row.thread_id,
        );
      }
      if (abandoned) db.prepare("DELETE FROM consults WHERE repo = ? AND issue = ?").run(lead.repo, id);
    })();
    changed();
    await flush();
    return "Answer sent.";
  }

  async function escalate(threadId: string, id: string, text: string): Promise<string> {
    if (!leadBy(threadId)) return consults.escalate(threadId, id, text);
    const { lead, rows } = await own(threadId, id);
    for (const row of rows) {
      db.prepare("UPDATE questions SET escalated = ? WHERE repo = ? AND issue = ? AND thread_id = ?").run(
        text, lead.repo, id, row.thread_id,
      );
    }
    changed();
    return "The user is shown that a question waits here. Ask it in this thread.";
  }

  /** The Lead passes a question about the design on to the Design thread. */
  async function consult(threadId: string, id: string, text: string): Promise<string> {
    const { lead } = asked(threadId, id);
    const { repo, issue: parent, project_id } = lead;
    const reply = await serial(repo, parent, async () => {
      await refuseAside(repo, parent);
      const { rows } = asked(threadId, id);
      return consults.ask(
        { repo, id, parent },
        project_id,
        text,
        rows.map((row) => row.thread_id),
        rows.some((row) => !row.consulted),
      );
    });
    await flush();
    return reply;
  }

  const escalated = (repo: string, id: string) => questions(repo, id).some((row) => row.escalated !== null);

  /** Why the issue as a whole needs the user because of its Lead or its questions, or null. */
  function blocker(repo: string, issue: IssueData, live: ReadonlyMap<string, LiveThread>): string | null {
    const lead = leadRow(repo, issue.id);
    const stage = issue.stage;
    if (!lead || (stage !== "building" && stage !== "review")) return null;
    const dropped = issue.subIssues.find((sub) => sub.state === "dropped");
    if (dropped) return `${issueLabel(dropped.id)} closed as not planned`;
    const thread = live.get(lead.thread_id);
    if (stage === "building") {
      if (!thread) return "Lead thread is gone";
      if (thread.state === "failed") return "Lead thread failed";
    }
    const asks = db.prepare("SELECT * FROM questions WHERE repo = ? AND parent = ?").all(repo, issue.id) as QuestionRow[];
    // Questions about a subtask show on its own row.
    if (escalated(repo, issue.id)) return QUESTION;
    const owed = [
      ...(stage === "building" && wanted(repo, issue).length > 0 ? [lead.since] : []),
      // One that went to the Design thread is not the Lead's to answer.
      ...asks.filter((row) => row.escalated === null && !row.consulted).map((row) => row.since),
    ];
    return thread && owed.length > 0 && context.stalled(thread, Math.min(...owed)) ? "Lead stalled" : null;
  }

  function subtaskState(
    repo: string,
    parent: string,
    sub: SubIssue,
    pr: PullRequest | undefined,
    live: ReadonlyMap<string, LiveThread>,
  ): SubtaskState {
    const { id, title: name } = sub;
    const state = { id, name, waiting: null, blocker: null, asking: null };
    if (sub.state !== "open") return { ...state, stage: "done" };
    if (!sub.local) return { ...state, stage: "building", waiting: waitingOn(sub) };
    // Until approved it is shown like a design waiting in Ready.
    if (!isApproved(repo, id, parent)) return { ...state, stage: "ready" };
    const pending = consults.pending(repo, id, live);
    const asking = pending?.asking ?? null;
    const build = context.buildRow(repo, id);
    if (build) {
      const stage = context.reviewedPr(build, pr) ? "review" : "building";
      return { ...state, stage, asking, blocker: context.blocker(repo, id, stage, pr, live), waiting: pending?.waiting ?? null };
    }
    const row = subtaskRow(repo, id);
    if (row?.design && row.design !== "approved") {
      const stage = "talking";
      if (pending?.blocker) return { ...state, stage, asking, blocker: pending.blocker };
      if (row.design === "ask") return { ...state, stage, blocker: "Design change needs your approval" };
      if (pending) return { ...state, stage, asking, waiting: pending.waiting };
      const designer = live.get(row.design_thread!);
      if (row.design === "writing") {
        if (!designer) return { ...state, stage, blocker: "Design thread is gone" };
        // Waiting for an answer is not stalling.
        const unanswered = questions(repo, id).length > 0;
        if (!unanswered && context.stalled(designer, row.since)) return { ...state, stage, blocker: "Design stalled" };
        return { ...state, stage };
      }
      const checker = designers(repo, parent).map((designer) => live.get(designer)).find((thread) => thread !== undefined);
      // The user can approve the design when the check will not come.
      if (!checker || context.stalled(checker, row.since)) return { ...state, stage, blocker: "Design check stalled" };
      return { ...state, stage, waiting: "Checking design" };
    }
    return {
      ...state, stage: "building", asking, blocker: pending?.blocker ?? null,
      waiting: pending?.waiting ?? waitingOn(sub) ?? "Not started",
    };
  }

  return {
    leadRow, liveLead, saveLead, approveSubtasks, wanted, refreshLimit, queueMessage, flush, request, designReady, designChecked,
    approveSubtask, isApproved, tick, question, answer, escalate, consult, blocker, subtaskState, designers, consults,
  };
}
