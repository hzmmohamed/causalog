# PR125: Unknown tags and newer revisions are kept, encoded, on every store

> **Pending owner decisions:** this PR builds on **DR-20**, still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(store): keep events of unknown tags and newer revisions, encoded, on every store (EV02, first half)`  
**Branch:** `pr/125-unknown-tags-kept`  
**Todos:** EV02 (first half)  
**Depends on:** [PR114](PR114-kv-store-package.md)  
**Wave:** 2 · **Size:** M (1 d)  
**Unblocks:** [PR131](PR131-required-backlink.md), [PR144](PR144-handshake-fingerprints.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

No store drops or refuses what it cannot decode: an event from a newer peer is kept, unread, and passed on.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- Reads already report the cases: `UndecodableReason = "UNKNOWN_TAG" | "NEWER_REVISION" | "PAYLOAD" | "READ"` (`EventStore.ts:87`), `UndecodableEvent` (`:100`), `OnUndecodable` (`:122`); `decodeStoredPayload` (`Event.ts` near `:196`–`:225`); without a callback a read fails with `StoredPayloadUndecodable`.
- Writes refuse them: the replicated insert's `checkReplicated` (`Replication.ts:67`) refuses `UnregisteredEventTag`, and `ReplicatedEventRefused` (`Replication.ts:38`) includes it; `SyncServer.persistChain` maps it to a non-retryable `SyncPersistenceError`.
- `Sequenced.unregisteredTagsBetween` (`StoreCapabilities.ts`) counts stored rows of unknown tags.
- Rule 3: payload decoding sets `onExcessProperty: "error"`; `rev` selects the revision (check whether the decoders already do; `Event.ts`).
- Stores: memory (`EventStoreMemory.ts`), SQLite and Postgres packages (their replicated insert), key-value (PR114).

### Builds on

- **PR114** (T31 (first half)): The key-value store, rebuilt on the 0.1 contract, as the package `graph-eventstore-kv`.

## Todos covered

**This PR's part:** Evolution rule 2 on every store: a replicated event of a tag the registry does not know, or with a recorded `rev` newer than it knows, is stored encoded, skipped by queries, reported to `onUndecodable` once, kept for onward sync, and decoded after the registry learns it. Fingerprints in the handshake are the second half (PR144).

### EV02. Registry fingerprints in the handshake; unknown tags kept on every store

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** EV01, SP01, T24 · **detail** [`architecture/evolution.md`](../../../architecture/evolution.md) §2
- **Review round 2:** Reads the recorded `rev`; skew rules use the fingerprint the hub recorded for the device, never the one it claims (R2B-08, R2B-13).

**Detailed body:**

The design is in `docs/architecture/evolution.md` §2, rules 2 and 3: read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-20** **(recommended, not yet accepted)** — Evolution and skew rules (`docs/architecture/evolution.md` §2): the hub's registry is a superset of every device's; stores keep unknown tags and newer revisions encoded (by the recorded `rev`); a deprecated tag from a device whose hub-recorded fingerprint predates the deprecation is accepted. (`docs/decisions/README.md` DR-20 (recommended); [decision card](decision-card.md#dr-20-evolution-and-skew-rules-todo-ev01))
- **DR-04** — The id format: JCS canonical form, NFC strings, whole-millisecond time, identity modes; the payload revision recorded as `rev` outside the preimage (`docs/spec/event-id.md` §2); receivers check canonical form (§6). (`docs/decisions/README.md` DR-04 (decided 2026-12-11))
- **DR-A** — The four store contract rules (missing parent refused; opaque positions; explicit filter combinators; SQLite decodes). (`docs/decisions/2026-12-contract-rules.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- The replicated insert on every store accepts an event of an unknown tag or a newer `rev`: it checks what it can (the id re-hashes, canonical form, parents held), cannot check backlink tags, stores it encoded with its `rev`.
- Queries skip it and report it once per read to `onUndecodable`; `getById` answers it as undecodable; the sync read paths (`FetchEvent`, `FetchByFilter`, `getPendingChains` for onward sync) pass it on encoded.
- After the registry gains the tag (a new layer over the same data), it decodes.
- `onExcessProperty: "error"` on payload decoding if not already so, with a test.
- Conformance cases for all of the above; the evolution store law (`StoreLaws.evolution`, `laws/StoreLaws.ts:1093`) gains an unknown-tag case.

**Out (other PRs or later milestones; do not start them):**

- The handshake, the hub's recorded fingerprints, deprecation rules (PR144)
- Locally authored events of unknown tags (impossible: a writer knows its registry)

## Done when

- On memory, SQLite, Postgres and key-value: a replicated event of an unknown tag is stored, skipped by `query`, reported once, fetchable encoded, and decodes after the registry learns it; same for `rev` newer than known.
- Plan: "first half done in PR125" under EV02.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore/src/{Replication,Event,EventStoreMemory,SyncServer}.ts`, `packages/graph-eventstore-{postgres,sqlite,kv}/src/` (replicated insert and reads), conformance contracts, `laws/StoreLaws.ts`.

## Risks and defaults

- An unknown-tag event as a parent: a known child may backlink it; the store holds it, so rule 1 holds. Test it.
- Postgres stores `tag` in a column; an unknown tag must not violate a check constraint (check the schema).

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
