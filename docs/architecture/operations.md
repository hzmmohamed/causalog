# Operations: backups, observability, errors, performance, testing, cost

**Status:** design, 2026-12-11, written for review round 1 (findings B-13, C-13, C-17, C-23, C-24, C-25, C-26).
Decision register DR-14. Todos BK01, T51, ER01, PF01, PF02, Q09, REL01, DOC04. Amended by review round 2 (R2A-16,
R2A-19, R2A-24, R2B-02, R2C-19).

## 1. Backups and restore

**What is backed up.** The event log is the only state that must be. Projections, fold caches, the relation index
and materialised tables are rebuilt from it; the key store for personal data is a separate database with its own
backup and a shorter retention, and holds the blind index (not rebuildable from the log); every restore replays
the erasure ledger first (`personal-data.md` §6–7); blob bytes follow `blob-storage.md` §6.4.

**A universal format.** `Export.run(store, { to })` writes the log as NDJSON segments in position order, each
line an event in stored form (tag, encoded payload, `occurredAt`, backlinks, id), segment keys naming the position
range, one footer per segment with the digest of its ids. `Import.run(store, { from })` replays segments through
the replicated insert, which re-hashes every event. The same format serves backups, moving between stores
("a way off a store") and the Cloudflare export (C14, which adopts it). BK01, milestone 0.3. On Postgres the
platform's point-in-time recovery stays the first line; the export is the portable second.

**The segment format** (BK01, version `causalog-segment/1`). `Export` and `Import` are in `causalog/store`
(`packages/causalog/src/{Export,Import,Segments}.ts`).

- **A segment** holds at most `segmentSize` events (default 10,000), in position order. Its key is
  `<from>-<to>.ndjson`: the store positions (sequence numbers) of its first and last events. Ranges never overlap
  and are not always contiguous: a store's sequence may have gaps (deleted events, a rolled-back append), so
  `count ≤ to − from + 1`. A store that holds no event exports one segment, `0-0.ndjson`, with no line but its
  footer, so an empty export is told apart from a lost one. The export reads up to the store's position when it
  starts (`captureContext`), so events appended while it runs are left for the next one.
- **A line** is one JSON object and `"\n"`: `id`, `tag`, `payload` (as stored, the canonical form the id was
  hashed from), `occurredAt` and `persistedAt` (ISO 8601, UTC, milliseconds), `backlinks` (the record exactly as
  stored, key → id), `rev`, the payload revision the writer encoded with, when the store recorded one, and, for
  an event authored on the exporting store, its sync state there (`SyncQueue.authoredStates`), at most one of:
  - `pending: true`: still to send (neither acknowledged, refused nor quarantined by the hub, and not
    local-only);
  - `uploaded: true`: acknowledged by the hub, with `flag` when the hub flagged it (`"older than last sync"`);
  - `refused: "<reason>"` or `quarantined: "<reason>"`: the hub's verdict at admission, with its reason.

  A received event, a local-only one, and an uploaded one the store keeps no state for (Postgres records an
  unflagged upload as it records a received event) carry none. `rev` and the sync state are outside the id's
  preimage (`docs/spec/event-id.md` §2), so the line carries them, and the import restores them. Without `rev` a
  revised event would be read at the wrong revision. Without the sync state a device that moved its store would
  never upload what it had not synced, would let an upload not yet backed up be deleted and not offer it again
  after a hub restore (finding B-13, below), and would lose its verdicts. The other fields are the sync
  protocol's fetched event (`FetchEventResponse`), so the replicated insert takes a line as it is.
- **The footer** is the last line: `{ "format": "causalog-segment/1", "from", "to", "after", "count", "digest",
  "last"? }`. `from` and `to` repeat the key's range. `after` is the `to` of the segment before it, 0 for the
  first, so the footers form a chain. `last: true` is on the export's last segment, and only there. `count` is
  the number of event lines, and `digest` is SHA-256, as lowercase hex, over the UTF-8 of the segment's event
  ids, in line order, joined by `"\n"` (no trailing newline). Blank lines are ignored.
- **The import** reads the export twice. The first pass stores nothing:
  - it sorts the segments by their ranges and refuses overlapping ones;
  - it checks each segment whole: the footer's format and range, the count, and each line's shape, canonical
    form (U+0000, lone surrogates; `docs/spec/event-id.md` §6) and re-hash against its id, then the digest;
  - it follows the chain: the first segment must follow 0, each next one the segment before it, and the last
    must say `last`, so a segment lost at the start, between two or at the end is refused, naming the positions
    missing.

  The second pass stores each segment through `SyncInbox.insertReplicatedEvents`, in batches of 500, which
  checks every event again (canonical form, re-hash, parents held, backlink tags). An event whose line names a
  sync state is held as authored here in that state (`{ authored }`), written with the event: in its
  transaction, or in its `setMany` on a key-value backing that has one. A pending event is still to send. An
  uploaded one is synced with its hub position unknown, so it counts as not yet backed up: it cannot be
  deleted, and a hub restore offers it again. A refused or quarantined one keeps its verdict and reason. The
  others are held as received from a remote, and an event the store holds already keeps its state.
  A refusal is `SegmentRefused`, naming the segment (and the line, or the
  missing positions). When the first pass refuses, nothing is stored. When the store's insert refuses an event
  (a parent it does not hold, say), the batches before it stay stored, the earlier segments' and that
  segment's; events already held are skipped, so an import repeated once the cause is fixed goes on where it
  stopped.
- **Not in the export:** events of tags the store's registry does not declare, which no read delivers. Every
  store counts them (`Sequenced.unregisteredTagsBetween`), and the export refuses while the store holds any
  (`UnknownTagsHeld`): export with a registry that declares every tag the store holds. The key store for
  personal data and blob bytes are backed up apart (above). Nor is a device's own record of the hub's watermark
  (`SyncWatermark`): a device that moves its store records the watermark again at its next handshake, so a hub
  restore it first meets there is not one it can tell from a first sync, and it offers nothing again. `Export.toDirectory` refuses a directory that
  already holds files (`DestinationNotEmpty`), so an older export's segments never sit beside a newer one's.

**Restore changes the store's instance id**, so every position issued before is refused, cursors restart from a
full comparison, and projectors replay (`queries.md` §4).

**A restore of a unit** (C06, #217). A Durable Object's point-in-time restore takes the object's whole storage back,
its stored instance id with it, and the object cannot tell it was restored. So the instance a unit's positions name
takes an epoch from outside, in the deploy: `UnitStore.layer(registry, { storage, epoch })`. After a restore the
operator raises the epoch (Cloudflare's restore API is theirs to call, not the store's), and the restored unit
refuses every position issued before with `PositionFromAnotherInstance`; under the same epoch it would accept
positions naming events the restore took away. Devices see the new instance in the handshake and re-offer above
their watermark, as after any restore.

**Devices and restores** (finding B-13). A device deletes a synced event (retention, storage classes) only when
the hub has confirmed it is below the hub's **backup-safe watermark**: a position the hub declares durable in
its backups (at least the point-in-time-recovery window behind its head). After a restore (a new instance id
seen in the handshake), a device re-offers every event it holds above the watermark it last received, and the
hub takes what it lacks. T51 (milestone 0.2) tests this with a store-level snapshot (in memory: copy, wipe,
restore under a new instance id; devices reconnect; every event present). BK01 (milestone 0.3) tests the
export-based drill (`packages/sync/src/test/BackupWatermark.test.ts`): export, wipe, import under a new instance
id; devices reconnect, see the new instance in the handshake and re-offer above their watermark; every event is
back, and a commit token from before the restore is refused.

## 2. Observability

- **Spans** are named `causalog.<area>.<operation>`: `causalog.store.append`, `causalog.store.query`, `causalog.command.run`,
  `causalog.query.run`, `causalog.sync.submit`, `causalog.sync.admit`, `causalog.projection.step`. Attributes use the `causalog.` prefix:
  `causalog.tag`, `causalog.command`, `causalog.query`, `causalog.store.kind`, `causalog.position` (as a string), `causalog.chain.size`.
  Application names never appear in library span names; T09 and T44a's renames converge on this scheme.
- **Metrics** (Effect metrics, exported by the host): append latency and events appended per tag; conflict and
  refusal counts per command and error tag; query latency and events folded per query; sync admission refusals per
  reason; parked events per device; per warm query, `lag / requirement` and its health state (Q09,
  replacing per-projector freshness gauges): `Warm.layer` from `@causalog/projection-postgres` sets
  `causalog_query_lag_ratio` and `causalog_query_health` (0 ok, 1 late above 1×, 2 stale above 3×), tagged `query`,
  which `Warm.health(model)` reads too. The lag runs from each event's first append, so events a device synced
  after a time offline read as old as they are, `stale` until the projector takes them, and a reconnect can raise
  the gauges for that while (`queries.md` §7); pool gauges per database pool (T39-2): `PoolGauges.layer({ pool, every })` from
  `@causalog/projection-postgres` sets `causalog_pool_used`, `causalog_pool_pending` and `causalog_pool_acquiring`
  from `PgClient.poolStats`, tagged `pool`.
- **Logs** carry the span context; no payload is logged at any level by default, and personal fields never are.
- **Alarms** on AWS: `CausalogAws.alarms(model, { notify?, age?, deadLetters? })` declares six CloudWatch alarms per
  model, two on each of its wake queues (L15, Q-7). `<Model>Wake<CLASS>Age` fires when the queue's oldest message
  (`ApproximateAgeOfOldestMessage`, its maximum per minute) has been over its limit two minutes in a row: that
  class's projectors are behind, or the drain function is not running. The limit is 1 minute for INTERACTIVE and
  NEAR and 3 minutes for ANALYTIC, whose messages wait up to a minute by design; SQS reports the age once a minute,
  so a limit under a minute is refused, and an alarm fires about three minutes after a drain stops (five for
  ANALYTIC), not within a query's freshness requirement. `<Model>Wake<CLASS>DeadLetters` fires on 1 message or more
  in the class's dead-letter queue (`ApproximateNumberOfMessagesVisible`): a wake its drain failed 5 times. While a
  long fill runs, a message whose projector is still behind can land there too; redrive the queue once the fill is
  done. Missing data is not breaching, and with `notify` each alarm tells those ARNs (an SNS topic) when it fires and
  when it clears. Cloudflare has no alarm to declare: its alerting (beta.88) offers none on a queue's backlog.
  How a function's metrics leave it: a Lambda function or a Worker sets the Effect metrics above in its own
  process, which ends after the invocation, so nothing reads them unless the host's tracer Layer exports them (an
  OTLP exporter the application provides); the library exports none itself. The alarms read only what SQS reports
  to CloudWatch, so they need no exporter. The query lag gauges are set by the long-running `Warm.layer` only, and
  the pool gauges by `PoolGauges.layer` in a process that stays up: a function opens its pool per execution, so no
  alarm is declared on either.

## 3. Errors

One catalogue, generated from the error classes and checked in as `api/errors.md` (ER01), with a row per error
tag:

| Column | Meaning |
|---|---|
| layer | definition, append, read, command, query, sync, projection, surface |
| expected / defect | an expected error is part of the API (typed, documented); a defect is a bug |
| retryable | whether repeating the same request can succeed (`ConflictRetryExhausted`: yes; `MissingCausalParent`: no) |
| public | whether it is stable API; renaming or removing a public tag is a breaking change |
| HTTP status, MCP result, sync verdict | the wire mapping the surfaces derive (decision register DR-10) |

The mapping defaults: a requirement's refusal → 409 with the error's tagged JSON; `Forbidden` → 403;
`NotFound` (including masked targets) → 404; a decode failure of the input → 400; `ConflictRetryExhausted`
(the one public name for a conflict that outlived the command's retries; it wraps the last `OptimisticLockError`,
which stays internal) → 409 with `retryable: true`; `QueryBoundExceeded` → 422; storage and transport failures → 503 with
`retryable: true`; defects → 500 with no detail. T49's API report includes the catalogue, so a new public error
is a visible change.

**One name per error.** Admission refusals have their own tags, never authorization's: `AuthoringClassRefused`,
`AuthorMismatch`, `PathAgreementFailed`, `PayloadNotCanonical`, `SidecarMissing`, `SidecarMismatch`,
`ParentUnavailable`; a quarantined event is a sync verdict (`Quarantined { reason }`), not an error.

## 4. Performance budgets

A `bench/` suite (PF01, milestone 0.1) measures on memory, SQLite and Postgres, with results checked in and a
nightly, non-blocking run that flags a regression over 20%. The sync and key-value rows need 0.2's code, so they
are PF02's (milestone 0.2):

| Number | Fixture | First budget |
|---|---|---|
| Append latency, one event, p50 / p99 | library fixture | Postgres local 2 / 10 ms; SQLite 0.5 / 3 ms |
| Append throughput, chains of 100 | library fixture | Postgres local 5,000 events/s |
| Query latency, cold and warm, at 1,000 and 10,000 source events | `OpenLoans`-shaped | cold under 50 ms at 1,000 on Postgres |
| Sync throughput per device (PF02, 0.2) | 10,000 pending events | 1,000 events/s to a local hub |
| Device start-up with N events in the key-value store (PF02, 0.2) | 10,000 and 100,000 | under 1 s at 10,000 |
| Store start-up with N events (PF01) | 10,000 and 100,000, memory and SQLite | under 1 s at 10,000 |
| Bundle size per entry, gzipped | each `exports` path | core under 60 kB |

The budgets are starting points, revised with the first measurements. The suite runs before T18 and after T27 so
the two largest rewrites are measured, and the storage benchmark (SC00) joins it if storage classes are built.

## 5. Testing beyond the laws

The supported-runtimes table (`release.md` §3) has one CI job per row: Node LTS versions; Bun; Hermes for the
key-value store (a smoke run under the Hermes CLI); workerd through C12; Postgres at the two latest major
versions. Also: the synthetic shipping-company model's tests on every store (a consumer canary against RouteLab
runs in RouteLab's repository, DR-17); a fuzz job for the sync decoder with malformed messages (SP01's
schemas as the generator); a soak run of the projection runtime for one hour (0.3).

## 6. Cost

Each deploy target gets a documentation page (DOC04, milestone 0.3) with its idle cost and its cost per million
events appended and per million queries, from PF01's measurements and the platform's price list, dated, with the
manifest (L02) as the input of a `Deployment.estimate`.
