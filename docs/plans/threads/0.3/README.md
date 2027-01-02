# Milestone 0.3: thread briefs

One file per pull request of milestone 0.3, materialisation and serverless (the section "Milestone 0.3: materialisation and serverless" of [`../../2026-12-11-rebuild-plan.md`](../../2026-12-11-rebuild-plan.md)). Each file is the whole brief for one top-level agent thread: the goal, what exists today (checked against `origin/main` at `497e84bd` on 2026-12-16), the todo's issue, plan entry and detail, the decisions that bind it, scope in and out, the files it likely touches, risks with defaults, done when, the commands, and the same working rules. A thread needs nothing but its file, its issue and the repository.

**39 PRs in 7 waves**, about 48.5 agent-days in total, numbered **PR150–PR189** after 0.2's PR113–PR148. These are plan ids, not GitHub pull-request numbers (GitHub's #167 is not a plan id). **PR149 and PR167 are not used**: the plan's QL03a entry already says "PR149" for GitHub #149, and #167 is the query-language batch this README reconciles with, so neither name is reused.

**Every open 0.3 todo is in exactly one row**: one of the PR table below (Q07 is split across two rows, each naming its half), or the owner gates table (QL01 and RX01, which are acceptances, not threads). The 39 open todo issues of the milestone (#198–#236) are all accounted for, and the three other open issues of the milestone that are not decisions or this planning issue are folded in: #351 has its own row, #353 and #354 are inside PR163 and PR168 (see "Reconciliation").

**The plan wins.** Where a brief's issue (its snapshot of the plan entry, taken 2026-12-15) or its detail body differs from the plan, the brief follows the plan and says so. Each disagreement found while writing these briefs is listed under "Where the plan and the issues differ".

## Reconciliation with #167

#167 (merged 2026-12-13) landed the query-language batch (DR-79): it pulled T36a, Q06, T37 and T38 forward from 0.3 and added the QL todos to the milestone. [`../../query-language-reconciliation.md`](../../query-language-reconciliation.md) says how the stacked PRs related to the milestone; the plan's entries carry a "Done in #167" line each.

| Todo | State | In these briefs |
|---|---|---|
| T36a, T36b (and T36c), T37, T38, Q06 | done in #167 | no row; their dependents count them as merged |
| QL02, QL03a, QL03b, QL04, QL05, QL06, QL07 | done in #167 | no row |
| **QL01** | the note is written ([`reducers.md`](../../../architecture/reducers.md), #167) and **accepted by the owner on 2027-01-01** (#236, batch 12, Q-8) | no PR row: an owner gate (below), done |
| Q07 | done: its first half in PR163 (#202), its second in PR169 (#461); **rescoped by #167**: the SQL accelerator is the reducers' SQL per store (QL03a), hand-written accelerators remain for `reduce` and `list`; the policies and the `Materialize` surface were left to it by QL03b | two rows: [PR163](PR163-materialisation-policies.md) (policies, `Materialize`, `QueryBoundExceeded`), [PR169](PR169-sql-accelerator.md) (the accelerator, shadow-read) |
| Q08 | done in #677 (PR175); **narrowed by DR-75**: handler-written tables only (derived tables are QL03b's) | [PR175](PR175-declared-as-queries.md) |
| DX01 | unchanged dependencies; `Query.describe` (QL07) and `Footprint.of` over templates (QL05) are what it shows | [PR156](PR156-inspect.md) |
| T45 | first part (T45a, the legacy projectors deleted, DR-31) done in #201; second part (T45b, the four projection packages, with #354's `Tombstone`, `QbTable` and `Warm` entries) done in #511; third part (T45c, the warm layer and the pool gauges) done in #512 | [PR168](PR168-projection-packages.md) |
| L08 | split by batch 12 (#672): done; its first part (L08a, #673: `Backfill.run`, `Warm.projectors`, `Warm.leftovers`, `Warm.drop`) and its second (L08b, #210: `Causalog.Materialisation`, `CausalogAws.backfill` and `serveBackfill`) | [PR184](PR184-materialisation-deploy.md) |
| RX02 | done: its first part (RX02a, reactions over `subscribe` with a durable cursor, memory and Postgres) in #231, its second (RX02b, schedules, `Reaction.schedule`) in #674; RX03 (#232, reactions in the explorer) done | [PR183](PR183-reactions.md) |
| L15 | done in #703 (#211, Q-7): six CloudWatch alarms per model on the wake's queues (`CausalogAws.alarms`); the account run is the owner's | [PR185](PR185-alarms-telemetry.md) |
| L16 | done in #702 (PR189): `causalog migrate`, `backfill` and `manifest` in `@causalog/api`'s CLI; `storage migrate` and `access apply` left to their todos | [PR189](PR189-cli-without-alchemy.md) |
| L09 | split by batch 13 (#675): its first part done (L09a, #233: `CausalogCloudflare.unit`, one unit on a Durable Object with its `Api`, sync hub and sockets); the second (L09b, #684: the layout resource and the example) not started | [PR182](PR182-cloudflare-units.md) |
| C10a | not started; #167's `qb/QbSqlite.ts` renders SQLite DDL and an LWW upsert, and leaves the target to C10a | [PR179](PR179-sqlite-projection-target.md) |

What #167 left open, and where it went:

- **#353**, `Query.run` does not refuse beyond `bound` (no `QueryBoundExceeded`), found by the docs-coverage thread (#197). `queries.md` §6 says a query is refused beyond its bound *unless it has a materialisation policy*, so the refusal and its exception belong with the policies: **PR163** builds it (Q07's first half).
- **#354**, warm tables, stored tombstones and effect-qb tables have no public entry point. The entry points are decided where the code moves: **PR168** (T45) exports them from the projection packages (its default: `Tombstone` and `QbTable` from `@causalog/projection-postgres`, `QbTable` under its own subpath, `Warm` from `@causalog/projection`), and **PR163** puts the policies on the core's query kit.
- **#351**, three stale texts the same thread left (the hub's doc example, the spec's version examples, the parked budget's wording): its own small PR, **PR157**, with no plan id. Its third item is DR-22's meaning, so the brief asks the owner rather than deciding.
- QL03b's other leftovers (`Queries.explain` over stored witnesses, SQLite warm tables, pruning old warm tables after a spec change, which #673 lists and drops on request: `Warm.leftovers`, `Warm.drop`) and T36b's (a pruning rule for tombstones under DR-30, `ModelTable`'s key validation, applied log and miss counts) are not 0.3 todos in the plan and get no row; a brief that meets one records it in its PR body.

## How to launch

1. Launch each PR as its own top-level thread in `~/work/oss/graph-eventstore`, with a prompt that names its file (for example: "Carry out `docs/plans/threads/0.3/PR150-drain-reports.md`.") and states the merge rule for that run (the files say nothing about merging; during the factory trial the owner acks every merge).
2. **Criteria first.** A todo whose issue carries an approved `## Completion criteria` block launches as the factory does ([`../../../factory/criteria.md`](../../../factory/criteria.md)): the criteria PR lands the tests, then the brief's PR closes the issue. Only E03 (#228, [PR151](PR151-connection-error-transient.md)) has a block today; the others get theirs before launch, and a brief's "Done when" points to it once it exists.
3. A PR may start as soon as **every PR it depends on has merged into `main`** and **every decision in the box at its top is decided** (the [decision card](decision-card.md)). The waves below are the earliest round in which each PR can start; do not wait for a whole wave to finish.
4. **Ready now** (no dependency, no pending decision): [PR150](PR150-drain-reports.md), [PR151](PR151-connection-error-transient.md), [PR152](PR152-workers-hygiene.md), [PR154](PR154-export-import.md), [PR155](PR155-cost-per-target.md), [PR156](PR156-inspect.md), [PR157](PR157-stale-examples.md). [PR153](PR153-do-sql-port.md) has no dependency but starts the Durable Object track, which is DR-32's.
5. **PR168 (T45) moves the projector code** into the `@causalog/projection*` packages, as 0.2's PR132 moved sync. The PRs that touch projector code are ordered around it: T15, T39, T40, E02, Q07's first half and L03 land before it (it depends on them), and Q08, Q09, L06, C13, C10a and RX02 after it (they depend on it). These ordering dependencies are beyond the plan's, and change no todo's dependencies in the plan.
6. Each thread ends with a status line, the PR URL, the head SHA and the state of its checks; its PR sets its own row of the progress table. Parallel PRs edit neighbouring rows, so a PR opened earlier may conflict on that table after another merges: rebase it and keep both rows.

## Owner gates and actions

Not threads: the owner decides, accepts or provides these. The register ([`../../../decisions/README.md`](../../../decisions/README.md)) gets each outcome in a small docs PR that closes the issue.

| Gate | What | Before |
|---|---|---|
| DR-31 to DR-34 | Decide each from the [decision card](decision-card.md). **DR-31 first**: it gates T45 ([PR168](PR168-projection-packages.md)), which is on the critical path and which eleven later PRs follow | the PRs with a pending-decision box (the card's "Gates" lines) |
| **RX01** (#230) | Accept reactions' scope: this todo is DR-33's acceptance (#336), done in the same pass | [PR183](PR183-reactions.md), [PR188](PR188-reactions-explorer.md) |
| **QL01** (#236) | **Done, 2027-01-01:** the owner accepted the reducers design note, [`reducers.md`](../../../architecture/reducers.md) (written in #167, with DR-75 to DR-77, which are decided), as built; QL01 is marked done in the plan. Was: accept or amend it | nothing in 0.3 waits on it: every QL todo built on the note is done |
| AWS credentials (no owner-action id yet) | An AWS account for the account runs of L05b, L06, L08 and L15 (the emulator runs need none). Like OA-4 for Cloudflare: through a secret prompt into GitHub secrets (DR-18's rule), never a chat | the account halves of [PR170](PR170-aws-store-wake.md), [PR177](PR177-aws-drain.md), [PR184](PR184-materialisation-deploy.md), [PR185](PR185-alarms-telemetry.md); the PRs themselves prove their done-when in `alchemy dev` |
| OA-4 (exists) | Cloudflare credentials in GitHub secrets, already provided for 0.1's deploy | the account deploy of [PR182](PR182-cloudflare-units.md) (L09) |
| OA-2 (exists) | `@causalog/do` and the four `@causalog/projection*` names are in DR-12's list; `@causalog/projection-sqlite` (PR179's default) is not | publishing them, not these PRs |

## Waves

| Wave | PRs | Agent-days |
|---|---|---|
| 1 | [PR150](PR150-drain-reports.md) T15, [PR151](PR151-connection-error-transient.md) E03, [PR152](PR152-workers-hygiene.md) C15, [PR153](PR153-do-sql-port.md) C02, [PR154](PR154-export-import.md) BK01, [PR155](PR155-cost-per-target.md) DOC04, [PR156](PR156-inspect.md) DX01, [PR157](PR157-stale-examples.md) #351 | 6.5 |
| 2 | [PR158](PR158-projector-runtime.md) T39, [PR159](PR159-do-sql-client.md) C03, [PR160](PR160-sqlite-sync-commit.md) C04 | 5 |
| 3 | [PR161](PR161-leases-setup-trace.md) T40, [PR162](PR162-step-commit-batch.md) E02, [PR163](PR163-materialisation-policies.md) Q07 (first half), [PR164](PR164-wake-budget-ports.md) L03, [PR165](PR165-ancestors-table.md) C05, [PR166](PR166-unit-store.md) C06 | 8.5 |
| 4 | [PR168](PR168-projection-packages.md) T45, [PR169](PR169-sql-accelerator.md) Q07 (second half), [PR170](PR170-aws-store-wake.md) L05b, [PR171](PR171-websocket-bridge.md) C08, [PR172](PR172-alarm-scheduler.md) C09, [PR173](PR173-do-sync-hub.md) C11, [PR174](PR174-workerd-conformance.md) C12 | 9 |
| 5 | [PR175](PR175-declared-as-queries.md) Q08, [PR176](PR176-freshness-per-query.md) Q09, [PR177](PR177-aws-drain.md) L06, [PR178](PR178-hyperdrive-drain.md) C13, [PR179](PR179-sqlite-projection-target.md) C10a, [PR180](PR180-r2-export.md) C14, [PR181](PR181-wrangler-example.md) C16, [PR182](PR182-cloudflare-units.md) L09, [PR183](PR183-reactions.md) RX02 | 13 |
| 6 | [PR184](PR184-materialisation-deploy.md) L08, [PR185](PR185-alarms-telemetry.md) L15, [PR186](PR186-alarm-step-host.md) C10b, [PR187](PR187-graph-test.md) L14, [PR188](PR188-reactions-explorer.md) RX03 | 5.5 |
| 7 | [PR189](PR189-cli-without-alchemy.md) L16 | 1 |

## Critical path

7 PRs, about 11 agent-days end to end, not counting review and rebase waits or the owner's decisions:

[PR150](PR150-drain-reports.md) (T15) → [PR158](PR158-projector-runtime.md) (T39) → [PR161](PR161-leases-setup-trace.md) (T40) → [PR168](PR168-projection-packages.md) (T45) → [PR177](PR177-aws-drain.md) (L06) → [PR184](PR184-materialisation-deploy.md) (L08) → [PR189](PR189-cli-without-alchemy.md) (L16)

The projector track (T15 → T39 → T40 → T45) feeds the AWS track (L03 → L05b → L06 → L08 → L16) and the materialisation track (Q07 → Q08, Q09). **DR-31 sits on it** (T45), so it is the decision to take first. The Durable Object track (C02 → C03, C04 → C06 → C08, C09, C11, C12 → L09, C16, C14, C10b, L14) runs beside it and waits on nothing but DR-32 and DR-34. BK01, DX01, DOC04, C15 and #351 are independent.

## Files likely touched

Files more than one 0.3 PR touches. Two PRs in the same group and the same wave run in parallel and **whichever lands second rebases** (working rule 8); a group whose PRs are ordered by dependency does not collide.

| Area | Files | PRs (wave) | How it is kept apart |
|---|---|---|---|
| **The four stores** | `packages/causalog/src/EventStoreMemory.ts`, `packages/postgres/src/{Append,Read,Options,Layers}.ts`, `packages/sqlite/src/{Append,Read,Schema,FilterSql,SyncColumns,Store}.ts`, `packages/kv/src/Store.ts`, the contract `packages/causalog/src/EventStore.ts`, conformance in `packages/testing/src/conformance/` | [PR154](PR154-export-import.md) BK01 (1, all four), [PR160](PR160-sqlite-sync-commit.md) C04 (2, SQLite), [PR164](PR164-wake-budget-ports.md) L03 (3, Postgres `onAppended`), [PR165](PR165-ancestors-table.md) C05 (3, SQLite), [PR178](PR178-hyperdrive-drain.md) C13 (5, Postgres stream factory, only if needed) | C04 → C05 are ordered; BK01 should land early (wave 1) so the SQLite PRs rebase over it once. **PR164 and PR165 are parallel in wave 3** on different stores |
| **SyncProtocol / SyncPorts** | `packages/sync/src/protocol/SyncProtocol.ts` (`PROTOCOL_VERSION`), `packages/causalog/src/SyncPorts.ts`, `packages/sync/src/hub/{Hub,Admission}.ts`, `docs/spec/sync-protocol.md` | [PR154](PR154-export-import.md) BK01 (1, import through the replicated insert; the restore drill), [PR157](PR157-stale-examples.md) #351 (1, spec examples, `Hub.ts`, maybe `Admission.ts`), [PR166](PR166-unit-store.md) C06 (3, the `SyncInbox` capability), [PR173](PR173-do-sync-hub.md) C11 (4, the hub on an object), [PR180](PR180-r2-export.md) C14 (5, import) | **PR154 and PR157 are parallel in wave 1**. None of them plans a wire change; one that turns out to need one bumps the version (DR-21), and every other PR touching the spec rebases over the bump |
| **Query / Queries / Fold** | `packages/causalog/src/{Query,Queries,Fold,Model,WarmFolds,ReducerSql}.ts`, `ErrorCatalogue.ts`, `api/causalog.api.md` | [PR163](PR163-materialisation-policies.md) Q07 first half (3), [PR169](PR169-sql-accelerator.md) Q07 second half (4), [PR175](PR175-declared-as-queries.md) Q08 (5), [PR176](PR176-freshness-per-query.md) Q09 (5), [PR184](PR184-materialisation-deploy.md) L08 (6, read only), [PR156](PR156-inspect.md) DX01 (1, read only: `Query.describe`, `Footprint`) | ordered Q07 → Q07 → Q08, Q09; **PR175 and PR176 are parallel in wave 5** on `Queries.ts` |
| **Projector runtime** | `packages/causalog/src/projector/{Runtime,Drain,CatchUp,Feed,Consumer,Checkpoint,Emit,Warm,Freshness,testing}.ts`, `ProjectorLease.ts`, `LeaseSession.ts`, `ProjectorSetup.ts`, `ProjectorTrace.ts`, `TransientError.ts`; after PR168, `packages/projection*/` | [PR150](PR150-drain-reports.md) T15 (1), [PR151](PR151-connection-error-transient.md) E03 (1, `TransientError.ts`), [PR152](PR152-workers-hygiene.md) C15 (1, `testing.ts`), [PR158](PR158-projector-runtime.md) T39 (2), [PR161](PR161-leases-setup-trace.md) T40 (3), [PR162](PR162-step-commit-batch.md) E02 (3), [PR163](PR163-materialisation-policies.md) (3, `Warm.ts`), [PR164](PR164-wake-budget-ports.md) L03 (3, `Drain.ts`), **[PR168](PR168-projection-packages.md) T45 (4, the move)**, then [PR175](PR175-declared-as-queries.md), [PR176](PR176-freshness-per-query.md), [PR177](PR177-aws-drain.md), [PR178](PR178-hyperdrive-drain.md), [PR179](PR179-sqlite-projection-target.md), [PR183](PR183-reactions.md) (5) | T39 after T15, E02 after T39 (both reshape `Runtime.ts`), T40 after E03; **wave 3's four PRs touch different files** (T40 leases and setup, E02 `Emit.ts` and the commit, PR163 `Warm.ts`, L03 `Drain.ts`) except `Checkpoint.ts`, where T40 changes the lease error's import and E02 the checkpoint statement. Everything before T45 or after it, never beside it |
| **The Alchemy package** | `packages/alchemy/src/{Aws,Cloudflare,Testing,internal/alchemy}.ts`, `packages/alchemy/package.json` (entries) | [PR170](PR170-aws-store-wake.md) L05b (4), [PR177](PR177-aws-drain.md) L06 (5), [PR178](PR178-hyperdrive-drain.md) C13 (5, `Cloudflare.ts`), [PR182](PR182-cloudflare-units.md) L09 (5, `Cloudflare.ts`), [PR184](PR184-materialisation-deploy.md) L08 (6), [PR185](PR185-alarms-telemetry.md) L15 (6, both), [PR187](PR187-graph-test.md) L14 (6, `Testing.ts`) | **PR178 and PR182 are parallel in wave 5** on `Cloudflare.ts`; PR184 and PR185 in wave 6 on `Aws.ts` |
| **`@causalog/do`** | `packages/do/` (new in PR166) | [PR166](PR166-unit-store.md) C06 (3), then [PR171](PR171-websocket-bridge.md) C08, [PR172](PR172-alarm-scheduler.md) C09, [PR173](PR173-do-sync-hub.md) C11, [PR174](PR174-workerd-conformance.md) C12 (4), [PR180](PR180-r2-export.md) C14 (5), [PR186](PR186-alarm-step-host.md) C10b (6) | wave 4's four PRs add one module each (`Subscriptions.ts`, `Schedule.ts`, `SyncHub.ts`, the workerd project) and share only the package's `index.ts` and `package.json` |
| **Examples** | `examples/aws/`, `examples/cloudflare/`, `examples/cloudflare-wrangler/` | [PR170](PR170-aws-store-wake.md), [PR177](PR177-aws-drain.md), [PR184](PR184-materialisation-deploy.md) (AWS); [PR182](PR182-cloudflare-units.md) L09 (`cloudflare/`); [PR181](PR181-wrangler-example.md) C16 (`cloudflare-wrangler/`) | C16 and L09 use separate directories |
| **CI and scripts** | `.github/workflows/ci.yml`, `scripts/`, the root `package.json` | [PR152](PR152-workers-hygiene.md) C15 (1), [PR168](PR168-projection-packages.md) T45 (4), [PR174](PR174-workerd-conformance.md) C12 (4), [PR187](PR187-graph-test.md) L14 (6) | a PR editing `.github/` is high risk and merged by the owner (`criteria.md`) |
| **The plan** | `docs/plans/2026-12-11-rebuild-plan.md` (a "Done in" line per todo) | every PR | each edits its own todo's entry; rebase keeps both |

## Where the plan and the issues differ

The plan wins in each case; the brief named follows it.

- **DR-32's issue (#335) and the register say it blocks "C02 onward" and L09; the plan's Index names DR-32 only on L09.** The briefs keep the plan's dependencies, so C02–C06 are not formally gated, but every Durable Object brief cites DR-32 and carries the pending box: building that track is only worth it on DR-32's recommendation ([decision card](decision-card.md#dr-32)).
- **The plan's 0.3 section says "Decisions: DR-30 to DR-33"; C12's entry depends on DR-34.** This PR adds DR-34 to that line (DR-30 is decided).
- **C11's detail body** splits a batch by scope through the router (C07) in a Worker; the plan (review round 1) says one unit, no split, and C07 is later. [PR173](PR173-do-sync-hub.md) serves one unit.
- **C16's detail body** depends on C07 (the router); the plan depends on C06 and C08. [PR181](PR181-wrangler-example.md) deploys one unit.
- **L16's detail** lists `storage migrate` and `access apply`; storage classes are later and the policy is 0.4. [PR189](PR189-cli-without-alchemy.md) leaves both out.
- **L08's detail** includes `Graph.StorageClassLayout`; the plan's title says "(and later …)". [PR184](PR184-materialisation-deploy.md) leaves it out.
- **#351** says the protocol is at 8 with hubs accepting 7–8; since #350 it is at 9 with the window [8, 9]. [PR157](PR157-stale-examples.md) uses the code's numbers.
- **Detail bodies name pre-workspace paths** (`src/store-sqlite/`, `GraphEventStoreClientPostgres.ts`, `packages/graph-eventstore-do/`): the briefs name today's (`packages/sqlite/src/`, `packages/postgres/src/`, `packages/do/`, per DR-12).

## PRs

| PR | File | Todos | Depends on | Wave | Size |
|---|---|---|---|---|---|
| PR150 | [PR150-drain-reports.md](PR150-drain-reports.md) | T15 | — | 1 | M (1 d) |
| PR151 | [PR151-connection-error-transient.md](PR151-connection-error-transient.md) | E03 | — | 1 | S (½ d) |
| PR152 | [PR152-workers-hygiene.md](PR152-workers-hygiene.md) | C15 | — | 1 | S (1 d) |
| PR153 | [PR153-do-sql-port.md](PR153-do-sql-port.md) | C02 | — | 1 | S (½ d) |
| PR154 | [PR154-export-import.md](PR154-export-import.md) | BK01 | — | 1 | M+ (1½ d) |
| PR155 | [PR155-cost-per-target.md](PR155-cost-per-target.md) | DOC04 | — | 1 | S (½ d) |
| PR156 | [PR156-inspect.md](PR156-inspect.md) | DX01 | — | 1 | M (1 d) |
| PR157 | [PR157-stale-examples.md](PR157-stale-examples.md) | #351 | — | 1 | S (½ d) |
| PR158 | [PR158-projector-runtime.md](PR158-projector-runtime.md) | T39 | PR150 | 2 | L (2 d) |
| PR159 | [PR159-do-sql-client.md](PR159-do-sql-client.md) | C03 | PR153 | 2 | M (1 d) |
| PR160 | [PR160-sqlite-sync-commit.md](PR160-sqlite-sync-commit.md) | C04 | PR153 | 2 | L (2 d) |
| PR161 | [PR161-leases-setup-trace.md](PR161-leases-setup-trace.md) | T40 | PR158, PR151 | 3 | L (2 d) |
| PR162 | [PR162-step-commit-batch.md](PR162-step-commit-batch.md) | E02 | PR150, PR158 | 3 | M (1 d) |
| PR163 | [PR163-materialisation-policies.md](PR163-materialisation-policies.md) | Q07 (first half) | PR158 | 3 | M+ (1½ d) |
| PR164 | [PR164-wake-budget-ports.md](PR164-wake-budget-ports.md) | L03 | PR150, PR158 | 3 | M (1 d) |
| PR165 | [PR165-ancestors-table.md](PR165-ancestors-table.md) | C05 | PR160 | 3 | M (1 d) |
| PR166 | [PR166-unit-store.md](PR166-unit-store.md) | C06 | PR159, PR160 | 3 | L (2 d) |
| PR168 | [PR168-projection-packages.md](PR168-projection-packages.md) | T45 | PR161, PR162, PR163, PR164, PR152 | 4 | L (2 d) |
| PR169 | [PR169-sql-accelerator.md](PR169-sql-accelerator.md) | Q07 (second half) | PR163 | 4 | M (1 d) |
| PR170 | [PR170-aws-store-wake.md](PR170-aws-store-wake.md) | L05b | PR164 | 4 | M (1 d) |
| PR171 | [PR171-websocket-bridge.md](PR171-websocket-bridge.md) | C08 | PR166 | 4 | M (1 d) |
| PR172 | [PR172-alarm-scheduler.md](PR172-alarm-scheduler.md) | C09 | PR166 | 4 | M (1 d) |
| PR173 | [PR173-do-sync-hub.md](PR173-do-sync-hub.md) | C11 | PR166 | 4 | L (2 d) |
| PR174 | [PR174-workerd-conformance.md](PR174-workerd-conformance.md) | C12 | PR166 | 4 | M (1 d) |
| PR175 | [PR175-declared-as-queries.md](PR175-declared-as-queries.md) | Q08 | PR163, PR169, PR168 | 5 | L (2 d) |
| PR176 | [PR176-freshness-per-query.md](PR176-freshness-per-query.md) | Q09 | PR163, PR169, PR168 | 5 | M (1 d) |
| PR177 | [PR177-aws-drain.md](PR177-aws-drain.md) | L06 | PR170, PR150, PR168 | 5 | M (1 d) |
| PR178 | [PR178-hyperdrive-drain.md](PR178-hyperdrive-drain.md) | C13 | PR158, PR161, PR168 | 5 | M (1 d) |
| PR179 | [PR179-sqlite-projection-target.md](PR179-sqlite-projection-target.md) | C10a | PR160, PR168 | 5 | L (2 d) |
| PR180 | [PR180-r2-export.md](PR180-r2-export.md) | C14 | PR166, PR172, PR154 | 5 | M (1 d) |
| PR181 | [PR181-wrangler-example.md](PR181-wrangler-example.md) | C16 | PR166, PR171 | 5 | M (1 d) |
| PR182 | [PR182-cloudflare-units.md](PR182-cloudflare-units.md) | L09 | PR166, PR171 | 5 | L (2 d) |
| PR183 | [PR183-reactions.md](PR183-reactions.md) | RX02 | PR158, PR168 | 5 | L (2 d) |
| PR184 | [PR184-materialisation-deploy.md](PR184-materialisation-deploy.md) | L08 | PR177, PR163, PR169 | 6 | L (2 d) |
| PR185 | [PR185-alarms-telemetry.md](PR185-alarms-telemetry.md) | L15 | PR177, PR158, PR176 | 6 | S (½ d) |
| PR186 | [PR186-alarm-step-host.md](PR186-alarm-step-host.md) | C10b | PR179, PR172, PR150, PR158 | 6 | M (1 d) |
| PR187 | [PR187-graph-test.md](PR187-graph-test.md) | L14 | PR182, PR174 | 6 | M (1 d) |
| PR188 | [PR188-reactions-explorer.md](PR188-reactions-explorer.md) | RX03 | PR183 | 6 | M (1 d) |
| PR189 | [PR189-cli-without-alchemy.md](PR189-cli-without-alchemy.md) | L16 | PR184 | 7 | M (1 d) |

## Progress

Status is one of `not started`, `in progress`, `PR open`, `merged`. Each thread sets its own row to `merged` with its PR link and thread in its own PR, so the row reaches `main` exactly when it becomes true. **Factory threads don't:** their criteria block's `scope` leaves this table out, so the launcher sets the row in a small docs commit after the merge (working rule 10 of the briefs gives way to the block). A launcher that wants `in progress` or `PR open` visible on `main` sets them in a small docs commit; otherwise they live in the thread list and on GitHub.

| PR | Status | PR link | Thread |
|---|---|---|---|
| PR150 | merged | [#399](https://github.com/hzmmohamed/causalog/pull/399) (criteria [#397](https://github.com/hzmmohamed/causalog/pull/397)) | factory |
| PR151 | merged | [#396](https://github.com/hzmmohamed/causalog/pull/396) | factory |
| PR152 | merged | [#420](https://github.com/hzmmohamed/causalog/pull/420) | factory |
| PR153 | not started | | |
| PR154 | merged | [#415](https://github.com/hzmmohamed/causalog/pull/415) (criteria [#405](https://github.com/hzmmohamed/causalog/pull/405)) | factory |
| PR155 | merged | [#407](https://github.com/hzmmohamed/causalog/pull/407) | factory |
| PR156 | merged | [#408](https://github.com/hzmmohamed/causalog/pull/408) (criteria [#404](https://github.com/hzmmohamed/causalog/pull/404), [#410](https://github.com/hzmmohamed/causalog/pull/410)) | factory |
| PR157 | merged | [#395](https://github.com/hzmmohamed/causalog/pull/395) | factory |
| PR158 | merged | [#441](https://github.com/hzmmohamed/causalog/pull/441) | factory |
| PR159 | not started | | |
| PR160 | not started | | |
| PR161 | not started | | |
| PR162 | merged | [#446](https://github.com/hzmmohamed/causalog/pull/446) (criteria [#444](https://github.com/hzmmohamed/causalog/pull/444)) | factory |
| PR163 | not started | | |
| PR164 | not started | | |
| PR165 | not started | | |
| PR166 | merged | [#714](https://github.com/hzmmohamed/causalog/pull/714) (criteria [#713](https://github.com/hzmmohamed/causalog/pull/713)) | factory |
| PR168 | not started | | |
| PR169 | not started | | |
| PR170 | PR open | [#516](https://github.com/hzmmohamed/causalog/pull/516) (criteria [#514](https://github.com/hzmmohamed/causalog/pull/514)) | factory |
| PR171 | not started | | |
| PR172 | not started | | |
| PR173 | PR open | [#723](https://github.com/hzmmohamed/causalog/pull/723) (criteria [#719](https://github.com/hzmmohamed/causalog/pull/719), [#722](https://github.com/hzmmohamed/causalog/pull/722)) | factory |
| PR174 | PR open | [#717](https://github.com/hzmmohamed/causalog/pull/717) (criteria [#716](https://github.com/hzmmohamed/causalog/pull/716)) | factory |
| PR175 | merged | [#677](https://github.com/hzmmohamed/causalog/pull/677) (criteria [#671](https://github.com/hzmmohamed/causalog/pull/671)) | factory |
| PR176 | merged | [#667](https://github.com/hzmmohamed/causalog/pull/667) (criteria [#666](https://github.com/hzmmohamed/causalog/pull/666)) | factory |
| PR177 | PR open | [#692](https://github.com/hzmmohamed/causalog/pull/692) (criteria [#679](https://github.com/hzmmohamed/causalog/pull/679)) | factory |
| PR178 | not started | | |
| PR179 | not started | | |
| PR180 | not started | | |
| PR181 | not started | | |
| PR182 | not started | | |
| PR183 | not started | | |
| PR184 | not started | | |
| PR185 | not started | | |
| PR186 | not started | | |
| PR187 | not started | | |
| PR188 | not started | | |
| PR189 | not started | | |
