import { describe, expect, it } from "vitest";
import {
  MAX_ENTRY, clearCaches, readBoard, readCollapsed, readCosts, readRange, readScroll, readSort,
  writeBoard, writeCollapsed, writeCosts, writeRange, writeScroll, writeSort, type Store,
} from "../lib/page-cache";

const any = () => true;

function memory(): Store & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

describe("board cache", () => {
  it("round trips with the time saved", () => {
    const store = memory();
    writeBoard(store, "p1", { repo: "a/b", cards: [1, 2] }, 1000);
    expect(readBoard(store, "p1", any)).toEqual({ value: { repo: "a/b", cards: [1, 2] }, savedAt: 1000 });
  });

  it("keeps one entry per project, apart from costs", () => {
    const store = memory();
    writeBoard(store, "p1", { n: 1 }, 1);
    writeBoard(store, "p2", { n: 2 }, 2);
    writeCosts(store, "p1", { costs: [] }, 3);
    expect(readBoard<{ n: number }>(store, "p1", any)?.value.n).toBe(1);
    expect(readBoard<{ n: number }>(store, "p2", any)?.value.n).toBe(2);
    expect(readCosts(store, "p1", any)?.savedAt).toBe(3);
    expect(readCosts(store, "p2", any)).toBeNull();
  });

  it("reads corrupt or misshapen entries as nothing", () => {
    const store = memory();
    store.setItem("thruline:board:p1", "{not json");
    expect(readBoard(store, "p1", any)).toBeNull();
    store.setItem("thruline:board:p1", JSON.stringify({ value: 1 }));
    expect(readBoard(store, "p1", any)).toBeNull();
    store.setItem("thruline:board:p1", "null");
    expect(readBoard(store, "p1", any)).toBeNull();
  });

  it("reads an entry the page could not use, or with an unusable time, as nothing", () => {
    const store = memory();
    const hasCards = (value: unknown) => Array.isArray((value as { cards?: unknown }).cards);
    writeBoard(store, "p1", {}, 1);
    expect(readBoard(store, "p1", hasCards)).toBeNull();
    writeBoard(store, "p1", { cards: [] }, 1);
    expect(readBoard(store, "p1", hasCards)?.savedAt).toBe(1);
    store.setItem("thruline:board:p1", JSON.stringify({ value: { cards: [] }, savedAt: 1e300 }));
    expect(readBoard(store, "p1", hasCards)).toBeNull();
    store.setItem("thruline:board:p1", JSON.stringify({ value: { cards: [] }, savedAt: -5 }));
    expect(readBoard(store, "p1", hasCards)).toBeNull();
  });

  it("drops an entry over the size cap, including an older one", () => {
    const store = memory();
    writeBoard(store, "p1", { small: true }, 1);
    writeBoard(store, "p1", { big: "x".repeat(MAX_ENTRY) }, 2);
    expect(readBoard(store, "p1", any)).toBeNull();
    expect(store.data.has("thruline:board:p1")).toBe(false);
  });

  it("survives a store that throws", () => {
    const broken: Store = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("quota"); },
      removeItem: () => { throw new Error("denied"); },
    };
    expect(() => writeBoard(broken, "p1", {}, 1)).not.toThrow();
    expect(readBoard(broken, "p1", any)).toBeNull();
    expect(readCollapsed(broken, "p1").size).toBe(0);
  });
});

describe("page state", () => {
  it("keeps collapsed groups per project and ignores junk", () => {
    const store = memory();
    writeCollapsed(store, "p1", new Set(["a", "b"]));
    expect([...readCollapsed(store, "p1")]).toEqual(["a", "b"]);
    expect(readCollapsed(store, "p2").size).toBe(0);
    store.setItem("thruline:collapsed:p1", JSON.stringify(["a", 3, null]));
    expect([...readCollapsed(store, "p1")]).toEqual(["a"]);
    store.setItem("thruline:collapsed:p1", "{}");
    expect(readCollapsed(store, "p1").size).toBe(0);
  });

  it("keeps scroll per project", () => {
    const store = memory();
    writeScroll(store, "p1", 420.4);
    expect(readScroll(store, "p1")).toBe(420);
    expect(readScroll(store, "p2")).toBe(0);
    store.setItem("thruline:scroll:p1", "\"far\"");
    expect(readScroll(store, "p1")).toBe(0);
  });

  it("keeps the stats range only when it is one of the windows", () => {
    const store = memory();
    const windows = ["7", "30", "all"] as const;
    expect(readRange(store, windows, "30")).toBe("30");
    writeRange(store, "all");
    expect(readRange(store, windows, "30")).toBe("all");
    writeRange(store, "year");
    expect(readRange(store, windows, "30")).toBe("30");
  });

  it("keeps the stats sort only when well formed", () => {
    const store = memory();
    const fallback = { by: "completed", down: true };
    expect(readSort(store, fallback)).toEqual(fallback);
    writeSort(store, { by: "cost", down: false });
    expect(readSort(store, fallback)).toEqual({ by: "cost", down: false });
    store.setItem("thruline:stats-sort", JSON.stringify({ by: 1, down: "yes" }));
    expect(readSort(store, fallback)).toEqual(fallback);
    store.setItem("thruline:stats-sort", "oops");
    expect(readSort(store, fallback)).toEqual(fallback);
  });
});

describe("clearing", () => {
  it("forgets boards and costs and keeps page state", () => {
    const store = memory();
    writeBoard(store, "p1", { a: 1 }, 1);
    writeCosts(store, "p1", { a: 1 }, 1);
    writeCollapsed(store, "p1", new Set(["x"]));
    const keys = [...store.data.keys()];
    clearCaches({
      get length() { return store.data.size; },
      key: (i) => [...store.data.keys()][i] ?? null,
      removeItem: store.removeItem,
    });
    expect(keys.length).toBe(3);
    expect([...store.data.keys()]).toEqual(["thruline:collapsed:p1"]);
  });
});
