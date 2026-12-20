import { describe, expect, it } from "vitest";
import { type GroupNode, type IssueRow, NO_PARENT, groupPaths, nestedGroups, otherPlaces, rowOf } from "../lib/list";
import type { Ancestor } from "../lib/tracker";

const gh = (id: string, title = id): Ancestor => ({ id, title, kind: "github-project" });
const epic = (id: string, title = id): Ancestor => ({ id, title, kind: "jira-epic" });
const row = (id: string, ...ancestry: Ancestor[][]) =>
  rowOf({ id, title: id, url: "", stage: "talking", approved: false, waiting: null, threads: [], pr: null, handled: false, reviewPassed: false, blocker: null, ancestry });
const shape = (nodes: Array<GroupNode<IssueRow>>): unknown[] =>
  nodes.map((node) => [node.id, node.rows.map((r) => r.id), node.own.map((r) => r.id), shape(node.children)]);

describe("nestedGroups", () => {
  const a = gh("A", "Alpha");
  const b = epic("B", "Beta");
  const c = epic("C", "Gamma");

  it("nests to any depth, with the rows of a group taking in those below", () => {
    const rows = [row("1", [a, b]), row("2", [a]), row("3", [a, b, c]), row("4")];
    expect(shape(nestedGroups(rows))).toEqual([
      ["A", ["1", "2", "3"], ["2"], [["A/B", ["1", "3"], ["1"], [["A/B/C", ["3"], ["3"], []]]]]],
      [NO_PARENT, ["4"], ["4"], []],
    ]);
  });

  it("shows a row under each of its chains, once in a group that holds several of them", () => {
    const rows = [row("1", [a, b], [a, c]), row("2", [c])];
    expect(shape(nestedGroups(rows))).toEqual([
      ["A", ["1"], [], [["A/B", ["1"], ["1"], []], ["A/C", ["1"], ["1"], []]]],
      ["C", ["2"], ["2"], []],
    ]);
  });

  it("sorts siblings by title then id, with no parent last", () => {
    const rows = [row("1"), row("2", [gh("z", "Same")]), row("3", [gh("y", "Same")]), row("4", [gh("x", "Zed")]), row("5", [gh("w", "Able")])];
    expect(nestedGroups(rows).map((node) => node.id)).toEqual(["w", "y", "z", "x", NO_PARENT]);
  });

  it("filters to the path of a group, a group of no parent, or nothing at all", () => {
    const rows = [row("1", [a, b]), row("2", [a, c]), row("3", [a]), row("4")];
    expect(shape(nestedGroups(rows, "A/B"))).toEqual([["A", ["1"], [], [["A/B", ["1"], ["1"], []]]]]);
    expect(nestedGroups(rows, "A")).toHaveLength(1);
    expect(nestedGroups(rows, "A")[0]!.rows.map((r) => r.id)).toEqual(["1", "2", "3"]);
    expect(shape(nestedGroups(rows, NO_PARENT))).toEqual([[NO_PARENT, ["4"], ["4"], []]]);
    expect(nestedGroups(rows, "gone")).toEqual([]);
  });

  it("keeps a GitHub project's ID as its group ID, and a Jira epic apart from it", () => {
    expect(nestedGroups([row("1", [gh("PVT_1")]), row("2", [epic("PROJ-1")])]).map((node) => [node.id, node.kind])).toEqual([
      ["PROJ-1", "jira-epic"], ["PVT_1", "github-project"],
    ]);
  });

  it("lists every group at every depth, and the other places of a row", () => {
    const rows = [row("1", [a, b], [c]), row("2")];
    expect(groupPaths(rows)).toEqual([
      { id: "A", title: "Alpha", depth: 0 }, { id: "A/B", title: "Beta", depth: 1 }, { id: "C", title: "Gamma", depth: 0 },
    ]);
    expect(otherPlaces(rows[0]!, "A")).toEqual(["Gamma"]);
    expect(otherPlaces(rows[0]!, "A/B")).toEqual(["Gamma"]);
  });
});
