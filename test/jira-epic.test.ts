import { describe, expect, it } from "vitest";
import { epicOf, type RawJira } from "../lib/jira";
import { raw } from "./fake-jira";

const rawOf = (f: Parameters<typeof raw>[0]) => raw(f) as unknown as RawJira;

describe("epicOf", () => {
  it("names the epic a task sits under, by its summary", () => {
    expect(epicOf(rawOf({ key: "A-2", epic: { key: "A-1", summary: " Checkout " } }))).toEqual({ key: "A-1", title: "Checkout" });
  });

  it("falls back to the key when the epic has no summary", () => {
    const issue = rawOf({ key: "A-2", epic: { key: "A-1" } });
    issue.fields.parent!.fields!.summary = "";
    expect(epicOf(issue)).toEqual({ key: "A-1", title: "A-1" });
  });

  it("has no epic for an issue with no parent", () => {
    expect(epicOf(rawOf({ key: "A-2" }))).toBeNull();
  });

  it("does not take a sub-task's parent for an epic", () => {
    expect(epicOf(rawOf({ key: "A-3", parent: "A-2" }))).toBeNull();
    const withDetails = rawOf({ key: "A-3", parent: "A-2" });
    withDetails.fields.parent = { key: "A-2", fields: { summary: "Task", issuetype: { hierarchyLevel: 1 } } };
    expect(epicOf(withDetails)).toBeNull();
  });

  it("ignores a parent above or below level 1", () => {
    const issue = rawOf({ key: "A-2", epic: { key: "A-1" } });
    issue.fields.parent!.fields!.issuetype!.hierarchyLevel = 2;
    expect(epicOf(issue)).toBeNull();
  });
});
