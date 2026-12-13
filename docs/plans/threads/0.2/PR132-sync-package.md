# PR132: The workspace package `graph-eventstore-sync`; the legacy sync code goes

> **Pending owner decisions:** this PR builds on **DR-25**; through its dependencies on **DR-21** (PR113, PR122, PR128), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `refactor(sync)!: graph-eventstore-sync (protocol, hub, device), neutral names and origin (T44b)`  
**Branch:** `pr/132-sync-package`  
**Todos:** T44b  
**Depends on:** [PR128](PR128-hub-client-port.md)  
**Wave:** 4 · **Size:** L (2 d)  
**Unblocks:** [PR133](PR133-sync-device.md), [PR134](PR134-replicator-records.md), [PR135](PR135-chain-one-transaction.md), [PR136](PR136-authentication-port.md), [PR137](PR137-hub-interim-ports.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

Sync becomes its own package, `graph-eventstore-sync`, with `protocol/`, `hub/` and `device/` folders; the core keeps only the ports stores implement; the wire takes DR-25's names (`origin` for `deviceId`, neutral header and span names); nothing of the old sync code stays behind.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- Sync files in `packages/graph-eventstore/src`: `SyncServer.ts`, `SyncRpcServer.ts`, `SyncRpc.ts`, `SyncRpcMiddleware.ts`, `SyncProtocol.ts`, `SyncClient.ts`, `PushScheduler.ts`, `Replicator.ts`, `ReplicationStream.ts`, `StreamState.ts`, `PendingChains.ts` (its selection helpers are exported from `graph-eventstore/store`: `chainBounds`, `selectPendingChains`, `takeWithinBudget`, `store.ts:118`–`:124`), `LocalOnly.ts` (used by every store's layer options), `Replication.ts` (`checkReplicated`, `replicateFromRemote`, exported through `./internal` for the stores), `SyncPorts.ts` (the ports stores implement; `StoreCapabilities.ts:15` imports them as values). `LeaseSession.ts` is not sync (projectors; 0.3).
- None of the sync files is reachable from a published entry point (DR-15, T43; `src/index.ts:63`–`:66`).
- `EventChain.ts`: `EventChainSchema { chainId, events, createdAt, deviceId }` and seven helpers with no caller (module-map `06-sync.md`).
- Names to change (DR-25, T44's body): `RPC_PROTOCOL_HEADER = "x-routelab-rpc"` (`SyncRpc.ts:37`) → an option defaulting to `x-ges-rpc`; span attributes `routelab.sync.*` (`SyncRpcServer.ts`) → `ges.sync.*` by default; `deviceId` → `origin` (`SyncProtocol.ts:139`, `EventChain.ts`, `PendingChains.ts` `buildPendingChains` options, `SyncQueue.getPendingChains(deviceId, …)`, `PushScheduler.make(deviceId, config)`); the middleware's caller type `CurrentUser { sub, email? }` (`SyncRpcMiddleware.ts:14`) becomes a type parameter (I03, PR136, replaces it with `Authenticated`).
- Push selectors as data (`PushSettings`, `StandingScope` → named selectors with priorities): T13's (PR133), not this PR's; this PR moves `PushScheduler.ts` as is.
- The model to follow: T44a's packages (`docs/plans/threads/0.1/PR84-store-packages.md`) and their `package.json`s.
- The key-value package already exists (PR114 built it as a package); T44b's key-value half is done.

### Builds on

- **PR128** (T12 (second half)): One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`.

## Todos covered

### T44b. Workspace packages for the key-value store and sync

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** L · **depends on** T44a, T31, T12; DR-25 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md) (T44, T42)
- **Also (second-pass scope note):** Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal`
- **Also (Alchemy amendment):** Add `graph-eventstore-alchemy` to the workspace layout with no dependency from any other package on it
- **Review round 2:** Deletes the legacy sync code its packages replace (DR-15); nothing is kept for RouteLab.
- **0.2 PR sequence (2026-12-13):** the key-value package `graph-eventstore-kv` is built by T31 directly (PR114), so T44b builds the sync package only and no longer depends on T31.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied; the plan entry above and this file's Scope win where they differ, and line numbers in it predate 0.1's moves: use the ones under Context):

#### T44. Workspace packages: stores and sync

- **Goal:** `graph-eventstore-postgres`, `-sqlite`, `-kv`, `-sync` exist as packages.
- **Deployment boundary (L01, DR-09):** [`../decisions/2026-12-deployment-boundary.md`](../../../decisions/2026-12-deployment-boundary.md): `graph-eventstore-alchemy` joins the workspace with no package depending on it, and no other package imports Alchemy.
- **Files:** `packages/graph-eventstore-postgres/` (from `src/store-postgres/`), `-sqlite/`, `-kv/`, `-sync/`
  (`protocol/`: `SyncProtocol`, `WireChain` from `EventChain.ts` with `ChainId` and its seven unused helpers
  deleted, the wire id helpers from `EventHash.ts`, `SyncRpc`, the middleware with the caller type as a parameter
  instead of `CurrentUser { sub, email }`; `hub/`: `SyncServer`, `SyncRpcServer`; `device/`: `SyncClient`,
  `PushScheduler`, `Replicator`, `ReplicationStream`, `StreamState`, `PendingChains`, `LocalOnly`); each with its
  `package.json` (driver as a peer dependency: `@effect/sql-pg` and `pg`; `@effect/sql-sqlite-node`; none),
  `tsup.config.ts`, `tsconfig.json`; `pnpm-workspace.yaml`.
- **In scope:** moves and import rewrites. In sync: `RPC_PROTOCOL_HEADER` and the span attribute prefix become
  options with neutral defaults (`x-ges-rpc`, `ges.sync.*`); `PushSettings` and `StandingScope` become a list of
  named selectors with priorities supplied by the caller; `deviceId` becomes `origin`.
- **Depends on:** T41, T42, T43.
- **Done when:** core's `package.json` has no SQL or RPC dependency; each package builds and runs its tests alone
  (`pnpm --filter <pkg> test`); the conformance suite runs from each store package.
- **Size:** L. **Risk:** medium.

## Decisions that bind it

- **DR-25** **(recommended, not yet accepted)** — Field names of sync wire changes: `deviceId` → `origin`, push selectors as data, neutral header names (`x-ges-rpc`, `ges.sync.*`), as written in T44's body. (`docs/decisions/README.md` DR-25 (recommended); [decision card](decision-card.md#dr-25-field-names-of-the-sync-wire-in-t44b))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- **DR-09** — Ports and a manifest, never Alchemy in the core. (`docs/decisions/2026-12-deployment-boundary.md`)
- **DR-71** — The root entry point holds what a model author uses; the store contract is `graph-eventstore/store`. (`docs/decisions/2026-12-api-ergonomics.md`; DR-71 (decided 2026-12-12))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `packages/graph-eventstore-sync/` (`protocol/`: `SyncProtocol`, `SyncRpc`, the middleware, `WireChain` from `EventChain.ts` with its unused helpers deleted; `hub/`: `SyncServer`, `SyncRpcServer`; `device/`: `SyncClient`, `PushScheduler`, `Replicator`, `ReplicationStream`, `StreamState`), its `package.json` (peers `effect`, `graph-eventstore`), build and test config, README, API report; entry points `graph-eventstore-sync` (the protocol and the `Hub` client), `/hub`, `/device` (namespaces; no symbol exported from two entries).
- The core keeps `SyncPorts.ts` (with `Hub` from PR128), `PendingChains.ts`, `Replication.ts`, `LocalOnly.ts`; an export that reaches no entry point is removed or marked `@internal`.
- DR-25's renames on the wire and in the API; the spec bumped (a new version; the previous one stays in the window through an adapter, and its recorded traffic replays).
- Sync tests move with their code; the conformance suite still runs from each store package.
- `docs/architecture/module-restructure.html` updated; `graph-eventstore-alchemy` stays depended on by nothing (the Alchemy amendment); the import-cycle and dist-smoke checks cover the new package.

**Out (other PRs or later milestones; do not start them):**

- Behaviour changes beyond the renames (PR133, PR134 and the admission PRs come after)

## Done when

- `grep -rln "SyncServer\|SyncClient\|PushScheduler\|Replicator" packages/graph-eventstore/src` finds nothing but comments; `graph-eventstore`'s `package.json` has no RPC dependency it did not have before.
- `pnpm --filter graph-eventstore-sync test` passes alone; `pnpm pack-smoke` packs it.
- `grep -rn "routelab\|deviceId" packages/*/src` finds nothing.
- Plan: "Done in PR132" under T44b.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone

## Files likely touched

`packages/graph-eventstore-sync/**` (new), the moved files and their tests, `packages/graph-eventstore/src/{index,store,internal/index}.ts`, the store packages (`deviceId` → `origin`), workspace scripts, `docs/spec/sync-protocol.md`, `docs/architecture/module-restructure.html`, API reports.

## Risks and defaults

- A move-heavy PR: commit the pure moves first (`git mv`), then the renames, so review and later rebases see renames.
- PRs that touch sync and started before this one merged rebase onto it; that is expected (the README's launch notes).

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
