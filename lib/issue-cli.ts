// `bb thruline issue show|edit|create|split`: how threads read and change a Jira
// issue without `gh` and without the token. Dependencies are injected so that the
// commands can be tested without the SDK's host.
import { PluginCliError } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { jiraDialect, sameRepo } from "./dialect";
import type { JiraTracker } from "./jira";
import type { createLineItems } from "./line-items";

export const MAX_TITLE = 200;
export const MAX_BODY = 60_000;
const MAX_TASKS = 20;

export interface IssueCliInput {
  action: string;
  issue?: string;
  repo?: string;
  comments?: boolean;
  title?: string;
  body?: string;
  parent?: string;
  tasks?: string;
}

export interface IssueCliDeps {
  jira: JiraTracker;
  /** The items, whose local ones are read and written here and not in a tracker. */
  items?: ReturnType<typeof createLineItems>;
  /** The repository the caller's thread or project is about; throws a `PluginCliError` when there is none. */
  callerRepo(): Promise<string>;
}

const task = z.object({
  title: z.string().trim().min(1).max(MAX_TITLE),
  body: z.string().max(MAX_BODY).optional().default(""),
});
const tasksSchema = z.array(task).min(1).max(MAX_TASKS);

const failed = (error: unknown): never => {
  if (error instanceof PluginCliError) throw error;
  throw new PluginCliError(error instanceof Error ? error.message : String(error));
};

export async function runIssue(deps: IssueCliDeps, input: IssueCliInput): Promise<string> {
  try {
    return await run(deps, input);
  } catch (error) {
    return failed(error);
  }
}

/** show and edit of a local item, which Thruline keeps itself. */
function runLocal(items: NonNullable<IssueCliDeps["items"]>, repo: string, key: string, input: IssueCliInput): string {
  const item = items.byRef({ repo, id: key })!;
  if (input.action === "show") {
    if (input.comments) {
      const comments = items.comments(item.id);
      if (comments.length === 0) return "No comments.";
      return comments.map((comment) => `${new Date(comment.createdAt).toISOString()}\n${comment.body}`).join("\n\n---\n\n");
    }
    const header = [`${key}  ${item.title ?? ""}`, `Local item of ${repo}, not in a tracker.`, ...(item.size ? [`Size: ${item.size}`] : [])];
    return [...header, "", "---", "", item.body || "(no description)"].join("\n");
  }
  if (input.action === "edit") {
    const body = input.body ?? "";
    if (body.length > MAX_BODY) throw new PluginCliError(`Keep the description under ${MAX_BODY} characters.`);
    if (body.trim() === "") throw new PluginCliError("Give the new description with --body-stdin: an empty one would blank the issue.");
    items.setBody(item.id, body);
    return `${key} updated.`;
  }
  throw new PluginCliError("A local item has no sub-issues: it is built as one pull request.");
}

async function run({ jira, callerRepo, items }: IssueCliDeps, input: IssueCliInput): Promise<string> {
  const action = input.action;
  if (!["show", "edit", "create", "split"].includes(action)) throw new PluginCliError("Give show, edit, create or split.");
  const repo = await callerRepo();
  if (input.repo !== undefined && !sameRepo(repo, input.repo.trim())) {
    throw new PluginCliError(`This thread works on ${repo}: run this without --repo, or with --repo ${repo}.`);
  }
  const local = items && input.issue !== undefined ? items.byRef({ repo, id: input.issue.trim().toUpperCase() }) : null;
  if (items && local?.source === "local") return runLocal(items, repo, local.key!.id, input);

  const key = (value: string | undefined, what = "an issue key"): string => {
    const id = value === undefined ? null : jiraDialect.parseId(value);
    if (id === null) throw new PluginCliError(`${value === undefined ? "Give" : `"${value}" is not`} ${what}, such as PROJ-12. GitHub issues are read with \`gh issue ...\`.`);
    return id;
  };
  const text = (name: string, value: string | undefined, max: number): string => {
    if (value !== undefined && value.length > max) throw new PluginCliError(`Keep ${name} under ${max} characters.`);
    return value ?? "";
  };

  if (action === "show") {
    const id = key(input.issue);
    if (input.comments) {
      const comments = await jira.comments(repo, id);
      if (comments.length === 0) return "No comments.";
      return comments.map((comment) => `${comment.author}, ${comment.created}\n${comment.body}`).join("\n\n---\n\n");
    }
    const [issue, description] = await Promise.all([jira.summary(repo, id), jira.body(repo, id)]);
    const header = [
      `${issue.id}  ${issue.title}`,
      `Status: ${issue.status} (${issue.category})`,
      `Labels: ${issue.labels.length ? issue.labels.join(", ") : "none"}`,
      ...(issue.parent ? [`Parent: ${issue.parent}`] : []),
      ...(issue.subtasks.length
        ? ["Sub-tasks:", ...issue.subtasks.map((sub) => `  ${sub.id} ${sub.done ? "done" : "open"}  ${sub.title}`)]
        : []),
      `URL: ${issue.url}`,
    ];
    return [...header, "", "---", "", description || "(no description)"].join("\n");
  }

  if (action === "edit") {
    const id = key(input.issue);
    const body = text("the description", input.body, MAX_BODY);
    if (body.trim() === "") throw new PluginCliError("Give the new description with --body-stdin: an empty one would blank the issue.");
    await jira.setBody(repo, id, body);
    return `${id} updated.`;
  }

  if (action === "create") {
    const title = (input.title ?? "").trim();
    if (!title) throw new PluginCliError("Give --title.");
    text("the title", title, MAX_TITLE);
    const body = text("the description", input.body, MAX_BODY);
    const parent = input.parent === undefined ? null : key(input.parent, "a parent key");
    const created = parent ? await jira.createSubtask(repo, parent, title, body) : await jira.create(repo, title, body, null);
    // An issue made by a thread belongs to the repository of that thread's project.
    if (!parent) items?.ensure("jira", { repo, id: created });
    return `${created}  ${await jira.summary(repo, created).then((issue) => issue.url)}`;
  }

  // split
  const parent = key(input.issue);
  if (input.tasks === undefined) throw new PluginCliError("Give the sub-tasks as JSON on standard input with --tasks-stdin.");
  let tasks: z.infer<typeof tasksSchema>;
  try {
    tasks = tasksSchema.parse(JSON.parse(input.tasks));
  } catch (error) {
    const why = error instanceof z.ZodError
      ? error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "list"}: ${issue.message}`).join("; ")
      : "it is not JSON";
    throw new PluginCliError(`--tasks-stdin takes a JSON list of 1 to ${MAX_TASKS} {"title": "...", "body": "..."}: ${why}.`);
  }
  const created: string[] = [];
  for (const [index, wanted] of tasks.entries()) {
    try {
      created.push(await jira.createSubtask(repo, parent, wanted.title, wanted.body));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new PluginCliError(
        `${created.length ? `Created ${created.join(", ")}. ` : "Created none. "}` +
        `Stopped at task ${index + 1} of ${tasks.length} ("${wanted.title}"), and did not create ${tasks.length - index === 1 ? "it" : `it or the ${tasks.length - index - 1} after it`}: ${reason}`);
    }
  }
  return created.join("\n");
}
