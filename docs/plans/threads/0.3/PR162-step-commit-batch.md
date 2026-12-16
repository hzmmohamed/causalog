# PR162: A step commits in one or two round trips

**PR title:** `perf(projector): a step commits in one or two round trips (E02)`  
**Branch:** `pr/162-step-commit-batch`  
**Issue:** [#227](https://github.com/hzmmohamed/causalog/issues/227)  
**Todos:** E02  
**Depends on:** [PR150](PR150-drain-reports.md), [PR158](PR158-projector-runtime.md)  
**Wave:** 3 · **Size:** M (1 d)  
**Unblocks:** [PR168](PR168-projection-packages.md)

This file is a complete brief for one pull request of milestone 0.3 (materialisation and serverless) of causalog. It assumes nothing but the repository and the issue.

## Goal

A projector step stops paying one network round trip per statement: the rendered statements of a segment go as one `sql.batch`, and, if that measures well, the whole commit as one batch.

## Context: what exists today

Checked against `origin/main` at `497e84bd` (2026-12-16).

- `projector/Emit.ts` (193 lines since T38's split; the statements render in `projector/statements/`), `projector/Runtime.ts` (`inTransaction`, `checkpointWrite`, `commit`), `projector/Checkpoint.ts`, `RelationalProjector.ts` (`makeSchemaSql`).
- T38 is done (#167); T39 (PR158) reshapes `Runtime.ts`, hence the ordering.

### Builds on

- **PR150** (T15): A declared projector's step classifies a handler failure exactly as the tenure does (skip and record, poison, or fail), and the drain says what happened.
- **PR158** (T39): The projector runtime has one of each mechanism (one `readRangeOf(store)`, one idle advance, one lock-key expression), steps and the drain are bounded at `safeFrontier ?? head`, a failing subscription ends the projector with its error, and every option is a value.

## Todos covered

### E02

- **Issue:** [#227](https://github.com/hzmmohamed/causalog/issues/227); its snapshot of the plan entry is not kept up to date.
- **Plan entry:** `docs/plans/2026-12-11-rebuild-plan.md`, "#### E02." under Milestone 0.3: dependencies, size, review notes and amendments. It wins over the issue and the detail.
- **Detail:** [`2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md), section E02: files and scope.

## Decisions that bind it

- No open or recommended decision gates this PR.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md`.

## Scope

**In:**

- The body's steps (1)–(4): a segment as one `sql.batch`; step two (the whole commit as one batch outside `withTransaction`, the checkpoint statement raising on a lease-epoch mismatch) only if step one measures well; `makeSchemaSql` with `sql.batch([setLocal, statement])`; a failing batch re-run statement by statement to find the poison event.
- The plan's Alchemy amendment: record round trips per step through Hyperdrive and through RDS Proxy as well as a direct connection, where reachable without credentials (otherwise say which were not measured).

**Out (other PRs or later milestones; do not start them):**

- The store's `append`; the measured-checkpoint read from the event store.

## Files likely touched

`packages/causalog/src/projector/{Emit,Runtime,Checkpoint}.ts`, `RelationalProjector.ts`, a case in `src/test/projector/` (`Emit.pg.test.ts` or a runtime test). The README's "Files likely touched" says which other 0.3 PRs share them.

## Risks and defaults

- A batch skips the prepared-statement cache: record `FeedLoad.pg.test.ts` (`FEED_LOAD=1`) before and after.
- A failing statement must still yield `ProjectorPoisonError` with the right sequence number and tag.

## Done when

No criteria block on #227 yet (checked 2026-12-16), and the plan has no done-when line for 0.3 todos. Until the owner approves a block, this PR is done when the detail's done-when holds (body), as the plan amends it:

- A test with a counting `SqlClient` wrapper shows a step of 20 rendered statements issuing at most 5 client round trips (step one) or 2 (step two).
- The emitter snapshot and the Postgres suites are unchanged; a failing statement still yields `ProjectorPoisonError` with the right sequence number and tag.
- The PR body records `FeedLoad.pg.test.ts` (`FEED_LOAD=1`) before and after.
- The plan: a `- **Done in PR162 (#…):**` line under E02; E02 done.

**Commands.** At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store or projector touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Working rules

These are the same in every thread file of milestone 0.3.

1. **Start.** `cd ~/work/oss/graph-eventstore && git fetch origin`, then work on the branch named at the top of this file, created from the latest `origin/main` in a worktree of its own. Read this file, the plan's "For every todo" block and the todo's entry (`docs/plans/2026-12-11-rebuild-plan.md`), the issue, and the detail body linked under "Todos covered", before changing anything. Names, paths and line counts here were checked against `origin/main` at `497e84bd` on 2026-12-16; where `main` has moved since, `main` wins, and the PR body says what differed. Where the plan and an issue or a detail body differ, the plan wins.
2. **Completion criteria.** If the issue carries an approved `## Completion criteria` block, it is this PR's contract ([`docs/factory/criteria.md`](../../../factory/criteria.md)): its `fail_to_pass` tests and guards land first in a criteria PR (`Criteria for #n`), this PR only removes `.fails` from them, and the diff stays inside its `scope`. A criterion that conflicts with the plan, a spec, a decision or another criterion stops the thread: `Needs you: criterion Cn conflicts with …`; never adapt the test. Without a block, "Done when" below is the contract, and the launcher may add a block before launch.
3. **Commit as you go**, in focused commits, staging paths explicitly. Never `--no-verify`. Follow your harness's commit-attribution rule.
4. **Keep the diff to this PR.** Change only what the todos above name. A behaviour change comes with a test that fails before it. A defect found outside scope goes in the PR body (or a `needs-triage` issue), not in the diff.
5. **Plan upkeep.** Add a `- **Done in PRnnn (#GitHub number):**` line, with what was built, under each todo this PR finishes in `docs/plans/2026-12-11-rebuild-plan.md` (`- **First half done in …:**` for a half), in the same PR; `node scripts/plan-graph.ts` checks the plan. A wire change edits `docs/spec/sync-protocol.md` and bumps the protocol version (DR-21). A stored-structure change adds a numbered migration step. An API-report change adds a changeset.
6. **Owner decisions.** Every decision this PR needs is cited above. One still open or **recommended** (a box at the top says which) is built as its recommendation says only if the launcher says so; if the register (`docs/decisions/README.md`) shows the owner decided otherwise by the time you start, follow the register and say so in the PR body. Where this file gives a default, take it and record it in the PR body. A choice that is genuinely the owner's and not covered here: ask with the question tool, citing this PR's id and the `DR-…` id; never decide an owner decision alone.
7. **Installs.** Do not install or download anything this file does not name; links are often metered, so say so before a large download.
8. **Shared files.** The README's "Files likely touched" lists the files this PR shares with other 0.3 PRs. Whichever lands second rebases and keeps both changes. After PR168 (T45) merges, projector code lives in the `@causalog/projection*` packages: a brief written before the move names the old path, and the new one wins.
9. **Finish.** `git fetch origin && git rebase origin/main`; run every command under "Commands" again and get them green; push (`--force-with-lease` after a rebase of a pushed branch).
10. **Progress row.** In `docs/plans/threads/0.3/README.md`, set this PR's row of the progress table to `merged`, with the PR link and this thread's id (the row reaches `main` when the PR merges, so it is true there). If that table conflicts on rebase, keep every other row as on `origin/main` and only your row as yours.
11. **Open the PR** with `gh pr create --base main --title "<the PR title above>"`; the body says `Closes #n` for each issue this PR finishes (not for a first half), names the todo ids, links this file, lists the checks run with their summary lines (Postgres 16 and 17 for a SQL PR, and the `criteria-check` table when a block applies), every default taken from "Risks and defaults", every recommended decision it assumed, and anything left undone. Do not merge: the owner acks every merge during the factory trial.
12. **Report.** Your last message starts with one status line (`Done.`, `Needs you: <the one thing>.` or `Stopped: <why>.`), then the PR URL, the head SHA and the state of its checks.
