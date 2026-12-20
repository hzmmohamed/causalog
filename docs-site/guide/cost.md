---
title: Cost per deploy target
description: What the deployed target costs idle, per million events appended and per million queries, from the benchmark record and the platform price lists, dated.
---

# Cost per deploy target

**Prices as of 2026-12-20.** Platform prices change; every price below carries the page it was read from and the
date it was read, and nothing here is fetched when the site is built. Check the page before you rely on a figure.

One target is deployed so far: [a Cloudflare Worker over Neon Postgres](./deploying), through Hyperdrive (the 0.1
path). Other targets add their own section when they exist (AWS, Durable Objects); none is estimated here.

## What the numbers are made of

Each figure is a platform price from the list in [the prices](#the-prices) multiplied by a quantity. Where the
quantity is *measured*, it comes from the benchmark record
[`bench/runtime/RESULTS.md`](https://github.com/hzmmohamed/causalog/blob/main/packages/causalog/bench/runtime/RESULTS.md)
(the PF01 append and query rows this page uses were recorded 2026-12-11; see [Benchmarks](../benchmarks)); where
it is not, the row says so.

- **A request** is one call to the Worker: one command or one query. Requests are billed per million.
- **Database time** is the time the store spends on one operation. The record measures it as the time of the
  store's own call, on one laptop with Postgres 16 in Docker, so Neon's hardware will differ. It is billed as
  compute: Neon charges per compute-unit-hour (CU-hour) while the compute is awake, and the figures below assume
  one busy CU for exactly that time. They are the marginal cost of work done while the compute is awake, not a
  bill for a month.
- **Round trips** per operation (3 for an append, 2 for a query) were measured in DR-19's run (PR97). They set the
  latency of a request from the Worker; none of the prices below depends on them.

## Idle

A target that receives no traffic costs:

| Part | Idle cost | From |
|---|---:|---|
| Cloudflare Workers Paid plan (the Worker, with Hyperdrive) | $5.00 a month | price list, below |
| Neon compute, scaled to zero | $0 | price list: "suspended compute = $0" after 5 minutes without queries |
| Neon storage | $0.35 per GB-month | price list; the size is your data's, not measured here |
| Hyperdrive | $0 | included in the Workers plans |

So **the idle cost is $5.00 a month plus $0.35 per GB stored**, on the paid plans. On the free plans it is $0, with
limits (100,000 requests a day on Workers; 100,000 database queries a day on Hyperdrive; 1 GB a project on Neon).

The idle figure is from the price list only: the benchmark suite measures time, not what a quiet system costs. A
compute that is kept awake (scale-to-zero disabled, or traffic often enough that it never suspends) is billed for
every hour it is awake: one CU for a 730-hour month is $77.38 at $0.106 per CU-hour.

## Per million events appended

| Events per command | Requests | Database time (measured) | Workers requests | Neon compute | Total |
|---|---:|---:|---:|---:|---:|
| 1 | 1,000,000 | 3.21 ms each, 3,210 s | $0.30 | $0.0945 | **$0.39 per million events** |
| 100 (a chain) | 10,000 | 8,370 events/s, 119 s | $0.003 | $0.0035 | **$0.0065 per million events** |

Both price columns are marginal: the Workers column is the price beyond the 10 million requests the $5 plan
already includes, and the Neon column is compute for the measured database time only. Neither is a monthly bill.

The rows use the record's Postgres append rows: one event, p50, and chains of 100 (events per second). Each total
is the Workers request price plus the Neon compute price for that database time. **The Worker's own CPU time is not
measured and not included**; each millisecond of CPU a request takes adds $0.02 per million requests (the first 30
million CPU milliseconds a month are included). Appending in chains is what the store is built for, and it is cheaper
by about 60 times.

## Per million queries

| Query (Postgres, warm, 1,000 events) | Database time (measured) | Workers requests | Neon compute | Total |
|---|---:|---:|---:|---:|
| Lineage (`tracesTo`) | 0.796 ms, 796 s | $0.30 | $0.0234 | **$0.32 per million queries** |
| Tag | 2.19 ms, 2,190 s | $0.30 | $0.0645 | **$0.36 per million queries** |

| Query (Postgres, warm, 10,000 events) | Database time (measured) | Workers requests | Neon compute | Total |
|---|---:|---:|---:|---:|
| Lineage (`tracesTo`) | 1.53 ms, 1,530 s | $0.30 | $0.0451 | **$0.35 per million queries** |
| Tag | 11.3 ms, 11,300 s | $0.30 | $0.333 | **$0.63 per million queries** |

A query is one Worker request. The Worker's CPU time is not measured here either (same $0.02 per million requests per
millisecond). Cold queries (the first of a new store instance) are slower; the record lists them, and a Worker that
starts often will see them more. At these sizes the request price is most of the total;
the database time matters for queries that read many rows, such as the tag query over 10,000 events.

## The prices

All read on 2026-12-20; USD.

| Platform | Price | Source |
|---|---|---|
| Workers, Paid plan | $5.00 a month minimum; 10 million requests included, then $0.30 per million; 30 million CPU milliseconds included, then $0.02 per million; no charge for duration | [workers/platform/pricing](https://developers.cloudflare.com/workers/platform/pricing/) (page modified 2026-12-08) |
| Workers, Free plan | 100,000 requests a day; 10 ms of CPU time per invocation | same page |
| Hyperdrive | included in the Free and Paid Workers plans, no separate charge; 100,000 database queries a day on Free, unlimited on Paid | [hyperdrive/platform/pricing](https://developers.cloudflare.com/hyperdrive/platform/pricing/) (page modified 2026-06-18) |
| Neon, Launch plan | $0.106 per CU-hour; $0.35 per GB-month; suspended compute $0, after 5 minutes idle (can be disabled); no monthly minimum | [neon.com/pricing](https://neon.com/pricing) (page last updated 2026-12-14) |
| Neon, Free plan | 100 CU-hours a project; 1 GB a project; suspends after 5 minutes, cannot be turned off | same page |

The Scale plan costs $0.222 per CU-hour; multiply the Neon column by about 2.1.

## What these figures leave out

- The Worker's CPU time (not measured; $0.02 per million requests per millisecond).
- Neon's data transfer out (500 GB a project included, then $0.09 per GB), Hyperdrive's cache (it must be off in
  front of the store, DR-19), and the cost of keeping the compute awake between requests.
- Commands that read first (a command with a requirement made 8 round trips in DR-19's run); the append rows price
  the append alone.
- `Deployment.estimate`, a function that would compute these figures from a deployment's manifest, is a later todo;
  this page's arithmetic is by hand.
