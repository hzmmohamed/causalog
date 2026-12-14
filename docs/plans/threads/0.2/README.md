# Milestone 0.2: thread briefs

One file per pull request of milestone 0.2, sync and phones (the section "Milestone 0.2: sync and phones" of [`../../2026-12-11-rebuild-plan.md`](../../2026-12-11-rebuild-plan.md)). Each file is the whole brief for one top-level agent thread: the goal, what exists today (checked against `origin/main` at `ff9ee07` on 2026-12-13), the todos it covers with their plan entries and bodies copied in, the decisions that bind it, scope, acceptance criteria and commands, files, risks with defaults, and the same working rules. A thread needs nothing but its file and the repository.

**36 PRs in 8 waves**, about 42 agent-days in total, numbered **PR113–PR148** after 0.1's PR01–PR112. These are plan ids, not GitHub pull-request numbers (GitHub's #132 is not PR132). Every 0.2 todo is covered by exactly one PR row (split todos by several rows, each naming its part), except the owner acceptances **EV01**, **RW01** and **SEC01** and TM01's acceptance half, which are owner action OA-6. **AE12** and **AE13** (from the API ergonomics batch, DR-73) are 0.2 todos and have rows here.

**Snippets match `main`.** Every name, path and snippet in these briefs was checked against `origin/main` at `ff9ee07` after the API ergonomics batch (PR100–PR112): `Registry.define`, `Model.kit`, `Command.make`, `Requirement.make`, `Query.make`, `Commands.run`, `Queries.run`, `Memory.layer`. If `main` moves under a brief, `main` wins (working rule 1).

**Nothing here waits for open work.** No 0.2 PR depends on PR93 (the release workflow, waiting on OA-2 and OA-3) or on the open query-language PRs (GitHub #132, #134, #135, #137, #138, #139, #140; see [`../../query-language-reconciliation.md`](../../query-language-reconciliation.md)). Those touch `src/Query.ts`, `src/Queries.ts`, `src/Fold.ts` and `src/Command.ts`, which PR116, PR119 and PR127 also touch: whichever lands second rebases (working rule 7). None of them touches sync.

## How to launch

1. Launch each PR as its own top-level thread in `~/work/oss/graph-eventstore`, with a prompt that names its file (for example: "Carry out `docs/plans/threads/0.2/PR114-kv-store-package.md`.") and states the merge rule for that run (the files deliberately say nothing about merging).
2. A PR may start as soon as **every PR it depends on has merged into `main`** and **every decision in the box at its top is accepted** (OA-6). The waves below are the earliest round in which each PR can start; do not wait for a whole wave to finish.
3. **Ready now** (no dependency, no pending decision): [PR114](PR114-kv-store-package.md), [PR115](PR115-negating-events-kept.md), [PR116](PR116-handle-answers.md), [PR119](PR119-watch.md). Decision-free further down: [PR123](PR123-kv-sync-ports.md), [PR124](PR124-kv-positions.md), [PR126](PR126-cli.md), [PR127](PR127-atom.md), [PR129](PR129-kv-migration.md), [PR130](PR130-offline-guide.md). Everything else waits on OA-6; the sync track waits on DR-21 from its first PR (PR113), so DR-21 is the decision to accept first.
4. **PR132 moves the sync code** into `packages/sync`. Every PR that touches sync after it depends on it; PR113, PR122 and PR128 work in `packages/causalog/src` before it. PRs that change every store (PR115, PR125, PR131, PR133, PR135, PR140) touch the same store files: whichever lands second rebases.
5. Each thread ends with a status line, the PR URL, the head SHA and the state of its checks; its PR sets its own row of the progress table below. Parallel PRs edit neighbouring rows, so a PR opened earlier may conflict on that table after another merges: rebase it and keep both rows.

## Owner actions

| Id | What | Before |
|---|---|---|
| OA-6 | **Done 2026-12-13** (all accepted; DR-25 with causalog prefixes, DR-22 with a budget check in PR145). Accept (or amend) the pending 0.2 decisions in one pass: DR-20, DR-21, DR-22, DR-23, DR-24, DR-25, DR-40 ([decision card](decision-card.md)). This is the plan's todos **EV01**, **RW01**, **SEC01** and TM01's acceptance. Record it in `docs/decisions/README.md` (status `decided <date>`) and mark the four todos done in the plan | any PR with a pending-decision box (see the card's "Blocks" column) |
| OA-2 | (from 0.1) The npm names of `release.md` §4 already include `@causalog/kv`, `@causalog/sync`, `@causalog/atom` and `@causalog/auth-oidc`, the four packages 0.2 adds | publishing them (PR93's workflow), not these PRs |

Which briefs each pending decision blocks (directly or through a dependency):

| Decision | Briefs |
|---|---|
| DR-20 | [PR121](PR121-required-backlink-note.md), [PR125](PR125-unknown-tags-kept.md), [PR131](PR131-required-backlink.md), [PR144](PR144-handshake-fingerprints.md), [PR147](PR147-evolution-law.md) |
| DR-21 | [PR113](PR113-sync-protocol-spec.md), [PR122](PR122-hub-results.md), [PR128](PR128-hub-client-port.md), [PR132](PR132-sync-package.md), [PR133](PR133-sync-device.md), [PR134](PR134-replicator-records.md), [PR135](PR135-chain-one-transaction.md), [PR136](PR136-authentication-port.md), [PR137](PR137-hub-interim-ports.md), [PR138](PR138-actor-backlinks.md), [PR139](PR139-auth-oidc.md), [PR140](PR140-quarantine.md), [PR141](PR141-alias-table.md), [PR142](PR142-backup-watermark.md), [PR143](PR143-sync-benchmarks.md), [PR144](PR144-handshake-fingerprints.md), [PR145](PR145-admission-checks.md), [PR146](PR146-recorded-time.md), [PR147](PR147-evolution-law.md), [PR148](PR148-sync-convergence.md) |
| DR-22 | [PR145](PR145-admission-checks.md), [PR148](PR148-sync-convergence.md) |
| DR-23 | [PR117](PR117-clock-port.md), [PR146](PR146-recorded-time.md) |
| DR-24 | [PR120](PR120-rewrite-plan.md), [PR141](PR141-alias-table.md) |
| DR-25 | [PR132](PR132-sync-package.md), [PR133](PR133-sync-device.md), [PR134](PR134-replicator-records.md), [PR135](PR135-chain-one-transaction.md), [PR136](PR136-authentication-port.md), [PR137](PR137-hub-interim-ports.md), [PR138](PR138-actor-backlinks.md), [PR139](PR139-auth-oidc.md), [PR140](PR140-quarantine.md), [PR141](PR141-alias-table.md), [PR142](PR142-backup-watermark.md), [PR143](PR143-sync-benchmarks.md), [PR144](PR144-handshake-fingerprints.md), [PR145](PR145-admission-checks.md), [PR146](PR146-recorded-time.md), [PR147](PR147-evolution-law.md), [PR148](PR148-sync-convergence.md) |
| DR-40 | [PR118](PR118-actor-value.md), [PR136](PR136-authentication-port.md), [PR137](PR137-hub-interim-ports.md), [PR138](PR138-actor-backlinks.md), [PR139](PR139-auth-oidc.md), [PR140](PR140-quarantine.md), [PR144](PR144-handshake-fingerprints.md), [PR145](PR145-admission-checks.md), [PR146](PR146-recorded-time.md), [PR147](PR147-evolution-law.md), [PR148](PR148-sync-convergence.md) |

## Waves

| Wave | PRs |
|---|---|
| 1 | [PR113](PR113-sync-protocol-spec.md), [PR114](PR114-kv-store-package.md), [PR115](PR115-negating-events-kept.md), [PR116](PR116-handle-answers.md), [PR117](PR117-clock-port.md), [PR118](PR118-actor-value.md), [PR119](PR119-watch.md), [PR120](PR120-rewrite-plan.md), [PR121](PR121-required-backlink-note.md) |
| 2 | [PR122](PR122-hub-results.md), [PR123](PR123-kv-sync-ports.md), [PR124](PR124-kv-positions.md), [PR125](PR125-unknown-tags-kept.md), [PR126](PR126-cli.md), [PR127](PR127-atom.md) |
| 3 | [PR128](PR128-hub-client-port.md), [PR129](PR129-kv-migration.md), [PR130](PR130-offline-guide.md), [PR131](PR131-required-backlink.md) |
| 4 | [PR132](PR132-sync-package.md) |
| 5 | [PR133](PR133-sync-device.md), [PR134](PR134-replicator-records.md), [PR135](PR135-chain-one-transaction.md), [PR136](PR136-authentication-port.md), [PR137](PR137-hub-interim-ports.md) |
| 6 | [PR138](PR138-actor-backlinks.md), [PR139](PR139-auth-oidc.md), [PR140](PR140-quarantine.md), [PR141](PR141-alias-table.md), [PR142](PR142-backup-watermark.md), [PR143](PR143-sync-benchmarks.md), [PR144](PR144-handshake-fingerprints.md) |
| 7 | [PR145](PR145-admission-checks.md), [PR146](PR146-recorded-time.md), [PR147](PR147-evolution-law.md) |
| 8 | [PR148](PR148-sync-convergence.md) |

## Critical path

8 PRs, about 11.5 agent-days end to end, not counting review and rebase waits or OA-6:

PR113 → PR122 → PR128 → PR132 → PR137 → PR140 → PR145 → PR148

The sync track (SP01 → T12 → T44b → SEC04 → SEC02 → V11) is sequential; the key-value store (PR114 → PR123/PR124/PR129), queries and atoms (PR119 → PR126/PR127 → PR130), AE12, T50 and the identity track (PR118 → PR136 → PR138/PR139) run beside it. Keep the path's PRs moving first.

## PRs

| PR | File | Todos | Depends on | Wave | Size |
|---|---|---|---|---|---|
| PR113 | [PR113-sync-protocol-spec.md](PR113-sync-protocol-spec.md) | SP01 | — | 1 | M+ (1½ d) |
| PR114 | [PR114-kv-store-package.md](PR114-kv-store-package.md) | T31 (first half) | — | 1 | L (2 d) |
| PR115 | [PR115-negating-events-kept.md](PR115-negating-events-kept.md) | T50 | — | 1 | M (1 d) |
| PR116 | [PR116-handle-answers.md](PR116-handle-answers.md) | AE12 | — | 1 | S (1 d) |
| PR117 | [PR117-clock-port.md](PR117-clock-port.md) | TM01 (the code half; the acceptance is owner action OA-6) | — | 1 | S (½ d) |
| PR118 | [PR118-actor-value.md](PR118-actor-value.md) | I02 | — | 1 | M (1 d) |
| PR119 | [PR119-watch.md](PR119-watch.md) | U03 (first half) | — | 1 | M+ (1½ d) |
| PR120 | [PR120-rewrite-plan.md](PR120-rewrite-plan.md) | RW02 (first half) | — | 1 | M+ (1½ d) |
| PR121 | [PR121-required-backlink-note.md](PR121-required-backlink-note.md) | AE13 (first half: the design note) | — | 1 | S (½ d) |
| PR122 | [PR122-hub-results.md](PR122-hub-results.md) | T12 (first half) | PR113 | 2 | M+ (1½ d) |
| PR123 | [PR123-kv-sync-ports.md](PR123-kv-sync-ports.md) | T31 (second half) | PR114 | 2 | M (1 d) |
| PR124 | [PR124-kv-positions.md](PR124-kv-positions.md) | T27d | PR114 | 2 | M (1 d) |
| PR125 | [PR125-unknown-tags-kept.md](PR125-unknown-tags-kept.md) | EV02 (first half) | PR114 | 2 | M (1 d) |
| PR126 | [PR126-cli.md](PR126-cli.md) | U03 (second half) | PR119 | 2 | M (1 d) |
| PR127 | [PR127-atom.md](PR127-atom.md) | UI01 | PR119 | 2 | M (1 d) |
| PR128 | [PR128-hub-client-port.md](PR128-hub-client-port.md) | T12 (second half) | PR122 | 3 | M+ (1½ d) |
| PR129 | [PR129-kv-migration.md](PR129-kv-migration.md) | MG02 | PR123 | 3 | M (1 d) |
| PR130 | [PR130-offline-guide.md](PR130-offline-guide.md) | UI02 | PR127 | 3 | S (½ d) |
| PR131 | [PR131-required-backlink.md](PR131-required-backlink.md) | AE13 (second half: the build) | PR121, PR125 | 3 | M+ (1½ d) |
| PR132 | [PR132-sync-package.md](PR132-sync-package.md) | T44b | PR128 | 4 | L (2 d) |
| PR133 | [PR133-sync-device.md](PR133-sync-device.md) | T13 | PR132 | 5 | M+ (1½ d) |
| PR134 | [PR134-replicator-records.md](PR134-replicator-records.md) | T14 | PR132 | 5 | M (1 d) |
| PR135 | [PR135-chain-one-transaction.md](PR135-chain-one-transaction.md) | SC01 | PR132, PR114 | 5 | M+ (1½ d) |
| PR136 | [PR136-authentication-port.md](PR136-authentication-port.md) | I03 | PR118, PR132 | 5 | M (1 d) |
| PR137 | [PR137-hub-interim-ports.md](PR137-hub-interim-ports.md) | SEC04 | PR118, PR132 | 5 | M (1 d) |
| PR138 | [PR138-actor-backlinks.md](PR138-actor-backlinks.md) | I05 | PR118, PR136 | 6 | M+ (1½ d) |
| PR139 | [PR139-auth-oidc.md](PR139-auth-oidc.md) | I06 | PR136 | 6 | M (1 d) |
| PR140 | [PR140-quarantine.md](PR140-quarantine.md) | SEC02 (first half: verdicts and quarantine) | PR137 | 6 | M+ (1½ d) |
| PR141 | [PR141-alias-table.md](PR141-alias-table.md) | RW02 (second half) | PR120, PR114, PR133 | 6 | M+ (1½ d) |
| PR142 | [PR142-backup-watermark.md](PR142-backup-watermark.md) | T51 | PR133, PR124 | 6 | M (1 d) |
| PR143 | [PR143-sync-benchmarks.md](PR143-sync-benchmarks.md) | PF02 | PR133, PR123 | 6 | S (1 d) |
| PR144 | [PR144-handshake-fingerprints.md](PR144-handshake-fingerprints.md) | EV02 (second half) | PR125, PR137 | 6 | M (1 d) |
| PR145 | [PR145-admission-checks.md](PR145-admission-checks.md) | SEC02 (second half: the checks and budgets) | PR140, PR136, PR138 | 7 | M+ (1½ d) |
| PR146 | [PR146-recorded-time.md](PR146-recorded-time.md) | TM02 | PR117, PR140 | 7 | M (1 d) |
| PR147 | [PR147-evolution-law.md](PR147-evolution-law.md) | EV03 | PR144, PR133 | 7 | S (½ d) |
| PR148 | [PR148-sync-convergence.md](PR148-sync-convergence.md) | V11 | PR145, PR133 | 8 | M (1 d) |

## Progress

Status is one of `not started`, `in progress`, `PR open`, `merged`. Each thread sets its own row to `merged` with its PR link and thread in its own PR, so the row reaches `main` exactly when it becomes true. A launcher that wants `in progress` or `PR open` visible on `main` sets them in a small docs commit; otherwise they live in the thread list and on GitHub.

| PR | Status | PR link | Thread |
|---|---|---|---|
| PR113 | merged | [#156](https://github.com/hzmmohamed/causalog/pull/156) | pr/113-sync-protocol-spec |
| PR114 | merged | [#151](https://github.com/hzmmohamed/causalog/pull/151) | 8f704813-d888-4f7f-b80d-4fd4c2618f44 (coordinator) |
| PR115 | merged | [#155](https://github.com/hzmmohamed/causalog/pull/155) | 8f704813-d888-4f7f-b80d-4fd4c2618f44 (coordinator) |
| PR116 | merged | [#150](https://github.com/hzmmohamed/causalog/pull/150) | PR116 thread, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR117 | merged | [#168](https://github.com/hzmmohamed/causalog/pull/168) | pr/117-clock-port, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR118 | merged | [#157](https://github.com/hzmmohamed/causalog/pull/157) | 8f704813-d888-4f7f-b80d-4fd4c2618f44 (coordinator) |
| PR119 | merged | [#154](https://github.com/hzmmohamed/causalog/pull/154) | 8f704813-d888-4f7f-b80d-4fd4c2618f44 (coordinator) |
| PR120 | merged | [#166](https://github.com/hzmmohamed/causalog/pull/166) | pr/120-rewrite-plan, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR121 | merged | [#165](https://github.com/hzmmohamed/causalog/pull/165) | pr/121-required-backlink-note, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR122 | merged | [#159](https://github.com/hzmmohamed/causalog/pull/159) | PR122 thread, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR123 | merged | [#161](https://github.com/hzmmohamed/causalog/pull/161) | pr/123-kv-sync-ports, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR124 | merged | [#164](https://github.com/hzmmohamed/causalog/pull/164) | PR124 thread, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR125 | merged | [#158](https://github.com/hzmmohamed/causalog/pull/158) | PR125 thread, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR126 | merged | [#172](https://github.com/hzmmohamed/causalog/pull/172) | pr/126-cli, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR127 | merged | [#162](https://github.com/hzmmohamed/causalog/pull/162) | pr/127-atom, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR128 | merged | [#163](https://github.com/hzmmohamed/causalog/pull/163) | PR128 thread, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR129 | merged | [#171](https://github.com/hzmmohamed/causalog/pull/171) | pr/129-kv-migration, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR130 | merged | [#190](https://github.com/hzmmohamed/causalog/pull/190) | pr/130-offline-guide, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR131 | merged | [#169](https://github.com/hzmmohamed/causalog/pull/169) | pr/131-required-backlink, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR132 | merged | [#170](https://github.com/hzmmohamed/causalog/pull/170) | pr/132-sync-package, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR133 | merged | [#175](https://github.com/hzmmohamed/causalog/pull/175) | pr/133-sync-device, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR134 | merged | [#187](https://github.com/hzmmohamed/causalog/pull/187) | pr/134-replicator-records, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR135 | merged | [#177](https://github.com/hzmmohamed/causalog/pull/177) | pr/135-chain-one-transaction, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR136 | merged | [#176](https://github.com/hzmmohamed/causalog/pull/176) | pr/136-authentication-port, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR137 | merged | [#174](https://github.com/hzmmohamed/causalog/pull/174) | pr/137-hub-interim-ports, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR138 | merged | [#180](https://github.com/hzmmohamed/causalog/pull/180) | pr/138-actor-backlinks, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR139 | merged | [#185](https://github.com/hzmmohamed/causalog/pull/185) | pr/139-auth-oidc, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR140 | merged | [#179](https://github.com/hzmmohamed/causalog/pull/179) | pr/140-quarantine, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR141 | merged | [#181](https://github.com/hzmmohamed/causalog/pull/181) | pr/141-alias-table, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR142 | merged | [#183](https://github.com/hzmmohamed/causalog/pull/183) | pr/142-backup-watermark, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR143 | merged | [#186](https://github.com/hzmmohamed/causalog/pull/186) | pr/143-sync-benchmarks, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR144 | merged | [#182](https://github.com/hzmmohamed/causalog/pull/182) | pr/144-handshake-fingerprints, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR145 | merged | [#188](https://github.com/hzmmohamed/causalog/pull/188) | pr/145-admission-checks, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR146 | merged | [#189](https://github.com/hzmmohamed/causalog/pull/189) | pr/146-recorded-time, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR147 | merged | [#184](https://github.com/hzmmohamed/causalog/pull/184) | pr/147-evolution-law, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
| PR148 | merged | [#191](https://github.com/hzmmohamed/causalog/pull/191) | pr/148-sync-convergence, launched from 8f704813-d888-4f7f-b80d-4fd4c2618f44 |
