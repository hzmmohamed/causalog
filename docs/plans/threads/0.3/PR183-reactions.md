# PR183: Reactions over subscribe with a durable cursor; schedules

> **Pending owner decisions:** this PR builds on **DR-33**; through its dependencies on **DR-31** (DR-31 open, DR-33 recommended; [decision card](decision-card.md)). Launch it after the owner decides, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 6).

**PR title:** `feat: reactions over subscribe with a durable cursor; schedules (RX02)`  
**Branch:** `pr/183-reactions`  
**Issue:** [#231](https://github.com/hzmmohamed/causalog/issues/231)  
**Todos:** RX02  
**Depends on:** [PR158](PR158-projector-runtime.md), [PR168](PR168-projection-packages.md)  
**Wave:** 5 · **Size:** L (2 d)  
**Unblocks:** [PR188](PR188-reactions-explorer.md)

This file is a complete brief for one pull request of milestone 0.3 (materialisation and serverless) of causalog. It assumes nothing but the repository and the issue.

## Goal

`Reaction.make(name, { on, run })` runs over `subscribe` with a durable cursor (memory and Postgres first); schedules are reactions to time-bucket events a `Schedule` port appends.

## Context: what exists today

Checked against `origin/main` at `497e84bd` (2026-12-16).

- `queries.md` §8 is the design; RX01 (the owner's acceptance of DR-33) gates it.
- Review round 2 (R2A-05): exactly-once relies on derived seeds for nonces and salts and on time buckets declared `identity: { key: ["bucket"] }` (`spec/event-id.md` §4.1, §5).

### Builds on

- **PR158** (T39): The projector runtime has one of each mechanism (one `readRangeOf(store)`, one idle advance, one lock-key expression), steps and the drain are bounded at `safeFrontier ?? head`, a failing subscription ends the projector with its error, and every option is a value.
- **PR168** (T45): The projector code leaves the core for `@causalog/projection` (pure), `@causalog/projection-postgres`, `@causalog/projection-postgraphile` and `@causalog/projection-hosting`, each building and testing alone; the classic builders are deleted.

## Todos covered

### RX02

- **Issue:** [#231](https://github.com/hzmmohamed/causalog/issues/231); its snapshot of the plan entry is not kept up to date.
- **Plan entry:** `docs/plans/2026-12-11-rebuild-plan.md`, "#### RX02." under Milestone 0.3: dependencies, size, review notes and amendments. It wins over the issue and the detail.
- **Detail:** [`queries.md`](../../../architecture/queries.md) §8: files and scope.

## Decisions that bind it

- **DR-33** **recommended** — Reactions: content idempotence and time-bucket schedules, no sagas with compensation; exactly-once only under the derived-nonce and derived-salt rules (`spec/event-id.md` §4.1, §5) and time buckets declared by natural key. ([register](../../../decisions/README.md); [decision card](decision-card.md#dr-33))
- **DR-31** **open**, through [PR168](PR168-projection-packages.md) — Keep or drop `effect-wide-event` (licence check); the register recommends dropping it for spans if its licence is not MIT-compatible, after checking. ([decision card](decision-card.md#dr-31))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md`.

## Scope

**In:**

- `Reaction.make`; emitted events backlink the trigger and take its `occurredAt`, nonces and salts from a seed of the trigger and the reaction's name; a durable cursor; the `Schedule` port; tests that a retry, a duplicate delivery and a second replica produce the same ids.

**Out (other PRs or later milestones; do not start them):**

- The command explorer (RX03, PR188).
- Sagas with compensation (DR-33's recommendation offers none).

## Files likely touched

New `packages/causalog/src/{Reaction,Schedule}.ts`, `packages/projection-hosting/` (the cursor, see Risks), the stores' `subscribe` only if the cursor needs it, tests. The README's "Files likely touched" says which other 0.3 PRs share them.

## Risks and defaults

- Default: the durable cursor reuses the projection checkpoint table under the reaction's name (hence the dependency on T45, PR168); record it.
- If DR-33 is decided otherwise than recommended, this brief is revised before launch.

## Done when

No criteria block on #231 yet (checked 2026-12-16), and the plan has no done-when line for 0.3 todos. Until the owner approves a block, this PR is done when the detail's done-when holds (queries.md §8), as the plan amends it:

- A reaction over memory and Postgres: a retry, a duplicate delivery and a second replica each produce the same event ids; a restart resumes from the durable cursor.
- A schedule's bucket events from two replicas' ports are one event.
- The plan: a `- **Done in PR183 (#…):**` line under RX02; RX02 done.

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
