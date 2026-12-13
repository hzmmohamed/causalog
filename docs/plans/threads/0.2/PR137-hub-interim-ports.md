# PR137: The hub's interim ports: receive gate, standing and write relations as application functions

> **Pending owner decisions:** this PR builds on **DR-40**; through its dependencies on **DR-21** (PR113, PR122, PR128), **DR-25** (PR132), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(sync): Sync.hub with receive, standing and write relations as application functions; per-device acknowledged position (SEC04)`  
**Branch:** `pr/137-hub-interim-ports`  
**Todos:** SEC04  
**Depends on:** [PR118](PR118-actor-value.md), [PR132](PR132-sync-package.md)  
**Wave:** 5 · **Size:** M (1 d)  
**Unblocks:** [PR140](PR140-quarantine.md), [PR144](PR144-handshake-fingerprints.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of graph-eventstore. It assumes nothing but the repository.

## Goal

A hub is configured in one place, `Sync.hub({ authenticate, admit, receive })`, where what a device may receive, and its standing and write relations, are functions the application supplies until the policy derives them (A06, 0.4); the hub records, per device, its last acknowledged position, which admission evaluates as of.

```ts
const hub = Sync.hub({
  authenticate: Authentication.bearer({ jwks }),                    // I06; a device key from I12
  admit: Admission.make(registry, {
    relations: { assignedCourier: (actor, assignment, asOf) => …, isTheCourier: (actor, courier, asOf) => … },
    standing: (actor, asOf) => …,                                   // what the actor could read at `asOf`
  }),
  receive: (actor, selection) => …,
})
```
(`docs/architecture/target-api.md` §6; `authenticate` arrives with PR136/PR139, and until PR136 merges this PR takes the actor the RPC middleware provides.)

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- Today: `SyncServerLive` needs `EventStore | Sequenced | SyncInbox` and takes no options; the gate comes from an optional `SyncGatekeeper` service (`forCaller(caller) → SyncCallerGate { authorizeChain, canRead }`) in `packages/graph-eventstore-sync/src/hub/SyncServer.ts` (moved by PR132).
- Round 2 (R2A-02): today's `SyncCallerGate.canRead` moves behind `receive`; A06 (0.4) implements all three from the policy.
- "As of when" (`threat-model.md` §3): write authority and standing are judged as of the hub position the device last acknowledged; a position the hub issued, which the device cannot forge.
- PR133 records the hub token on the device when a chain is acknowledged; this PR records the position on the hub per device (`origin`).

### Builds on

- **PR118** (I02): The library's `Actor` value: authentication context, digests, identity (absorbs A02).
- **PR132** (T44b): The workspace package `graph-eventstore-sync`; the legacy sync code goes.

## Todos covered

### SEC04. The hub's interim ports: receive gate, standing and write relations as application functions

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** T12, I02 · **detail** [`architecture/threat-model.md`](../../../architecture/threat-model.md) §3; [`architecture/target-api.md`](../../../architecture/target-api.md) §6
- **Review round 2:** New (R2A-02). `Sync.hub({ receive: (actor, selection) => …, admit: Admission.make(registry, { relations: { name: (actor, anchor, asOf) => … }, standing: (actor, asOf) => … }) })`; today's `SyncCallerGate.canRead` moves behind `receive`. A06 (0.4) implements all three from the policy. The hub records, per device, its last acknowledged position, which admission evaluates `asOf`.
- **Done when:** law:access-9's 0.2 form passes against the application functions with a stale, a revoked-after-recording and a modified device.

**Detailed body:**

The design is in `docs/architecture/threat-model.md` §2–§3; `docs/architecture/target-api.md` §6 (the `Sync.hub` sketch, quoted in Context): read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-26** — Admission judges an act's standing as of the device's last acknowledged sync; events outside it are quarantined, never dropped, until an authorized hub command accepts or rejects them. (`docs/decisions/README.md` DR-26 (decided 2026-12-11))
- **DR-27** — The actor value, the `Authentication` port, actor-marked backlinks and the bearer-token adapter (I02, I03, I05, I06) are in 0.2, because admission needs an authenticated author; 0.2 publishes `-auth-oidc`. (`docs/decisions/README.md` DR-27 (decided 2026-12-11))
- **DR-40** **(recommended, not yet accepted)** — Authentication names: `Authentication`, `Principals`, `CredentialStore`, `Identity`; "account" for the default principal (authentication OQ1). (`docs/decisions/README.md` DR-40 (recommended); [decision card](decision-card.md#dr-40-authentication-names-moved-from-04))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `Sync.hub(options)` in `graph-eventstore-sync/hub`: a Layer building the hub from `admit` (an `Admission` value) and `receive`; `SyncGatekeeper` and `SyncCallerGate` removed.
- `Admission.make(registry, { relations, standing })`: holds the application functions with their types (`(actor, anchor, asOf) => Effect<boolean>`, `(actor, asOf) => Effect<Standing>`); this PR evaluates nothing new with them except what `canRead` did; PR140 and PR145 build admission on them.
- Per-device acknowledged position: the hub stores, per `origin`, the last position it acknowledged to that device and the device's recorded registry fingerprint (written by PR144), in a hub-side table of the store (a numbered migration on Postgres and SQLite; memory and key-value in their own way) behind a small port (`DeviceLedger`).
- law:access-9's 0.2 form: against the application functions, a stale device, a device whose grant was revoked after it recorded, and a modified device; tests.

**Out (other PRs or later milestones; do not start them):**

- Admission's checks and quarantine (PR140, PR145)
- Policy-derived functions (A06, 0.4)

## Done when

- law:access-9's 0.2 form passes against the application functions with a stale, a revoked-after-recording and a modified device.
- `grep -rn "SyncGatekeeper\|SyncCallerGate" packages/*/src` finds nothing.
- Plan: "Done in PR137" under SEC04.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/graph-eventstore-sync/src/hub/` (`Hub.ts` for `Sync.hub`, `Admission.ts`, `DeviceLedger.ts`), the store packages (ledger table and migration), tests, `docs/spec/sync-protocol.md` if receive changes what `FetchByFilter` returns.

## Risks and defaults

- Default: the ledger lives in the hub's own store, keyed by `origin`; record it.
- law:access-9 is `docs/architecture/authorization.md:849` ("Admission is exact"); quote its 0.2 form in the test's doc comment.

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
