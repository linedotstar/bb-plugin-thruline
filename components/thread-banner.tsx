// The banner above the composer of every thread linked to an issue: what the
// current stage needs, and what is waiting on the user.
import { useEffect, useState } from "react";
import { issueLabel } from "../lib/dialect";
import { experimental_useAppPanel, useBbNavigate, useComposer } from "@get-bb/plugin-sdk/app";
import type { ThreadCard } from "../server";
import { ROLE_TITLES } from "../lib/board";
import { needText, summary } from "../lib/banner";
import { onFocusRequest } from "../lib/focus";
import { needsYou, rowOf } from "../lib/list";
import {
  AbandonButton, InboxActions, NeedAction, ResumeButton, SetAsideButton, fieldClass, type Act,
} from "@/components/shared";
import { DESIGN_TAB, useThreadCard } from "@/components/thread-card";
import { Button } from "@/components/ui/button";

const bannerClass = "space-y-1 rounded-lg border border-border bg-card p-2 text-sm";
const lineClass = "flex flex-wrap items-center gap-2";

export function ThreadBanner() {
  const composer = useComposer();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  useEffect(() => {
    if (threadId === null) return;
    // After bb has finished placing focus on the thread just opened.
    return onFocusRequest(threadId, () => setTimeout(() => composer.focus()));
  }, [composer, threadId]);
  return threadId === null ? null : <Banner key={threadId} threadId={threadId} />;
}

function Banner({ threadId }: { threadId: string }) {
  const [chosen, setChosen] = useState(() => localStorage.getItem("thruline:project") ?? "");
  const { data, error, act } = useThreadCard(threadId, chosen || undefined);
  const problem = error ? (
    <p role="alert" className="text-xs text-destructive">
      {error}
    </p>
  ) : null;
  if (!data || data.kind === "none") return problem;
  if (data.kind === "inbox") {
    return (
      <div role="region" aria-label="Thruline" className={bannerClass}>
        <Inbox data={data} act={act} onProject={setChosen} />
        {problem}
      </div>
    );
  }
  if (data.kind === "aside") {
    const { issue, repo } = data;
    return (
      <div role="region" aria-label={`Thruline ${issueLabel(issue.id)}, set aside`} className={bannerClass}>
        <div className={lineClass}>
          <p className="min-w-0 flex-1 text-xs">
            <span className="text-muted-foreground">#{issue.id}</span> Set aside
          </p>
          <ResumeButton id={issue.id} repo={repo} act={act} />
          <AbandonButton id={issue.id} repo={repo} act={act} />
        </div>
        {problem}
      </div>
    );
  }
  return <Issue threadId={threadId} data={data} act={act} problem={problem} />;
}

function Inbox({ data, act, onProject }: {
  data: Extract<ThreadCard, { kind: "inbox" }>;
  act: Act;
  onProject: (projectId: string) => void;
}) {
  const { thread, projectId, projects, attachable } = data;
  return (
    <>
      <div className={lineClass}>
        <p className="min-w-0 flex-1 text-xs">Tracked in Thruline, with no issue yet</p>
        {projects.length > 1 ? (
          <select
            className={`${fieldClass} max-w-48`}
            aria-label="Project for the issue"
            value={projectId ?? ""}
            onChange={(e) => onProject(e.target.value)}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      {data.error ? (
        <p role="alert" className="text-xs text-destructive">
          {data.error}
        </p>
      ) : null}
      <InboxActions thread={thread} projectId={projectId ?? ""} attachable={attachable} act={act} />
    </>
  );
}

function Issue({ threadId, data, act, problem }: {
  threadId: string;
  data: Extract<ThreadCard, { kind: "issue" }>;
  act: Act;
  problem: React.ReactNode;
}) {
  const navigate = useBbNavigate();
  const panel = experimental_useAppPanel();
  const { card, projectId, repo } = data;
  const row = rowOf(card);
  const needs = needsYou([row]);
  // What is being approved is named in full.
  const titled = needs.some((need) => need.action.kind === "approve");
  const number = <span className="text-muted-foreground">#{row.id}</span>;
  const viewDesign = (
    <Button size="sm" variant="outline" onClick={() => panel.openTab({ tab: DESIGN_TAB, title: `${issueLabel(row.id)} Design` })}>
      View design
    </Button>
  );
  const ending = row.stage === "done" ? null : (
    <>
      <SetAsideButton id={row.id} repo={repo} act={act} />
      <AbandonButton id={row.id} repo={repo} act={act} />
    </>
  );
  const about = needs.length === 0 ? summary(row, threadId) : null;
  const { thread } = about ?? { thread: null };
  return (
    <div
      role="region"
      aria-label={`Thruline ${issueLabel(row.id)}${needs.length > 0 ? ", waiting on you" : ""}`}
      className={`${bannerClass} ${needs.length > 0 ? "border-l-4 border-l-primary" : ""}`}
    >
      {titled ? (
        <p className="truncate font-medium">
          {number} {row.title}
        </p>
      ) : null}
      {about ? (
        <div className={lineClass}>
          <p className="min-w-0 flex-1 text-xs">
            {number} {about.text}
          </p>
          {viewDesign}
          {thread ? (
            <Button size="sm" variant="outline" onClick={() => navigate.toThread(thread.threadId)}>
              {ROLE_TITLES[thread.role]} thread
            </Button>
          ) : null}
          {ending}
        </div>
      ) : (
        needs.map((need, index) => (
          // Two subtasks can share a title and a reason.
          <div key={`${index} ${need.name} ${need.reason}`} className={lineClass}>
            <p className="min-w-0 flex-1 text-xs">
              {titled ? null : <>{number} </>}
              {needText(need, row, card.subIssueCount)}
            </p>
            {index === 0 ? viewDesign : null}
            <NeedAction need={need} issueUrl={row.url} projectId={projectId} repo={repo} act={act} here={threadId} />
            {index === 0 ? ending : null}
          </div>
        ))
      )}
      {problem}
    </div>
  );
}
