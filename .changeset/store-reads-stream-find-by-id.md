---
"causalog": minor
"@causalog/sqlite": minor
"@causalog/postgres": minor
"@causalog/kv": minor
"@causalog/testing": minor
"@causalog/sync": minor
"@causalog/projection": minor
"@causalog/api": minor
---

The store's reads (ST-1, ST-8). `store.query(filter, options?)` returns a `Stream` that reads the store each time it runs: build it once and run it again, and it answers what the store holds by then. `store.queryEncoded(filter, bounds?)` reads the same events as stored, decoding none. `query`, `queryEncoded` and `count` are each one signature, and a read fails `PositionFromAnotherInstance` only when its options may carry a bound (`from` or `upTo`). `store.findById(id, tag?)` answers an id the store does not hold as `Option.none()`: it is `getById`'s lookup by id (and in the alias table), never a scan, an id a rewrite replaced answers the event that replaced it with `aliasOf`, and an event of another tag fails `EventTagMismatched` as `getById` fails. `getById` keeps failing `EventNotFound` for an absent id. Every store implements both (memory, SQLite, Postgres, key-value), and the conformance suite checks `findById` on each.

Breaking, and how to move:

- **`query` is a `Stream`.** `yield* store.query(f)` gave the stream; drop the `yield*`: `const events = store.query(f)`, then `Stream.runCollect(events)`. `Effect.flatMap(store.query(f), Stream.runCollect)` is `Stream.runCollect(store.query(f))`. A bound another instance issued now fails the stream when it runs, not the Effect that built it: catch it with `Stream.catchTag("PositionFromAnotherInstance", …)`, or on the Effect that runs the stream.
- **`findById` is new**: use it where a missing event is an answer (`getById(id).pipe(Effect.catchTag("EventNotFound", …))` becomes `findById(id)`). A store implemented outside this repository adds the member (`findByIdOf(getById)` from `causalog/internal` builds it), and so does a test double that replaces `getById`.
- **The decode flag is gone.** `store.query(f, { decode: false })` is `store.queryEncoded(f)`, and `{ ...bounds, decode: false }` is `queryEncoded(f, bounds)`. `QueryOptions` has no `decode` member.
- **`EncodedQueryOptions` is gone** from `causalog/store/authoring`: `queryEncoded` takes `QueryBounds`. The store kit adds `FindById` (`findById`'s type).
- **A store implemented outside this repository** that builds `query` by hand returns a `Stream` from it now (`Stream.unwrap` over a read that was an Effect of a stream), and adds `queryEncoded` for the stored form. `queryOf(decoded, encoded)` (`causalog/internal`) builds both from the store's two reads, `{ query, queryEncoded }`, for the store to spread into its service. A store that writes `query`, `queryEncoded` or `count` as a plain function typed with the wide error needs the generic signature (the error depends on the options' bounds) or a cast; a store that delegates to another store needs neither.
- **Logs:** a `findById` (or `getById`) of an absent id on Postgres or SQLite now logs "Event not found in database" at debug level, not as a warning, since a miss is a normal answer.
