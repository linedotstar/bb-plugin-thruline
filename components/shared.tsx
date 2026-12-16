// Controls shared by the list page, the banner and the design tab.
import { useEffect, useState } from "react";
import { issueLabel } from "../lib/dialect";
import type { FormEvent, ReactNode } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { ThreadRef, rpcContract } from "../server";
import { LINK_ROLES, ROLE_TITLES, SIZES, type LinkRole, type Size } from "../lib/board";
import type { Need, RowUnit } from "../lib/list";
import { set } from "../lib/rpc-input";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

export type Act = (work: () => Promise<unknown>) => Promise<boolean>;

export const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export const fieldClass = "w-full rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground";

export const chipClass =
  "inline-flex max-w-full items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs hover:bg-muted";

/** An issue's id and title, linked to the issue when it has a page. A local item has none. */
export function IssueTitle({ url, id, title, draggable }: { url: string; id: string; title: string; draggable?: boolean }) {
  const text = (
    <>
      <span className="text-muted-foreground">{issueLabel(id)}</span> {title}
    </>
  );
  if (url === "") return <span>{text}</span>;
  return (
    <a href={url} target="_blank" rel="noreferrer" draggable={draggable} className="hover:underline">
      {text}
    </a>
  );
}

export function LinkChip({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" draggable={false} className={chipClass}>
      {children}
    </a>
  );
}

type Source = "local" | "github" | "jira";

/** New issue, Attach and Dismiss, for a tracked thread with no issue. */
export function InboxActions({ thread, projectId, attachable, act }: {
  thread: ThreadRef;
  projectId: string;
  attachable: Array<{ id: string; title: string }>;
  act: Act;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [mode, setMode] = useState<"idle" | "promote" | "attach">("idle");
  const [title, setTitle] = useState(thread.title.slice(0, 200));
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);
  const [role, setRole] = useState<LinkRole>("design");
  const [sources, setSources] = useState<{ default: Source; tracker: "github" | "jira" } | null>(null);
  const [source, setSource] = useState<Source>("local");
  useEffect(() => {
    if (mode !== "promote" || projectId === "") return;
    void rpc.call("creationSources", { projectId }).then((found) => {
      setSources(found);
      setSource(found.default);
    }, () => setSources(null));
  }, [mode, projectId, rpc]);
  const run = async (work: () => Promise<unknown>) => {
    setPending(true);
    await act(work);
    setPending(false);
  };
  const promote = (event: FormEvent) => {
    event.preventDefault();
    void run(() => rpc.call("promote", { threadId: thread.threadId, projectId, title, body, ...(sources && { source }) }));
  };
  return mode === "promote" ? (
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
      {sources ? (
        <select
          className={fieldClass}
          aria-label="Where the issue lives"
          value={source}
          onChange={(e) => setSource(e.target.value as Source)}
        >
          <option value="local">Local (Thruline only)</option>
          <option value={sources.tracker}>{sources.tracker === "jira" ? "Jira" : "GitHub Issues"}</option>
        </select>
      ) : null}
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
  );
}

/** A unit's size: a choice until it is approved, then text. */
export function SizeControl({ unit: { id, size, sizable }, issue, repo, act }: {
  unit: RowUnit;
  /** The issue the unit belongs to, which is itself when it has no sub-issues. */
  issue: string;
  repo: string;
  act: Act;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState(false);
  if (!sizable) return <span className="text-xs text-muted-foreground">{size ? `Size ${size}` : "Unsized"}</span>;
  const choose = async (value: Size) => {
    setPending(true);
    await act(() => rpc.call("setSize", { repo, issue, id, size: value }));
    setPending(false);
  };
  return (
    <select
      className="rounded-md border border-border bg-background px-1 py-0.5 text-xs text-foreground"
      aria-label={`Size of ${issueLabel(id)}`}
      value={size ?? ""}
      disabled={pending}
      onChange={(e) => void choose(e.target.value as Size)}
    >
      <option value="" disabled>
        Unsized
      </option>
      {SIZES.map((option) => (
        <option key={option} value={option}>
          Size {option}
        </option>
      ))}
    </select>
  );
}

// With `subtask`, approves that sub-issue of issue `id` only.
export function ApproveButton({ id, projectId, act, repo, subtask, seen, disabled, onStale }: {
  id: string;
  projectId: string;
  act: Act;
  repo?: string;
  subtask?: string;
  /** The version of the design read, which must still be the one approved. */
  seen?: string;
  disabled?: boolean;
  onStale?: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [approving, setApproving] = useState(false);
  const approve = async () => {
    setApproving(true);
    await act(async () => {
      const result = subtask === undefined
        ? await rpc.call("approve", set({ projectId, id, seen }))
        : await rpc.call("approveSubtask", set({ repo: repo!, parent: id, id: subtask, seen }));
      if (result.stale) onStale?.();
    });
    setApproving(false);
  };
  const label = subtask === undefined ? "Approve design" : `Approve ${issueLabel(subtask)}`;
  return (
    <Button size="sm" disabled={approving || disabled} onClick={() => void approve()}>
      {approving ? "Approving…" : label}
    </Button>
  );
}

/**
 * Archives a closed issue's threads. Uncommitted changes would be lost with the
 * worktree, so those threads need a second click.
 */
export function ArchiveButton({ id, repo, act }: { id: string; repo: string; act: Act }) {
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ left: number; unconfirmed: string[] } | null>(null);
  const archive = async (confirmed?: string[]) => {
    setPending(true);
    await act(async () => setResult(await rpc.call("archive", set({ repo, id, confirmed }))));
    setPending(false);
  };
  const unconfirmed = result?.unconfirmed ?? [];
  return (
    <>
      <Button size="sm" variant="outline" disabled={pending} onClick={() => void archive()}>
        {pending ? "Archiving…" : "Archive"}
      </Button>
      {unconfirmed.length > 0 ? (
        <Button size="sm" variant="outline" disabled={pending} onClick={() => void archive(unconfirmed)}>
          Archive anyway
        </Button>
      ) : null}
      {result && result.left > 0 ? (
        <span role="status" className="text-xs text-muted-foreground">
          Left {result.left} working or waiting {result.left === 1 ? "thread" : "threads"}, to archive once idle.
        </span>
      ) : null}
    </>
  );
}

/** Pauses the issue: it leaves the Queue for the Inbox and its threads are stopped. */
export function SetAsideButton({ id, repo, act }: { id: string; repo: string; act: Act }) {
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState(false);
  const setAside = async () => {
    setPending(true);
    await act(async () => {
      const { failed } = await rpc.call("setAside", { repo, id });
      // The row and banner that asked are gone by now.
      if (failed.length > 0) window.alert(`${issueLabel(id)} is set aside, but these threads could not be stopped: ${failed.join(", ")}`);
    });
    setPending(false);
  };
  return (
    <Button size="sm" variant="ghost" disabled={pending} onClick={() => void setAside()}>
      {pending ? "Setting aside…" : "Set aside"}
    </Button>
  );
}

export function ResumeButton({ id, repo, act }: { id: string; repo: string; act: Act }) {
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState(false);
  const resume = async () => {
    setPending(true);
    await act(() => rpc.call("resume", { repo, id }));
    setPending(false);
  };
  return (
    <Button size="sm" variant="outline" disabled={pending} onClick={() => void resume()}>
      {pending ? "Resuming…" : "Resume"}
    </Button>
  );
}

/** Ends the issue, after saying what that does. */
export function AbandonButton({ id, repo, act }: { id: string; repo: string; act: Act }) {
  const rpc = useRpc<typeof rpcContract>();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const abandon = async () => {
    setConfirming(false);
    setPending(true);
    await act(async () => {
      // The row and banner that asked may be gone by now, so both outcomes are alerts.
      const { failed } = await rpc.call("abandon", { repo, id }).catch((cause) => {
        window.alert(message(cause));
        throw cause;
      });
      if (failed.length > 0) window.alert(`${issueLabel(id)} is abandoned, but these threads could not be stopped: ${failed.join(", ")}`);
    });
    setPending(false);
  };
  return (
    <>
      <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirming(true)}>
        {pending ? "Abandoning…" : "Abandon"}
      </Button>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Abandon #{id}?</DialogTitle>
            <DialogDescription>
              This stops its work, closes its open Thruline pull requests, closes #{id} and its open sub-issues as
              not planned, and archives its threads. Unmerged branches stay, as do threads whose worktree has
              uncommitted changes. Issues “blocked by” #{id} or its sub-issues stay blocked.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button size="sm" variant="destructive" onClick={() => void abandon()}>
              Abandon #{id}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The button that deals with what is waiting on the user. `here` is the thread it is shown on. */
export function NeedAction({ need, issueUrl, projectId, repo, act, here }: {
  need: Need;
  issueUrl: string;
  projectId: string;
  repo: string;
  act: Act;
  here?: string;
}) {
  const navigate = useBbNavigate();
  const { action } = need;
  if (action.kind === "approve") {
    return <ApproveButton id={need.id} projectId={projectId} act={act} repo={repo} subtask={action.subtask} />;
  }
  if (action.kind === "thread") {
    return action.threadId === here ? null : (
      <Button size="sm" variant="outline" onClick={() => navigate.toThread(action.threadId)}>
        Open thread
      </Button>
    );
  }
  const href = action.kind === "pr" ? action.url : issueUrl;
  if (href === "") return null;
  return (
    <LinkChip href={href}>
      {action.kind === "pr" ? "Open PR" : "Open issue"}
    </LinkChip>
  );
}
