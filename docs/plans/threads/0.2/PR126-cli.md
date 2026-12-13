# PR126: The command-line tool from the Api

**PR title:** `feat(api): graph-eventstore CLI — run commands, run and watch queries against a served Api (U03, second half)`  
**Branch:** `pr/126-cli`  
**Todos:** U03 (second half)  
**Depends on:** [PR119](PR119-watch.md)  
**Wave:** 2 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A `graph-eventstore` command-line tool talks to a served Api: lists its commands and queries, runs a command with JSON input, runs or watches a query, and reads the Api's URL from a flag, an environment variable or an Alchemy stack's outputs.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- The Api's typed clients: `clientHttp`, `clientInProcess` (`packages/graph-eventstore-api/src/Client.ts:48`, `:88`); the HTTP surface and its OpenAPI document (`Http.ts`, `openApiPath = "/openapi.json"`); PR119 added watch routes (SSE).
- No CLI exists; the only `bin` in the repository is `create-graph-eventstore` (`packages/create-graph-eventstore/package.json`, `src/cli.ts`): follow its packaging.
- `effect/cli` is in `effect` 4.2.1 (`Command`, `Flag`, `Argument`).
- Alchemy stacks: `packages/graph-eventstore-alchemy/`; the example's deploy writes outputs (`examples/company/`, `deploy-smoke.yml`). The CLI must not import Alchemy (DR-09): read the outputs file as JSON.

### Builds on

- **PR119** (U03 (first half)): Live queries: `Queries.watch`, over RPC streams and Server-Sent Events.

## Todos covered

**This PR's part:** The CLI. `watch` itself is the first half (PR119).

### U03. Live queries (`watch`) and the CLI

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** L · **depends on** U01, Q03 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md) (S03)
- **Also (Alchemy amendment):** `watch` over `ObjectState.sockets` on object hosts, Server-Sent Events on functions; the CLI reads the URL from the stack's outputs
- **Review round 2:** Absorbs Q03's live engine (R2C-18).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied; the plan entry above and this file's Scope win where they differ, and line numbers in it predate 0.1's moves: use the ones under Context):

#### U03 (was S03). Live reads and the CLI

- **Goal:** `watch` over a WebSocket or Server-Sent Events; a command-line tool from the Api.
- **Depends on:** U01; Q03 for `watch`; C08 for sockets on Cloudflare.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-09** — Ports and a manifest, never Alchemy in the core. (`docs/decisions/2026-12-deployment-boundary.md`)
- **DR-11** — Release policy: 0.x semantics, changesets, provenance, supported runtimes, peer ranges (`docs/architecture/release.md`). (`docs/decisions/README.md` DR-11 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- A `bin` `graph-eventstore` in `graph-eventstore-api` (or a new small package if the API package must stay bin-free: default the API package): `describe` (from the OpenAPI document), `run <Command> --input '<json>'`, `query <Query> --params '<json>'`, `watch <Query> --params …` (SSE, one JSON answer per line), `--url`, `GES_URL`, `--outputs <file>` reading the URL from a stack's outputs JSON.
- Exit codes: 0 success, 2 refusal (prints the refusal's tag and message), 1 other errors.
- Tests against `Api.toWebHandler` in process (no network): each subcommand; a refusal's exit code.
- A docs page `docs-site/guide/cli.md` (or a section of `serve.md`).

**Out (other PRs or later milestones; do not start them):**

- Authentication flags beyond a bearer token header (`--token`, `GES_TOKEN`); I06 brings real tokens

## Done when

- The tests above; `pnpm pack-smoke` shows the bin; `pnpm docs:build` passes.
- Plan: "second half done in PR126" under U03; U03 done.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **New or changed package:** `pnpm pack-smoke`, and `pnpm --filter <package> test` alone
- **Docs site touched:** `pnpm docs:examples` and `pnpm docs:build`

## Files likely touched

`packages/graph-eventstore-api/src/cli/*.ts` (new), its `package.json` (`bin`), tests, `docs-site/guide/`, API report.

## Risks and defaults

- Default: the bin lives in `graph-eventstore-api`; record it.
- Keep `effect/cli` out of the API package's main entry (a separate `./cli` build entry) so servers do not load it.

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
