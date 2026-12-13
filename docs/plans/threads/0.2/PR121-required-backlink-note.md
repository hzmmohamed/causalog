# PR121: Design note: a backlink required of new events and absent on old ones

> **Pending owner decisions:** this PR builds on **DR-20**, still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `docs(design): a backlink required of new events and absent on old ones — rev, skew, the API (AE13, design note)`  
**Branch:** `pr/121-required-backlink-note`  
**Todos:** AE13 (first half: the design note)  
**Depends on:** nothing in 0.2 (every 0.1 dependency has merged)  
**Wave:** 1 · **Size:** S (½ d)  
**Unblocks:** [PR131](PR131-required-backlink.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

Write the design note DR-73 asks for before building P12: how the store tells an old event (recorded before the backlink existed) from a malformed new one, and what a device on the older build sends meanwhile; then the API the build (PR131) implements.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- Today: `DefinedRegistry.addBacklink(tag, { key, target, required, migrate })` (`EventRegistry.ts:637`, also reachable from `Registry.define`'s result); `required: true` demands `migrate` find the backlink in every stored event's causal past; `required: false` makes it optional for new events too. `api-ergonomics.md` §4.4 explains why neither fits.
- `rev`: the payload revision an event was encoded with, stored beside it, outside the id preimage (`EventHash.ts:421`, `checkCanonical` `:323`); the registry's side is `revision` (`EventRegistry.ts:308`, +1 per `revisePayload`, `RegistryDefine.ts:134`). `decodeStoredPayload` (`Event.ts` near `:196`–`:225`) reports `NEWER_REVISION` when `row.rev > definition.revision`.
- Skew: DR-20's rules (`evolution.md` §2) — rule 2 (keep what you cannot decode) and rule 4 (old devices judged by their hub-recorded fingerprint).

## Todos covered

**This PR's part:** The design note only; the build is the second half (PR131), which follows the note as the owner leaves it.

### AE13. Design note, then build: a backlink required of new events and absent on old ones, with `rev` and the skew rules

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** L · **depends on** AE02, EV01; DR-04, DR-20, DR-73 · **detail** [`architecture/api-ergonomics.md`](../../../architecture/api-ergonomics.md) §4.4
- **API ergonomics (owner, 2026-12-12):** AE13 (P12). The design note comes first (DR-73): how the store tells an old event from a malformed new one (the recorded payload revision `rev`, DR-04, bumped by such a backlink) and what a device on the older build sends meanwhile (DR-20). Then the build.

**Detailed body:**

The design is in `docs/architecture/api-ergonomics.md` §4.2–§4.4 (read them whole): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-73** — Zooming in has two levels; `{ answers }` after 0.1 (AE12); a design note for backlinks required of new events in 0.2 (AE13). (`docs/decisions/2026-12-api-ergonomics.md`; `docs/decisions/README.md` DR-73 (decided 2026-12-12))
- **DR-04** — The id format: JCS canonical form, NFC strings, whole-millisecond time, identity modes; the payload revision recorded as `rev` outside the preimage (`docs/spec/event-id.md` §2); receivers check canonical form (§6). (`docs/decisions/README.md` DR-04 (decided 2026-12-11))
- **DR-20** **(recommended, not yet accepted)** — Evolution and skew rules (`docs/architecture/evolution.md` §2): the hub's registry is a superset of every device's; stores keep unknown tags and newer revisions encoded (by the recorded `rev`); a deprecated tag from a device whose hub-recorded fingerprint predates the deprecation is accepted. (`docs/decisions/README.md` DR-20 (recommended); [decision card](decision-card.md#dr-20-evolution-and-skew-rules-todo-ev01))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `docs/architecture/required-backlinks.md`: (1) the marker: adding such a backlink bumps the tag's revision; events with `rev` ≥ that revision must carry it, older ones must not be required to; (2) what each store does on append, on replicated insert, on read (the typed reader sees the backlink as optional for old revisions and required for new); (3) skew: a device on the older build keeps sending the old revision; the hub accepts it while that device's recorded fingerprint predates the change (DR-20 rule 4), refuses it as a defect afterwards; (4) the API: one option on `Registry.define`'s backlink entry (for example `requiredFrom: "now"` or an `addedLater(tag)` helper as §4.2 sketches), its types, and how `Registry.evolution` reports it; (5) the tests PR131 writes, including the `zoom.test.ts` rows of §4.3; (6) open questions, each with a recommended answer.
- One recommended API, with the alternatives in a short table.
- A line in the plan's AE13 entry: "design note in PR121; build in PR131".

**Out (other PRs or later milestones; do not start them):**

- Any code (PR131)

## Done when

- The note exists, answers the two questions DR-73 names, and gives PR131 a done-when it can test.
- `node scripts/plan-graph.ts` passes.

**Commands:**

This PR changes documents only. At the repository root:

- `node scripts/plan-graph.ts`
- `pnpm docs:build` if a page under `docs-site/` changed

## Files likely touched

`docs/architecture/required-backlinks.md` (new), `docs/plans/2026-12-11-rebuild-plan.md` (AE13 entry).

## Risks and defaults

- The note may surface an owner question (a name, or whether old devices are refused after a grace period). Put it in the note's open questions with a recommendation; do not add a DR id (the coordinator does).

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
