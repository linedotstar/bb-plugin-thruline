import { PluginCliError } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import { MAX_BODY, MAX_TITLE, runIssue, type IssueCliInput } from "../lib/issue-cli";
import { setup } from "./fake-jira";

function cli(issues = [{ key: "PROJ-1", summary: "Parent", labels: ["thruline:ready"] }], kind: "jira" | "github" = "jira") {
  const made = setup(issues);
  const run = (input: IssueCliInput) =>
    runIssue({ jira: made.tracker, kindFor: () => kind, callerRepo: async () => "me/app" }, input);
  return { ...made, run };
}
const failure = async (work: Promise<unknown>) => {
  const error = await work.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(PluginCliError);
  return (error as Error).message;
};

describe("bb thruline issue", () => {
  it("rejects an unknown action", async () => {
    expect(await failure(cli().run({ action: "burn" }))).toBe("Give show, edit, create or split.");
  });

  it("show prints the header and the description, or only the comments", async () => {
    const { run, tracker } = cli();
    await tracker.setBody("me/app", "PROJ-1", "# Design\n\nText");
    await tracker.createSubtask("me/app", "PROJ-1", "Sub one", "");
    const out = await run({ action: "show", issue: "proj-1" });
    expect(out).toContain("PROJ-1  Parent\nStatus: To Do (new)\nLabels: thruline:ready\nSub-tasks:\n  PROJ-101 open  \nURL: https://acme.atlassian.net/browse/PROJ-1");
    expect(out.endsWith("---\n\n# Design\n\nText")).toBe(true);
    expect(await run({ action: "show", issue: "PROJ-1", comments: true })).toBe("No comments.");
    await tracker.comment("me/app", "PROJ-1", "Hi");
    expect(await run({ action: "show", issue: "PROJ-1", comments: true })).toBe("Bot, 2026-02-01T10:00:00.000Z\nHi");
  });

  it("edit replaces the description and never blanks it", async () => {
    const { run, tracker } = cli();
    expect(await run({ action: "edit", issue: "PROJ-1", body: "New **design**" })).toBe("PROJ-1 updated.");
    expect(await tracker.body("me/app", "PROJ-1")).toBe("New **design**");
    expect(await failure(run({ action: "edit", issue: "PROJ-1", body: "  \n" }))).toContain("empty one would blank");
    expect(await failure(run({ action: "edit", issue: "PROJ-1" }))).toContain("empty one would blank");
    expect(await tracker.body("me/app", "PROJ-1")).toBe("New **design**");
  });

  it("create makes an issue off the board, or a sub-task with --parent", async () => {
    const { run, fake } = cli();
    expect(await run({ action: "create", title: "Loose", body: "b" })).toBe("PROJ-101  https://acme.atlassian.net/browse/PROJ-101");
    expect(fake.issues.at(-1)).toMatchObject({ labels: [], parent: undefined });
    expect(await run({ action: "create", title: "Child", parent: "PROJ-1" })).toContain("PROJ-102");
    expect(fake.issues.at(-1)).toMatchObject({ parent: "PROJ-1" });
    expect(await failure(run({ action: "create", body: "b" }))).toBe("Give --title.");
  });

  it("split makes the sub-tasks in order and stops at the first failure", async () => {
    const { run, fake } = cli();
    const tasks = JSON.stringify([{ title: "A", body: "a" }, { title: "B" }, { title: "C" }]);
    expect(await run({ action: "split", issue: "PROJ-1", tasks })).toBe("PROJ-101\nPROJ-102\nPROJ-103");
    expect(fake.issues[0]!.subtasks).toEqual(["PROJ-101", "PROJ-102", "PROJ-103"]);

    const second = cli();
    second.fake.state.types = [{ id: "10", name: "Task", subtask: false }];
    const message = await failure(second.run({ action: "split", issue: "PROJ-1", tasks }));
    expect(message).toContain("Created none. Stopped at task 1 of 3 (\"A\")");
    expect(message).toContain("no sub-task type");

    const partial = cli();
    let calls = 0;
    const real = partial.tracker.createSubtask;
    partial.tracker.createSubtask = async (...args) => {
      if (++calls === 3) throw new Error("boom");
      return real(...args);
    };
    const stopped = await failure(partial.run({ action: "split", issue: "PROJ-1", tasks }));
    expect(stopped).toBe('Created PROJ-101, PROJ-102. Stopped at task 3 of 3 ("C"), and did not create it: boom');
  });

  it("split checks its list", async () => {
    const { run } = cli();
    for (const tasks of ["nope", "[]", '[{"title":""}]', JSON.stringify(Array.from({ length: 21 }, () => ({ title: "t" })))]) {
      expect(await failure(run({ action: "split", issue: "PROJ-1", tasks }))).toContain("--tasks-stdin takes a JSON list");
    }
    expect(await failure(run({ action: "split", issue: "PROJ-1" }))).toContain("--tasks-stdin");
  });

  it("checks --repo, the tracker and the project", async () => {
    const { run } = cli();
    expect(await failure(run({ action: "show", issue: "PROJ-1", repo: "other/app" }))).toContain("works on me/app");
    await run({ action: "show", issue: "PROJ-1", repo: "ME/App" });
    const github = cli(undefined, "github");
    expect(await failure(github.run({ action: "show", issue: "PROJ-1" }))).toBe("This repository's issues are on GitHub: use `gh issue ...`.");
    expect(await failure(run({ action: "show", issue: "OTHER-1" }))).toContain("not in the Jira project PROJ");
    expect(await failure(run({ action: "show", issue: "12" }))).toContain('"12" is not an issue key');
    expect(await failure(run({ action: "show" }))).toContain("Give an issue key");
    expect(await failure(run({ action: "create", title: "t", parent: "OTHER-1" }))).toContain("not in the Jira project PROJ");
  });

  it("limits the text", async () => {
    const { run } = cli();
    expect(await failure(run({ action: "create", title: "t".repeat(MAX_TITLE + 1) }))).toContain("title under 200");
    expect(await failure(run({ action: "create", title: "t", body: "b".repeat(MAX_BODY + 1) }))).toContain("under 60000");
    expect(await failure(run({ action: "edit", issue: "PROJ-1", body: "b".repeat(MAX_BODY + 1) }))).toContain("under 60000");
  });
});
