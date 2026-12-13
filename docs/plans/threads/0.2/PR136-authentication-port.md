# PR136: The `Authentication` port and its composition

> **Pending owner decisions:** this PR builds on **DR-40**; through its dependencies on **DR-21** (PR113, PR122, PR128), **DR-25** (PR132), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(auth): the Authentication port, its test provider and the HTTP and RPC middleware (I03)`  
**Branch:** `pr/136-authentication-port`  
**Todos:** I03  
**Depends on:** [PR118](PR118-actor-value.md), [PR132](PR132-sync-package.md)  
**Wave:** 5 · **Size:** M (1 d)  
**Unblocks:** [PR138](PR138-actor-backlinks.md), [PR139](PR139-auth-oidc.md), [PR145](PR145-admission-checks.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

One interface every identity provider implements; a request (HTTP, RPC, or a sync submission) becomes `Authenticated` or fails with one of two distinct errors, and the actor (PR118) is built from it.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- The sync middleware today (in `packages/graph-eventstore-sync/src/protocol/` since PR132): `CurrentUser { sub, email? }` (a type parameter since PR132), `SyncAuthDenied`, `SyncAuthMiddleware`; the hub's `SyncGatekeeper.forCaller(caller)` (`hub/SyncServer.ts`).
- The Api's request context: `RequestContext<P, R>` (`packages/graph-eventstore-api/src/Middleware.ts:42`), `provideRequestContext` (`:51`), `Api.withRequestContext` (`Api.ts:193`); `GraphCloudflare.serve(api, { store, context })` (`packages/graph-eventstore-alchemy/src/Cloudflare.ts:228`).
- The actor value from PR118 (`packages/graph-eventstore/src/Actor.ts`).
- Alchemy amendment: the port's Layers take values; the JWKS address arrives as an Output when the provider is in the same stack.

### Builds on

- **PR118** (I02): The library's `Actor` value: authentication context, digests, identity (absorbs A02).
- **PR132** (T44b): The workspace package `graph-eventstore-sync`; the legacy sync code goes.

## Todos covered

### I03. The `Authentication` port and its composition

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** I02; DR-27 · **detail** [`architecture/authentication.md`](../../../architecture/authentication.md)
- **Also (Alchemy amendment):** The port's Layers take values; the JWKS address arrives as an Output when the provider is in the same stack

**Detailed body:**

From `docs/architecture/authentication.md` (copied; if the file has changed since, the file wins):

#### I03. The `Authentication` port and its composition

- **Goal:** one interface every provider implements.
- **Files:** new `src/Authentication.ts`; `src/SyncRpcMiddleware.ts:7-39` (replace `CurrentUser { sub, email }`
  with `Authenticated`; keep `SyncAuthDenied`, add the unavailable error); `src/SyncServer.ts:82-90`
  (`SyncGatekeeper.forCaller` takes an `Actor`); tests.
- **In scope:** `Credential`, `Authenticated`, `Unauthenticated`, `AuthenticationUnavailable`;
  `Authentication.oneOf`; `Authentication.test` (a provider driven by a table, for tests); the HTTP and RPC
  middleware that turns a request into `Authenticated`.
- **Out of scope:** any real provider; `Api.make` wiring beyond the middleware (surfaces wave).
- **Depends on:** I02.
- **Done when:** the sync server's tests run with the test provider; a bad credential and an unreachable
  provider produce the two distinct errors through RPC.
- **Size:** M. **Risk:** medium (changes the sync server's public seam; RouteLab needs a migration note).

The design is in `docs/architecture/authentication.md` §5 (the port) and §9.2 entry I03 (copied below): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-27** — The actor value, the `Authentication` port, actor-marked backlinks and the bearer-token adapter (I02, I03, I05, I06) are in 0.2, because admission needs an authenticated author; 0.2 publishes `-auth-oidc`. (`docs/decisions/README.md` DR-27 (decided 2026-12-11))
- **DR-40** **(recommended, not yet accepted)** — Authentication names: `Authentication`, `Principals`, `CredentialStore`, `Identity`; "account" for the default principal (authentication OQ1). (`docs/decisions/README.md` DR-40 (recommended); [decision card](decision-card.md#dr-40-authentication-names-moved-from-04))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `packages/graph-eventstore/src/Authentication.ts`: `Credential`, `Authenticated`, `Unauthenticated`, `AuthenticationUnavailable`; the `Authentication` service; `Authentication.oneOf(...)`; `Authentication.test(table)`; `Authentication.toActor` (to PR118's value).
- Middleware: the Api's HTTP and RPC request context from `Authentication` (an option of `Api.withRequestContext` or a sibling `Api.withAuthentication`), and the sync RPC middleware providing `Authenticated` in place of `CurrentUser`; `SyncGatekeeper.forCaller` takes an `Actor`.
- Layers take values (no environment reads), per the Alchemy amendment.

**Out (other PRs or later milestones; do not start them):**

- Any real provider (PR139)
- Device keys (I12, 0.4)

## Done when

- The sync server's tests run with `Authentication.test`; a bad credential and an unreachable provider produce `Unauthenticated` and `AuthenticationUnavailable`, distinct, through RPC and through HTTP.
- A migration note in the sync package README (callers of `CurrentUser`).
- Plan: "Done in PR136" under I03; API reports and changesets.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)

## Files likely touched

`packages/graph-eventstore/src/Authentication.ts` (new), `packages/graph-eventstore-api/src/{Middleware,Api}.ts`, `packages/graph-eventstore-sync/src/protocol/` (middleware), `hub/SyncServer.ts`, `packages/graph-eventstore-alchemy/src/Cloudflare.ts` (option types), tests.

## Risks and defaults

- Names are DR-40's (recommended).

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
