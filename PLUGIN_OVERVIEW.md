## What it does

Thruline takes work from a loose conversation to a reviewed pull request. Track a thread, turn it into a GitHub issue, and Thruline starts Design, Lead, Build and Review threads for it. Every commit is reviewed before it is pushed, so no pull request opens, and none gets a new commit, until it passes.

## What you do

You approve the design, clear real blockers and review the pull request. Reviews, failing checks and merge conflicts on a pull request go back to its Build thread. One priority list across all your projects shows each issue's flow of work, and a stats page shows velocity and where the time goes.

## Requirements

- The GitHub CLI, `gh`, signed in on the machine that runs the bb server.
- `git` on that machine.
- A bb project with a github.com remote.
- Optional: the Burn plugin for cost and token figures, and Jira Cloud to follow Jira issues.

## Learn more

Install steps, a quick start and the full reference are in the README at https://github.com/linedotstar/bb-plugin-thruline#readme.
