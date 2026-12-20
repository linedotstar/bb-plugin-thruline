// What the page remembers in localStorage so it paints at once and comes back
// as it was left. All of it is disposable: a missing, oversized or corrupt
// entry reads as nothing and the page loads as it would without a cache.

/** The part of Storage used here, so tests can pass a plain object. */
export type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** An entry over this many characters is dropped rather than saved. */
export const MAX_ENTRY = 500_000;

export type Saved<T> = { value: T; savedAt: number };

const boardKey = (projectId: string) => `thruline:board:${projectId}`;
const costsKey = (projectId: string) => `thruline:costs:${projectId}`;
const collapsedKey = (projectId: string) => `thruline:collapsed:${projectId}`;
const foldedKey = (projectId: string) => `thruline:folded:${projectId}`;
const scrollKey = (projectId: string) => `thruline:scroll:${projectId}`;
const RANGE_KEY = "thruline:stats-range";
const SORT_KEY = "thruline:stats-sort";

function read(store: Store, key: string): unknown {
  try {
    const text = store.getItem(key);
    return text === null ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

function write(store: Store, key: string, value: unknown): void {
  try {
    const text = JSON.stringify(value);
    if (text === undefined || text.length > MAX_ENTRY) store.removeItem(key);
    else store.setItem(key, text);
  } catch {
    // Quota or a private window: the page just has no cache.
  }
}

/** The latest time a Date can hold, so a saved time can always be shown. */
const MAX_TIME = 8.64e15;

/** What a reader must hold for the entry to be used; anything else reads as no cache. */
export type Valid = (value: unknown) => boolean;

function readSaved<T>(store: Store, key: string, valid: Valid): Saved<T> | null {
  const found = read(store, key);
  if (typeof found !== "object" || found === null) return null;
  const { value, savedAt } = found as { value?: unknown; savedAt?: unknown };
  if (value === undefined || value === null || typeof savedAt !== "number") return null;
  if (!Number.isFinite(savedAt) || savedAt < 0 || savedAt > MAX_TIME || !valid(value)) return null;
  return { value: value as T, savedAt };
}

export const readBoard = <T>(store: Store, projectId: string, valid: Valid) => readSaved<T>(store, boardKey(projectId), valid);
export const writeBoard = (store: Store, projectId: string, value: unknown, now: number) =>
  write(store, boardKey(projectId), { value, savedAt: now });

export const readCosts = <T>(store: Store, projectId: string, valid: Valid) => readSaved<T>(store, costsKey(projectId), valid);
export const writeCosts = (store: Store, projectId: string, value: unknown, now: number) =>
  write(store, costsKey(projectId), { value, savedAt: now });

export function readCollapsed(store: Store, projectId: string): Set<string> {
  const found = read(store, collapsedKey(projectId));
  return new Set(Array.isArray(found) ? found.filter((id): id is string => typeof id === "string") : []);
}

export const writeCollapsed = (store: Store, projectId: string, groups: ReadonlySet<string>) =>
  write(store, collapsedKey(projectId), [...groups]);

/** Rows the user folded (true) or unfolded (false) themselves, by `rowKey`. A row not here keeps its default. */
export type Folded = ReadonlyMap<string, boolean>;

export function readFolded(store: Store, projectId: string): Folded {
  const found = read(store, foldedKey(projectId));
  if (typeof found !== "object" || found === null || Array.isArray(found)) return new Map();
  return new Map(Object.entries(found).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
}

export const writeFolded = (store: Store, projectId: string, folded: Folded) =>
  write(store, foldedKey(projectId), Object.fromEntries(folded));

/** The choices of rows that still exist; the same map when none went, so there is nothing to save. */
export function pruneFolded(folded: Folded, live: Iterable<string>): Folded {
  const keep = new Set(live);
  const kept = [...folded].filter(([key]) => keep.has(key));
  return kept.length === folded.size ? folded : new Map(kept);
}

export function readScroll(store: Store, projectId: string): number {
  const found = read(store, scrollKey(projectId));
  return typeof found === "number" && Number.isFinite(found) && found > 0 ? found : 0;
}

export const writeScroll = (store: Store, projectId: string, top: number) => write(store, scrollKey(projectId), Math.round(top));

export function readRange<T extends string>(store: Store, allowed: readonly T[], fallback: T): T {
  const found = read(store, RANGE_KEY);
  return allowed.find((each) => each === found) ?? fallback;
}

export const writeRange = (store: Store, range: string) => write(store, RANGE_KEY, range);

export type Sort = { by: string; down: boolean };

export function readSort(store: Store, fallback: Sort): Sort {
  const found = read(store, SORT_KEY);
  if (typeof found !== "object" || found === null) return fallback;
  const { by, down } = found as { by?: unknown; down?: unknown };
  return typeof by === "string" && by !== "" && typeof down === "boolean" ? { by, down } : fallback;
}

export const writeSort = (store: Store, sort: Sort) => write(store, SORT_KEY, sort);

/** Forgets every saved board, costs and fold choice, for when something saved turns out unusable. */
export function clearCaches(store: Pick<Storage, "length" | "key" | "removeItem">): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key?.startsWith("thruline:board:") || key?.startsWith("thruline:costs:") || key?.startsWith("thruline:folded:")) keys.push(key);
    }
    for (const key of keys) store.removeItem(key);
  } catch {
    // Nothing more to do.
  }
}
