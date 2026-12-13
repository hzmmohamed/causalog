# PR116: A handler reads the answers its requirements were checked against

**PR title:** `feat(command): handle(input, chain, { answers }), typed by the requirements (AE12)`  
**Branch:** `pr/116-handle-answers`  
**Todos:** AE12  
**Depends on:** nothing in 0.2 (every 0.1 dependency has merged)  
**Wave:** 1 · **Size:** S (1 d)  
**Unblocks:** nothing in 0.2

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A command's `handle` gets, beside `reads`, the answers each of its requirements was checked against, by requirement name and typed by it, so a handler backlinks the fact a requirement saw instead of folding the events again:

```ts
handle: (input, chain, { answers }) =>
	chain.add("courierOnboarded", {
		tag: "CourierOnboarded",
		payload: { name: input.name },
		backlinks: { depot: input.depot, device: answers.DeviceWasReceived.at(-1)! },
	}),
```

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- `handle`'s signature (`packages/graph-eventstore/src/Command.ts:186`–`:192`): `(input: InputType<In>, chain: DraftEventChain<Reg, {}, {}>, context: HandleContext<Reg, Q>) => …`; `HandleContext` (`Command.ts:119`) has only `readonly reads: MaterializedContext<Reg, Q>`. No `answers` exists (a grep finds only comments).
- `requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })]` (example: `examples/company/src/Company.ts:244`–`:256`); the list is read once with a stand-in input (DR-69). `Requirement.make(name, { over, holds, otherwise })` (`Requirement.ts:333`/`:346`/`:356`) where `over` is a `Query` and `holds: (answer, params) => boolean`.
- Requirements are checked in `CommandBuilder.ts` (validation near `:597`, the context captured at `:509` with `store.captureContext`); the answers are computed there and dropped after `holds`.
- The kit gives `Command`, `Requirement`, `Query` from `Model.kit(registry)` (`Model.ts:135`); `Commands.run(command, input)` at `Commands.ts:45`.
- Open PR #140 (query-language study, not merged) edits `src/Command.ts`; do not build on it (working rule 7).

## Todos covered

### AE12. A handler reads the answers its requirements were checked against (`handle(input, chain, { answers })`)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** S · **depends on** AE05; DR-73 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §4, §6 row 3
- **API ergonomics (owner, 2026-12-12):** AE12 (P11). After 0.1 by DR-73; additive (the answers are already computed to check the requirements).

**Detailed body:**

The design is in `docs/architecture/api-ergonomics.md` §4.2 (the `CourierOnboarded` example) and §6 row 3: read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-73** — Zooming in has two levels; `{ answers }` after 0.1 (AE12); a design note for backlinks required of new events in 0.2 (AE13). (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-73 (decided 2026-12-12))
- **DR-15** — No compatibility is kept: no aliases, no deprecated second spelling. 0.2 replaces sync (T12–T14, T44b), deleting what has no successor; nothing is kept for RouteLab. (`docs/decisions/README.md` DR-15 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `HandleContext` gains `answers`: a record keyed by each bound requirement's name, valued by the answer its query returned for the bound params (the value `holds` received). Typed from `Rs`: `answers.PackageIsUnassigned` has the type of `CurrentAssignment`'s fold.
- A requirement bound twice under one name in a command is refused at definition (it would make `answers` ambiguous); say so in the type and at run time.
- The runtime passes the answers it already computed; no second fold.
- `Command.record` (`Command.ts:432`) commands get `answers` too (they may have requirements).
- Tests: a handler that backlinks the id from `answers`; a type test that `answers.X` has the query's answer type and that an unknown name does not compile. Docs: the guide's commands page (`docs-site/guide/commands.md`) gains a short "reading what a requirement saw" paragraph with code from `examples/getting-started` (the guide's code comes from there and is type-checked).

**Out (other PRs or later milestones; do not start them):**

- The registry side of zooming in (AE13, PR121 and PR131)
- Changing `reads`

## Done when

- The tests above; `pnpm docs:examples` type-checks the new guide snippet.
- API report and changeset; plan: "Done in PR116" under AE12.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **Docs site touched:** `pnpm docs:examples` and `pnpm docs:build`

## Files likely touched

`packages/graph-eventstore/src/Command.ts`, `CommandBuilder.ts`, `Requirement.ts` (only if the bound requirement must expose its name type), tests and type tests under `src/test/`, `examples/getting-started/`, `docs-site/guide/commands.md`, `api/graph-eventstore.api.md`.

## Risks and defaults

- Default: keyed by the requirement's name (the first argument of `Requirement.make`), as §4.2 writes it; record it.
- Type cost: run `pnpm bench:types` (or `node packages/graph-eventstore/bench/types/run.mjs --quick` as CI does) and paste the before and after for the command fixtures.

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
