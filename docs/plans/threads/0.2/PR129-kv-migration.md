# PR129: Key-value layout migration under unsynced data

**PR title:** `feat(kv): layout migrations run in place under unsynced events, crash-safe at every step (MG02)`  
**Branch:** `pr/129-kv-migration`  
**Todos:** MG02  
**Depends on:** [PR123](PR123-kv-sync-ports.md)  
**Wave:** 3 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

An app update can change the key-value layout while events wait to sync: the migration runs in place, never needs the device to drain first, and a crash at any step boundary leaves a readable store that finishes on restart.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- `evolution.md` §4: "Each key-value step is written as 'write the new keys, then switch the index entry, then delete the old keys', the store's existing commit-record rule, so a crash mid-step leaves the old layout readable. Test: 1,000 pending events on layout n, upgrade, crash at every step boundary, restart, sync; all 1,000 arrive with their ids."
- The SQL stores' runner: `packages/graph-eventstore/src/Migrations.ts`: `MigrationStep { id, name, run }` (`:50`), `MigrationPlan` (`:59`), `runMigrations(sql, plan)` (`:117`), `StoreLayoutTooNew` (`:37`), `StoreLayout { version, idFormat }` (`:29`). It is SQL-shaped (`SqlClient`).
- PR114 gave the key-value store a layout version in a meta key; PR123 its pending-event bookkeeping.

### Builds on

- **PR123** (T31 (second half)): The key-value store's sync ports, with honest counters.

## Todos covered

### MG02. Key-value layout migration under unsynced data

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** MG01, T31 · **detail** [`architecture/evolution.md`](../../../architecture/evolution.md) §4

**Detailed body:**

The design is in `docs/architecture/evolution.md` §4 (quoted in Context): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- A key-value migration runner in `graph-eventstore-kv` with the same contract as `runMigrations` (numbered steps, recorded, re-runnable, `StoreLayoutTooNew`), each step in three phases (write new keys, switch the index entry, delete old keys) with the phase recorded.
- One real step to prove it: layout 1 → 2 with a change the store wants anyway (for example moving sync state under its own prefix); if none is wanted, a test-only step registered by the test.
- The test from §4 with a backing that crashes (fails every write) after each phase boundary in turn; restart, finish, sync to a memory hub; all 1,000 arrive with their ids.

**Out (other PRs or later milestones; do not start them):**

- Migrations of the SQL stores (MG01 did those)

## Done when

- The crash test passes for every boundary; a layout newer than the code is refused with `StoreLayoutTooNew` naming both versions.
- Plan: "Done in PR129" under MG02.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone

## Files likely touched

`packages/graph-eventstore-kv/src/` (a `Migrations.ts`), its tests.

## Risks and defaults

- Default: the sync in the test uses `Hub.inProcess` if PR128 has merged, else the replicated insert into a memory store directly; record which.

## Working rules

These are the same in every thread file of milestone 0.2.

1. **Start.** `cd ~/work/oss/graph-eventstore && git fetch origin`, then work on the branch named at the top of this file, created from the latest `origin/main` (in a worktree of its own if the checkout is shared: `git worktree add -b <branch> ../graph-eventstore-<branch-suffix> origin/main`). Read this file, the plan's "For every todo" block (`docs/plans/2026-12-11-rebuild-plan.md`) and the files named under Context before changing anything. Names, paths and line numbers here were checked against `origin/main` at `ff9ee07` on 2026-12-13; where `main` has moved since, `main` wins, and the PR body says what differed.
2. **Commit as you go**, in focused commits, staging paths explicitly. Never `--no-verify`. Follow your harness's commit-attribution rule.
3. **Keep the diff to this PR.** Change only what the todos above name. A behaviour change comes with a test that fails before it. A defect found outside scope goes in the PR body (and, if it is a store divergence, in `docs/architecture/module-analysis.md` §2 with a new bug id), not in the diff.
4. **Plan upkeep.** Add a "Done in PRnnn" line (this PR's id and its GitHub link) under each todo this PR finishes in `docs/plans/2026-12-11-rebuild-plan.md`, in the same PR; if it splits or adds a todo, update the plan's Index too (`node scripts/plan-graph.ts` checks it). A wire change edits `docs/spec/sync-protocol.md` and bumps the protocol version (from PR113). A stored-structure change adds a numbered migration step. An API-report change adds a changeset.
5. **Owner decisions.** Every decision this PR needs is quoted above. A decision still **recommended** (a box at the top says which) is built as its recommendation says; if the register (`docs/decisions/README.md`) shows the owner decided otherwise by the time you start, follow the register and say so in the PR body. Where this file gives a default, take it and record it in the PR body. Only if you meet a choice that is genuinely the owner's and not covered here, ask with the question tool, citing this PR's row and the `DR-…` id; never decide an owner decision alone.
6. **Installs.** Do not install or download anything this file does not name. Milestone 0.2 needs no new third-party dependency: atoms, the CLI, Server-Sent Events and JSON Web Tokens are modules of `effect` 4.2.1 (`effect/reactivity`, `effect/cli`, `effect/encoding`, `effect/jose`).
7. **Open work you must not build on.** PR93 (the release workflow) and the query-language PRs (GitHub #132, #134, #135, #137, #138, #139, #140; see `docs/plans/query-language-reconciliation.md`) are open. Do not wait for them, base on them or copy from them. If one of them merges while you work, rebase and keep both changes.
8. **Finish.** `git fetch origin && git rebase origin/main`; run every command under "Done when" again and get them green; push (`--force-with-lease` after a rebase of a pushed branch).
9. **Progress row.** In `docs/plans/threads/0.2/README.md`, set this PR's row in the progress table to `merged`, with the PR link and this thread's link or id (the row reaches `main` only when the PR merges, so it is true there). If that table conflicts on rebase, keep every other row as on `origin/main` and only your row as yours.
10. **Open the PR** with `gh pr create --base main --title "<the PR title above>"`; the body names the todo ids, links this file (`docs/plans/threads/0.2/<this file>`), lists the checks run with their summary lines (the Postgres 16 and 17 lines for a SQL PR), every default taken from "Risks and defaults", every recommended decision it assumed, and anything left undone.
11. **Report.** Your last message starts with one status line (`Done.`, `Needs you: <the one thing>.` or `Stopped: <why>.`), then the PR URL, the head SHA and the state of its checks.
