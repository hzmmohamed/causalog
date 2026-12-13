# PR123: The key-value store's sync ports, with honest counters

**PR title:** `feat(kv): SyncQueue and SyncStatus on the key-value store — atomic outcomes, honest counters (T31, second half)`  
**Branch:** `pr/123-kv-sync-ports`  
**Todos:** T31 (second half)  
**Depends on:** [PR114](PR114-kv-store-package.md)  
**Wave:** 2 · **Size:** M (1 d)  
**Unblocks:** [PR129](PR129-kv-migration.md), [PR143](PR143-sync-benchmarks.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

The key-value store provides the three sync ports like the other stores, with counters that tell the truth: a pending chain's selection and `syncProgress` agree, `oldestPendingAt` is computed, and outcomes are recorded atomically.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- The ports (`packages/graph-eventstore/src/SyncPorts.ts`): `SyncQueue` (`:387`): `getPendingChains(deviceId, options?)`, `recordSyncOutcome(eventIds, outcome)`; `SyncStatus` (`:447`): `syncProgress()` → `LocalTagStats[]` (`:353`); `SyncOutcome = { _tag: "Synced" }` (`:379`, rejection and retry come with 0.2: PR133 widens it).
- Reference implementations: memory (`EventStoreMemory.ts`: `getPendingChains` `:665`, `markEventsSynced` `:763`, `recordSyncOutcome` `:1057`); SQLite (`packages/graph-eventstore-sqlite/src/SyncColumns.ts`); shared pending-chain logic `PendingChains.ts` (`buildPendingChains` `:191`, `selectPendingChains` `:81`, `isPending` `:105`).
- The conformance suite's `pendingChainsContract` and `replicationContract` (`packages/graph-eventstore-testing/src/conformance/`).
- The old store's versions (`git show 6c4bf00^:packages/graph-eventstore/src/GraphEventStoreClientKV.ts`): `scopeProgress` near 1230–1289, `recordSyncFailure` near 1082–1108, the three computations of "parked or behind a parked event". `ScopeProgress*` types (`SyncPorts.ts:293`–`:325`) exist and no store implements them.
- `PushScheduler.ts:306` dies for a scoped descriptor ("no store selects pending chains by scope"); six scoped scheduler cases left with KV00. Scoped selection is T13's (PR133), not this PR's.

### Builds on

- **PR114** (T31 (first half)): The key-value store, rebuilt on the 0.1 contract, as the package `graph-eventstore-kv`.

## Todos covered

**This PR's part:** `SyncQueue` and `SyncStatus` on `graph-eventstore-kv`, with the body's fixes: `oldestPendingAt` computed, the Effect clock, one definition of "parked or behind a parked event", pending chains and pending events agreeing.

### T31. The key-value store, rebuilt on the 0.1 contract: atomic chains, honest counters

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** L · **depends on** T28, T29, T46 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 2:** Rebuilds the store KV00 removed (DR-15), on the 0.1 contract, passing the testing package's conformance suite; the old body's fixes are its requirements.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied; the plan entry above and this file's Scope win where they differ, and line numbers in it predate 0.1's moves: use the ones under Context):

#### T31. Key-value store: atomic chains and honest counters

- **Goal:** fix `B18` and the key-value half of `B19`.
- **Files:** `ListenableKeyValueStore.ts` (add `setMany(entries)`), `ListenableKeyValueStoreMemory.ts`, KV
  (`append` write phase near 1976-2010; `scopeProgress` near 1230-1289; `recordSyncFailure` near 1082-1108; the
  three computations of "parked or behind a parked event"; `compileSelector` against `pendingInScope`),
  `KVStoreMetrics.ts` (un-export `UNLABELLED`, `resolveCallLabel`), `src/test/KVGraphEventStore.test.ts`.
- **In scope:** a chain is written with one `setMany`; if the underlying store has none, events are written
  parents-first and the doc says a failure leaves a valid prefix. `oldestPendingAt` is computed.
  `recordSyncFailure` uses the Effect clock. `getPendingLocalEvents` and `getPendingChains` agree about parked
  events. Remove MMKV, Expo, Hermes and device names from comments.
- **Depends on:** T19. **Parallel with:** T26–T30 except where T27 touches KV (run before or after it).
- **Done when:** a test with a key-value store that fails on the third write shows nothing written; a
  `scopeProgress` test asserts `oldestPendingAt`.
- **Size:** M. **Risk:** low (the application's MMKV adapter must add `setMany`; optional member).

## Decisions that bind it

- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `SyncQueue` and `SyncStatus` on the key-value layer (`Kv.layer` now provides all three ports, so the conformance suite runs their contracts).
- One function decides "pending, parked, or behind a parked event"; `getPendingChains` and `syncProgress` both use it.
- `recordSyncOutcome` writes all its keys in one `setMany`; it reads time from the Effect clock.
- `syncProgress` computes `oldestPendingAt`.
- `StreamStateKV` and `makeKVStreamStateStore` (`StreamState.ts:75`, `:496`) work over `ListenableKeyValueStore` (an adapter in the KV package) so a device on the key-value store keeps replication state in the same backing.

**Out (other PRs or later milestones; do not start them):**

- Scope progress (`ScopeProgress*`) and scoped push selection (PR133)
- Refused and quarantined outcomes (PR133 widens `SyncOutcome` on every store)

## Done when

- Conformance: the pending-chain, replication and local-only contracts run on the key-value layer with no skip.
- Tests: a backing that fails on the second write of `recordSyncOutcome` leaves the outcome unrecorded; `syncProgress` reports `oldestPendingAt`; pending chains and progress agree on a store with a parked event.
- Plan: "second half done in PR123" under T31; T31 done.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone

## Files likely touched

`packages/graph-eventstore-kv/src/**`, its tests, `packages/graph-eventstore/src/StreamState.ts` (only if the adapter needs an export), API report.

## Risks and defaults

- Default: "parked" means the store's existing notion from the memory store (`recordSyncOutcome` with a future failure outcome); with only `Synced` today, keep the predicate and its test ready for PR133's outcomes.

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
