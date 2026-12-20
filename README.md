# Thruline

Thruline takes work from a loose conversation to a reviewed pull request. It is a plugin for
[bb](https://getbb.app) that tracks your threads, turns them into GitHub issues, and drives each approved
issue through design, build, review and a pull request. Every commit is reviewed before it is pushed, and
you step in only to approve a design, clear a real blocker and review the pull request.

<!-- PLACEHOLDER: screenshots. Add docs/screenshots/queue-and-inbox.png and docs/screenshots/flow-graph.png (see docs/screenshots/README.md), then show them here. -->

## Requirements

- `gh` (the GitHub CLI) signed in on the machine that runs the bb server.
- `git` on that machine.
- A bb project whose repository has a github.com remote.
- Optional: the `read:project` scope on `gh`, to group issues by GitHub project.
- Optional: the Burn plugin, for cost and token figures.
- Optional: Jira Cloud, to follow Jira issues alongside GitHub ones.

## Install

Install from GitHub with bb 0.52 or later:

```sh
bb plugin install git:https://github.com/linedotstar/bb-plugin-thruline
```

bb builds the plugin on install, so there is nothing to compile yourself. To pin a release, add `@vX.Y.Z`
to the source. To work on Thruline from a checkout instead, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Quick start

1. **Track.** Press **Track** in the header of a thread you want to turn into work. It appears in
   Talking on the **Thruline** page, in the one global Queue. The Queue, Inbox and Done are grouped by GitHub project when an issue is in one.
2. **New issue.** Turn the tracked thread into a new GitHub issue, or attach it to an open one. Pick the
   thread's role when you attach it (Design, Build and so on).
3. **Approve the design.** A Design thread writes the design into the issue. Read it, answer any
   clarifying questions, then press **Approve design**.
4. **Reviewed PR.** A Lead thread drives the approved issue. A Build thread commits, a Review thread
   reviews each commit, and only a commit that passes is pushed and opened as a pull request. Reviews,
   failing checks and merge conflicts on the pull request go back to Build. Merging the pull request
   moves the issue to Done.

Each open row shows its flow of work under the title; click a step to open its thread, issue or pull
request.

## Documentation

- [Reference](docs/reference.md): the list, stats, setting aside and abandoning, cleaning up, GitHub
  projects, Jira, subtasks, sizes, questions, pull requests, thread roles, storage, and what is not yet
  verified live.
- [Design](docs/design.md): the goal, stages and how threads and state fit together.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, the issue and pull request flow, and CI.
Report security problems as described in [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
