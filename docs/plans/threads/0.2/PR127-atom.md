# PR127: `graph-eventstore-atom`: query atoms with frontier, `pendingLocal`, `lastSyncedAt`

**PR title:** `feat(atom): graph-eventstore-atom — query and command atoms with frontier, pendingLocal and lastSyncedAt (UI01)`  
**Branch:** `pr/127-atom`  
**Todos:** UI01  
**Depends on:** [PR119](PR119-watch.md)  
**Wave:** 2 · **Size:** M (1 d)  
**Unblocks:** [PR130](PR130-offline-guide.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A UI binds to queries with atoms: `QueryAtom.make(query, params)` whose value is the answer with its `frontier`, `pendingLocal` and `lastSyncedAt`, backed by the in-process engine on a device or browser store or by the Api's `watch`; a command atom returns the commit token and makes dependent query atoms read after it.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- `queries.md` §9: "`graph-eventstore-atom` (UI01, milestone 0.2) gives `Query.atom(query, params)`, backed by the in-process engine on a device or browser store, or by the surfaces' `watch`. Its value carries `frontier`, `pendingLocal` and `lastSyncedAt`. A command atom returns the token and makes dependent query atoms read after it. On a device an answer is **provisional** while `pendingLocal > 0`."
- `effect/reactivity` (in `effect` 4.2.1): `Atom`, `AtomRegistry`, `AtomRpc`, `AtomHttpApi`, `AsyncResult`.
- `Queries.watch` (PR119) in process and over RPC/SSE; `Commands.run` (`Commands.ts:45`) succeeds with `CommandSuccess` carrying `position` (a commit token).
- `pendingLocal` and `lastSyncedAt`: from `SyncStatus.syncProgress()` (`SyncPorts.ts:447`) on a device store; absent (0, none) on a store without sync ports.
- Open PRs #137, #139, #140 touch `Query.ts`/`Queries.ts` (working rule 7).

### Builds on

- **PR119** (U03 (first half)): Live queries: `Queries.watch`, over RPC streams and Server-Sent Events.

## Todos covered

### UI01. `graph-eventstore-atom`: query atoms with frontier, `pendingLocal`, `lastSyncedAt`

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** Q03, U01, U03 · **detail** [`architecture/queries.md`](../../../architecture/queries.md) §9

**Detailed body:**

The design is in `docs/architecture/queries.md` §9 (quoted in Context): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-07** — The query design (`docs/architecture/queries.md`), which also settles positions and commit tokens. (`docs/decisions/README.md` DR-07 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `packages/graph-eventstore-atom/` (package set up like the others; `effect` and `graph-eventstore` as peers).
- `QueryAtom.make(query, params, { source: "local" | client })`, `CommandAtom.make(command)`; values as `AsyncResult` of `{ value, frontier, pendingLocal, lastSyncedAt, provisional }`.
- After a command atom succeeds, query atoms of the same registry read `{ after: token }`.
- Tests with `AtomRegistry` over the memory store and over `clientInProcess`.
- Since `Query.atom` would put a UI dependency on the core's `Query`, the entry point is the atom package's (`QueryAtom.make`); write that deviation from §9's sketch in the plan entry.

**Out (other PRs or later milestones; do not start them):**

- Framework bindings (React, Vue): the application's
- The guide (PR130)

## Done when

- The tests above; the package builds, packs and has an API report.
- Plan: "Done in PR127" under UI01, with the naming note.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone

## Files likely touched

`packages/graph-eventstore-atom/**` (new), workspace scripts that enumerate packages, `api/graph-eventstore-atom.api.md`.

## Risks and defaults

- Default names `QueryAtom.make`, `CommandAtom.make`; record them.
- `effect/reactivity` is marked unstable in Effect 4; pin to the workspace's `effect` and say so in the README.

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
