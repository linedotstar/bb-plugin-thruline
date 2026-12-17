import { describe, expect, it } from "vitest";
import { bindRepo, dialectFor, githubDialect, isIssueId, issueLabel, jiraDialect, kindFor, trackerNameOf } from "../lib/dialect";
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

describe("the tracker of a repository", () => {
  it("is GitHub unless it is bound to another", () => {
    expect(kindFor("me/app")).toBe("github");
    expect(dialectFor("me/app")).toBe(githubDialect);
    const github = {} as Tracker;
    expect(createTrackers({ github, jira: {} as Tracker })("me/app")).toBe(github);
    bindRepo("me/app", "github");
    expect(kindFor("ME/APP")).toBe("github");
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

  it("is used for a bound repository", () => {
    bindRepo("Me/Jira", "jira");
    try {
      expect(kindFor("me/jira")).toBe("jira");
      expect(dialectFor("ME/JIRA")).toBe(jiraDialect);
    } finally {
      bindRepo("me/jira", "github");
    }
    expect(kindFor("me/jira")).toBe("github");
  });
});

describe("trackerNameOf", () => {
  it("names Jira for a /browse/ URL and GitHub otherwise", () => {
    expect(trackerNameOf("https://acme.atlassian.net/browse/LEAD-114")).toBe("Jira");
    expect(trackerNameOf("https://github.com/o/r/issues/114")).toBe("GitHub");
  });
});
