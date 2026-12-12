// The automatic part of Thruline: approve, queue, build, review and send findings back.
// GitHub labels own the stage; the tables here only record what was already
// started or acted on, so a repeated trigger or a restart does nothing twice.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { stageOf, type OpenStage, type PullRequest, type ThreadState } from "./board";
import type { github } from "./github";
import type { createQueue, Approval } from "./queue";
import {
  attachedReviewRules, buildRules, designRules, findingsMessage, reviewRules,
  type IssueRef,
} from "./roles";

/** Blocking findings go back to the Build thread this many times in a row; the next ones need the user. */
export const MAX_SEND_BACKS = 2;
export const STALL_MS = 10 * 60_000;

export type Verdict = "pass" | "blocking";

interface BuildRow {
  repo: string;
  issue: number;
  thread_id: string;
  project_id: string;
  // "spawned" until the card has reached Building.
  state: "spawned" | "started";
  since: number;
}

interface ReviewRow {
  repo: string;
  issue: number;
  sha: string;
  pr: number;
  thread_id: string;
  verdict: Verdict | null;
  applied_at: number | null;
  created_at: number;
}

export const MIGRATIONS = [
  `CREATE TABLE builds (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    state TEXT NOT NULL,
    since INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
  `CREATE TABLE reviews (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    sha TEXT NOT NULL,
    pr INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    verdict TEXT,
    applied_at INTEGER,
    counted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (repo, issue, sha)
  )`,
  // Build threads attached before this version.
  `INSERT OR IGNORE INTO builds (repo, issue, thread_id, project_id, state, since)
   SELECT repo, issue, thread_id, project_id, 'started', updated_at FROM threads
   WHERE tracked = 1 AND role = 'build' AND repo IS NOT NULL AND issue IS NOT NULL
   ORDER BY updated_at DESC`,
  `CREATE TABLE priorities (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
  // Designs the user approved whose build has not started yet.
  `CREATE TABLE approvals (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    PRIMARY KEY (repo, issue)
  )`,
];

interface FlowDeps {
  bb: BbPluginApi;
  gh: ReturnType<typeof github>;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  projects(): Promise<Array<{ id: string; repo: string; hostId?: string }>>;
  allThreads(): Promise<Array<{ id: string }>>;
  changed(): void;
  queue: ReturnType<typeof createQueue>;
  /** How many builds may run at once in one repository. */
  buildLimit(): Promise<number>;
  builder(): Promise<{ providerId: string; model: string }>;
  reviewer(): Promise<{ providerId: string; model: string }>;
}

export interface LiveThread {
  state: ThreadState;
  updatedAt: number;
}

export function createFlow({
  bb, gh, db, projects, allThreads, changed, queue, buildLimit, builder, reviewer,
}: FlowDeps) {
  // The latest thing that went wrong on a card, shown until it next succeeds.
  const errors = new Map<string, string>();
  const chains = new Map<string, Promise<unknown>>();
  const keyOf = (repo: string, number: number) => `${repo}#${number}`;

  /** Runs one piece of work at a time for a card, or for a repository's queue. */
  function serial<T>(repo: string, number: number | "queue", work: () => Promise<T>): Promise<T> {
    const key = `${repo}#${number}`;
    const next = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    chains.set(key, next);
    void next
      .finally(() => {
        if (chains.get(key) === next) chains.delete(key);
      })
      .catch(() => {});
    return next;
  }

  const buildRow = (repo: string, number: number) =>
    db.prepare("SELECT * FROM builds WHERE repo = ? AND issue = ?").get(repo, number) as BuildRow | undefined;
  const reviewRow = (repo: string, number: number, sha: string) =>
    db.prepare("SELECT * FROM reviews WHERE repo = ? AND issue = ? AND sha = ?").get(repo, number, sha) as
      | ReviewRow
      | undefined;
  const sendBacks = (repo: string, number: number) =>
    (db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE repo = ? AND issue = ? AND counted = 1").get(repo, number) as {
      n: number;
    }).n;
  const resetRounds = (repo: string, number: number) =>
    db.prepare("UPDATE reviews SET counted = 0 WHERE repo = ? AND issue = ?").run(repo, number);

  /** The card's Build thread, unless it was deleted or archived. */
  async function liveBuild(repo: string, number: number): Promise<BuildRow | null> {
    const row = buildRow(repo, number);
    if (!row) return null;
    return (await allThreads()).some((thread) => thread.id === row.thread_id) ? row : null;
  }

  function linkThread(threadId: string, projectId: string, repo: string, number: number, role: "build" | "review") {
    db.prepare(
      `INSERT INTO threads (thread_id, project_id, repo, issue, tracked, updated_at, role) VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET repo = excluded.repo, issue = excluded.issue, tracked = 1,
         role = excluded.role, updated_at = excluded.updated_at`,
    ).run(threadId, projectId, repo, number, Date.now(), role);
  }

  function saveBuild(repo: string, number: number, threadId: string, projectId: string, state: BuildRow["state"]) {
    db.prepare(
      "INSERT OR REPLACE INTO builds (repo, issue, thread_id, project_id, state, since) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(repo, number, threadId, projectId, state, Date.now());
  }

  type Spawned = { role: "build" | "review"; repo: string; issue: number; sha?: string };

  /**
   * The thread already started for this, if the server stopped before recording
   * it. Its metadata says what it was for, whatever the tables hold. Callers only
   * ask when no build is live, or no review of the commit is recorded.
   */
  async function alreadyStarted(wanted: Spawned): Promise<string | null> {
    const limit = 200;
    for (let offset = 0; ; offset += limit) {
      const page = await bb.sdk.threads.list({ originPluginId: bb.pluginId, limit, offset });
      for (const thread of page) {
        // An archived Build thread is replaced; a commit is never reviewed twice.
        if (wanted.role === "build" && thread.archivedAt !== null) continue;
        // bb returns the metadata object itself.
        const found = (await bb.sdk.threads.getPluginMetadata({ threadId: thread.id })) as Partial<Spawned>;
        if (
          found.role === wanted.role && found.repo === wanted.repo && found.issue === wanted.issue &&
          found.sha === wanted.sha
        ) {
          return thread.id;
        }
      }
      if (page.length < limit) return null;
    }
  }

  async function spawn(
    projectId: string,
    title: string,
    prompt: string,
    metadata: Spawned,
    execution: { providerId?: string; model?: string } = {},
  ): Promise<string> {
    const existing = await alreadyStarted(metadata);
    if (existing) return existing;
    // Without a machine bb cannot choose a default model for a new worktree.
    const hostId = (await projects()).find((project) => project.id === projectId)?.hostId;
    const thread = await bb.sdk.threads.spawn({
      projectId,
      title: title.slice(0, 200),
      prompt,
      environment: {
        type: "provider",
        environmentProviderId: "git-worktree",
        inputs: { branch: { kind: "default" }, folders: [] },
        ...(hostId && { machine: { type: "existing" as const, hostId } }),
      },
      pluginMetadata: { ...metadata },
      ...execution,
    });
    return thread.id;
  }

  const send = (threadId: string, text: string) =>
    bb.sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] });

  /** Tells a thread the user linked by hand what its role is. */
  async function sendRole(threadId: string, role: "design" | "build" | "review", issue: IssueRef) {
    const rules = { design: designRules, build: buildRules, review: attachedReviewRules }[role];
    try {
      await send(threadId, rules(issue));
    } catch (error) {
      bb.log.warn(`could not send ${threadId} its role: ${String(error)}`);
      errors.set(keyOf(issue.repo, issue.number), "Role not sent to thread");
    }
  }

  /** Records a hand-attached Build thread as the card's one Build thread. */
  function adoptBuild(repo: string, number: number, threadId: string, projectId: string) {
    saveBuild(repo, number, threadId, projectId, "started");
  }

  async function ready(repo: string, number: number): Promise<void> {
    await serial(repo, number, async () => {
      const issue = await gh.view(repo, number);
      const stage = stageOf(issue);
      if (stage === "ready") return;
      if (stage !== "talking") throw new Error(`#${number} is not in Talking.`);
      // An approval from an earlier design does not carry over to this one.
      queue.unapprove(repo, number);
      await gh.setStage(repo, number, "ready");
      changed();
    });
  }

  /** Starts the build of an approved card. Runs inside the card's chain. */
  async function start({ issue: number, project_id }: Approval, repo: string, title: string): Promise<void> {
    const ref = { repo, number };
    let build = await liveBuild(repo, number);
    if (!build) {
      const { providerId, model } = await builder();
      const threadId = await spawn(
        project_id,
        `Build #${number}: ${title}`,
        buildRules(ref),
        { role: "build", repo, issue: number },
        { ...(providerId && { providerId }), ...(model && { model }) },
      );
      db.transaction(() => {
        linkThread(threadId, project_id, repo, number, "build");
        saveBuild(repo, number, threadId, project_id, "spawned");
      })();
      build = buildRow(repo, number)!;
    } else if (build.state === "started") {
      // An attached thread, or a card moved back to Ready: the same thread builds it.
      await send(build.thread_id, `The design is approved.\n${buildRules(ref)}`);
      // Told already, so a retry does not tell it again.
      saveBuild(repo, number, build.thread_id, build.project_id, "spawned");
    }
    resetRounds(repo, number);
    await gh.setStage(repo, number, "building");
    saveBuild(repo, number, build.thread_id, build.project_id, "started");
    queue.unapprove(repo, number);
    errors.delete(keyOf(repo, number));
    changed();
  }

  /**
   * Starts approved builds from the top of the queue while a build slot is free.
   * A build holds its slot while its card is in Building and its thread exists.
   * A build that cannot start is retried before anything below it starts.
   */
  function startQueued(repo: string): Promise<{ number: number; error: unknown } | null> {
    return serial(repo, "queue", async () => {
      if (queue.approved(repo).length === 0) return null;
      const limit = await buildLimit();
      const [open, threads] = await Promise.all([gh.list(repo, "open", 200), allThreads()]);
      const alive = new Set(threads.map((thread) => thread.id));
      let running = open.filter((issue) => {
        const build = stageOf(issue) === "building" ? buildRow(repo, issue.number) : undefined;
        return build !== undefined && alive.has(build.thread_id);
      }).length;
      // A thread started just before a failure is already working, so it goes first.
      const halfStarted = ({ issue }: Approval) => buildRow(repo, issue)?.state === "spawned";
      const approvals = queue.approved(repo).sort((a, b) => Number(halfStarted(b)) - Number(halfStarted(a)));
      for (const approval of approvals) {
        const number = approval.issue;
        try {
          await serial(repo, number, async () => {
            const issue = await gh.view(repo, number);
            // Closed, or moved out of Ready since it was approved.
            if (stageOf(issue) !== "ready") {
              queue.unapprove(repo, number);
              errors.delete(keyOf(repo, number));
              changed();
            } else if (running < limit || halfStarted(approval)) {
              await start(approval, repo, issue.title);
              running++;
            }
          });
        } catch (error) {
          bb.log.warn(`build of ${keyOf(repo, number)} did not start: ${String(error)}`);
          errors.set(keyOf(repo, number), "Build could not start, retrying");
          changed();
          return { number, error };
        }
      }
      return null;
    });
  }

  /** For callers whose own work has already succeeded: the next check retries. */
  const startNext = (repo: string) =>
    startQueued(repo).catch((error) => bb.log.warn(`queue of ${repo} not started: ${String(error)}`));

  /** Approving queues the card. Returns its Build thread once that has been started. */
  async function approve(projectId: string, repo: string, number: number): Promise<{ threadId: string | null }> {
    await serial(repo, number, async () => {
      const issue = await gh.view(repo, number);
      const stage = stageOf(issue);
      // A second click arrives after the first one has moved the card.
      if (stage === "building" && (await liveBuild(repo, number))) return;
      if (stage !== "ready") throw new Error(`#${number} is not in Ready.`);
      queue.approve(repo, number, projectId);
      errors.delete(keyOf(repo, number));
      changed();
    });
    const failure = await startQueued(repo);
    if (failure?.number === number) throw failure.error;
    const waiting = queue.approved(repo).some((approval) => approval.issue === number);
    return { threadId: waiting ? null : buildRow(repo, number)?.thread_id ?? null };
  }

  /** Moves a card by hand. Leaving Ready takes it out of the queue. */
  async function move(repo: string, number: number, stage: OpenStage): Promise<void> {
    await serial(repo, number, async () => {
      await gh.setStage(repo, number, stage);
      if (stage !== "ready") queue.unapprove(repo, number);
      changed();
    });
    await startNext(repo);
  }

  /** Acts on a recorded verdict. Left unapplied when this throws, so the next check retries. */
  async function apply(review: ReviewRow, pr: PullRequest | undefined): Promise<void> {
    const { repo, issue: number, sha } = review;
    if (reviewRow(repo, number, sha)?.applied_at !== null) return;
    const issue = await gh.view(repo, number);
    const stage = stageOf(issue);
    const done = (counted: boolean) => {
      db.prepare("UPDATE reviews SET applied_at = ?, counted = ? WHERE repo = ? AND issue = ? AND sha = ?").run(
        Date.now(), counted ? 1 : 0, repo, number, sha,
      );
      changed();
    };
    // A newer commit gets its own review, and a card moved elsewhere is left alone.
    if (pr?.head !== sha || (stage !== "building" && stage !== "review")) return done(false);
    if (review.verdict === "pass") {
      if (stage === "building") await gh.setStage(repo, number, "review");
      resetRounds(repo, number);
      return done(false);
    }
    if (stage === "review") await gh.setStage(repo, number, "building");
    const build = await liveBuild(repo, number);
    if (build && sendBacks(repo, number) < MAX_SEND_BACKS) {
      await send(build.thread_id, findingsMessage({ repo, number }, pr));
    }
    done(true);
  }

  /** Records what a review thread reports for the commit it was started for. */
  async function verdict(threadId: string, number: number, commit: string, result: Verdict): Promise<string> {
    const review = db.prepare("SELECT * FROM reviews WHERE thread_id = ? AND issue = ?").get(threadId, number) as
      | ReviewRow
      | undefined;
    if (!review) throw new Error(`This thread is not a review thread for #${number}.`);
    if (commit.length < 7 || !review.sha.startsWith(commit)) {
      throw new Error(`This thread reviews commit ${review.sha}.`);
    }
    const { repo, sha } = review;
    const reply = await serial(repo, number, async () => {
      const current = reviewRow(repo, number, sha)!;
      if (current.verdict && current.verdict !== result) {
        throw new Error(`A "${current.verdict}" verdict is already recorded for this commit.`);
      }
      db.prepare("UPDATE reviews SET verdict = ? WHERE repo = ? AND issue = ? AND sha = ?").run(result, repo, number, sha);
      try {
        await apply({ ...current, verdict: result }, (await gh.pullRequests(repo)).get(number));
        return "Verdict recorded.";
      } catch (error) {
        bb.log.warn(`verdict for ${keyOf(repo, number)} not applied yet: ${String(error)}`);
        return "Verdict recorded. The card will update on the next check.";
      }
    });
    // A clean commit frees a build slot.
    await startNext(repo);
    return reply;
  }

  async function startReview(build: BuildRow, pr: PullRequest): Promise<void> {
    const { repo, issue: number } = build;
    const { providerId, model } = await reviewer();
    const threadId = await spawn(
      build.project_id,
      `Review #${number}: ${pr.head.slice(0, 7)}`,
      reviewRules({ repo, number }, pr),
      { role: "review", repo, issue: number, sha: pr.head },
      { ...(providerId && { providerId }), ...(model && { model }) },
    );
    db.transaction(() => {
      linkThread(threadId, build.project_id, repo, number, "review");
      db.prepare("INSERT INTO reviews (repo, issue, sha, pr, thread_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        repo, number, pr.head, pr.number, threadId, Date.now(),
      );
    })();
    changed();
  }

  /** One card: apply any waiting verdict, otherwise review a commit that has not been reviewed. */
  async function advance(
    repo: string,
    number: number,
    issue: Awaited<ReturnType<typeof gh.view>> | undefined,
    pr: PullRequest | undefined,
  ): Promise<void> {
    const waiting = db
      .prepare("SELECT * FROM reviews WHERE repo = ? AND issue = ? AND verdict IS NOT NULL AND applied_at IS NULL")
      .all(repo, number) as ReviewRow[];
    for (const review of waiting) await apply(review, pr);
    if (waiting.length > 0 || !issue) return;
    const stage = stageOf(issue);
    const build = buildRow(repo, number);
    // Pull requests from forks are never handed to an agent automatically.
    if (!build || (stage !== "building" && stage !== "review") || !pr || pr.state === "merged" || pr.fork) return;
    const review = reviewRow(repo, number, pr.head);
    if (!review) await startReview(build, pr);
    // Only a commit without blocking findings belongs in Your review.
    if (stage === "review" && !review?.verdict) {
      await gh.setStage(repo, number, "building");
      changed();
    }
  }

  /** The background check: GitHub has no events for plugins. */
  async function check(): Promise<void> {
    const builds = db.prepare("SELECT * FROM builds").all() as BuildRow[];
    const repos = new Set([...builds.map((build) => build.repo), ...queue.approvedRepos()]);
    if (repos.size === 0) return;
    const known = new Set((await projects()).map((project) => project.repo));
    for (const repo of repos) {
      if (!known.has(repo)) continue;
      try {
        const [open, prs] = await Promise.all([gh.list(repo, "open", 200), gh.pullRequests(repo)]);
        for (const { issue: number } of builds.filter((build) => build.repo === repo)) {
          const key = keyOf(repo, number);
          try {
            const issue = open.find((candidate) => candidate.number === number);
            await serial(repo, number, () => advance(repo, number, issue, prs.get(number)));
            if (errors.delete(key)) changed();
          } catch (error) {
            bb.log.warn(`check of ${key} failed: ${String(error)}`);
            errors.set(key, "Automation failed, retrying");
            changed();
          }
        }
        // After the cards have moved, so freed slots are filled at once.
        await startQueued(repo);
      } catch (error) {
        // Rate limits and outages: try again on the next run.
        bb.log.warn(`check of ${repo} failed: ${String(error)}`);
      }
    }
  }

  /** Why a card needs the user, or null. */
  function blocker(
    repo: string,
    number: number,
    stage: string,
    pr: PullRequest | undefined,
    live: ReadonlyMap<string, LiveThread>,
  ): string | null {
    const error = errors.get(keyOf(repo, number)) ?? null;
    const build = buildRow(repo, number);
    if (!build || (stage !== "building" && stage !== "review")) return error;
    const builder = live.get(build.thread_id);
    const rounds = sendBacks(repo, number);
    if (stage === "building") {
      if (!builder) return "Build thread is gone";
      if (rounds > MAX_SEND_BACKS) return `${rounds} blocking reviews`;
    }
    const stalled = (thread: LiveThread, since: number) =>
      thread.state === "idle" && Date.now() - Math.max(thread.updatedAt, since) >= STALL_MS;
    // Forks are skipped by the automatic review, so the user has to look.
    if (pr && pr.state !== "merged" && pr.fork) return "Fork PR, not reviewed";
    const review = pr && pr.state !== "merged" ? reviewRow(repo, number, pr.head) : undefined;
    if (review && !review.verdict) {
      const thread = live.get(review.thread_id);
      if (!thread) return "Review thread is gone";
      if (thread.state === "failed") return "Review thread failed";
      if (stalled(thread, review.created_at)) return "Review stalled";
    }
    // Waiting on the Build thread: for a pull request, or for a fix.
    const owed = !pr ? build.since : review?.verdict === "blocking" ? review.applied_at : null;
    if (stage === "building" && builder && owed !== null && stalled(builder, owed)) return "Build stalled";
    return error;
  }

  return { ready, approve, move, startNext, verdict, check, blocker, sendRole, adoptBuild, liveBuild, serial };
}
