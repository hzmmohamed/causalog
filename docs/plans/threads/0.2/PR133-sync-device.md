# PR133: Sync device: backoff on retryable verdicts, honest idle, refused and quarantined chains, push selectors as data

> **Pending owner decisions:** this PR builds on **DR-21**, **DR-25**, still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `fix(sync): the device worker backs off, reports storage failures, records refusals, selects by data (T13)`  
**Branch:** `pr/133-sync-device`  
**Todos:** T13  
**Depends on:** [PR132](PR132-sync-package.md)  
**Wave:** 5 · **Size:** M+ (1½ d)  
**Unblocks:** [PR141](PR141-alias-table.md), [PR142](PR142-backup-watermark.md), [PR143](PR143-sync-benchmarks.md), [PR147](PR147-evolution-law.md), [PR148](PR148-sync-convergence.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

The device's sync worker tells the truth and never spins: retryable verdicts back off, a storage failure is a failure (not idle), a refused or quarantined chain is recorded with its reason and never re-offered forever, and which events to push first is declared as data.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- In the sync code (in `packages/graph-eventstore-sync/` since PR132; the file names below are as PR132 left them, under its `protocol/`, `hub/` and `device/` folders): `SyncClient.ts`: `WorkerConfig { batchSize, maxEventsPerBatch, concurrency, idleInterval }` (`concurrency` never read), `SyncHealth`, `backoffFor(failures) = min(30_000, 2_000 * 2 ** min(failures-1, 4))`, `PushCycle = Idle | Sent | Unreachable`, `pushOnce` (a `nextBatch` error is logged and treated as none: the dishonest idle), `DrainStop = "DONE" | "UNREACHABLE" | "DEADLINE"`, `drainPending`, `SyncWorkerLive`; `Date.now()` near the old `:542`, `:607`, `:625`.
- `PushScheduler.ts`: `PushSettings { activeSurvey, liveLocation, backlogInBackground }` and `StandingScope { descriptor, kind: "activeSurvey" | "liveLocation" }` (application names in the library); `PushSelector` declared and unused; `make(origin, config)`; a scoped descriptor dies ("no store selects pending chains by scope", the old `PushScheduler.ts:306`).
- `SyncOutcome = { _tag: "Synced" }` (`packages/graph-eventstore/src/SyncPorts.ts:379`); `recordSyncOutcome(eventIds, outcome)` on every store (memory `EventStoreMemory.ts:1057`; Postgres wires it to `markEventsSynced` ignoring the outcome, `packages/graph-eventstore-postgres/src/Store.ts:111`–`:116`; SQLite `Store.ts:96`–`:101`; key-value from PR123).
- PR122's per-event verdicts (`admitted`, `quarantined`, `refused`) and the hub commit token; PR128's `Hub` port.
- Round 2 (R2A-31): a chain refused or quarantined at admission is shown in `syncProgress` with its reason and is never re-offered forever.

### Builds on

- **PR132** (T44b): The workspace package `graph-eventstore-sync`; the legacy sync code goes.

## Todos covered

### T13. Sync device: worker backoff, honest idle, tests

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** T12 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`; batch-only submit; `SyncRpc.ts` derives its payloads from `SyncProtocol.ts`; push selectors as data
- **Review round 2:** Done when also: a chain refused or quarantined at admission is shown in `syncProgress` with its reason and is never re-offered forever (R2A-31).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied; the plan entry above and this file's Scope win where they differ, and line numbers in it predate 0.1's moves: use the ones under Context):

#### T13. Sync device: worker backoff, honest idle, tests

- **Goal:** fix `B16` on the device side.
- **Files:** `SyncClient.ts`, `PushScheduler.ts` (only where `nextBatch` errors are mapped), new
  `src/test/SyncClient.test.ts`.
- **In scope:** a cycle whose verdicts are all retryable backs off (use the server's `retryAfterMs` when present,
  else an exponential schedule with a cap); a storage failure in `nextBatch` is reported as a failure in
  `SyncHealth`, not as `Idle`; `drainPending` then stops with a failure reason, not `DONE`. Use the Effect clock
  instead of `Date.now()` (lines near 542, 607, 625). Delete `WorkerConfig.concurrency` (never read),
  `RemoteEventSender.submit` and the single-chain request, `TransportNotConnectedError`, `PushSelector`.
- **Out of scope:** `Replicator` (T14).
- **Depends on:** T12 if run after it (pairing by `chainId`); otherwise parallel, rebase expected in
  `SyncClient.ts`.
- **Done when:** tests against a stub `Sender` and the memory store cover: acknowledgement marks synced; rejection
  records a failure; retryable verdicts back off (test clock); storage failure is not idle; `drainPending` stops
  on each `DrainStop` reason.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-21** **(recommended, not yet accepted)** — Sync protocol versioning: one normative spec (`docs/spec/sync-protocol.md`); the hub supports the current and the previous protocol version; `ProtocolTooOld` and `ProtocolTooNew` (`evolution.md` §3). (`docs/decisions/README.md` DR-21 (recommended); [decision card](decision-card.md#dr-21-sync-protocol-versioning-in-sp01))
- **DR-25** **(recommended, not yet accepted)** — Field names of sync wire changes: `deviceId` → `origin`, push selectors as data, neutral header names (`x-ges-rpc`, `ges.sync.*`), as written in T44's body. (`docs/decisions/README.md` DR-25 (recommended); [decision card](decision-card.md#dr-25-field-names-of-the-sync-wire-in-t44b))
- **DR-26** — Admission judges an act's standing as of the device's last acknowledged sync; events outside it are quarantined, never dropped, until an authorized hub command accepts or rejects them. (`docs/decisions/README.md` DR-26 (decided 2026-12-11))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `SyncOutcome` widened to `Synced { token } | Refused { reason } | Quarantined { reason }` on every store (memory, SQLite, Postgres, key-value), atomic per call; refused and quarantined events leave the pending set and appear in `syncProgress` (a per-tag count and the reasons); the hub token is recorded so read-your-writes after sync works (`{ after: token }` against the hub).
- Retryable verdicts back off with the hub's `retryAfterMs` when present, else the exponential schedule with a cap; a storage failure in `nextBatch` is a failure in `SyncHealth`, and `drainPending` stops with a failure reason.
- The Effect clock instead of `Date.now()`; delete `WorkerConfig.concurrency`, `PushSelector`.
- Push selectors as data (DR-25): `PushScheduler.make(origin, { selectors: [{ name, filter, priority, window? }], deadline })` replacing `PushSettings`/`StandingScope`; `getPendingChains` takes an optional filter, implemented on every store (the six scoped scheduler cases that left with KV00 come back as conformance cases).
- Tests against `Hub.inProcess` and a stub hub, the memory store and the test clock: acknowledgement marks synced; refusal records it and stops re-offering; quarantine likewise; retryable verdicts back off; storage failure is not idle; `drainPending` stops on each reason; a selector with a higher priority is pushed first.
- The spec if the wire changes (it should not).

**Out (other PRs or later milestones; do not start them):**

- The replicator (PR134)
- Deleting synced events below a watermark (PR142)

## Done when

- The tests above; `grep -rn "Date.now()\|activeSurvey\|liveLocation" packages/graph-eventstore-sync/src` finds nothing.
- Plan: "Done in PR133" under T13.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore-sync/src/device/{SyncClient,PushScheduler}.ts`, `packages/graph-eventstore/src/{SyncPorts,EventStoreMemory,PendingChains}.ts`, the store packages' sync files, conformance `pendingChainsContract`, tests.

## Risks and defaults

- Default: refused and quarantined events stay stored on the device, marked, never deleted by sync; record it.
- The filter on `getPendingChains` reuses the filter compilers of each store (`Filter` expressions), not a new language.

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
