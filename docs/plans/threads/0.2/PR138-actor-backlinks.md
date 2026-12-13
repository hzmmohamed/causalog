# PR138: Actor-marked backlinks filled by the pipeline, and the authoring class per tag

> **Pending owner decisions:** this PR builds on **DR-40**; through its dependencies on **DR-21** (PR113, PR122, PR128), **DR-25** (PR132), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(registry): authoring classes per tag; actor backlinks filled from the Actor; AuthorMismatch and AuthoringClassRefused on the hub (I05)`  
**Branch:** `pr/138-actor-backlinks`  
**Todos:** I05  
**Depends on:** [PR118](PR118-actor-value.md), [PR136](PR136-authentication-port.md)  
**Wave:** 6 · **Size:** M+ (1½ d)  
**Unblocks:** [PR145](PR145-admission-checks.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

Authorship is declared in the registry, filled by the command pipeline from the actor, and checked on the hub: a tag says whether a device may author it (`authoring: "device" | "hub"`, default `hub`), its `actor` backlinks are filled from the `Actor`, and a sync submission whose actor backlink is not the caller, or that carries a `hub`-class tag, is refused.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- The registry already names actor backlinks: `Registry.define`'s `actor?: ReadonlyArray<string>` (`packages/graph-eventstore/src/RegistryDefine.ts:46`), stored as `actorBacklinks` (`EventRegistry.ts:311`, `:437`, validated at `:482`–`:485`). There is no `authoring` slot.
- The command pipeline (`CommandBuilder.ts`) does not fill actor backlinks; handlers set them (the company example's handlers pass the courier's id).
- The actor value (PR118) carries principal ids; the hub authenticates submissions through PR136's port.
- The I05 entry's file references (`CommandBuilder.ts`, `DraftEventChain.ts`, `SyncServer.ts`) predate the API batch and T44b: the pipeline is `Command.ts`/`CommandBuilder.ts`, the draft chain `DraftEventChain.ts`, the hub `packages/graph-eventstore-sync/src/hub/SyncServer.ts`.

### Builds on

- **PR118** (I02): The library's `Actor` value: authentication context, digests, identity (absorbs A02).
- **PR136** (I03): The `Authentication` port and its composition.

## Todos covered

### I05. Actor-marked backlinks and the authoring-class field

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** I02, T33; DR-27 · **detail** [`architecture/authentication.md`](../../../architecture/authentication.md)

**Detailed body:**

From `docs/architecture/authentication.md` (copied; if the file has changed since, the file wins):

#### I05. Actor-marked backlinks

- **Goal:** authorship is declared in the registry, filled by the pipeline, checked at the gate.
- **Files:** `src/EventRegistry.ts` (`actor("Tag")` in a backlink declaration; `authoring: "device" | "hub"`
  per tag, default `hub`), `src/CommandBuilder.ts` (fill from the `Actor`; a handler that sets it to anything else
  is a defect), `src/DraftEventChain.ts` (the slot is pre-filled), `src/SyncServer.ts` (the author check, an
  **authentication** check: "who recorded it", which decision 1 allows; admission as a whole is SEC02), tests.
- **In scope:** at most one actor backlink per tag per principal kind; `Registry.actorBacklinks(registry)`
  exported for the policy; a lint that warns when an observation (a terminal tag, or one of authoring class `device` with no act semantics) declares one.
- **Out of scope:** attestations (I13).
- **Depends on:** I02; T33.
- **Done when:** the example's `OpenCase` no longer mentions the actor in its handler; a sync submission whose
  actor backlink is not the caller is refused with `AuthorMismatch` (an admission error, not authorization's
  `Forbidden`); a `hub`-class tag in a device's chain is refused with `AuthoringClassRefused`.
- **Size:** M. **Risk:** medium.

The design is in `docs/architecture/authentication.md` §9.2 entry I05 (copied below): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-27** — The actor value, the `Authentication` port, actor-marked backlinks and the bearer-token adapter (I02, I03, I05, I06) are in 0.2, because admission needs an authenticated author; 0.2 publishes `-auth-oidc`. (`docs/decisions/README.md` DR-27 (decided 2026-12-11))
- **DR-E** — Authoring classes per tag (`device` or `hub`). (`docs/decisions/2026-12-review-round-1.md` item 1; `docs/decisions/2026-12-identity-and-access.md` item 5)
- **DR-D** — Authorization at command time, events are facts; actor backlinks role-named and only on acts. (`docs/decisions/2026-12-identity-and-access.md` items 1–4)
- **DR-40** **(recommended, not yet accepted)** — Authentication names: `Authentication`, `Principals`, `CredentialStore`, `Identity`; "account" for the default principal (authentication OQ1). (`docs/decisions/README.md` DR-40 (recommended); [decision card](decision-card.md#dr-40-authentication-names-moved-from-04))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `authoring?: "device" | "hub"` in `Registry.define`'s event definition (default `hub`), in `describe`/`fingerprint`; `Registry.actorBacklinks(registry)` exported for the policy.
- The pipeline fills each actor backlink from the actor's principal of the declared target tag; a handler that sets it to anything else is a defect (`UndeclaredEventEmitted`-style typed defect); the draft chain's slot is pre-filled and typed as not settable.
- The lint (`DomainLint.ts` or the registry's checks) warns when an observation (a terminal tag, or a `device` tag with no act semantics) declares an actor backlink.
- The hub refuses per event (PR122's verdicts): `AuthorMismatch` when an actor backlink is not the authenticated actor's principal; `AuthoringClassRefused` for a `hub`-class tag in a device's submission (read from the hub's registry). Both admission errors, not authorization's `Forbidden`.
- The company example: `OpenCase` (and every command whose tag has an actor backlink) no longer mentions the actor in its handler; the demo's day unchanged in outcome.

**Out (other PRs or later milestones; do not start them):**

- Attestations (I13, 0.4)
- The rest of admission (PR140, PR145)

## Done when

- The example's `OpenCase` handler no longer mentions the actor; a sync submission whose actor backlink is not the caller is refused with `AuthorMismatch`; a `hub`-class tag in a device's chain is refused with `AuthoringClassRefused`; `pnpm docs:build` passes.
- Plan: "Done in PR138" under I05; API reports and changesets.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **Docs site touched:** `pnpm docs:examples` and `pnpm docs:build`

## Files likely touched

`packages/graph-eventstore/src/{RegistryDefine,EventRegistry,Registry,Command,CommandBuilder,DraftEventChain,DomainLint}.ts`, `packages/graph-eventstore-sync/src/hub/`, `examples/company/src/Company.ts`, tests and type tests, `docs/spec/sync-protocol.md` (the two refusal reasons).

## Risks and defaults

- Type cost of the pre-filled slot: run the type benchmark and paste before and after.
- `fingerprint` changes for every registry that sets `authoring`: the manifest and `Graph.gate` (Alchemy) read it; their tests may need new fixtures.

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
