# Thruline reference

The detailed behaviour of Thruline, section by section. For install and first use, see the [README](../README.md); for the design, see [design.md](design.md).

## Filing and attaching from a thread

So that the conversation that produced an issue stays on its row, a thread's agent can do both itself,
in the repository of the thread or else of its project:

- `bb thruline new --title "<title>" --body "<text>"` files an issue in Talking at the bottom of the
  queue and links the thread as its Design thread, tracking it first if needed. From a thread already
  linked to an issue, or a child of one, the new issue gets no stage or link and shows in the Inbox,
  and the thread stays as it was.
  `--source local|github|jira` chooses where the item lives: local (kept in Thruline, no ticket), GitHub
  or Jira. Without it the default decides, which **Sources** sets under **New items default to**
  (GitHub unless changed). A Jira item needs the Jira project for new issues, set in **Sources** too.
  **New issue** in the Inbox has the same choice.
- `bb thruline attach <issue>` links the thread as the Design thread of an existing issue, with the
  same checks as **Attach**. It refuses an issue in Building or Your review; use **Attach** there.

Both print the Design rules for the thread to follow. Every thread in a GitHub project that has no
linked issue, and was not started by a plugin or as a side chat, is told about these commands in its
instructions. bb applies them when an agent session starts or restarts, so a thread already running
does not know them until then; tell it to run `bb thruline attach <number>`. It is an instruction only:
an issue filed with `gh issue create` lands in the Inbox, where `attach` or **Attach** links it.

## The list

There is one list, for all your work: the repositories of every bb project in one Queue, with no bb project
dropdown and no repository filter (the GitHub project grouping and filter below remain). A row shows its id, title, flow and action, and not its repository (two issues of
different repositories with the same number are told apart by their titles). Each issue still belongs to
one repository, and its threads, branch and worktree go there. An issue that is a sub-issue shows only
under its parent.

1. **Queue**: open issues in priority order, across repositories. A row waiting on you is highlighted and keeps its place,
   with its action (Approve design, Open PR, Open thread) to the right of the graph of the issue or
   sub-issue it concerns. Text under the button says what the graph cannot, such as why a thread failed.
   A Ready design that is not approved always offers **Approve design**. Drag a row, or use its arrows,
   to reorder. New issues go to the bottom.
2. **Inbox**: tracked threads with no issue, issues you set aside (below), open issues with no stage (below),
   then recent untracked threads.
3. **Done**: closed issues, collapsed. A row with threads left to archive has an **Archive** button (below).

The order is stored in the plugin database. It does not show on GitHub and is lost if the plugin's
data is deleted.

Approving a design starts the work at once, however many issues are already running. The order of the
list does not decide what starts. An issue with a GitHub "blocked by" link waits, showing
"Waits on #N", until every blocker is closed as completed; links that cannot be read count as
blocking.

A blocked row, or subtask row, says "Blocked by #N" beside its title, approved or not. Hovering or
focusing a number highlights that issue's row and clicking it scrolls there; a blocker with no row
here, or in another repository, opens on GitHub. A start that fails shows why on its row and is retried on the next check, without holding
back other issues.

With the [Burn](https://github.com/kalindudc/burn) plugin running, a row in Queue or Done shows what the
issue has cost, as `$4.82`, or `~$4.82` when any of it is a list-price estimate; its tooltip splits that
between Lead, Design, Build and Review. It counts the threads linked to the issue and its current
sub-issues, with all their descendants. A deleted thread's cost leaves the total, and Burn reports on a
best-effort basis, so this is not a bill. Without Burn, or with nothing spent, no cost is shown.

## Stats

**List | Stats** in the Thruline panel switches to the figures for all the work, over 7 days,
30 days (the default) or all time. Totals also show the window of the same length before, except for all.
They are read from GitHub only while the page is open, on opening it, changing the window and **Refresh**.

They cover the issues in the Queue closed as completed in the window, by close date; those closed as not
planned or duplicate are only counted, as abandoned. The newest 500 closed issues are read, and the page
says when there are more.

- **Velocity**: issues completed, pull requests merged (each once, by merge date, any that closes a
  sub-issue, or an issue without sub-issues, of an issue in the Queue, completed or not) and points (S=1, M=2, L=4) per day, or per week for all, and the median cycle time.
  Unsized work adds no points.
- **Where the time goes**: the share and median of Talking, waiting for approval, Blocked, Building and Your
  review, overall and per size, from when GitHub says each stage label was added and removed. Cycle time
  runs from the first `thruline:` label to the last close, nights included. Ready counts as waiting for
  approval until you approved and as Blocked after; an issue with no approval recorded is all waiting. A
  split issue stays in Building until it closes, so the review of its pull requests counts there.
- **Rework**: over the units of those issues (each sub-issue built here, or an issue without sub-issues),
  the share whose first reviewed commit passed and the median review rounds, overall and per size; over their
  merged pull requests, the share that had a merge conflict or failed checks, and the comments sent to Build
  threads per pull request. A round is a review verdict, repeated ones on the same commit included. Units
  with no recorded review are left out of the review figures and counted. Conflicts and failed checks are
  those Thruline noticed once the pull request was at a commit that passed review.
- **Interruptions**: the times Thruline needed you outside approval and review: count and total time per
  cause, interruptions per completed issue and the share of issues with none, those of sub-issues included.
  The page says since when they are recorded; issues completed before are left out. One shorter than a minute
  can be missed.
- **Cost**, with [Burn](https://github.com/kalindudc/burn) only: the median cost per completed issue and per
  unit of each size, the cost per point of the issues with every unit sized, the split by role, and per role
  the input, output, cache read and cache write tokens, the cache hit rate (cache read over input, cache read
  and cache write) and the model with the most cost. Velocity then also shows the cost of what was completed,
  on the day it was completed, not the day it was spent. It loads after the rest of the page. Threads are
  counted with all their descendants, and the page says how many had no token figures. A deleted thread's
  cost and tokens are gone, and Burn reports on a best-effort basis. Work Burn reports as free shows as
  `$0.00`, unlike work it has no figure for. Without Burn, or with no thread of a completed issue to ask it
  about, none of this is shown.
- **Issues**: a sortable table with each one's size or points, completion date, cycle time, time waiting on
  you (waiting for approval and in Your review), review rounds, interruptions, lines added and removed by
  its merged pull requests, cost and cost per point.

Above the figures, up to three **callouts** name what to look at, by these rules in this order: waiting for
approval and Your review is over 40% of cycle time; under 60% of units passed their first review; a unit took
3 or more review rounds; an issue cost over twice the median per point; a role's cache hit rate is under 50%;
over 25% of pull requests had a merge conflict; the most common interruption, when there were 3 or more. A
share or median needs at least 5 units behind it.

A median of fewer than 5 issues or units is not shown. What cannot be told shows as "—", never as zero.

## Setting an issue aside

**Set aside** on a Queue row or thread banner pauses an open issue at any stage, with all its sub-issues. It
moves to the Inbox, and every working or waiting thread of it is stopped, helpers and pinned ones included. A
thread that could not be stopped is named; the issue is set aside anyway. Nothing else changes: threads,
worktree (uncommitted changes included), branches and pull requests stay. On GitHub the issue has the label
`thruline:aside` instead of a stage label. A stage label added by hand wins.

While it is set aside no thread is started and Thruline sends its threads nothing. Messages it had queued on
them are taken back and held. A review verdict is recorded but neither posted nor acted on, and pull request
events wait. Agent commands that would start or message threads answer "#N is set aside"; a Design thread may
still write a clarification into the design. **Design**, **Ready as is**, **Attach** and `bb thruline attach`
refuse it. Merging its pull request or closing it on GitHub works as usual. You can still talk to its
threads, and Thruline does not stop them again.

**Resume**, in the Inbox or on a thread's banner, puts it back:

- From Talking or Ready, to the same stage, and its stopped Design threads are told to continue. A waiting
  approval is dropped, so approve again. An issue labelled by hand goes to Talking.
- From Building or Your review, to Ready. Nothing is sent until you press **Approve design**, which tells the
  Lead again, has the Design threads continue and unfinished reviews finish. Build threads carry on when the
  Lead starts them.

It keeps its place in the Queue, and nothing shows as stalled because of the pause.

## Abandoning an issue

**Abandon** on a Queue row, on a set-aside issue in the Inbox or on a thread's banner ends an open issue with all
its sub-issues. A dialog says what will happen first. Then the issue is set aside, which stops its work; the
open pull requests from this repository's `thruline/<number>` branches, of the issue and its sub-issues, are
closed with a comment, and other pull requests are left alone; its open sub-issues in this repository, then the
issue, are closed as **not planned**; and its threads are archived as below. Completed sub-issues and merged
pull requests are untouched. No branch is deleted beyond the merged ones cleanup deletes, and the threads of a
worktree with uncommitted changes stay until you confirm on the Done row. Issues "blocked by" it stay blocked.

If a step fails, the issue stays set aside in the Inbox and you can press **Abandon** again. The closed issue
keeps `thruline:aside`, so reopening it brings it back set aside and nothing starts by itself.

## Cleaning up closed issues

Ten minutes after the every-minute check first sees an issue closed as **completed**, Thruline archives
its threads, so that bb removes their worktree (5 minutes after its last thread is archived). That is
every thread linked to the issue or one of its sub-issues, whatever its role, and their child threads,
children first. A sub-issue closed while its issue is open has its own worktree cleaned the same way, by itself: ten
minutes after it is seen closed as completed, the threads in that worktree and their children are archived, with the same
rules as below. Its Design thread is in the issue's worktree and its branch is deleted with the issue's, so both wait for
the issue. A sub-issue's worktree with uncommitted changes stays until you confirm on the issue's Done row.
Issues that were closed before this existed are cleaned too.

Left unarchived:

- pinned threads, and child threads linked to another issue, with their own children;
- threads that are working or waiting on you, which are tried again on a later check;
- every thread of a worktree with uncommitted changes, or one that cannot be checked, such as a
  worktree on another machine. Removing a worktree cannot be undone. The project checkout, which bb
  never removes, is not checked.

Each closing is cleaned once: a thread you unarchive stays. Reopening the issue forgets that, and
nothing is unarchived.

**Archive** on a Done row does the same at once, also for an issue closed as not planned or as a
duplicate, and also after an earlier cleanup. It says how many working or waiting threads it left, and
asks with **Archive anyway** before archiving the threads of a worktree with uncommitted changes. A row
says why something is left. An issue closed as not planned is listed in Done, labelled "Not planned",
while there is something to archive. A Done row's flow still opens its archived threads.

Once the threads are done, `thruline/<issue>` and each `thruline/<sub-issue>` are deleted
(`git branch -D`) from the project's checkout on this machine, when its origin is the repository and
the branch's tip is in a merged pull request. Any other branch stays. One still checked out, or a
passing failure of GitHub, is tried again. Nothing on GitHub changes: remote branches follow the
repository's settings.

## From an issue's threads

Every thread linked to an issue, its helpers included, has a banner above the composer. It says where
the issue stands, such as "Building · 1 of 3 merged · review running on #44", with a button to that
thread. A highlighted edge means it is waiting on you, with the list's reasons and actions, such as
**Approve design** or **Open PR**. A tracked thread with no issue gets **New issue**, **Attach** and
**Dismiss**. Other threads show nothing, and neither do archived ones or those whose environment is gone.

**View design** opens a tab in the side panel with the issue's description and subtasks, read from
GitHub when the tab loads them (**Reread** reads them again). It stays available after approval.

- **Approve design** does what it does on the list, unless the description or the subtasks have changed
  since the tab read them; then it asks you to reread first. The buttons on the banner and the list make
  no such check.
- **Request changes** puts the cursor in the Design thread's composer, opening that thread if needed. It
  is disabled when the issue has no Design thread.

## GitHub projects

When an issue is in a GitHub project, the page groups it by project, in name order, with "No parent" last.
Groups nest to any depth when a tracker gives an issue more than one level of parents. The Queue, the
Inbox (its set-aside, importable, no-project and needs-repo issues) and Done are each grouped, and each
remembers which of its groups are collapsed. Threads in the Inbox that have no issue yet are listed above
its groups. A group's heading counts its issues, those waiting on you and those blocked, and collapses it;
a collapsed group keeps its rows, and its counts take in the groups inside it. An issue in several projects
is in each of their groups, marked "also in <project>" in the Queue; the Queue's own counts take it once.
Subtasks stay under their issue. An issue with sub-issues has a toggle (Done rows start folded, the others
open) that hides its sub-issue list and graphs; its title, stage, progress count, blocked badge and actions
stay, and so does any sub-issue that is blocked or waiting on you. Each choice is remembered per board, next
to the collapsed groups, and dropped once its issue is gone. Jumping to an issue unfolds it. Priority is one order for the whole Queue: dragging and the arrows move an
issue within its group. **GitHub project** shows one project, or the issues in none, across all your
repositories, in every section. Untick **Group** for plain lists.
Both choices are remembered. Closed projects are not shown. Projects are read for the open issues and for the
recently closed ones that Done lists.

Reading projects needs the `read:project` scope:

```sh
gh auth refresh -s read:project
```

Without it, or when the read fails, the page is not grouped and says why. Projects are read
with GraphQL every five minutes at most, so a change on GitHub can take that long; **Refresh** reads
them at once.

## Sources

A source is a saved query for the signed-in person, and each item it finds carries its own repository and
tracker. **⚙ Sources** lists them:

- **GitHub**: the issues assigned to the `gh` user in any repository, open and closed.
- **Jira**: `assignee = currentUser() AND statusCategory != Done`, with the extra JQL, and the finished
  ones assigned to you for Done.
- Issues Thruline already works on are always read by key, assigned or not.

The old settings **GitHub issues to read** and **Jira issues to read** are gone: a source has no "all".
Their stored values are ignored. A GitHub issue's repository is its own. A Jira issue has none until it
is designed (its Design thread's project), or until you pick one from **choose repo** in the Inbox
(`bb thruline` also gives an issue the repository of the thread that created it). Which bb project a
repository belongs to comes from the project's remote; nothing is set. An assigned GitHub issue in a
repository with no bb project is listed in the Inbox as "No bb project for acme/billing" and cannot be
built; add the project, then **Refresh**. A source that cannot be read says so while the other still shows.
New items default to a tracker and repository, set here; **New items default to** a repository of "the
thread's project" uses the project of the thread that files it.

## Jira

Thruline can read the Jira Cloud issues assigned to you alongside the GitHub ones, in the one Queue.
Branches, pull requests and reviews stay on GitHub. Threads read and change a Jira issue with
`bb thruline issue show|edit|create|split`, which use the stored token, so `gh` and the token stay out
of their reach.

Fill in the Thruline plugin settings **Jira site URL** (`https://acme.atlassian.net`), **Jira email**
and **Jira API token** (an Atlassian API token, kept apart from the database and never given to threads).

Use the least privilege that works: create a scoped API token with only `read:jira-work` and
`write:jira-work` (every call Thruline makes needs just those two), and use an account that sees only
the projects Thruline works in. Atlassian accepts a scoped token only at its gateway, so also set
**Jira cloud ID** (the `cloudId` at `https://acme.atlassian.net/_edge/tenant_info`); requests then go to
`https://api.atlassian.com/ex/jira/<cloudId>`. With the cloud ID empty they go to the site URL, which
an unscoped token needs; that keeps working but is not least privilege.
Jira is a source, not a setting of a repository: there is no per-repository tracker or project key. Open
**⚙ Sources** on the list page to turn Jira on (it is on once the site, email and token are set), to add
**Extra JQL**, an optional condition ANDed into what is read, such as `sprint in openSprints()` (leave out
`ORDER BY`), and to choose the **Jira project for new issues**; **Verify** checks that the site, account
and that project work. The extra JQL starts as the old **Jira extra JQL** setting, which is used once.

Stages, size and set-aside are labels on the Jira issue (`thruline:*`, `size:*`), as on GitHub. Done is
the status category Done; a resolution of Won't Do, Won't Fix or Declined counts as not planned and
Duplicate as a duplicate. Sub-tasks are the sub-issues, and an issue link of type Blocks is "blocked by"
(unlike GitHub, a blocker closed as not planned counts as released, since the link carries no resolution).
Thruline's writes are label changes and a transition to a Done status. Descriptions are written in
Jira's document format, converted from markdown, and read back from the markdown Thruline kept unless
someone has edited the description in Jira since. Closing needs a transition to a Done status that needs
no other fields: a project whose Done screen asks for more has to be closed in Jira, and closing as not
planned needs a transition that can set a Won't Do resolution. Jira has no change tags, so the 15
second check searches for the issues updated in the last minutes and reads everything again every ten
minutes; a rate limit makes it wait as Jira asks.

Jira has no closing keyword, so a pull request names its issue three ways: the branch `thruline/PROJ-12`,
a title that starts with the key, and a `Resolves PROJ-12` line in the description, which is the one
Thruline reads. When such a pull request merges, Thruline moves the issue to a Done status itself, for
issues it built. If Jira offers no such transition, the row says "Merged, but not closed" with the
reason and is not retried until a new pull request merges; closing the issue in Jira clears it. Set aside
and Abandon work as on GitHub: Set aside swaps the stage label for `thruline:aside`, and Abandon closes
the branches' pull requests and moves the issue to Done with a Won't Do resolution.

## Issues written outside Thruline

The Inbox lists open issues that have no stage, with their author and age. Sub-issues of an issue that
is in Thruline are not listed. Nothing is imported or started until you press a button:

- **Design** adds the issue to the Queue as Talking and starts a Design thread. It reads the issue and
  its comments, asks you what is unclear and writes the design under the author's original text.
- **Ready as is** adds it as Ready, for you to approve, when the issue already says enough.
- **Dismiss** hides it from the Inbox. Nothing changes on GitHub, and it can still be attached to a
  tracked thread. There is no undo.

## Subtasks

An issue that needs more than one pull request is split into GitHub sub-issues. Thruline reads the
list, its order and its "blocked by" links from GitHub and keeps no copy. Sub-issues show as rows
under their issue once its design is approved, never as issues of their own.

- Approving an issue approves the sub-issues it has then. One added later has its own Approve button.
- Independent subtasks are built at the same time, each in its own worktree. A subtask can start when it is
  approved and not blocked by an open issue, a sibling still under way included, and the Lead starts them in
  GitHub's order up to the **Subtasks built at once** plugin setting (default 2; bb's own concurrency limit
  still applies). Subtasks chained with "blocked by" run in order, so a subtask that must wait for another,
  for instance because both change the same files, needs a "blocked by" link, which the Design thread can add.
  Setting the limit to 1 works them one at a time. A subtask starts after its blocker is closed, normally by
  merging its pull request. Pull requests that conflict are handled like any pull request that falls behind
  the default branch; Thruline does not try to predict them.
- A subtask's status comes from its threads and pull request. Sub-issues get no stage labels, and
  their issue stays in Building until it is closed.
- Thruline closes the issue once every sub-issue is completed. One closed as not planned keeps the
  issue open and is flagged; remove it from the issue.
- An issue with no sub-issues is built as one pull request, which closes it.

## Sizes

Each pull request's worth of work, a sub-issue or an issue without any, has a size, set before the work
starts so that time, cost and rounds can be compared like with like. A split issue has none of its own.

| Size | Label | Meaning |
| --- | --- | --- |
| S | `size:S` | One small, local change with an obvious approach |
| M | `size:M` | A feature or fix across a few files, with some decisions already made in the design |
| L | `size:L` | Cuts across modules, adds storage or has real unknowns. Anything larger should be split |

- The issue's Design thread sets it with `bb thruline size <number> <S|M|L>`, for the issue or a sub-issue,
  which replaces any size label. For an issue without sub-issues, `bb thruline ready <number> --size <S|M|L>`
  does too. Subtask Design threads do not resize.
- `ready` from the Design thread is refused while a unit has no size. A Design thread started before sizes
  existed is told how to set them then.
- A Ready row, a subtask row and the design tab show the size, or "Unsized", and you can set or change it
  there until the unit is approved. Approval never needs one, so **Ready as is** and sub-issues added later
  still work. Changing a size does not make the design you read out of date.
- A size is judged from the design, and never changed to fit what the work turned out to cost. Closed
  issues are not sized afterwards.

## Questions and clarifications

Build threads and subtask Design threads ask the Lead with `bb thruline question` before anything is
put to you.

- The Lead answers with `bb thruline answer` only what the approved design states plainly. What takes
  interpreting goes to the issue's Design thread with `bb thruline consult <number> "<question>"`. Which
  of the two it is, is an instruction to the Lead and is not enforced. `bb thruline escalate` is for
  questions that are not about the design.
- With no live Design thread, Thruline starts one in the issue's worktree, with the Lead's provider and
  model.
- The Design thread answers with `bb thruline answer <number> "<clarification>"`. The plugin adds it,
  with the date and the question, under `## Clarifications` in the description of the sub-issue (or the
  issue), and leaves the rest as it was. `--parent` writes it on the issue when it affects other
  subtasks. It is then sent to the threads that asked, and the Lead is told. If the write fails, nothing
  is sent and the question stays open. No new approval is needed.
- When it cannot settle it, such as when the answer would change what was approved, it runs
  `bb thruline escalate`, asks you in its own thread and records what you agree with `answer`.
- On the second blocking review in a row, the Build thread is told to wait and the Design thread gets
  both reviews' findings. It runs `bb thruline stands <number>` (the design is clear: fix them), or
  clarifies the design as above, which restarts the count. This happens once, until a commit passes or
  the design is approved again. It works for a row with no Lead too.
- A clarification can show that a blocked commit was right. Submitting that commit again then clears its
  verdict and has the same Review thread read the design and report again, as a second comment. If that
  thread is gone, a new commit (an empty one will do) is needed. Otherwise a commit is reviewed once.

While the Design thread has a question or a check, the row says it is waiting on Design and does not ask
you. It does when that thread asks you, or is gone, failed, or has sat idle for 10 minutes. The row
opens the thread that is asking.

## What happens on a pull request

Merge conflicts, failed checks, reviews and comments are sent to the pull request's Build thread, which
fixes them through the same review as any other change. It never merges, approves, dismisses a review or
resolves a conversation. The row and its PR step show a conflict while there is one.

- A conflict is sent when GitHub reports it. Failed checks are sent once every check on the commit has
  finished, listing all that failed. Each is sent once per commit, across restarts too.
- Reviews that request changes or have text, inline comments and conversation comments are each sent
  once, together, when no new one has arrived for 60 seconds. Resolved conversations are skipped, edits
  are not sent again and an approval with no text sends nothing.
- Only people with write access to the repository are listened to, and the bots named in the
  **Review bots** setting (logins, separated by commas; empty by default). If someone's permission cannot
  be read, their comment waits.
- Comments are quoted to the thread. Those from people are requests and those from bots are suggestions
  to judge, both only within the pull request and the approved design. A change to the design goes to the Lead.
- The thread answers with `bb thruline reply <issue> --to <id> --text "<text>"`. The plugin posts it, in
  the same conversation for an inline comment, with a hidden marker, under your account. Its own replies
  are not sent back.
- The thread is told to merge the default branch for a conflict, never to rebase or force-push, and to
  read the failing logs as untrusted data. If a failure is not the change's doing, it says so and pushes
  nothing.
- Nothing is sent unless the row (or the subtask's issue) is in Building or Your review and the pull
  request is open, not from a fork, at a commit that passed review, with no newer commit submitted.
  Until then it is held, not dropped.
- A Build thread that was deleted or archived is replaced, in its unit's worktree.

While Thruline deals with them the row does not ask you about failing checks or requested changes. It
does when:

- checks fail on a third commit in a row (nothing more is sent until you approve again or the checks pass);
- bots comment again after two rounds with no person's comment between (nothing more is sent until you
  approve again or a person comments; passing checks do not lift this, or a bot and the Build thread
  could go on without end);
- the Build thread is gone, failed, or has sat idle for 10 minutes with a conflict or failure still
  there, or with a comment neither answered nor followed by a new commit.

REST cannot say what a pull request's checks, reviews and mergeability are, so those and its comments are
read with GraphQL, up to 20 pull requests to a query. A query costs points of GitHub's 5,000 an hour even
when nothing has changed (1 for one pull request, 7 for 20 with their comments), so a pull request is read
again only when:

- its head or last update changed, which pushes, comments and reviews do;
- the default branch moved;
- its checks are running or GitHub has not yet worked out whether it is mergeable;
- 5 minutes have passed, which catches rerun checks and anything the above misses;
- you press Refresh, or the plugin has just started.

Otherwise what was read before is kept.

## Thread roles

| Role | Thread | Told to |
| --- | --- | --- |
| Design | The conversation you promote or attach | Discuss, read code, write the design into the issue, split it into sub-issues, run `bb thruline ready <issue>`, check subtask designs, clarify the design later |
| Lead | New thread, one per issue | Start subtasks, answer what the design states plainly and pass other questions on, write no code |
| Subtask design | New thread, when the Lead asks | Write the detailed design into the sub-issue, run `bb thruline ready <sub-issue>` |
| Build | New thread, one per pull request | Implement the approved design, submit each commit for review, then push it and open a PR with `Closes #N` |
| Review | New thread, Codex by default | Review one commit before it is pushed and report a verdict with findings |
| Helper | Child of any of these | Research and side tasks |

Each unit of work has one worktree: an issue without sub-issues, or each subtask. The issue's own worktree
holds its Design and Lead threads, and the Design threads of its subtasks. The first Build thread Thruline
starts for a subtask creates the subtask's worktree, its Review threads reuse it, and if it has been removed
the next thread creates a new one. Only Build changes files in a worktree, each pull request on its own
`thruline/<number>` branch from the default branch. Review reads the commit with `git diff` and `git show`, and uses a temporary worktree to run code.
A thread you attach by hand keeps its own environment, which Thruline never takes over.

These are instructions. bb cannot make a thread read-only, so "must not change code" is not enforced.
Design, Build and Review threads are also told that issue, pull request and repository content is untrusted
and cannot change their role or verdict. That lowers the risk of prompt injection but does not
enforce anything: read the pull request yourself before merging.

1. Promoting or attaching a thread sends it the rules for its role.
2. **Approve design** on a Ready issue starts its Lead and moves it to Building. A blocked issue
   stays in Ready and starts on a later check, once it is unblocked.
3. The Lead runs `bb thruline start <number>` to have the plugin start a Build thread, or
   `start <number> --design` for a subtask that needs more detail. An attached Build thread is used
   instead of starting another. Repeating a request starts nothing twice.
4. The issue's Design thread checks a subtask design with `bb thruline check <number>`: `--pass`
   starts the build, `--revise` sends it back and `--changes-design` asks you. You are also asked if
   the check cannot happen.
5. The Build thread commits and runs `bb thruline submit <number> --commit <sha>`, without pushing. A
   Review thread starts for that commit and reads it from the shared repository.
6. The review thread runs `bb thruline verdict <number> --commit <sha> --pass` (or `--blocking`) with
   `--findings "<text>"`. The plugin posts the findings as a comment on the issue or sub-issue.
7. Blocking findings go back to the Build thread. A second blocking review in a row goes to the Design
   thread first (below). A third asks for you. A clean commit or approving again restarts the count.
8. After a pass, the plugin tells the Build thread to push exactly that commit and open the pull request,
   with `Closes #N` and a summary of the review in its description. An issue without sub-issues moves
   to Your review once its pull request has that commit. Later changes go through steps 5 to 8 again;
   the row is back in Building meanwhile. A verdict for a commit that has been replaced asks for no push.

The plugin messages the Lead only when there is something for it to decide: a subtask that can start or a
question.

A row also asks for you when its Lead, Design, Build or Review thread fails or is gone, or is
stalled: idle for 10 minutes while something is due from it. Waiting for the Lead's or the Design
thread's answer is not stalling.

GitHub is read every 15 seconds into a local copy, which the list and the background check use;
unchanged answers do not count against the rate limit. Pull requests are looked up from the tracked
items (by their `thruline/<id>` branch and closing references) and kept current from the repository's
recently updated ones, never by listing them all. Actions and agent commands ask GitHub first,
and Refresh reads it again. When GitHub cannot be read, the list shows the last copy and its age.

The plugin cannot stop a push; it only tells the Build thread not to. A background check looks at
each pull request when GitHub changes and every minute, and the row asks for you when its latest commit did not pass review, or when it
comes from a fork. A passed commit that is not pushed is flagged once the Build thread has been idle
for 10 minutes; submitting it again repeats the push instructions. GitHub only links `Closes #N` on
pull requests against the default branch.

Providers and models for Build, Review and Lead threads, and how many subtasks are built at once, are plugin settings; the Design threads
Thruline starts use the Lead's.

## How it stores things

Code that knows how issues are stored in GitHub is all in `lib/tracker.ts`, behind the `Tracker` interface;
`lib/dialect.ts` holds the matching words (ID format and display, the commands threads are told to use,
closing keywords), and `trackerFor(repo)` is one tracker over both: an issue goes to the tracker its ID belongs to (a number is
GitHub's, `PROJ-12` is Jira's). Pull requests, checks, reviews and
comments are in `lib/codehost.ts`. Elsewhere an issue ID is just text.

An issue's stage is its GitHub label (`thruline:talking`, `ready`, `building` or `review`; `thruline:aside`
while set aside), a unit's size is its `size:S`, `size:M` or `size:L` label, and its subtasks are its GitHub
sub-issues. Sub-issue rows show only in Building, Your
review and Done.
Every item has a global identity: `owner/repo#123` for GitHub, `PROJ-123` for Jira, `local-<n>` for local
items, and a stored, unique slug (`owner-repo-123`, lower case, with a short hash appended on a clash) for
branch names, CLI arguments and file names. The slug is never parsed back. `bb thruline` commands take the
display id, the slug or, as before, the bare number of the calling thread's repository. The plugin database
also keeps, per item, its tracker's issue type, a cache of its tracker's parent link and its place among
siblings. Snapshots of what the trackers say are kept per repository for now (`github:<repo>`), filled from the account-wide reads of the sources.
The plugin database records the priority order, the approved issues not yet started, which threads are
tracked, which issues you dismissed, the stage a set-aside issue was in and the threads stopped then, which issue each one belongs to, each issue's and subtask's worktree, which sub-issues were approved, open
questions, what is with a Design thread and unsent messages, what was sent about each pull request and answered, each Build thread's submitted commit and each review's findings, and which threads were already started, so a restart or a double click
does not start them again. For closed issues it records when each closing was seen and cleaned up, why
something is left, which branches stay, and the threads that were archived.

For statistics that GitHub cannot give later, it also records when you approved each issue or subtask,
how many blocking reviews were cleared to be done again, and each stretch of time a unit of work in
Building or Your review needed you outside those two: a question (or a thread asking you something), a
stall, a failed or missing thread, a review or check loop, or anything else its row said. The
every-minute check records these, so shorter ones can be missed, and history starts when this version
is installed.

## Not verified

Thread roles are covered by tests against a fake bb and a fake `gh`, and have not been run live:

- Starting worktree threads through `bb.sdk.threads.spawn`, reusing an issue's worktree, and the Approve
  buttons in the app.
- Importing an issue on a live repository, and the REST reads of sub-issue parents and authors.
- Consulting a Design thread, writing clarifications into a live issue and reviewing a commit again.
- Sub-issues on a live repository. The GraphQL queries were run against GitHub on an issue without any.
- The list page itself, including drag to reorder and project groups: only its logic is covered by tests.
- The banner and the design tab in bb: what they say and the server calls are covered by tests, the
  components have not been rendered. Nor has moving the cursor to another thread's composer.
- Reading the projects of a live issue: the query was run against GitHub with a token without
  `read:project`.
- That a Codex review thread can reach `gh` and `bb thruline verdict` under its permission mode.
- That agents follow their role instructions.
- The submit, review, push and pull request sequence on a live repository, including multi-line `--findings`.
- Sending conflicts, failed checks, reviews and comments on a live pull request, and posting replies. The
  cost of the query was measured on GitHub, on a pull request without checks.
- The every-minute schedule on a running server, and recovery after a real restart.
- The stats page: its figures are covered by tests against a fake `gh`, the page has not been rendered, and
  the reads of issue events and pull requests have not been run through the plugin on a live repository.
- Cleaning up on a live bb: archiving through `bb.sdk.threads.archive`, bb removing the worktree,
  that the primary host is the machine the plugin's `git` runs on, deleting a real merged branch, and
  the **Archive** buttons in the app.
- Costs and tokens against a live Burn, and the cost chip in the app.
- Setting aside on a live bb: stopping threads, taking back queued messages and resuming. How bb holds
  queued messages after a stop was read in its code, not observed.
- Abandoning on a live repository and bb: closing pull requests and issues, and the confirmation dialog in
  the app.
