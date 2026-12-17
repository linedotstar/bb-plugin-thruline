// Sources: what Thruline reads to find work. A source is a saved query for the signed-in person,
// not a container: GitHub issues assigned to them, and Jira issues assigned to them. Each item then
// carries its own repository and tracker. Their settings live here, in the plugin database; the
// Jira site, email and token stay plugin settings, so that secrets stay out of the table.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PROJECT_KEY } from "./dialect";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * Added at the end of the migrations. The default Jira project for new issues is seeded from the
 * project keys of the old per-repository bindings (the most common one), which stay in `repo_trackers`.
 */
export const SOURCE_CONFIG_MIGRATIONS: string[] = [
  "CREATE TABLE source_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  `INSERT OR IGNORE INTO source_config (key, value)
     SELECT 'jira.newProject', project_key FROM repo_trackers
     WHERE kind = 'jira' AND project_key IS NOT NULL AND project_key != ''
     GROUP BY project_key ORDER BY COUNT(*) DESC, project_key LIMIT 1`,
];

export const MAX_JQL = 2000;

export interface SourcesInput {
  github: { enabled: boolean };
  jira: { enabled: boolean; jql: string; newProject: string };
  defaults: { tracker: "github" | "jira" | "local"; repo: string };
}

export type SourcesState = SourcesInput;

/** Why the input cannot be saved, or null. */
export function sourcesProblem(input: SourcesInput): string | null {
  const jql = input.jira.jql.trim();
  if (jql.length > MAX_JQL) return `Keep the extra JQL under ${MAX_JQL} characters.`;
  if (/\border\s+by\b/i.test(jql)) return "Leave ORDER BY out of the extra JQL: Thruline orders what it reads.";
  const key = input.jira.newProject.trim().toUpperCase();
  if (key !== "" && !PROJECT_KEY.test(key)) return "A Jira project key is two to ten capital letters or digits, such as PROJ.";
  const repo = input.defaults.repo.trim();
  if (repo !== "" && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return "A repository is written owner/repo.";
  return null;
}

export function createSourceConfig(db: Database) {
  const get = (key: string): string | null =>
    (db.prepare("SELECT value FROM source_config WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
  const set = (key: string, value: string): void =>
    void db.prepare("INSERT OR REPLACE INTO source_config (key, value) VALUES (?, ?)").run(key, value);

  /** The old `jiraJql` setting becomes the extra JQL, once. */
  function seedJql(legacy: string): void {
    if (get("jira.jql") === null) set("jira.jql", legacy.trim());
  }

  const flag = (key: string, fallback: boolean): boolean => {
    const value = get(key);
    return value === null ? fallback : value === "1";
  };

  /** `jiraConfigured` decides what Jira defaults to: on when the site, email and token are set. */
  function read(jiraConfigured: boolean): SourcesState {
    const tracker = get("defaults.tracker");
    return {
      github: { enabled: flag("github.enabled", true) },
      jira: { enabled: flag("jira.enabled", jiraConfigured), jql: get("jira.jql") ?? "", newProject: get("jira.newProject") ?? "" },
      defaults: { tracker: tracker === "jira" || tracker === "local" ? tracker : "github", repo: get("defaults.repo") ?? "" },
    };
  }

  function write(input: SourcesInput): void {
    db.transaction(() => {
      set("github.enabled", input.github.enabled ? "1" : "0");
      set("jira.enabled", input.jira.enabled ? "1" : "0");
      set("jira.jql", input.jira.jql.trim());
      set("jira.newProject", input.jira.newProject.trim().toUpperCase());
      set("defaults.tracker", input.defaults.tracker);
      set("defaults.repo", input.defaults.repo.trim());
    })();
  }

  return { get, set, seedJql, read, write };
}
