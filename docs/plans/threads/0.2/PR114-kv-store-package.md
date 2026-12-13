# PR114: The key-value store, rebuilt on the 0.1 contract, as the package `graph-eventstore-kv`

**PR title:** `feat(kv): graph-eventstore-kv, the key-value store on the 0.1 contract with atomic chains (T31, first half)`  
**Branch:** `pr/114-kv-store-package`  
**Todos:** T31 (first half)  
**Depends on:** nothing in 0.2 (every 0.1 dependency has merged)  
**Wave:** 1 · **Size:** L (2 d)  
**Unblocks:** [PR123](PR123-kv-sync-ports.md), [PR124](PR124-kv-positions.md), [PR125](PR125-unknown-tags-kept.md), [PR135](PR135-chain-one-transaction.md), [PR141](PR141-alias-table.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

Bring the key-value store back, rebuilt on the 0.1 store contract (not restored as it was), as its own workspace package `packages/graph-eventstore-kv`, passing `graph-eventstore-testing`'s conformance suite, with a chain written in one `setMany` so a failed write leaves nothing.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- KV00 (PR03, `docs/plans/threads/0.1/PR03-kv-out-of-build.md`) deleted the store; the old code is in git history: `git show 6c4bf00^:packages/graph-eventstore/src/GraphEventStoreClientKV.ts` (2,264 lines), and likewise `ListenableKeyValueStore.ts`, `ListenableKeyValueStoreMemory.ts`, `KVStoreMetrics.ts`, `kv.ts`, `test/KVGraphEventStore.test.ts` (1,720 lines), `test/KVStoreMetrics.test.ts`, `test/ListenableKeyValueStore.test.ts`. Read it for the key layout and the commit-record rule; do not copy its shape: the contract changed under it (T18–T30).
- What a store is today: `EventStoreShape` (`packages/graph-eventstore/src/EventStore.ts:254`): `registry`, `layout: StoreLayout`, `append(chain, options?)`, `subscribe(filter, options?)`, `getById`, `captureContext(filters, options?)`, `query` (four overloads), `count`; capabilities `Sequenced` (`head { current, changes }`, optional `unregisteredTagsBetween`, `readRange`) and `Prunable` (`deleteEvents(eventIds)`) in `StoreCapabilities.ts:80`, `:118`; `storeLayer` (`StoreCapabilities.ts:204`) builds a store's Layer from one instance.
- The model to follow is the SQLite package: `packages/graph-eventstore-sqlite/src/` (`Layers.ts`, `Store.ts`, `SyncColumns.ts`, the migrations); it imports shared machinery from `graph-eventstore/internal` (`AppendPlan`, `ChainResolution`, `EventDeletion`, `PendingChains`, `Replication`, `LocalOnly`, `Migrations`).
- The memory store `packages/graph-eventstore/src/EventStoreMemory.ts` is the reference for semantics; `MemoryLayer.ts:15` shows the layer signature: `layer(registry, options?: LocalOnlyOptions)`.
- Conformance: `runConformance(name, layer, capabilities, …)` (`packages/graph-eventstore-testing/src/conformance/index.ts:112`), skips derived from the layer's capability type; the store packages each call it from their tests.
- `packages/graph-eventstore/src/StreamState.ts:75` holds `StreamStateKV`, inlined there when the store left (its doc says 0.2 rebuilds the store); `makeKVStreamStateStore` (`:496`).

## Todos covered

**This PR's part:** The store: the `ListenableKeyValueStore` port with `setMany`, its memory backing, the store core (`EventStore`, reader, writer, `Sequenced`, `Prunable`), atomic chains, passing the testing package's conformance suite. The sync ports with honest counters are the second half (PR123).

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
- **DR-A** — The four store contract rules (missing parent refused; opaque positions; explicit filter combinators; SQLite decodes). (`docs/decisions/2026-12-contract-rules.md`)
- **DR-07** — The query design (`docs/architecture/queries.md`), which also settles positions and commit tokens. (`docs/decisions/README.md` DR-07 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `packages/graph-eventstore-kv/` with `package.json` (name `graph-eventstore-kv`, `effect` and `graph-eventstore` as peers like the SQLite package, no driver), `tsup.config.ts`, `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `README.md`, `LICENSE`; added to the workspace and to the API report, dist-smoke and pack-smoke scripts as the SQLite package is.
- `ListenableKeyValueStore` port (get, set, `setMany(entries)`, delete, keys by prefix, a change listener), with `setMany` optional; a memory backing `ListenableKeyValueStore.memory()`.
- The store: layout (keys and the index), append through the shared append plan with a chain written in **one** `setMany` (parents-first single writes when the backing has none, the doc saying a failure then leaves a valid prefix), `getById`, `query`, `count`, `subscribe`, `captureContext`, `Sequenced` (`head`), `Prunable` (`deleteEvents`, writing descendants first: `EventDeletion.descendantsFirst`), undecodable rows reported through `onUndecodable` like the other stores, a layout version in a meta key and `StoreLayoutTooNew`.
- `Kv.layer(registry, { store, ...LocalOnlyOptions })` providing `EventStore`, reader, writer, `Sequenced`, `Prunable` and `SyncInbox` (replicated insert); `SyncQueue` and `SyncStatus` are PR123's (until then the layer does not provide them, and the conformance suite skips their contracts by type).
- Positions: answer what the conformance suite's position contract needs only as far as `Sequenced` gives it; T27d (PR124) owns opaque positions and command contexts on this store; mark what remains with `it.fails("T27d")` per the plan's rule for named parts.
- Metrics as in `KVStoreMetrics.ts` of old, un-exporting `UNLABELLED` and `resolveCallLabel`; no MMKV, Expo, Hermes or device names in comments.
- Plan upkeep: T31's entry gains "first half done in PR114". (T44b's entry already says the key-value package is built here: the planning PR amended it.)

**Out (other PRs or later milestones; do not start them):**

- The sync ports `SyncQueue`, `SyncStatus` and the counters (PR123)
- Positions and command contexts in full (T27d, PR124)
- Layout migration under unsynced data (MG02, PR129)
- A real phone backing (MMKV and the like): the application's adapter

## Done when

- `pnpm --filter graph-eventstore-kv test` runs `runConformance` against `Kv.layer` over the memory backing: green, with skips only from the capability type and `it.fails("T27d")` marks.
- A test with a backing that fails on the third write of a chain shows nothing written (with `setMany`), and a valid prefix without it.
- The package builds, packs (`pnpm pack-smoke`) and has an API report; the root entry of `graph-eventstore` does not import it.
- `docs/architecture/module-restructure.html` shows the new package if it lists packages.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone

## Files likely touched

`packages/graph-eventstore-kv/**` (new), `pnpm-workspace.yaml` (if it lists packages), root `package.json` scripts that enumerate packages, `scripts/api-report.ts`/`dist-smoke.ts`/`pack-smoke.ts` lists, `api/graph-eventstore-kv.api.md`, `docs/plans/2026-12-11-rebuild-plan.md` (T31, T44b).

## Risks and defaults

- Built as a package from the start, not in `packages/graph-eventstore/src` first (the plan's T44b entry was amended for it on 2026-12-13).
- Risk: the old key layout tempts a port. The contract is the spec; the old file is a source of edge cases (crash between keys, index rebuild), not of structure.
- If `storeLayer` or `allSyncPorts` in `graph-eventstore/internal` cannot express "inbox only", add the smallest option there and say so (the Postgres package has `{ queue: false, inbox: true, status: true }` already: `packages/graph-eventstore-postgres/src/Layers.ts:33`).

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
