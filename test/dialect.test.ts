import { describe, expect, it } from "vitest";
import { compareAnyIds, dialectFor, githubDialect, isIssueId, issueLabel, issuesClosedByAny, jiraDialect, kindOfId, localDialect, trackerNameOf } from "../lib/dialect";
import { createTrackers, type Tracker } from "../lib/tracker";

describe("issue IDs", () => {
  it("are opaque text that is safe to keep and to put in a branch name", () => {
    expect(["12", "PROJ-12", "a_b"].map(isIssueId)).toEqual([true, true, true]);
    expect(["", "#12", "012", "1/../2", "a b", "-1"].map(isIssueId)).toEqual([false, false, false, false, false, false]);
  });

  it("read as numbers or keys in text", () => {
    expect(["12", "PROJ-12"].map(issueLabel)).toEqual(["#12", "PROJ-12"]);
  });
});

describe("the GitHub dialect", () => {
  it("names issues, commands and closing keywords", () => {
    expect(githubDialect.qualified("me/app", "12")).toBe("me/app#12");
    expect(githubDialect.viewCommand({ repo: "me/app", id: "12" })).toBe("gh issue view 12 --repo me/app");
    expect(githubDialect.closingKeyword("12")).toBe("Closes #12");
    expect(githubDialect.referencedIssue("me/app", { number: 3, url: "https://github.com/other/app/issues/3" })).toBeNull();
  });
});

describe("the tracker of an issue", () => {
  it("follows from its id, whichever repository it is in", () => {
    expect(["12", "PROJ-12", "L3", "L1-5"].map((id) => kindOfId("me/app", id))).toEqual(["github", "jira", "local", "jira"]);
    expect(dialectFor("me/app", "12")).toBe(githubDialect);
    expect(dialectFor("me/app", "PROJ-12")).toBe(jiraDialect);
    expect(dialectFor("me/app", "L3")).toBe(localDialect);
    // With no issue named, GitHub's way is the default one.
    expect(dialectFor("me/app")).toBe(githubDialect);
  });

  it("creates through the tracker of the id, and lists both", async () => {
    const calls: string[] = [];
    const fake = (name: string, issues: string[]) => ({
      view: async (_: string, id: string) => { calls.push(`${name}:view:${id}`); return {} as never; },
      list: async () => issues.map((id) => ({ id }) as never),
      refresh: () => { calls.push(`${name}:refresh`); },
      blocked: (_: string, waits: string[]) => (waits.length ? { by: waits.map((n) => ({ name: n, url: "", local: true })), unread: false } : null),
    }) as unknown as Tracker;
    const tracker = createTrackers({ github: fake("github", ["1"]), jira: fake("jira", ["PROJ-1"]) })("me/app");
    await tracker.view("me/app", "12");
    await tracker.view("me/app", "PROJ-12");
    expect(calls).toEqual(["github:view:12", "jira:view:PROJ-12"]);
    expect((await tracker.list("me/app", "open", 10)).map((issue) => issue.id)).toEqual(["1", "PROJ-1"]);
    expect(tracker.blocked("me/app", ["#2", "PROJ-3"])!.by.map((link) => link.name)).toEqual(["#2", "PROJ-3"]);
  });

  it("keeps GitHub's issues when Jira cannot be read, and says so", async () => {
    const reports: Array<[string, string | null]> = [];
    const ok = { list: async () => [{ id: "1" }], refresh: () => {} } as unknown as Tracker;
    const down = { list: async () => { throw new Error("Jira is down"); }, refresh: () => {} } as unknown as Tracker;
    const tracker = createTrackers({ github: ok, jira: down }, (kind, error) => reports.push([kind, error]))("me/app");
    expect((await tracker.list("me/app", "open", 10)).map((issue) => issue.id)).toEqual(["1"]);
    expect(reports).toEqual([["github", null], ["jira", "Jira is down"]]);
  });

  it("reads closing lines of every tracker, and orders ids across them", () => {
    expect(issuesClosedByAny("me/app", "Closes #3\n\nResolves PROJ-9")).toEqual(["3", "PROJ-9"]);
    expect(["PROJ-2", "10", "L1", "9", "PROJ-10"].sort(compareAnyIds)).toEqual(["9", "10", "PROJ-2", "PROJ-10", "L1"]);
  });
});

describe("the Jira dialect", () => {
  it("reads and orders keys", () => {
    expect(["PROJ-12", "proj-3", " Ab_1-7 "].map(jiraDialect.parseId)).toEqual(["PROJ-12", "PROJ-3", "AB_1-7"]);
    expect(["12", "#12", "PROJ-0", "PROJ-", "-1", "P-1"].map(jiraDialect.parseId)).toEqual([null, null, null, null, null, null]);
    expect(["PROJ-1", "proj-1", "PROJ-01"].map(jiraDialect.isId)).toEqual([true, false, false]);
    expect(["PROJ-10", "ABC-2", "PROJ-9"].sort(jiraDialect.compareIds)).toEqual(["ABC-2", "PROJ-9", "PROJ-10"]);
    expect(jiraDialect.display("PROJ-1")).toBe("PROJ-1");
    expect(jiraDialect.qualified("me/app", "PROJ-1")).toBe("PROJ-1");
  });

  it("tells threads to use bb thruline, never gh", () => {
    const issue = { repo: "me/app", id: "PROJ-1" };
    const text = [
      jiraDialect.unlinkedCreateCommand, jiraDialect.viewCommand(issue), jiraDialect.readCommand(issue),
      jiraDialect.editCommand(issue), jiraDialect.splitInstructions(issue),
    ].join("\n");
    expect(text).not.toMatch(/\bgh\b/);
    expect(jiraDialect.viewCommand(issue)).toBe("bb thruline issue show PROJ-1 --repo me/app");
    expect(jiraDialect.readCommand(issue)).toBe("bb thruline issue show PROJ-1 --repo me/app --comments");
    expect(jiraDialect.editCommand(issue)).toBe("bb thruline issue edit PROJ-1 --repo me/app --body-stdin");
    expect(jiraDialect.splitInstructions(issue)).toContain("bb thruline issue split PROJ-1 --repo me/app --tasks-stdin");
    expect(jiraDialect.splitInstructions(issue)).toContain('bb thruline issue create --repo me/app --parent PROJ-1 --title "..." --body-stdin');
  });

  it("closes with a Resolves line", () => {
    expect(jiraDialect.closingKeyword("PROJ-1")).toBe("Resolves PROJ-1");
    expect(jiraDialect.issuesClosedBy("me/app", "Intro\nresolves proj-1\r\n  RESOLVES: ab-22.\nCloses #5\nResolves PROJ-1")).toEqual(["PROJ-1", "AB-22"]);
    // Prose, quotations and lists that only mention an issue close nothing.
    for (const body of [
      "This change resolves PROJ-12's bug",
      "> Resolves PROJ-12",
      "- Resolves PROJ-12",
      "We said: Resolves PROJ-12 and more",
      "Resolves PROJ-12, PROJ-13",
    ]) expect(jiraDialect.issuesClosedBy("me/app", body)).toEqual([]);
    expect(jiraDialect.issuesClosedBy("me/app", null)).toEqual([]);
    expect(jiraDialect.referencedIssue("me/app", { number: 3, url: "https://github.com/me/app/issues/3" })).toBeNull();
  });
});

describe("trackerNameOf", () => {
  it("names Jira for a /browse/ URL and GitHub otherwise", () => {
    expect(trackerNameOf("https://acme.atlassian.net/browse/LEAD-114")).toBe("Jira");
    expect(trackerNameOf("https://github.com/o/r/issues/114")).toBe("GitHub");
  });
});
