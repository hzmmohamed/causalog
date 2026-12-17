# PR184: Graph.Materialisation — a materialised query is filled before the deploy returns

> **Pending owner decisions:** this PR through its dependencies on **DR-31** (DR-31 open; [decision card](decision-card.md)). Launch it after the owner decides, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 6).

**PR title:** `feat(alchemy): Graph.Materialisation — a materialised query is filled before the deploy returns (L08)`  
**Branch:** `pr/184-materialisation-deploy`  
**Issue:** [#210](https://github.com/hzmmohamed/causalog/issues/210)  
**Todos:** L08  
**Depends on:** [PR177](PR177-aws-drain.md), [PR163](PR163-materialisation-policies.md), [PR169](PR169-sql-accelerator.md)  
**Wave:** 6 · **Size:** L (2 d)  
**Unblocks:** [PR189](PR189-cli-without-alchemy.md)

This file is a complete brief for one pull request of milestone 0.3 (materialisation and serverless) of causalog. It assumes nothing but the repository and the issue.

## Goal

A new or changed materialised query is in place before the deploy returns: one run per query generation, started idempotently, living on the platform, with progress and a timeout that fails the deploy and leaves the run going.

## Context: what exists today

Checked against `origin/main` at `497e84bd` (2026-12-16).

- Core half: `Materialiser.backfill` from `Setup`/`CatchUp` (in `@causalog/projection-postgres` after T45). L07's `Graph.StoreSchema` and `Graph.gate` are done (`packages/alchemy/src/{StoreSchema,Gate}.ts`).

### Builds on

- **PR177** (L06): `GraphAws.wakeQueues`, `GraphAws.schedules` and `Wake.fromSqs`/`toBatchResponse`.
- **PR163** (Q07 (first half)): A query can declare a materialisation policy (`lazy`, `warmOnActivity`, `alwaysWarm`) that runs #167's warm tables, and a query with a `bound` and no policy is refused beyond it with `QueryBoundExceeded`.
- **PR169** (Q07 (second half)): A query answered by SQL is shadow-read against the reference.

## Todos covered

### L08

- **Issue:** [#210](https://github.com/hzmmohamed/causalog/issues/210); its snapshot of the plan entry is not kept up to date.
- **Plan entry:** `docs/plans/2026-12-11-rebuild-plan.md`, "#### L08." under Milestone 0.3: dependencies, size, review notes and amendments. It wins over the issue and the detail.
- **Detail:** [`alchemy-integration.md`](../../../architecture/alchemy-integration.md), section L08: files and scope.

## Decisions that bind it

- **DR-09** (decided 2026-12-11) — The deployment boundary: ports and a manifest, never Alchemy in the core (`alchemy-integration.md` §4.1). ([register](../../../decisions/README.md))
- **DR-76** (decided 2026-12-13) — Strict fingerprints: reducer specs hashed as data; folds whose logic is a function are never persisted beyond one process. ([register](../../../decisions/README.md))
- **DR-31** **open**, through [PR168](PR168-projection-packages.md) — Keep or drop `effect-wide-event` (licence check); the register recommends dropping it for spans if its licence is not MIT-compatible, after checking. ([decision card](decision-card.md#dr-31))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md`.

## Scope

**In:**

- `packages/alchemy/src/Materialisation.ts`; `runOn` a function (chained, checkpointed) or a task; version bump replays (DR-76 fingerprints); removing the query drops its tables; progress from `Drain.Report`.

**Out (other PRs or later milestones; do not start them):**

- `Graph.StorageClassLayout` (the plan's title: "later"; SC05, SC06).
- Per-unit replays on object hosts (L09).

## Files likely touched

`packages/alchemy/src/Materialisation.ts`, `packages/projection-postgres/src/` (`Materialiser.backfill`), `examples/aws/`, tests. The README's "Files likely touched" says which other 0.3 PRs share them.

## Risks and defaults

- Done when fills from 100,000 events with progress printed; interrupting and re-running waits on the same run.

## Done when

No criteria block on #210 yet (checked 2026-12-16), and the plan has no done-when line for 0.3 todos. Until the owner approves a block, this PR is done when the detail's done-when holds (alchemy-integration.md, L08), as the plan amends it:

- Adding a projector to the example and deploying fills it from 100,000 events with progress printed; interrupting and re-running the deploy waits on the same run.
- The plan: a `- **Done in PR184 (#…):**` line under L08; L08 done.

**Commands.** At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store or projector touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone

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
