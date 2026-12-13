# PR141: The alias table on every store, and on devices

> **Pending owner decisions:** this PR builds on **DR-24**, **DR-21**; through its dependencies on **DR-25** (PR132, PR133), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(rewrite): the alias table — getById(old) answers the new event with aliasOf, on every store and synced (RW02, second half)`  
**Branch:** `pr/141-alias-table`  
**Todos:** RW02 (second half)  
**Depends on:** [PR120](PR120-rewrite-plan.md), [PR114](PR114-kv-store-package.md), [PR133](PR133-sync-device.md)  
**Wave:** 6 · **Size:** M+ (1½ d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

After a rewrite is swapped in, old ids still resolve (`getById(old)` returns the new event with `aliasOf: old`) on the hub and on every device, which applies the same map or receives the rewritten events.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- PR120's `Rewrite.plan`, `apply`, `verify` (memory).
- `getById` (`EventStore.ts:304`, type `GetById<Reg>`); stores: memory, Postgres, SQLite, key-value (PR114).
- The layout record: each store's layout meta (`StoreLayout { version, idFormat }`, `Migrations.ts:29`); a rewrite is recorded there with its transform's name (§5).
- Devices sync through `graph-eventstore-sync` (`device/`), with PR133's outcomes; the handshake (PR113) can carry an alias-map version.

### Builds on

- **PR120** (RW02 (first half)): `Rewrite.plan`: a rewritten history, verified by re-hashing and the query law.
- **PR114** (T31 (first half)): The key-value store, rebuilt on the 0.1 contract, as the package `graph-eventstore-kv`.
- **PR133** (T13): Sync device: backoff on retryable verdicts, honest idle, refused and quarantined chains, push selectors as data.

## Todos covered

**This PR's part:** Applying a verified rewrite for real: the alias table in every store, `getById(old)` with `aliasOf`, the layout record naming the rewrite, and the map synced to devices.

### RW02. `Rewrite.plan` and the alias table, verified by re-hashing and the query law

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** L · **depends on** RW01, T18, T29, Q02 · **detail** [`architecture/evolution.md`](../../../architecture/evolution.md) §5

**Detailed body:**

The design is in `docs/architecture/evolution.md` §5: read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-24** **(recommended, not yet accepted)** — History rewrites keep old ids resolvable as aliases (`evolution.md` §5); rewrites derive salts deterministically from a rewrite key. (`docs/decisions/README.md` DR-24 (recommended); [decision card](decision-card.md#dr-24-history-rewrites-todo-rw01))
- **DR-21** **(recommended, not yet accepted)** — Sync protocol versioning: one normative spec (`docs/spec/sync-protocol.md`); the hub supports the current and the previous protocol version; `ProtocolTooOld` and `ProtocolTooNew` (`evolution.md` §3). (`docs/decisions/README.md` DR-21 (recommended); [decision card](decision-card.md#dr-21-sync-protocol-versioning-in-sp01))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- An alias table on every store (`old → new`), written by `Rewrite.swap(store, plan)`; `getById(old)` answers the new event with `aliasOf: old` (a field on the answer, typed).
- The layout record names each applied rewrite (transform name, rewrite id, time).
- Sync: the hub announces its alias-map version in the handshake; a device behind fetches the map (`FetchAliases` RPC) and applies it locally (rewriting the events it holds by the same deterministic plan, or replacing them with the hub's), then continues; spec bumped.
- Tests: on each store, a swapped rewrite answers old ids; a device holding old events syncs after the hub's rewrite and ends with the new events, its pending events rewritten and pushed under their new ids.

**Out (other PRs or later milestones; do not start them):**

- Rewriting a live store without the copy-and-swap
- RouteLab's migration tool (RL10)

## Done when

- The tests above; the spec at its new version with the previous version's traffic replaying.
- Plan: "second half done in PR141" under RW02; RW02 done.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone

## Files likely touched

`packages/graph-eventstore/src/{Rewrite,EventStore,EventStoreMemory}.ts`, the store packages, `packages/graph-eventstore-sync/src/{protocol,hub,device}/`, migrations, tests, `docs/spec/sync-protocol.md`.

## Risks and defaults

- Default: a device applies the map itself when the transform is registered on the device, and otherwise refetches the rewritten events; record it.
- A device's pending events whose parents were rewritten must be rewritten before push (their ids change); test it.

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
