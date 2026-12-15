// The issue tracker on Jira Cloud (REST API v3), read only for now. Stages, size
// and set-aside are labels, as on GitHub; a sub-issue is a Jira sub-task; done is
// the status category. The token stays in this module's client.
import { OPEN_STAGES } from "./board";
import { adfHash, adfToMarkdown } from "./adf";
import type { Reads } from "./gh";
import {
  isAbandoned, isAside, isOnBoard, LABEL_PREFIX, sizeOf, stageLabel, stageOf,
  type Blocked, type CloseReason, type HistoryEvent, type IssueData, type SubIssue, type Tracker,
} from "./tracker";

export interface JiraConfig {
  site: string;
  email: string;
  token: string;
}

/** What `Authorization` and the token never appear in: every message here is fixed text and a status. */
export class JiraError extends Error {
  constructor(message: string, readonly status: number) {
    super(`Jira: ${message}`);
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
    const { site, email, token } = await config();
    const query = options.query
      ? `?${new URLSearchParams(Object.entries(options.query).map(([key, value]) => [key, String(value)]))}`
      : "";
    const url = `${site}/rest/api/3${path}${query}`;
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
        throw new JiraError(`could not reach ${new URL(site).host}`, 0);
      }
      const retryAfter = response.headers.get("Retry-After");
      if (response.status === 429 || (response.status === 503 && retryAfter !== null)) {
        const seconds = Math.min(MAX_WAIT_S, Number(retryAfter) > 0 ? Math.ceil(Number(retryAfter)) : DEFAULT_WAIT_S);
        if (attempt >= RETRIES) throw new JiraRateLimited(seconds);
        await sleep(seconds * 1000);
        continue;
      }
      if (!response.ok) throw new JiraError(failure(response.status), response.status);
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

function failure(status: number): string {
  if (status === 401) return "Jira rejected the email or API token";
  if (status === 403 || status === 404) return "not found or not visible to this user";
  return `request failed (HTTP ${status})`;
}

// What is read of an issue.

const FIELDS = [
  "summary", "status", "resolution", "resolutiondate", "labels", "created", "creator", "reporter", "parent",
  "subtasks", "issuelinks", "issuetype",
];

interface Category {
  key?: string;
}

interface RawJira {
  key: string;
  fields: {
    summary?: string;
    status?: { name?: string; statusCategory?: Category };
    resolution?: { name?: string } | null;
    resolutiondate?: string | null;
    labels?: string[];
    created?: string;
    creator?: { displayName?: string } | null;
    reporter?: { displayName?: string } | null;
    parent?: { key?: string } | null;
    subtasks?: Array<{ key: string }>;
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

function toIssue(site: string, raw: RawJira, lookup: (key: string) => RawJira | undefined): IssueData {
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
    stage: stageOf(labels, open, notPlanned),
    onBoard: isOnBoard(labels),
    aside: isAside(labels, open),
    abandoned: isAbandoned(labels, open, notPlanned),
    parent: parent && isOnBoard(parent.fields.labels ?? []) ? parent.key : null,
    waitsOn: open ? waitsOnOf(raw) : [],
    subIssues: (raw.fields.subtasks ?? []).flatMap(({ key }) => {
      const sub = lookup(key);
      return sub ? [toSubIssue(site, sub)] : [];
    }),
    size: sizeOf(labels),
  };
}

const keyNumber = (key: string) => Number(key.slice(key.lastIndexOf("-") + 1));

interface Cache {
  raws: Map<string, RawJira>;
  lastFull: number;
  lastRead: number;
  /** How many issues each read covers. */
  limits: { open: number; closed: number };
  wanted: { open: number; closed: number };
}

const batches = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

/** `projectKey` is the Jira project a repository is bound to, or null. */
export function jiraTracker(
  client: JiraClient,
  projectKey: (repo: string) => string | null,
  reads: Reads,
  now: () => number = Date.now,
): Tracker {
  const caches = new Map<string, Cache>();

  function keyOf(repo: string): string {
    const key = projectKey(repo);
    if (!key) throw new Error("This repository is not bound to a Jira project.");
    return key;
  }

  function checkKey(repo: string, id: string): string {
    const key = keyOf(repo);
    if (!id.toUpperCase().startsWith(`${key}-`)) throw new Error(`${id} is not in the Jira project ${key}.`);
    return key;
  }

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
      for (const raw of await search(`key in (${keys.map((key) => `"${key}"`).join(", ")})`)) raws.set(raw.key, raw);
    }
  }

  async function read(repo: string): Promise<void> {
    const key = keyOf(repo);
    let cache = caches.get(repo);
    const { open: wantOpen, closed: wantClosed } = cache?.wanted ?? { open: 0, closed: 0 };
    const full = !cache || now() - cache.lastFull > FULL_READ_MS ||
      wantOpen > cache.limits.open || wantClosed > cache.limits.closed;
    const startedAt = now();
    if (full) {
      const open = wantOpen > 0 ? await search(`project = ${key} AND statusCategory != Done ORDER BY created DESC`, wantOpen) : [];
      const closed = wantClosed > 0
        ? await search(`project = ${key} AND statusCategory = Done ORDER BY resolutiondate DESC`, wantClosed)
        : [];
      const raws = new Map([...open, ...closed].map((raw) => [raw.key, raw]));
      await related(raws, [...raws.values()]);
      cache = { raws, lastFull: startedAt, lastRead: startedAt, limits: { open: wantOpen, closed: wantClosed }, wanted: { open: wantOpen, closed: wantClosed } };
      caches.set(repo, cache);
      return;
    }
    // A relative literal, so no time zone is involved; two minutes of overlap.
    const minutes = Math.ceil((startedAt - cache!.lastRead) / 60_000) + 2;
    const updated = await search(`project = ${key} AND updated >= -${minutes}m`);
    const raws = new Map(cache!.raws);
    for (const raw of updated) raws.set(raw.key, raw);
    await related(raws, updated);
    cache!.raws = raws;
    cache!.lastRead = startedAt;
  }

  async function list(repo: string, state: "open" | "closed", limit: number): Promise<IssueData[]> {
    keyOf(repo);
    const site = (lastSite = await client.site());
    for (let attempt = 0; attempt < 2; attempt++) {
      const cache = caches.get(repo);
      if (cache) cache.wanted[state] = Math.max(cache.wanted[state], limit);
      else {
        // Remembered for the first read.
        caches.set(repo, {
          raws: new Map(), lastFull: -Infinity, lastRead: -Infinity,
          limits: { open: 0, closed: 0 }, wanted: { open: state === "open" ? limit : 0, closed: state === "closed" ? limit : 0 },
        });
      }
      await reads.cached(`${repo}:jira:read`, () => read(repo));
      if (caches.get(repo)!.limits[state] >= limit) break;
    }
    const { raws } = caches.get(repo)!;
    const lookup = (key: string) => raws.get(key);
    const issues = [...raws.values()]
      .filter((raw) => isDone(raw) === (state === "closed"))
      .map((raw) => toIssue(site, raw, lookup));
    const byTime = state === "open"
      ? (a: IssueData, b: IssueData) => b.createdAt.localeCompare(a.createdAt) || keyNumber(b.id) - keyNumber(a.id)
      : (a: IssueData, b: IssueData) => (b.closedAt ?? "").localeCompare(a.closedAt ?? "") || keyNumber(b.id) - keyNumber(a.id);
    return issues.sort(byTime).slice(0, limit);
  }

  async function view(repo: string, id: string): Promise<IssueData> {
    checkKey(repo, id);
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
    checkKey(repo, id);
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
    checkKey(repo, id);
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

  const readOnly = async (): Promise<never> => {
    throw new Error("Thruline cannot change Jira issues yet");
  };

  // `blocked` is synchronous, so it uses the site seen by the last read.
  let lastSite: string | null = null;

  function blocked(repo: string, waitsOn: string[]): Blocked | null {
    if (waitsOn.length === 0) return null;
    const site = lastSite;
    const mine = projectKey(repo);
    return {
      by: waitsOn.map((name) => ({ name, url: site ? `${site}/browse/${name}` : "", local: mine !== null && name.startsWith(`${mine}-`) })),
      unread: false,
    };
  }

  return {
    history, list, view, body, refresh: (repo) => { caches.delete(repo); },
    projects: async () => ({ byIssue: {}, error: null }),
    create: readOnly, setStage: readOnly, setAside: readOnly, setSize: readOnly, comment: readOnly, clarify: readOnly, close: readOnly,
    blocked,
  };
}
