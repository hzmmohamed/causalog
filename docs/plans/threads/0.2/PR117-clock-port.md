# PR117: A `Clock` for devices, corrected by NTP

> **Pending owner decisions:** this PR builds on **DR-23**, still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(time): an NTP-corrected Clock layer for devices, and no Date.now() in commands (TM01)`  
**Branch:** `pr/117-clock-port`  
**Todos:** TM01 (the code half; the acceptance is owner action OA-6)  
**Depends on:** nothing in 0.2 (every 0.1 dependency has merged)  
**Wave:** 1 · **Size:** S (½ d)  
**Unblocks:** [PR146](PR146-recorded-time.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

Devices read time from an Effect `Clock` corrected by an NTP offset, and nothing in the library's command, append or sync path reads `Date.now()` directly.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- Effect's `Clock` service (`effect/Clock`) is what `DateTime.now` and `Clock.currentTimeMillis` read; a layer can replace it.
- `threat-model.md` §5: commands read time from `Clock`, never `Date.now()`; devices provide an NTP-corrected `Clock` (RouteLab's `effect-ntp` is the model; this repository does not depend on it and needs no RouteLab source).
- Known direct reads: grep `Date.now()` and `new Date()` in `packages/*/src` (non-test). `SyncClient.ts` near `:542`, `:607`, `:625` is T13's (PR133); leave those to it and list them in the PR body.

## Todos covered

### TM01. Time policy accepted; a `Clock` port with an NTP-corrected device implementation

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** S · **depends on** DR-23 · **detail** [`architecture/threat-model.md`](../../../architecture/threat-model.md) §5

**Detailed body:**

The design is in `docs/architecture/threat-model.md` §5 ("Clocks"): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-23** **(recommended, not yet accepted)** — Time policy: claimed versus recorded time; an event more than 5 minutes ahead of hub time is quarantined (`ClockAhead`) until the hub's clock passes it or a hub command accepts it, never refused (`threat-model.md` §5). (`docs/decisions/README.md` DR-23 (recommended); [decision card](decision-card.md#dr-23-time-policy-todo-tm01s-acceptance))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `packages/graph-eventstore/src/DeviceClock.ts`: `DeviceClock.layer({ offset })` (a `Clock` that adds a measured offset to the host clock), `DeviceClock.ntp({ query, every, maxRoundTrip })` (keeps the offset fresh from an NTP-like query the application supplies as an Effect returning a server time and round trip, so no UDP or network code lives in the core), and `DeviceClock.offset` (the current estimate, for diagnostics). Exported from the root only if a model author needs it; otherwise from `graph-eventstore/store` (follow DR-71: the store-side entry).
- The offset estimate: midpoint of the round trip, rejecting samples over `maxRoundTrip`, median of the last N; documented.
- Every non-sync `Date.now()`/`new Date()` in the command and append path replaced by `Clock`/`DateTime.now`.
- Tests with `TestClock`: a layer with offset +90 s moves `DateTime.now` by 90 s; a sample with a large round trip is ignored.

**Out (other PRs or later milestones; do not start them):**

- The hub's recorded time and the `ClockAhead` quarantine (TM02, PR146)
- Sync client clock reads (T13, PR133)

## Done when

- The tests above; `grep -rn "Date.now()" packages/graph-eventstore/src --include=*.ts | grep -v /test/` lists only sync-client lines left to PR133 (named in the PR body).
- Plan: TM01's entry gains "code done in PR117; acceptance is OA-6".

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)

## Files likely touched

`packages/graph-eventstore/src/DeviceClock.ts` (new), its entry point export, the files whose `Date.now()` it replaces, `src/test/DeviceClock.test.ts`, API report.

## Risks and defaults

- Default: the NTP query is a function the application supplies (no network code in core); record it.
- If an entry-point budget (`api/budget.json`) is exceeded, put the module on `graph-eventstore/store`.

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
