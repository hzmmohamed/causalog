# PR144: Registry fingerprints in the handshake; skew rules from the hub's record

> **Pending owner decisions:** this PR builds on **DR-20**, **DR-21**; through its dependencies on **DR-25** (PR132), **DR-40** (PR118, PR137), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(sync): registry fingerprints recorded per device; deprecated tags judged by the recorded fingerprint (EV02, second half)`  
**Branch:** `pr/144-handshake-fingerprints`  
**Todos:** EV02 (second half)  
**Depends on:** [PR125](PR125-unknown-tags-kept.md), [PR137](PR137-hub-interim-ports.md)  
**Wave:** 6 · **Size:** M (1 d)  
**Unblocks:** [PR147](PR147-evolution-law.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

The hub knows which registry each device runs, from what it recorded, never from what a device claims now: a deprecated tag from a device whose recorded fingerprint predates the deprecation is accepted; from one that knows the deprecation it is refused as a defect.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- The handshake (PR113) carries `registry: { fingerprint, revisions }`; nothing reads it yet.
- PR137's per-device ledger (`DeviceLedger`) keyed by `origin`, holding the last acknowledged position; this PR adds the recorded fingerprint and revisions.
- Round 2 (R2B-08, R2B-13): skew rules use the fingerprint the hub recorded for the device (at pairing or at its last acknowledged sync), never the one it claims; a device's recorded fingerprint only moves forward; `Graph.gate` ignores fingerprints that match no published registry build listed in a manifest.
- `Registry.fingerprint` (`Registry.ts:89`), `Registry.evolution` (`:130`); deprecation via the registry's `deprecate` (`EventRegistry.ts`); `Graph.gate` in `packages/graph-eventstore-alchemy/src/Gate.ts`.

### Builds on

- **PR125** (EV02 (first half)): Unknown tags and newer revisions are kept, encoded, on every store.
- **PR137** (SEC04): The hub's interim ports: receive gate, standing and write relations as application functions.

## Todos covered

**This PR's part:** The hub side of evolution: the fingerprint and revisions a device sends in the handshake are recorded (only forward), and rule 4 (deprecated tags from old devices) reads the recorded one.

### EV02. Registry fingerprints in the handshake; unknown tags kept on every store

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** EV01, SP01, T24 · **detail** [`architecture/evolution.md`](../../../architecture/evolution.md) §2
- **Review round 2:** Reads the recorded `rev`; skew rules use the fingerprint the hub recorded for the device, never the one it claims (R2B-08, R2B-13).

**Detailed body:**

The design is in `docs/architecture/evolution.md` §2, rules 1 and 4: read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-20** **(recommended, not yet accepted)** — Evolution and skew rules (`docs/architecture/evolution.md` §2): the hub's registry is a superset of every device's; stores keep unknown tags and newer revisions encoded (by the recorded `rev`); a deprecated tag from a device whose hub-recorded fingerprint predates the deprecation is accepted. (`docs/decisions/README.md` DR-20 (recommended); [decision card](decision-card.md#dr-20-evolution-and-skew-rules-todo-ev01))
- **DR-21** **(recommended, not yet accepted)** — Sync protocol versioning: one normative spec (`docs/spec/sync-protocol.md`); the hub supports the current and the previous protocol version; `ProtocolTooOld` and `ProtocolTooNew` (`evolution.md` §3). (`docs/decisions/README.md` DR-21 (recommended); [decision card](decision-card.md#dr-21-sync-protocol-versioning-in-sp01))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- Record the handshake's fingerprint and revisions in the device ledger when the device's sync is acknowledged; never move it backwards.
- Rule 4 in admission: a deprecated tag is accepted from a device whose recorded revisions predate the deprecation, refused (`DeprecatedTagFromCurrentDevice`, an admission refusal) otherwise.
- Expose the recorded fingerprints for `Graph.gate` (a hub query listing fingerprints seen in the last N days) and make the gate read it, ignoring fingerprints the manifests do not list.
- Spec: the handshake's fields are now normative for skew; version bump if a field changed.

**Out (other PRs or later milestones; do not start them):**

- The two-replica law (PR147)

## Done when

- Tests: a device on revision n and a hub on n+1 sync both ways with every event kept; a deprecated tag from an old device is accepted and from a current one refused; a claimed older fingerprint after a newer one was recorded changes nothing; the gate fails a deploy that would strand a recently seen device and ignores an unlisted fingerprint.
- Plan: "second half done in PR144" under EV02; EV02 done.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore-sync/src/hub/{DeviceLedger,Admission,SyncServer}.ts`, `packages/graph-eventstore-alchemy/src/Gate.ts`, tests, `docs/spec/sync-protocol.md`.

## Risks and defaults

- Default: "recently seen" is 30 days, an option of the gate; record it.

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
