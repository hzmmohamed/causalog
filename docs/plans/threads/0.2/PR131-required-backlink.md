# PR131: A backlink required of new events and absent on old ones

> **Pending owner decisions:** this PR builds on **DR-20**, still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(registry): backlinks required of new events and absent on old ones, marked by rev (AE13)`  
**Branch:** `pr/131-required-backlink`  
**Todos:** AE13 (second half: the build)  
**Depends on:** [PR121](PR121-required-backlink-note.md), [PR125](PR125-unknown-tags-kept.md)  
**Wave:** 3 · **Size:** M+ (1½ d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A registry can add a backlink that every event recorded from now on must carry, while events recorded before keep their ids and read with the backlink absent; stores and the hub enforce it by the recorded `rev`.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- PR121's design note (read it first; its API and tests are this PR's scope).
- PR125 made every store keep events of a newer `rev` encoded; this PR's revision bump relies on it for devices on an older build.
- `addBacklink` today: `EventRegistry.ts:637`; `Registry.define` (`RegistryDefine.ts:238`); `Registry.evolution` (`Registry.ts:130`).
- The `zoom.test.ts` rows of `api-ergonomics.md` §4.3; the company example's `CourierOnboarded` is the study's case.

### Builds on

- **PR121** (AE13 (first half: the design note)): Design note: a backlink required of new events and absent on old ones.
- **PR125** (EV02 (first half)): Unknown tags and newer revisions are kept, encoded, on every store.

## Todos covered

**This PR's part:** The build, as the design note `docs/architecture/required-backlinks.md` (PR121) specifies it.

### AE13. Design note, then build: a backlink required of new events and absent on old ones, with `rev` and the skew rules

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** L · **depends on** AE02, EV01; DR-04, DR-20, DR-73 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §4.4
- **API ergonomics (owner, 2026-12-12):** AE13 (P12). The design note comes first (DR-73): how the store tells an old event from a malformed new one (the recorded payload revision `rev`, DR-04, bumped by such a backlink) and what a device on the older build sends meanwhile (DR-20). Then the build.

**Detailed body:**

The design is in `docs/architecture/required-backlinks.md` (PR121's note; it wins over this brief where they differ) and `docs/architecture/api-ergonomics.md` §4.2–§4.4: read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-73** — Zooming in has two levels; `{ answers }` after 0.1 (AE12); a design note for backlinks required of new events in 0.2 (AE13). (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-73 (decided 2026-12-12))
- **DR-04** — The id format: JCS canonical form, NFC strings, whole-millisecond time, identity modes; the payload revision recorded as `rev` outside the preimage (`docs/spec/event-id.md` §2); receivers check canonical form (§6). (`docs/decisions/README.md` DR-04 (decided 2026-12-11))
- **DR-20** **(recommended, not yet accepted)** — Evolution and skew rules (`docs/architecture/evolution.md` §2): the hub's registry is a superset of every device's; stores keep unknown tags and newer revisions encoded (by the recorded `rev`); a deprecated tag from a device whose hub-recorded fingerprint predates the deprecation is accepted. (`docs/decisions/README.md` DR-20 (recommended); [decision card](decision-card.md#dr-20-evolution-and-skew-rules-todo-ev01))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- The API of the note on `Registry.define`'s result; types: writers must supply the backlink, readers get it optional for old revisions.
- Every store's append and replicated insert enforce it by `rev`; `Registry.evolution` reports it.
- The hub applies the note's skew rule (accept the old revision from a device whose recorded fingerprint predates the change) if PR144 has merged when you start; otherwise leave an `it.fails("PR144")` case and say so.
- `zoom.test.ts` as §4.3 lists it, in `examples/company/test/` or the core's tests.

**Out (other PRs or later milestones; do not start them):**

- Anything the note marks as later

## Done when

- The note's tests; `zoom.test.ts`; the company example unchanged in outcome.
- Plan: "Done in PR131" under AE13; API report and changeset.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore/src/{EventRegistry,RegistryDefine,Registry,Event,AppendPlan,Replication}.ts`, the store packages' append and replicated-insert paths, tests.

## Risks and defaults

- Type cost: run the type benchmark and paste before and after.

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
