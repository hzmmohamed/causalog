# PR163: Materialisation policies, the Materialize surface and QueryBoundExceeded

**PR title:** `feat(query): materialisation policies, the Materialize surface and QueryBoundExceeded (Q07, first half)`  
**Branch:** `pr/163-materialisation-policies`  
**Issue:** [#202](https://github.com/hzmmohamed/causalog/issues/202)  
**Todos:** Q07 (first half)  
**Depends on:** [PR158](PR158-projector-runtime.md)  
**Wave:** 3 · **Size:** M+ (1½ d)  
**Unblocks:** [PR168](PR168-projection-packages.md), [PR169](PR169-sql-accelerator.md), [PR175](PR175-declared-as-queries.md), [PR176](PR176-freshness-per-query.md), [PR184](PR184-materialisation-deploy.md)

This file is a complete brief for one pull request of milestone 0.3 (materialisation and serverless) of causalog. It assumes nothing but the repository and the issue.

## Goal

A query can declare a materialisation policy (`lazy`, `warmOnActivity`, `alwaysWarm`) that runs #167's warm tables, and a query with a `bound` and no policy is refused beyond it with `QueryBoundExceeded`.

## Context: what exists today

Checked against `origin/main` at `497e84bd` (2026-12-16).

- #167 built the machinery without a public surface: `projector/Warm.ts` (862 lines: warm tables from a reducer fold, `Warm.projector`, `Warm.reads`), `src/WarmFolds.ts` (internal; `Queries.run` consults it first), `FoldCache.ts` (Q06).
- QL03b's entry: "No public API changed (`Materialize.alwaysWarm()` and the policies are Q07's)."
- `queries.md` §6: beyond `bound`, `run` fails with `QueryBoundExceeded` unless the query has a materialisation policy. Today nothing refuses and `QueryBoundExceeded` does not exist (#353); `Model.ts` warns `QueryUnbounded`.

### Builds on

- **PR158** (T39): The projector runtime has one of each mechanism (one `readRangeOf(store)`, one idle advance, one lock-key expression), steps and the drain are bounded at `safeFrontier ?? head`, a failing subscription ends the projector with its error, and every option is a value.

## Todos covered

### Q07 (first half)

- **Issue:** [#202](https://github.com/hzmmohamed/causalog/issues/202); its snapshot of the plan entry is not kept up to date.
- **Plan entry:** `docs/plans/2026-12-11-rebuild-plan.md`, "#### Q07." under Milestone 0.3: dependencies, size, review notes and amendments. It wins over the issue and the detail.
- **Detail:** [`queries.md`](../../../architecture/queries.md) §6, §11: files and scope.

## Decisions that bind it

- **DR-07** (decided 2026-12-11) — The query design (`docs/architecture/queries.md`), positions included. ([register](../../../decisions/README.md))
- **DR-76** (decided 2026-12-13) — Strict fingerprints: reducer specs hashed as data; folds whose logic is a function are never persisted beyond one process. ([register](../../../decisions/README.md))
- **DR-79** (decided 2026-12-13) — A query language for the event DAG: reducers in 0.3, effect-qb for projector tables. ([register](../../../decisions/README.md))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md`.

## Scope

**In:**

- `Materialize.lazy()`, `warmOnActivity()`, `alwaysWarm()` as a `materialise` option of `Query.make`, in the query's fingerprint (DR-76); `alwaysWarm` runs `Warm.projector` under the runtime, `lazy` keeps the fold cache, `warmOnActivity` starts on first read and stops when idle.
- #353: `Queries.run` counts the events a fold reads and fails with `QueryBoundExceeded` (in the error catalogue) beyond `bound` when the query has no policy; `Model.make`'s `QueryUnbounded` warning stays.
- #354 (this PR's part): the policies are public on the core's query kit; the warm tables' runtime pieces stay where T45 (PR168) places them.

**Out (other PRs or later milestones; do not start them):**

- The SQL accelerator and the shadow read (Q07's second half, PR169).
- Declared projectors as warm queries (Q08, PR175), freshness metrics (Q09, PR176).

## Files likely touched

`packages/causalog/src/{Query,Queries,Model,WarmFolds,ErrorCatalogue}.ts`, `projector/Warm.ts`, a new `src/Materialize.ts`, tests, `api/` (reports), `docs/architecture/queries.md` §6 and §11. The README's "Files likely touched" says which other 0.3 PRs share them.

## Risks and defaults

- Default for counting toward `bound`: the events the fold read, as the reference engine counts them; a warm or cached answer reads none. Record it.
- The plan says the policies are Q07's; #353 and #354 are folded in here (README, "Reconciliation").

## Done when

No criteria block on #202 yet (checked 2026-12-16), and the plan has no done-when line for 0.3 todos. Until the owner approves a block, this PR is done when the detail's done-when holds (queries.md §6, §11 and the QL03b entry), as the plan amends it:

- A query with `Materialize.alwaysWarm()` answers from its warm table at the frontier on Postgres (16 and 17), equal to the reference over generated histories; `lazy` and `warmOnActivity` each have a test.
- A query with `bound: { events: n }` and no policy fails with `QueryBoundExceeded` on a history of n + 1 events and answers on n; with a policy it answers (#353).
- The policy is part of the query's fingerprint: changing it is a visible change in the manifest.
- The plan: a `- **First half done in PR163 (#…):**` line under Q07; Q07 done when both halves are.

**Commands.** At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store or projector touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Working rules

These are the same in every thread file of milestone 0.3.

1. **Start.** `cd ~/work/oss/graph-eventstore && git fetch origin`, then work on the branch named at the top of this file, created from the latest `origin/main` in a worktree of its own. Read this file, the plan's "For every todo" block and the todo's entry (`docs/plans/2026-12-11-rebuild-plan.md`), the issue, and the detail body linked under "Todos covered", before changing anything. Names, paths and line counts here were checked against `origin/main` at `497e84bd` on 2026-12-16; where `main` has moved since, `main` wins, and the PR body says what differed. Where the plan and an issue or a detail body differ, the plan wins.
2. **Completion criteria.** If the issue carries an approved `## Completion criteria` block, it is this PR's contract ([`docs/factory/criteria.md`](../../../factory/criteria.md)): its `fail_to_pass` tests and guards land first in a criteria PR (`Criteria for #n`), this PR only removes `.fails` from them, and the diff stays inside its `scope`. A criterion that conflicts with the plan, a spec, a decision or another criterion stops the thread: `Needs you: criterion Cn conflicts with …`; never adapt the test. Without a block, "Done when" below is the contract, and the launcher may add a block before launch.
3. **Commit as you go**, in focused commits, staging paths explicitly. Never `--no-verify`. Follow your harness's commit-attribution rule.
4. **Keep the diff to this PR.** Change only what the todos above name. A behaviour change comes with a test that fails before it. A defect found outside scope goes in the PR body (or a `needs-triage` issue), not in the diff.
5. **Plan upkeep.** Add a `- **Done in PRnnn (#GitHub number):**` line, with what was built, under each todo this PR finishes in `docs/plans/2026-12-11-rebuild-plan.md` (`- **First half done in …:**` for a half), in the same PR; `node scripts/plan-graph.ts` checks the plan. A wire change edits `docs/spec/sync-protocol.md` and bumps the protocol version (DR-21). A stored-structure change adds a numbered migration step. An API-report change adds a changeset.
6. **Owner decisions.** Every decision this PR needs is cited above. One still open or **recommended** (a box at the top says which) is built as its recommendation says only if the launcher says so; if the register (`docs/decisions/README.md`) shows the owner decided otherwise by the time you start, follow the register and say so in the PR body. Where this file gives a default, take it and record it in the PR body. A choice that is genuinely the owner's and not covered here: ask with the question tool, citing this PR's id and the `DR-…` id; never decide an owner decision alone.
7. **Installs.** Do not install or download anything this file does not name; links are often metered, so say so before a large download.
8. **Shared files.** The README's "Files likely touched" lists the files this PR shares with other 0.3 PRs. Whichever lands second rebases and keeps both changes. After PR168 (T45) merges, projector code lives in the `@causalog/projection*` packages: a brief written before the move names the old path, and the new one wins.
9. **Finish.** `git fetch origin && git rebase origin/main`; run every command under "Commands" again and get them green; push (`--force-with-lease` after a rebase of a pushed branch).
10. **Progress row.** In `docs/plans/threads/0.3/README.md`, set this PR's row of the progress table to `merged`, with the PR link and this thread's id (the row reaches `main` when the PR merges, so it is true there). If that table conflicts on rebase, keep every other row as on `origin/main` and only your row as yours.
11. **Open the PR** with `gh pr create --base main --title "<the PR title above>"`; the body says `Closes #n` for each issue this PR finishes (not for a first half), names the todo ids, links this file, lists the checks run with their summary lines (Postgres 16 and 17 for a SQL PR, and the `criteria-check` table when a block applies), every default taken from "Risks and defaults", every recommended decision it assumed, and anything left undone. Do not merge: the owner acks every merge during the factory trial.
12. **Report.** Your last message starts with one status line (`Done.`, `Needs you: <the one thing>.` or `Stopped: <why>.`), then the PR URL, the head SHA and the state of its checks.
