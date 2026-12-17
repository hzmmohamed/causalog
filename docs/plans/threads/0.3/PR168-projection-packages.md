# PR168: Workspace packages for projection; the legacy projectors deleted

> **Pending owner decisions:** this PR builds on **DR-31** (DR-31 open; [decision card](decision-card.md)). Launch it after the owner decides, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 6).

**PR title:** `refactor: workspace packages for projection; the legacy projectors deleted (T45)`  
**Branch:** `pr/168-projection-packages`  
**Issue:** [#201](https://github.com/hzmmohamed/causalog/issues/201)  
**Todos:** T45  
**Depends on:** [PR161](PR161-leases-setup-trace.md), [PR162](PR162-step-commit-batch.md), [PR163](PR163-materialisation-policies.md), [PR164](PR164-wake-budget-ports.md), [PR152](PR152-workers-hygiene.md)  
**Wave:** 4 · **Size:** L (2 d)  
**Unblocks:** [PR175](PR175-declared-as-queries.md), [PR176](PR176-freshness-per-query.md), [PR177](PR177-aws-drain.md), [PR178](PR178-hyperdrive-drain.md), [PR179](PR179-sqlite-projection-target.md), [PR183](PR183-reactions.md)

This file is a complete brief for one pull request of milestone 0.3 (materialisation and serverless) of causalog. It assumes nothing but the repository and the issue.

## Goal

The projector code leaves the core for `@causalog/projection` (pure), `@causalog/projection-postgres`, `@causalog/projection-postgraphile` and `@causalog/projection-hosting`, each building and testing alone; the classic builders are deleted.

## Context: what exists today

Checked against `origin/main` at `497e84bd` (2026-12-16).

- Everything under `packages/causalog/src/projector/` and the lease, setup, trace and transient-error modules; `RelationalProjector.ts` (2,462 lines) and `InMemoryProjector.ts` are the classic builders.
- `effect-wide-event` (`^0.3.0`) is a dependency of the core, imported by `projector/Runtime.ts` and `RelationalProjector.ts` only. DR-31 (open) decides whether it stays.
- Review round 2: no private `legacy-projectors` package; the legacy code is deleted (DR-15).

### Builds on

- **PR161** (T40): One lease module, one setup gate with one version string, no dead tracing code, transient errors classified through `SqlError.reason`, and test helpers that take a connection from the caller.
- **PR162** (E02): A projector step stops paying one network round trip per statement.
- **PR163** (Q07 (first half)): A query can declare a materialisation policy (`lazy`, `warmOnActivity`, `alwaysWarm`) that runs #167's warm tables, and a query with a `bound` and no policy is refused beyond it with `QueryBoundExceeded`.
- **PR164** (L03): The append notification and the invocation budget are core ports (`Wake`, `Budget`), replacing RouteLab's two copies.
- **PR152** (C15): Importing any published package has no side effect and needs no Node global, and CI proves it by bundling each entry for `workerd` conditions.

## Todos covered

### T45

- **Issue:** [#201](https://github.com/hzmmohamed/causalog/issues/201); its snapshot of the plan entry is not kept up to date.
- **Plan entry:** `docs/plans/2026-12-11-rebuild-plan.md`, "#### T45." under Milestone 0.3: dependencies, size, review notes and amendments. It wins over the issue and the detail.
- **Detail:** [`2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md), section T45: files and scope.

## Decisions that bind it

- **DR-31** **open** — Keep or drop `effect-wide-event` (licence check); the register recommends dropping it for spans if its licence is not MIT-compatible, after checking. ([register](../../../decisions/README.md); [decision card](decision-card.md#dr-31))
- **DR-12** (decided) — Package names: the core is `causalog`, every other package `@causalog/…` (the planned `@causalog/projection`, `-projection-postgres`, `-projection-postgraphile`, `-projection-hosting`, `@causalog/do` among them). ([register](../../../decisions/README.md))
- **DR-15** (decided) — No compatibility kept with today's code or RouteLab's. ([register](../../../decisions/README.md))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md`.

## Scope

**In:**

- The four packages, following the module-map table (analysis section 5); `Drain.ts` and `ReadFreshness.ts` to hosting; namespaces only from the projection packages, no symbol exported from two entry points, an export that reaches no entry point removed or `@internal` (the plan's scope note).
- #354: public entry points for #167's stored tombstones (`Tombstone`), effect-qb tables (`QbTable`, an optional peer) and the warm-table runtime (`Warm`); default in Risks.
- `effect-wide-event` as DR-31 is decided (see the box).
- The Alchemy amendment: `@causalog/alchemy` in the workspace layout with no other package depending on it (check it still holds).

**Out (other PRs or later milestones; do not start them):**

- New behaviour. Moves, deletions and entry points only.

## Files likely touched

New `packages/projection{,-postgres,-postgraphile,-hosting}/`, `packages/causalog/src/projector/` (moved out), `packages/causalog/src/{RelationalProjector,InMemoryProjector,ProjectorLease,LeaseSession,ProjectorSetup,ProjectorTrace}.ts`, `packages/causalog/package.json`, `pnpm-workspace.yaml`, `api/`, `scripts/` (dist-smoke, import-cycles, C15's bundle check), `docs/architecture/module-restructure.html`. The README's "Files likely touched" says which other 0.3 PRs share them.

## Risks and defaults

- Default for #354: `Tombstone` and `QbTable` from `@causalog/projection-postgres` (`QbTable` under its own subpath so effect-qb stays optional), `Warm` from `@causalog/projection`, the policies on the core (PR163). Record it; the owner may override before launch.
- Every PR touching projector code after this one works in the new packages (README, "Files likely touched"): this PR is the move, like 0.2's PR132.

## Done when

No criteria block on #201 yet (checked 2026-12-16), and the plan has no done-when line for 0.3 todos. Until the owner approves a block, this PR is done when the detail's done-when holds (body), as the plan amends it:

- `@causalog/projection` depends on `effect` and the core only; each package builds and tests alone (`pnpm --filter <package> test`) and passes `pnpm pack-smoke`.
- No legacy projector code remains (no `legacy-projectors` package, review round 2); `effect-wide-event` is where DR-31's decision puts it.
- Tombstones, effect-qb tables and warm tables are reachable from a published entry point (#354).
- The plan: a `- **Done in PR168 (#…):**` line under T45; T45 done.

**Commands.** At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store or projector touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone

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
