// Sources: what Thruline reads to find your work, and what new items default to. Each item carries
// its own repository and tracker, so there is nothing to choose per repository here. Jira's site,
// email and token are Thruline's plugin settings, never entered or shown here.
import { useEffect, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { fieldClass, message } from "@/components/shared";

type Sources = {
  github: { enabled: boolean };
  jira: {
    enabled: boolean; jql: string; newProject: string;
    configured: boolean; site: string | null; email: string | null; hasToken: boolean;
  };
  defaults: { tracker: "github" | "jira" | "local"; repo: string };
};

interface Check {
  ok: boolean;
  project?: string;
  problems: string[];
}

export function SourcesButton({ projects }: { projects: Array<{ id: string; name: string; repo: string }> }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [open, setOpen] = useState(false);
  const [sources, setSources] = useState<Sources | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setCheck(null);
    rpc.call("sources", {}).then(setSources, (cause) => setError(message(cause)));
  }, [open, rpc]);

  const run = async (work: () => Promise<void>) => {
    setPending(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setPending(false);
    }
  };

  const change = (patch: Partial<Sources>) => sources && setSources({ ...sources, ...patch });
  const changeJira = (patch: Partial<Sources["jira"]>) => sources && setSources({ ...sources, jira: { ...sources.jira, ...patch } });

  const verify = () => run(async () => {
    setCheck(await rpc.call("checkJira", { projectKey: sources?.jira.newProject.trim() || undefined }));
  });

  const save = () => run(async () => {
    if (!sources) return;
    const { github, jira, defaults } = sources;
    await rpc.call("setSources", {
      github, jira: { enabled: jira.enabled, jql: jira.jql, newProject: jira.newProject }, defaults,
    });
    setOpen(false);
  });

  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        ⚙ Sources
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Sources</DialogTitle>
            <DialogDescription>
              Where Thruline finds your work. Each item carries its own repository and tracker. Branches and pull requests stay on GitHub.
            </DialogDescription>
          </DialogHeader>
          {sources ? (
            <div className="flex flex-col gap-3 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={sources.github.enabled}
                  onChange={(e) => change({ github: { enabled: e.target.checked } })}
                />
                GitHub: issues assigned to me
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={sources.jira.enabled} onChange={(e) => changeJira({ enabled: e.target.checked })} />
                Jira: <code>assignee = currentUser() AND statusCategory != Done</code>
              </label>
              {sources.jira.enabled ? (
                <div className="ml-6 flex flex-col gap-3">
                  <label className="flex flex-col gap-1">
                    Extra JQL
                    <Input
                      className={fieldClass}
                      placeholder="labels = web"
                      value={sources.jira.jql}
                      onChange={(e) => changeJira({ jql: e.target.value })}
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    Jira project for new issues
                    <Input
                      className={fieldClass}
                      placeholder="PROJ"
                      value={sources.jira.newProject}
                      onChange={(e) => { changeJira({ newProject: e.target.value.toUpperCase() }); setCheck(null); }}
                    />
                  </label>
                  {sources.jira.configured ? (
                    <p className="text-muted-foreground">
                      {sources.jira.site} as {sources.jira.email}
                    </p>
                  ) : (
                    <p className="text-muted-foreground">
                      Add the Jira site URL, email and API token in Thruline&apos;s plugin settings.{" "}
                      <button type="button" className="underline" onClick={() => navigate.experimental_toSettings()}>
                        Open settings
                      </button>
                    </p>
                  )}
                  <div>
                    <Button size="sm" variant="outline" disabled={pending || !sources.jira.configured} onClick={() => void verify()}>
                      Verify
                    </Button>
                  </div>
                  {check ? (
                    <div className={check.ok ? "text-foreground" : "text-destructive"}>
                      {check.ok ? <p>Connected{check.project ? `. Project: ${check.project}` : ""}.</p> : null}
                      {check.problems.map((problem) => <p key={problem}>{problem}</p>)}
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                New items default to
                <select
                  className={fieldClass}
                  aria-label="Tracker of new items"
                  value={sources.defaults.tracker}
                  onChange={(e) => change({ defaults: { ...sources.defaults, tracker: e.target.value as Sources["defaults"]["tracker"] } })}
                >
                  <option value="github">GitHub</option>
                  <option value="jira">Jira</option>
                  <option value="local">Local, in Thruline only</option>
                </select>
                in
                <select
                  className={fieldClass}
                  aria-label="Repository of new items"
                  value={sources.defaults.repo}
                  onChange={(e) => change({ defaults: { ...sources.defaults, repo: e.target.value } })}
                >
                  <option value="">the thread&apos;s project</option>
                  {[...new Set(projects.map((project) => project.repo))].map((repo) => (
                    <option key={repo} value={repo}>
                      {repo}
                    </option>
                  ))}
                </select>
              </div>
              {error ? <p className="text-destructive">{error}</p> : null}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{error ?? "Loading…"}</p>
          )}
          <DialogFooter>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={pending || sources === null} onClick={() => void save()}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
