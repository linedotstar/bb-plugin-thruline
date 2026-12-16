# Contributing to Thruline

## Setup

You need Node 24, `git`, `gh` signed in, and bb 0.52 or later.

```sh
npm install --include=dev
npm test            # vitest
npm run lint        # eslint, no warnings allowed
npm run typecheck   # tsc --noEmit
bb plugin install . # install this checkout into your bb
bb plugin dev       # rebuild and reload on every change
```

`dist/` is generated and gitignored. bb builds it when the plugin is installed from GitHub, and
`bb plugin build .` builds it locally.

## Issues and pull requests

- Open an issue first for anything beyond a small fix, and describe the goal and why. Thruline's own
  flow is design first: the design in the issue is agreed before code is written.
- Work on a branch and open a pull request against `main` with `Closes #<issue>` in its description.
- Keep a pull request to one change. Add or update tests with it, and update [docs/](docs/) and the
  README when behaviour changes.

## CI

Every pull request runs lint, typecheck, test and a `bb plugin build`. A single `check` job requires all
four, and it is the required status check for `main`. Run the first three locally before you push.

## Releases

Maintainers only. A plugin is listed from a `vX.Y.Z` tag on a repository with the `bb-plugin` topic;
`bb plugin publish --check` verifies the listing first.
