# PR147: The evolution law across two replicas

> **Pending owner decisions:** this PR builds on **DR-20**; through its dependencies on **DR-21** (PR113, PR122, PR128, PR133, PR144), **DR-25** (PR132, PR133), **DR-40** (PR118, PR137), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `test(laws): the evolution law across a device and a hub on different registry revisions (EV03)`  
**Branch:** `pr/147-evolution-law`  
**Todos:** EV03  
**Depends on:** [PR144](PR144-handshake-fingerprints.md), [PR133](PR133-sync-device.md)  
**Wave:** 7 · **Size:** S (½ d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A law in the testing package: a device on registry n and a hub on n+1 (and the reverse for a hub that has not deployed yet, refused by `ProtocolTooNew` or the gate) sync both ways through the real sync path, every event kept on both, and the device decodes what it kept once its registry updates.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- `StoreLaws.evolution(before, after, layer, plan)` (`packages/graph-eventstore-testing/src/laws/StoreLaws.ts:1093`) checks one store reading history written under n with registry n+1 (V03); `registryEvolutionFixtures.ts` in core tests has revision fixtures.
- PR125 keeps unknown tags and newer revisions; PR144 records fingerprints and applies rule 4; PR133's device worker.
- `History.arbitrary` generates histories (`laws/History.ts:336`).

### Builds on

- **PR144** (EV02 (second half)): Registry fingerprints in the handshake; skew rules from the hub's record.
- **PR133** (T13): Sync device: backoff on retryable verdicts, honest idle, refused and quarantined chains, push selectors as data.

## Todos covered

### EV03. The evolution law across two replicas

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** S · **depends on** EV02, V03 · **detail** [`architecture/evolution.md`](../../../architecture/evolution.md) §2

**Detailed body:**

The design is in `docs/architecture/evolution.md` §2 ("Done when (EV02, EV03)"): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-20** **(recommended, not yet accepted)** — Evolution and skew rules (`docs/architecture/evolution.md` §2): the hub's registry is a superset of every device's; stores keep unknown tags and newer revisions encoded (by the recorded `rev`); a deprecated tag from a device whose hub-recorded fingerprint predates the deprecation is accepted. (`docs/decisions/README.md` DR-20 (recommended); [decision card](decision-card.md#dr-20-evolution-and-skew-rules-todo-ev01))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `StoreLaws.evolutionAcrossReplicas(before, after, { hub, device }, plan)` (or a `Replicas` law): generated histories written on both sides, synced through `graph-eventstore-sync` (`Hub.inProcess`), then the device's registry upgraded; asserts every event on both, decoded after upgrade, and rule 4 for a deprecation between n and n+1.
- Wired into `Verify.model`'s store laws only if cheap (an option); otherwise exported for users.

**Out (other PRs or later milestones; do not start them):**

- Recorded-traffic protocol windows (PR113's harness)

## Done when

- The law passes on memory hub + key-value device and on memory + memory; a broken store that drops unknown tags fails it.
- Plan: "Done in PR147" under EV03.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)

## Files likely touched

`packages/graph-eventstore-testing/src/laws/{StoreLaws,Replicas}.ts`, tests.

## Risks and defaults

- The testing package must not depend on the sync package if that would cycle; if it does, put the law in `graph-eventstore-sync`'s test helpers and export it from there; record it.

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
