# PR122: Sync hub: results per chain in request order, duplicates acknowledged, failures retryable

> **Pending owner decisions:** this PR builds on **DR-21**, still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `fix(sync)!: hub results in request order with chainId, duplicates acknowledged, no die after persist (T12, first half)`  
**Branch:** `pr/122-hub-results`  
**Todos:** T12 (first half)  
**Depends on:** [PR113](PR113-sync-protocol-spec.md)  
**Wave:** 2 · **Size:** M+ (1½ d)  
**Unblocks:** [PR128](PR128-hub-client-port.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

The hub answers a batch with one result per chain **in request order**, each carrying its `chainId` and per-event verdicts; a re-submitted chain is acknowledged, not rejected; a storage failure is a retryable result for that chain only, never a defect. In particular the real defect at `packages/graph-eventstore/src/SyncServer.ts:486` goes.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- **The defect.** `persistChain` (`SyncServer.ts:373`–`:488`) is wrapped in an outer `Effect.catchTags(…, { PersistedStorageError: () => Effect.die(new Error("TODO: catchTags() not implemented for PersistedStorageError")) })` (`:484`–`:487`). Every insert's `PersistedStorageError` is already mapped inside the loop (`:401`–`:456`), so the only error that reaches it is from `const serverSeq = yield* sequenced.head.current` (`:468`), read **after** every event was stored and after the chain was put in `processedRef` (`:461`–`:465`). If that read fails the RPC dies; a retry then gets `DuplicateChainError` for events that are stored. Fix: build the acknowledgement without dying (retry the head read, or fail with a retryable `SyncPersistenceError` and do not mark the chain processed until the acknowledgement is built), and test it with a store whose `head.current` fails once.
- Result order: `processBatch` (`:586`–`:680`) pushes results in topologically sorted order (`results.push` at `:628`, `:644`, `:663`, `:666`), except in the cycle branch (`:599`–`:611`, input order); `SyncRpcServer.ts` maps them 1:1; `SyncClient.pushOnce` (`:368`, pairing near `:420`–`:445`) pairs `results[i]` with `batch[i]`.
- Duplicates: `processedRef` is an in-memory `Map<chainId, DateTime>` (`:317`), lost on restart; `chainId` is minted fresh by every `getPendingChains` (`PendingChains.ts` `buildPendingChains` near `:186`), so the check only catches the same chain object twice. Event-level idempotency comes from each store's replicated insert (`ON CONFLICT (id) DO NOTHING` in Postgres `SyncTables.ts:114`). `pushOnce` counts only `"serverSequence" in result` as acknowledged, so a `DuplicateChainError` leaves events pending forever.
- External backlinks: `validateExternalBacklinks` (`:322`–`:353`) catches `PersistedStorageError` as "missing" (`:331`–`:332`): a storage failure becomes a non-retryable `MissingParentError`.
- Dead code per the body: the `SyncServer` namespace helpers (`:966`–`:1003`: `buildDependencies`, `sortByDependencies`, `hasCycles`, `getRoots`, `partitionResults`), `getProcessedTime`, and in `SyncProtocol.ts` `getAcks`, `getErrors`, `getRetryDelay`, `chainValidationError` (`:315`), `missingParentError` (`:333`), `syncPersistenceError` (`:349`); `ChainTooLargeError` leaves the wire union (it stays a client-side error of `submitWithinBytes`).
- Round 2 (R2B-12): results are per event (admitted, quarantined, refused) and the acknowledgement returns a **hub commit token** for the admitted events, which the device swaps for its local one.
- PR113 wrote the spec (`docs/spec/sync-protocol.md`, v1) and the recorded-traffic replay.

### Builds on

- **PR113** (SP01): The sync protocol spec, a version in the handshake, the support window.

## Todos covered

**This PR's part:** The hub's results: request order, a `chainId` on every result, duplicates as acknowledgements, retryable failures (including the `Effect.die` at `SyncServer.ts:486`), per-event verdicts and the hub commit token on the wire, dead helpers removed. The `Hub` client port is the second half (PR128).

### T12. Sync hub: result order, duplicates, failures

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** SP01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Moves to 0.2 with sync; the wire change goes through the protocol spec.
- **Also (second-pass scope note):** One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`; batch-only submit; `SyncRpc.ts` derives its payloads from `SyncProtocol.ts`; push selectors as data
- **Also (Effect 4.2.1 note):** In `SyncRpc.ts`, drop the middleware's errors from each RPC's own `error` schema: since 4.1.3 a handler may fail with them directly. Document for hosts that `RpcServer.make({ onInvalidRequest })` (4.2.0) reports requests rejected before dispatch
- **Also (Alchemy amendment):** The hub returns results per chain: document the mapping to a queue's partial-batch response for hosts that accept batches from a queue
- **Review round 2:** Results are per event (admitted, quarantined, refused); the acknowledgement returns a hub commit token for the admitted events, which the device swaps for its local one (R2B-12).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied; the plan entry above and this file's Scope win where they differ, and line numbers in it predate 0.1's moves: use the ones under Context):

#### T12. Sync hub: result order, duplicates, failures

- **Goal:** fix `B13`, `B14`, `B15`.
- **Read first:** module-map `06`, sections `SyncServer.ts` and `SyncClient.ts`.
- **Files:** `SyncServer.ts`, `SyncProtocol.ts`, `SyncClient.ts` (only `pushOnce` and `submitWithinBytes`'
  pairing), `SyncRpc.ts`, `src/test/DistributedSync.test.ts`, `src/test/SyncRpc.test.ts`.
- **In scope:** `processBatch` returns results in request order, in the normal and the cycle branch; every result,
  success or error, carries `chainId`; the client pairs by `chainId`. `DuplicateChainError` counts as an
  acknowledgement in `pushOnce` (events marked synced). Replace `Effect.die("TODO: catchTags()…")` in
  `persistChain` (near 440) with a retryable `SyncPersistenceError`. A `PersistedStorageError` while checking
  external backlinks (near 314) is a retryable error, not `MissingParentError`. Delete the unused helpers at
  `SyncServer.ts:882-930`, `getProcessedTime`, and from `SyncProtocol.ts`: `getAcks`, `getErrors`,
  `getRetryDelay`, `chainValidationError`, `missingParentError`, `syncPersistenceError`; remove
  `ChainTooLargeError` from the wire union.
- **Out of scope:** the worker loop (T13); moving files (T44).
- **Done when:** new tests: a batch of two chains where the second depends on the first and is listed first, with
  one rejected, acknowledges and rejects the right chains; a re-submitted chain ends synced, not parked; a store
  failure after persist yields a retryable result for that chain and results for the others.
- **Size:** M. **Risk:** medium (wire format gains a field; keep it optional on decode for one release).

## Decisions that bind it

- **DR-21** **(recommended, not yet accepted)** — Sync protocol versioning: one normative spec (`docs/spec/sync-protocol.md`); the hub supports the current and the previous protocol version; `ProtocolTooOld` and `ProtocolTooNew` (`evolution.md` §3). (`docs/decisions/README.md` DR-21 (recommended); [decision card](decision-card.md#dr-21-sync-protocol-versioning-in-sp01))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `processBatch` returns results in request order in both branches; every result, success or error, carries `chainId`.
- `ChainResult` becomes per chain `{ chainId, verdicts: [{ eventId, verdict: "admitted" | "quarantined" | "refused", reason? }], token? }` plus the chain-level error when the chain was not processed; in this PR the hub only ever answers `admitted` or `refused` (quarantine is stored by PR140), but the wire carries all three.
- The acknowledgement carries a hub commit token (`{ position }`, the `CommitToken` shape of `Queries.ts:36`) for the admitted events.
- Duplicates: a chain whose events are all held is acknowledged with their verdicts `admitted` and the token; `DuplicateChainError` and `processedRef` go (idempotency is the store's), and so does the `IsProcessed` RPC (no client calls it; `SyncClient.ts` and `Replicator.ts` do not).
- The `:486` defect fixed as above; a `PersistedStorageError` while checking external backlinks is a retryable `SyncPersistenceError`, not `MissingParentError`.
- The client side only as far as pairing needs: `pushOnce` and `submitWithinBytes` pair by `chainId` and read verdicts (T13, PR133, reshapes the worker).
- Delete the dead helpers listed above.
- The spec: version 2 (`PROTOCOL_VERSION = 2`, minimum 1); the v1 → v2 changes listed; the recorded v1 traffic replays against the v2 hub (the window: the hub answers a v1 device in v1's shape, results in request order); record v2 fixtures.

**Out (other PRs or later milestones; do not start them):**

- The worker loop, backoff, idle (T13, PR133)
- The `Hub` client port (PR128)
- One transaction per chain (SC01, PR135)
- Storing quarantined events (PR140)
- Moving files (T44b, PR132)

## Done when

- Tests: a batch of two chains where the second depends on the first and is listed first, with one rejected, acknowledges and rejects the right chains, in request order; a re-submitted chain ends synced, not parked; a store failure after persist (a `head.current` that fails once) yields a retryable result for that chain and results for the others, and no defect; a storage failure while checking an external backlink is retryable.
- The v1 replay passes against the v2 hub; the spec is at v2.
- `grep -n "Effect.die" packages/graph-eventstore/src/SyncServer.ts` finds nothing.
- Plan: "first half done in PR122" under T12.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)

## Files likely touched

`packages/graph-eventstore/src/{SyncServer,SyncProtocol,SyncPorts,SyncRpc,SyncRpcServer,SyncClient}.ts`, `src/test/{DistributedSync,SyncRpc,PushOnce}.test.ts`, `src/test/sync-traffic/`, `docs/spec/sync-protocol.md`.

## Risks and defaults

- Default: the v1 answer shape is produced by an adapter at the RPC layer from the v2 result; record it.
- Removing `IsProcessed` and `DuplicateChainError` changes the wire: both go in the spec's v2 change list, and the v1 adapter answers a v1 `IsProcessed` from the store.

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
