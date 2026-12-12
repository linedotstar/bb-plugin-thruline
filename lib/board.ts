// Pure card logic: stages, labels and the text written into issues.

export const OPEN_STAGES = ["talking", "ready", "building", "review"] as const;
export type OpenStage = (typeof OPEN_STAGES)[number];
export type Stage = OpenStage | "done";

export const LANES: ReadonlyArray<{ stage: Stage; title: string }> = [
  { stage: "talking", title: "Talking" },
  { stage: "ready", title: "Ready" },
  { stage: "building", title: "Building" },
  { stage: "review", title: "Your review" },
  { stage: "done", title: "Done" },
];

export const stageLabel = (stage: OpenStage): string => `thruline:${stage}`;

export interface IssueData {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED";
  stateReason: string;
  labels: string[];
}

export const isOnBoard = (issue: IssueData): boolean =>
  issue.labels.some((label) => label.startsWith("thruline:"));

/** The lane an issue belongs in, or null when it is not on the board. */
export function stageOf(issue: IssueData): Stage | null {
  if (!isOnBoard(issue)) return null;
  if (issue.state === "CLOSED") {
    return issue.stateReason === "NOT_PLANNED" ? null : "done";
  }
  // With more than one stage label, the furthest along wins.
  const found = [...OPEN_STAGES].reverse().find((stage) => issue.labels.includes(stageLabel(stage)));
  return found ?? null;
}

/** "owner/repo" for a GitHub remote URL, otherwise null. */
export function repoFromRemote(url: string | null | undefined): string | null {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
    url ?? "",
  );
  return match ? `${match[1]}/${match[2]}` : null;
}

export const threadNote = (threadId: string): string =>
  `bb thread: ${threadId}\n<!-- thruline:thread ${threadId} -->`;
