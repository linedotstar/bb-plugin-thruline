// Thruline frontend: the Track button on threads and the list page.
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import type { DragEvent, FormEvent, ReactNode } from "react";
import { definePluginApp, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { Card, ThreadRef, rpcContract } from "./server";
import {
  LINK_ROLES, OPEN_STAGES, ROLE_TITLES, STAGE_TITLES, cardStatus,
  type LinkRole, type OpenStage, type Status, type ThreadState, type Tone,
} from "./lib/board";
import type { PullRequest } from "./lib/codehost";
import {
  NO_PROJECT, age, inProject, needsYou, progress, projectGroups, projectsOf, rowOf, rowStatus, subtaskStatus,
  type IssueRow, type ListThread, type Need, type Subtask,
} from "./lib/list";
import { isSplit, rowSteps, subtaskSteps, type Step, type StepKind, type StepState } from "./lib/steps";
import type { Blocked } from "./lib/tracker";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";

const PANEL = "board";
// The server says when GitHub changed. Reading this often also keeps the open
// board's repository polled.
const POLL_MS = 90_000;
const fieldClass = "w-full rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground";

type Projects = Array<{ id: string; name: string; repo: string }>;
type Board = {
  repo: string;
  sync: { syncedAt: number; error: string | null };
  projectsError: string | null;
  cards: Card[];
  inbox: ThreadRef[];
  issues: Array<{ id: string; title: string; url: string; author: string; createdAt: string }>;
  offBoard: Array<{ id: string; title: string }>;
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
function roleLabels(threads: ListThread[]): string[] {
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
              void run(() => rpc.call("attach", { threadId: thread.threadId, projectId, id: e.target.value, role }))
            }
          >
            <option value="" disabled>
              {attachable.length === 0 ? "No open issues" : "Choose an issue…"}
            </option>
            {attachable.map((issue) => (
              <option key={issue.id} value={issue.id}>
                #{issue.id} {issue.title}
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

// An open issue written outside Thruline. Nothing happens to it until a button is pressed.
function ImportCard({ issue, repo, projectId, act }: {
  issue: Board["issues"][number];
  repo: string;
  projectId: string;
  act: Act;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState(false);
  const run = async (work: () => Promise<unknown>) => {
    setPending(true);
    await act(work);
    setPending(false);
  };
  const { id } = issue;
  return (
    <li className={cardClass}>
      <p className="line-clamp-2 font-medium">
        <a href={issue.url} target="_blank" rel="noreferrer" className="hover:underline">
          <span className="text-muted-foreground">#{id}</span> {issue.title}
        </a>
      </p>
      <p className="text-xs text-muted-foreground">
        {issue.author} · {age(issue.createdAt, Date.now())}
      </p>
      <div className="flex flex-wrap gap-1">
        <Button size="sm" variant="outline" disabled={pending} onClick={() => void run(() => rpc.call("design", { projectId, id }))}>
          Design
        </Button>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => void run(() => rpc.call("readyAsIs", { projectId, id }))}>
          Ready as is
        </Button>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => void run(() => rpc.call("dismissIssue", { repo, id }))}>
          Dismiss
        </Button>
      </div>
    </li>
  );
}

// What a thread is doing, one line each.
function Threads({ threads }: { threads: ListThread[] }) {
  const navigate = useBbNavigate();
  const labels = roleLabels(threads);
  if (threads.length === 0) return <p className="text-xs text-muted-foreground">No threads.</p>;
  return (
    <ul className="space-y-1">
      {threads.map((thread, index) => (
        <li key={thread.threadId}>
          <button
            type="button"
            className="flex w-full items-center gap-2 text-left text-xs hover:underline"
            onClick={() => navigate.toThread(thread.threadId)}
          >
            <Dot className={dotClass[thread.state]} />
            <span className="shrink-0 font-medium">{labels[index]}</span>
            <span className="shrink-0 text-muted-foreground">{stateTitles[thread.state]}</span>
            <span className="min-w-0 truncate text-muted-foreground">{thread.title}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Toggle({ open, onToggle, children }: { open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <button type="button" className="min-w-0 flex-1 basis-48 text-left font-medium" aria-expanded={open} onClick={onToggle}>
      <span aria-hidden className="mr-1 text-muted-foreground">
        {open ? "▾" : "▸"}
      </span>
      {children}
    </button>
  );
}

const stepIcons: Record<StepKind, string> = {
  issue: "Target",
  design: "Edit",
  lead: "Pin",
  build: "Toolbox",
  review: "Eye",
  pr: "GitPullRequest",
  prs: "GitPullRequest",
};
// The host has no brand colour; its timeline accent stands in for it.
const stepLooks: Record<StepState, { title: string; circle: string; mark: string; markColor: string }> = {
  done: { title: "done", circle: "border-success bg-success text-background", mark: "✓", markColor: "text-success" },
  working: {
    title: "working",
    circle: "border-timeline-accent text-timeline-accent ring-4 ring-timeline-accent/25",
    mark: "●",
    markColor: "text-timeline-accent",
  },
  waiting: { title: "waiting on you", circle: "border-warning bg-warning text-background", mark: "!", markColor: "text-warning" },
  blocked: { title: "blocked", circle: "border-destructive text-destructive", mark: "✕", markColor: "text-destructive" },
  pending: { title: "pending", circle: "border-dashed border-muted-foreground text-muted-foreground", mark: "", markColor: "" },
  unneeded: { title: "not needed", circle: "border-muted-foreground text-muted-foreground", mark: "–", markColor: "text-muted-foreground" },
};

// One step's circle and text, as a link, a button or neither.
function StepMark({ step }: { step: Step }) {
  const navigate = useBbNavigate();
  const { title, circle, mark, markColor } = stepLooks[step.state];
  const description = [`${step.label}: ${title}`, ...(step.note === title ? [] : [step.note])].join(", ");
  const className = `flex w-full flex-col items-center text-center ${step.state === "unneeded" ? "opacity-40" : ""}`;
  const shared = { title: description, "aria-label": description };
  const body = (
    <>
      <span className={`relative flex size-7 items-center justify-center rounded-full border-2 ${circle}`}>
        <Icon name={stepIcons[step.kind]} className="size-3.5" />
        {mark ? (
          <span
            className={`absolute -right-1.5 -top-1.5 flex size-3.5 items-center justify-center rounded-full border border-current bg-card text-[9px] font-bold leading-none ${markColor}`}
          >
            {mark}
          </span>
        ) : null}
      </span>
      <span className="mt-1.5 text-xs @max-xs:hidden">{step.label}</span>
      <span className="max-w-full break-words px-0.5 text-[11px] leading-tight text-muted-foreground @max-xs:hidden">
        {step.note}
      </span>
      {step.short ? <span className="mt-1.5 hidden text-[11px] text-muted-foreground @max-xs:block">{step.short}</span> : null}
    </>
  );
  const { target } = step;
  if (!target) {
    return (
      <span role="img" className={className} {...shared}>
        {body}
      </span>
    );
  }
  return target.kind === "url" ? (
    <a href={target.url} target="_blank" rel="noreferrer" draggable={false} className={`${className} cursor-pointer`} {...shared}>
      {body}
    </a>
  ) : (
    <button type="button" className={`${className} cursor-pointer`} onClick={() => navigate.toThread(target.threadId)} {...shared}>
      {body}
    </button>
  );
}

// The steps share the width evenly; text goes when there is no room for it.
function Flow({ name, steps }: { name: string; steps: Step[] }) {
  return (
    <div className="@container max-w-[640px]">
      <ol aria-label={`Flow of ${name}`} className="flex items-start py-1.5">
        {steps.map((step, index) => (
          <li key={step.kind} className="relative min-w-0 flex-1">
            {index > 0 ? (
              // Solid once the step before is passed.
              <span
                aria-hidden
                className={`absolute left-[calc(-50%+1.25rem)] right-[calc(50%+1.25rem)] top-[13px] border-t-2 ${
                  steps.slice(0, index).reverse().find((before) => before.state !== "unneeded")?.state === "done"
                    ? "border-success"
                    : "border-dashed border-border"
                }`}
              />
            ) : null}
            <StepMark step={step} />
          </li>
        ))}
      </ol>
    </div>
  );
}

// The rows of an issue in this list, found by its page. It has one in each of its groups.
const rowsOfIssue = (url: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-issue="${url}" i]`));
const highlight = (url: string, on: boolean) => rowsOfIssue(url).forEach((row) => row.toggleAttribute("data-hot", on));
const hotClass = "data-[hot]:ring-2 data-[hot]:ring-timeline-accent";
const HOT_MS = 1500;

// One blocker. With a row in the list it points there; otherwise, and from another repository, to GitHub.
function Blocker({ blocker: { name, url, local } }: { blocker: Blocked["by"][number] }) {
  const light = (on: boolean) => {
    if (local) highlight(url, on);
  };
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      draggable={false}
      className="underline underline-offset-2"
      onMouseEnter={() => light(true)}
      onMouseLeave={() => light(false)}
      onFocus={() => light(true)}
      onBlur={() => light(false)}
      onClick={(event) => {
        const rows = local ? rowsOfIssue(url) : [];
        const row = rows.find((candidate) => !candidate.closest("[hidden]")) ?? rows[0];
        // A modified click still opens the issue.
        if (!row || event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        // Its group may be collapsed.
        row.closest("[hidden]")?.closest("section")?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
        requestAnimationFrame(() => row.scrollIntoView({ block: "center", behavior: "smooth" }));
        highlight(url, true);
        // The row may move from under the pointer, which ends the hover.
        setTimeout(() => highlight(url, false), HOT_MS);
      }}
    >
      {name}
      {local ? null : " ↗"}
    </a>
  );
}

function BlockedBadge({ blocked: { by, unread } }: { blocked: Blocked }) {
  return (
    <p className="inline-flex flex-wrap items-center gap-1 rounded-full border border-warning bg-warning/10 px-2 py-0.5 text-xs">
      <span aria-hidden>⊘</span>
      <span>
        {by.length === 0 ? "Blocked: links unreadable" : "Blocked by "}
        {by.map((blocker, index) => (
          <Fragment key={blocker.name}>
            {index > 0 ? ", " : ""}
            <Blocker blocker={blocker} />
          </Fragment>
        ))}
        {by.length > 0 && unread ? ", and more" : ""}
      </span>
    </p>
  );
}

// `steps` is null under Done, which shows words instead.
function SubtaskItem({ subtask, steps }: { subtask: Subtask; steps: Step[] | null }) {
  const [open, setOpen] = useState(false);
  return (
    <li data-issue={subtask.url} className={`space-y-2 border-l border-border pl-3 ${hotClass}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Toggle open={open} onToggle={() => setOpen(!open)}>
          {subtask.name}
        </Toggle>
        {subtask.blocked ? <BlockedBadge blocked={subtask.blocked} /> : null}
        {steps ? null : (
          <>
            <StatusBadge status={subtaskStatus(subtask)} />
            {subtask.pr ? <LinkChip href={subtask.pr.url}>{prLabel(subtask.pr)}</LinkChip> : null}
          </>
        )}
      </div>
      {steps ? <Flow name={`#${subtask.id}`} steps={steps} /> : null}
      {open ? <Threads threads={subtask.threads} /> : null}
    </li>
  );
}

// With `subtask`, approves that sub-issue of issue `id` only.
function ApproveButton({ id, projectId, act, repo, subtask }: {
  id: string;
  projectId: string;
  act: Act;
  repo?: string;
  subtask?: string;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [approving, setApproving] = useState(false);
  const approve = async () => {
    setApproving(true);
    await act(() =>
      subtask === undefined
        ? rpc.call("approve", { projectId, id })
        : rpc.call("approveSubtask", { repo: repo!, parent: id, id: subtask }),
    );
    setApproving(false);
  };
  const label = subtask === undefined ? "Approve design" : `Approve #${subtask}`;
  return (
    <Button size="sm" disabled={approving} onClick={() => void approve()}>
      {approving ? "Approving…" : label}
    </Button>
  );
}

// Why a row is waiting on you, and what to do about it.
function NeedLine({ need, row, projectId, repo, act }: {
  need: Need;
  row: IssueRow;
  projectId: string;
  repo: string;
  act: Act;
}) {
  const navigate = useBbNavigate();
  const { action } = need;
  return (
    <li className="flex flex-wrap items-center gap-2">
      <p className="min-w-0 flex-1 text-xs">
        {row.subtasks.length > 1 ? `${need.name}: ` : ""}
        {need.reason}
      </p>
      {action.kind === "approve" ? (
        <ApproveButton id={need.id} projectId={projectId} act={act} repo={repo} subtask={action.subtask} />
      ) : action.kind === "thread" ? (
        <Button size="sm" variant="outline" onClick={() => navigate.toThread(action.threadId)}>
          Open thread
        </Button>
      ) : (
        <LinkChip href={action.kind === "pr" ? action.url : row.url}>
          {action.kind === "pr" ? "Open PR" : "Open issue"}
        </LinkChip>
      )}
    </li>
  );
}

/** Priority controls of a queue row. */
interface Ordering {
  /** The project group the row is in, or "" when the queue is not grouped. */
  group: string;
  previous: string | undefined;
  next: string | undefined;
  dragging: string | null;
  onDrag: (id: string | null) => void;
  reorder: (id: string, target: string) => void;
}

function IssueItem({
  row,
  projectId,
  repo,
  act,
  ordering,
  also,
  onStage,
}: {
  row: IssueRow;
  projectId: string;
  repo: string;
  act: Act;
  ordering?: Ordering;
  /** The other projects of a row shown under one of them. */
  also?: string[];
  onStage?: (stage: OpenStage) => void;
}) {
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  // Open rows show their flow; Done rows say it in words.
  const flowing = row.stage !== "done";
  const single = row.subtasks.length === 1 && !(flowing && isSplit(row)) ? row.subtasks[0]! : null;
  const counted = progress(row);
  const needs = needsYou([row]);
  const offers = (kind: Need["action"]["kind"]) => needs.some((need) => need.action.kind === kind);
  const droppable = ordering && ordering.dragging !== null && ordering.dragging !== row.id;
  return (
    <li
      data-issue={row.url}
      className={`${cardClass} ${hotClass} ${needs.length > 0 ? "border-l-4 border-l-primary" : ""} ${over && droppable ? "outline-dashed outline-1 outline-primary" : ""} ${ordering ? "cursor-grab active:cursor-grabbing" : ""}`}
      draggable={Boolean(ordering)}
      onDragStart={(event: DragEvent) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", `#${row.id} ${row.title}`);
        ordering?.onDrag(row.id);
      }}
      onDragEnd={() => ordering?.onDrag(null)}
      onDragOver={(event) => {
        if (!droppable) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(event) => {
        if (!droppable) return;
        event.preventDefault();
        setOver(false);
        ordering.onDrag(null);
        ordering.reorder(ordering.dragging!, row.id);
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Toggle open={open} onToggle={() => setOpen(!open)}>
          <span className="text-muted-foreground">#{row.id}</span> {row.title}
        </Toggle>
        {row.blocked ? <BlockedBadge blocked={row.blocked} /> : null}
        {also?.length ? <span className="text-xs text-muted-foreground">also in {also.join(", ")}</span> : null}
        {flowing ? null : (
          <>
            <span className="text-xs text-muted-foreground">
              {STAGE_TITLES[row.stage]}
              {counted ? ` · ${counted}` : ""}
            </span>
            {needs.length === 0 ? <StatusBadge status={rowStatus(row)} /> : null}
            {single?.pr && !offers("pr") ? <LinkChip href={single.pr.url}>{prLabel(single.pr)}</LinkChip> : null}
          </>
        )}
        {ordering ? (
          <div className="flex gap-1">
            {([["up", "↑", ordering.previous], ["down", "↓", ordering.next]] as const).map(([way, arrow, target]) => (
              <Button
                key={way}
                id={`thruline-${way}-${ordering.group}-${row.id}`}
                size="sm"
                variant="ghost"
                aria-label={`Move #${row.id} ${way}`}
                disabled={target === undefined}
                onClick={() => ordering.reorder(row.id, target!)}
              >
                {arrow}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {flowing ? <Flow name={`#${row.id}`} steps={rowSteps(row)} /> : null}
      {needs.length > 0 ? (
        <ul aria-label={`#${row.id} is waiting on you`} className="space-y-1">
          {needs.map((need, index) => (
            // Two subtasks can share a title and a reason.
            <NeedLine
              key={`${index} ${need.name} ${need.reason}`}
              need={need}
              row={row}
              projectId={projectId}
              repo={repo}
              act={act}
            />
          ))}
        </ul>
      ) : null}
      {!single ? (
        <ul className="space-y-2">
          {row.subtasks.map((subtask) => (
            <SubtaskItem key={subtask.id} subtask={subtask} steps={flowing ? subtaskSteps(row, subtask) : null} />
          ))}
        </ul>
      ) : null}
      {open ? (
        <div className="space-y-2">
          <Threads threads={single ? [...row.threads, ...single.threads] : row.threads} />
          <div className="flex flex-wrap items-center gap-2">
            <LinkChip href={row.url}>Issue #{row.id}</LinkChip>
            {onStage && row.stage !== "done" ? (
              <label className="flex items-center gap-1 text-xs text-muted-foreground">
                Stage
                <select
                  className="rounded-md border border-border bg-background px-1 py-0.5 text-foreground"
                  value={row.stage}
                  onChange={(e) => onStage(e.target.value as OpenStage)}
                >
                  {OPEN_STAGES.map((stage) => (
                    <option key={stage} value={stage}>
                      {STAGE_TITLES[stage]}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {row.stage === "ready" && !row.approved && !offers("approve") ? (
              <ApproveButton id={row.id} projectId={projectId} act={act} />
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

// A collapsed group keeps its rows, so a blocker can still be found among them.
function ProjectGroup({ title, rows, open, onToggle, children }: {
  title: string;
  rows: IssueRow[];
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const waiting = new Set(needsYou(rows).map((need) => need.id)).size;
  const blocked = rows.filter((row) => row.blocked).length;
  return (
    <section aria-label={title} className="mt-3">
      <h3 className="mb-2 border-b border-border py-1 text-[13px]">
        <button type="button" className="flex w-full flex-wrap items-center gap-2 text-left font-semibold" aria-expanded={open} onClick={onToggle}>
          <span aria-hidden className="text-muted-foreground">
            {open ? "▾" : "▸"}
          </span>
          {title}
          <span className="text-xs font-normal text-muted-foreground">
            {rows.length} {rows.length === 1 ? "issue" : "issues"}
            {waiting > 0 ? ` · ${waiting} waiting on you` : ""}
            {blocked > 0 ? ` · ${blocked} blocked` : ""}
          </span>
        </button>
      </h3>
      <div hidden={!open}>{children}</div>
    </section>
  );
}

function Section({ title, count, note, children }: {
  title: string;
  count: number;
  note?: string | null;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="mt-6">
      <h2 className="mb-2 text-sm font-semibold">
        {title} <span className="text-muted-foreground">{count}</span>
        {note ? <span className="ml-2 font-normal text-muted-foreground">{note}</span> : null}
      </h2>
      {children}
    </section>
  );
}

const Empty = ({ children }: { children: ReactNode }) => <p className="text-sm text-muted-foreground">{children}</p>;

function Recent({ threads, act }: { threads: ThreadRef[]; act: Act }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [query, setQuery] = useState("");
  const shown = threads.filter((thread) => thread.title.toLowerCase().includes(query.toLowerCase()));
  return (
    <details className="mt-3">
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

function ListPage({ subPath }: { subPath: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [projects, setProjects] = useState<Projects | null>(null);
  const [projectId, setProjectId] = useState(() => localStorage.getItem("thruline:project") ?? "");
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState<{ id: string; group: string } | null>(null);
  const [grouping, setGrouping] = useState(() => localStorage.getItem("thruline:group") !== "off");
  const [chosenFilter, setFilter] = useState(() => localStorage.getItem("thruline:github-project") ?? "");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // The move button to focus again once its row has moved.
  const refocus = useRef<string | null>(null);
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

  const refetch = useCallback((refresh = false) => {
    if (!selected) return;
    rpc.call("board", { projectId: selected, refresh }).then(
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
    const timer = setInterval(() => refetch(), POLL_MS);
    return () => clearInterval(timer);
  }, [refetch]);
  useRealtime("changed", () => refetch());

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

  useEffect(() => {
    if (!refocus.current) return;
    document.getElementById(refocus.current)?.focus();
    refocus.current = null;
  }, [board]);

  const setStage = (id: string, stage: Card["stage"]) =>
    setBoard((current) =>
      current && { ...current, cards: current.cards.map((card) => (card.id === id ? { ...card, stage } : card)) },
    );

  // The row changes at once and goes back if GitHub refuses.
  const move = async (id: string, stage: OpenStage) => {
    const card = board?.cards.find((candidate) => candidate.id === id);
    if (!board || !card || card.stage === stage) return;
    setStage(id, stage);
    if (!(await act(() => rpc.call("move", { repo: board.repo, id, stage })))) setStage(id, card.stage);
  };

  const reorder = (id: string, target: string) => {
    if (!board) return;
    const cards = [...board.cards];
    const from = cards.findIndex((card) => card.id === id);
    const to = cards.findIndex((card) => card.id === target);
    if (from < 0 || to < 0) return;
    cards.splice(to, 0, ...cards.splice(from, 1));
    const focused = document.activeElement?.id;
    if (focused?.startsWith("thruline-")) refocus.current = focused;
    setBoard({ ...board, cards });
    void act(() => rpc.call("reorder", { repo: board.repo, id, target })).then((done) => {
      if (!done) refetch();
    });
  };

  const rows = board?.cards.map(rowOf) ?? [];
  const queue = rows.filter((row) => row.stage !== "done");
  const done = rows.filter((row) => row.stage === "done");
  // With no issue in a project there is nothing to group or filter by.
  const githubProjects = projectsOf(queue);
  const inProjects = githubProjects.length > 0;
  // A remembered project that no issue here is in filters nothing.
  const filter = inProjects && (chosenFilter === NO_PROJECT || githubProjects.some((project) => project.id === chosenFilter))
    ? chosenFilter
    : "";
  const shown = queue.filter((row) => inProject(row, filter));
  const waiting = new Set(needsYou(shown).map((need) => need.id)).size;
  const chooseFilter = (value: string) => {
    localStorage.setItem("thruline:github-project", value);
    setFilter(value);
  };
  const chooseGrouping = (on: boolean) => {
    localStorage.setItem("thruline:group", on ? "on" : "off");
    setGrouping(on);
  };
  const toggleGroup = (id: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  // Priority is one order per repository; moving a row only passes rows of its own list.
  const queueList = (list: IssueRow[], group: string) => (
    <ol className="space-y-2">
      {list.map((row, index) => (
        <IssueItem
          key={row.id}
          row={row}
          projectId={selected!}
          repo={board!.repo}
          act={act}
          also={group ? row.projects.filter((project) => project.id !== group).map((project) => project.title) : undefined}
          ordering={{
            group,
            previous: list[index - 1]?.id,
            next: list[index + 1]?.id,
            dragging: dragging?.group === group ? dragging.id : null,
            onDrag: (id) => setDragging(id === null ? null : { id, group }),
            reorder,
          }}
          onStage={(stage) => void move(row.id, stage)}
        />
      ))}
    </ol>
  );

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
        <Button size="sm" variant="ghost" onClick={() => refetch(true)}>
          Refresh
        </Button>
        {inProjects ? (
          <div className="ml-auto flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <label className="flex items-center gap-1">
              GitHub project
              <select
                className="max-w-48 rounded-md border border-border bg-background px-1 py-0.5 text-foreground"
                value={filter}
                onChange={(e) => chooseFilter(e.target.value)}
              >
                <option value="">All</option>
                {githubProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.title}
                  </option>
                ))}
                <option value={NO_PROJECT}>No project</option>
              </select>
            </label>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={grouping} onChange={(e) => chooseGrouping(e.target.checked)} />
              Group
            </label>
          </div>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {board?.sync.error ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {board.sync.error} Showing what was read {age(new Date(board.sync.syncedAt).toISOString(), Date.now())} ago.
        </p>
      ) : null}
      {board?.projectsError ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {board.projectsError}
        </p>
      ) : null}
      {projects?.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">Add a project with a GitHub remote to use Thruline.</p>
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
          <Section title="Queue" count={shown.length} note={waiting > 0 ? `${waiting} waiting on you` : null}>
            {shown.length === 0 ? <Empty>{queue.length === 0 ? "No open issues." : "No issues match the filter."}</Empty> : null}
            {grouping && inProjects
              ? projectGroups(shown, filter).map((group) => (
                  <ProjectGroup
                    key={group.id}
                    title={group.title}
                    rows={group.rows}
                    open={!collapsed.has(group.id)}
                    onToggle={() => toggleGroup(group.id)}
                  >
                    {queueList(group.rows, group.id)}
                  </ProjectGroup>
                ))
              : queueList(shown, "")}
          </Section>
          <Section title="Inbox" count={board.inbox.length + board.issues.length}>
            <ul className="space-y-2">
              {board.inbox.map((thread) => (
                <InboxCard key={thread.threadId} thread={thread} board={board} projectId={selected!} act={act} />
              ))}
              {board.issues.map((issue) => (
                <ImportCard key={issue.id} issue={issue} repo={board.repo} projectId={selected!} act={act} />
              ))}
            </ul>
            <Recent threads={board.recent} act={act} />
          </Section>
          <details className="mt-6">
            <summary className="cursor-pointer text-sm font-semibold">
              Done <span className="text-muted-foreground">{done.length}</span>
            </summary>
            <ul className="mt-2 space-y-2">
              {done.map((row) => (
                <IssueItem key={row.id} row={row} projectId={selected!} repo={board.repo} act={act} />
              ))}
            </ul>
          </details>
        </>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: PANEL, title: "Thruline", icon: "Columns", path: PANEL, component: ListPage });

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
