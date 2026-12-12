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

Nothing starts agents yet. You move cards yourself.

## How it stores things

A card's lane is its GitHub label (`thruline:talking`, `ready`, `building` or `review`).
The plugin database only records which threads are tracked and which issue each one belongs to.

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
