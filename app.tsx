// Thruline frontend: the Track button on threads and the board page.
import { useCallback, useEffect, useState } from "react";
import type { DragEvent, FormEvent, ReactNode } from "react";
import { definePluginApp, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { Card, CardThread, ThreadRef, rpcContract } from "./server";
import {
  LANES, LINK_ROLES, ROLE_TITLES, cardStatus,
  type LinkRole, type OpenStage, type PullRequest, type Status, type ThreadState, type Tone,
} from "./lib/board";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const PANEL = "board";
// GitHub has no events for plugins, so an open board re-checks it.
const POLL_MS = 90_000;
const fieldClass = "w-full rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground";

type Projects = Array<{ id: string; name: string; repo: string }>;
type Board = {
  repo: string;
  cards: Card[];
  inbox: ThreadRef[];
  offBoard: Array<{ number: number; title: string }>;
  recent: ThreadRef[];
  elsewhere: Array<{ projectId: string; name: string; count: number }>;
};
type Act = (work: () => Promise<unknown>) => Promise<boolean>;

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

function useTrackButton() {
  const rpc = useRpc<typeof rpcContract>();
  const [boards, setBoards] = useState<ReadonlyMap<string, string | null>>(new Map());
  const refetch = useCallback(() => {
    rpc.call("tracked").then(
      (result) => setBoards(new Map(result.threads.map((t) => [t.threadId, t.boardId]))),
      (cause) => console.error("thruline:", message(cause)),
    );
  }, [rpc]);
  useEffect(refetch, [refetch]);
  useRealtime("changed", refetch);
  const track = useCallback(
    (threadId: string) => {
      rpc.call("track", { threadId }).then(refetch, (cause) => window.alert(message(cause)));
    },
    [rpc, refetch],
  );
  return { boards, track };
}

const chipClass =
  "inline-flex max-w-full items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs hover:bg-muted";
const toneClass: Record<Tone, string> = {
  you: "bg-primary text-primary-foreground",
  bad: "border border-destructive text-destructive",
  active: "border border-border text-foreground",
  quiet: "bg-muted text-muted-foreground",
};
const dotClass: Record<ThreadState, string> = {
  waiting: "bg-primary",
  failed: "bg-destructive",
  working: "animate-pulse bg-foreground",
  idle: "bg-muted-foreground/40",
};
const stateTitles: Record<ThreadState, string> = {
  waiting: "waiting on you",
  failed: "failed",
  working: "working",
  idle: "idle",
};

const Dot = ({ className }: { className: string }) => (
  <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${className}`} />
);

function StatusBadge({ status }: { status: Status }) {
  return (
    <p className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium ${toneClass[status.tone]}`}>
      {status.tone === "active" ? <Dot className="animate-pulse bg-foreground" /> : null}
      {status.label}
    </p>
  );
}

function ThreadChip({ thread, label }: { thread: ThreadRef; label: string }) {
  const navigate = useBbNavigate();
  const description = `${thread.title} (${stateTitles[thread.state]})`;
  return (
    <button
      type="button"
      className={chipClass}
      title={description}
      aria-label={`${label} thread: ${description}`}
      onClick={() => navigate.toThread(thread.threadId)}
    >
      <Dot className={dotClass[thread.state]} />
      <span className="truncate">{label}</span>
    </button>
  );
}

function LinkChip({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" draggable={false} className={chipClass}>
      {children}
    </a>
  );
}

const prLabel = (pr: PullRequest) => `PR #${pr.number} ${pr.state}`;

// With several threads in one role, the chips are numbered to tell them apart.
function roleLabels(threads: CardThread[]): string[] {
  return threads.map((thread, index) => {
    const same = threads.filter((other) => other.role === thread.role).length;
    const position = threads.slice(0, index + 1).filter((other) => other.role === thread.role).length;
    return same > 1 ? `${ROLE_TITLES[thread.role]} ${position}` : ROLE_TITLES[thread.role];
  });
}

const cardClass = "space-y-2 rounded-lg border border-border bg-card p-3 text-sm";

function InboxCard({ thread, board, projectId, act }: { thread: ThreadRef; board: Board; projectId: string; act: Act }) {
  const rpc = useRpc<typeof rpcContract>();
  const [mode, setMode] = useState<"idle" | "promote" | "attach">("idle");
  const [title, setTitle] = useState(thread.title.slice(0, 200));
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);
  const [role, setRole] = useState<LinkRole>("design");
  const run = async (work: () => Promise<unknown>) => {
    setPending(true);
    await act(work);
    setPending(false);
  };
  const attachable = [
    ...board.cards.filter((card) => card.stage !== "done"),
    ...board.offBoard,
  ];
  const promote = (event: FormEvent) => {
    event.preventDefault();
    void run(() => rpc.call("promote", { threadId: thread.threadId, projectId, title, body }));
  };
  return (
    <li className={cardClass}>
      <p className="line-clamp-2 font-medium">{thread.title}</p>
      <StatusBadge status={cardStatus("talking", [thread])} />
      <div className="flex flex-wrap gap-1">
        <ThreadChip thread={thread} label="Thread" />
      </div>
      {mode === "promote" ? (
        <form className="space-y-2" onSubmit={promote}>
          <Input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Issue title" />
          <textarea
            className={fieldClass}
            rows={4}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="What was decided (optional)"
            aria-label="Issue description"
          />
          <div className="flex gap-2">
            <Button size="sm" type="submit" disabled={pending || title.trim() === ""}>
              {pending ? "Creating…" : "Create issue"}
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setMode("idle")}>
              Cancel
            </Button>
          </div>
        </form>
      ) : mode === "attach" ? (
        <div className="space-y-2">
          <select
            className={fieldClass}
            aria-label="Role of this thread"
            value={role}
            onChange={(e) => setRole(e.target.value as LinkRole)}
          >
            {LINK_ROLES.map((option) => (
              <option key={option} value={option}>
                {ROLE_TITLES[option]} thread
              </option>
            ))}
          </select>
          <select
            className={fieldClass}
            aria-label="Issue to attach to"
            disabled={pending}
            value=""
            onChange={(e) =>
              void run(() => rpc.call("attach", { threadId: thread.threadId, projectId, number: Number(e.target.value), role }))
            }
          >
            <option value="" disabled>
              {attachable.length === 0 ? "No open issues" : "Choose an issue…"}
            </option>
            {attachable.map((issue) => (
              <option key={issue.number} value={issue.number}>
                #{issue.number} {issue.title}
              </option>
            ))}
          </select>
          <Button size="sm" variant="ghost" onClick={() => setMode("idle")}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-1">
          <Button size="sm" variant="outline" onClick={() => setMode("promote")}>
            New issue
          </Button>
          <Button size="sm" variant="outline" onClick={() => setMode("attach")}>
            Attach
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() => void run(() => rpc.call("dismiss", { threadId: thread.threadId }))}
          >
            Dismiss
          </Button>
        </div>
      )}
    </li>
  );
}

function IssueCard({
  card,
  projectId,
  act,
  onDrag,
}: {
  card: Card;
  projectId: string;
  act: Act;
  onDrag: (number: number | null) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [approving, setApproving] = useState(false);
  const approve = async () => {
    setApproving(true);
    await act(() => rpc.call("approve", { projectId, number: card.number }));
    setApproving(false);
  };
  const status = cardStatus(card.stage, card.threads, card.pr, card.blocker);
  const labels = roleLabels(card.threads);
  // Closed issues stay in Done until they are reopened on GitHub.
  const movable = card.stage !== "done";
  const accent = status.tone === "you" ? "border-l-4 border-l-primary" : status.tone === "bad" ? "border-l-4 border-l-destructive" : "";
  return (
    <li
      className={`${cardClass} ${accent} ${movable ? "cursor-grab active:cursor-grabbing" : ""}`}
      draggable={movable}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", `#${card.number} ${card.title}`);
        onDrag(card.number);
      }}
      onDragEnd={() => onDrag(null)}
    >
      <p className="font-medium">{card.title}</p>
      <StatusBadge status={status} />
      <div className="flex flex-wrap gap-1">
        <LinkChip href={card.url}>Issue #{card.number}</LinkChip>
        {card.pr ? <LinkChip href={card.pr.url}>{prLabel(card.pr)}</LinkChip> : null}
      </div>
      {card.threads.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {card.threads.map((thread, index) => (
            <ThreadChip key={thread.threadId} thread={thread} label={labels[index]!} />
          ))}
        </div>
      ) : null}
      {card.stage === "ready" ? (
        <Button size="sm" disabled={approving} onClick={() => void approve()}>
          {approving ? "Starting build…" : "Approve design"}
        </Button>
      ) : null}
    </li>
  );
}

function Recent({ threads, act }: { threads: ThreadRef[]; act: Act }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [query, setQuery] = useState("");
  const shown = threads.filter((thread) => thread.title.toLowerCase().includes(query.toLowerCase()));
  return (
    <details className="mt-6">
      <summary className="cursor-pointer text-sm text-muted-foreground">
        Recent untracked threads ({threads.length})
      </summary>
      <div className="mt-2 max-w-xl space-y-2">
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search" aria-label="Search threads" />
        <ul className="divide-y divide-border">
          {shown.map((thread) => (
            <li key={thread.threadId} className="flex items-center gap-2 py-1">
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left text-xs text-muted-foreground hover:text-foreground hover:underline"
                onClick={() => navigate.toThread(thread.threadId)}
              >
                {thread.title}
              </button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void act(() => rpc.call("track", { threadId: thread.threadId }))}
              >
                Track
              </Button>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

function BoardPage({ subPath }: { subPath: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [projects, setProjects] = useState<Projects | null>(null);
  const [projectId, setProjectId] = useState(() => localStorage.getItem("thruline:project") ?? "");
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const selected = projects?.find((p) => p.id === projectId)?.id ?? projects?.[0]?.id;
  const choose = (id: string) => {
    localStorage.setItem("thruline:project", id);
    setProjectId(id);
    navigate.toPluginPanel(PANEL, { replace: true });
  };

  // A thread's Tracked button links to board/<projectId>.
  useEffect(() => {
    if (!subPath) return;
    localStorage.setItem("thruline:project", subPath);
    setProjectId(subPath);
  }, [subPath]);

  useEffect(() => {
    // With no saved choice, open the board holding the most recently tracked thread.
    Promise.all([rpc.call("projects"), rpc.call("tracked")]).then(
      ([result, tracked]) => {
        const busiest = tracked.threads.find((thread) => thread.boardId)?.boardId;
        if (busiest) setProjectId((current) => current || busiest);
        setProjects(result.projects);
      },
      (cause) => setError(message(cause)),
    );
  }, [rpc]);

  const refetch = useCallback(() => {
    if (!selected) return;
    rpc.call("board", { projectId: selected }).then(
      (result) => {
        setBoard(result);
        setError(null);
      },
      (cause) => setError(message(cause)),
    );
  }, [rpc, selected]);

  useEffect(() => {
    setBoard(null);
    refetch();
    const timer = setInterval(refetch, POLL_MS);
    return () => clearInterval(timer);
  }, [refetch]);
  useRealtime("changed", refetch);

  const act: Act = async (work) => {
    try {
      await work();
      refetch();
      return true;
    } catch (cause) {
      setError(message(cause));
      return false;
    }
  };

  const setStage = (number: number, stage: Card["stage"]) =>
    setBoard((current) =>
      current && { ...current, cards: current.cards.map((card) => (card.number === number ? { ...card, stage } : card)) },
    );

  // The card moves at once and goes back if GitHub refuses.
  const move = async (number: number, stage: OpenStage) => {
    const card = board?.cards.find((candidate) => candidate.number === number);
    if (!board || !card || card.stage === stage) return;
    setStage(number, stage);
    if (!(await act(() => rpc.call("move", { repo: board.repo, number, stage })))) setStage(number, card.stage);
  };

  const dropTarget = (stage: Card["stage"]) => {
    const card = board?.cards.find((candidate) => candidate.number === dragging);
    if (stage === "done" || !card || card.stage === stage) return {};
    return {
      onDragOver: (event: DragEvent) => {
        event.preventDefault();
        setOver(stage);
      },
      onDragLeave: (event: DragEvent) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null);
      },
      onDrop: (event: DragEvent) => {
        event.preventDefault();
        setOver(null);
        setDragging(null);
        void move(card.number, stage);
      },
    };
  };

  return (
    <div className="h-full min-h-0 flex-1 overflow-auto p-4">
      <div className="flex flex-wrap items-center gap-2">
        <select
          className={`${fieldClass} max-w-xs`}
          aria-label="Project"
          value={selected ?? ""}
          onChange={(e) => choose(e.target.value)}
        >
          {projects?.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
        <Button size="sm" variant="ghost" onClick={refetch}>
          Refresh
        </Button>
      </div>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {projects?.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">Add a project with a GitHub remote to use the board.</p>
      ) : !board ? (
        error ? null : <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          {board.elsewhere.map((other) => (
            <p key={other.projectId} className="mt-3 text-sm text-muted-foreground">
              {other.count} tracked {other.count === 1 ? "thread" : "threads"} on {other.name}.{" "}
              <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => choose(other.projectId)}>
                Show
              </button>
            </p>
          ))}
          <div className="mt-4 grid auto-cols-[minmax(11rem,1fr)] grid-flow-col gap-3">
            {LANES.map((lane) => {
              const cards = board.cards.filter((card) => card.stage === lane.stage);
              const inbox = lane.stage === "talking" ? board.inbox : [];
              return (
                <section
                  key={lane.stage}
                  aria-label={lane.title}
                  className={`min-h-48 min-w-0 rounded-lg ${over === lane.stage ? "bg-muted outline-dashed outline-1 outline-border" : ""}`}
                  {...dropTarget(lane.stage)}
                >
                  <h2 className="mb-2 text-sm font-semibold">
                    {lane.title} <span className="text-muted-foreground">{cards.length + inbox.length}</span>
                  </h2>
                  <ul className="space-y-2">
                    {inbox.map((thread) => (
                      <InboxCard key={thread.threadId} thread={thread} board={board} projectId={selected!} act={act} />
                    ))}
                    {cards.map((card) => (
                      <IssueCard
                        key={card.number}
                        card={card}
                        projectId={selected!}
                        act={act}
                        onDrag={(number) => {
                          setDragging(number);
                          if (number === null) setOver(null);
                        }}
                      />
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
          <Recent threads={board.recent} act={act} />
        </>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: PANEL, title: "Thruline", icon: "Columns", path: PANEL, component: BoardPage });

  app.slots.experimental_threadAction({
    id: "track",
    title: "Track in Thruline",
    icon: "Columns",
    group: "thruline",
    placement: "header",
    useData: useTrackButton,
    item: ({ thread, data, navigate }) =>
      data.boards.has(thread.id)
        ? {
            label: "Tracked",
            icon: "Check",
            run: () => navigate.toPluginPanel(PANEL, { subPath: data.boards.get(thread.id) ?? "" }),
          }
        : { label: "Track", icon: "Columns", run: () => data.track(thread.id) },
  });
});
