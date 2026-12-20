// Thruline frontend: the Track button on threads and the list page, and it
// registers the banner above the composer and the design tab.
import { Component, Fragment, useCallback, useEffect, useRef, useState } from "react";
import { issueLabel } from "./lib/dialect";
import type { DragEvent, ReactNode } from "react";
import { definePluginApp, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { AsideIssue, Card, ThreadRef, rpcContract } from "./server";
import {
  STAGE_TITLES, cardStatus,
  type Status, type ThreadState, type Tone,
} from "./lib/board";
import type { PullRequest } from "./lib/codehost";
import type { IssueCost } from "./lib/cost";
import {
  NO_PARENT, age, hasOwnId, costChip, groupPaths, needsYou, nestedGroups, otherPlaces, progress, rowKey, rowOf, rowStatus, subtaskStatus,
  type GroupNode, type IssueRow, type Need, type Parented, type Subtask,
} from "./lib/list";
import {
  clearCaches, pruneFolded, readBoard, readCollapsed, readCosts, readFolded, readScroll, writeBoard, writeCollapsed, writeCosts, writeFolded,
  writeScroll, type Folded,
} from "./lib/page-cache";
import { detail, isSplit, rowSteps, subtaskSteps, type Step, type StepKind, type StepState } from "./lib/steps";
import type { Blocked } from "./lib/tracker";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { DesignTab } from "@/components/design-tab";
import { PANEL, STATS_PATH, StatsPage, ViewSwitch } from "@/components/stats-page";
import {
  AbandonButton, ArchiveButton, InboxActions, IssueTitle, LinkChip, NeedAction, ResumeButton, SetAsideButton, SizeControl,
  chipClass, message, type Act,
} from "@/components/shared";
import { ThreadBanner } from "@/components/thread-banner";
import { SourcesButton } from "@/components/sources";
import { DESIGN_TAB } from "@/components/thread-card";

// The server says when GitHub changed. Reading this often also keeps the open
// board's repository polled.
const POLL_MS = 90_000;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
// A saved board must hold everything the page reads from it.
const isBoard = (value: unknown) =>
  isObject(value) &&
  isObject(value.sync) && typeof value.sync.syncedAt === "number" && Number.isFinite(value.sync.syncedAt) &&
  (["cards", "inbox", "aside", "issues", "offBoard", "recent"] as const).every(
    (key) => Array.isArray(value[key]) && value[key].every(isObject),
  ) &&
  // Saved before the Inbox was grouped, these do not say where an issue is.
  (["aside", "issues"] as const).every((key) => (value[key] as Array<Record<string, unknown>>).every((issue) => Array.isArray(issue.ancestry)));
const isSpent = (value: unknown) =>
  isObject(value) && Array.isArray(value.costs) && value.costs.every(isObject);

/**
 * The shape check above cannot know every field the page reads. If something
 * saved still breaks the page, forget the saved boards and start it again once.
 */
class CacheGuard extends Component<{ children: ReactNode }, { tries: number; failed: boolean }> {
  state = { tries: 0, failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(cause: unknown) {
    console.debug("thruline:", message(cause));
    if (this.state.tries > 0) return;
    clearCaches(localStorage);
    this.setState({ tries: 1, failed: false });
  }
  render() {
    if (this.state.failed) {
      return <p role="alert" className="p-4 text-sm text-destructive">The Thruline page failed to draw. Reload to try again.</p>;
    }
    return <Fragment key={this.state.tries}>{this.props.children}</Fragment>;
  }
}
type Spent = { costs: Array<IssueCost & { repo: string }> };
type Where = { repo: string; projectId: string };
type InboxThread = ThreadRef & { projectId: string; repo: string | null };
// The one board: every project's repository in one Queue.
type Board = {
  sync: { syncedAt: number; error: string | null };
  projectsError: string | null;
  cards: Card[];
  inbox: InboxThread[];
  aside: Array<AsideIssue & Where & Parented>;
  issues: Array<{ id: string; title: string; url: string; author: string; createdAt: string } & Where & Parented>;
  offBoard: Array<{ id: string; title: string } & Where>;
  recent: ThreadRef[];
  // Absent from a board saved before sources were account-level.
  needsRepo?: Array<{ id: string; title: string; url: string; author: string; createdAt: string }>;
  noProject?: Array<{ repo: string; id: string; title: string; url: string; author: string; createdAt: string }>;
  sourceErrors?: Array<{ source: "github" | "jira"; error: string }>;
};

function useTrackButton() {
  const rpc = useRpc<typeof rpcContract>();
  const [boards, setBoards] = useState<ReadonlySet<string>>(new Set());
  const refetch = useCallback(() => {
    rpc.call("tracked").then(
      (result) => setBoards(new Set(result.threads.map((t) => t.threadId))),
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

const prLabel = (pr: PullRequest) => `PR #${pr.number} ${pr.state}`;

const cardClass = "space-y-2 rounded-lg border border-border bg-card p-3 text-sm";

function InboxCard({ thread, board, act }: { thread: InboxThread; board: Board; act: Act }) {
  // Only an issue of the thread's own repository can be attached: ids repeat between repositories.
  const mine = (where: Where) => thread.repo !== null && where.repo.toLowerCase() === thread.repo.toLowerCase();
  const attachable = [
    ...board.cards.filter((card) => card.stage !== "done" && mine(card)),
    ...board.offBoard.filter(mine),
  ];
  return (
    <li className={cardClass}>
      <p className="line-clamp-2 font-medium">{thread.title}</p>
      <StatusBadge status={cardStatus("talking", [thread])} />
      <div className="flex flex-wrap gap-1">
        <ThreadChip thread={thread} label="Thread" />
      </div>
      <InboxActions thread={thread} projectId={thread.projectId} attachable={attachable} act={act} />
    </li>
  );
}

function AsideCard({ issue, act }: { issue: AsideIssue & Where & Parented; act: Act }) {
  const { repo } = issue;
  return (
    <li className={cardClass}>
      <p className="line-clamp-2 font-medium">
        <IssueTitle url={issue.url} id={issue.id} title={issue.title} />
      </p>
      <p className="text-xs text-muted-foreground">Set aside</p>
      <div className="flex flex-wrap gap-1">
        <ResumeButton id={issue.id} repo={repo} act={act} />
        <AbandonButton id={issue.id} repo={repo} act={act} />
      </div>
    </li>
  );
}

// An open issue written outside Thruline. Nothing happens to it until a button is pressed.
function ImportCard({ issue, act }: { issue: Board["issues"][number]; act: Act }) {
  const { repo, projectId } = issue;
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
        <IssueTitle url={issue.url} id={id} title={issue.title} />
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

// An assigned Jira issue that has no repository yet: it is built in the repository chosen here.
function ChooseRepoCard({ issue, projects, act }: {
  issue: NonNullable<Board["needsRepo"]>[number];
  projects: Array<{ id: string; name: string; repo: string }>;
  act: Act;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const repos = [...new Set(projects.map((project) => project.repo))];
  return (
    <li className={cardClass}>
      <p className="line-clamp-2 font-medium">
        <IssueTitle url={issue.url} id={issue.id} title={issue.title} />
      </p>
      <p className="text-xs text-muted-foreground">
        {issue.author} · {age(issue.createdAt, Date.now())}
      </p>
      <label className="flex items-center gap-1 text-xs text-muted-foreground">
        choose repo
        <select
          className="max-w-56 rounded-md border border-border bg-background px-1 py-0.5 text-foreground"
          aria-label={`Repository for ${issue.id}`}
          value=""
          onChange={(e) => {
            const repo = e.target.value;
            if (repo) void act(() => rpc.call("setItemRepo", { id: issue.id, repo }));
          }}
        >
          <option value="">▾</option>
          {repos.map((repo) => (
            <option key={repo} value={repo}>
              {repo}
            </option>
          ))}
        </select>
      </label>
    </li>
  );
}

// An assigned issue in a repository with no bb project: listed, and not buildable until there is one.
function NoProjectCard({ issue, refetch }: { issue: NonNullable<Board["noProject"]>[number]; refetch: (refresh?: boolean) => void }) {
  return (
    <li className={cardClass}>
      <p className="line-clamp-2 font-medium">
        <IssueTitle url={issue.url} id={`${issue.repo}#${issue.id}`} title={issue.title} />
      </p>
      <p className="text-xs text-destructive">No bb project for {issue.repo}</p>
      <p className="text-xs text-muted-foreground">
        Add a bb project for it (<code>gh repo clone {issue.repo}</code>, then add the folder as a project), then Refresh.
      </p>
      <div>
        <Button size="sm" variant="outline" onClick={() => refetch(true)}>
          Refresh
        </Button>
      </div>
    </li>
  );
}

function Toggle({ open, onToggle, fold, children }: { open: boolean; onToggle: () => void; fold?: boolean; children: ReactNode }) {
  return (
    <button type="button" data-fold={fold || undefined} className="min-w-0 flex-1 basis-48 text-left font-medium" aria-expanded={open} onClick={onToggle}>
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
    <div className="@container min-w-0 max-w-[640px] flex-1">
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
        // Its issue may be folded, and its group collapsed.
        row.closest("[data-subissues][hidden]")?.closest("li")?.querySelector<HTMLButtonElement>("button[data-fold]")?.click();
        row.closest("[hidden]:not([data-subissues])")?.closest("section")?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click();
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

function CostChip({ cost }: { cost: IssueCost }) {
  const { amount, split } = costChip(cost);
  return (
    <span title={split} className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
      {amount}
      <span className="sr-only">, {split}</span>
    </span>
  );
}

// `flow` is the graph, which a Done row shows only once expanded.
function SubtaskItem({ subtask, labelled, done, flow, size }: { subtask: Subtask; labelled: boolean; done: boolean; flow: ReactNode; size: ReactNode }) {
  return (
    <li data-issue={subtask.url} className={`space-y-2 border-l border-border pl-3 ${hotClass}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 basis-48 font-medium">
          {labelled ? <IssueTitle url={subtask.url ?? ""} id={subtask.id} title={subtask.name} draggable={false} /> : subtask.name}
        </span>
        {subtask.blocked ? <BlockedBadge blocked={subtask.blocked} /> : null}
        {size}
        {done ? (
          <>
            <StatusBadge status={subtaskStatus(subtask)} />
            {subtask.pr ? <LinkChip href={subtask.pr.url}>{prLabel(subtask.pr)}</LinkChip> : null}
          </>
        ) : null}
      </div>
      {flow}
    </li>
  );
}

// What waits on you about one issue or subtask.
function Actions({ needs, steps, row, projectId, repo, act }: {
  needs: Need[];
  steps: Step[];
  row: IssueRow;
  projectId: string;
  repo: string;
  act: Act;
}) {
  return (
    <ul aria-label={`${needs[0]!.name} is waiting on you`} className="flex max-w-40 shrink-0 flex-col items-center gap-2 pt-1">
      {needs.map((need) => {
        const why = detail(need, steps);
        return (
          <li key={`${need.action.kind} ${need.reason}`} className="flex max-w-full flex-col items-center gap-1">
            <NeedAction need={need} issueUrl={row.url} projectId={projectId} repo={repo} act={act} />
            {why ? <p className="max-w-full break-words text-center text-xs text-muted-foreground">{why}</p> : null}
          </li>
        );
      })}
    </ul>
  );
}

/** Priority controls of a queue row. Rows are named by `rowKey`: ids repeat between repositories. */
interface Ordering {
  /** The group the row is shown in, or "" when the queue is not grouped. */
  group: string;
  previous: string | undefined;
  next: string | undefined;
  dragging: string | null;
  onDrag: (key: string | null) => void;
  reorder: (key: string, target: string) => void;
}

function IssueItem({
  row,
  act,
  cost,
  ordering,
  also,
  folded,
  onFold,
}: {
  row: IssueRow;
  /** What the user chose for a row with sub-issues; undefined leaves its default: open, and Done folded. */
  folded?: boolean;
  onFold?: (folded: boolean) => void;
  act: Act;
  cost: IssueCost | undefined;
  ordering?: Ordering;
  /** The other projects of a row shown under one of them. */
  also?: string[];
}) {
  const { repo, projectId } = row;
  const key = rowKey(row);
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  // Open rows always show their flow; Done rows say it in words until expanded.
  const done = row.stage === "done";
  const split = isSplit(row);
  const single = row.subtasks.length === 1 && (done || !split) ? row.subtasks[0]! : null;
  // A row with sub-issues is folded by the user; any other Done row only opens for its graph.
  const foldable = split;
  const expanded = foldable ? (folded === undefined ? !done : !folded) : !done || open;
  const flowing = !done || expanded;
  // A Done row with one sub-issue lists it only once expanded, for its graph.
  const listed = !single || (expanded && split);
  const counted = progress(row);
  const needs = needsYou([row]);
  // The graph of the issue or of a subtask, with its actions to the right.
  const flow = (id: string, steps: Step[]) => {
    const own = needs.filter((need) => need.of === id);
    return (
      <div className="flex items-start gap-3">
        <Flow name={`${issueLabel(id)}`} steps={steps} />
        {own.length > 0 ? (
          <Actions needs={own} steps={steps} row={row} projectId={projectId} repo={repo} act={act} />
        ) : null}
      </div>
    );
  };
  const sizeOf = (id: string) => {
    const unit = row.units?.find((candidate) => candidate.id === id);
    return unit ? <SizeControl unit={unit} issue={row.id} repo={repo} act={act} /> : null;
  };
  const droppable = ordering && ordering.dragging !== null && ordering.dragging !== key;
  return (
    <li
      data-issue={row.url}
      className={`${cardClass} ${hotClass} ${needs.length > 0 ? "border-l-4 border-l-primary" : ""} ${over && droppable ? "outline-dashed outline-1 outline-primary" : ""} ${ordering ? "cursor-grab active:cursor-grabbing" : ""}`}
      draggable={Boolean(ordering)}
      onDragStart={(event: DragEvent) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", `${issueLabel(row.id)} ${row.title}`);
        ordering?.onDrag(key);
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
        ordering.reorder(ordering.dragging!, key);
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        {done ? (
          <Toggle open={expanded} fold={foldable} onToggle={() => (foldable ? onFold?.(expanded) : setOpen(!open))}>
            <span className="text-muted-foreground">#{row.id}</span> {row.title}
          </Toggle>
        ) : (
          <>
            {foldable ? (
              <button
                type="button"
                data-fold
                className="text-muted-foreground"
                aria-expanded={expanded}
                aria-label={`${issueLabel(row.id)} sub-issues`}
                onClick={() => onFold?.(expanded)}
              >
                <span aria-hidden>{expanded ? "▾" : "▸"}</span>
              </button>
            ) : null}
            <p className="min-w-0 flex-1 basis-48 font-medium">
              <IssueTitle url={row.url} id={row.id} title={row.title} draggable={false} />
            </p>
          </>
        )}
        {row.blocked ? <BlockedBadge blocked={row.blocked} /> : null}
        {row.drifted ? (
          <span
            className="rounded-full border border-destructive bg-destructive/10 px-2 py-0.5 text-xs text-destructive"
            title="Closed in its tracker, but still open in Thruline"
          >
            closed
          </span>
        ) : null}
        {/* A split issue has no size of its own, so there is none to find. */}
        {row.stage === "ready" ? sizeOf(row.id) : null}
        {also?.length ? <span className="text-xs text-muted-foreground">also in {also.join(", ")}</span> : null}
        {!done && !expanded && counted ? <span className="text-xs text-muted-foreground">{counted}</span> : null}
        {done ? (
          <>
            <span className="text-xs text-muted-foreground">
              {STAGE_TITLES[row.stage]}
              {counted ? ` · ${counted}` : ""}
            </span>
            <StatusBadge status={rowStatus(row)} />
            {single?.pr ? <LinkChip href={single.pr.url}>{prLabel(single.pr)}</LinkChip> : null}
            {cost ? <CostChip cost={cost} /> : null}
            {row.archivable ? <ArchiveButton id={row.id} repo={repo} act={act} /> : null}
          </>
        ) : null}
        {!done && cost ? <CostChip cost={cost} /> : null}
        {!done ? <SetAsideButton id={row.id} repo={repo} act={act} /> : null}
        {!done ? <AbandonButton id={row.id} repo={repo} act={act} /> : null}
        {ordering ? (
          <div className="flex gap-1">
            {([["up", "↑", ordering.previous], ["down", "↓", ordering.next]] as const).map(([way, arrow, target]) => (
              <Button
                key={way}
                id={`thruline-${way}-${ordering.group}-${key}`}
                size="sm"
                variant="ghost"
                aria-label={`Move ${issueLabel(row.id)} ${way}`}
                disabled={target === undefined}
                onClick={() => ordering.reorder(key, target!)}
              >
                {arrow}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {row.note ? <p className="text-xs text-muted-foreground">{row.note}</p> : null}
      {flowing ? flow(row.id, rowSteps(row)) : null}
      {listed ? (
        <ul data-subissues hidden={!expanded} className="space-y-2">
          {row.subtasks.map((subtask) => (
            <SubtaskItem
              key={subtask.id}
              subtask={subtask}
              labelled={hasOwnId(row, subtask)}
              done={done}
              size={sizeOf(subtask.id)}
              flow={flowing ? flow(subtask.id, subtaskSteps(row, subtask)) : null}
            />
          ))}
        </ul>
      ) : null}
      {/* A folded row still shows the sub-issues that are blocked or wait on you. */}
      {listed && !expanded ? (
        <ul className="space-y-2">
          {row.subtasks
            .filter((subtask) => subtask.blocked || needs.some((need) => need.of === subtask.id))
            .map((subtask) => {
              const own = needs.filter((need) => need.of === subtask.id);
              return (
                <SubtaskItem
                  key={subtask.id}
                  subtask={subtask}
                  labelled={hasOwnId(row, subtask)}
                  done={done}
                  size={null}
                  flow={
                    own.length > 0 ? (
                      <Actions needs={own} steps={subtaskSteps(row, subtask)} row={row} projectId={projectId} repo={repo} act={act} />
                    ) : null
                  }
                />
              );
            })}
        </ul>
      ) : null}
    </li>
  );
}

const isRow = (item: Parented): item is IssueRow => "subtasks" in item;

// A collapsed group keeps its rows, so a blocker can still be found among them.
// Its counts take in the groups inside it.
function ParentGroup<T extends Parented>({ node, depth, isOpen, onToggle, own }: {
  node: GroupNode<T>;
  depth: number;
  isOpen: (id: string) => boolean;
  onToggle: (id: string) => void;
  /** The rows whose chain ends in this group. */
  own: (node: GroupNode<T>) => ReactNode;
}) {
  const open = isOpen(node.id);
  const issues = node.rows.filter((item): item is T & IssueRow => isRow(item));
  const waiting = new Set(needsYou(issues).map((need) => need.id)).size;
  const blocked = issues.filter((row) => row.blocked).length;
  return (
    <section aria-label={node.title} className="mt-3" style={depth > 0 ? { marginLeft: `${depth * 16}px` } : undefined}>
      <h3 className="mb-2 border-b border-border py-1 text-[13px]">
        <button type="button" className="flex w-full flex-wrap items-center gap-2 text-left font-semibold" aria-expanded={open} onClick={() => onToggle(node.id)}>
          <span aria-hidden className="text-muted-foreground">
            {open ? "▾" : "▸"}
          </span>
          {node.title}
          <span className="text-xs font-normal text-muted-foreground">
            {node.rows.length} {node.rows.length === 1 ? "issue" : "issues"}
            {waiting > 0 ? ` · ${waiting} waiting on you` : ""}
            {blocked > 0 ? ` · ${blocked} blocked` : ""}
          </span>
        </button>
      </h3>
      <div hidden={!open}>
        {node.own.length > 0 ? own(node) : null}
        {node.children.map((child) => (
          <ParentGroup key={child.id} node={child} depth={depth + 1} isOpen={isOpen} onToggle={onToggle} own={own} />
        ))}
      </div>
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

// The cache key of the one board.
const BOARD = "all";
type Part = "queue" | "inbox" | "done";
const collapseKey = (section: Part) => (section === "queue" ? BOARD : `${BOARD}:${section}`);

function ListPage() {
  const rpc = useRpc<typeof rpcContract>();
  const [projects, setProjects] = useState<Array<{ id: string; name: string; repo: string }> | null>(null);
  // The last board and costs read, so the page paints at once.
  const [board, setBoard] = useState<Board | null>(() => readBoard<Board>(localStorage, BOARD, isBoard)?.value ?? null);
  const [spent, setSpent] = useState<Spent | null>(() => readCosts<Spent>(localStorage, BOARD, isSpent)?.value ?? null);
  // When the board on screen was read, and whether the live read has come in.
  const [savedAt, setSavedAt] = useState<number | null>(() => readBoard<Board>(localStorage, BOARD, isBoard)?.savedAt ?? null);
  const [live, setLive] = useState(false);
  // Numbers the costs calls, so a slow answer never replaces a newer one.
  const asked = useRef(0);
  const answered = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState<{ id: string; group: string } | null>(null);
  const [grouping, setGrouping] = useState(() => localStorage.getItem("thruline:group") !== "off");
  const [chosenFilter, setFilter] = useState(() => localStorage.getItem("thruline:github-project") ?? "");
  // Each section remembers which of its groups are collapsed.
  const [collapsedBy, setCollapsedBy] = useState<Record<Part, ReadonlySet<string>>>(() => ({
    queue: readCollapsed(localStorage, BOARD),
    inbox: readCollapsed(localStorage, `${BOARD}:inbox`),
    done: readCollapsed(localStorage, `${BOARD}:done`),
  }));
  // Rows the user folded or unfolded themselves, by `rowKey`.
  const [folded, setFolded] = useState<Folded>(() => readFolded(localStorage, BOARD));
  const page = useRef<HTMLDivElement>(null);
  // Whether the scroll position has been put back, and where the page is now.
  const restored = useRef(false);
  const top = useRef(0);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The move button to focus again once its row has moved.
  const refocus = useRef<string | null>(null);

  useEffect(() => {
    rpc.call("projects").then((result) => setProjects(result.projects), (cause) => setError(message(cause)));
  }, [rpc]);

  const refetch = useCallback((refresh = false) => {
    rpc.call("board", { refresh }).then(
      (result) => {
        writeBoard(localStorage, BOARD, result, Date.now());
        setBoard(result);
        setLive(true);
        setSavedAt(null);
        setError(null);
        // Asked once the board is in, and never waited for.
        const call = ++asked.current;
        rpc.call("costs").then(
          (costs) => {
            if (call < answered.current) return;
            answered.current = call;
            writeCosts(localStorage, BOARD, costs, Date.now());
            setSpent(costs);
          },
          (cause) => console.debug("thruline:", message(cause)),
        );
      },
      (cause) => setError(message(cause)),
    );
  }, [rpc]);

  useEffect(() => {
    refetch();
    const timer = setInterval(() => refetch(), POLL_MS);
    return () => clearInterval(timer);
  }, [refetch]);
  useRealtime("changed", () => refetch());

  // Put the scroll position back once there is something to scroll.
  useEffect(() => {
    if (!board || restored.current) return;
    restored.current = true;
    top.current = readScroll(localStorage, BOARD);
    if (page.current) page.current.scrollTop = top.current;
  }, [board]);
  const onScroll = () => {
    if (!restored.current || !page.current) return;
    top.current = page.current.scrollTop;
    clearTimeout(scrollTimer.current);
    scrollTimer.current = setTimeout(() => writeScroll(localStorage, BOARD, top.current), 200);
  };
  // Leaving the page saves where it was without waiting on the timer.
  useEffect(
    () => () => {
      clearTimeout(scrollTimer.current);
      if (restored.current) writeScroll(localStorage, BOARD, top.current);
    },
    [],
  );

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

  const reorder = (key: string, targetKey: string) => {
    if (!board) return;
    const cards = [...board.cards];
    const from = cards.findIndex((card) => rowKey(card) === key);
    const to = cards.findIndex((card) => rowKey(card) === targetKey);
    if (from < 0 || to < 0) return;
    const [moved, target] = [cards[from]!, cards[to]!];
    cards.splice(to, 0, ...cards.splice(from, 1));
    const focused = document.activeElement?.id;
    if (focused?.startsWith("thruline-")) refocus.current = focused;
    setBoard({ ...board, cards });
    const sameRepo = moved.repo.toLowerCase() === target.repo.toLowerCase();
    void act(() => rpc.call("reorder", {
      repo: moved.repo, id: moved.id, target: target.id, ...(sameRepo ? {} : { targetRepo: target.repo }),
    })).then((done) => {
      if (!done) refetch();
    });
  };

  const rows = board?.cards.map(rowOf) ?? [];
  // Choices about rows that are gone are dropped, once the board is the live one.
  const rowKeys = rows.map(rowKey).join("\n");
  useEffect(() => {
    if (!live) return;
    const kept = pruneFolded(folded, rowKeys === "" ? [] : rowKeys.split("\n"));
    if (kept === folded) return;
    writeFolded(localStorage, BOARD, kept);
    setFolded(kept);
  }, [live, rowKeys, folded]);
  const fold = (row: IssueRow) => (value: boolean) => {
    const next = new Map(folded).set(rowKey(row), value);
    writeFolded(localStorage, BOARD, next);
    setFolded(next);
  };
  const queue = rows.filter((row) => row.stage !== "done");
  const done = rows.filter((row) => row.stage === "done");
  // The Inbox cards of issues, in the order they are listed. A card that is not placed has no parent.
  const cardsOfInbox = board ? [
    ...board.aside.map((issue) => ({ key: rowKey(issue), ancestry: issue.ancestry, card: <AsideCard issue={issue} act={act} /> })),
    ...(board.noProject ?? []).map((issue) => ({
      key: `${issue.repo}#${issue.id}`, ancestry: [], card: <NoProjectCard issue={issue} refetch={refetch} />,
    })),
    ...(board.needsRepo ?? []).map((issue) => ({
      key: issue.id, ancestry: [], card: <ChooseRepoCard issue={issue} projects={projects ?? []} act={act} />,
    })),
    ...board.issues.map((issue) => ({ key: rowKey(issue), ancestry: issue.ancestry, card: <ImportCard issue={issue} act={act} /> })),
  ] : [];
  // With no issue under a parent there is nothing to group or filter by.
  const paths = groupPaths([...queue, ...done, ...cardsOfInbox]);
  const inGroups = paths.length > 0;
  // A remembered group that no issue here is in filters nothing.
  const filter = inGroups && (chosenFilter === NO_PARENT || paths.some((path) => path.id === chosenFilter))
    ? chosenFilter
    : "";
  // The filter holds for every section.
  const inFilter = <T extends Parented>(items: T[]) => {
    if (filter === "") return items;
    const kept = new Set(nestedGroups(items, filter).flatMap((group) => group.rows));
    return items.filter((item) => kept.has(item));
  };
  const shown = inFilter(queue);
  const doneShown = inFilter(done);
  const cardsShown = inFilter(cardsOfInbox);
  const waiting = new Set(needsYou(shown).map((need) => need.id)).size;
  const chooseFilter = (value: string) => {
    localStorage.setItem("thruline:github-project", value);
    setFilter(value);
  };
  const chooseGrouping = (on: boolean) => {
    localStorage.setItem("thruline:group", on ? "on" : "off");
    setGrouping(on);
  };
  const toggleGroup = (section: Part) => (id: string) => {
    const next = new Set(collapsedBy[section]);
    if (!next.delete(id)) next.add(id);
    writeCollapsed(localStorage, collapseKey(section), next);
    setCollapsedBy({ ...collapsedBy, [section]: next });
  };
  const groupsOf = <T extends Parented>(section: Part, items: T[], render: (list: T[], group: string) => ReactNode) =>
    grouping && inGroups
      ? nestedGroups(items, filter).map((group) => (
          <ParentGroup
            key={group.id}
            node={group}
            depth={0}
            isOpen={(id) => !collapsedBy[section].has(id)}
            onToggle={toggleGroup(section)}
            own={(node) => render(node.own, node.id)}
          />
        ))
      : render(items, "");

  // Issue numbers repeat between repositories.
  const costs = new Map(spent ? spent.costs.map((cost) => [rowKey(cost), cost]) : []);

  // The Queue is one order across repositories; moving a row only passes rows of its own list.
  const queueList = (list: IssueRow[], group: string) => (
    <ol className="space-y-2">
      {list.map((row, index) => (
        <IssueItem
          key={rowKey(row)}
          row={row}
          act={act}
          cost={costs.get(rowKey(row))}
          also={group ? otherPlaces(row, group) : undefined}
          folded={folded.get(rowKey(row))}
          onFold={fold(row)}
          ordering={{
            group,
            previous: list[index - 1] && rowKey(list[index - 1]!),
            next: list[index + 1] && rowKey(list[index + 1]!),
            dragging: dragging?.group === group ? dragging.id : null,
            onDrag: (id) => setDragging(id === null ? null : { id, group }),
            reorder,
          }}
        />
      ))}
    </ol>
  );

  return (
    <div ref={page} onScroll={onScroll} className="h-full min-h-0 flex-1 overflow-auto p-4">
      <div className="flex flex-wrap items-center gap-2">
        <ViewSwitch view="list" />
        <Button size="sm" variant="ghost" onClick={() => refetch(true)}>
          Refresh
        </Button>
        {projects && projects.length > 0 ? <SourcesButton projects={projects} /> : null}
        {inGroups ? (
          <div className="ml-auto flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <label className="flex items-center gap-1">
              GitHub project
              <select
                className="max-w-48 rounded-md border border-border bg-background px-1 py-0.5 text-foreground"
                value={filter}
                onChange={(e) => chooseFilter(e.target.value)}
              >
                <option value="">All</option>
                {paths.map((path) => (
                  <option key={path.id} value={path.id}>
                    {`${"\u00a0\u00a0".repeat(path.depth)}${path.title}`}
                  </option>
                ))}
                <option value={NO_PARENT}>No parent</option>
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
      {board && !live && savedAt !== null ? (
        <p className="mt-3 text-xs text-muted-foreground">
          Saved {age(new Date(savedAt).toISOString(), Date.now())} ago{error ? "" : ", updating…"}
        </p>
      ) : null}
      {board?.sync.error ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {board.sync.error} Showing what was read {age(new Date(board.sync.syncedAt).toISOString(), Date.now())} ago.
        </p>
      ) : null}
      {(board?.sourceErrors ?? []).map(({ source, error: why }) => (
        <p key={source} role="alert" className="mt-3 text-sm text-destructive">
          {source === "jira" ? "Jira" : "GitHub"} could not be read: {why}
        </p>
      ))}
      {board?.projectsError ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {board.projectsError}
        </p>
      ) : null}
      {projects?.length === 0 && !board?.noProject?.length ? (
        <p className="mt-4 text-sm text-muted-foreground">Add a project with a GitHub remote to use Thruline.</p>
      ) : !board ? (
        error ? null : <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <Section title="Queue" count={shown.length} note={waiting > 0 ? `${waiting} waiting on you` : null}>
            {shown.length === 0 ? <Empty>{queue.length === 0 ? "No open issues." : "No issues match the filter."}</Empty> : null}
            {groupsOf("queue", shown, queueList)}
          </Section>
          <Section
            title="Inbox"
            count={board.inbox.length + cardsShown.length}
          >
            <ul className="space-y-2">
              {board.inbox.map((thread) => (
                <InboxCard key={thread.threadId} thread={thread} board={board} act={act} />
              ))}
            </ul>
            {groupsOf("inbox", cardsShown, (list) => (
              <ul className="space-y-2">
                {list.map((item) => (
                  <Fragment key={item.key}>{item.card}</Fragment>
                ))}
              </ul>
            ))}
            <Recent threads={board.recent} act={act} />
          </Section>
          <details className="mt-6">
            <summary className="cursor-pointer text-sm font-semibold">
              Done <span className="text-muted-foreground">{doneShown.length}</span>
            </summary>
            <div className="mt-2">
              {groupsOf("done", doneShown, (list) => (
                <ul className="space-y-2">
                  {list.map((row) => (
                    <IssueItem
                      key={rowKey(row)}
                      row={row}
                      act={act}
                      cost={costs.get(rowKey(row))}
                      folded={folded.get(rowKey(row))}
                      onFold={fold(row)}
                    />
                  ))}
                </ul>
              ))}
            </div>
          </details>
        </>
      )}
    </div>
  );
}

/** The list, or the stats; both are of all the work. A path that names a project, from an older link, shows the list. */
function Panel({ subPath }: { subPath: string }) {
  return subPath === STATS_PATH || subPath.startsWith(`${STATS_PATH}/`)
    ? <StatsPage />
    : <CacheGuard><ListPage /></CacheGuard>;
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "thread",
    scopes: ["thread"],
    banners: [{ id: "issue", chrome: "bare", component: ThreadBanner }],
  });
  app.slots.experimental_tab({ ...DESIGN_TAB, title: "Design", icon: "Edit", layout: "flush", component: DesignTab });

  app.slots.navPanel({ id: PANEL, title: "Thruline", icon: "Columns", path: PANEL, component: Panel });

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
            run: () => navigate.toPluginPanel(PANEL),
          }
        : { label: "Track", icon: "Columns", run: () => data.track(thread.id) },
  });
});
