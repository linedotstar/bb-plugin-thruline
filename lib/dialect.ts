// How an issue tracker is spoken of: issue IDs, and the commands and words that
// threads are told to use with them. Pure text, no calls, so the app can use it
// too. An issue ID is opaque text everywhere else; only a dialect knows what a
// valid one looks like. Which dialect a repository speaks is `dialectFor`.

export interface IssueRef {
  repo: string;
  id: string;
}

export type TrackerKind = "github" | "jira";

export interface Dialect {
  /** "local" is an item that has no tracker. */
  kind: TrackerKind | "local";
  /** What people call the tracker. */
  name: string;
  /** Whether the text is an ID as the tracker writes it, such as "12". */
  isId(value: string): boolean;
  /** The ID a person or agent typed, such as "#12", in the form the tracker writes it, or null. */
  parseId(value: string): string | null;
  /** Oldest first. */
  compareIds(a: string, b: string): number;
  /** How an ID reads in text for people, such as "#12". */
  display(id: string): string;
  /** An issue named together with its repository, such as "owner/repo#12". */
  qualified(repo: string, id: string): string;
  /** What the tracker calls issues that belong to an issue. */
  subIssues: string;
  /** What threads are told not to file an issue with, since it links no thread. */
  unlinkedCreateCommand: string;
  /** The description. Outside a terminal, `--comments` prints only the comments. */
  viewCommand(issue: IssueRef): string;
  /** The description's comments. */
  readCommand(issue: IssueRef): string;
  /** Writes the description from standard input. */
  editCommand(issue: IssueRef): string;
  splitInstructions(issue: IssueRef): string;
  /** The words that make a pull request close the issue. */
  closingKeyword(id: string): string;
  /** The issues of this repository that a pull request's description closes. */
  issuesClosedBy(repo: string, body: string | null): string[];
  /** The ID behind one of the code host's closing references, or null when it is another repository's. */
  referencedIssue(repo: string, reference: { number: number; url: string }): string | null;
}

export const sameRepo = (repo: string, other: string) => other.toLowerCase() === repo.toLowerCase();

// "Closes #1", "fixes: owner/repo#1" or "resolves https://github.com/owner/repo/issues/1".
const CLOSING =
  /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):?\s+(?:([\w.-]+\/[\w.-]+)?#|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/)(\d+)/gi;

export const githubDialect: Dialect = {
  kind: "github",
  name: "GitHub",
  isId: (value) => /^[1-9]\d*$/.test(value),
  parseId(value) {
    const number = Number(value.replace(/^#/, ""));
    return Number.isSafeInteger(number) && number > 0 ? String(number) : null;
  },
  compareIds: (a, b) => a.localeCompare(b, "en", { numeric: true }),
  display: (id) => `#${id}`,
  qualified: (repo, id) => `${repo}#${id}`,
  subIssues: "GitHub sub-issues",
  unlinkedCreateCommand: "gh issue create",
  viewCommand: ({ repo, id }) => `gh issue view ${id} --repo ${repo}`,
  readCommand: ({ repo, id }) => `gh issue view ${id} --repo ${repo} --comments`,
  editCommand: ({ repo, id }) => `gh issue edit ${id} --repo ${repo} --body-file -`,
  splitInstructions: ({ repo, id }) =>
    `If it needs more than one pull request, split it into GitHub sub-issues, one per pull request, in the order they should be built. Create each with \`gh issue create --repo ${repo}\`, then add it with \`gh api repos/${repo}/issues/${id}/sub_issues -F sub_issue_id="$(gh api repos/${repo}/issues/<new number> --jq .id)"\`. An issue that needs only one has no sub-issues.`,
  closingKeyword: (id) => `Closes #${id}`,
  issuesClosedBy(repo, body) {
    const ids = new Set<string>();
    for (const [, short, url, number] of (body ?? "").matchAll(CLOSING)) {
      if (sameRepo(repo, short ?? url ?? repo)) ids.add(String(Number(number)));
    }
    for (const id of localIssuesIn(body)) ids.add(id);
    return [...ids];
  },
  referencedIssue: (repo, reference) =>
    reference.url.toLowerCase().startsWith(`https://github.com/${repo}/issues/`.toLowerCase())
      ? String(reference.number)
      : null,
};

const JIRA_KEY = /^([A-Z][A-Z0-9_]+)-([1-9]\d*)$/;
/** A Jira issue key, such as PROJ-12. */
export const JIRA_ID = JIRA_KEY;
// A line of its own, so that prose or a quotation that mentions an issue does not close it.
const RESOLVES = /^[ \t]*resolves:?[ \t]+([A-Z][A-Z0-9_]+-\d+)[ \t]*\.?[ \t\r]*$/gim;

/** A Jira project key as it is written: upper case, two to ten characters. */
export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;

export const jiraDialect: Dialect = {
  kind: "jira",
  name: "Jira",
  isId: (value) => JIRA_KEY.test(value),
  parseId(value) {
    const id = value.trim().toUpperCase();
    return JIRA_KEY.test(id) ? id : null;
  },
  compareIds(a, b) {
    const [, keyA, numberA] = JIRA_KEY.exec(a) ?? [];
    const [, keyB, numberB] = JIRA_KEY.exec(b) ?? [];
    if (!keyA || !keyB) return a.localeCompare(b);
    return keyA === keyB ? Number(numberA) - Number(numberB) : keyA.localeCompare(keyB);
  },
  display: (id) => id,
  // Keys are unique per site.
  qualified: (_repo, id) => id,
  subIssues: "Jira sub-tasks",
  unlinkedCreateCommand: "bb thruline issue create",
  viewCommand: ({ repo, id }) => `bb thruline issue show ${id} --repo ${repo}`,
  readCommand: ({ repo, id }) => `bb thruline issue show ${id} --repo ${repo} --comments`,
  editCommand: ({ repo, id }) => `bb thruline issue edit ${id} --repo ${repo} --body-stdin`,
  splitInstructions: ({ repo, id }) =>
    `If it needs more than one pull request, split it into Jira sub-tasks, one per pull request, in the order they should be built. Create each with \`bb thruline issue create --repo ${repo} --parent ${id} --title "..." --body-stdin\` (or all at once with \`bb thruline issue split ${id} --repo ${repo} --tasks-stdin\`, which reads a JSON list of \`{"title": "...", "body": "..."}\`), with the description from standard input. An issue that needs only one has no sub-tasks.`,
  closingKeyword: (id) => `Resolves ${id}`,
  issuesClosedBy(_repo, body) {
    const ids = new Set<string>();
    for (const [, key] of (body ?? "").matchAll(RESOLVES)) ids.add(key!.toUpperCase());
    for (const id of localIssuesIn(body)) ids.add(id);
    return [...ids];
  },
  // GitHub's closing references never name a Jira issue.
  referencedIssue: () => null,
};

const DIALECTS: Record<TrackerKind, Dialect> = { github: githubDialect, jira: jiraDialect };

// Local items. They have no tracker, so nothing is written to one and no link or URL is made for
// them. Their key `L<n>` is the internal one of the tables keyed by (repo, issue).

const LOCAL_KEY = /^L[1-9]\d*$/;
// A line of its own, which says which local item a pull request is for, as a closing keyword does for a ticket.
const LOCAL_MARK = /^[ \t]*Thruline item:[ \t]+(L[1-9]\d*)[ \t]*\.?[ \t\r]*$/gm;

/** The local items a text names with the line a pull request carries for them. */
function localIssuesIn(body: string | null): string[] {
  return [...new Set([...(body ?? "").matchAll(LOCAL_MARK)].map((found) => found[1]!))];
}

export const localDialect: Dialect = {
  kind: "local",
  name: "Thruline",
  isId: (value) => LOCAL_KEY.test(value),
  parseId(value) {
    const id = value.trim().replace(/^#/, "").toUpperCase();
    return LOCAL_KEY.test(id) ? id : null;
  },
  compareIds: (a, b) => a.localeCompare(b, "en", { numeric: true }),
  display: (id) => id,
  qualified: (repo, id) => `local item ${id} of ${repo}`,
  subIssues: "sub-items",
  unlinkedCreateCommand: "bb thruline new",
  viewCommand: ({ repo, id }) => `bb thruline issue show ${id} --repo ${repo}`,
  readCommand: ({ repo, id }) => `bb thruline issue show ${id} --repo ${repo} --comments`,
  editCommand: ({ repo, id }) => `bb thruline issue edit ${id} --repo ${repo} --body-stdin`,
  splitInstructions: () => "A local item is not split into sub-issues: if it needs more than one pull request, tell the user here.",
  closingKeyword: (id) => `Thruline item: ${id}`,
  issuesClosedBy: (_repo, body) => localIssuesIn(body),
  // GitHub's closing references never name a local item.
  referencedIssue: () => null,
};

const localKeys = new Set<string>();
const localKey = (repo: string, id: string) => `${repo.toLowerCase()}#${id}`;

/** Records that the issue is a local item, as its LineItem's source says. */
export const markLocal = (repo: string, id: string): void => void localKeys.add(localKey(repo, id));
export const unmarkLocal = (repo: string, id: string): void => void localKeys.delete(localKey(repo, id));
export const isLocal = (repo: string, id: string): boolean => localKeys.has(localKey(repo, id));

// Which tracker an issue is in follows from its id: a number is GitHub's, a key such as PROJ-12 is
// Jira's and `L<n>` is a local item. There is no per-repository binding.

/** The tracker an issue is in, by its id; a key marked local is Thruline's own. */
export const kindOfId = (repo: string, id: string): TrackerKind | "local" =>
  isLocal(repo, id) || LOCAL_KEY.test(id) ? "local" : JIRA_KEY.test(id) ? "jira" : "github";

/** The tracker of a non-local issue: what its id says, GitHub for anything else. */
export const trackerOfId = (id: string): TrackerKind => (JIRA_KEY.test(id) ? "jira" : "github");

/** How the issue's tracker speaks of it. With no issue named, GitHub's way, which is the default one. */
export const dialectFor = (repo: string, id?: string): Dialect => {
  if (id === undefined) return githubDialect;
  const kind = kindOfId(repo, id);
  return kind === "local" ? localDialect : DIALECTS[kind];
};

/** Closes a pull request's description names, of any tracker. */
export const issuesClosedByAny = (repo: string, body: string | null): string[] => [
  ...new Set([...githubDialect.issuesClosedBy(repo, body), ...jiraDialect.issuesClosedBy(repo, body)]),
];

/** Oldest first across trackers: numbers, then keys, then local items. */
export function compareAnyIds(a: string, b: string): number {
  const rank = (id: string) => (/^\d+$/.test(id) ? 0 : JIRA_KEY.test(id) ? 1 : 2);
  return rank(a) - rank(b) || (rank(a) === 0 ? githubDialect : rank(a) === 1 ? jiraDialect : localDialect).compareIds(a, b);
}

/**
 * Whether the text can be an issue ID of some tracker. It is not the check of a
 * repository's own tracker (`dialectFor(repo).isId`): it says only that the text
 * is safe to keep and to use in a branch name.
 */
export const isIssueId = (value: string): boolean => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) && !/^0\d/.test(value);

/** An ID in text for people when there is no repository to ask: "#12", "PROJ-12". */
export const issueLabel = (id: string): string =>
  /^\d+$/.test(id) ? githubDialect.display(id) : LOCAL_KEY.test(id) ? localDialect.display(id) : id;

/** The tracker an issue URL belongs to: a Jira issue URL contains `/browse/`, a GitHub one doesn't. */
export function trackerNameOf(url: string): string {
  return url.includes("/browse/") ? "Jira" : "GitHub";
}
