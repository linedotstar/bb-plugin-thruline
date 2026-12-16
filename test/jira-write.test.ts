import { describe, expect, it } from "vitest";
import { adfHash, adfToMarkdown, markdownToAdf } from "../lib/adf";
import { JiraError } from "../lib/jira";
import { TOKEN, setup } from "./fake-jira";

const R = "me/app";
const puts = (fake: ReturnType<typeof setup>["fake"]) => fake.written.filter((w) => w.method === "PUT" && /^\/issue\/[^/]+$/.test(w.path));

describe("labels", () => {
  it("a stage replaces the stage and leaves sizes and others alone", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1", labels: ["thruline:talking", "thruline:aside", "size:M", "other"] }]);
    await tracker.setStage(R, "PROJ-1", "ready");
    expect(fake.issues[0]!.labels!.sort()).toEqual(["other", "size:M", "thruline:ready"]);
  });

  it("aside replaces the stage", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1", labels: ["thruline:building"] }]);
    await tracker.setAside(R, "PROJ-1");
    expect(fake.issues[0]!.labels).toEqual(["thruline:aside"]);
  });

  it("a size replaces a size, whatever its case", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1", labels: ["Size:S", "thruline:ready"] }]);
    await tracker.setSize(R, "PROJ-1", "L");
    expect(fake.issues[0]!.labels!.sort()).toEqual(["size:L", "thruline:ready"]);
  });

  it("sends nothing when the label is already the only one", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1", labels: ["thruline:ready", "size:M"] }]);
    await tracker.setStage(R, "PROJ-1", "ready");
    await tracker.setSize(R, "PROJ-1", "M");
    expect(fake.written).toEqual([]);
  });

  it("refuses an issue of another project", async () => {
    const { tracker } = setup([]);
    await expect(tracker.setStage(R, "OTHER-1", "ready")).rejects.toThrow("not in the Jira project PROJ");
  });

  it("shows at once, before the search index catches up", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1", labels: ["thruline:talking"] }]);
    fake.lag();
    expect((await tracker.list(R, "open", 50))[0]!.seed.stage).toBe("talking");
    const searches = fake.searches.length;
    await tracker.setStage(R, "PROJ-1", "ready");
    const after = await tracker.list(R, "open", 50);
    expect(after[0]!.seed.stage).toBe("ready");
    // An incremental read, not a full one; and it did not undo the write.
    expect(fake.searches.slice(searches).every((jql) => /updated >=/.test(jql))).toBe(true);
    expect(fake.searches.length).toBe(searches + 1);
    fake.reindex();
    expect((await tracker.list(R, "open", 50))[0]!.seed.stage).toBe("ready");
  });
});

describe("descriptions", () => {
  it("stores the markdown with the hash of what Jira returns", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    const md = "# Design\n\n- [ ] task\n- [x] done\n\nSome **text**.";
    await tracker.setBody(R, "PROJ-1", md);
    const issue = fake.issues[0]!;
    // Jira added localIds, so the hash is not that of what was sent.
    expect(adfHash(issue.description)).not.toBe(adfHash(markdownToAdf(md)));
    expect(issue.property).toEqual({ markdown: md, adfHash: adfHash(issue.description) });
    expect(await tracker.body(R, "PROJ-1")).toBe(md);
  });

  it("falls back to the converted ADF after an edit in Jira", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    await tracker.setBody(R, "PROJ-1", "Original");
    fake.issues[0]!.description = markdownToAdf("Edited in Jira");
    expect(await tracker.body(R, "PROJ-1")).toBe("Edited in Jira");
  });

  it("skips a property over 32 KB without failing", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    const big = Array.from({ length: 1500 }, (_, i) => `Line number ${i} of a long design text.`).join("\n\n");
    await tracker.setBody(R, "PROJ-1", big);
    expect(fake.issues[0]!.property).toBeUndefined();
    expect((await tracker.body(R, "PROJ-1")).startsWith("Line number 0")).toBe(true);
  });

  it("clarifies once, and keeps the thread note marker that is not in the ADF", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    const md = "Design\n\nThread: thr_1\n<!-- thruline:thread thr_1 -->";
    await tracker.setBody(R, "PROJ-1", md);
    expect(JSON.stringify(fake.issues[0]!.description)).not.toContain("<!--");
    const clarification = { date: "2026-01-02", question: "Which?", answer: "This." };
    await tracker.clarify(R, "PROJ-1", clarification);
    const once = await tracker.body(R, "PROJ-1");
    expect(once).toContain("<!-- thruline:thread thr_1 -->");
    expect(once).toContain("## Clarifications");
    const writes = puts(fake).length;
    await tracker.clarify(R, "PROJ-1", clarification);
    expect(puts(fake).length).toBe(writes);
    expect(await tracker.body(R, "PROJ-1")).toBe(once);
  });
});

describe("create", () => {
  it("makes a Task with the stage label and the stored property", async () => {
    const { tracker, fake } = setup([]);
    const key = await tracker.create(R, "Title", "Body **x**", "talking");
    expect(key).toBe("PROJ-101");
    const made = fake.issues[0]!;
    expect(made).toMatchObject({ summary: "Title", type: "Task", labels: ["thruline:talking"] });
    expect(made.property).toMatchObject({ markdown: "Body **x**" });
    expect(adfToMarkdown(made.description)).toBe("Body **x**");
    expect((await tracker.list(R, "open", 10)).map((i) => i.id)).toContain("PROJ-101");
  });

  it("makes an issue with no stage and no description", async () => {
    const { tracker, fake } = setup([]);
    await tracker.create(R, "Off board", "", null);
    expect(fake.issues[0]).toMatchObject({ labels: [], description: undefined });
  });

  it("picks the first plain type when there is no Task, and fails with only sub-task types", async () => {
    const { tracker, fake } = setup([]);
    fake.state.types = [{ id: "5", name: "Story", subtask: false }, { id: "6", name: "Sub-task", subtask: true }];
    await tracker.create(R, "t", "b", null);
    expect(fake.issues[0]!.type).toBe("Story");
    const only = setup([]);
    only.fake.state.types = [{ id: "6", name: "Sub-task", subtask: true }];
    await expect(only.tracker.create(R, "t", "b", null)).rejects.toThrow("no issue type");
  });

  it("makes sub-tasks in order, off the board, and refreshes the parent", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1", labels: ["thruline:ready"] }]);
    const a = await tracker.createSubtask(R, "PROJ-1", "First", "one");
    const b = await tracker.createSubtask(R, "PROJ-1", "Second", "");
    expect([a, b]).toEqual(["PROJ-101", "PROJ-102"]);
    expect(fake.issues.find((i) => i.key === a)).toMatchObject({ parent: "PROJ-1", type: "Sub-task", labels: [] });
    expect(fake.issues[0]!.subtasks).toEqual([a, b]);
    const issue = await tracker.view(R, "PROJ-1");
    expect(issue.subIssues.map((s) => s.id)).toEqual([a, b]);
  });

  it("refuses a sub-task of a sub-task, and a project with no sub-task type", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }, { key: "PROJ-2", parent: "PROJ-1" }]);
    await expect(tracker.createSubtask(R, "PROJ-2", "t", "")).rejects.toThrow("PROJ-2 is itself a sub-task");
    fake.state.types = [{ id: "10", name: "Task", subtask: false }];
    await expect(tracker.createSubtask(R, "PROJ-1", "t", "")).rejects.toThrow("This project has no sub-task type, so Thruline cannot split issues there.");
    await expect(tracker.createSubtask(R, "OTHER-1", "t", "")).rejects.toThrow("not in the Jira project");
  });
});

describe("comments", () => {
  it("adds a comment as ADF and reads them back", async () => {
    const { tracker } = setup([{ key: "PROJ-1" }]);
    await tracker.comment(R, "PROJ-1", "Hello **there**");
    expect(await tracker.comments(R, "PROJ-1")).toEqual([{ author: "Bot", created: "2026-02-01T10:00:00.000Z", body: "Hello **there**" }]);
  });
});

describe("close", () => {
  it("transitions to Done with a resolution", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    await tracker.close(R, "PROJ-1");
    expect(fake.issues[0]).toMatchObject({ category: "done", resolution: "Done" });
    expect((await tracker.list(R, "closed", 10)).map((i) => [i.id, i.closeReason])).toEqual([["PROJ-1", "completed"]]);
  });

  it("leaves the resolution to the workflow when the transition has no field", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    fake.state.transitions = [{ id: "5", name: "Close issue", to: { statusCategory: { key: "done" } } }];
    await tracker.close(R, "PROJ-1");
    expect(fake.written.at(-1)!.body).toEqual({ transition: { id: "5" } });
  });

  it("closes as not planned with Won't Do", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    await tracker.close(R, "PROJ-1", "not planned");
    expect(fake.issues[0]).toMatchObject({ category: "done", resolution: "Won't Do" });
    expect((await tracker.list(R, "closed", 10))[0]!.closeReason).toBe("not_planned");
  });

  it("throws before transitioning when not planned cannot be set", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    fake.state.transitions = [{ id: "31", name: "Done", to: { statusCategory: { key: "done" } }, fields: { resolution: { allowedValues: [{ name: "Done" }] } } }];
    await expect(tracker.close(R, "PROJ-1", "not planned")).rejects.toThrow("cannot close PROJ-1 as not planned");
    fake.state.transitions = [{ id: "5", name: "Close", to: { statusCategory: { key: "done" } } }];
    await expect(tracker.close(R, "PROJ-1", "not planned")).rejects.toThrow("cannot close PROJ-1 as not planned");
    expect(fake.written.filter((w) => w.path.endsWith("/transitions"))).toEqual([]);
  });

  it("throws when no transition leads to Done, and does nothing when it is done already", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }, { key: "PROJ-2", category: "done" }]);
    fake.state.transitions = [{ id: "21", name: "Start", to: { statusCategory: { key: "indeterminate" } } }];
    await expect(tracker.close(R, "PROJ-1")).rejects.toThrow("Jira has no transition to a Done status for PROJ-1 from its current status. Close it in Jira.");
    await tracker.close(R, "PROJ-2");
    expect(fake.written).toEqual([]);
  });

  it("shows Jira's own message for a 400, and a write 403 says not allowed", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    fake.failNext(new Response(JSON.stringify({ errorMessages: ["Field 'x' is required."], errors: { resolution: "Bad value" } }), { status: 400 }));
    const error = await tracker.close(R, "PROJ-1").catch((e: unknown) => e as JiraError);
    expect((error as Error).message).toBe("Jira: request failed (HTTP 400): Field 'x' is required.; Bad value");
    fake.failNext(new Response("", { status: 403 }));
    await expect(tracker.setStage(R, "PROJ-1", "ready")).rejects.toThrow("Jira: not allowed to change this");
    expect(fake.issues[0]!.category).toBeUndefined();
  });

  it("never leaks the token or the header, even for a 400 with long text", async () => {
    const { tracker, fake } = setup([{ key: "PROJ-1" }]);
    fake.failNext(new Response(JSON.stringify({ errorMessages: ["x".repeat(2000)] }), { status: 400 }));
    const error = await tracker.setBody(R, "PROJ-1", "text").catch((e: unknown) => e as JiraError);
    expect((error as JiraError).details).toHaveLength(300);
    expect(String((error as Error).message + (error as Error).stack)).not.toMatch(new RegExp(`${TOKEN}|Basic|Authorization`));
  });
});

describe("issue types", () => {
  it("are read again when the site changes", async () => {
    const { fake } = setup([]);
    let site = "https://one.atlassian.net";
    const { createJiraClient, jiraTracker } = await import("../lib/jira");
    const { createReads } = await import("../lib/gh");
    const client = createJiraClient(() => ({ site, email: "a@b.c", token: TOKEN }), fake.fetchImpl);
    const tracker = jiraTracker(client, () => "PROJ", createReads());
    const reads = () => fake.requests.filter((r) => /^\/rest\/api\/3\/project\//.test(r.url.pathname)).length;
    await tracker.create(R, "a", "", null);
    await tracker.create(R, "b", "", null);
    expect(reads()).toBe(1);
    site = "https://two.atlassian.net";
    await tracker.create(R, "c", "", null);
    expect(reads()).toBe(2);
  });
});
