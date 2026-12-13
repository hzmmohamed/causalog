# PR118: The library's `Actor` value: authentication context, digests, identity (absorbs A02)

> **Pending owner decisions:** this PR builds on **DR-40**, still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(actor): the Actor value — authentication, principals, identity — with the application's type as a field (I02)`  
**Branch:** `pr/118-actor-value`  
**Todos:** I02  
**Depends on:** nothing in 0.2 (every 0.1 dependency has merged)  
**Wave:** 1 · **Size:** M (1 d)  
**Unblocks:** [PR136](PR136-authentication-port.md), [PR137](PR137-hub-interim-ports.md), [PR138](PR138-actor-backlinks.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

Replace 0.1's application-typed actor service with the library's own value (DR-29): an `Actor` with the four standard fields (authentication, principals, identity, actingFor), helpers for strength, and the application's own type as a field, shared by sync admission (0.2) and authorization (0.4).

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- Today (`packages/graph-eventstore/src/Actor.ts`, 57 lines): `key = "graph-eventstore/Actor"` (`:43`), `interface Identifier` (`:46`), `Service = <A>() => Context.Service<Identifier, A>` (`:54`), `Any` (`:57`); the docstring (`:15`) says I02 brings the library's value. The root exports `Actor` as a namespace (`src/index.ts`).
- The pipeline removes the actor from requirement checks: `withoutActor` (`CommandBuilder.ts:306`–`:307`, `Context.omit(Actor.Any)`), applied at `:458` and `:597`. The caller provides the actor: the API package's `RequestContext<P, R>` (`packages/graph-eventstore-api/src/Middleware.ts:42`), `Api.withRequestContext` (`Api.ts:193`), `GraphCloudflare.serve(api, { store, context })` (`packages/graph-eventstore-alchemy/src/Cloudflare.ts:228`).
- The example provides its actor from a header: `examples/company/src/Api.ts:21`–`:30` (`Context.make(Courier, { name: headers["x-courier"] ?? "unknown" })`); `Courier` is declared in `examples/company/src/Company.ts`.
- No `Commands.run` signature mentions the actor today; I02's done-when asks that running without one does not compile.

## Todos covered

### I02. `Actor` value: authentication context, digests, identity (absorbs A02)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** S · **depends on** T33; DR-27, DR-40 · **detail** [`architecture/authentication.md`](../../../architecture/authentication.md)

**Detailed body:**

From `docs/architecture/authentication.md` (copied; if the file has changed since, the file wins):

#### I02. `Actor` value: authentication context, presented digests, identity (absorbs A02)

- **Goal:** the value of section 2.2, shared with authorization.
- **Files:** `src/Actor.ts` (new; the same file as A02, so do them as one change or in sequence),
  `src/index.ts`, `src/test/Actor.test.ts`, a type test.
- **In scope:** `Actor.Class` with the four standard fields; `Actor.Method`, `Actor.Strength`, `Actor.atLeast`,
  `Actor.within`; `Actor.provide`, `Actor.asSystem`, `Actor.anonymous`; `identity` as a lazy effect, evaluated at
  most once per request; `Actor.system` not constructible from a decoded value.
- **Out of scope:** the policy (A-todos); providers.
- **Also (from A02):** the interface the policy is typed by (`src/access/Subject.ts`), the actor kinds (person,
  system, break-glass, anonymous), `Access.allowAll` and a test actor for fixtures.
- **Depends on:** T33 for the service to be ambient in commands.
- **Done when:** a command reads `actor.authentication.strength`; a type test shows `Commands.run` without an
  actor does not compile; decoding a system actor from JSON fails.
- **Size:** S. **Risk:** low.

The design is in `docs/architecture/authentication.md` §2.2 (the value), §2.4 (how it is provided), §9.2 entry I02 (its files and done-when; copied below): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-27** — The actor value, the `Authentication` port, actor-marked backlinks and the bearer-token adapter (I02, I03, I05, I06) are in 0.2, because admission needs an authenticated author; 0.2 publishes `-auth-oidc`. (`docs/decisions/README.md` DR-27 (decided 2026-12-11))
- **DR-40** **(recommended, not yet accepted)** — Authentication names: `Authentication`, `Principals`, `CredentialStore`, `Identity`; "account" for the default principal (authentication OQ1). (`docs/decisions/README.md` DR-40 (recommended); [decision card](decision-card.md#dr-40-authentication-names-moved-from-04))
- **DR-29** — In 0.1 `Actor` is a `Context.Service` whose value type the application declares (`Actor.Service<A>()`); I02 gives the library's own value, and the application type becomes a field of it. (`docs/decisions/README.md` DR-29 (decided 2026-12-11))
- **DR-D** — Authorization at command time, events are facts; actor backlinks role-named and only on acts. (`docs/decisions/2026-12-identity-and-access.md` items 1–4)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `Actor.ts` as specified by authentication.md §2.2 and the I02 entry: `Actor.Class` (or the equivalent `Schema.Class`) with `authentication { method, strength, at }`, principal ids, `identity` (a lazy effect evaluated at most once per request), `actingFor`, and `app` (the application's type, DR-29); `Actor.Method`, `Actor.Strength`, `Actor.atLeast`, `Actor.within`; `Actor.provide`, `Actor.asSystem`, `Actor.anonymous`; `Actor.system` not constructible from a decoded value.
- From A02: the interface the policy will be typed by (`src/access/Subject.ts`), the actor kinds (person, system, break-glass, anonymous), `Access.allowAll`, and a test actor for fixtures (`Actor.test(...)`, exported from `graph-eventstore-testing`).
- Commands require the actor service in their requirements type, so `Commands.run` without an actor does not compile (a type test); requirements still run without it (`withoutActor` stays).
- Callers follow: the API package's request context, the Alchemy package's `serve` option types, `examples/company` (its `Courier` becomes the `app` field), the getting-started example and the guide if they provide an actor, `Verify`'s setup if it provides one.

**Out (other PRs or later milestones; do not start them):**

- The `Authentication` port and providers (I03, PR136; I06, PR139)
- Actor-marked backlinks filled by the pipeline (I05, PR138)
- Principal resolution from identity facts (I04, 0.4); `identity` may be a stub returning `None` here

## Done when

- A command reads `actor.authentication.strength`; a type test shows `Commands.run` without an actor does not compile; decoding a system actor from JSON fails.
- The demo (`pnpm docs:build`) and the company example's tests pass with the new value.
- API reports and changeset; plan: "Done in PR118" under I02.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **Docs site touched:** `pnpm docs:examples` and `pnpm docs:build`

## Files likely touched

`packages/graph-eventstore/src/Actor.ts`, new `src/access/Subject.ts`, `src/index.ts`, `CommandBuilder.ts`/`Commands.ts` (the requirement type), `packages/graph-eventstore-api/src/{Middleware,Api}.ts`, `packages/graph-eventstore-alchemy/src/Cloudflare.ts`, `packages/graph-eventstore-testing/src/` (test actor), `examples/company/src/{Company,Api}.ts`, tests, API reports.

## Risks and defaults

- The names are DR-40's (recommended): `Actor`, "principal", "account". If the register shows a change, follow it.
- Default: the field holding the application's type is `app`; record it.
- Every request context in examples and the docs site changes shape; keep the demo's day identical in outcome.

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
