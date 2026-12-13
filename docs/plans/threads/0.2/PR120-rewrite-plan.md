# PR120: `Rewrite.plan`: a rewritten history, verified by re-hashing and the query law

> **Pending owner decisions:** this PR builds on **DR-24**, still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(rewrite): Rewrite.plan and Rewrite.verify — a new history and its id map, checked (RW02, first half)`  
**Branch:** `pr/120-rewrite-plan`  
**Todos:** RW02 (first half)  
**Depends on:** nothing in 0.2 (every 0.1 dependency has merged)  
**Wave:** 1 · **Size:** M+ (1½ d)  
**Unblocks:** [PR141](PR141-alias-table.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

`Rewrite.plan(store, transform)` computes, parents first, the new event for each changed event and for every descendant, and the map `old → new`; `Rewrite.apply` writes them to a copy; `Rewrite.verify` checks every new event re-hashes and that every registered query over the copy equals the query over the original mapped through the map, for queries that do not read the changed fields.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- Ids are content addresses (`hashEvent`, `canonicalStringify` in `EventHash.ts`, exported from `graph-eventstore/store`); a backlink names a parent id, so a changed event changes every descendant's id.
- Reading a whole store in order: `Sequenced.readRange` (`StoreCapabilities.ts`, optional) or `query` with positions; appending a replicated event: `SyncInbox.insertReplicatedEvent` (re-hashes; `Replication.ts` `checkReplicated` `:67`).
- Queries: `Queries.run` (`Queries.ts`); the model's queries are listed by `Model.make(…, { queries })` and the query registry (`QueryRegistry.ts`). `Deployment.ts:183` has `queryFingerprint(query)`.
- Salts: `spec/event-id.md` §4.1: a rewrite that introduces salts derives each from `HMAC(rewriteKey, oldEventId)`; `effect/crypto` or WebCrypto's HMAC (check what `EventHash.ts` already uses).
- The testing package has history generators (`History.arbitrary`, `laws/History.ts:336`) and the library fixture (`libraryRegistry`, `seedLibrary`).

## Todos covered

**This PR's part:** Planning and verifying a rewrite on a copy (memory store): `Rewrite.plan`, the id map, re-hashing, the query law. The alias table on every store and its sync are the second half (PR141).

### RW02. `Rewrite.plan` and the alias table, verified by re-hashing and the query law

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** L · **depends on** RW01, T18, T29, Q02 · **detail** [`architecture/evolution.md`](../../../architecture/evolution.md) §5

**Detailed body:**

The design is in `docs/architecture/evolution.md` §5 (read it whole) and `docs/spec/event-id.md` §4.1 (derived salts): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-24** **(recommended, not yet accepted)** — History rewrites keep old ids resolvable as aliases (`evolution.md` §5); rewrites derive salts deterministically from a rewrite key. (`docs/decisions/README.md` DR-24 (recommended); [decision card](decision-card.md#dr-24-history-rewrites-todo-rw01))
- **DR-04** — The id format: JCS canonical form, NFC strings, whole-millisecond time, identity modes; the payload revision recorded as `rev` outside the preimage (`docs/spec/event-id.md` §2); receivers check canonical form (§6). (`docs/decisions/README.md` DR-04 (decided 2026-12-11))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `packages/graph-eventstore/src/Rewrite.ts` (exported from `graph-eventstore/store`): `Rewrite.transform(name, { tags, map })` (a pure function from a decoded event to its new payload and backlinks, or unchanged), `Rewrite.plan(store, transform, { rewriteKey? })` → `{ events (parents-first), aliases: Map<old, new> }`, `Rewrite.apply(plan, target)` into an empty store, `Rewrite.verify(original, rewritten, plan, { queries })` → a report or a typed failure naming the first query and params that differ.
- Descendants are rewritten even when their own payload does not change (their backlinks name new ids).
- Deterministic: planning twice gives the same ids; salts from the rewrite key, never random.
- A law in `graph-eventstore-testing` (`StoreLaws.rewrite` or `Rewrite` laws): over generated histories and a transform that changes one field, verify holds for queries that do not read the field, and fails (detected) for one that does.

**Out (other PRs or later milestones; do not start them):**

- The alias table in the stores, `getById(old)` with `aliasOf`, the layout record, syncing the map (PR141)
- Turning plain personal fields into commitments (PD02, 0.4) and RouteLab's migration tool (RL10)

## Done when

- Tests: a transform dropping a backlink from a mid-history tag rewrites it and its descendants, every new event re-hashes, `verify` passes for unaffected queries and names the query that reads the field.
- Plan: "first half done in PR120" under RW02; API report and changeset.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)

## Files likely touched

`packages/graph-eventstore/src/Rewrite.ts` (new), `store.ts` (export), `packages/graph-eventstore-testing/src/laws/`, tests, API reports.

## Risks and defaults

- Default: `verify` runs every query of a given list over params the caller supplies (or that `Verify`'s input generators give); record how params are chosen.
- Memory only in this half; the copy is a memory store even when the source is SQL (a SQL target is PR141's).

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
