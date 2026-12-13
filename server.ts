// Thruline backend. The issue tracker owns each card's stage and its sub-issues
// are its subtasks; the plugin database remembers which threads are tracked, what they
// link to and what the automation in lib/flow.ts has already done.
import { PluginCliError, cliCommand, defineCli, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  LINK_ROLES, OPEN_STAGES, threadState,
  type LinkRole, type Role,
} from "./lib/board";
import { githubCodeHost, repoFromRemote } from "./lib/codehost";
import { MIGRATIONS, createFlow } from "./lib/flow";
import { createQueue } from "./lib/queue";
import { createReads, execGh, type RunGh } from "./lib/gh";
import { githubTracker, isIssueId, parseIssueId, threadNote, type IssueData } from "./lib/tracker";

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
  id: z.string(),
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
  id: z.string(),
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
const issueId = z.string().refine(isIssueId, "Not an issue ID");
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
      // Open issues with no stage that the user can import, newest first.
      issues: z.array(z.object({
        id: z.string(), title: z.string(), url: z.string(), author: z.string(), createdAt: z.string(),
      })),
      // Open issues that are not on the board, offered when attaching.
      offBoard: z.array(z.object({ id: z.string(), title: z.string() })),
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
    output: z.object({ id: z.string() }),
  },
  attach: {
    input: z.object({ threadId: z.string(), projectId: z.string(), id: issueId, role: z.enum(LINK_ROLES) }),
    output: ok,
  },
  approve: {
    input: z.object({ projectId: z.string(), id: issueId }),
    // Null while the build waits in the queue for a slot.
    output: z.object({ threadId: z.string().nullable() }),
  },
  // Importing an issue written outside Thruline.
  design: {
    input: z.object({ projectId: z.string(), id: issueId }),
    output: z.object({ threadId: z.string() }),
  },
  readyAsIs: { input: z.object({ projectId: z.string(), id: issueId }), output: ok },
  dismissIssue: { input: z.object({ repo: repoName, id: issueId }), output: ok },
  // A sub-issue added since the design was approved, or with a changed design.
  approveSubtask: {
    input: z.object({ repo: repoName, parent: issueId, id: issueId }),
    output: ok,
  },
  // Gives an issue the priority of the target.
  reorder: {
    input: z.object({ repo: repoName, id: issueId, target: issueId }),
    output: ok,
  },
  move: {
    input: z.object({ repo: repoName, id: issueId, stage: z.enum(OPEN_STAGES) }),
    output: ok,
  },
});

interface Row {
  thread_id: string;
  project_id: string;
  repo: string | null;
  issue: string | null;
  role: LinkRole | "lead";
}

export function createThruline(runGh: RunGh) {
  return function thruline(bb: BbPluginApi) {
    const reads = createReads();
    // Tests provide a command-shaped fake that only knows the GraphQL fixture.
    const rest = runGh === execGh;
    const tracker = githubTracker(runGh, reads, rest);
    const codeHost = githubCodeHost(runGh, reads, rest);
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
        description: "Provider id for Lead threads and the Design threads Thruline starts (see `bb provider list`).",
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

    function link(threadId: string, repo: string, id: string, role: LinkRole): void {
      db.prepare("UPDATE threads SET repo = ?, issue = ?, role = ?, tracked = 1, updated_at = ? WHERE thread_id = ?").run(
        repo, id, role, Date.now(), threadId,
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
      tracker,
      codeHost,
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
        tracker.list(project.repo, "open", 200),
        tracker.list(project.repo, "closed", 30),
        codeHost.pullRequests(project.repo),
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
      const linked = (id: string) => {
        const direct = rows.flatMap((row) => {
          const found = row.repo === project.repo && row.issue === id ? live.get(row.thread_id) : undefined;
          return found ? [{ ...found.ref, role: row.role as Role }] : [];
        });
        return [...direct, ...helpers(new Set(direct.map((thread) => thread.threadId)))];
      };
      // Sub-issues are rows under their issue, never issues of their own.
      const top = (issues: IssueData[]) => issues.filter((issue) => issue.parent === null);
      const issues = top(open);
      queue.rank(project.repo, issues.filter((issue) => issue.onBoard).map((issue) => issue.id));
      const rank = new Map(queue.order(project.repo).map((id, index) => [id, index]));
      const ready = new Set(issues.filter((issue) => issue.stage === "ready").map((issue) => issue.id));
      const waiting = queue.approved(project.repo).map((approval) => approval.issue).filter((id) => ready.has(id));
      const ordered = [...issues].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
      /** The issue's sub-issues, once there is an approval for them to show. */
      const subtasksOf = (issue: IssueData) => {
        const approved = flow.lead.leadRow(project.repo, issue.id) !== undefined;
        if (!approved) return [];
        return issue.subIssues.map((sub) => {
          const pr = prs.get(sub.id);
          return {
            ...flow.lead.subtaskState(project.repo, issue.id, sub, pr, live),
            queued: null,
            threads: linked(sub.id),
            pr: pr ?? null,
            reviewPassed: flow.reviewPassed(project.repo, sub.id),
          };
        });
      };
      const cards = [...ordered, ...top(closed)].flatMap((issue) => {
        const { stage } = issue;
        const { id, title, url } = issue;
        if (!stage) return [];
        const pr = prs.get(id);
        const blocker = flow.cardBlocker(project.repo, issue, stage, pr, live);
        const queued = waiting.includes(id) ? waiting.indexOf(id) + 1 : null;
        const subtasks = subtasksOf(issue);
        const reviewPassed = flow.reviewPassed(project.repo, id);
        const threads = linked(id);
        return [{ id, title, url, stage, threads, pr: pr ?? null, reviewPassed, blocker, queued, subtasks }];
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
      const offBoard = issues.filter((issue) => !issue.onBoard).map(({ id, title }) => ({ id, title }));
      const hidden = flow.dismissed(project.repo);
      const importable = issues
        .filter((issue) => issue.stage === null && !hidden.has(issue.id))
        .map(({ id, title, url, author, createdAt }) => ({ id, title, url, author, createdAt }));
      const elsewhere = all.flatMap((other) => {
        if (other.repo === project.repo) return [];
        const count = rows.filter((row) => row.repo === other.repo && live.has(row.thread_id)).length;
        return count > 0 ? [{ projectId: other.id, name: other.name, count }] : [];
      });
      return { repo: project.repo, cards, inbox, issues: importable, offBoard, recent, elsewhere };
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
          if (row.issue !== null) return { id: row.issue };
          const text = [body.trim(), threadNote(threadId)].filter(Boolean).join("\n\n");
          const id = await tracker.create(row.repo, title, text);
          queue.rank(row.repo, [id]);
          link(threadId, row.repo, id, "design");
          await flow.sendRole(threadId, "design", { repo: row.repo, id });
          return { id };
        });
      },
      attach({ threadId, projectId, id, role }) {
        return once(threadId, async () => {
          const row = await inboxRow(threadId, projectId);
          if (row.issue === id) return { ok: true as const };
          if (row.issue !== null) throw new Error(`This thread is already linked to #${row.issue}.`);
          return flow.serial(row.repo, id, async () => {
            const issue = await tracker.view(row.repo, id);
            if (!issue.open) throw new Error(`#${id} is closed.`);
            if (issue.parent !== null) throw new Error(`#${id} is a sub-issue of #${issue.parent}. Attach to that one.`);
            if (role !== "design" && issue.subIssues.length > 0) {
              throw new Error(`#${id} has sub-issues, which get their own ${role} threads.`);
            }
            if (role === "build" && (await flow.liveBuild(row.repo, id))) {
              throw new Error(`#${id} already has a Build thread.`);
            }
            if (!issue.onBoard) await tracker.setStage(row.repo, id, "talking");
            queue.rank(row.repo, [id]);
            await tracker.comment(row.repo, id, threadNote(threadId));
            link(threadId, row.repo, id, role);
            if (role === "build") flow.adoptBuild(row.repo, id, threadId, row.project_id);
            await flow.sendRole(threadId, role, { repo: row.repo, id });
            return { ok: true as const };
          });
        });
      },
      async design({ projectId, id }) {
        const repo = await repoFor(projectId);
        if (!repo) throw new Error("That project has no GitHub repository.");
        return flow.design(projectId, repo, id);
      },
      async readyAsIs({ projectId, id }) {
        const repo = await repoFor(projectId);
        if (!repo) throw new Error("That project has no GitHub repository.");
        await flow.readyAsIs(repo, id);
        return { ok: true as const };
      },
      async dismissIssue({ repo, id }) {
        await requireProject(repo);
        flow.dismiss(repo, id);
        return { ok: true as const };
      },
      async approve({ projectId, id }) {
        const repo = await repoFor(projectId);
        if (!repo) throw new Error("That project has no GitHub repository.");
        return flow.approve(projectId, repo, id);
      },
      async approveSubtask({ repo, parent, id }) {
        await requireProject(repo);
        await flow.approveSubtask(repo, parent, id);
        return { ok: true as const };
      },
      async move({ repo, id, stage }) {
        await requireProject(repo);
        await flow.move(repo, id, stage);
        return { ok: true as const };
      },
      async reorder({ repo, id, target }) {
        await requireProject(repo);
        queue.move(repo, id, target);
        changed();
        // A build that keeps failing can be moved down to let the others start.
        await flow.startNext(repo);
        return { ok: true as const };
      },
    });

    /** The subtasks of an issue as the Lead sees them. */
    async function status(repo: string, id: string): Promise<string> {
      const [issue, prs, threads] = await Promise.all([tracker.view(repo, id), codeHost.pullRequests(repo), allThreads()]);
      const live = new Map(threads.map((t) => [t.id, { state: threadState(t), updatedAt: t.updatedAt }]));
      if (issue.subIssues.length === 0) return `#${id} has no sub-issues: it is built as one pull request.`;
      return issue.subIssues
        .map((sub) => {
          const pr = prs.get(sub.id);
          const { stage, blocker, waiting } = flow.lead.subtaskState(repo, id, sub, pr, live);
          const says = stage === "done" ? "closed"
            : stage === "ready" ? "waits for the user's approval"
            : blocker ?? waiting ?? { talking: "being designed", building: "being built", review: "PR ready for the user" }[stage];
          return `#${sub.id} ${says}${pr ? ` (PR #${pr.number} ${pr.state})` : ""}`;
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
    const issueArgument = (value: string): string => {
      const id = parseIssueId(value);
      if (id === null) throw new PluginCliError(`"${value}" is not an issue number.`);
      return id;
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
    const textCommand = (summary: string, send: (threadId: string, id: string, text: string) => Promise<string>) =>
      cliCommand({
        summary,
        positionals: textPositionals,
        async run(input, ctx) {
          const id = issueArgument(input.positionals.issue);
          return reply(send(thread(ctx), id, input.positionals.text));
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
              const id = issueArgument(input.positionals.issue);
              const repo = await callerRepo(ctx);
              const subtask = ctx.threadId
                ? await flow.lead.designReady(ctx.threadId, repo, id).catch(failed)
                : null;
              if (subtask) return { exitCode: 0, stdout: subtask };
              await flow.ready(repo, id).catch(failed);
              return { exitCode: 0, stdout: `#${id} is in Ready, waiting for approval.` };
            },
          }),
          status: cliCommand({
            summary: "List an issue's subtasks in order",
            positionals,
            async run(input, ctx) {
              const id = issueArgument(input.positionals.issue);
              const repo = await callerRepo(ctx);
              return reply(status(repo, id));
            },
          }),
          start: cliCommand({
            summary: "Start a subtask, from the Lead thread",
            positionals,
            options: { design: { type: "boolean", description: "Give it a detailed design first" } },
            async run(input, ctx) {
              const id = issueArgument(input.positionals.issue);
              return reply(flow.lead.request(thread(ctx), id, Boolean(input.options.design)));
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
              const id = issueArgument(input.positionals.issue);
              const { pass, revise, "changes-design": changes } = input.options;
              if ([pass, revise, changes].filter(Boolean).length !== 1) {
                throw new PluginCliError("Give exactly one of --pass, --revise or --changes-design.");
              }
              const check = revise
                ? { result: "revise" as const, reason: revise }
                : { result: pass ? ("pass" as const) : ("changes-design" as const) };
              return reply(flow.lead.designChecked(thread(ctx), id, check));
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
              const id = issueArgument(input.positionals.issue);
              return reply(flow.submit(thread(ctx), id, commit));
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
              const id = issueArgument(input.positionals.issue);
              return reply(flow.verdict(ctx.threadId, id, commit, pass ? "pass" : "blocking", findings));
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
