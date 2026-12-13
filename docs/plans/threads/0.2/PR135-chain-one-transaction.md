# PR135: The hub persists a chain in one transaction

> **Pending owner decisions:** through its dependencies on **DR-21** (PR113, PR122, PR128), **DR-25** (PR132), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `perf(store): insertReplicatedEvents — a replicated chain in one transaction on every store (SC01)`  
**Branch:** `pr/135-chain-one-transaction`  
**Todos:** SC01  
**Depends on:** [PR132](PR132-sync-package.md), [PR114](PR114-kv-store-package.md)  
**Wave:** 5 · **Size:** M+ (1½ d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A replicated chain of N events costs one lock acquisition, one parent lookup per distinct parent, one multi-row insert and one commit, on every store; a chain with a bad event stores none of it.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- Today the hub's `persistChain` loops and calls `SyncInbox.insertReplicatedEvent` once per event; each store wraps each insert in its own transaction: Postgres `packages/graph-eventstore-postgres/src/SyncTables.ts:45` (`withTransaction` at `:119`, `ON CONFLICT (id) DO NOTHING` at `:114`), SQLite `packages/graph-eventstore-sqlite/src/SyncColumns.ts:48` (`withTransaction` at `:116`), memory `EventStoreMemory.ts:700`; key-value from PR114. A failure partway leaves a prefix stored.
- `SyncInbox` (`packages/graph-eventstore/src/SyncPorts.ts:415`): `insertReplicatedEvent(event)`, `replicateFromRemote(eventId)`. The shared check is `checkReplicated` (`Replication.ts:67`).
- The append lock: Postgres serialises appends; `storage-classes.md` §2 measured 340–480 single-event commits a second against 24,000–32,000 in one transaction of 500.
- Alchemy amendment: one transaction per chain on a per-execution pool; state the pool size a hub function needs.
- The body's line numbers (`insertReplicatedEvent near 1730-1845`, `GraphEventStoreClient.ts`) predate T28/T44a; use the files above.

### Builds on

- **PR132** (T44b): The workspace package `graph-eventstore-sync`; the legacy sync code goes.
- **PR114** (T31 (first half)): The key-value store, rebuilt on the 0.1 contract, as the package `graph-eventstore-kv`.

## Todos covered

### SC01. The hub persists a chain in one transaction

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** T12 · **detail** [`architecture/storage-classes.md`](../../../architecture/storage-classes.md)
- **Also (Alchemy amendment):** One transaction per chain on a per-execution pool: state the pool size a hub function needs

**Detailed body:**

From `docs/architecture/storage-classes.md` (copied; if the file has changed since, the file wins):

#### SC01. The hub persists a chain in one transaction

- **Goal:** a replicated chain of N events costs one lock acquisition, one parent lookup per distinct parent,
  one multi-row insert and one commit. No storage class involved.
- **Files:** PG (`insertReplicatedEvent` near 1730-1845 gains a sibling `insertReplicatedEvents(events)`; the
  single form calls it); SQ, KV, Mem (same member; trivially a loop inside the store's one transaction);
  `SyncServer.ts` (`persistChain` near 355-445 calls it once per chain); `GraphEventStoreClient.ts` (the member);
  `src/test/DistributedSync.test.ts`, the Postgres store test.
- **In scope:** in-chain parents resolve inside the batch, in order; closures computed in memory from one
  `WHERE id IN (…)` read; `ON CONFLICT (id) DO NOTHING` kept; the per-event checks (`MissingCausalParent`,
  `InvalidBacklinkTag`) report the first failing event and persist nothing of that chain.
- **Out of scope:** the notify trigger (still per row; note the count in the benchmark); columnar batches (SC07); the
  result-order and duplicate fixes of T12 (same file: rebase).
- **Depends on:** nothing. **Parallel with:** wave 1.
- **Done when:** a test with a counting `SqlClient` shows one transaction for a 500-event chain; a chain whose
  third event has a missing parent stores none of it; SC00's ingest numbers (or a one-off run) show at least
  20 times today's rate for chains of 500; the sync tests pass unchanged.
- **Size:** M. **Risk:** medium (the append lock is now held for a batch: cap the batch by the existing
  `maxEventsPerBatch`).

The design is in `docs/architecture/storage-classes.md` §SC01 (copied below) and §2 (the measurements): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-A** — The four store contract rules (missing parent refused; opaque positions; explicit filter combinators; SQLite decodes). (`docs/decisions/2026-12-contract-rules.md`)
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `SyncInbox.insertReplicatedEvents(events)` on every store (the single form calls it): in-chain parents resolve inside the batch in order; closures computed in memory from one `WHERE id IN (…)` read; `ON CONFLICT (id) DO NOTHING` kept; per-event checks report the first failing event and persist nothing of that chain.
- The hub's `persistChain` calls it once per chain, capped by `maxEventsPerBatch`.
- The pool-size note in the Postgres package README and the spec's Hosts section.

**Out (other PRs or later milestones; do not start them):**

- The notify trigger (still per row; note the count in the benchmark)
- Columnar batches (SC07)

## Done when

- A test with a counting `SqlClient` shows one transaction for a 500-event chain (Postgres and SQLite); a chain whose third event has a missing parent stores none of it (every store); a one-off run shows at least 20 times today's rate for chains of 500 on Postgres (paste it); the sync tests pass unchanged.
- Plan: "Done in PR135" under SC01.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines
- **Benchmarks:** `pnpm bench:runtime` (or the package's `node bench/runtime/run.ts` with the options `bench.yml` uses); paste the rows this PR adds

## Files likely touched

`packages/graph-eventstore/src/{SyncPorts,EventStoreMemory,Replication}.ts`, `packages/graph-eventstore-postgres/src/SyncTables.ts`, `packages/graph-eventstore-sqlite/src/SyncColumns.ts`, `packages/graph-eventstore-kv/src/`, `packages/graph-eventstore-sync/src/hub/SyncServer.ts`, conformance replication contract, tests.

## Risks and defaults

- The append lock is now held for a batch: cap by `maxEventsPerBatch` (default 500) and say so in the doc comment.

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
