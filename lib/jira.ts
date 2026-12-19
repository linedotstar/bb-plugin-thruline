// The issue tracker on Jira Cloud (REST API v3), read only for now. Stages, size
// and set-aside are labels, as on GitHub; a sub-issue is a Jira sub-task; done is
// the status category. The token stays in this module's client.
import { OPEN_STAGES } from "./board";
import { adfHash, adfToMarkdown, markdownToAdf } from "./adf";
import type { Reads } from "./gh";
import {
  ASIDE_LABEL, isOnBoard, isSizeLabel, LABEL_PREFIX, seedOf, sizeLabel, sizeOf, stageLabel, withClarification,
  type Blocked, type CloseReason, type Clarification, type HistoryEvent, type IssueProjects, type TrackedIssue, type SubIssue, type Tracker,
} from "./tracker";
import type { OpenStage, Size } from "./board";

export interface JiraConfig {
  site: string;
  email: string;
  token: string;
  /** The Atlassian cloud ID: when set, requests go to the API gateway, which a scoped token needs. */
  cloudId?: string;
}

export const GATEWAY = "https://api.atlassian.com/ex/jira";

/**
 * What `Authorization` and the token never appear in: every message here is fixed
 * text and a status, and for a 400 Jira's own words about the fields.
 */
export class JiraError extends Error {
  constructor(message: string, readonly status: number, readonly details = "") {
    super(`Jira: ${message}${details ? `: ${details}` : ""}`);
  }
}

const MAX_DETAILS = 300;

/** Jira's `errorMessages` and `errors` of a 400, joined. */
function detailsOf(text: string): string {
  try {
    const found = JSON.parse(text) as { errorMessages?: unknown; errors?: unknown };
    const messages = [
      ...(Array.isArray(found.errorMessages) ? found.errorMessages : []),
      ...(found.errors && typeof found.errors === "object" ? Object.values(found.errors) : []),
    ].filter((message): message is string => typeof message === "string" && message !== "");
    return messages.join("; ").slice(0, MAX_DETAILS);
  } catch {
    return "";
  }
}

export class JiraRateLimited extends JiraError {
  constructor(readonly waitSeconds: number) {
    super(`rate limited, try again in ${waitSeconds} seconds`, 429);
  }
}

export const NOT_SET_UP = "Jira is not set up: add the site URL, email and API token in Thruline's plugin settings.";

/** The site as `https://host`, or null when the text is not an https URL. */
export function normaliseSite(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === "https:" && url.hostname ? `https://${url.host.toLowerCase()}` : null;
  } catch {
    return null;
  }
}

const IN_FLIGHT = 4;
const TIMEOUT_MS = 30_000;
const RETRIES = 3;
const DEFAULT_WAIT_S = 5;
const MAX_WAIT_S = 30;

type Sleep = (ms: number) => Promise<void>;
const wait: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface RequestOptions {
  query?: Record<string, string | number>;
  body?: unknown;
}

export type JiraClient = ReturnType<typeof createJiraClient>;

export function createJiraClient(
  getConfig: () => JiraConfig | null | Promise<JiraConfig | null>,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  sleep: Sleep = wait,
) {
  let running = 0;
  const queue: Array<() => void> = [];

  async function slot<T>(work: () => Promise<T>): Promise<T> {
    if (running >= IN_FLIGHT) await new Promise<void>((resolve) => queue.push(resolve));
    running++;
    try {
      return await work();
    } finally {
      running--;
      queue.shift()?.();
    }
  }

  async function config(): Promise<JiraConfig> {
    const found = await getConfig();
    if (!found) throw new Error(NOT_SET_UP);
    return found;
  }

  /** The decoded JSON, or null for an empty answer. */
  async function request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const { site, email, token, cloudId } = await config();
    const query = options.query
      ? `?${new URLSearchParams(Object.entries(options.query).map(([key, value]) => [key, String(value)]))}`
      : "";
    const root = cloudId ? `${GATEWAY}/${encodeURIComponent(cloudId)}` : site;
    const url = `${root}/rest/api/3${path}${query}`;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await slot(() => fetchImpl(url, {
          method,
          headers: {
            Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`,
            Accept: "application/json",
            ...(options.body !== undefined && { "Content-Type": "application/json" }),
          },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }));
      } catch {
        throw new JiraError(`could not reach ${new URL(root).host}`, 0);
      }
      const retryAfter = response.headers.get("Retry-After");
      if (response.status === 429 || (response.status === 503 && retryAfter !== null)) {
        const seconds = Math.min(MAX_WAIT_S, Number(retryAfter) > 0 ? Math.ceil(Number(retryAfter)) : DEFAULT_WAIT_S);
        if (attempt >= RETRIES) throw new JiraRateLimited(seconds);
        await sleep(seconds * 1000);
        continue;
      }
      if (!response.ok) {
        const write = method !== "GET" && !path.startsWith("/search");
        const details = response.status === 400 ? detailsOf(await response.text().catch(() => "")) : "";
        throw new JiraError(failure(response.status, write), response.status, details);
      }
      const text = await response.text();
      try {
        return (text ? JSON.parse(text) : null) as T;
      } catch {
        throw new JiraError("the answer could not be read", response.status);
      }
    }
  }

  return { request, site: async () => (await config()).site };
}

function failure(status: number, write: boolean): string {
  if (status === 401) return "Jira rejected the email or API token";
  if (status === 403 && write) return "not allowed to change this";
  if (status === 403 || status === 404) return "not found or not visible to this user";
  return `request failed (HTTP ${status})`;
}

// What is read of an issue.

const FIELDS = [
  "summary", "status", "resolution", "resolutiondate", "labels", "created", "creator", "reporter", "parent",
  "subtasks", "issuelinks", "issuetype", "updated",
];

interface Category {
  key?: string;
}

export interface RawJira {
  key: string;
  fields: {
    summary?: string;
    status?: { name?: string; statusCategory?: Category };
    resolution?: { name?: string } | null;
    resolutiondate?: string | null;
    labels?: string[];
    created?: string;
    updated?: string;
    creator?: { displayName?: string } | null;
    reporter?: { displayName?: string } | null;
    parent?: {
      key?: string;
      fields?: { summary?: string; issuetype?: { hierarchyLevel?: number } };
    } | null;
    subtasks?: Array<{ key: string; fields?: { summary?: string; status?: { statusCategory?: Category } } }>;
    issuetype?: { name?: string; subtask?: boolean; hierarchyLevel?: number };
    issuelinks?: Array<{
      type?: { name?: string };
      inwardIssue?: { key: string; fields?: { status?: { statusCategory?: Category } } };
    }>;
  };
}

interface SearchPage {
  issues?: RawJira[];
  nextPageToken?: string;
  isLast?: boolean;
}

const PAGE = 100;
/** A full read is repeated at least this often, which also finds deleted and moved issues. */
export const FULL_READ_MS = 10 * 60_000;
const STATUS_MS = 60 * 60_000;

const NOT_PLANNED = new Set(["won't do", "won't fix", "declined", "will not do"]);

const isDone = (raw: RawJira): boolean => raw.fields.status?.statusCategory?.key === "done";

/** A close with no resolution counts as completed. */
function closeReasonOf(raw: RawJira): CloseReason | null {
  if (!isDone(raw)) return null;
  const name = raw.fields.resolution?.name?.toLowerCase().replace(/’/g, "'") ?? "";
  return NOT_PLANNED.has(name) ? "not_planned" : name === "duplicate" ? "duplicate" : "completed";
}

/** Jira writes `+0200`, which is not ISO 8601 as `Date` reads it everywhere. */
function iso(time: string | null | undefined): string {
  if (!time) return "";
  const date = new Date(time.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(date.getTime()) ? time : date.toISOString();
}

/** What an open issue still waits on: the keys of its "Blocks" links that are not done. */
function waitsOnOf(raw: RawJira): string[] {
  return (raw.fields.issuelinks ?? []).flatMap((link) =>
    link.type?.name === "Blocks" && link.inwardIssue && link.inwardIssue.fields?.status?.statusCategory?.key !== "done"
      ? [link.inwardIssue.key]
      : []);
}

/** The epic an issue sits under: its `parent` when that is at hierarchy level 1. A sub-task's parent is not one. */
export function epicOf(raw: RawJira): { key: string; title: string } | null {
  const parent = raw.fields.parent;
  if (!parent?.key || raw.fields.issuetype?.subtask) return null;
  if (parent.fields?.issuetype?.hierarchyLevel !== 1) return null;
  return { key: parent.key, title: parent.fields.summary?.trim() || parent.key };
}

function toSubIssue(site: string, raw: RawJira): SubIssue {
  const reason = closeReasonOf(raw);
  return {
    id: raw.key,
    title: raw.fields.summary ?? "",
    url: `${site}/browse/${raw.key}`,
    state: reason === null ? "open" : reason === "completed" ? "completed" : "dropped",
    local: true,
    waitsOn: isDone(raw) ? [] : waitsOnOf(raw),
    size: sizeOf(raw.fields.labels ?? []),
  };
}

function toIssue(site: string, raw: RawJira, lookup: (key: string) => RawJira | undefined): TrackedIssue {
  const labels = raw.fields.labels ?? [];
  const open = !isDone(raw);
  const reason = closeReasonOf(raw);
  const notPlanned = reason === "not_planned" ? "NOT_PLANNED" : "";
  const parentKey = raw.fields.parent?.key;
  const parent = parentKey ? lookup(parentKey) : undefined;
  return {
    id: raw.key,
    title: raw.fields.summary ?? "",
    url: `${site}/browse/${raw.key}`,
    author: raw.fields.reporter?.displayName ?? raw.fields.creator?.displayName ?? "unknown",
    createdAt: iso(raw.fields.created),
    closedAt: open ? null : iso(raw.fields.resolutiondate) || null,
    open,
    closeReason: reason,
    seed: seedOf(labels, open, notPlanned),
    parent: parent && isOnBoard(parent.fields.labels ?? []) ? parent.key : null,
    waitsOn: open ? waitsOnOf(raw) : [],
    subIssues: (raw.fields.subtasks ?? []).flatMap(({ key }) => {
      const sub = lookup(key);
      return sub ? [toSubIssue(site, sub)] : [];
    }),
    size: sizeOf(labels),
  };
}

const updatedAt = (raw: RawJira): number => Date.parse(iso(raw.fields.updated)) || 0;

const keyNumber = (key: string) => Number(key.slice(key.lastIndexOf("-") + 1));

interface Cache {
  raws: Map<string, RawJira>;
  lastFull: number;
  lastRead: number;
  /** How many issues each read covers. */
  limits: { open: number; closed: number };
  wanted: { open: number; closed: number };
  /** The scope the cache was read with: a change reads everything again. */
  scope: string;
}

/** What a read covers: the issues assigned to the signed-in user, on the whole site. */
export interface JiraScope {
  /** An extra JQL clause, ANDed in. */
  extra?(): Promise<string> | string;
  /** The issue keys Thruline tracks: always read, assigned or not. */
  tracked(): string[];
  /** The repository an issue was given, or null while it has none. Without this, every issue is every repository's. */
  repoOf?(key: string): string | null;
  /** The Jira project new issues are created in, or null. */
  newProject?(): Promise<string | null> | string | null;
}

const batches = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

export interface JiraComment {
  author: string;
  created: string;
  body: string;
}

export interface JiraIssueSummary {
  id: string;
  title: string;
  url: string;
  status: string;
  category: string;
  labels: string[];
  parent: string | null;
  subtasks: Array<{ id: string; title: string; done: boolean }>;
}

/** What only Jira has: what `bb thruline issue` needs, which GitHub does through `gh`. */
export type JiraTracker = Tracker & {
  /** Creates a sub-task of `parent`, off the board, and returns its key. */
  createSubtask(repo: string, parent: string, title: string, body: string): Promise<string>;
  /** The assigned issues no repository has been chosen for yet, newest first. */
  unplaced(state: "open" | "closed", limit: number): Promise<TrackedIssue[]>;
  comments(repo: string, id: string): Promise<JiraComment[]>;
  summary(repo: string, id: string): Promise<JiraIssueSummary>;
  /** Replaces the description. */
  setBody(repo: string, id: string, markdown: string): Promise<void>;
};

const NO_SUBTASK_TYPE = "This project has no sub-task type, so Thruline cannot split issues there.";
const TYPES_MS = 60 * 60_000;
/** Jira keeps an entity property to 32 KB. */
const MAX_PROPERTY = 30_000;

/** One tracker for a whole site: no project is bound to a repository. */
export function jiraTracker(
  client: JiraClient,
  reads: Reads,
  now: () => number = Date.now,
  scope?: JiraScope,
): JiraTracker {
  let cache: Cache | null = null;

  /** The Jira project an issue key is in. */
  const projectOf = (id: string): string => id.slice(0, id.lastIndexOf("-")).toUpperCase();

  async function search(jql: string, stopAt = Infinity): Promise<RawJira[]> {
    const found: RawJira[] = [];
    let token: string | undefined;
    do {
      const page = await client.request<SearchPage>("POST", "/search/jql", {
        body: { jql, fields: FIELDS, maxResults: Math.min(PAGE, Math.max(1, stopAt - found.length)), ...(token && { nextPageToken: token }) },
      });
      found.push(...(page.issues ?? []));
      token = page.isLast ? undefined : page.nextPageToken;
    } while (token && found.length < stopAt);
    return found.slice(0, stopAt);
  }

  /** Parents and sub-tasks that the map lacks, one search per 100 keys. */
  async function related(raws: Map<string, RawJira>, from: Iterable<RawJira>): Promise<void> {
    const missing = new Set<string>();
    for (const raw of from) {
      for (const key of [raw.fields.parent?.key, ...(raw.fields.subtasks ?? []).map((sub) => sub.key)]) {
        if (key && !raws.has(key)) missing.add(key);
      }
    }
    for (const keys of batches([...missing], PAGE)) {
      for (const raw of await search(keysIn(keys))) raws.set(raw.key, raw);
    }
  }

  /** The JQL condition that narrows a read to the user's own work, and the tracked keys to read besides. */
  async function scoped(): Promise<{ clause: string; tracked: string[]; signature: string }> {
    const extra = ((await scope?.extra?.()) ?? "").trim();
    const clause = `assignee = currentUser()${extra ? ` AND (${extra})` : ""}`;
    const tracked = [...new Set((scope?.tracked() ?? []).map((id) => id.toUpperCase()))];
    return { clause, tracked, signature: clause };
  }

  const keysIn = (keys: string[]) => `key in (${keys.map((key) => `"${key}"`).join(", ")})`;

  async function read(): Promise<void> {
    const { open: wantOpen, closed: wantClosed } = cache?.wanted ?? { open: 0, closed: 0 };
    const { clause, tracked, signature } = await scoped();
    const full = !cache || now() - cache.lastFull > FULL_READ_MS || cache.scope !== signature ||
      wantOpen > cache.limits.open || wantClosed > cache.limits.closed;
    const startedAt = now();
    if (full) {
      const open = wantOpen > 0 ? await search(`${clause} AND statusCategory != Done ORDER BY created DESC`, wantOpen) : [];
      const closed = wantClosed > 0
        ? await search(`${clause} AND statusCategory = Done ORDER BY resolutiondate DESC`, wantClosed)
        : [];
      const raws = new Map([...open, ...closed].map((raw) => [raw.key, raw]));
      // What Thruline tracks shows, assigned or not.
      for (const keys of batches(tracked.filter((id) => !raws.has(id)), PAGE)) {
        for (const raw of await search(keysIn(keys))) raws.set(raw.key, raw);
      }
      await related(raws, [...raws.values()]);
      cache = {
        raws, lastFull: startedAt, lastRead: startedAt, limits: { open: wantOpen, closed: wantClosed },
        wanted: { open: wantOpen, closed: wantClosed }, scope: signature,
      };
      return;
    }
    // A relative literal, so no time zone is involved; two minutes of overlap.
    const minutes = Math.ceil((startedAt - cache!.lastRead) / 60_000) + 2;
    const updated = await search(`${clause} AND updated >= -${minutes}m`);
    // Tracked issues change whoever they are assigned to; one that is new to the cache is read whole.
    for (const keys of batches(tracked, PAGE)) {
      const fresh = keys.filter((id) => !cache!.raws.has(id));
      const known = keys.filter((id) => cache!.raws.has(id));
      if (known.length > 0) updated.push(...await search(`${keysIn(known)} AND updated >= -${minutes}m`));
      if (fresh.length > 0) updated.push(...await search(keysIn(fresh)));
    }
    const raws = new Map(cache!.raws);
    // The search index lags a write by seconds: what Thruline wrote itself stays when the index still has the older.
    for (const raw of updated) {
      const have = raws.get(raw.key);
      if (!have || updatedAt(have) <= updatedAt(raw)) raws.set(raw.key, raw);
    }
    await related(raws, updated);
    cache!.raws = raws;
    cache!.lastRead = startedAt;
  }

  /** Reads the site's issues as far as `limit` of the state needs, and gives the issues in the cache. */
  async function issuesOf(state: "open" | "closed", limit: number): Promise<TrackedIssue[]> {
    const site = (lastSite = await client.site());
    const raws = await rawsOf(state, limit);
    const lookup = (key: string) => raws.get(key);
    const issues = [...raws.values()]
      .filter((raw) => isDone(raw) === (state === "closed"))
      .map((raw) => toIssue(site, raw, lookup));
    const byTime = state === "open"
      ? (a: TrackedIssue, b: TrackedIssue) => b.createdAt.localeCompare(a.createdAt) || keyNumber(b.id) - keyNumber(a.id)
      : (a: TrackedIssue, b: TrackedIssue) => (b.closedAt ?? "").localeCompare(a.closedAt ?? "") || keyNumber(b.id) - keyNumber(a.id);
    issues.sort(byTime);
    return issues;
  }

  /** Reads as far as `limit` of the state needs, and gives the raw issues in the cache. */
  async function rawsOf(state: "open" | "closed", limit: number): Promise<Map<string, RawJira>> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (cache) cache.wanted[state] = Math.max(cache.wanted[state], limit);
      else {
        // Remembered for the first read.
        cache = {
          raws: new Map(), lastFull: -Infinity, lastRead: -Infinity,
          limits: { open: 0, closed: 0 }, wanted: { open: state === "open" ? limit : 0, closed: state === "closed" ? limit : 0 },
          scope: "",
        };
      }
      await reads.cached("jira:read", () => read());
      if (cache!.limits[state] >= limit) break;
    }
    return cache!.raws;
  }

  /** The issues of one repository: those given to it. Tracked issues take their places first; the newest of the others fill what is left. */
  async function list(repo: string, state: "open" | "closed", limit: number): Promise<TrackedIssue[]> {
    const issues = (await issuesOf(state, limit)).filter((issue) => placedIn(repo, issue.id));
    return pinnedFirst(issues, state, limit);
  }

  /** Assigned issues that were never given a repository: they cannot be worked on until one is chosen. */
  async function unplaced(state: "open" | "closed", limit: number): Promise<TrackedIssue[]> {
    if (!scope?.repoOf) return [];
    return pinnedFirst((await issuesOf(state, limit)).filter((issue) => scope.repoOf!(issue.id) === null), state, limit);
  }

  const placedIn = (repo: string, id: string): boolean => {
    if (!scope?.repoOf) return true;
    const found = scope.repoOf(id);
    return found !== null && found.toLowerCase() === repo.toLowerCase();
  };

  function pinnedFirst(issues: TrackedIssue[], state: "open" | "closed", limit: number): TrackedIssue[] {
    const byTime = state === "open"
      ? (a: TrackedIssue, b: TrackedIssue) => b.createdAt.localeCompare(a.createdAt) || keyNumber(b.id) - keyNumber(a.id)
      : (a: TrackedIssue, b: TrackedIssue) => (b.closedAt ?? "").localeCompare(a.closedAt ?? "") || keyNumber(b.id) - keyNumber(a.id);
    const pinned = new Set((scope?.tracked() ?? []).map((id) => id.toUpperCase()));
    if (pinned.size === 0) return issues.slice(0, limit);
    const kept = issues.filter((issue) => pinned.has(issue.id.toUpperCase()));
    if (kept.every((issue) => issues.indexOf(issue) < limit)) return issues.slice(0, limit);
    const rest = issues.filter((issue) => !pinned.has(issue.id.toUpperCase())).slice(0, Math.max(0, limit - kept.length));
    return [...kept, ...rest].sort(byTime);
  }

  async function view(repo: string, id: string): Promise<TrackedIssue> {
    return reads.cached(`${repo}:view:${id}`, async () => {
      const raw = await client.request<RawJira>("GET", `/issue/${encodeURIComponent(id)}`, { query: { fields: FIELDS.join(",") } })
        .catch((error: unknown) => {
          if (error instanceof JiraError && error.status === 404) throw new Error(`Jira: ${id} was not found.`);
          throw error;
        });
      const raws = new Map([[raw.key, raw]]);
      await related(raws, [raw]);
      return toIssue((lastSite = await client.site()), raw, (key) => raws.get(key));
    });
  }

  interface Stored {
    markdown?: unknown;
    adfHash?: unknown;
  }

  async function body(repo: string, id: string): Promise<string> {
    const path = `/issue/${encodeURIComponent(id)}`;
    const [issue, stored] = await Promise.all([
      client.request<{ fields?: { description?: unknown } }>("GET", path, { query: { fields: "description" } }),
      client.request<{ value?: Stored }>("GET", `${path}/properties/thruline.description`).catch(() => null),
    ]);
    const description = issue.fields?.description ?? null;
    if (description === null) return "";
    const value = stored?.value;
    if (typeof value?.markdown === "string" && value.adfHash === adfHash(description)) return value.markdown;
    return adfToMarkdown(description);
  }

  let statuses: { site: string; at: number; categories: Map<string, string> } | null = null;

  /** The category key of each status, by ID and by name, kept for an hour. */
  async function categories(): Promise<Map<string, string>> {
    const site = await client.site();
    if (statuses && statuses.site === site && now() - statuses.at < STATUS_MS) return statuses.categories;
    const all = await client.request<Array<{ id?: string; name?: string; statusCategory?: Category }>>("GET", "/status");
    const map = new Map<string, string>();
    for (const status of all ?? []) {
      const category = status.statusCategory?.key;
      if (!category) continue;
      if (status.id) map.set(`id:${status.id}`, category);
      if (status.name) map.set(`name:${status.name}`, category);
    }
    statuses = { site, at: now(), categories: map };
    return map;
  }

  interface ChangeItem {
    field?: string;
    from?: string | null;
    to?: string | null;
    fromString?: string | null;
    toString?: string | null;
  }

  async function history(repo: string, id: string): Promise<HistoryEvent[]> {
    const found: HistoryEvent[] = [];
    let known: Map<string, string> | null = null;
    for (let startAt = 0; ;) {
      const page = await client.request<{ values?: Array<{ created: string; items?: ChangeItem[] }>; isLast?: boolean; total?: number }>(
        "GET", `/issue/${encodeURIComponent(id)}/changelog`, { query: { startAt, maxResults: PAGE } });
      const values = page.values ?? [];
      for (const entry of values) {
        const at = Date.parse(entry.created.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
        for (const item of entry.items ?? []) {
          if (item.field === "labels") {
            const before = new Set((item.fromString ?? "").split(/\s+/).filter(Boolean));
            const after = new Set((item.toString ?? "").split(/\s+/).filter(Boolean));
            const stageOfLabel = (label: string) => OPEN_STAGES.find((stage) => stageLabel(stage) === label) ?? null;
            for (const label of before) {
              if (label.startsWith(LABEL_PREFIX) && !after.has(label)) found.push({ kind: "removed", stage: stageOfLabel(label), at });
            }
            for (const label of after) {
              if (label.startsWith(LABEL_PREFIX) && !before.has(label)) found.push({ kind: "added", stage: stageOfLabel(label), at });
            }
          } else if (item.field === "status") {
            known ??= await categories();
            const category = (to: string | null | undefined, name: string | null | undefined) =>
              (to ? known!.get(`id:${to}`) : undefined) ?? (name ? known!.get(`name:${name}`) : undefined);
            const from = category(item.from, item.fromString);
            const to = category(item.to, item.toString);
            if (from && to && (from === "done") !== (to === "done")) found.push({ kind: to === "done" ? "closed" : "reopened", at });
          }
        }
      }
      startAt += values.length;
      if (values.length === 0 || page.isLast === true || (page.total !== undefined && startAt >= page.total) || values.length < PAGE) break;
    }
    return found.sort((a, b) => a.at - b.at);
  }

  // Writes.

  const issuePath = (id: string) => `/issue/${encodeURIComponent(id)}`;

  /** What the repository's cache and the next reads show after a write to these issues. */
  async function written(repo: string, ...ids: string[]): Promise<void> {
    reads.invalidate(repo);
    for (const id of ids) {
      const raw = await client.request<RawJira>("GET", issuePath(id), { query: { fields: FIELDS.join(",") } });
      // Jira's search shows the write only after a few seconds; the board must show it at once.
      cache?.raws.set(raw.key, raw);
    }
  }

  const documentOf = (markdown: string) => (markdown.trim() === "" ? null : markdownToAdf(markdown));

  /** Keeps the markdown with a hash of the description Jira has, so that `body` can give it back.
   * Jira may add `localId`s and change attributes, so the hash is of what it returns, not of what was sent. */
  async function store(id: string, markdown: string): Promise<void> {
    const issue = await client.request<{ fields?: { description?: unknown } }>("GET", issuePath(id), { query: { fields: "description" } });
    const value = { markdown, adfHash: adfHash(issue.fields?.description ?? null) };
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_PROPERTY) return;
    await client.request("PUT", `${issuePath(id)}/properties/thruline.description`, { body: value });
  }

  async function setBody(repo: string, id: string, markdown: string): Promise<void> {
    await client.request("PUT", issuePath(id), { body: { fields: { description: documentOf(markdown) } } });
    if (markdown.trim() !== "") await store(id, markdown);
    await written(repo, id);
  }

  async function labelsOf(id: string): Promise<string[]> {
    const issue = await client.request<{ fields?: { labels?: string[] } }>("GET", issuePath(id), { query: { fields: "labels" } });
    return issue.fields?.labels ?? [];
  }

  /** Gives the issue the label in place of the others of its kind. */
  async function relabel(repo: string, id: string, wanted: string, sameKind: (label: string) => boolean): Promise<void> {
    const labels = await labelsOf(id);
    const has = labels.some((label) => label.toLowerCase() === wanted.toLowerCase());
    const stale = labels.filter((label) => sameKind(label) && label.toLowerCase() !== wanted.toLowerCase());
    if (has && stale.length === 0) return;
    await client.request("PUT", issuePath(id), {
      body: { update: { labels: [...(has ? [] : [{ add: wanted }]), ...stale.map((label) => ({ remove: label }))] } },
    });
    await written(repo, id);
  }

  const setStage = (repo: string, id: string, stage: OpenStage) =>
    relabel(repo, id, stageLabel(stage), (label) => label.startsWith(LABEL_PREFIX));
  const setAside = (repo: string, id: string) =>
    relabel(repo, id, ASIDE_LABEL, (label) => label.startsWith(LABEL_PREFIX));
  const setSize = (repo: string, id: string, size: Size) => relabel(repo, id, sizeLabel(size), isSizeLabel);

  interface IssueType {
    id: string;
    name: string;
    subtask: boolean;
  }

  const types = new Map<string, { at: number; list: IssueType[] }>();

  async function typesOf(key: string): Promise<IssueType[]> {
    // Type IDs belong to a site, and the site is a setting that can change.
    const cacheKey = `${await client.site()}|${key}`;
    const known = types.get(cacheKey);
    if (known && now() - known.at < TYPES_MS) return known.list;
    const found = await client.request<{ issueTypes?: Array<{ id?: string; name?: string; subtask?: boolean }> }>(
      "GET", `/project/${encodeURIComponent(key)}`);
    const list = (found?.issueTypes ?? []).flatMap((type) =>
      type.id && type.name ? [{ id: type.id, name: type.name, subtask: type.subtask === true }] : []);
    types.set(cacheKey, { at: now(), list });
    return list;
  }

  async function create(repo: string, title: string, body: string, stage: OpenStage | null): Promise<string> {
    const key = ((await scope?.newProject?.()) ?? "").trim().toUpperCase();
    if (!key) throw new Error("Choose a Jira project for new issues in Sources.");
    const plain = (await typesOf(key)).filter((type) => !type.subtask);
    const type = plain.find((candidate) => candidate.name.toLowerCase() === "task") ?? plain[0];
    if (!type) throw new Error("This project has no issue type Thruline can create issues with.");
    const description = documentOf(body);
    const made = await client.request<{ key: string }>("POST", "/issue", {
      body: {
        fields: {
          project: { key }, summary: title, issuetype: { id: type.id },
          ...(description && { description }), ...(stage && { labels: [stageLabel(stage)] }),
        },
      },
    });
    if (description) await store(made.key, body);
    await written(repo, made.key);
    return made.key;
  }

  async function createSubtask(repo: string, parent: string, title: string, body: string): Promise<string> {
    const key = projectOf(parent);
    const found = await client.request<{ fields?: { parent?: unknown; issuetype?: { subtask?: boolean } } }>(
      "GET", issuePath(parent), { query: { fields: "parent,issuetype" } });
    if (found.fields?.parent || found.fields?.issuetype?.subtask) {
      throw new Error(`${parent} is itself a sub-task, and Jira has no sub-tasks of sub-tasks.`);
    }
    const subtasks = (await typesOf(key)).filter((type) => type.subtask);
    const type = subtasks.find((candidate) => candidate.name.toLowerCase() === "sub-task") ?? subtasks[0];
    if (!type) throw new Error(NO_SUBTASK_TYPE);
    const description = documentOf(body);
    const made = await client.request<{ key: string }>("POST", "/issue", {
      body: {
        fields: {
          project: { key }, summary: title, issuetype: { id: type.id }, parent: { key: parent },
          ...(description && { description }),
        },
      },
    });
    if (description) await store(made.key, body);
    await written(repo, made.key, parent);
    return made.key;
  }

  async function comment(repo: string, id: string, text: string): Promise<void> {
    await client.request("POST", `${issuePath(id)}/comment`, { body: { body: markdownToAdf(text) } });
    await written(repo, id);
  }

  async function comments(repo: string, id: string): Promise<JiraComment[]> {
    const found: JiraComment[] = [];
    for (let startAt = 0; ;) {
      const page = await client.request<{ comments?: Array<{ author?: { displayName?: string }; created?: string; body?: unknown }>; total?: number }>(
        "GET", `${issuePath(id)}/comment`, { query: { startAt, maxResults: PAGE, orderBy: "created" } });
      const values = page.comments ?? [];
      for (const entry of values) {
        found.push({ author: entry.author?.displayName ?? "unknown", created: iso(entry.created), body: adfToMarkdown(entry.body) });
      }
      startAt += values.length;
      if (values.length === 0 || values.length < PAGE || (page.total !== undefined && startAt >= page.total)) return found;
    }
  }

  async function summary(repo: string, id: string): Promise<JiraIssueSummary> {
    const raw = await client.request<RawJira>("GET", issuePath(id), { query: { fields: FIELDS.join(",") } })
      .catch((error: unknown) => {
        if (error instanceof JiraError && error.status === 404) throw new Error(`Jira: ${id} was not found.`);
        throw error;
      });
    const site = await client.site();
    return {
      id: raw.key,
      title: raw.fields.summary ?? "",
      url: `${site}/browse/${raw.key}`,
      status: raw.fields.status?.name ?? "",
      category: raw.fields.status?.statusCategory?.key ?? "",
      labels: raw.fields.labels ?? [],
      parent: raw.fields.parent?.key ?? null,
      subtasks: (raw.fields.subtasks ?? []).map((sub) => ({
        id: sub.key, title: sub.fields?.summary ?? "", done: sub.fields?.status?.statusCategory?.key === "done",
      })),
    };
  }

  async function clarify(repo: string, id: string, clarification: Clarification): Promise<void> {
    const changed = withClarification(await body(repo, id), clarification);
    if (changed === null) return;
    await setBody(repo, id, changed);
  }

  interface Transition {
    id: string;
    name: string;
    to?: { statusCategory?: Category };
    fields?: { resolution?: { allowedValues?: Array<{ name?: string }> } };
  }

  const COMPLETE_NAMES = /^(done|resolve|close|complete)/i;
  const DROP_NAMES = /won'?t|declined|reject|cancel/i;
  const COMPLETED_RESOLUTIONS = ["done", "fixed", "complete", "completed"];

  const normalised = (name: string) => name.toLowerCase().replace(/’/g, "'");

  async function close(repo: string, id: string, reason: "completed" | "not planned" = "completed"): Promise<void> {
    const current = await client.request<RawJira>("GET", issuePath(id), { query: { fields: "status,resolution" } });
    if (isDone(current)) return;
    const found = await client.request<{ transitions?: Transition[] }>("GET", `${issuePath(id)}/transitions`, {
      query: { expand: "transitions.fields" },
    });
    const preferred = reason === "completed" ? COMPLETE_NAMES : DROP_NAMES;
    const done = (found?.transitions ?? [])
      .filter((transition) => transition.to?.statusCategory?.key === "done")
      .sort((a, b) => Number(preferred.test(b.name)) - Number(preferred.test(a.name)));
    if (done.length === 0) {
      throw new Error(`Jira has no transition to a Done status for ${id} from its current status. Close it in Jira.`);
    }
    const allowed = (transition: Transition) => (transition.fields?.resolution?.allowedValues ?? []).flatMap((value) => value.name ? [value.name] : []);
    let chosen: Transition | undefined = done[0];
    let resolution: string | undefined;
    if (reason === "completed") {
      const names = allowed(chosen!);
      resolution = COMPLETED_RESOLUTIONS.map((wanted) => names.find((name) => normalised(name) === wanted)).find(Boolean) ?? names[0];
    } else {
      chosen = undefined;
      for (const transition of done) {
        const found = allowed(transition).find((name) => NOT_PLANNED.has(normalised(name)));
        if (found) { chosen = transition; resolution = found; break; }
      }
      if (!chosen) {
        throw new Error(`Jira cannot close ${id} as not planned: no Done transition lets Thruline set a Won't Do resolution. Close it in Jira.`);
      }
    }
    await client.request("POST", `${issuePath(id)}/transitions`, {
      body: { transition: { id: chosen!.id }, ...(resolution && { fields: { resolution: { name: resolution } } }) },
    });
    await written(repo, id);
  }

  /** The epic each open issue of the repository sits under, as a one-element chain. Jira projects are not groups. */
  async function projects(repo: string, limit: number): Promise<IssueProjects> {
    try {
      const byIssue: IssueProjects["byIssue"] = {};
      for (const raw of (await rawsOf("open", limit)).values()) {
        const epic = isDone(raw) || !placedIn(repo, raw.key) ? null : epicOf(raw);
        if (epic) byIssue[raw.key] = [[{ id: epic.key, title: epic.title, kind: "jira-epic" }]];
      }
      return { byIssue, error: null };
    } catch {
      // Reading the issues has failed on its own account, and the list says so; there are no epics to add.
      return { byIssue: {}, error: null };
    }
  }

  // `blocked` is synchronous, so it uses the site seen by the last read.
  let lastSite: string | null = null;

  function blocked(repo: string, waitsOn: string[]): Blocked | null {
    if (waitsOn.length === 0) return null;
    const site = lastSite;
    // Every blocker is a key of this site: an issue of the same tracker, which Thruline can wait on.
    return {
      by: waitsOn.map((name) => ({ name, url: site ? `${site}/browse/${name}` : "", local: true })),
      unread: false,
    };
  }

  return {
    history, list, view, body, refresh: () => { cache = null; },
    projects,
    create, setStage, setAside, setSize, comment, clarify, close,
    blocked, createSubtask, unplaced, comments, summary, setBody,
  };
}
