# PR139: `graph-eventstore-auth-oidc`: the OIDC and bearer-token provider adapter

> **Pending owner decisions:** this PR builds on **DR-40**; through its dependencies on **DR-21** (PR113, PR122, PR128), **DR-25** (PR132), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(auth-oidc): graph-eventstore-auth-oidc — bearer tokens verified against a JWKS (I06)`  
**Branch:** `pr/139-auth-oidc`  
**Todos:** I06  
**Depends on:** [PR136](PR136-authentication-port.md)  
**Wave:** 6 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

Any issuer with a key set works behind the `Authentication` port: a request with a bearer token from a test issuer runs a command as the token's subject; rotating the key set works.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- The port from PR136 (`packages/graph-eventstore/src/Authentication.ts`).
- `effect/jose` in `effect` 4.2.1: `Jwt`, `Jwks`, `Jwk`, `Jws` (RS256/384/512, PS*, ES256/384/512, EdDSA). No third-party JWT library is needed.
- Round 1: I04's keyed digest arrives in 0.4; until then the adapter takes the subject as given.

### Builds on

- **PR136** (I03): The `Authentication` port and its composition.

## Todos covered

### I06. OIDC and bearer-token provider adapter

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** I03; DR-27 · **detail** [`architecture/authentication.md`](../../../architecture/authentication.md)
- **Review round 1:** I04's keyed digest arrives in 0.4; until then the adapter takes the subject as given.
- **Review round 2:** In 0.2 by DR-27 because admission needs an authenticated author; done when a command runs as the subject given by a test issuer's token (R2A-18).

**Detailed body:**

From `docs/architecture/authentication.md` (copied; if the file has changed since, the file wins):

#### I06. OIDC and bearer-token provider adapter

- **Goal:** any issuer with a key set works behind the port, with no bookkeeping.
- **Files:** new package `packages/graph-eventstore-auth-oidc`: `Oidc.ts`, tests with a local key set.
- **In scope:** JWT verification against a remote or local JWKS (cached, coalesced refresh, a fetch failure is
  `AuthenticationUnavailable`); `iss`, `aud`, `exp` checks; mapping to `Authenticated` with a claims schema; a
  better-auth preset (its JWT plugin's token and JWKS path) and a note for Auth0, Clerk, Cognito, Keycloak.
- **Out of scope:** sessions, cookies, any ceremony.
- **Depends on:** I03 (I04's keyed digest arrives in 0.4; until then the adapter takes the subject as given).
- **Done when:** a request with a token from a test issuer runs a command as the subject given by the token;
  rotating the key set works. (RouteLab's hooks and account sweep are removed at its migration milestone.)
- **Size:** M. **Risk:** low.

The design is in `docs/architecture/authentication.md` §9.2 entry I06 (copied below): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-27** — The actor value, the `Authentication` port, actor-marked backlinks and the bearer-token adapter (I02, I03, I05, I06) are in 0.2, because admission needs an authenticated author; 0.2 publishes `-auth-oidc`. (`docs/decisions/README.md` DR-27 (decided 2026-12-11))
- **DR-40** **(recommended, not yet accepted)** — Authentication names: `Authentication`, `Principals`, `CredentialStore`, `Identity`; "account" for the default principal (authentication OQ1). (`docs/decisions/README.md` DR-40 (recommended); [decision card](decision-card.md#dr-40-authentication-names-moved-from-04))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `packages/graph-eventstore-auth-oidc/` (package like the others; peers `effect`, `graph-eventstore`): `Oidc.layer({ issuer, audience, jwks: url | keys, claims? })`, `Authentication.bearer`-style constructor as `target-api.md` §6 writes it if the names fit (`Oidc.bearer({ jwks })`); remote JWKS fetched with `effect/http`'s client, cached, refresh coalesced, a fetch failure is `AuthenticationUnavailable`; `iss`, `aud`, `exp` (and `nbf`) checked; claims mapped to `Authenticated` with a claims schema.
- A better-auth preset (its JWT plugin's token and JWKS path) and a README note for Auth0, Clerk, Cognito, Keycloak.
- Tests with a local key set generated in the test (`effect/jose` `Jwk`): a valid token runs a command as its subject (through the Api in process); an expired one, a wrong audience, an unknown key are `Unauthenticated`; a JWKS that fails to load is `AuthenticationUnavailable`; rotation: a token signed by a new key verifies after the set refreshes.

**Out (other PRs or later milestones; do not start them):**

- Sessions, cookies, any sign-in ceremony
- The keyed digest of subjects (I04, 0.4)

## Done when

- The tests above; `pnpm pack-smoke` packs the package.
- Plan: "Done in PR139" under I06.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone

## Files likely touched

`packages/graph-eventstore-auth-oidc/**` (new), workspace scripts that enumerate packages, `api/graph-eventstore-auth-oidc.api.md`.

## Risks and defaults

- `effect/jose` is marked unstable in Effect 4; pin to the workspace's `effect` and say so in the README.
- Apply a token-length limit before verification (the module's doc asks for one); default 8 kB.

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
