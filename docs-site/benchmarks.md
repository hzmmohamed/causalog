---
title: Benchmarks
description: Append, query, start-up, bundle size and sync throughput on every store, with the budgets CI compares them against.
---

# Benchmarks

The repository measures the stores and the sync path with one suite (`packages/causalog/bench/runtime`), records
the results with the machine they ran on, and keeps a budget for each number. The full record, with every row,
the method and the notes, is
[`RESULTS.md`](https://github.com/hzmmohamed/causalog/blob/main/packages/causalog/bench/runtime/RESULTS.md); this
page summarises it. The numbers below were recorded on 2026-12-14 on one laptop (an Intel i7-12700H, Node 24,
Postgres 16 in Docker on the same machine), as medians of three runs.

## What is measured

| Benchmark | What it times | Stores |
|---|---|---|
| Append | one event (p50 and p99 over 500 appends), and the throughput of chains of 10 and of 100 events | memory, SQLite, Postgres |
| Query | a tag, a lineage (`tracesTo`) and a payload condition (`.where`), cold (the first query of a new store instance) and warm, over 1,000 and 10,000 events | memory, SQLite, Postgres |
| Start-up | from building the store's layer to the end of its first read, over 10,000 and 100,000 events | memory, SQLite, Postgres, key-value |
| Sync throughput | a device on the key-value store draining 10,000 pending events to a hub: a handshake, then push cycles until every event is acknowledged | memory hub, Postgres hub |
| Bundle size | each entry point bundled and gzipped, with and without its dependencies | every entry point |

The fixture is a library's registry (books, members, loans with backlinks to both, returns), appended in chains
of 100.

## Against the first budgets

The architecture set a first budget for the numbers that matter most
([`operations.md`](https://github.com/hzmmohamed/causalog/blob/main/docs/architecture/operations.md) §4). Times are
in milliseconds.

| Budget | Limit | Measured | |
|---|---:|---:|---|
| Postgres append, one event, p50 | ≤ 2 | 3.21 | not met |
| Postgres append, one event, p99 | ≤ 10 | 5.35 | met |
| SQLite append, one event, p50 | ≤ 0.5 | 2.69 | not met |
| SQLite append, one event, p99 | ≤ 3 | 10.7 | not met |
| Postgres append throughput, chains of 100 (events/s) | ≥ 5,000 | 8,370 | met |
| Postgres lineage query, cold, 1,000 events | ≤ 50 | 2.88 | met |
| Memory start-up, 10,000 events | ≤ 1,000 | 9,070 | not met |
| SQLite start-up, 10,000 events | ≤ 1,000 | 4.18 | met |
| Core bundle, gzipped (kB) | ≤ 60 | 42 | met |
| Sync throughput, 10,000 pending, memory hub (events/s) | ≥ 1,000 | 1,180 | met |
| Sync throughput, 10,000 pending, Postgres hub (events/s) | ≥ 1,000 | 587 | not met |
| Device start-up on the key-value store, 10,000 events | ≤ 1,000 | 28.5 | met |

The misses are known and explained in the record's notes. The memory store copies its whole graph for each event it
takes in from elsewhere, so loading a snapshot (and a memory hub taking in a long push) grows quadratically: it is
fine for tests and demos, and not meant to hold a large history. A one-event append on SQLite writes a file with its
own sync per transaction, and Postgres ran in Docker on the same machine; appending in chains is what the stores
are built for, and chains of 100 reach about 10,000 events a second on SQLite and 8,000 on Postgres. The Postgres
hub's sync throughput is an input for the sync path's next round of work.

## Running them

From `packages/causalog`, after `pnpm build` (the suite imports the built packages):

```sh
GES_PG_URL=postgres://postgres:password@localhost:5416/ges node bench/runtime/run.ts --out run.json
node bench/runtime/compare.ts run.json --baseline bench/runtime/results.json
```

`compare.ts` exits with 1 when a number is over its budget, and with `--baseline` it also flags a number more than
20% worse than the checked-in record. Without `GES_PG_URL` the Postgres store is left out. Each budget allows twice
the recorded time (or half the recorded throughput, or 1.2 times the recorded size), so it catches a regression of
2× or more; the 20% flag is for drift. A nightly CI job (`bench.yml`) runs the suite and reports the comparison
without failing, since GitHub's runners are not the machine the record was made on.

The types have a benchmark of their own (`pnpm bench:types`,
[`bench/types/RESULTS.md`](https://github.com/hzmmohamed/causalog/blob/main/packages/causalog/bench/types/RESULTS.md)):
it generates models of 100 to 600 events written in each style the library allows, measures how long the type
checker takes on each, and fails when a fixture does not compile. CI runs its quick form on every pull request.
