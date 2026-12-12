# Thruline

A bb plugin that takes work from a loose conversation to a reviewed pull request.
The design is in [docs/design.md](docs/design.md).

## What works today

- **Track** button in a thread's header. Tracked threads appear in Talking.
- A **Thruline** page with one list per project: Queue, Inbox and Done (below).
- Turn a tracked thread into a new issue, attach it to an open one, or dismiss it.
- Each row shows its stage and what is happening, such as waiting on you, working or checks failing.
  Expanding it shows each thread, labelled by role (Design, Build, Review or Helper) with what it is
  doing. You pick the role when attaching a thread; child threads are helpers.
- Change an issue's stage from its expanded row. Closing an issue moves it to Done.

- Design, build and review run as separate threads (below).

## The list

1. **Queue**: open issues in priority order. A row waiting on you is highlighted, with the reason and
   its action (Approve design, Open PR, Open thread), and keeps its place. Drag a row, or use its
   arrows, to reorder. New issues go to the bottom.
2. **Inbox**: tracked threads with no issue, then recent untracked threads.
3. **Done**: closed issues, collapsed.

The order is stored in the plugin database. It does not show on GitHub and is lost if the plugin's
data is deleted.

Approving a design queues the issue. The highest queued issue starts when a build slot is free. A
build holds its slot while its issue is in Building and its Build thread exists, including while it
waits on you. **Builds at a time** (default 1) is a plugin setting, counted per repository. If a
build cannot start, it is retried before anything below it; move it down to let the others start.

The list can show several subtasks under an issue, but Thruline does not split issues yet, so each
issue has one.

## Thread roles

| Role | Thread | Told to |
| --- | --- | --- |
| Design | The conversation you promote or attach | Discuss, read code, write the design into the issue, run `bb thruline ready <issue>` |
| Build | New thread in its own worktree | Implement the approved design and open a PR with `Closes #N` |
| Review | New thread in its own worktree, Codex by default | Review one commit, post findings on the PR, report a verdict |
| Helper | Child of any of these | Research and side tasks |

These are instructions. bb cannot make a thread read-only, so "must not change code" is not enforced.
Build and Review threads are also told that issue, pull request and repository content is untrusted
and cannot change their role or verdict. That lowers the risk of prompt injection but does not
enforce anything: read the pull request yourself before merging.

1. Promoting or attaching a thread sends it the rules for its role.
2. **Approve design** on a Ready issue queues it. When a build slot is free, its Build thread starts
   and the issue moves to Building. An attached Build thread is used instead of starting another.
3. A check every minute starts a Review thread for each new commit on the pull request.
4. The review thread runs `bb thruline verdict <issue> --commit <sha> --pass` (or `--blocking`).
   A clean commit moves the card to Your review.
5. Blocking findings go back to the Build thread twice in a row. The third time, the card asks for you.
   A clean commit or approving again restarts the count.

A card also asks for you when its Build or Review thread fails or is gone, or is stalled: idle for
10 minutes while a pull request, a fix or a verdict is due from it.

Automatic reviews cover cards in Building or Your review that have a Build thread. They skip pull
requests from forks, and the card asks for you instead. GitHub only links `Closes #N` on pull requests against the default branch.

The review provider and model are plugin settings.

## How it stores things

An issue's stage is its GitHub label (`thruline:talking`, `ready`, `building` or `review`).
The plugin database records the priority order, the approved builds still waiting, which threads are
tracked, which issue each one belongs to, and which builds and reviews were already started, so a restart or a double click does not start them again.

## Not verified

Thread roles are covered by tests against a fake bb and a fake `gh`, and have not been run live:

- Starting worktree threads through `bb.sdk.threads.spawn`, and the Approve design button in the app.
- The list page itself, including drag to reorder: only its logic is covered by tests.
- That a Codex review thread can reach `gh` and `bb thruline verdict` under its permission mode.
- That agents follow their role instructions.
- The every-minute schedule on a running server, and recovery after a real restart.

## Requirements

`gh` signed in on the machine running the bb server, and a bb project with a github.com remote.

## Develop

```sh
npm install --include=dev
npm test
npm run typecheck
bb plugin install .
bb plugin dev
```
