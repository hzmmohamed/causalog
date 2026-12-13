# PR140: Admission's verdicts and the quarantine on the hub

> **Pending owner decisions:** this PR builds on **DR-21**; through its dependencies on **DR-25** (PR132), **DR-40** (PR118, PR137), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(sync): per-event admission verdicts and the hub's quarantine — stored, excluded, accepted or rejected by command (SEC02, first half)`  
**Branch:** `pr/140-quarantine`  
**Todos:** SEC02 (first half: verdicts and quarantine)  
**Depends on:** [PR137](PR137-hub-interim-ports.md)  
**Wave:** 6 · **Size:** M+ (1½ d)  
**Unblocks:** [PR145](PR145-admission-checks.md), [PR146](PR146-recorded-time.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

When admission quarantines an event, the hub keeps it, out of every answer, until an authorized hub command accepts it (it joins the folds at its position of acceptance) or rejects it (a rejection event backlinks it); the device sees the verdict and stops re-offering it.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- `threat-model.md` §3: "A quarantined event is stored on the hub with its reason, visible to a quarantine query and in the device's `syncProgress`, and excluded from every other fold, last-writer-wins stamp, feed and receive selection. An authorized hub command accepts it … or rejects it (a rejection event backlinks it). The device marks it locally and stops re-offering it, so a quarantined event never blocks sync."
- Verdicts are per event; an event's descendants in the submission follow it; the admitted prefix commits (with PR135, in one transaction).
- PR122 put `quarantined` on the wire; PR133 records it on the device; PR137 built `Sync.hub` and `Admission.make` with the application functions.
- Stores read through `query`/`count`/`subscribe` (`EventStore.ts`), `Sequenced.readRange`, and the sync read paths; exclusion must hold in all of them.

### Builds on

- **PR137** (SEC04): The hub's interim ports: receive gate, standing and write relations as application functions.

## Todos covered

**This PR's part:** The machinery every admission check uses: per-event verdicts, the admitted prefix committing, and quarantine (stored with its reason, excluded from every fold, feed and receive selection, visible to a quarantine query, accepted or rejected by a hub command). The checks themselves and the budgets are the second half (PR145); `ClockAhead` is PR146's.

### SEC02. Admission on the hub: authoring classes, author, standing, budgets

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** SEC01, I05, T12, SEC04; DR-26 · **detail** [`architecture/threat-model.md`](../../../architecture/threat-model.md) §3
- **Review round 1:** B-01 and owner decision 1. Standing comes from a function the application supplies until A06 derives it from the policy.
- **Review round 2:** Admission as amended (owner, round-2 item 4; R2B-01, R2B-07, R2B-14, R2B-16): per-event verdicts, the declared write relation and standing on every backlink judged as of the device's last acknowledged sync, quarantine (stored, excluded from folds, accepted or rejected by a hub command) instead of refusal for those, structural refusals with admission's own error tags, path agreements and canonical form checked; the sidecar row arrives with PD04.

**Detailed body:**

The design is in `docs/architecture/threat-model.md` §3 ("Quarantine" and the verdict table): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-26** — Admission judges an act's standing as of the device's last acknowledged sync; events outside it are quarantined, never dropped, until an authorized hub command accepts or rejects them. (`docs/decisions/README.md` DR-26 (decided 2026-12-11))
- **DR-21** **(recommended, not yet accepted)** — Sync protocol versioning: one normative spec (`docs/spec/sync-protocol.md`); the hub supports the current and the previous protocol version; `ProtocolTooOld` and `ProtocolTooNew` (`evolution.md` §3). (`docs/decisions/README.md` DR-21 (recommended); [decision card](decision-card.md#dr-21-sync-protocol-versioning-in-sp01))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- A quarantine on the hub's store: quarantined events stored with `(reason, origin, receivedAt)` and excluded from `query`, `count`, `subscribe`, `readRange`, `FetchEvent`/`FetchByFilter` and receive selection, on every store a hub can run on (memory, Postgres, SQLite); a numbered migration on the SQL stores.
- `Quarantine.list` (a query over the quarantine) and two library commands for the hub: `Quarantine.accept(eventId)` (re-appended to the log at the current position; its `persistedAt` is the acceptance) and `Quarantine.reject(eventId, reason)` (appends a rejection event backlinking it, of a library tag the application includes with `Quarantine.events` in its registry).
- Admission's verdict pipeline: `Admission` returns per-event verdicts from a list of checks; descendants of a quarantined or refused event follow it; the admitted prefix commits. The checks here are only those that exist (structure, hashing, canonical form, parents, and PR138's author and class checks if merged).
- Tests: an event quarantined by a test check is not in any query or feed, appears in `Quarantine.list`, joins the folds when accepted, and is backlinked by a rejection when rejected; the device stops re-offering it.

**Out (other PRs or later milestones; do not start them):**

- The write-relation, standing and budget checks (PR145)
- `ClockAhead` (PR146)
- Personal-data sidecars (PD04, 0.4)

## Done when

- The tests above on memory, SQLite and Postgres.
- The spec describes quarantine verdicts as the hub now issues them.
- Plan: "first half done in PR140" under SEC02.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore-sync/src/hub/{Admission,Quarantine,SyncServer}.ts`, `packages/graph-eventstore/src/` (the exclusion in the memory store; a store-level quarantine port if one is needed), `packages/graph-eventstore-{postgres,sqlite}/src/` (table, migration, exclusion), tests, `docs/spec/sync-protocol.md`.

## Risks and defaults

- Default: quarantined events live in a separate table (SQL) or map (memory), not as a flag on the log row, so no read path can forget the filter; record it.
- Accepting re-appends at a new position: positions issued before the acceptance do not include it, as §3 says ("joins the folds at its position of acceptance").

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
