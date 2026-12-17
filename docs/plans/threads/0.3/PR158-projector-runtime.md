# PR158: One read range, one idle advance, options instead of environment names

**PR title:** `refactor(projector): one read range, one idle advance, options instead of environment names (T39)`  
**Branch:** `pr/158-projector-runtime`  
**Issue:** [#199](https://github.com/hzmmohamed/causalog/issues/199)  
**Todos:** T39  
**Depends on:** [PR150](PR150-drain-reports.md)  
**Wave:** 2 · **Size:** L (2 d)  
**Unblocks:** [PR161](PR161-leases-setup-trace.md), [PR162](PR162-step-commit-batch.md), [PR163](PR163-materialisation-policies.md), [PR164](PR164-wake-budget-ports.md), [PR178](PR178-hyperdrive-drain.md), [PR183](PR183-reactions.md), [PR185](PR185-alarms-telemetry.md), [PR186](PR186-alarm-step-host.md)

This file is a complete brief for one pull request of milestone 0.3 (materialisation and serverless) of causalog. It assumes nothing but the repository and the issue.

## Goal

The projector runtime has one of each mechanism (one `readRangeOf(store)`, one idle advance, one lock-key expression), steps and the drain are bounded at `safeFrontier ?? head`, a failing subscription ends the projector with its error, and every option is a value.

## Context: what exists today

Checked against `origin/main` at `497e84bd` (2026-12-16).

- `projector/Feed.ts` (748 lines), `CatchUp.ts` (668), `Runtime.ts` (1,166), `Consumer.ts` (492), `Drain.ts` (629), `Checkpoint.ts` (286); `ProjectorLease.ts` and `LeaseSession.ts` at the top of `packages/causalog/src/`.
- The one `process.env` read is `Runtime.ts:290` (`PROJECTOR_BATCH_SIZE`); `projector/Process.ts` has no caller; `projector_lag` gauges are declared in `Runtime.ts` and `RelationalProjector.ts`.
- T28 is done: `Frontier` is a capability, so the body's "or run before T28" branch is moot.

### Builds on

- **PR150** (T15): A declared projector's step classifies a handler failure exactly as the tenure does (skip and record, poison, or fail), and the drain says what happened.

## Todos covered

### T39

- **Issue:** [#199](https://github.com/hzmmohamed/causalog/issues/199); its snapshot of the plan entry is not kept up to date.
- **Plan entry:** `docs/plans/2026-12-11-rebuild-plan.md`, "#### T39." under Milestone 0.3: dependencies, size, review notes and amendments. It wins over the issue and the detail.
- **Detail:** [`2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md), section T39: files and scope.

## Decisions that bind it

- **DR-09** (decided 2026-12-11) — The deployment boundary: ports and a manifest, never Alchemy in the core (`alchemy-integration.md` §4.1). ([register](../../../decisions/README.md))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md`.

## Scope

**In:**

- The detail body's scope: `readRangeOf(store)` (native with `Frontier`, else one bounded fallback), one idle-advance function, `hashtextextended(key, 0)` in one module (`ProjectionLocks.ts`), bounds at `safeFrontier ?? head`, the producer fibre joined, `runUntilCaughtUp` in batches, `FeedOptions` and `RuntimeOptions` replacing environment names; delete `Process.ts` and the never-updated `projector_lag` gauges.
- The plan's notes: a built projector is `{ run, step, status }`; one freshness constructor; a gauge per pool from `PgClient.poolStats` (`used`, `pending`, `acquiring`); every option passable as a value, `layerConfig` a separate optional reader (the Alchemy amendment).
- Split `Consumer.ts` into the declared lane's cursor, `BatchPermits.ts` and `QueueProducer.ts` (only the classic builders use the last).

**Out (other PRs or later milestones; do not start them):**

- Leases, setup gates, tracing and test helpers (T40, PR161).
- Classifying transient errors through `SqlError.reason` (T40).

## Files likely touched

`packages/causalog/src/projector/{Feed,CatchUp,Runtime,Consumer,Drain,Checkpoint}.ts`, new `projector/{ReadRange,ProjectionLocks,BatchPermits,QueueProducer}.ts`, `ProjectorLease.ts`, `LeaseSession.ts`, tests under `src/test/projector/`. The README's "Files likely touched" says which other 0.3 PRs share them.

## Risks and defaults

- Keep the advisory-lock key byte-identical (`hashtextextended(key, 0)`): production projectors rely on it.
- Done when includes `grep -n "process.env" packages/causalog/src/projector` matching nothing; `testing.ts` is C15's (PR152) and T40's, so coordinate by rebasing.

## Done when

No criteria block on #199 yet (checked 2026-12-16), and the plan has no done-when line for 0.3 todos. Until the owner approves a block, this PR is done when the detail's done-when holds (body), as the plan amends it:

- `Feed.test.ts` and `Consumer.test.ts` pass on the memory store.
- A test fails a subscription and sees the projector end with that error.
- `grep -n "process.env" packages/causalog/src/projector` matches nothing (outside `testing.ts` if C15 or T40 has not reached it).
- The plan: a `- **Done in PR158 (#…):**` line under T39; T39 done.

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
