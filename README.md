# Thruline

A bb plugin that takes work from a loose conversation to a reviewed pull request.
The design is in [docs/design.md](docs/design.md).

## What works today

- **Track** button in a thread's header. Tracked threads appear in Talking.
- A **Thruline** board with five lanes: Talking, Ready, Building, Your review, Done.
- Turn a tracked thread into a new issue, attach it to an open one, or dismiss it.
- Drag issue cards between lanes. Closing an issue moves it to Done.
- Each card says what is happening, such as waiting on you, working or checks failing.
- Chips link to the issue, the pull request that closes it and each thread, labelled by role
  (Design, Build, Review or Helper). You pick the role when attaching a thread; child threads are helpers.
- A searchable list of recent untracked threads.

- Design, build and review run as separate threads (below).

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
2. **Approve design** on a Ready card starts the Build thread and moves the card to Building.
   An attached Build thread is used instead of starting another.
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

A card's lane is its GitHub label (`thruline:talking`, `ready`, `building` or `review`).
The plugin database records which threads are tracked, which issue each one belongs to, and which
builds and reviews were already started, so a restart or a double click does not start them again.

## Not verified

Thread roles are covered by tests against a fake bb and a fake `gh`, and have not been run live:

- Starting worktree threads through `bb.sdk.threads.spawn`, and the Approve design button in the app.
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
