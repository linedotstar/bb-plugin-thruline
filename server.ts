// Thruline backend. GitHub issue labels own each card's stage and sub-issues are
// its subtasks; the plugin database remembers which threads are tracked, what they
// link to and what the automation in lib/flow.ts has already done.
import { PluginCliError, cliCommand, defineCli, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  LINK_ROLES, OPEN_STAGES, isOnBoard, repoFromRemote, stageOf, threadNote, threadState,
  type IssueData, type LinkRole, type Role,
} from "./lib/board";
import { MIGRATIONS, createFlow } from "./lib/flow";
import { createQueue } from "./lib/queue";
import { execGh, github, type RunGh } from "./lib/github";

const CHANGED = "changed";
const MAX_FINDINGS = 30_000;

const threadRef = z.object({
  threadId: z.string(),
  title: z.string(),
  state: z.enum(["waiting", "failed", "working", "idle"]),
});
const cardThread = threadRef.extend({ role: z.enum([...LINK_ROLES, "lead", "helper"]) });
const pullRequest = z.object({
  number: z.number(),
  url: z.string(),
  state: z.enum(["draft", "open", "merged"]),
  checks: z.enum(["failing", "pending", "ok"]),
  changesRequested: z.boolean(),
  head: z.string(),
  baseSha: z.string(),
  fork: z.boolean(),
});
const subtask = z.object({
  number: z.number(),
  name: z.string(),
  stage: z.enum([...OPEN_STAGES, "done"]),
  queued: z.number().nullable(),
  threads: z.array(cardThread),
  pr: pullRequest.nullable(),
  // The commit last handed to review passed it.
  reviewPassed: z.boolean(),
  blocker: z.string().nullable(),
  // Why nothing is happening yet, when the user has nothing to do about it.
  waiting: z.string().nullable(),
});
const card = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  stage: z.enum([...OPEN_STAGES, "done"]),
  threads: z.array(cardThread),
  pr: pullRequest.nullable(),
  reviewPassed: z.boolean(),
  // Why the card needs the user, when the automation is stuck.
  blocker: z.string().nullable(),
  // Place in the build queue, 1 being next.
  queued: z.number().nullable(),
  // Sub-issues, once the design is approved. Empty when there are none to show.
  subtasks: z.array(subtask),
});
export type Card = z.infer<typeof card>;
export type ThreadRef = z.infer<typeof threadRef>;
export type CardThread = z.infer<typeof cardThread>;

const repoName = z.string().regex(/^[\w.-]+\/[\w.-]+$/);
const issueNumber = z.number().int().positive();
const ok = z.object({ ok: z.literal(true) });

export const rpcContract = defineRpcContract({
  projects: {
    input: z.null(),
    output: z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), repo: z.string() })) }),
  },
  // boardId is the project whose board shows the thread; null when every board does.
  tracked: {
    input: z.null(),
    output: z.object({ threads: z.array(z.object({ threadId: z.string(), boardId: z.string().nullable() })) }),
  },
  board: {
    input: z.object({ projectId: z.string() }),
    output: z.object({
      repo: z.string(),
      // Open issues in priority order, then closed ones.
      cards: z.array(card),
      // Tracked threads with no issue yet.
      inbox: z.array(threadRef),
      // Open issues that are not on the board, offered when attaching.
      offBoard: z.array(z.object({ number: z.number(), title: z.string() })),
      // Recent threads that are not tracked.
      recent: z.array(threadRef),
      // Other boards that hold tracked threads, so none of them go unnoticed.
      elsewhere: z.array(z.object({ projectId: z.string(), name: z.string(), count: z.number() })),
    }),
  },
  track: { input: z.object({ threadId: z.string() }), output: ok },
  dismiss: { input: z.object({ threadId: z.string() }), output: ok },
  promote: {
    // projectId picks the repository for a thread whose own project has none.
    input: z.object({
      threadId: z.string(),
      projectId: z.string(),
      title: z.string().trim().min(1).max(200),
      body: z.string().max(20_000),
    }),
    output: z.object({ number: z.number() }),
  },
  attach: {
    input: z.object({ threadId: z.string(), projectId: z.string(), number: issueNumber, role: z.enum(LINK_ROLES) }),
    output: ok,
  },
  approve: {
    input: z.object({ projectId: z.string(), number: issueNumber }),
    // Null while the build waits in the queue for a slot.
    output: z.object({ threadId: z.string().nullable() }),
  },
  // A sub-issue added since the design was approved, or with a changed design.
  approveSubtask: {
    input: z.object({ repo: repoName, parent: issueNumber, number: issueNumber }),
    output: ok,
  },
  // Gives an issue the priority of the target.
  reorder: {
    input: z.object({ repo: repoName, number: issueNumber, target: issueNumber }),
    output: ok,
  },
  move: {
    input: z.object({ repo: repoName, number: issueNumber, stage: z.enum(OPEN_STAGES) }),
    output: ok,
  },
});

interface Row {
  thread_id: string;
  project_id: string;
  repo: string | null;
  issue: number | null;
  role: LinkRole | "lead";
}

export function createThruline(runGh: RunGh) {
  return function thruline(bb: BbPluginApi) {
    const gh = github(runGh);
    const db = bb.storage.database();
    bb.storage.migrate(db, [
      `CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        repo TEXT,
        issue INTEGER,
        tracked INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `ALTER TABLE threads ADD COLUMN role TEXT NOT NULL DEFAULT 'design'`,
      ...MIGRATIONS,
    ]);
    const settings = bb.settings.define({
      buildLimit: {
        type: "number",
        label: "Builds at a time",
        description: "How many approved issues are built at once in each repository.",
        default: 1,
      },
      buildProvider: {
        type: "string",
        label: "Build provider",
        description: "Provider id for build threads (see `bb provider list`).",
        default: "claude-code",
      },
      buildModel: {
        type: "string",
        label: "Build model",
        description: "Leave empty for the provider's default.",
        default: "",
      },
      reviewProvider: {
        type: "string",
        label: "Review provider",
        description: "Provider id for review threads (see `bb provider list`).",
        default: "codex",
      },
      reviewModel: {
        type: "string",
        label: "Review model",
        description: "Leave empty for the provider's default.",
        default: "",
      },
      leadProvider: {
        type: "string",
        label: "Lead provider",
        description: "Provider id for Lead and subtask Design threads (see `bb provider list`).",
        default: "claude-code",
      },
      leadModel: {
        type: "string",
        label: "Lead model",
        description: "Leave empty for the provider's default.",
        default: "",
      },
    });

    const changed = () => bb.realtime.publish(CHANGED, {});
    const trackedRows = () =>
      db.prepare("SELECT * FROM threads WHERE tracked = 1 ORDER BY updated_at DESC").all() as Row[];
    const rowFor = (threadId: string) =>
      db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId) as Row | undefined;

    async function projects() {
      const all = await bb.sdk.projects.list();
      return all.flatMap((project) => {
        const repo = repoFromRemote(project.gitRemoteUrl);
        const hostId = (project.sources?.find((source) => source.isDefault) ?? project.sources?.[0])?.hostId;
        return repo ? [{ id: project.id, name: project.name, repo, hostId }] : [];
      });
    }

    async function repoFor(projectId: string): Promise<string | null> {
      return (await projects()).find((project) => project.id === projectId)?.repo ?? null;
    }

    async function track(threadId: string): Promise<void> {
      const thread = await bb.sdk.threads.get({ threadId });
      const repo = await repoFor(thread.projectId);
      db.prepare(
        `INSERT INTO threads (thread_id, project_id, repo, issue, tracked, updated_at)
         VALUES (?, ?, ?, NULL, 1, ?)
         ON CONFLICT(thread_id) DO UPDATE SET tracked = 1, repo = COALESCE(threads.repo, excluded.repo),
           updated_at = excluded.updated_at`,
      ).run(threadId, thread.projectId, repo, Date.now());
      changed();
    }

    /** The tracked, not-yet-linked row for a thread, with its repository. */
    async function inboxRow(threadId: string, projectId: string): Promise<Row & { repo: string }> {
      const row = rowFor(threadId);
      if (!row) throw new Error("Track this thread first.");
      const repo = row.repo ?? (await repoFor(row.project_id)) ?? (await repoFor(projectId));
      if (!repo) throw new Error("That project has no GitHub repository.");
      return { ...row, repo };
    }

    function link(threadId: string, repo: string, number: number, role: LinkRole): void {
      db.prepare("UPDATE threads SET repo = ?, issue = ?, role = ?, tracked = 1, updated_at = ? WHERE thread_id = ?").run(
        repo, number, role, Date.now(), threadId,
      );
      changed();
    }

    // One GitHub write per thread at a time, so a double click cannot create two issues.
    const busy = new Set<string>();
    async function once<T>(key: string, work: () => Promise<T>): Promise<T> {
      if (busy.has(key)) throw new Error("Still working on this thread.");
      busy.add(key);
      try {
        return await work();
      } finally {
        busy.delete(key);
      }
    }

    async function allThreads() {
      const limit = 200;
      const found = [];
      for (let offset = 0; ; offset += limit) {
        const page = await bb.sdk.threads.list({ archived: false, limit, offset });
        found.push(...page);
        if (page.length < limit) return found;
      }
    }

    const queue = createQueue(db);
    const flow = createFlow({
      queue,
      async buildLimit() {
        return Math.max(1, Math.floor((await settings.get()).buildLimit) || 1);
      },
      bb,
      gh,
      db,
      projects,
      allThreads,
      changed,
      async builder() {
        const { buildProvider, buildModel } = await settings.get();
        return { providerId: buildProvider.trim(), model: buildModel.trim() };
      },
      async reviewer() {
        const { reviewProvider, reviewModel } = await settings.get();
        return { providerId: reviewProvider.trim(), model: reviewModel.trim() };
      },
      async leader() {
        const { leadProvider, leadModel } = await settings.get();
        return { providerId: leadProvider.trim(), model: leadModel.trim() };
      },
    });
    bb.background.schedule("check", "* * * * *", () => flow.check());

    async function board(projectId: string) {
      const all = await projects();
      const project = all.find((candidate) => candidate.id === projectId);
      if (!project) throw new Error("That project has no GitHub repository.");
      const [open, closed, prs, threads] = await Promise.all([
        gh.list(project.repo, "open", 200),
        gh.list(project.repo, "closed", 30),
        gh.pullRequests(project.repo),
        allThreads(),
      ]);
      const live = new Map(
        threads.map((thread) => [
          thread.id,
          {
            thread,
            updatedAt: thread.updatedAt,
            state: threadState(thread),
            ref: {
              threadId: thread.id,
              title: thread.title ?? thread.titleFallback ?? "Untitled thread",
              state: threadState(thread),
            },
          },
        ]),
      );
      const rows = trackedRows();
      const trackedIds = new Set(rows.map((row) => row.thread_id));
      // Untracked descendants of a linked thread follow its card.
      const helpers = (parents: Set<string>) => {
        const found = [];
        // A Set visits entries added while it is being walked.
        for (const parent of parents) {
          for (const { thread, ref } of live.values()) {
            if (thread.parentThreadId !== parent || thread.visibility === "hidden") continue;
            if (parents.has(thread.id) || trackedIds.has(thread.id)) continue;
            parents.add(thread.id);
            found.push({ ...ref, role: "helper" as const });
          }
        }
        return found;
      };
      const linked = (number: number) => {
        const direct = rows.flatMap((row) => {
          const found = row.repo === project.repo && row.issue === number ? live.get(row.thread_id) : undefined;
          return found ? [{ ...found.ref, role: row.role as Role }] : [];
        });
        return [...direct, ...helpers(new Set(direct.map((thread) => thread.threadId)))];
      };
      // Sub-issues are rows under their issue, never issues of their own.
      const top = (issues: IssueData[]) => issues.filter((issue) => issue.parent === null);
      const issues = top(open);
      queue.rank(project.repo, issues.filter(isOnBoard).map((issue) => issue.number));
      const rank = new Map(queue.order(project.repo).map((number, index) => [number, index]));
      const ready = new Set(issues.filter((issue) => stageOf(issue) === "ready").map((issue) => issue.number));
      const waiting = queue.approved(project.repo).map((approval) => approval.issue).filter((number) => ready.has(number));
      const ordered = [...issues].sort((a, b) => (rank.get(a.number) ?? 0) - (rank.get(b.number) ?? 0));
      /** The issue's sub-issues, once there is an approval for them to show. */
      const subtasksOf = (issue: IssueData) => {
        const approved = flow.lead.leadRow(project.repo, issue.number) !== undefined;
        if (!approved) return [];
        return issue.subIssues.map((sub) => {
          const pr = prs.get(sub.number);
          return {
            ...flow.lead.subtaskState(project.repo, issue.number, sub, pr, live),
            queued: null,
            threads: linked(sub.number),
            pr: pr ?? null,
            reviewPassed: flow.reviewPassed(project.repo, sub.number),
          };
        });
      };
      const cards = [...ordered, ...top(closed)].flatMap((issue) => {
        const stage = stageOf(issue);
        const { number, title, url } = issue;
        if (!stage) return [];
        const pr = prs.get(number);
        const blocker = flow.cardBlocker(project.repo, issue, stage, pr, live);
        const queued = waiting.includes(number) ? waiting.indexOf(number) + 1 : null;
        const subtasks = subtasksOf(issue);
        const reviewPassed = flow.reviewPassed(project.repo, number);
        const threads = linked(number);
        return [{ number, title, url, stage, threads, pr: pr ?? null, reviewPassed, blocker, queued, subtasks }];
      });
      // A thread with no repository has nowhere else to appear, so every board shows it.
      const inbox = rows.flatMap((row) => {
        const found = row.issue === null && (row.repo === project.repo || row.repo === null)
          ? live.get(row.thread_id)
          : undefined;
        return found ? [found.ref] : [];
      });
      const recent = [...live.values()]
        .filter(({ thread }) =>
          // Like the inbox, include threads whose project has no board of its own.
          (thread.projectId === projectId || !all.some((other) => other.id === thread.projectId)) &&
          !trackedIds.has(thread.id) &&
          !thread.parentThreadId &&
          !thread.originPluginId &&
          thread.visibility !== "hidden")
        .sort((a, b) => b.thread.updatedAt - a.thread.updatedAt)
        .slice(0, 50)
        .map(({ ref }) => ref);
      const offBoard = issues.filter((issue) => !isOnBoard(issue)).map(({ number, title }) => ({ number, title }));
      const elsewhere = all.flatMap((other) => {
        if (other.repo === project.repo) return [];
        const count = rows.filter((row) => row.repo === other.repo && live.has(row.thread_id)).length;
        return count > 0 ? [{ projectId: other.id, name: other.name, count }] : [];
      });
      return { repo: project.repo, cards, inbox, offBoard, recent, elsewhere };
    }

    async function requireProject(repo: string): Promise<void> {
      if (!(await projects()).some((project) => project.repo === repo)) {
        throw new Error("That repository does not belong to a bb project.");
      }
    }

    bb.rpc.register(rpcContract, {
      async projects() {
        return { projects: await projects() };
      },
      async tracked() {
        const all = await projects();
        return {
          threads: trackedRows().map((row) => ({
            threadId: row.thread_id,
            boardId: all.find((project) => project.repo === row.repo)?.id ?? null,
          })),
        };
      },
      board({ projectId }) {
        return board(projectId);
      },
      async track({ threadId }) {
        await track(threadId);
        return { ok: true as const };
      },
      dismiss({ threadId }) {
        db.prepare("UPDATE threads SET tracked = 0, updated_at = ? WHERE thread_id = ?").run(Date.now(), threadId);
        changed();
        return { ok: true as const };
      },
      promote({ threadId, projectId, title, body }) {
        return once(threadId, async () => {
          const row = await inboxRow(threadId, projectId);
          if (row.issue !== null) return { number: row.issue };
          const text = [body.trim(), threadNote(threadId)].filter(Boolean).join("\n\n");
          const number = await gh.create(row.repo, title, text);
          queue.rank(row.repo, [number]);
          link(threadId, row.repo, number, "design");
          await flow.sendRole(threadId, "design", { repo: row.repo, number });
          return { number };
        });
      },
      attach({ threadId, projectId, number, role }) {
        return once(threadId, async () => {
          const row = await inboxRow(threadId, projectId);
          if (row.issue === number) return { ok: true as const };
          if (row.issue !== null) throw new Error(`This thread is already linked to #${row.issue}.`);
          return flow.serial(row.repo, number, async () => {
            const issue = await gh.view(row.repo, number);
            if (issue.state !== "OPEN") throw new Error(`#${number} is closed.`);
            if (issue.parent !== null) throw new Error(`#${number} is a sub-issue of #${issue.parent}. Attach to that one.`);
            if (role !== "design" && issue.subIssues.length > 0) {
              throw new Error(`#${number} has sub-issues, which get their own ${role} threads.`);
            }
            if (role === "build" && (await flow.liveBuild(row.repo, number))) {
              throw new Error(`#${number} already has a Build thread.`);
            }
            if (!isOnBoard(issue)) await gh.setStage(row.repo, number, "talking");
            queue.rank(row.repo, [number]);
            await gh.comment(row.repo, number, threadNote(threadId));
            link(threadId, row.repo, number, role);
            if (role === "build") flow.adoptBuild(row.repo, number, threadId, row.project_id);
            await flow.sendRole(threadId, role, { repo: row.repo, number });
            return { ok: true as const };
          });
        });
      },
      async approve({ projectId, number }) {
        const repo = await repoFor(projectId);
        if (!repo) throw new Error("That project has no GitHub repository.");
        return flow.approve(projectId, repo, number);
      },
      async approveSubtask({ repo, parent, number }) {
        await requireProject(repo);
        await flow.approveSubtask(repo, parent, number);
        return { ok: true as const };
      },
      async move({ repo, number, stage }) {
        await requireProject(repo);
        await flow.move(repo, number, stage);
        return { ok: true as const };
      },
      async reorder({ repo, number, target }) {
        await requireProject(repo);
        queue.move(repo, number, target);
        changed();
        // A build that keeps failing can be moved down to let the others start.
        await flow.startNext(repo);
        return { ok: true as const };
      },
    });

    /** The subtasks of an issue as the Lead sees them. */
    async function status(repo: string, number: number): Promise<string> {
      const [issue, prs, threads] = await Promise.all([gh.view(repo, number), gh.pullRequests(repo), allThreads()]);
      const live = new Map(threads.map((t) => [t.id, { state: threadState(t), updatedAt: t.updatedAt }]));
      if (issue.subIssues.length === 0) return `#${number} has no sub-issues: it is built as one pull request.`;
      return issue.subIssues
        .map((sub) => {
          const pr = prs.get(sub.number);
          const { stage, blocker, waiting } = flow.lead.subtaskState(repo, number, sub, pr, live);
          const says = stage === "done" ? "closed"
            : stage === "ready" ? "waits for the user's approval"
            : blocker ?? waiting ?? { talking: "being designed", building: "being built", review: "PR ready for the user" }[stage];
          return `#${sub.number} ${says}${pr ? ` (PR #${pr.number} ${pr.state})` : ""}`;
        })
        .join("\n");
    }

    /** The repository an agent's command is about: its thread's, else its project's. */
    async function callerRepo(ctx: { threadId?: string; projectId?: string }): Promise<string> {
      const repo = (ctx.threadId ? rowFor(ctx.threadId)?.repo : null) ??
        (ctx.projectId ? await repoFor(ctx.projectId) : null);
      if (!repo) throw new PluginCliError("Run this from a thread in a project with a GitHub repository.");
      return repo;
    }
    const issueArgument = (value: string): number => {
      const parsed = issueNumber.safeParse(Number(value.replace(/^#/, "")));
      if (!parsed.success) throw new PluginCliError(`"${value}" is not an issue number.`);
      return parsed.data;
    };
    const positionals = [{ name: "issue", description: "GitHub issue number", required: true }] as const;
    const textPositionals = [...positionals, { name: "text", description: "The text, in quotes", required: true }] as const;
    const failed = (error: unknown): never => {
      throw new PluginCliError(error instanceof Error ? error.message : String(error));
    };
    const thread = (ctx: { threadId?: string }): string => {
      if (!ctx.threadId) throw new PluginCliError("Run this from a thread.");
      return ctx.threadId;
    };
    const reply = async (work: Promise<string>) => ({ exitCode: 0, stdout: await work.catch(failed) });
    /** A command that passes an issue number and a text from the calling thread. */
    const textCommand = (summary: string, send: (threadId: string, number: number, text: string) => Promise<string>) =>
      cliCommand({
        summary,
        positionals: textPositionals,
        async run(input, ctx) {
          const number = issueArgument(input.positionals.issue);
          return reply(send(thread(ctx), number, input.positionals.text));
        },
      });

    bb.cli.register(
      defineCli({
        name: "thruline",
        summary: "Report progress on a Thruline issue",
        commands: {
          ready: cliCommand({
            summary: "Report that a design is written in the issue or sub-issue",
            positionals,
            async run(input, ctx) {
              const number = issueArgument(input.positionals.issue);
              const repo = await callerRepo(ctx);
              const subtask = ctx.threadId
                ? await flow.lead.designReady(ctx.threadId, repo, number).catch(failed)
                : null;
              if (subtask) return { exitCode: 0, stdout: subtask };
              await flow.ready(repo, number).catch(failed);
              return { exitCode: 0, stdout: `#${number} is in Ready, waiting for approval.` };
            },
          }),
          status: cliCommand({
            summary: "List an issue's subtasks in order",
            positionals,
            async run(input, ctx) {
              const number = issueArgument(input.positionals.issue);
              const repo = await callerRepo(ctx);
              return reply(status(repo, number));
            },
          }),
          start: cliCommand({
            summary: "Start a subtask, from the Lead thread",
            positionals,
            options: { design: { type: "boolean", description: "Give it a detailed design first" } },
            async run(input, ctx) {
              const number = issueArgument(input.positionals.issue);
              return reply(flow.lead.request(thread(ctx), number, Boolean(input.options.design)));
            },
          }),
          check: cliCommand({
            summary: "Report on a subtask's design, from the issue's Design thread",
            positionals,
            options: {
              pass: { type: "boolean", description: "It fits the approved design" },
              revise: { type: "string", description: "What its Design thread has to fix" },
              "changes-design": { type: "boolean", description: "It changes the approved design" },
            },
            async run(input, ctx) {
              const number = issueArgument(input.positionals.issue);
              const { pass, revise, "changes-design": changes } = input.options;
              if ([pass, revise, changes].filter(Boolean).length !== 1) {
                throw new PluginCliError("Give exactly one of --pass, --revise or --changes-design.");
              }
              const check = revise
                ? { result: "revise" as const, reason: revise }
                : { result: pass ? ("pass" as const) : ("changes-design" as const) };
              return reply(flow.lead.designChecked(thread(ctx), number, check));
            },
          }),
          question: textCommand("Ask the Lead, from a subtask's thread", flow.lead.question),
          answer: textCommand("Answer a subtask's question, from the Lead thread", flow.lead.answer),
          escalate: textCommand("Pass a question on to the user, from the Lead thread", flow.lead.escalate),
          submit: cliCommand({
            summary: "Hand a commit to review before pushing it, from the Build thread",
            positionals,
            options: { commit: { type: "string", description: "The full id of the commit to review" } },
            async run(input, ctx) {
              const { commit } = input.options;
              if (!commit) throw new PluginCliError("Give --commit.");
              const number = issueArgument(input.positionals.issue);
              return reply(flow.submit(thread(ctx), number, commit));
            },
          }),
          verdict: cliCommand({
            summary: "Report a review result, from the review thread",
            positionals,
            options: {
              commit: { type: "string", description: "The commit that was reviewed" },
              pass: { type: "boolean", description: "No blocking findings" },
              blocking: { type: "boolean", description: "There are blocking findings" },
              findings: { type: "string", description: "What the review found" },
            },
            async run(input, ctx) {
              const { commit, pass, blocking } = input.options;
              const findings = input.options.findings?.trim();
              if (!ctx.threadId) throw new PluginCliError("Run this from the review thread.");
              if (!commit || Boolean(pass) === Boolean(blocking)) {
                throw new PluginCliError("Give --commit and exactly one of --pass or --blocking.");
              }
              if (!findings) throw new PluginCliError("Give the findings with --findings, or say there are none.");
              // They are posted as one GitHub comment, which has a size limit.
              if (findings.length > MAX_FINDINGS) {
                throw new PluginCliError(`Keep the findings under ${MAX_FINDINGS} characters.`);
              }
              const number = issueArgument(input.positionals.issue);
              return reply(flow.verdict(ctx.threadId, number, commit, pass ? "pass" : "blocking", findings));
            },
          }),
        },
      }),
    );

    // Helpers have no row of their own, so their parent's row counts.
    const onBoard = (thread: { id: string; parentThreadId: string | null }) =>
      rowFor(thread.id) !== undefined || (thread.parentThreadId !== null && rowFor(thread.parentThreadId) !== undefined);
    for (const event of [
      "thread.created", "thread.active", "thread.idle", "thread.failed", "thread.archived", "thread.unarchived",
      "interaction.pending",
    ] as const) {
      bb.events.on(event, ({ thread }) => {
        if (onBoard(thread)) changed();
      });
    }
    bb.events.on("thread.deleted", ({ thread }) => {
      if (db.prepare("DELETE FROM threads WHERE thread_id = ?").run(thread.id).changes > 0) changed();
    });
  };
}

export default createThruline(execGh);
