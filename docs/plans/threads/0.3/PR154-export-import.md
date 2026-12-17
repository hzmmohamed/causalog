# PR154: Export and Import for every store; the restore drill

**PR title:** `feat(store): Export and Import for every store; the restore drill (BK01)`  
**Branch:** `pr/154-export-import`  
**Issue:** [#229](https://github.com/hzmmohamed/causalog/issues/229)  
**Todos:** BK01  
**Depends on:** —  
**Wave:** 1 · **Size:** M+ (1½ d)  
**Unblocks:** [PR180](PR180-r2-export.md)

This file is a complete brief for one pull request of milestone 0.3 (materialisation and serverless) of causalog. It assumes nothing but the repository and the issue.

## Goal

`Export.run(store, { to })` writes the log as NDJSON segments in position order and `Import.run(store, { from })` replays them through the replicated insert, on every store; the export-based restore drill (export, wipe, import, devices reconnect) passes.

## Context: what exists today

Checked against `origin/main` at `497e84bd` (2026-12-16).

- `operations.md` §1 is the design: the universal format (an event per line in stored form, segment keys naming the position range, a footer per segment with the digest of its ids), restore changing the store's instance id.
- T51 (0.2, PR142) tested the restore with a store-level snapshot and the hub's backup-safe watermark; BK01 owns the export-based drill (R2A-24).
- Nothing named `Export` or `Import` exists in `packages/*/src` today. The replicated insert is reached through the sync ports (`packages/causalog/src/SyncPorts.ts`).

## Todos covered

### BK01

- **Issue:** [#229](https://github.com/hzmmohamed/causalog/issues/229); its snapshot of the plan entry is not kept up to date.
- **Plan entry:** `docs/plans/2026-12-11-rebuild-plan.md`, "#### BK01." under Milestone 0.3: dependencies, size, review notes and amendments. It wins over the issue and the detail.
- **Detail:** [`operations.md`](../../../architecture/operations.md) §1: files and scope.

## Decisions that bind it

- No open or recommended decision gates this PR.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md`.

## Scope

**In:**

- `Export` and `Import` in the core (over the store contract), the segment format with its footer digest, a segment sink and source port with a file-system and an in-memory binding.
- Every store: memory, SQLite, Postgres and key-value pass the same export → wipe → import law (same ids, same query answers).
- The drill: export, wipe, import under a new instance id; devices reconnect and re-offer above their last watermark; every event present.
- The format written down (in `operations.md` §1 or a spec under `docs/spec/`), since C14 (PR180) and SC09 adopt it.

**Out (other PRs or later milestones; do not start them):**

- R2 and the Durable Object export (C14, PR180).
- The archive tier (SC09, later).

## Files likely touched

New `packages/causalog/src/{Export,Import}.ts` (or one `Backup.ts`), the four stores (`packages/causalog/src/EventStoreMemory.ts`, `packages/postgres/src/`, `packages/sqlite/src/` and `packages/kv/src/Store.ts`) only where the contract needs a read in position order they lack, `packages/testing/src/conformance/`, `docs/architecture/operations.md` §1. The README's "Files likely touched" says which other 0.3 PRs share them.

## Risks and defaults

- Default: segments of 10,000 events, named `<fromPosition>-<toPosition>.ndjson`; record it.
- Import must re-hash every event (the replicated insert does); a test feeds a tampered line and sees it refused.
- Collides with the other PRs that touch the four stores and the sync ports (README, "Files likely touched").

## Done when

No criteria block on #229 yet (checked 2026-12-16), and the plan has no done-when line for 0.3 todos. Until the owner approves a block, this PR is done when the detail's done-when holds (operations.md §1), as the plan amends it:

- On every store (memory, SQLite, Postgres 16 and 17, key-value): export, wipe, import gives the same event ids and the same answers to every company query.
- A tampered line is refused on import (re-hashed).
- The restore drill: export, wipe, import under a new instance id, devices reconnect, every event present.
- The plan: a `- **Done in PR154 (#…):**` line under BK01; BK01 done.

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
