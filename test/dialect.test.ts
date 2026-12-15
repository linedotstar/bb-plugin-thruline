import { describe, expect, it } from "vitest";
import { bindRepo, dialectFor, githubDialect, isIssueId, issueLabel, kindFor } from "../lib/dialect";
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
    expect(createTrackers({ github })("me/app")).toBe(github);
    bindRepo("me/app", "github");
    expect(kindFor("ME/APP")).toBe("github");
  });
});
