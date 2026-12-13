# PR146: Recorded time at the hub, the future-skew quarantine, the skewed-clock law

> **Pending owner decisions:** this PR builds on **DR-23**; through its dependencies on **DR-21** (PR113, PR122, PR128, PR140), **DR-25** (PR132), **DR-40** (PR118, PR137), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(sync): recorded time at the hub and ClockAhead quarantine, released when the hub's clock passes (TM02)`  
**Branch:** `pr/146-recorded-time`  
**Todos:** TM02  
**Depends on:** [PR117](PR117-clock-port.md), [PR140](PR140-quarantine.md)  
**Wave:** 7 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

The hub stamps each event with its own receipt time and quarantines (never refuses) an event claimed more than 5 minutes ahead of it, releasing it when the hub's clock passes the claimed time; a law shows skewed device clocks cannot win.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- §5: "The hub quarantines an event whose claimed time is more than 5 minutes ahead of its own recorded time (`ClockAhead`, an option) … It is released into the folds when the hub's clock passes its claimed time, or when a hub command accepts it. Events far in the past are accepted … but flagged in `syncProgress` when older than the device's last acknowledged sync." Round 2: `ClockAhead` quarantines, never refuses (R2A-10, DR-23).
- Recorded time is `stored.persistedAt` (`Event.ts:22`–`:25`, `StoredAt { position, persistedAt }`) on every store (T29); the hub's receipt time is its own `persistedAt`.
- PR140's quarantine (`Quarantine.accept`, exclusion); PR117's `DeviceClock` for the law's skewed devices; the test clock.

### Builds on

- **PR117** (TM01 (the code half; the acceptance is owner action OA-6)): A `Clock` for devices, corrected by NTP.
- **PR140** (SEC02 (first half: verdicts and quarantine)): Admission's verdicts and the quarantine on the hub.

## Todos covered

### TM02. Recorded time at the hub, the future-skew quarantine, the skewed-clock law

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** TM01, T29, T12 · **detail** [`architecture/threat-model.md`](../../../architecture/threat-model.md) §5
- **Review round 2:** `ClockAhead` quarantines, never refuses (R2A-10, DR-23).

**Detailed body:**

The design is in `docs/architecture/threat-model.md` §5 (quoted in part in Context): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-23** **(recommended, not yet accepted)** — Time policy: claimed versus recorded time; an event more than 5 minutes ahead of hub time is quarantined (`ClockAhead`) until the hub's clock passes it or a hub command accepts it, never refused (`threat-model.md` §5). (`docs/decisions/README.md` DR-23 (recommended); [decision card](decision-card.md#dr-23-time-policy-todo-tm01s-acceptance))
- **DR-26** — Admission judges an act's standing as of the device's last acknowledged sync; events outside it are quarantined, never dropped, until an authorized hub command accepts or rejects them. (`docs/decisions/README.md` DR-26 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `ClockAhead` as an admission step (an option `clockAhead: Duration`, default 5 minutes, `false` to disable), quarantining with reason `ClockAhead`.
- Automatic release: a hub fiber (or the next admission pass) accepts `ClockAhead` quarantines whose claimed time the hub's clock has passed, through PR140's accept path.
- Old events flagged: the acknowledgement's verdict carries `flag: "older than last sync"` and the device shows it in `syncProgress`.
- The skewed-clock law in `graph-eventstore-testing` (a `StoreLaws` or `Replicas` law): with one device's clock +10 minutes and one −1 day, every event is eventually admitted, none is refused, and a fold by `(occurredAt, id)` over the admitted set equals the fold with correct clocks once released.
- A lint (`DomainLint.ts` or `Rules` lint) flagging folds that use `occurredAt` as authority over other writers, as §5 recommends.

**Out (other PRs or later milestones; do not start them):**

- NTP itself (PR117)

## Done when

- Tests with the test clock: a +10 min event is quarantined, released after 10 minutes, and joins the folds; a −1 day event is admitted and flagged; the law passes.
- Plan: "Done in PR146" under TM02.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore-sync/src/hub/{Admission,Quarantine}.ts`, `packages/graph-eventstore-testing/src/laws/`, `packages/graph-eventstore/src/DomainLint.ts` (or the rules lint), tests, `docs/spec/sync-protocol.md`.

## Risks and defaults

- The 5 minutes are DR-23's (recommended).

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
