# Lightweight queue flow for bb

## Goal

One person can take a feature from a loose conversation to a reviewed pull request, stepping in only to approve the design, clear real blockers and review the PR.

It is a bb plugin for solo work. It should feel lighter than a ticket system.

Not included: team ownership and permissions, sprints or estimates, auto-merge and auto-deploy, and issue trackers other than GitHub Issues and Jira Cloud (Jira Data Center, Asana and the like).

## Stages

| Stage | What is there | Needs you |
| --- | --- | --- |
| Talking | Tracked threads and designs in progress | No |
| Ready | Written design | Approve it |
| Building | Build, agent review and fixes | Only blockers |
| Your review | PR ready | Review and QA |
| Done | Merged | No |

Changes you ask for in Your review send the row back to Building.

Each row shows what is happening, such as building, agent review or waiting. A separate "needs you" flag appears only for design approval, a blocker or your final review.

The page is one global Queue for all your work: rows in priority order, each with a flow graph and its action, then the Inbox and Done. There is no bb project dropdown and no repository filter; the GitHub project grouping and filter remain. Issues come from account-level sources (GitHub issues assigned to you, Jira issues assigned to you), set in Sources.

## Threads, state and auto mode

Code moves the rows. Agents do the work and report results.

| Thread | Job | Starts when |
| --- | --- | --- |
| Design | The conversation you were already having; writes the design into the issue | You start talking |
| Lead | Drives the issue to done, however many pull requests; writes no code | You approve the design |
| Build | Implements one subtask (or the whole issue) on its own branch in its own worktree; once its commit passes review, pushes it and opens a PR with `Closes #123` (`Resolves PROJ-123` for a Jira issue) | The Lead asks for it |
| Review | A fresh thread that checks one commit against the design, before it is pushed | Build submits a commit |
| Helpers | Research or side tasks, linked to the same row | A thread needs one |

Each unit of work has a worktree of its own: an issue without sub-issues, or each subtask. Independent subtasks are built at the same time, up to a plugin setting (default 2); subtasks chained with "blocked by" run in order. The issue's Design and Lead threads use the issue's worktree. Only Build changes files in a worktree. Subtasks that touch the same files are not kept apart: each pull request merges on its own, and a conflict is handled like any pull request that falls behind. The Design thread can serialise two subtasks with a "blocked by" link.

### What lives where

- **GitHub issue:** the lasting record of the design, decisions, thread links and PR link. Its stage label is the authoritative stage of a row.
- **bb plugin storage:** tracked threads that have no issue yet, current activity and a history of each row's moves.

### Tracking a thread

A **Track** button on a thread puts it in Talking. From there you can promote it to a new issue, attach it to an existing one or dismiss it. Untracked threads stay out of the Queue but remain in a searchable recent list. Helper threads follow their row.

### After you approve a design

- The plugin starts the build, then the review, and sends blocking findings back to the builder.
- Each review covers one commit that has not been pushed. Its findings are recorded on the issue.
- No PR is opened, and no commit pushed to one, until that commit has no blocking findings. A row reaches Your review when its PR is open.
- A second blocking review in a row goes to the Design thread, to see whether it comes from how the design reads. A third asks for you.
- Questions go to the Lead, which answers only what the design states plainly. The rest goes to the Design thread, whose clarification is written into the design, so later builds and reviews read it. You are asked when those threads cannot settle it.
- A stalled, failed or unavailable thread also flags the row.
- You set a usage threshold as a share of your subscription limit, so helpers and reviews count too. Past it, no new builds start. Running work finishes and can go over.
- A paused row says why and when it can resume.

### Setting an issue aside

**Set aside** pauses an open issue at any stage, with its sub-issues. It leaves the Queue for the Inbox and its working and waiting threads are stopped. Nothing else changes: threads, worktree, branches and pull requests stay.

- On GitHub it has the label `thruline:aside` and no stage label. A stage label added by hand wins. The plugin database records the stage it was in and the threads it stopped.
- While it is set aside, no thread is started and nothing is sent to its threads. Messages, review verdicts and pull request events wait.
- **Resume** is the only way back. A design not yet approved goes back to Talking or Ready and its stopped Design threads continue. Approved work goes to Ready, and nothing more is sent until you approve it again.
- Its priority stays, and no stall counts the pause.

### Abandoning an issue

**Abandon** ends an open issue with its sub-issues, after a confirmation. It sets the issue aside, closes its open `thruline/<number>` pull requests, closes its open sub-issues and then itself as not planned, and archives its threads as below.

- A step that fails leaves the issue set aside, and Abandon can be tried again.
- Other pull requests, completed sub-issues, unmerged branches and threads of a worktree with uncommitted changes are kept. Issues it blocks stay blocked.
- The closed issue keeps `thruline:aside`. Nothing is sent to threads that are left, and reopening it brings it back set aside.

### After an issue closes

- Ten minutes after an issue is seen closed as completed, its threads and its sub-issues' are archived, with their child threads, so bb removes the worktree. A sub-issue closed while its issue is open has the threads of its own worktree archived on their own, by the same rules. Other close reasons, and doing it at once, take the **Archive** button on the Done row.
- Pinned, working and waiting threads are left, as is every thread of a worktree with uncommitted changes until you confirm.
- Each closing is cleaned once. Reopening starts over.
- A local `thruline/<number>` branch is then deleted when its tip is in a merged pull request. Nothing on GitHub changes.

### Recovery

- On startup, the plugin compares its records with GitHub and bb, and repairs or flags any mismatch.
- A repeated event cannot start a second build, or a second review of the same commit.
- When GitHub or a provider limits requests, the plugin waits and retries. It finds new issue and PR changes by reading GitHub every 15 seconds into a local copy, which the list and the background check use. Actions and agent commands ask GitHub first. Unchanged answers do not count against the rate limit. Pull requests are looked up from the tracked items, by their `thruline/<id>` branch and closing references, and kept current by a bounded read of the recently updated ones; the repository's pull requests are never all listed.

Nothing merges without you.

## Build order

1. Feasibility check (done).
2. Queue and tracking: stages from GitHub labels, the Track button, promote and dismiss. Use it for a week.
3. Approve button, build thread and review thread, with the recovery rules tested against restarts and repeated events.
4. Usage threshold and stall flags.

Each tracked thread has a banner above its composer with a short summary of its row and the actions that fit its stage, such as Approve design or Open PR. A side panel tab shows the design, to read and approve.

## Open questions

- Where does local or staging QA happen? The draft assumes it is part of Your review.
- Is release a separate step after merge? The draft ends the row at merge.
- Should side discussions about an existing issue be saved back to it automatically, or only when you ask? Saving on request is recommended.
