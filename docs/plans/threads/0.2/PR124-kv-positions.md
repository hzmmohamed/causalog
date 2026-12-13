# PR124: Positions and command contexts in the key-value store

**PR title:** `feat(kv): opaque positions, captureContext and the conflict check on the key-value store (T27d)`  
**Branch:** `pr/124-kv-positions`  
**Todos:** T27d  
**Depends on:** [PR114](PR114-kv-store-package.md)  
**Wave:** 2 · **Size:** M (1 d)  
**Unblocks:** [PR142](PR142-backup-watermark.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

The key-value store answers the positions contract and runs commands: opaque `Position`s that refuse another instance's, `captureContext` and the optimistic conflict check, so every `it.fails("T27d")` left by PR114 passes.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- Positions (`packages/graph-eventstore/src/Position.ts`): `Position` is a branded string (`:19`); `PositionFromAnotherInstance` (`:51`), `PositionAhead` (`:73`); `encodePosition`/`decodePosition`/`ownPositions` are internal helpers the SQL stores use (`./internal`).
- How the SQL stores did it: T27b (`docs/plans/threads/0.1/PR69-positions-postgres.md`) and T27c (`PR72-positions-sqlite.md`); the contract and memory: T27a (`PR65`, `PR67`). Read their briefs' scope for the checklist.
- `captureContext(filters, options?)` (`EventStore.ts:317`) returns a `ReadContext` (`ReadContext.ts`); `ContextReads.ts` and `CommandBuilder.ts` use it; the conflict check is in the append plan (`AppendPlan.ts`).
- PR114 left `it.fails("T27d")` marks in `graph-eventstore-kv`'s conformance run.

### Builds on

- **PR114** (T31 (first half)): The key-value store, rebuilt on the 0.1 contract, as the package `graph-eventstore-kv`.

## Todos covered

### T27d. Positions and command contexts in the key-value store

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** T27a, T31 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md) (T27)

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied; the plan entry above and this file's Scope win where they differ, and line numbers in it predate 0.1's moves: use the ones under Context):

#### T27. Positions in the contract and in all four stores

- **Goal:** implement T26; commands run on the key-value store.
- **Files:** `Cursor.ts` → `Position.ts`; `FineGrainedContext.ts` → `ReadContext.ts`; GESC; the read and
  conflict-check paths of the four stores; `ContextReads.ts`; `CommandBuilder.ts` (only where it reads
  `atSequence` and `lastSequenceNumber`); `InMemoryProjector.ts`; `SyncServer.ts` (cursors); `projector/*` call
  sites of `queryStream(filters, max, from)`; conformance suite.
- **In scope:** as designed. Sequence-number overloads stay available on stores that provide `Sequenced`
  (introduced as a type here, moved in T28). The key-value store implements `captureContext` and the conflict
  check; `KVGraphEventStore.test.ts`'s cases that pin the die are replaced.
- **Depends on:** T26, T21, T23, T24. **Blocks:** T28.
- **Done when:** `advisoryReadContract` and the conflict cases run on all four stores with no capability skip;
  `CommandBuilder.test.ts` runs on the key-value store.
- **Size:** XL. **Risk:** high. Split by store if needed: contract plus memory first, then one pull request per
  store, with the old positional arguments kept until the last one lands.

## Decisions that bind it

- **DR-07** — The query design (`docs/architecture/queries.md`), which also settles positions and commit tokens. (`docs/decisions/README.md` DR-07 (decided 2026-12-11))
- **DR-A** — The four store contract rules (missing parent refused; opaque positions; explicit filter combinators; SQLite decodes). (`docs/decisions/2026-12-contract-rules.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- Positions on the key-value store (an instance id in the layout meta key; positions from the store's sequence); `captureContext`; the conflict check on append; every T27d mark removed.
- `CommandBuilder.test.ts`'s cases (or the conformance command cases) run on the key-value store.
- The company example's day runs on the key-value store in a test (it runs on memory today: `examples/company/test/day.test.ts`).

**Out (other PRs or later milestones; do not start them):**

- Layout migration (PR129)

## Done when

- No `it.fails` left in the key-value package's conformance run; the advisory-read and conflict cases run with no capability skip.
- Plan: "Done in PR124" under T27d.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone

## Files likely touched

`packages/graph-eventstore-kv/src/**`, its tests, `examples/company/test/` (one test).

## Risks and defaults

- The instance id must change on restore (`operations.md` §1); a restore from a snapshot is a new instance. T51 (PR142) relies on it: write the test now.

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
