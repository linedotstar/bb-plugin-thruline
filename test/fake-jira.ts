import { createReads } from "../lib/gh";
import { createJiraClient, jiraTracker, type JiraScope } from "../lib/jira";

export const SITE = "https://acme.atlassian.net";
export const TOKEN = "s3cret-token";

export interface Fake {
  key: string;
  summary?: string;
  category?: "new" | "indeterminate" | "done";
  resolution?: string | null;
  labels?: string[];
  created?: string;
  resolved?: string | null;
  reporter?: string | null;
  parent?: string;
  /** An epic the issue is under, as Jira Cloud's `parent` gives it (hierarchy level 1). It need not be among the issues. */
  epic?: { key: string; summary?: string };
  /** The issue type's hierarchy level: 1 for an epic, 0 for a task, -1 for a sub-task. */
  level?: number;
  subtasks?: string[];
  blockedBy?: Array<{ key: string; category: string }>;
  description?: unknown;
  property?: unknown;
  changelog?: Array<{ created: string; items: object[] }>;
  type?: string;
  updated?: string;
  comments?: Array<{ author: string; created: string; body: unknown }>;
  /** What the search index still has of the issue after a write. */
  indexed?: ReturnType<typeof raw>;
  touched?: boolean;
  /** False when the issue is assigned to somebody else: `assignee = currentUser()` leaves it out. */
  mine?: boolean;
}

export interface FakeTransition {
  id: string;
  name: string;
  to: { statusCategory: { key: string } };
  fields?: { resolution?: { allowedValues?: Array<{ name: string }> } };
}

export const raw = (f: Fake) => ({
  key: f.key,
  fields: {
    summary: f.summary ?? `Issue ${f.key}`,
    status: { name: f.category === "done" ? "Done" : "To Do", statusCategory: { key: f.category ?? "new" } },
    resolution: f.resolution ? { name: f.resolution } : null,
    resolutiondate: f.resolved ?? null,
    labels: f.labels ?? [],
    created: f.created ?? "2026-01-01T10:00:00.000+0200",
    updated: f.updated ?? "2026-01-01T10:00:00.000+0200",
    issuetype: { name: f.type ?? (f.parent ? "Sub-task" : "Task"), subtask: f.parent !== undefined, hierarchyLevel: f.level ?? (f.parent ? -1 : f.type === "Epic" ? 1 : 0) },
    creator: { displayName: "Creator" },
    reporter: f.reporter === null ? null : { displayName: f.reporter ?? "Ann" },
    parent: f.parent
      ? { key: f.parent }
      : f.epic
        ? { key: f.epic.key, fields: { summary: f.epic.summary ?? `Epic ${f.epic.key}`, issuetype: { name: "Epic", hierarchyLevel: 1 } } }
        : undefined,
    subtasks: (f.subtasks ?? []).map((key) => ({ key })),
    issuelinks: (f.blockedBy ?? []).map(({ key, category }) => ({
      type: { name: "Blocks" }, inwardIssue: { key, fields: { status: { statusCategory: { key: category } } } },
    })),
  },
});

export function fakeJira(issues: Fake[]) {
  const requests: Array<{ method: string; url: URL; headers: Headers; body: any }> = [];
  const searches: string[] = [];
  let pageSize = 100;
  let rateLimits: Response[] = [];
  let lag = false;
  let clock = 0;
  let counter = 100;
  let localIds = 0;
  let failing: Response | null = null;
  const written: Array<{ method: string; path: string; body: any }> = [];
  const state = {
    types: [
      { id: "10", name: "Task", subtask: false }, { id: "11", name: "Bug", subtask: false }, { id: "12", name: "Sub-task", subtask: true },
    ] as Array<{ id: string; name: string; subtask: boolean }>,
    transitions: [
      { id: "21", name: "Start", to: { statusCategory: { key: "indeterminate" } } },
      { id: "31", name: "Done", to: { statusCategory: { key: "done" } }, fields: { resolution: { allowedValues: [{ name: "Fixed" }, { name: "Done" }, { name: "Won't Do" }] } } },
    ] as FakeTransition[],
  };
  /** Jira adds `localId`s to what it stores. */
  const stored = (node: any): any => Array.isArray(node) ? node.map(stored)
    : node && typeof node === "object"
      ? Object.fromEntries(Object.entries(node).map(([k, v]) => [k, stored(v)]).concat(
        node.type === "taskItem" || node.type === "taskList" ? [["attrs", { ...node.attrs, localId: `srv-${++localIds}` }]] : []))
      : node;
  const touch = (f: Fake) => {
    if (lag && !f.indexed) f.indexed = raw(f);
    clock++;
    f.updated = `2026-02-01T10:${String(clock).padStart(2, "0")}:00.000+0000`;
    f.touched = true;
  };
  const respond = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    requests.push({ method: init.method!, url, headers: new Headers(init.headers), body });
    const limited = rateLimits.shift();
    if (limited) return limited;
    if (failing && init.method !== "GET" && !url.pathname.endsWith("/search/jql")) {
      const response = failing;
      failing = null;
      return response;
    }
    if (init.method !== "GET" && !url.pathname.endsWith("/search/jql")) written.push({ method: init.method!, path: url.pathname.replace(/^.*\/rest\/api\/3/, ""), body });
    const path = url.pathname.replace(/^.*\/rest\/api\/3/, "");
    const issue = (key: string) => issues.find((candidate) => candidate.key === key);
    if (path === "/search/jql") {
      const jql: string = body.jql;
      searches.push(jql);
      let found = issues;
      if (/statusCategory != Done/.test(jql)) found = found.filter((i) => i.category !== "done");
      else if (/statusCategory = Done/.test(jql)) {
        found = found.filter((i) => i.category === "done").sort((a, b) => (b.resolved ?? "").localeCompare(a.resolved ?? ""));
      }
      if (/updated >=/.test(jql)) found = found.filter((i) => i.labels?.includes("touched") || i.touched);
      if (/key in \(/.test(jql)) {
        const keys = [...jql.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        found = found.filter((i) => keys.includes(i.key));
      }
      if (/assignee = currentUser\(\)/.test(jql)) found = found.filter((i) => i.mine !== false);
      const from = Number(body.nextPageToken ?? 0);
      const size = Math.min(body.maxResults, pageSize);
      const page = found.slice(from, from + size);
      const last = from + size >= found.length;
      return respond({ issues: page.map((i) => i.indexed ?? raw(i)), isLast: last, ...(last ? {} : { nextPageToken: String(from + size) }) });
    }
    if (path === "/status") return respond([
      { id: "1", name: "To Do", statusCategory: { key: "new" } }, { id: "2", name: "Done", statusCategory: { key: "done" } },
      { id: "3", name: "In Progress", statusCategory: { key: "indeterminate" } },
    ]);
    if (init.method === "POST" && path === "/issue") {
      const fields = body.fields;
      const key = `${fields.project.key}-${++counter}`;
      const made: Fake = {
        key, summary: fields.summary, type: state.types.find((t) => t.id === fields.issuetype.id)?.name,
        labels: fields.labels ?? [], description: fields.description ? stored(fields.description) : undefined,
        parent: fields.parent?.key, created: "2026-02-01T09:00:00.000+0000",
      };
      issues.push(made);
      touch(made);
      if (fields.parent) {
        const parent = issue(fields.parent.key)!;
        parent.subtasks = [...(parent.subtasks ?? []), key];
        touch(parent);
      }
      return respond({ key, id: String(counter) });
    }
    if (init.method === "GET" && /^\/project\/[^/]+$/.test(path)) {
      return respond({ name: "Project", issueTypes: state.types.map(({ id, name, subtask }) => ({ id, name, subtask })) });
    }
    const match = /^\/issue\/([^/]+)(\/.*)?$/.exec(path);
    if (match) {
      const found = issue(match[1]!);
      if (!found) return respond({}, 404);
      if (match[2] === "/changelog") {
        const all = found.changelog ?? [];
        const from = Number(url.searchParams.get("startAt"));
        return respond({ values: all.slice(from, from + 100), total: all.length });
      }
      if (match[2] === "/properties/thruline.description" && init.method === "PUT") {
        found.property = body;
        return respond(null, 204);
      }
      if (match[2] === "/comment" && init.method === "POST") {
        (found.comments ??= []).push({ author: "Bot", created: "2026-02-01T10:00:00.000+0000", body: stored(body.body) });
        touch(found);
        return respond({ id: "1" }, 201);
      }
      if (match[2] === "/comment") {
        const all = found.comments ?? [];
        const from = Number(url.searchParams.get("startAt"));
        return respond({ comments: all.slice(from, from + 100).map((c) => ({ author: { displayName: c.author }, created: c.created, body: c.body })), total: all.length });
      }
      if (match[2] === "/transitions" && init.method === "POST") {
        const transition = state.transitions.find((t) => t.id === body.transition.id);
        if (!transition) return respond({ errorMessages: ["bad transition"] }, 400);
        if (transition.to.statusCategory.key === "done") {
          found.category = "done";
          found.resolution = body.fields?.resolution?.name ?? null;
          found.resolved = "2026-02-01T11:00:00.000+0000";
        } else found.category = "indeterminate";
        touch(found);
        return respond(null, 204);
      }
      if (match[2] === "/transitions") return respond({ transitions: state.transitions });
      if (!match[2] && init.method === "PUT") {
        if (body.fields && "description" in body.fields) found.description = body.fields.description ? stored(body.fields.description) : undefined;
        for (const op of body.update?.labels ?? []) {
          if (op.add) found.labels = [...(found.labels ?? []), op.add];
          if (op.remove) found.labels = (found.labels ?? []).filter((label) => label !== op.remove);
        }
        touch(found);
        return respond(null, 204);
      }
      if (match[2] === "/properties/thruline.description") {
        return found.property === undefined ? respond({}, 404) : respond({ key: "thruline.description", value: found.property });
      }
      if (url.searchParams.get("fields") === "description") return respond({ fields: { description: found.description ?? null } });
      return respond(raw(found));
    }
    return respond({}, 404);
  }) as unknown as typeof fetch;
  return {
    fetchImpl, requests, searches, issues,
    pageSize: (n: number) => { pageSize = n; },
    written, state,
    /** Search shows writes only after `reindex`. */
    lag: () => { lag = true; },
    reindex: () => { for (const i of issues) delete i.indexed; },
    /** The next write fails with this answer. */
    failNext: (response: Response) => { failing = response; },
    limit: (...responses: Response[]) => { rateLimits = responses; },
  };
}

export function setup(
  issues: Fake[],
  config: { site: string; email: string; token: string; cloudId?: string } | null = { site: SITE, email: "a@b.c", token: TOKEN },
  scope?: JiraScope,
) {
  const fake = fakeJira(issues);
  const sleeps: number[] = [];
  const client = createJiraClient(() => config, fake.fetchImpl, async (ms) => { sleeps.push(ms); });
  let time = Date.parse("2026-06-01T12:00:00Z");
  const reads = createReads();
  const tracker = jiraTracker(client, reads, () => time, { newProject: () => "PROJ", ...scope, tracked: scope?.tracked ?? (() => []) });
  return { fake, tracker, client, sleeps, advance: (ms: number) => { time += ms; }, reads };
}

