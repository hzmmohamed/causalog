# PR130: Guide: offline answers and request events

**PR title:** `docs(guide): offline answers and request events (UI02)`  
**Branch:** `pr/130-offline-guide`  
**Todos:** UI02  
**Depends on:** [PR127](PR127-atom.md)  
**Wave:** 3 · **Size:** S (½ d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

One guide page teaches the pattern a phone app needs: answers are provisional while `pendingLocal > 0`; an act that needs the hub's say is recorded as a request event, and the hub's rejection shows as a rejection event in the same query, not as a rollback.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- `queries.md` §9 (the last sentence: "a request event the hub later rejects shows as a rejection event in the same query, not as a rollback (UI02 documents the pattern)").
- Atoms from PR127; the guide's pages are in `docs-site/guide/` with code from `examples/getting-started/` (type-checked by `pnpm docs:examples`); the company example (`examples/company/src/Company.ts`) has the domain to borrow from (a courier's request).
- Admission (PR140, PR145) is not merged yet when this may run: the page describes quarantine in one paragraph with a link to the threat model, not with running code.

### Builds on

- **PR127** (UI01): `graph-eventstore-atom`: query atoms with frontier, `pendingLocal`, `lastSyncedAt`.

## Todos covered

### UI02. Guide: offline answers and request events

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** S · **depends on** UI01 · **detail** [`architecture/queries.md`](../../../architecture/queries.md) §9

**Detailed body:**

The design is in `docs/architecture/queries.md` §9; `docs/architecture/threat-model.md` §3 (quarantine; request events): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-D** — Authorization at command time, events are facts; actor backlinks role-named and only on acts. (`docs/decisions/2026-12-identity-and-access.md` items 1–4)
- **DR-26** — Admission judges an act's standing as of the device's last acknowledged sync; events outside it are quarantined, never dropped, until an authorized hub command accepts or rejects them. (`docs/decisions/README.md` DR-26 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `docs-site/guide/offline.md` (and its place in the sidebar): a request tag and a decision tag in a small registry, a query that folds request + decision into a status, a `QueryAtom` showing `provisional`, the rejection as an event; code from a new `examples/getting-started/src/offline.ts` with a test.

**Out (other PRs or later milestones; do not start them):**

- New library code

## Done when

- `pnpm docs:examples` and `pnpm docs:build` pass; the example's test passes.
- Plan: "Done in PR130" under UI02.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **Docs site touched:** `pnpm docs:examples` and `pnpm docs:build`

## Files likely touched

`docs-site/guide/offline.md`, the sidebar config under `docs-site/.vitepress/`, `examples/getting-started/{src,test}/offline*`.

## Risks and defaults

- Keep the page under two screens; the threat model is linked, not retold.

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
