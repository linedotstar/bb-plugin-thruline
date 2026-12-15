import { describe, expect, it } from "vitest";
import { createReads } from "../lib/gh";
import { githubDialect } from "../lib/dialect";
import { githubTracker, withClarification } from "../lib/tracker";

describe("the issues a pull request closes", () => {
  it.each([
    "Closes #15",
    "closes: #15",
    "Some text.\n\nFixed me/app#15.",
    "Resolves https://github.com/me/app/issues/15",
  ])("reads %j", (body) => {
    expect(githubDialect.issuesClosedBy("me/app", body)).toEqual(["15"]);
  });

  it.each([
    null,
    "See #15 and https://github.com/me/app/issues/15",
    "Closes 15",
    "Closes me/other#15",
    "Closes https://github.com/me/other/issues/15",
    "A prefix #15",
  ])("ignores %j", (body) => {
    expect(githubDialect.issuesClosedBy("me/app", body)).toEqual([]);
  });
});

describe("REST reads", () => {
  const raw = (number: number, labels: string[], parent?: string) => ({
    number, title: `Issue ${number}`, html_url: `u${number}`, state: "open", state_reason: null,
    issue_dependencies_summary: { total_blocked_by: 0 },
    user: { login: "someone" }, created_at: "2026-02-03T04:05:06Z", labels: labels.map((name) => ({ name })),
    ...(parent && { parent_issue_url: `https://api.github.com/repos/${parent}` }),
  });
  // #3's parent is on the board, #4's is not, #5's is closed and so not listed, #6's is elsewhere.
  const issues = [
    raw(1, ["thruline:talking"]), raw(2, []), raw(3, [], "me/app/issues/1"), raw(4, [], "me/app/issues/2"),
    raw(5, [], "me/app/issues/9"), raw(6, [], "me/other/issues/1"),
  ];
  const all = [...issues, raw(9, ["thruline:review"])];
  const tracker = () =>
    githubTracker(async (args) => {
      const path = args.find((arg) => arg.startsWith("repos/"))!.split("?")[0]!;
      if (path.endsWith("/issues")) return JSON.stringify(issues);
      if (path.endsWith("/sub_issues")) return "[]";
      return JSON.stringify(all.find((issue) => path === `repos/me/app/issues/${issue.number}`));
    }, createReads(), true);

  it("counts a parent only when it is on the board", async () => {
    const listed = await tracker().list("me/app", "open", 200);
    expect(listed.map((issue) => issue.parent)).toEqual([null, null, "1", null, "9", null]);
    expect(listed[1]).toMatchObject({ author: "someone", createdAt: "2026-02-03T04:05:06Z" });
    expect((await tracker().view("me/app", "3")).parent).toBe("1");
    expect((await tracker().view("me/app", "4")).parent).toBeNull();
  });
});

describe("adding a clarification to a description", () => {
  const said = { date: "2026-12-13", question: "Which table?", answer: "Users.\n## Not a section" };
  const entry = "- 2026-12-13\n  **Question:** Which table?\n  **Answer:** Users.\n  ## Not a section";

  it("starts the section at the end, keeping the text", () => {
    expect(withClarification("Design.\n\nbb thread: thr_1\n", said))
      .toBe(`Design.\n\nbb thread: thr_1\n\n## Clarifications\n\n${entry}`);
    expect(withClarification("", said)).toBe(`## Clarifications\n\n${entry}`);
  });

  it("adds to the section, before whatever follows it", () => {
    const body = "Design.\r\n\r\n## Clarifications\r\n\r\n- old\r\n\r\n## Later\r\ntext";
    expect(withClarification(body, said))
      .toBe(`Design.\r\n\r\n## Clarifications\r\n\r\n- old\n\n${entry}\n\n## Later\r\ntext`);
  });

  it("does not add the same one twice", () => {
    const body = withClarification("Design.", said)!;
    expect(withClarification(body.replace(/\n/g, "\r\n"), { ...said, date: "2026-12-14" })).toBeNull();
  });
});
