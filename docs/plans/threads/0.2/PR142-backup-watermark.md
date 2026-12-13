# PR142: Devices delete synced events only below the hub's backup-safe watermark; re-offer after a restore

> **Pending owner decisions:** this PR builds on **DR-21**; through its dependencies on **DR-25** (PR132, PR133), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(sync): the backup-safe watermark — devices delete only below it and re-offer after a restore (T51)`  
**Branch:** `pr/142-backup-watermark`  
**Todos:** T51  
**Depends on:** [PR133](PR133-sync-device.md), [PR124](PR124-kv-positions.md)  
**Wave:** 6 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A device never deletes an event the hub could lose in a restore, and after a restore (a new hub instance id) it re-offers what the hub lacks, so no event is lost.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- `operations.md` §1: "A device deletes a synced event (retention, storage classes) only when the hub has confirmed it is below the hub's **backup-safe watermark**: a position the hub declares durable in its backups (at least the point-in-time-recovery window behind its head). After a restore (a new instance id seen in the handshake), a device re-offers every event it holds above the watermark it last received, and the hub takes what it lacks."
- Round 2: the restore test uses a store-level snapshot (in memory: copy, wipe, restore under a new instance id); the export-based drill is BK01's (0.3).
- `Prunable.deleteEvents` refuses `PENDING`; a synced event may be deleted today with no watermark check (`EventDeletion.ts`).
- The handshake (PR113) returns `hubInstance`; positions carry the instance (PR124 on key-value).

### Builds on

- **PR133** (T13): Sync device: backoff on retryable verdicts, honest idle, refused and quarantined chains, push selectors as data.
- **PR124** (T27d): Positions and command contexts in the key-value store.

## Todos covered

### T51. Devices delete synced events only below the hub's backup-safe watermark; re-offer after a restore

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** T13, T27d · **detail** [`architecture/operations.md`](../../../architecture/operations.md) §1
- **Review round 1:** B-13.
- **Review round 2:** Its restore test uses a store-level snapshot (in memory); the export-based drill is BK01's (R2A-24).

**Detailed body:**

The design is in `docs/architecture/operations.md` §1 ("Devices and restores", quoted in Context): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-21** **(recommended, not yet accepted)** — Sync protocol versioning: one normative spec (`docs/spec/sync-protocol.md`); the hub supports the current and the previous protocol version; `ProtocolTooOld` and `ProtocolTooNew` (`evolution.md` §3). (`docs/decisions/README.md` DR-21 (recommended); [decision card](decision-card.md#dr-21-sync-protocol-versioning-in-sp01))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- The hub declares `backupSafe` (a position) in the handshake and in acknowledgements; a hub option `backupSafe: (head) => Effect<Position>` with a default (the head minus a configured window).
- The device records the latest `backupSafe` per hub instance; `deleteEvents` of a synced event above it is refused (`ABOVE_BACKUP_WATERMARK`, a new refusal reason) on device stores (memory, key-value, SQLite).
- A new hub instance in the handshake makes the device mark every synced event above the last watermark as pending again (re-offer).
- The test: hub and two devices sync; the hub is snapshotted, more syncs, the hub is restored from the snapshot under a new instance id; devices reconnect; every event is present on the hub.

**Out (other PRs or later milestones; do not start them):**

- Export and import (BK01, 0.3)

## Done when

- The test above; the refusal reason in the conformance delete contract; spec bumped if the handshake changed.
- Plan: "Done in PR142" under T51.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore-sync/src/{protocol,hub,device}/`, `packages/graph-eventstore/src/{EventDeletion,StoreErrors,EventStoreMemory}.ts`, the device stores, tests, `docs/spec/sync-protocol.md`.

## Risks and defaults

- Default window for the default `backupSafe`: the head itself on memory (tests) and a required option on SQL hubs (no silent default for production); record it.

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
