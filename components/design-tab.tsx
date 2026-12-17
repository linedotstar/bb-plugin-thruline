// The design of a thread's issue in the side panel: its description and
// subtasks, to read, approve or send back.
import { useCallback, useEffect, useState } from "react";
import { issueLabel, trackerNameOf } from "../lib/dialect";
import type { ReactNode } from "react";
import { Markdown, useBbNavigate, useComposer, useRpc, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import type { Design, ThreadCard, rpcContract } from "../server";
import { since } from "../lib/banner";
import { requestFocus } from "../lib/focus";
import { needsYou, rowOf } from "../lib/list";
import { ApproveButton, SizeControl, message, type Act } from "@/components/shared";
import { useThreadCard } from "@/components/thread-card";
import { Button } from "@/components/ui/button";

const Page = ({ children }: { children: ReactNode }) => (
  <div className="h-full min-h-0 flex-1 overflow-auto p-4 text-sm">{children}</div>
);

const Problem = ({ children }: { children: ReactNode }) => (
  <p role="alert" className="mt-3 text-sm text-destructive">
    {children}
  </p>
);

export function DesignTab({ threadId }: ExperimentalThreadTabProps) {
  const { data, error, act } = useThreadCard(threadId, undefined, true);
  if (data?.kind !== "issue") {
    return (
      <Page>
        {error ? <Problem>{error}</Problem> : (
          <p className="text-muted-foreground">
            {!data ? "Loading…" : data.kind === "aside" ? `${issueLabel(data.issue.id)} is set aside.` : "This thread is not linked to an issue."}
          </p>
        )}
      </Page>
    );
  }
  return (
    <IssueDesign
      key={`${data.repo}#${data.card.id}`}
      threadId={threadId}
      data={data}
      act={act}
      error={error}
    />
  );
}

function IssueDesign({ threadId, data, act, error }: {
  threadId: string;
  data: Extract<ThreadCard, { kind: "issue" }>;
  act: Act;
  error: string | null;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const composer = useComposer();
  const { card, repo, projectId, designThreadId } = data;
  const { id } = card;
  // Read once, so that what is approved is what was read.
  const [design, setDesign] = useState<(Design & { readAt: number }) | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [now, setNow] = useState(Date.now);
  const load = useCallback(() => {
    rpc.call("issueDesign", { repo, id }).then(
      (result) => {
        setDesign({ ...result, readAt: Date.now() });
        setNow(Date.now());
        setStale(false);
        setFailed(null);
      },
      (cause) => setFailed(message(cause)),
    );
  }, [rpc, repo, id]);
  useEffect(load, [load]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  // Sizes come from the card, which follows changes, not from the design as read.
  const sizeOf = (unitId: string) => {
    const unit = card.units.find((candidate) => candidate.id === unitId);
    return unit ? <SizeControl unit={unit} issue={id} repo={repo} act={act} /> : null;
  };

  const approvals = needsYou([rowOf(card)]).flatMap(({ action }) => (action.kind === "approve" ? [action] : []));

  const requestChanges = () => {
    if (designThreadId === null) return;
    if (designThreadId === threadId) return composer.focus();
    navigate.toThread(designThreadId);
    requestFocus(designThreadId);
  };

  return (
    <Page>
      <div className="flex flex-wrap items-center gap-2 border-b border-border pb-2">
        <h2 className="mr-auto font-semibold">
          <span className="text-muted-foreground">#{id}</span> Design
        </h2>
        {sizeOf(id)}
        {design ? <span className="text-xs text-muted-foreground">read {since(design.readAt, now)} ago ·</span> : null}
        <Button size="sm" variant="ghost" onClick={load}>
          Reread
        </Button>
        {card.url === "" ? null : (
          <a href={card.url} target="_blank" rel="noreferrer" className="text-xs underline underline-offset-2">
            {trackerNameOf(card.url)} ↗
          </a>
        )}
      </div>
      {failed ? <Problem>{failed}</Problem> : null}
      {design ? (
        <>
          {design.body.trim() ? (
            // Thruline's own marker is hidden, as on GitHub.
            <Markdown className="mt-3" content={design.body.replace(/<!-- thruline:[^>]*-->/g, "")} />
          ) : (
            <p className="mt-3 text-muted-foreground">No description.</p>
          )}
          {design.subtasks.length > 0 ? (
            <section aria-label="Subtasks" className="mt-4">
              <h3 className="mb-1 font-semibold">Subtasks</h3>
              <ul className="space-y-1">
                {design.subtasks.map((subtask) => (
                  <li key={subtask.id} className="flex flex-wrap items-baseline gap-x-3">
                    <a href={subtask.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 hover:underline">
                      <span className="text-muted-foreground">#{subtask.id}</span> {subtask.title}
                    </a>
                    <span className="text-xs text-muted-foreground">
                      {subtask.state === "completed" ? "done" : subtask.state === "dropped" ? "not planned" : ""}
                      {subtask.blocked
                        ? subtask.blocked.by.length > 0
                          ? `blocked by ${subtask.blocked.by.map((blocker) => blocker.name).join(", ")}`
                          : "blocked: links unreadable"
                        : ""}
                    </span>
                    {sizeOf(subtask.id)}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : failed ? null : (
        <p className="mt-3 text-muted-foreground">Loading…</p>
      )}
      {stale ? <Problem>The design changed on {trackerNameOf(card.url)} since you read it. Reread it, then approve.</Problem> : null}
      {error ? <Problem>{error}</Problem> : null}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {approvals.map(({ subtask }) => (
          <ApproveButton
            key={subtask ?? id}
            id={id}
            projectId={projectId}
            repo={repo}
            subtask={subtask}
            act={act}
            seen={design?.version}
            disabled={!design}
            onStale={() => setStale(true)}
          />
        ))}
        {card.stage === "done" ? null : (
          <Button size="sm" variant="outline" disabled={designThreadId === null} onClick={requestChanges}>
            Request changes
          </Button>
        )}
        {card.stage !== "done" && designThreadId === null ? (
          <span className="text-xs text-muted-foreground">This issue has no Design thread.</span>
        ) : null}
      </div>
    </Page>
  );
}
