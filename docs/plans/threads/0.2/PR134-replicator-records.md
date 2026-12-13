# PR134: Replicator: record what it did; one declaration per shape

> **Pending owner decisions:** through its dependencies on **DR-21** (PR113, PR122, PR128), **DR-25** (PR132), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `fix(sync): the replicator records its runs and watermark; one seed and result declaration; gated ancestors (T14)`  
**Branch:** `pr/134-replicator-records`  
**Todos:** T14  
**Depends on:** [PR132](PR132-sync-package.md)  
**Wave:** 5 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A replication run leaves a record (the run, the probe, the confirmed watermark) as its header promises; the hub lists only ancestors the caller may read; each wire shape is declared once.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- In the sync code (in `packages/graph-eventstore-sync/` since PR132; the file names below are as PR132 left them, under its `protocol/`, `hub/` and `device/` folders): `Replicator.ts` reads the optional `StreamStateStore` with `Effect.serviceOption`, writes cursors per page, returns `RunStats`, and never calls `recordRun`, `recordProbe` or `recordConfirmed` (`StreamState.ts`, old lines `:209`, `:212`, `:227`); only `ReplicationStream.test.ts` calls them.
- `fetchByFilter` on the hub (`hub/SyncServer.ts`, old lines `:759`–`:937`): unreadable events are filtered out (old `:874`–`:877`) but `ancestorIds` are not asked about; the cursor follows the unfiltered list; `totalCount` stays unfiltered; `limit` is clamped only by the RPC decoder.
- PR128 already gave one declaration of the seed filter and the `fetchByFilter` result and replaced `RemoteSource` with `Hub`; check what remains of the body's list.
- `Replicator.resolve`, `drainSeed`, `PersistedEventSchema`, the legacy watermark migration (`StreamState.ts` `migrateScopeWatermarks`, old `:449`) are to be deleted.

### Builds on

- **PR132** (T44b): The workspace package `graph-eventstore-sync`; the legacy sync code goes.

## Todos covered

### T14. Replicator: record what it did; one declaration per shape

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** T12 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`; batch-only submit; `SyncRpc.ts` derives its payloads from `SyncProtocol.ts`; push selectors as data

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied; the plan entry above and this file's Scope win where they differ, and line numbers in it predate 0.1's moves: use the ones under Context):

#### T14. Replicator: record what it did; one declaration per shape

- **Goal:** the rest of `B16`; remove duplicate declarations in the pull path.
- **Files:** `Replicator.ts`, `ReplicationStream.ts`, `StreamState.ts`, `SyncRpc.ts`, `SyncServer.ts` (types
  only), `src/test/ReplicationStream.test.ts`.
- **In scope:** `Replicator.run` takes an optional `StreamStateStore` and records the run, the probe and the
  confirmed watermark on completion (its header comment says it does); export a `ReplicatorLive` layer. One
  declaration each for the seed filter (three today: `SyncRpc.ts:38`, `ReplicationStream.ts:58`,
  `SyncServer.ts:156`) and the `fetchByFilter` result (four). `fetchByFilter` asks the gate about each ancestor id
  it lists (near `SyncServer.ts:810-816`). `probe` reports "changed" and its doc says so. Clamp `limit` to an
  integer in 1..100 in the server, not only in the RPC decoder. Delete `Replicator.resolve`, `drainSeed`,
  `PersistedEventSchema`, the legacy watermark migration (`StreamState.ts:407-463`). Move
  `RemoteSourceFromSyncServer` into the test that uses it, so `Replicator.ts` stops importing `SyncServer.ts`.
- **Out of scope:** cursor paging on stores without sequence numbers (T27).
- **Done when:** tests: a completed run leaves a watermark and a run record; a hidden ancestor is not listed; a
  `limit` of `NaN` or 1000 is clamped.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `Replicator.run` records run, probe and confirmed watermark when a `StreamStateStore` is present; export a `ReplicatorLive` layer.
- `fetchByFilter` asks the gate about each ancestor id it lists; `probe` reports "changed" and its doc says so; clamp `limit` to an integer in 1..100 in the hub.
- Delete `Replicator.resolve`, `drainSeed`, `PersistedEventSchema`, the legacy watermark migration, and anything of the body's list PR128 left.

**Out (other PRs or later milestones; do not start them):**

- Cursor paging on stores without sequence numbers

## Done when

- Tests: a completed run leaves a watermark and a run record; a hidden ancestor is not listed; a `limit` of `NaN` or 1000 is clamped.
- Plan: "Done in PR134" under T14.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)

## Files likely touched

`packages/graph-eventstore-sync/src/device/{Replicator,ReplicationStream,StreamState}.ts`, `hub/SyncServer.ts`, their tests.

## Risks and defaults

- If the spec's `FetchByFilter` description changes (ancestors now gated), edit it; no version bump if no field changes.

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
