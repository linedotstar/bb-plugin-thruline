// The stats page of the Thruline panel: velocity, where the time goes, rework,
// interruptions and each completed issue. It reads only while it is open.
import { useCallback, useEffect, useRef, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { StatsResult, rpcContract } from "../server";
import {
  CATEGORY_TITLES, CLOSED_LIMIT, PHASE_TITLES, SAMPLE, WINDOWS, duration,
  type StatsWindow,
} from "../lib/stats";
import { Button } from "@/components/ui/button";
import { fieldClass, message } from "@/components/shared";

export const PANEL = "board";
/** Where the panel opens the stats of a project. */
export const STATS_PATH = "stats/";

export function ViewSwitch({ view, projectId }: { view: "list" | "stats"; projectId: string | undefined }) {
  const navigate = useBbNavigate();
  return (
    <div role="group" aria-label="View" className="flex gap-1">
      {(["list", "stats"] as const).map((each) => (
        <Button
          key={each}
          size="sm"
          variant="ghost"
          aria-pressed={view === each}
          disabled={!projectId}
          onClick={() => {
            if (each === view) return;
            navigate.toPluginPanel(PANEL, { subPath: each === "stats" ? `${STATS_PATH}${projectId}` : projectId! });
          }}
        >
          {each === "list" ? "List" : "Stats"}
        </Button>
      ))}
    </div>
  );
}

const WINDOW_TITLES: Record<StatsWindow, string> = { "7": "7 days", "30": "30 days", all: "All" };
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const time = (ms: number | null) => (ms === null ? "—" : duration(ms));

function Total({ label, value, previous, note }: {
  label: string;
  value: string;
  /** What it was in the window before, unless there is none. */
  previous: string | undefined;
  note?: string | null;
}) {
  return (
    <div className="min-w-32 rounded-md border border-border px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-xl font-semibold">{value}</dd>
      {previous === undefined ? null : <dd className="text-xs text-muted-foreground">previous: {previous}</dd>}
      {note ? <dd className="text-xs text-muted-foreground">{note}</dd> : null}
    </div>
  );
}

function Bars({ title, buckets, value, per }: {
  title: string;
  buckets: StatsResult["buckets"];
  value: (bucket: StatsResult["buckets"][number]) => number;
  per: "day" | "week";
}) {
  const most = Math.max(1, ...buckets.map(value));
  const label = (bucket: StatsResult["buckets"][number]) =>
    `${per === "week" ? "Week of " : ""}${day(bucket.start)}: ${value(bucket)}`;
  return (
    <figure className="min-w-60 flex-1">
      <figcaption className="text-xs text-muted-foreground">
        {title} per {per} · highest {Math.max(0, ...buckets.map(value))}
      </figcaption>
      <ol className="mt-1 flex h-20 items-end gap-0.5 border-b border-border">
        {buckets.map((bucket) => (
          // The whole column takes the pointer, not just the bar.
          <li key={bucket.start} title={label(bucket)} aria-label={label(bucket)} className="flex h-full min-w-0 flex-1 items-end">
            <span className="w-full rounded-t bg-timeline-accent" style={{ height: `${(value(bucket) / most) * 100}%` }} />
          </li>
        ))}
      </ol>
      {buckets.length > 0 ? (
        <div aria-hidden className="flex justify-between text-xs text-muted-foreground">
          <span>{day(buckets[0]!.start)}</span>
          <span>{day(buckets.at(-1)!.start)}</span>
        </div>
      ) : null}
    </figure>
  );
}

function Velocity({ stats, range }: { stats: StatsResult; range: StatsWindow }) {
  const { totals, previous, buckets } = stats;
  const per = range === "all" ? "week" : "day";
  return (
    <section aria-label="Velocity" className="mt-6">
      <h2 className="mb-2 text-sm font-semibold">Velocity</h2>
      <dl className="flex flex-wrap gap-2">
        <Total
          label="Issues completed"
          value={String(totals.issues)}
          previous={previous ? String(previous.issues) : undefined}
          note={totals.abandoned > 0 ? `${totals.abandoned} abandoned` : null}
        />
        <Total label="Pull requests merged" value={String(totals.pulls)} previous={previous ? String(previous.pulls) : undefined} />
        <Total
          label="Points (S=1, M=2, L=4)"
          value={String(totals.points)}
          previous={previous ? String(previous.points) : undefined}
          note={totals.unsized > 0 ? `${totals.unsized} unsized ${totals.unsized === 1 ? "unit adds" : "units add"} none` : null}
        />
        <Total
          label="Median cycle time"
          value={time(totals.medianCycle)}
          previous={previous ? time(previous.medianCycle) : undefined}
          note={totals.medianCycle === null ? `Needs ${SAMPLE} issues` : null}
        />
      </dl>
      <div className="mt-4 flex flex-wrap gap-4">
        <Bars title="Issues completed" buckets={buckets} value={(bucket) => bucket.issues} per={per} />
        <Bars title="Pull requests merged" buckets={buckets} value={(bucket) => bucket.pulls} per={per} />
        <Bars title="Points" buckets={buckets} value={(bucket) => bucket.points} per={per} />
      </div>
    </section>
  );
}

const cell = "px-2 py-1 text-left align-top";

function Phases({ groups }: { groups: StatsResult["phases"] }) {
  const all = groups[0]!;
  return (
    <section aria-label="Where the time goes" className="mt-6">
      <h2 className="mb-1 text-sm font-semibold">Where the time goes</h2>
      <p className="mb-2 text-xs text-muted-foreground">
        Wall-clock time, nights included: each phase's share of the total, and its median per issue, which needs {SAMPLE} issues.
        Split and unsized issues count in the overall figures only.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-muted-foreground">
            <tr className="border-b border-border">
              <th scope="col" className={cell}>Phase</th>
              {groups.map((group) => (
                <th key={group.group} scope="col" className={cell}>
                  {group.group === "all" ? "Overall" : `Size ${group.group}`} ({group.count})
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {all.phases.map(({ phase }, index) => (
              <tr key={phase} className="border-b border-border">
                <th scope="row" className={`${cell} font-normal`}>{PHASE_TITLES[phase]}</th>
                {groups.map((group) => {
                  const { share, median } = group.phases[index]!;
                  return (
                    <td key={group.group} className={`${cell} min-w-24`}>
                      {share === null ? "—" : `${Math.round(share * 100)}%`}
                      <span className="text-muted-foreground"> · {time(median)}</span>
                      <span aria-hidden className="mt-0.5 block h-1.5">
                        <span className="block h-full rounded-r bg-timeline-accent" style={{ width: `${(share ?? 0) * 100}%` }} />
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

type Rework = StatsResult["rework"];
type Interruptions = StatsResult["interruptions"];

const percent = (part: number, of: number) => (of ? `${Math.round((part / of) * 100)}%` : "—");
const perOne = (count: number, of: number) => (of ? (count / of).toFixed(1) : "—");

function ReworkSection({ rework, previous }: { rework: Rework; previous: Rework | null }) {
  const [all, ...sizes] = rework.rounds;
  const share = (of: Rework, part: "conflicted" | "failedChecks") => percent(of[part], of.pulls);
  return (
    <section aria-label="Rework" className="mt-6">
      <h2 className="mb-1 text-sm font-semibold">Rework</h2>
      <p className="mb-2 text-xs text-muted-foreground">
        Of the issues completed in the window, per unit (what gets one pull request) and per merged pull request.
        {rework.unreviewed > 0
          ? ` ${rework.unreviewed} ${rework.unreviewed === 1 ? "unit has" : "units have"} no recorded review and ${rework.unreviewed === 1 ? "is" : "are"} left out of the review figures.`
          : ""}
      </p>
      <dl className="flex flex-wrap gap-2">
        <Total
          label="Passed first review"
          value={percent(rework.firstPass, rework.units)}
          previous={previous ? percent(previous.firstPass, previous.units) : undefined}
          note={`${rework.firstPass} of ${rework.units} units`}
        />
        <Total
          label="Median review rounds"
          value={String(all!.median ?? "—")}
          previous={previous ? String(previous.rounds[0]!.median ?? "—") : undefined}
          note={all!.median === null
            ? `Needs ${SAMPLE} units`
            : sizes.map((each) => `${each.group} ${each.median ?? "—"}`).join(" · ")}
        />
        <Total
          label="Had a merge conflict"
          value={share(rework, "conflicted")}
          previous={previous ? share(previous, "conflicted") : undefined}
          note={`${rework.conflicted} of ${rework.pulls} pull requests`}
        />
        <Total
          label="Had failed checks"
          value={share(rework, "failedChecks")}
          previous={previous ? share(previous, "failedChecks") : undefined}
          note={`${rework.failedChecks} of ${rework.pulls} pull requests`}
        />
        <Total
          label="Comments per pull request"
          value={perOne(rework.comments, rework.pulls)}
          previous={previous ? perOne(previous.comments, previous.pulls) : undefined}
          note={`${rework.comments} sent to Build threads`}
        />
      </dl>
    </section>
  );
}

function InterruptionsSection({ found, previous, since }: {
  found: Interruptions;
  previous: Interruptions | null;
  since: number;
}) {
  return (
    <section aria-label="Interruptions" className="mt-6">
      <h2 className="mb-1 text-sm font-semibold">Interruptions</h2>
      <p className="mb-2 text-xs text-muted-foreground">
        Times Thruline needed you outside approval and review, for issues completed in the window. Recorded since{" "}
        {new Date(since).toLocaleDateString(undefined, { dateStyle: "medium" })}.
        {found.before > 0
          ? ` ${found.before} ${found.before === 1 ? "issue" : "issues"} completed before then ${found.before === 1 ? "is" : "are"} left out.`
          : ""}
      </p>
      <dl className="flex flex-wrap gap-2">
        <Total
          label="Interruptions per issue"
          value={perOne(found.total, found.issues)}
          previous={previous ? perOne(previous.total, previous.issues) : undefined}
          note={`${found.total} over ${found.issues} ${found.issues === 1 ? "issue" : "issues"}`}
        />
        <Total
          label="Issues with none"
          value={percent(found.uninterrupted, found.issues)}
          previous={previous ? percent(previous.uninterrupted, previous.issues) : undefined}
          note={`${found.uninterrupted} of ${found.issues}`}
        />
      </dl>
      {found.total > 0 ? (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-muted-foreground">
              <tr className="border-b border-border">
                <th scope="col" className={cell}>Cause</th>
                <th scope="col" className={cell}>Count</th>
                <th scope="col" className={cell}>Total time</th>
              </tr>
            </thead>
            <tbody>
              {found.categories.map(({ category, count, time: total }) => (
                <tr key={category} className="border-b border-border">
                  <th scope="row" className={`${cell} font-normal`}>{CATEGORY_TITLES[category]}</th>
                  <td className={cell}>{count}</td>
                  <td className={cell}>{duration(total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

type Row = StatsResult["issues"][number];

const COLUMNS: Array<{ id: string; title: string; hint?: string; value: (row: Row) => number | null; show: (row: Row) => string }> = [
  {
    id: "size",
    title: "Size or points",
    // A size sorts as its points do.
    value: (row) => row.points,
    show: (row) => {
      if (!row.split) return row.size ?? "—";
      const unsized = row.unsized > 0 ? ` (${row.unsized} unsized)` : "";
      return `${row.points === null ? "—" : `${row.points} pts`}${unsized}`;
    },
  },
  { id: "completed", title: "Completed", value: (row) => row.completedAt, show: (row) => day(row.completedAt) },
  { id: "cycle", title: "Cycle time", value: (row) => row.cycle, show: (row) => time(row.cycle) },
  {
    id: "waiting",
    title: "Waiting on you",
    hint: "Waiting for approval and in Your review",
    value: (row) => row.waiting,
    show: (row) => time(row.waiting),
  },
  {
    id: "rounds",
    title: "Review rounds",
    value: (row) => row.rounds,
    show: (row) => {
      const unreviewed = row.split && row.unreviewed > 0 ? ` (${row.unreviewed} unreviewed)` : "";
      return `${row.rounds ?? "—"}${unreviewed}`;
    },
  },
  { id: "interruptions", title: "Interruptions", value: (row) => row.interruptions, show: (row) => String(row.interruptions ?? "—") },
  { id: "added", title: "Lines added", value: (row) => row.added, show: (row) => (row.added === null ? "—" : `+${row.added}`) },
  { id: "removed", title: "Lines removed", value: (row) => row.removed, show: (row) => (row.removed === null ? "—" : `−${row.removed}`) },
];

function Issues({ issues }: { issues: Row[] }) {
  const [sort, setSort] = useState({ by: "completed", down: true });
  const value = sort.by === "issue" ? (row: Row) => Number(row.id) : COLUMNS.find((column) => column.id === sort.by)!.value;
  const rows = [...issues].sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    // What is missing goes last either way.
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    return sort.down ? y - x : x - y;
  });
  const heading = (id: string, title: string, hint?: string) => (
    <th key={id} scope="col" className={cell} aria-sort={sort.by === id ? (sort.down ? "descending" : "ascending") : undefined}>
      <button
        type="button"
        title={hint}
        className="cursor-pointer font-medium hover:text-foreground"
        onClick={() => setSort({ by: id, down: sort.by === id ? !sort.down : true })}
      >
        {title}
        {sort.by === id ? <span aria-hidden>{sort.down ? " ↓" : " ↑"}</span> : null}
      </button>
    </th>
  );
  return (
    <section aria-label="Issues" className="mt-6">
      <h2 className="mb-2 text-sm font-semibold">
        Issues <span className="text-muted-foreground">{issues.length}</span>
      </h2>
      {issues.length === 0 ? (
        <p className="text-sm text-muted-foreground">No issues were completed in this window.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-muted-foreground">
              <tr className="border-b border-border">
                {heading("issue", "Issue")}
                {COLUMNS.map((column) => heading(column.id, column.title, column.hint))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b border-border">
                  <td className={`${cell} min-w-48`}>
                    <a href={row.url} target="_blank" rel="noreferrer" className="hover:underline">
                      <span className="text-muted-foreground">#{row.id}</span> {row.title}
                    </a>
                  </td>
                  {COLUMNS.map((column) => (
                    <td key={column.id} className={`${cell} whitespace-nowrap`}>{column.show(row)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function StatsPage({ projectId }: { projectId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [projects, setProjects] = useState<Array<{ id: string; name: string }> | null>(null);
  const [range, setRange] = useState<StatsWindow>("30");
  const [stats, setStats] = useState<StatsResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Numbers the calls, so a slow answer never replaces that of another window.
  const asked = useRef(0);

  useEffect(() => {
    localStorage.setItem("thruline:project", projectId);
  }, [projectId]);

  useEffect(() => {
    rpc.call("projects").then((result) => setProjects(result.projects), (cause) => setError(message(cause)));
  }, [rpc]);

  const read = useCallback(() => {
    const call = ++asked.current;
    setError(null);
    setLoading(true);
    rpc.call("stats", { projectId, window: range }).then(
      (result) => {
        if (call !== asked.current) return;
        setStats(result);
        setLoading(false);
      },
      (cause) => {
        if (call !== asked.current) return;
        // Never older or partial totals beside an error.
        setStats(null);
        setError(message(cause));
        setLoading(false);
      },
    );
  }, [rpc, projectId, range]);

  useEffect(() => {
    setStats(null);
    read();
  }, [read]);

  return (
    <div className="h-full min-h-0 flex-1 overflow-auto p-4">
      <div className="flex flex-wrap items-center gap-2">
        <select
          className={`${fieldClass} max-w-xs`}
          aria-label="Project"
          value={projectId}
          onChange={(e) => navigate.toPluginPanel(PANEL, { subPath: `${STATS_PATH}${e.target.value}`, replace: true })}
        >
          {projects?.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
        <ViewSwitch view="stats" projectId={projectId} />
        <select
          className="rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground"
          aria-label="Window"
          value={range}
          onChange={(e) => setRange(e.target.value as StatsWindow)}
        >
          {WINDOWS.map((each) => (
            <option key={each} value={each}>
              {WINDOW_TITLES[each]}
            </option>
          ))}
        </select>
        <Button size="sm" variant="ghost" disabled={loading} onClick={read}>
          Refresh
        </Button>
      </div>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {loading && !stats ? <p className="mt-4 text-sm text-muted-foreground">Loading…</p> : null}
      {stats ? (
        <>
          {stats.more ? (
            <p className="mt-3 text-sm text-muted-foreground">
              There are more than {CLOSED_LIMIT} closed issues. Only the {CLOSED_LIMIT} newest are counted.
            </p>
          ) : null}
          <Velocity stats={stats} range={range} />
          <Phases groups={stats.phases} />
          <ReworkSection rework={stats.rework} previous={stats.previousRework} />
          <InterruptionsSection
            found={stats.interruptions}
            previous={stats.previousInterruptions}
            since={stats.recordedSince}
          />
          <Issues issues={stats.issues} />
        </>
      ) : null}
    </div>
  );
}
