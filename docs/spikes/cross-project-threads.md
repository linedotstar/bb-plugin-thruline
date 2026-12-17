# Spike: cross-project threads (#116, part of #113)

Findings only, no product code. Tried for real on 2026-12-17: this thread (project `bb-plugin-thruline`) spawned a probe thread in another bb project (`coffee-roast-tracker`, a different repo) with a worktree, a parent and a lifecycle owner.

Command used: `bb thread spawn --project <B> --parent-self --lifecycle-owner-thread $BB_THREAD_ID --new-environment worktree --prompt-file …`.

| Check | Result |
|---|---|
| `bb thread spawn --project B --parent-thread <thread in A>` | Works. The thread is created in B with `parentThreadId` set to the thread in A. |
| Own worktree in project B | Works. A worktree of B's repo, on its own branch `bb/<title>-<thread id>`, is created in about 2 s. |
| Parent notifications across projects | Works. `parentNotifications` is `auto`, and the parent in A received the "completed" message with the child's final response. |
| `--lifecycle-owner-thread` across projects | Accepted and recorded (`lifecycleOwnerThreadId`). Archiving the *owner* was not exercised (it would archive the Lead running this spike), so cascade across projects is untested. Thruline already archives each thread explicitly, so it should not rely on the cascade. |
| Archive of the thread from project A | Works (`bb thread archive <id>`). |
| Worktree cleanup from project A | Works with a change. Archiving a thread does **not** remove its worktree. `bb environment delete <env id>` does (teardown ran, worktree directory removed, status `destroyed`, about 20 s). The local branch `bb/…` in B's repo was still listed afterwards, so branch deletion must run in B's repo, as #113 already plans. Thruline's per-unit cleanup should call `environment delete` for the child's environment after archiving. |
| `callerRepo` (`server.ts`) in the other project | Resolves to the thread row's repo if the thread is tracked, else the repo of the thread's own project (from its git remote). For an untracked probe in B it resolved to B's repo (`bb thruline status 1` read B's #1). So a Build thread's repo is correct as long as Thruline records its row with the item's repo when it spawns it; a thread's project and its item's repo can then differ without problem. |
| `bb thruline submit\|question\|verdict` from a thread whose repo is not the Lead's | Works with a change. The commands resolve the issue in the *caller's* repo (`issueArgument`), and an issue it does not work on is refused (`This thread does not work on #1.`). That is correct for a Build thread whose row is in its own repo. The change needed is #117's global ids and slugs: the Lead, the Design thread and children in another repo must be addressed by global id, not by bare number in the caller's repo. |
| GitHub closing `X#123` from a PR in repo Y | Not checked. The approved design on #113 makes it moot: a child's PR closes only its own issue in its own repo. |

## Go / no-go

**Go.** Cross-project spawn, parenting, notifications and worktrees all work. Changes for later sub-issues:

1. #120: after archiving a unit's threads, also run `bb environment delete` for their environments (archive leaves the worktree), then delete the branch in the unit's repo.
2. #117/#119: register the Build thread's row with the child's repo at spawn time; address items by global id or slug from every thread.
3. #120: do not depend on `--lifecycle-owner-thread` cascading across projects until it is tried.
