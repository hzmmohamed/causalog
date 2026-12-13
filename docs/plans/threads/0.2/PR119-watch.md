# PR119: Live queries: `Queries.watch`, over RPC streams and Server-Sent Events

**PR title:** `feat(query): Queries.watch — live answers in process, over RPC and as Server-Sent Events (U03, first half)`  
**Branch:** `pr/119-watch`  
**Todos:** U03 (first half)  
**Depends on:** nothing in 0.2 (every 0.1 dependency has merged)  
**Wave:** 1 · **Size:** M+ (1½ d)  
**Unblocks:** [PR126](PR126-cli.md), [PR127](PR127-atom.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A query can be watched: `Queries.watch(query, params, options?)` is a stream of answers, each with its frontier, emitted when an append changes what the query reads; the same over the Api's RPC group and as Server-Sent Events over HTTP.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- One-shot today: `Queries.run(query, params, options?)` (`packages/graph-eventstore/src/Queries.ts:68`/`:73`/`:82`) returns `Answer<A> { value, frontier: Position }` (`:22`); options `{ upTo }` or `{ after: CommitToken }` (`:41`–`:61`); `CommitToken { position }` (`:36`). `Queries.ts:10` says live answers (`watch`, U03) come in 0.2.
- `EventStore.subscribe(filter, options?: SubscribeOptions)` (`EventStore.ts:294`) streams `Delivered { event, position }`; `SubscribeOptions { from?: Position | "beginning" | "now", until?, onUndecodable? }` (`Position.ts:168`–`:170`). `Sequenced.head.changes` streams the head.
- The Api: `Api.make(model, { expose: { commands, queries } })` (`packages/graph-eventstore-api/src/Api.ts:129`); RPC in `Rpc.ts` (`queryRpc`, `queryHandler`, `querySuccess = { value, frontier }` at `:174`); HTTP in `Http.ts` (`toHttpApi` `:131`, `openApi` `:166`, `layer` `:228`); MCP in `Ai.ts`; clients in `Client.ts` (`clientHttp` `:48`, `clientInProcess` `:88`).
- Server-Sent Events: `effect/encoding`'s `Sse` module (in `effect` 4.2.1).
- Open PRs #137, #139, #140 (query-language study, not merged) edit `Query.ts`, `Queries.ts` and `Fold.ts`; #139 makes `Queries.run` read from a cached frontier. Do not build on them (working rule 7); whichever lands second rebases.

## Todos covered

**This PR's part:** `watch` in the engine, on the RPC group and over HTTP as Server-Sent Events. The CLI is the second half (PR126).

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

Read also `docs/architecture/queries.md` §3 (running), §4 (positions, frontiers and tokens), §9.

## Decisions that bind it

- **DR-07** — The query design (`docs/architecture/queries.md`), which also settles positions and commit tokens. (`docs/decisions/README.md` DR-07 (decided 2026-12-11))
- **DR-09** — Ports and a manifest, never Alchemy in the core. (`docs/decisions/2026-12-deployment-boundary.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `Queries.watch(query, params, { after?, from? })`: `Stream<Answer<A>>`: the first answer at the current frontier, then one per append that matches the query's sources (re-folding; no incremental fold), never two equal consecutive answers. `after: CommitToken` starts at or after the token.
- The Api exposes `watch` for each exposed query: an RPC stream (`RpcSchema.Stream`) in the group, an HTTP route `GET /queries/<name>/watch?…` answering `text/event-stream` (each event an answer as JSON, with `id:` the frontier), in the OpenAPI document; the typed clients get `watch`.
- MCP: none (a tool call is one-shot); say so in the docs.
- Tests on the memory store: a watcher sees the answer change after an append, does not emit for an unrelated append, resumes after a token; over RPC (`RpcTest`) and over HTTP (read the SSE stream).
- Docs: `docs-site/guide/queries.md` gets a short `watch` section from `examples/getting-started` code.

**Out (other PRs or later milestones; do not start them):**

- The CLI (PR126)
- Atoms (UI01, PR127)
- `watch` over `ObjectState.sockets` on object hosts (the Alchemy amendment): with the Durable Object unit in 0.3 (C08, L09); write that in the plan entry
- Incremental folds and fold caches (0.3)

## Done when

- The tests above; the OpenAPI document lists the watch routes; `pnpm docs:build` passes.
- API reports and changeset; plan: "first half done in PR119" under U03, with the `ObjectState.sockets` note.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **Docs site touched:** `pnpm docs:examples` and `pnpm docs:build`

## Files likely touched

`packages/graph-eventstore/src/Queries.ts`, `packages/graph-eventstore-api/src/{Rpc,Http,Client,Api}.ts`, tests, `examples/getting-started/`, `docs-site/guide/queries.md`, API reports.

## Risks and defaults

- Default: re-fold on each matching append, debounced to one answer per head change; record it.
- A watcher on a store without `Sequenced` (none today) gets the subscribe stream's positions; keep the code path on `subscribe`, not on `head`.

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
