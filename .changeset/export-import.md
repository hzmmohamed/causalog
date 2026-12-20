---
"causalog": minor
"@causalog/sqlite": patch
"@causalog/postgres": patch
"@causalog/kv": patch
"@causalog/testing": minor
---

Export and import for every store (BK01, `docs/architecture/operations.md` §1). `causalog/store` exports two namespaces:

- `Export.run(store, { to, segmentSize? })` writes a store's log (a store layer's built context) as NDJSON segments in position order: at most `segmentSize` events each (10,000 by default), keyed `<from>-<to>.ndjson` by the positions of their first and last events, one event a line in stored form (`id`, `tag`, `payload`, `occurredAt`, `persistedAt`, `backlinks`, and `rev`, the payload revision, when recorded), and a footer line `{ format: "causalog-segment/1", from, to, count, digest }`, the digest being SHA-256, hex, over the segment's ids joined by `"\n"`. It reads up to the store's position when it starts. A store that can count events of tags its registry does not declare (Postgres) refuses with `UnknownTagsHeld` while it holds any.
- `Import.run(store, { from })` reads the segments in position order, checks each whole (footer, count, digest, each line's shape and its re-hash) and replays it through the store's replicated insert, which checks every event again. A damaged segment fails with `SegmentRefused`, naming it, and nothing of it is stored; events already held are skipped, so a repeated import goes on where it stopped.
- Destinations and sources: `Export.toMemory()` and `Import.fromMemory(segments)`, `Export.toDirectory(dir)` and `Import.fromDirectory(dir)` (over Effect's `FileSystem`; each file is written beside its name and renamed into place).

```ts
import { Export, Import } from "causalog/store"

const backup = Export.toMemory()
yield* Export.run(source, { to: backup.to })
yield* Import.run(target, { from: Import.fromMemory(backup.segments) })
```

The memory, SQLite, Postgres and key-value stores run it unchanged: each passes the export, wipe, import law, and the round trip both ways with the memory store. The restore drill passes on a memory hub: export, wipe, import under a new instance id; devices reconnect and re-offer above their watermark; every event is back. `@causalog/testing`'s conformance suite gains the export contract (export, wipe, import on the store under test, over a revised payload), so `runConformance` runs two more cases on a store with `SyncInbox`.
