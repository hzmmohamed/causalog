---
"causalog": minor
"@causalog/sqlite": minor
"@causalog/postgres": minor
"@causalog/kv": minor
"@causalog/testing": minor
---

Export and import for every store (BK01, `docs/architecture/operations.md` §1). `causalog/store` exports two namespaces:

- `Export.run(store, { to, segmentSize? })` writes a store's log (a store layer's built context) as NDJSON segments in position order: at most `segmentSize` events each (10,000 by default), keyed `<from>-<to>.ndjson` by the positions of their first and last events. Each line is one event in stored form (`id`, `tag`, `payload`, `occurredAt`, `persistedAt`, `backlinks`, `rev` when recorded) and, for an event authored on the store, its sync state: `pending: true`, `uploaded: true` (with `flag` when the hub flagged it), or `refused` / `quarantined` with the hub's reason. The footer line is `{ format: "causalog-segment/1", from, to, after, count, digest, last? }`: `after` is where the previous segment ended (0 for the first), `last: true` marks the export's last segment, and the digest is SHA-256, hex, over the segment's ids joined by `"\n"`. A store that holds no event exports one segment, `0-0.ndjson`. The export reads up to the store's position when it starts, and refuses with `UnknownTagsHeld` while the store holds events of tags its registry does not declare.
- `Import.run(store, { from })` first checks the whole export, storing nothing. That means each segment's footer, count, digest and lines (shape, canonical form, re-hash), and the chain of footers, so a lost segment at the start, between two or at the end is refused. It then replays the segments through the store's replicated insert, which checks every event again. A refusal is `SegmentRefused`, naming the segment (and the line, or the missing positions). When the import's own checks refuse, nothing is stored. When the store's insert refuses an event, the batches before it stay stored; events already held are skipped, so a re-run goes on where it stopped. Each event whose line names a sync state is held as authored here in it. A pending one is uploaded. An uploaded one is synced with its hub position unknown, so it stays undeletable until the hub's backup-safe watermark covers it, and a hub restore offers it again. A refused or quarantined one keeps its verdict. The others are held as received.
- Destinations and sources: `Export.toMemory()` and `Import.fromMemory(segments)`, `Export.toDirectory(dir)` and `Import.fromDirectory(dir)` (over Effect's `FileSystem`; each file is written beside its name and renamed into place). `toDirectory` refuses a directory that already holds files (`DestinationNotEmpty`).

```ts
import { Export, Import } from "causalog/store"

const backup = Export.toMemory()
yield* Export.run(source, { to: backup.to })
yield* Import.run(target, { from: Import.fromMemory(backup.segments) })
```

The memory, SQLite and key-value stores now count events of tags their registry does not declare (`Sequenced.unregisteredTagsBetween`), as Postgres does: the export refuses while any is held, and the projector runtimes name them when their checkpoint passes them, on every store. In `causalog/internal`, the four stores' replicated insert takes `{ authored }` (`SyncInbox.insertReplicatedEvents`), the sync state of each event to hold as authored here, and their `SyncQueue` gains `authoredStates()`, each authored event's state. Postgres keeps no state for an unflagged upload, so it holds one as received, as before. Each store passes the export, wipe, import law, and the round trip both ways with the memory store. The restore drill passes on a memory hub: export, wipe, import under a new instance id; devices reconnect and re-offer above their watermark; every event is back. A device moved by export and import uploads the events it had not synced.

`@causalog/testing`'s conformance suite gains the export contract, so `runConformance` runs six more cases on a store with `SyncInbox`:

- export, wipe, import over a revised payload;
- an import over events the store already holds;
- the refusal of an export while the store holds events of undeclared tags;
- pending events kept, on a store with `SyncQueue`;
- sync progress the same after the round trip (uploaded, flagged, refused, quarantined, with reasons);
- an uploaded event not yet backed up still undeletable after the round trip, and offered again after a hub restore, on a store that records the hub's watermark.
