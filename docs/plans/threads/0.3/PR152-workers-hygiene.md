# PR152: Workers hygiene, no import-time side effects, a workerd bundle check in CI

**PR title:** `build: Workers hygiene, no import-time side effects, a workerd bundle check in CI (C15)`  
**Branch:** `pr/152-workers-hygiene`  
**Issue:** [#225](https://github.com/hzmmohamed/causalog/issues/225)  
**Todos:** C15  
**Depends on:** —  
**Wave:** 1 · **Size:** S (1 d)  
**Unblocks:** [PR168](PR168-projection-packages.md)

This file is a complete brief for one pull request of milestone 0.3 (materialisation and serverless) of causalog. It assumes nothing but the repository and the issue.

## Goal

Importing any published package has no side effect and needs no Node global, and CI proves it by bundling each entry for `workerd` conditions.

## Context: what exists today

Checked against `origin/main` at `497e84bd` (2026-12-16).

- The parser already loads lazily since #167 (QL06): `projector/ParseLazy.ts`, checked by `src/test/projector/ParserNotLoaded.test.ts`. The detail body's first file is done.
- `projector/testing.ts` (346 lines) still reads `process.env` at import; `projector/Runtime.ts:290` reads `PROJECTOR_BATCH_SIZE`, which T39 (PR158) removes.
- `pnpm dist-smoke` and `pnpm import-cycles` are the existing build checks in `scripts/`.

## Todos covered

### C15

- **Issue:** [#225](https://github.com/hzmmohamed/causalog/issues/225); its snapshot of the plan entry is not kept up to date.
- **Plan entry:** `docs/plans/2026-12-11-rebuild-plan.md`, "#### C15." under Milestone 0.3: dependencies, size, review notes and amendments. It wins over the issue and the detail.
- **Detail:** [`2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md), section C15: files and scope.

## Decisions that bind it

- No open or recommended decision gates this PR.
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md`.

## Scope

**In:**

- A script in `scripts/` (and a root `package.json` script and a CI job) that bundles each published entry for `workerd` conditions, fails on a `node:` import in the packages that must have none (core, memory, the sync protocol, the projection entry points), and fails on a gzipped size over a budget per entry.
- `projector/testing.ts` reads nothing from `process.env` at import.
- The Alchemy amendment: the same check runs on the Alchemy package's runtime entries with `__ALCHEMY_RUNTIME__` defined, proving no provider code is bundled.

**Out (other PRs or later milestones; do not start them):**

- `Runtime.ts`'s `process.env` read (T39, PR158) and the rest of `testing.ts`'s rework (T40, PR161).
- The projection packages themselves (T45, PR168): the script names today's entry points and T45 adds its new ones.

## Files likely touched

`scripts/` (a new bundle check), the root `package.json`, `.github/workflows/ci.yml`, `packages/causalog/src/projector/testing.ts`. The README's "Files likely touched" says which other 0.3 PRs share them.

## Risks and defaults

- Default bundler: `esbuild`, if it is already in the lockfile (check `pnpm why esbuild`); otherwise stop and ask before adding one (working rule 7).
- A PR that edits `.github/` is high risk and merged by the owner (`docs/factory/criteria.md`); keep the workflow edit to one job.
- Default budgets: today's gzipped size of each entry plus 10 %, written in the script with the date measured.

## Done when

No criteria block on #225 yet (checked 2026-12-16), and the plan has no done-when line for 0.3 todos. Until the owner approves a block, this PR is done when the detail's done-when holds (body), as the plan amends it:

- The bundle check passes for the core, the memory store, the sync protocol and the projection entry points, and fails on a planted `node:` import (a test of the script).
- The same check passes on the Alchemy package's runtime entries with `__ALCHEMY_RUNTIME__` defined.
- Importing `projector/testing.ts` reads no environment variable.
- The plan: a `- **Done in PR152 (#…):**` line under C15; C15 done.

**Commands.** At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)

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
