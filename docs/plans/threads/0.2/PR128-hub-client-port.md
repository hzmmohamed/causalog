# PR128: One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`

> **Pending owner decisions:** this PR builds on **DR-21**, still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `refactor(sync)!: one Hub client port, batch-only submit, RPC payloads derived from the protocol (T12, second half)`  
**Branch:** `pr/128-hub-client-port`  
**Todos:** T12 (second half)  
**Depends on:** [PR122](PR122-hub-results.md)  
**Wave:** 3 · **Size:** M+ (1½ d)  
**Unblocks:** [PR132](PR132-sync-package.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A device talks to its hub through one port, `Hub`, with one implementation over Effect RPC and one in process for tests, instead of four overlapping services; submitting is batch-only; the RPC schemas are derived from the protocol module, not declared twice.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- Four client-side services today: `Sender` (`packages/graph-eventstore/src/SyncClient.ts:106`, service `RemoteEventSender` `:84` with `submit` (single chain) and `submitBatch`), its deprecated aliases `SyncTransport` (`:113`) and `Transport` (`:117`); `Fetcher` (`packages/graph-eventstore/src/SyncPorts.ts:256`, `RemoteEventFetcher.fetchEvent`); `RemoteSource` (`packages/graph-eventstore/src/Replicator.ts:169`, `fetchEvent`, `fetchByFilter`), with the in-process adapter `RemoteSourceFromSyncServer` (`:187`).
- Declarations repeated: the seed filter three times (`SyncRpc.ts:38`, `ReplicationStream.ts:58`, `SyncServer.ts:156`), the `fetchByFilter` result four times (the T14 body); `SyncRpc.ts` declares payloads (`SubmitBatch` lists `chains, deviceId, authzMetadata?, …` inline) that `SyncProtocol.ts:139` declares too.
- Effect 4.2.1 note (plan): in `SyncRpc.ts`, drop the middleware's errors from each RPC's own `error` schema (since 4.1.3 a handler may fail with them directly); document for hosts that `RpcServer.make({ onInvalidRequest })` (4.2.0) reports requests rejected before dispatch (`docs/architecture/effect-4.2-changelog.md`).
- Alchemy amendment (plan): the hub returns results per chain; document the mapping to a queue's partial-batch response for hosts that accept batches from a queue.
- PR122 made results per chain, in order, with verdicts and a token; PR113 added the handshake.

### Builds on

- **PR122** (T12 (first half)): Sync hub: results per chain in request order, duplicates acknowledged, failures retryable.

## Todos covered

**This PR's part:** The second-pass scope note shared by T12–T14: one `Hub` client port, batch-only submit, `SyncRpc.ts` deriving its payloads from `SyncProtocol.ts`, and the Effect 4.2.1 middleware note. Push selectors as data are T13's (PR133).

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

- `Hub` port (`SyncPorts.ts` or a new `SyncHub.ts`): `handshake`, `submit(chains)` (batch only), `fetchEvent(id)`, `fetchByFilter(seeds, limit, cursor?)`; `Hub.rpc(client)` over `EventSyncRpcs`, `Hub.inProcess` over `SyncServer` (replacing `RemoteSourceFromSyncServer`, moved into the tests that use it).
- Callers switch: `SyncClient` (`pushOnce`, `submitWithinBytes`, the worker), `Replicator` (needs `Hub` instead of `RemoteSource`), `SyncInbox.replicateFromRemote` (needs `Hub` instead of `Fetcher`, `SyncPorts.ts:415`), the stores' implementations of it (memory, SQLite, Postgres, key-value if merged).
- Delete `Sender`, `RemoteEventSender.submit` and the single-chain request (`SubmitChainRequestSchema` if nothing else uses it), `SyncTransport`, `Transport`, `Fetcher`, `RemoteSource`, `TransportNotConnectedError`.
- `SyncRpc.ts` payloads and responses derived from `SyncProtocol.ts`; one declaration each of the seed filter and the `fetchByFilter` result.
- The 4.2.1 middleware change and the two host notes (in the spec's "Hosts" section).
- The spec: if the wire changed (the single-chain RPC, error schemas), bump to v3 and keep the window (v2 replays).

**Out (other PRs or later milestones; do not start them):**

- Worker backoff, idle, outcomes (PR133)
- Replicator run records (PR134)
- Moving files to packages (PR132)

## Done when

- `grep -rn "Transport\|RemoteSource\|Fetcher\b\|RemoteEventSender" packages/*/src` finds only `Hub` and tests' history comments.
- All sync tests pass, now over `Hub.inProcess` and `Hub.rpc`; the previous version's recorded traffic replays.
- Plan: "second half done in PR128" under T12; T12 done.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore/src/{SyncPorts,SyncClient,Replicator,ReplicationStream,SyncRpc,SyncRpcServer,SyncProtocol,SyncServer,Replication}.ts`, the stores' `replicateFromRemote` (`EventStoreMemory.ts`, `packages/graph-eventstore-postgres/src/SyncTables.ts:300`, `packages/graph-eventstore-sqlite/src/SyncColumns.ts`, the key-value package), sync tests, `docs/spec/sync-protocol.md`.

## Risks and defaults

- Default: `Hub` lives in core's `SyncPorts.ts` (stores implement `replicateFromRemote` against it, and stores must not depend on the sync package); record it.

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
