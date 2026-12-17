# Milestone 0.3: the owner's decision card

One pass for the owner before (or while) milestone 0.3 runs. Each entry is a decision of the register
([`docs/decisions/README.md`](../../../decisions/README.md)) that 0.3's briefs need and that is still **open** or
**recommended**: the question, the options, the register's recommendation, and the briefs it gates. **This card
presents them; it decides nothing.** Every brief that rests on one is written as if the recommendation were
accepted and says so in a box at its top.

**How to decide.** Comment on the decision's issue or decide in a session; each outcome lands as a register edit
(open or recommended → **decided 2026-12-…**, with the option taken) in a small docs PR that closes the issue
(#334, #335, #336, #337). Deciding DR-33 also closes **RX01** (#230), whose todo is that acceptance. A decision
taken otherwise than recommended: the briefs listed under it are revised before they launch.

Already decided and not on this card: DR-30 (the stored tombstone, shape A, built in #167), DR-75 to DR-79 (the
query language, #167), DR-07 (the query design), DR-09 (ports and a manifest, never Alchemy in the core), DR-12
(package names), DR-15 (no compatibility), DR-16 (Alchemy as a dev dependency), DR-18 (credentials), DR-19
(Hyperdrive), DR-21 and DR-22 (sync versioning and budgets, 0.2).

| Id | Question | Recommendation (register) | Status | Gates (0.3 briefs) |
|---|---|---|---|---|
| DR-31 | Keep or drop `effect-wide-event`? | Drop it for spans if its licence is not MIT-compatible; check first | **decided 2026-12-17**: option 1, drop it | PR168 (T45), and 11 PRs after it: **on the critical path, decide first** |
| DR-32 | Which object-host path comes first? | SQLite in Durable Objects; `ObjectHost` waits for placement | recommended | PR182 (L09) by the plan; the whole Durable Object track by the register |
| DR-33 | What do reactions offer? | Content idempotence and time-bucket schedules; no sagas | recommended | PR183 (RX02), PR188 (RX03); RX01 is its acceptance |
| DR-34 | Install Cloudflare's test tooling? | Accept, pinned, dev only | recommended | PR174 (C12), and PR178, PR181, PR187 |

<a id="dr-31"></a>
## DR-31. Keep or drop `effect-wide-event` (#334)

**The question.** `effect-wide-event` (`^0.3.0`) is a runtime dependency of the core package (`packages/causalog/package.json`),
imported by `projector/Runtime.ts` (the declared projector's per-batch wide event: `WideEvent.set`, `withWideEvent`) and by
`RelationalProjector.ts` (the classic builders, which T45 deletes). T45 must put it somewhere or remove it, and the release workflow's licence check (REL03) must pass
before anything is published. Does it stay?

**What is known (checked 2026-12-16, not a verdict).** The installed `effect-wide-event@0.3.0` declares no `license` field in
its `package.json` and ships no `LICENSE` file (it ships `dist`, `v3/dist`, `README.md`). Its repository is
`github.com/cevr/effect-wide-event`; the repository itself was not checked (metered link). A package with no stated licence
cannot be assumed MIT-compatible.

**Options.**

1. **Drop it; spans instead.** The batch's fields go on the step's span (`Effect.annotateCurrentSpan`) and a log line per
   batch; `@causalog/projection-postgres` keeps no extra dependency. Cost: the one-event-per-batch shape users of the wide
   event read today changes (no compatibility is owed, DR-15).
2. **Keep it, in `@causalog/projection-postgres` only**, after its licence is confirmed MIT-compatible (upstream adds one, or
   the owner confirms it). The core loses it either way.
3. **Keep it, vendored**: copy the small part used into the projection package under its licence, once one exists.

**Recommendation (register).** Drop it for spans if its licence is not MIT-compatible; check first. With no licence stated
today, the check as it stands points to option 1, unless upstream adds one.

**Gates.** Directly: [PR168](PR168-projection-packages.md) (T45). Through a dependency: [PR175](PR175-declared-as-queries.md) (Q08), [PR176](PR176-freshness-per-query.md) (Q09), [PR177](PR177-aws-drain.md) (L06), [PR178](PR178-hyperdrive-drain.md) (C13), [PR179](PR179-sqlite-projection-target.md) (C10a), [PR183](PR183-reactions.md) (RX02), [PR184](PR184-materialisation-deploy.md) (L08), [PR185](PR185-alarms-telemetry.md) (L15), [PR186](PR186-alarm-step-host.md) (C10b), [PR188](PR188-reactions-explorer.md) (RX03), [PR189](PR189-cli-without-alchemy.md) (L16).

<a id="dr-32"></a>
## DR-32. The first object-host path (deployment decision DS-8) (#335)

**The question.** 0.3 puts one unit (one store, everything in it) on an object host. Which binding is built first?

**Options.**

1. **SQLite in Durable Objects** (C02–C06, then C08, C09, C10a/b, C11, C12, C14, C16, L09, L14): the SQL port and shim, a
   `SqlClient` over Durable Object SQLite, a synchronous commit, the unit store `@causalog/do`.
2. **Host-neutral `ObjectHost` first** (L10: Rivet, Effect Cluster, Alchemy's memory host over a write-through mirror). The
   plan puts L10 in "later" with placement (P16), so this option moves L10 into 0.3 and the C track out.
3. **No object host in 0.3**: ship Workers over Hyperdrive (C13) and AWS (L05b–L08) only, and move the Durable Object track
   to "later".

**Recommendation (register).** SQLite in Durable Objects (C02–C06, L09); the host-neutral `ObjectHost` path (L10) waits for
placement.

**Where the plan and the issue differ.** The plan's Index names DR-32 only on L09; #335 and the register's "Blocks" column say
"C02 onward, L09". The briefs keep the plan's dependencies (the plan wins), so C02–C06 can start before DR-32 is decided, but
each carries the pending box, because under options 2 or 3 that work would be wasted.

**Gates.** By the plan: [PR182](PR182-cloudflare-units.md) (L09). Built on its recommendation, each with the pending box: [PR153](PR153-do-sql-port.md) (C02), [PR159](PR159-do-sql-client.md) (C03), [PR160](PR160-sqlite-sync-commit.md) (C04), [PR165](PR165-ancestors-table.md) (C05), [PR166](PR166-unit-store.md) (C06), [PR171](PR171-websocket-bridge.md) (C08), [PR172](PR172-alarm-scheduler.md) (C09), [PR173](PR173-do-sync-hub.md) (C11), [PR174](PR174-workerd-conformance.md) (C12), [PR179](PR179-sqlite-projection-target.md) (C10a), [PR180](PR180-r2-export.md) (C14), [PR181](PR181-wrangler-example.md) (C16), [PR186](PR186-alarm-step-host.md) (C10b), [PR187](PR187-graph-test.md) (L14).

<a id="dr-33"></a>
## DR-33. Reactions: what is offered (`queries.md` §8) (#336; todo RX01, #230)

**The question.** "When X happens, do Y" (`Reaction.make`) runs over `subscribe` with a durable cursor. What guarantee does it
offer, and is a saga with compensation part of it?

**Options.**

1. **Content idempotence and time-bucket schedules, no sagas.** Emitted events backlink the trigger and derive their nonces
   and salts from the trigger and the reaction's name, so a retry, a duplicate delivery or a second replica appends the same
   ids: exactly-once by content addressing, no outbox table. Holds only under the derived-nonce and derived-salt rules
   (`spec/event-id.md` §4.1, §5) and with time buckets declared by natural key (`identity: { key: ["bucket"] }`). A process that
   needs compensation is modelled as request events and reactions.
2. **Option 1 plus an outbox table**, so exactly-once does not depend on the derivation rules (at the cost of a table per
   store and a delivery loop).
3. **Option 1 plus sagas with compensation** as a library construct.
4. **No reactions in 0.3** (RX02, RX03 move to "later").

**Recommendation (register).** Option 1: reactions by content idempotence and time-bucket schedules; no sagas with
compensation; exactly-once only under the derivation rules and natural-key time buckets.

**Gates.** Directly: [PR183](PR183-reactions.md) (RX02), [PR188](PR188-reactions-explorer.md) (RX03). Deciding it is also the acceptance todo RX01 (#230).

<a id="dr-34"></a>
## DR-34. Install Cloudflare's test tooling as dev dependencies (R2C-14) (#337)

**The question.** Running the conformance suite inside workerd (C12) needs Cloudflare's tooling: `wrangler`, Miniflare,
`@cloudflare/vitest-pool-workers`. Review round 2 (R2C-14) made installing them an owner decision. Install them?

**Options.**

1. **Accept, pinned, dev only** (dev dependencies of `@causalog/do`'s test project; nothing published depends on them).
2. **Only through Alchemy's dev mode**: the plan's amendment to C12 runs it as `GraphTest.conformance` under
   `Test.make({ dev: true })`, which already boots workerd through `alchemy` (a dev dependency since DR-16). Whether that
   needs the three packages anyway is for C12's thread to find out; if it does not, this option adds nothing new.
3. **Decline**: the Node shim (C02) is the only test host; workerd differences are found in deploys.

**Recommendation (register).** Accept, pinned, dev only.

**Gates.** By the plan: [PR174](PR174-workerd-conformance.md) (C12). Using the same tooling: [PR178](PR178-hyperdrive-drain.md) (C13: "verified under workerd"), [PR181](PR181-wrangler-example.md) (C16: `wrangler dev`), [PR187](PR187-graph-test.md) (L14: runs C12's suite in CI).

## Questions raised inside briefs (not register decisions)

These are not on the register; each brief takes the default and records it in its PR body, except where it says it asks.
The owner may override any of them by editing the brief before it launches.

- **PR157 (#351):** whether DR-22's parked-events budget counts per device or per submission. **Answered 2026-12-17: per
  submission**, as the code since PR145; the threat model's wording is fixed (#351's criteria block).
- **PR168 (T45, #354):** the entry points: `Tombstone` and `QbTable` from `@causalog/projection-postgres` (`QbTable` under its
  own subpath, effect-qb an optional peer), `Warm` from `@causalog/projection`, the policies on the core (PR163).
- **PR179 (C10a):** the SQLite projection target as a new package `@causalog/projection-sqlite`. **Accepted 2026-12-17**; DR-12's list now names it.
- **PR183 (RX02):** the durable cursor reuses the projection checkpoint table under the reaction's name.
- **PR189 (L16):** the commands join the existing `causalog` bin of `@causalog/api` rather than a new package.
- **PR152 (C15):** the bundle check uses `esbuild` (already in the lockfile through `tsup`); budgets are today's sizes plus 10 %.
- **PR163 (Q07, #353):** the events counted toward `bound` are those the reference engine reads; a warm or cached answer reads none.
