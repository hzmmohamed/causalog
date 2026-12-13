# PR145: Admission's checks: authentication, budgets, write authority, standing, path agreements, canonical form

> **Pending owner decisions:** this PR builds on **DR-22**; through its dependencies on **DR-21** (PR113, PR122, PR128, PR140), **DR-25** (PR132), **DR-40** (PR118, PR136, PR137, PR138), still *recommended*, not accepted (owner action OA-6; [decision card](decision-card.md)). Launch it after OA-6, or earlier only if the launcher says so. It is written as if each recommendation were accepted; if the register shows otherwise when you start, follow the register (working rule 5).

**PR title:** `feat(sync): admission's checks and budgets — write relations and standing as of the last acknowledged sync (SEC02, second half)`  
**Branch:** `pr/145-admission-checks`  
**Todos:** SEC02 (second half: the checks and budgets)  
**Depends on:** [PR140](PR140-quarantine.md), [PR136](PR136-authentication-port.md), [PR138](PR138-actor-backlinks.md)  
**Wave:** 7 · **Size:** M+ (1½ d)  
**Unblocks:** [PR148](PR148-sync-convergence.md)

This file is a complete brief for one pull request of milestone 0.2 (sync and phones) of causalog. It assumes nothing but the repository.

> **Owner note (DR-22, 2026-12-13):** before building the budgets, confirm that the 10,000-parked-events budget counts only events waiting on a missing parent. If a full field day of offline location pings (about one every 5 seconds, roughly 17,000 a day) could reach it, raise the default and say so in the PR body.

## Goal

Every synced submission passes admission before anything is stored: refused whole if anonymous or over budget; refused per event if forged, non-canonical, detached, of a `hub` class or authored as someone else or breaking a path agreement; quarantined per event if the declared write relation or the standing fails as of the device's last acknowledged sync.

## Context: what exists today

Checked against `origin/main` at `ff9ee07` (2026-12-13).

- PR140's verdict pipeline and quarantine; PR137's `Admission.make(registry, { relations, standing })` and the per-device acknowledged position; PR136's authentication on the sync RPC; PR138's `AuthorMismatch` and `AuthoringClassRefused`.
- Write authority per tag: `authoring: { device: { relation, at } }` in the threat model; PR138 added `authoring: "device" | "hub"`. This PR extends the `device` form with the relation name and the anchor backlink (`at`), as `threat-model.md` §3 writes it.
- Budgets (DR-22): 2,000 events a chain, 64 ancestors deep inside a chain, 10,000 parked events a device, 8 MB a request; the hub already caps bytes (`SyncMaxBatchBytes`, default `SYNC_MAX_BATCH_BYTES = 4 MiB`).
- Path agreements: `agree` on the registry and `PathAgreementViolated` (store side, `PathAgreement.ts`); canonical form: `checkCanonical`/`canonicalRefusal` (`EventHash.ts`, the hub's `canonicalRefusal`).
- Structural refusals use admission's own error tags (round 2): `PayloadNotCanonical`, `MissingCausalParent`, hash mismatch, `AuthoringClassRefused`, `AuthorMismatch`, `PathAgreementFailed`; row 19: a backlink to an id the device cannot read gets the same verdict as one to a missing id (`ParentUnavailable`) to the device, quarantined on the hub.

### Builds on

- **PR140** (SEC02 (first half: verdicts and quarantine)): Admission's verdicts and the quarantine on the hub.
- **PR136** (I03): The `Authentication` port and its composition.
- **PR138** (I05): Actor-marked backlinks filled by the pipeline, and the authoring class per tag.

## Todos covered

**This PR's part:** Every row of `threat-model.md` §3's table except the time row (PR146), the signature row (device keys, 0.4) and the sidecar row (PD04, 0.4), on PR140's verdict pipeline.

### SEC02. Admission on the hub: authoring classes, author, standing, budgets

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes and amendments):

- **Milestone** 0.2 · **size** M · **depends on** SEC01, I05, T12, SEC04; DR-26 · **detail** [`architecture/threat-model.md`](../../../architecture/threat-model.md) §3
- **Review round 1:** B-01 and owner decision 1. Standing comes from a function the application supplies until A06 derives it from the policy.
- **Review round 2:** Admission as amended (owner, round-2 item 4; R2B-01, R2B-07, R2B-14, R2B-16): per-event verdicts, the declared write relation and standing on every backlink judged as of the device's last acknowledged sync, quarantine (stored, excluded from folds, accepted or rejected by a hub command) instead of refusal for those, structural refusals with admission's own error tags, path agreements and canonical form checked; the sidecar row arrives with PD04.

**Detailed body:**

The design is in `docs/architecture/threat-model.md` §3 (the table; read it whole) and §4 rows 1, 2, 14, 19: read it there. This file's Scope lists what the PR builds from it.

## Decisions that bind it

- **DR-22** **(decided 2026-12-13)** — The threat model and admission budgets (`docs/architecture/threat-model.md`, as amended in round 2); the budgets are options whose defaults are stated there (2,000 events a chain, 64 ancestors deep inside a chain, 10,000 parked events a device, 8 MB a request). (`docs/decisions/README.md` DR-22 (recommended); [decision card](decision-card.md#dr-22-the-threat-model-and-admission-budgets-todo-sec01))
- **DR-26** — Admission judges an act's standing as of the device's last acknowledged sync; events outside it are quarantined, never dropped, until an authorized hub command accepts or rejects them. (`docs/decisions/README.md` DR-26 (decided 2026-12-11))
- **DR-27** — The actor value, the `Authentication` port, actor-marked backlinks and the bearer-token adapter (I02, I03, I05, I06) are in 0.2, because admission needs an authenticated author; 0.2 publishes `@causalog/auth-oidc`. (`docs/decisions/README.md` DR-27 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- The checks as `Admission` steps in the §3 order, each with a test: anonymous; budgets (options with DR-22's defaults; `bytes` replaces the 4 MiB cap's default of 8 MB per the decision, stated); re-hash, canonical form, parents held or earlier; authoring class from the hub's registry; author; path agreements; write relation at its anchor as of the device's acknowledged position; standing on every backlink as of it.
- `authoring: { device: { relation, at } }` in `Registry.define` (the relation's name is a key of `Admission.make`'s `relations`).
- Schema-level size limits lint for `device` tags (§4 row 14): unbounded `S.Array` or string fields on a `device` tag are a lint warning.
- The spec lists every admission verdict and reason; version bump.

**Out (other PRs or later milestones; do not start them):**

- `ClockAhead` (PR146)
- Signatures over a submission (I13, 0.4)
- Sidecars (PD04, 0.4)
- Policy-derived relations (A06, 0.4)

## Done when

- One test per row of §3 in scope; a revocation recorded after the device's acknowledged position does not refuse what the device recorded before it (catalogue item AC32).
- Plan: "second half done in PR145" under SEC02; SEC02 done.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `pnpm api-report:check` (regenerate and commit the reports when they change), `pnpm error-catalogue:check`, `pnpm import-cycles`, `pnpm dist-smoke`, `pnpm alchemy-imports`
- `node scripts/plan-graph.ts`
- a changeset whenever an API report changed (`node scripts/changeset-check.ts origin/main`)
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README); paste both summary lines

## Files likely touched

`packages/sync/src/hub/{Admission,SyncServer}.ts`, `packages/causalog/src/{RegistryDefine,EventRegistry,DomainLint}.ts`, tests, `docs/spec/sync-protocol.md`, `api/errors.md` (new reasons).

## Risks and defaults

- The budgets are DR-22's (recommended); if the owner changes a number, follow the register.
- Default: a check that needs the store (standing, relations) runs once per event with the application function's own caching; no cache in the library in 0.2.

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
