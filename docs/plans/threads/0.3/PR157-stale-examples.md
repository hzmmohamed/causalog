# PR157: Hub.ts example, sync spec versions and the parked budget's wording

**PR title:** `docs(sync): Hub.ts example, sync spec versions and the parked budget's wording (#351)`  
**Branch:** `pr/157-stale-examples`  
**Issue:** [#351](https://github.com/hzmmohamed/causalog/issues/351)  
**Todos:** #351  
**Depends on:** —  
**Wave:** 1 · **Size:** S (½ d)  
**Unblocks:** nothing in 0.3

This file is a complete brief for one pull request of milestone 0.3 (materialisation and serverless) of causalog. It assumes nothing but the repository and the issue.

## Goal

The three stale texts the docs-coverage thread (#197) left are fixed: `Hub.ts`'s doc example, the protocol versions in `docs/spec/sync-protocol.md`'s examples, and the threat model's wording of the parked-events budget.

## Context: what exists today

Checked against `origin/main` at `497e84bd` (2026-12-16).

- #351 is in this milestone without a plan id (label `documentation`).
- The hub's doc example (#351 says `packages/sync/src/Hub.ts`; the file is `packages/sync/src/hub/Hub.ts`) omits the required `backupSafe` option.
- `docs/spec/sync-protocol.md`'s examples show `protocolVersion: 6` / `minimumVersion: 5` (and 3 elsewhere); `packages/sync/src/protocol/SyncProtocol.ts` declares `PROTOCOL_VERSION = 9` and `MINIMUM_PROTOCOL_VERSION = 8` (since #350), so #351's "at 8, hubs accept 7–8" is itself stale.
- `docs/architecture/threat-model.md`'s budget table says 10,000 parked events "a device"; `packages/sync/src/hub/Admission.ts` (`parkedEvents`, near 276) counts the events of one submission waiting on a missing parent. DR-22 was accepted with an amendment about exactly this budget.

## Todos covered

### #351 (no plan id)

- **Issue:** [#351](https://github.com/hzmmohamed/causalog/issues/351), milestone 0.3, label `documentation`; no plan entry. What it says is under Context.

## Decisions that bind it

- **DR-22** (decided 2026-12-13) — The threat model and admission budgets (amended: confirm the parked budget counts only events waiting on a missing parent). ([register](../../../decisions/README.md))
- **DR-21** (decided 2026-12-13) — Sync protocol versioning: one spec, the hub supports the current and the previous version; a wire change edits `docs/spec/sync-protocol.md` and bumps the version. ([register](../../../decisions/README.md))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md`.

## Scope

**In:**

- The `Hub.ts` example with `backupSafe`, type-checked if the docs examples are.
- The spec's examples at the current protocol version and window.
- The parked budget: the wording follows what the owner says DR-22 means (see Risks); the text, or the code with a test, changes accordingly.

**Out (other PRs or later milestones; do not start them):**

- Any other wire or admission change.

## Files likely touched

`packages/sync/src/hub/Hub.ts`, `docs/spec/sync-protocol.md`, `docs/architecture/threat-model.md`; `packages/sync/src/hub/Admission.ts` and a test only if the owner's answer moves the code. The README's "Files likely touched" says which other 0.3 PRs share them.

## Risks and defaults

- "Per device or per push" is DR-22's meaning, the owner's: ask with the question tool (citing DR-22 and #351) before changing the threat model's wording or the code. The register's amendment ("confirm the 10,000-parked budget counts only events waiting on a missing parent") and the code agree on what is counted; only the unit (device or submission) is open. If no answer comes, land the other two fixes, leave the third in the PR body, and do not close #351.

## Done when

No criteria block on #351 yet (checked 2026-12-16), and no plan entry. Until the owner approves a block, this PR is done when:

- The hub's doc example compiles with `backupSafe`; the spec's examples name the current version and window; the threat model's parked budget says what the owner confirmed (and the code agrees, with a test if it changed).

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
