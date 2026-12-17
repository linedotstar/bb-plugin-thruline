// The issue tracker of a repository: GitHub, or a Jira project. Jira's site, email
// and token are Thruline's plugin settings, never entered or shown here.
import { useEffect, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { fieldClass, message } from "@/components/shared";

interface Binding {
  kind: "github" | "jira";
  projectKey: string | null;
  jira: { site: string | null; email: string | null; hasToken: boolean };
}

interface Check {
  ok: boolean;
  project?: string;
  problems: string[];
}

/**
 * Until sources are account-level, a repository still has its tracker here. The board is one for
 * all of them, so the repository is picked in the dialog.
 */
export function TrackerBinding({ projects }: { projects: Array<{ id: string; name: string }> }) {
  const rpc = useRpc<typeof rpcContract>();
  const [chosen, setChosen] = useState("");
  const projectId = projects.find((project) => project.id === chosen)?.id ?? projects[0]?.id ?? "";
  const navigate = useBbNavigate();
  const [open, setOpen] = useState(false);
  const [binding, setBinding] = useState<Binding | null>(null);
  const [kind, setKind] = useState<"github" | "jira">("github");
  const [key, setKey] = useState("");
  const [check, setCheck] = useState<Check | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [local, setLocal] = useState(false);

  useEffect(() => {
    if (!open || projectId === "") return;
    setError(null);
    setCheck(null);
    rpc.call("creationSources", { projectId }).then((found) => setLocal(found.default === "local"), () => {});
    rpc.call("trackerBinding", { projectId }).then(
      (found) => {
        setBinding(found);
        setKind(found.kind);
        setKey(found.projectKey ?? "");
      },
      (cause) => setError(message(cause)),
    );
  }, [open, projectId, rpc]);

  const configured = binding !== null && binding.jira.site !== null && binding.jira.email !== null && binding.jira.hasToken;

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

  const verify = () => run(async () => setCheck(await rpc.call("checkJira", { projectKey: key.trim() || undefined })));

  const save = () => run(async () => {
    await rpc.call("setTrackerBinding", { projectId, kind, ...(kind === "jira" && { projectKey: key.trim() }) });
    // The tracker may have changed, so its own source is the one that is not local.
    await rpc.call("setDefaultSource", { projectId, source: local ? "local" : kind });
    setOpen(false);
  });

  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        Issue tracker
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Issue tracker</DialogTitle>
            <DialogDescription>
              Where this repository&apos;s issues live. Branches and pull requests stay on GitHub either way.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3 text-sm">
            {projects.length > 1 ? (
              <select className={fieldClass} aria-label="Repository" value={projectId} onChange={(e) => setChosen(e.target.value)}>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            ) : null}
            <div className="flex gap-4" role="radiogroup" aria-label="Issue tracker">
              {(["github", "jira"] as const).map((choice) => (
                <label key={choice} className="flex items-center gap-1">
                  <input type="radio" name="tracker" checked={kind === choice} onChange={() => { setKind(choice); setCheck(null); }} />
                  {choice === "github" ? "GitHub Issues" : "Jira"}
                </label>
              ))}
            </div>
            {kind === "jira" ? (
              <>
                <label className="flex flex-col gap-1">
                  Jira project key
                  <Input
                    className={fieldClass}
                    placeholder="PROJ"
                    value={key}
                    onChange={(e) => { setKey(e.target.value.toUpperCase()); setCheck(null); }}
                  />
                </label>
                {binding && !configured ? (
                  <p className="text-muted-foreground">
                    Add the Jira site URL, email and API token in Thruline&apos;s plugin settings first.{" "}
                    <button type="button" className="underline" onClick={() => navigate.experimental_toSettings()}>
                      Open settings
                    </button>
                  </p>
                ) : binding ? (
                  <p className="text-muted-foreground">
                    {binding.jira.site} as {binding.jira.email}
                  </p>
                ) : null}
                <div>
                  <Button size="sm" variant="outline" disabled={pending || !configured} onClick={() => void verify()}>
                    Check connection
                  </Button>
                </div>
                {check ? (
                  <div className={check.ok ? "text-foreground" : "text-destructive"}>
                    {check.ok ? <p>Connected{check.project ? `. Project: ${check.project}` : ""}.</p> : null}
                    {check.problems.map((problem) => <p key={problem}>{problem}</p>)}
                  </div>
                ) : null}
              </>
            ) : null}
            <label className="flex flex-col gap-1">
              New items
              <select
                className={fieldClass}
                value={local ? "local" : "tracker"}
                onChange={(e) => setLocal(e.target.value === "local")}
              >
                <option value="tracker">{kind === "jira" ? "In Jira" : "In GitHub Issues"}</option>
                <option value="local">Local, in Thruline only</option>
              </select>
              <span className="text-muted-foreground">
                The default when an item is created. The one creating it can choose the other.
              </span>
            </label>
            {error ? <p className="text-destructive">{error}</p> : null}
          </div>
          <DialogFooter>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={pending || binding === null || (kind === "jira" && !configured)} onClick={() => void save()}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
