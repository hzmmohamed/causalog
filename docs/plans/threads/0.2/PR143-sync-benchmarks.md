# PR143: Benchmarks: sync throughput and device start-up on the key-value store

> **Pending owner decisions:** through its dependencies on **DR-21** (PR113, PR122, PR128, PR133), **DR-25** (PR132, PR133), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `perf(bench): sync throughput per device and device start-up on the key-value store, with budgets (PF02)`  
**Branch:** `pr/143-sync-benchmarks`  
**Todos:** PF02  
**Depends on:** [PR133](PR133-sync-device.md), [PR123](PR123-kv-sync-ports.md)  
**Wave:** 6 · **Size:** S (1 d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

The runtime benchmark suite gains the two 0.2 rows, with budgets: sync throughput per device (10,000 pending events to a local hub; first budget 1,000 events/s) and device start-up with 10,000 and 100,000 events in the key-value store (first budget under 1 s at 10,000).

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- The suite: `packages/graph-eventstore/bench/runtime/` (`run.ts`, `runs.ts`, `stores.ts`, `fixture.ts`, `budgets.ts`, `budgets.json`, `results.json`, `RESULTS.md`, `compare.ts`, `record.ts`); `pnpm bench:runtime`; `bench.yml` runs it nightly and on PRs (non-blocking, flags a regression over 20%); budgets are set with `node bench/runtime/record.ts --set-budgets`.
- The key-value store (PR114, PR123) and the device worker (PR133) over `Hub.inProcess` (PR128) or `Hub.rpc` over an in-process HTTP server.
- `operations.md` §4: the budgets are starting points, revised with the first measurements.

### Builds on

- **PR133** (T13): Sync device: backoff on retryable verdicts, honest idle, refused and quarantined chains, push selectors as data.
- **PR123** (T31 (second half)): The key-value store's sync ports, with honest counters.

## Todos covered

### PF02. Benchmarks: sync throughput and device start-up on the key-value store

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** S · **depends on** PF01, T13, T31 · **detail** [`architecture/operations.md`](../../../architecture/operations.md) §4
- **Review round 2:** New: the 0.2 rows split from PF01 (R2C-19).

**Detailed body:**

The design is in `docs/architecture/operations.md` §4 (the two PF02 rows, quoted in Context): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-11** — Release policy: 0.x semantics, changesets, provenance, supported runtimes, peer ranges (`docs/architecture/release.md`). (`docs/decisions/README.md` DR-11 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- Two runs in the suite: `sync.throughput` (memory hub and Postgres hub when `GES_PG_URL` is set; a device on the key-value store with 10,000 pending events; events per second until drained) and `kv.startup` (open a key-value store holding N events, first query answered).
- Results recorded; budgets set from the first run with the suite's margins; `RESULTS.md` updated; `bench.yml` runs the new rows if it needs an option.

**Out (other PRs or later milestones; do not start them):**

- Tuning (a finding over budget goes in the PR body, not the diff)

## Done when

- `pnpm bench:runtime` prints both rows; `budgets.json` and `results.json` include them; paste the rows.
- Plan: "Done in PR143" under PF02.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **Benchmarks:** `pnpm bench:runtime` (or the package's `node bench/runtime/run.ts` with the options `bench.yml` uses); paste the rows this PR adds

## Files likely touched

`packages/graph-eventstore/bench/runtime/*`, `.github/workflows/bench.yml` (if needed); the bench may import `graph-eventstore-kv` and `graph-eventstore-sync` as dev dependencies of `graph-eventstore` (workspace links, no download).

## Risks and defaults

- If importing the sync and key-value packages into `graph-eventstore`'s bench creates a cycle in the import-cycle check, put the two runs in `packages/graph-eventstore-sync/bench/` with the same runner; record it.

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
