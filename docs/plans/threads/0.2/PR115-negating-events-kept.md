# PR115: Negating events are never pruned while their target is held; the law

**PR title:** `feat(store): negating events are never deleted while their target is held, and the law (T50)`  
**Branch:** `pr/115-negating-events-kept`  
**Todos:** T50  
**Depends on:** nothing in 0.2 (every 0.1 dependency has merged)  
**Wave:** 1 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A store refuses to delete an event that negates another (a revocation, a return, a resolution) while the event it negates is still held, so pruning can never turn a refused check into an allowed one; a law in the testing package proves it over generated histories.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- `Prunable.deleteEvents(eventIds)` (`packages/graph-eventstore/src/StoreCapabilities.ts:118`) refuses the whole call with `EventDeletionRefused` for `PENDING` or `HAS_DESCENDANTS` (`DeletionRefusalReason`, `StoreErrors.ts:61`). The shared rules are in `EventDeletion.ts` (`refusalsOf` `:71`, `refusalOf` `:85`, `descendantsFirst` `:99`); the stores call them: memory (`EventStoreMemory.ts` near `:1000`), Postgres (`packages/graph-eventstore-postgres/src/SyncTables.ts:215`), SQLite (its sync columns file).
- A negating event is a **child** of its target (it backlinks it), so deleting the target alone is already refused (`HAS_DESCENDANTS`). The hole is the other direction: deleting the negating event while the target stays makes the target look live again.
- Relations (`revokedBy`, A03) come in 0.4. Until then the plan says a store option lists negating tags.
- Store options today: `LocalOnlyOptions { localOnlyTags? }` (`LocalOnly.ts:20`), resolved by `resolveLocalOnlyTags` (`:33`), which dies on a tag the registry lacks; follow that pattern.

## Todos covered

### T50. Negating events are never pruned or evicted while their target is held; the law

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** T28 · **detail** this plan
- **Review round 1:** B-02. Derived from relation `revokedBy` declarations and from requirements with an absence leaf; until A03 exists a store option lists negating tags. Law: deleting any deletable set never turns a refused check into an allowed one.

**Detailed body:**

The design is in this plan (the entry above) and `docs/architecture/threat-model.md` §4 row 3: read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-A** — The four store contract rules (missing parent refused; opaque positions; explicit filter combinators; SQLite decodes). (`docs/decisions/2026-12-contract-rules.md`)
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- A store option `negatingTags?: ReadonlyArray<string>` beside `localOnlyTags` (one options type, e.g. `RetentionOptions`, accepted by `Memory.layer`, the Postgres and SQLite layers, and the key-value layer if PR114 has merged when you start); validated like `localOnlyTags` (an unknown tag is a defect at layer build).
- A new refusal reason `NEGATES_HELD` in `DeletionRefusalReason`: deleting an event of a negating tag is refused while any event it backlinks is held and not in the same deletion. Shared logic in `EventDeletion.ts`; every store applies it.
- The law in `packages/graph-eventstore-testing/src/laws/StoreLaws.ts`: `StoreLaws.pruning(registry, layer, plan, { negatingTags, check })`: over a generated history (`History.arbitrary`), for every deletable set the store accepts, a requirement-like check that refused before deletion still refuses after. Use a small fixture registry with a grant, a revocation backlinking it, and a check "granted and not revoked".
- The conformance suite's delete contract gains the `NEGATES_HELD` cases.
- Docs: the option in the store READMEs; `api/errors.md` if refusal reasons appear there.

**Out (other PRs or later milestones; do not start them):**

- Deriving negating tags from relation declarations (A03, 0.4) or from requirements with an absence leaf (not decidable today; note it in the PR body)
- Eviction by storage classes or retention (later milestones)

## Done when

- On memory, SQLite and Postgres (and key-value if present): deleting a revocation while its grant is held is refused with `NEGATES_HELD` and deletes nothing; deleting both together succeeds.
- `StoreLaws.pruning` passes on every store; a deliberately broken store (the rule removed) fails it (a test asserts the law catches it).
- Plan: "Done in PR115" under T50.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore/src/EventDeletion.ts`, `StoreErrors.ts`, `LocalOnly.ts` (or a new `Retention.ts` beside it), `EventStoreMemory.ts`, `MemoryLayer.ts`, `packages/graph-eventstore-postgres/src/{SyncTables,Options,Layers}.ts`, `packages/graph-eventstore-sqlite/src/` (its deletion and options), `packages/graph-eventstore-testing/src/laws/StoreLaws.ts`, conformance delete contract, API reports.

## Risks and defaults

- Default name `negatingTags`; record it. The option disappears into the policy in 0.4 (A07); say so in its doc comment.
- A negating event's targets are its backlinks that point at events of a tag it negates; with no finer declaration, all its backlinks count. State that in the doc comment.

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
