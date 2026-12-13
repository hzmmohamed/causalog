# PR148: Convergence and rules under merge through the real sync path

> **Pending owner decisions:** this PR builds on **DR-22**; through its dependencies on **DR-21** (PR113, PR122, PR128, PR133, PR140), **DR-25** (PR132, PR133), **DR-40** (PR118, PR136, PR137, PR138), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `test(laws): convergence and rules under merge through the real hub and device (V11)`  
**Branch:** `pr/148-sync-convergence`  
**Todos:** V11  
**Depends on:** [PR145](PR145-admission-checks.md), [PR133](PR133-sync-device.md)  
**Wave:** 8 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

What `Verify` says about convergence and rules under merge with in-memory replicas also holds when the replicas are a real hub and devices talking through `graph-eventstore-sync` with admission on: the same histories converge to the same answers, and each rule's `underMerge` classification is confirmed.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- V07's replicas: `Replicas.make` (`packages/graph-eventstore-testing/src/laws/Replicas.ts:284`), `Replicas.converge` (`:602`), `Replicas.classify` (`:940`), `Replicas.checkUnderMerge` (`:990`), in-memory merging; `Verify.model`'s `replicas { count, branch, budget, schedules, steps, seed }` option (`Verify.ts:111`).
- The real path: `Sync.hub` (PR137) with admission (PR140, PR145), the device worker (PR133) over `Hub.inProcess`, devices on the memory and key-value stores.
- Admission may quarantine or refuse: the law's generated histories use `device`-class tags with permissive application functions, plus one case where a refusal is expected and the law accounts for it.

### Builds on

- **PR145** (SEC02 (second half: the checks and budgets)): Admission's checks: authentication, budgets, write authority, standing, path agreements, canonical form.
- **PR133** (T13): Sync device: backoff on retryable verdicts, honest idle, refused and quarantined chains, push selectors as data.

## Todos covered

### V11. Convergence and rules under merge through the real sync path

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** V07, T12, SEC02 · **detail** this plan

**Detailed body:**

The design is in this plan (the entry above); V07's design in `docs/plans/threads/0.1/PR73-replicas-1.md` and `PR76-rules-under-merge.md`: read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-26** — Admission judges an act's standing as of the device's last acknowledged sync; events outside it are quarantined, never dropped, until an authorized hub command accepts or rejects them. (`docs/decisions/README.md` DR-26 (decided 2026-12-11))
- **DR-22** **(recommended, not yet accepted)** — The threat model and admission budgets (`docs/architecture/threat-model.md`, as amended in round 2); the budgets are options whose defaults are stated there (2,000 events a chain, 64 ancestors deep inside a chain, 10,000 parked events a device, 8 MB a request). (`docs/decisions/README.md` DR-22 (recommended); [decision card](decision-card.md#dr-22-the-threat-model-and-admission-budgets-todo-sec01))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- A replica transport option for `Replicas` (`transport: "merge" | "sync"`), where `"sync"` runs each replica as a device of one hub and merges by syncing; `Verify.model`'s `replicas` option passes it through.
- The company example's rules checked under both transports in a test; results equal.
- A divergence between the transports is reported as a `Diverged` with both answers.

**Out (other PRs or later milestones; do not start them):**

- New rules or rule kinds

## Done when

- Under `"sync"`, `Replicas.converge` and `checkUnderMerge` give the same results as under `"merge"` for the company model and the library fixture; a test with a deliberately broken hub (drops a chain) is caught.
- Plan: "Done in PR148" under V11.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)

## Files likely touched

`packages/graph-eventstore-testing/src/laws/Replicas.ts`, `Verify.ts`, tests; possibly `packages/graph-eventstore-sync` test helpers.

## Risks and defaults

- The same packaging caution as PR147 (no dependency cycle between the testing and sync packages); record where the transport lives.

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
