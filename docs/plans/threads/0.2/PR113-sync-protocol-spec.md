# PR113: The sync protocol spec, a version in the handshake, the support window

> **Pending owner decisions:** this PR builds on **DR-21**, still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `docs(spec)+feat(sync): the sync protocol as version 1, a Handshake RPC, the support window (SP01)`  
**Branch:** `pr/113-sync-protocol-spec`  
**Todos:** SP01  
**Depends on:** nothing in 0.2 (every 0.1 dependency has merged)  
**Wave:** 1 · **Size:** M+ (1½ d)  
**Unblocks:** [PR122](PR122-hub-results.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

Write today's sync wire down as **version 1** of a normative spec, `docs/spec/sync-protocol.md`, and make the version real: a handshake that carries the protocol version, the registry fingerprint and revisions and the id format version, and a hub that answers the current and the previous version and refuses others with `ProtocolTooOld` or `ProtocolTooNew`. Every later wire change (PR122, PR128, PR132, PR140, PR144, PR145 in this milestone) edits this spec and bumps the version in the same PR.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- There is no spec and no version anywhere: `packages/graph-eventstore/src/SyncProtocol.ts` (358 lines) and `packages/graph-eventstore/src/SyncRpc.ts` (117 lines) have no version field; the only version-like signal is the RPC header `RPC_PROTOCOL_HEADER = "x-routelab-rpc"` with value `RPC_PROTOCOL_EFFECT4 = "effect4"` (`SyncRpc.ts:37`, `:40`).
- The RPC group is `EventSyncRpcs` (`SyncRpc.ts:79`) with four RPCs: `SubmitBatch` (payload `{ chains, deviceId, authzMetadata?, pendingEventCount?, lastSyncedAt? }`, success `SubmitBatchResponseSchema`, error `AuthorizationError | BatchTooLargeError`), `FetchEvent`, `FetchByFilter` (limit clamped 1..100 on decode), `IsProcessed`. Middleware `SyncAuthMiddleware` (`SyncRpcMiddleware.ts:40`) provides `CurrentUser { sub, email? }`.
- Message schemas: `SubmitChainRequestSchema` (`SyncProtocol.ts:107`), `SubmitBatchRequestSchema` (`:139`), `ChainAckSchema { chainId, serverSequence, persistedAt, eventCount }` (`:160`), `ChainResultSchema` = `Ack | Error` (`:176`), `SubmitBatchResponseSchema { results, serverTime }` (`:196`); errors in `packages/graph-eventstore/src/SyncPorts.ts:40`–`:181` (`SyncErrorSchema`, nine errors); `EventChainSchema` and `PersistedEventSchema` in `packages/graph-eventstore/src/EventChain.ts`.
- Result pairing today: `SyncServer.processBatch` returns results in dependency order while `SyncClient.pushOnce` pairs `results[i]` with `batch[i]` (a known defect; PR122 fixes it). Write v1 as the wire **is**, and record the defect in the spec's "Known defects of version 1" list so PR122's bump is visible.
- The registry fingerprint is `Registry.fingerprint(registry)` (`packages/graph-eventstore/src/Registry.ts:89`); per-tag revisions are `EventRegistry` definitions' `revision` (`EventRegistry.ts:308`); the id format version is `ID_FORMAT_VERSION = 1` (`Migrations.ts:26`).
- Sync code is outside every published entry point (DR-15, T43): a wire change here breaks no published API.

## Todos covered

### SP01. The sync protocol spec, a version in the handshake, the support window

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** DR-21 · **detail** [`architecture/evolution.md`](../../../architecture/evolution.md) §3
- **Review round 1:** Every later todo that changes the wire (T12, SEC02, SC07, P08, BL09, I12, PD04) edits the spec and bumps the version in the same pull request.

**Detailed body:**

The design is in `docs/architecture/evolution.md` §3 (read it whole; it is 17 lines) and `docs/architecture/module-map/06-sync.md` (today's wire, field by field): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-21** **(recommended, not yet accepted)** — Sync protocol versioning: one normative spec (`docs/spec/sync-protocol.md`); the hub supports the current and the previous protocol version; `ProtocolTooOld` and `ProtocolTooNew` (`evolution.md` §3). (`docs/decisions/README.md` DR-21 (recommended); [decision card](decision-card.md#dr-21-sync-protocol-versioning-in-sp01))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `docs/spec/sync-protocol.md`: normative, in the style of `docs/spec/event-id.md`: transport (Effect RPC over HTTP, the header), the handshake, each RPC, each message schema with its JSON encoding (dates as ISO strings, ids as `EventIdSchema`, payloads as the encoded payload the id hashed), the error union, the pairing of results to chains, the version history table (v1 = today) and the support window.
- A `Handshake` RPC in `EventSyncRpcs`: request `{ protocolVersion, registry: { fingerprint, revisions }, idFormat, origin? }`, response `{ protocolVersion, minimumVersion, hubInstance, serverTime }`; a version outside the window fails with `ProtocolTooOld { minimum }` or `ProtocolTooNew { maximum }` (new tagged errors in `SyncProtocol.ts`, added to the spec and the error catalogue if sync errors are catalogued). `PROTOCOL_VERSION = 1` and `MINIMUM_PROTOCOL_VERSION = 1` exported from `SyncProtocol.ts`.
- Every other RPC carries the negotiated version (a header the middleware reads, `x-ges-protocol`) and is refused outside the window, so a device that skipped the handshake cannot slip through.
- Recorded traffic: a fixture directory `packages/graph-eventstore/src/test/sync-traffic/v1/` of recorded request/response pairs (JSON) for each RPC, captured by a small test helper, and a test that replays every fixture of the previous version against the current hub and checks the responses decode. With one version, the test replays v1 against v1; it is the harness PR122 onward uses.
- A fuzz test of the sync decoders with `fast-check` (already a dev dependency of `graph-eventstore`) generating malformed messages from the schemas: every one decodes to a typed error, none throws (`operations.md` §5).

**Out (other PRs or later milestones; do not start them):**

- Any change to what today's RPCs mean (PR122 onward)
- `deviceId` → `origin` and neutral header names (DR-25, PR132): the handshake's `origin` field is new and optional here; `SubmitBatch` keeps `deviceId` until PR132
- Registry fingerprints as a skew rule (PR144): the handshake carries them; nothing reads them yet

## Done when

- `docs/spec/sync-protocol.md` exists, describes every RPC and schema of `SyncRpc.ts`/`SyncProtocol.ts`/`SyncPorts.ts` as they are, and its version table says v1.
- Tests: a handshake at v1 succeeds; at v0 fails with `ProtocolTooOld { minimum: 1 }`; at v2 with `ProtocolTooNew { maximum: 1 }`; `SubmitBatch` without the version header fails the same way; the recorded-traffic replay passes; the fuzz test passes.
- The plan gains "Done in PR113" under SP01; the plan's "For every todo" rule about the spec now points at an existing file.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)

## Files likely touched

`docs/spec/sync-protocol.md` (new), `packages/graph-eventstore/src/SyncProtocol.ts`, `packages/graph-eventstore/src/SyncRpc.ts`, `packages/graph-eventstore/src/SyncRpcServer.ts`, `packages/graph-eventstore/src/SyncRpcMiddleware.ts`, `packages/graph-eventstore/src/SyncClient.ts` (send the header), `packages/graph-eventstore/src/test/SyncRpc.test.ts`, new `packages/graph-eventstore/src/test/SyncHandshake.test.ts`, `packages/graph-eventstore/src/test/sync-traffic/`.

## Risks and defaults

- Default: the version travels in a header on every RPC and in the handshake body; record it in the PR body.
- The spec describes the wire, not the code: no TypeScript type names as the definition of a field; give the JSON shape.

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
