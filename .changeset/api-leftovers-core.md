---
"causalog": patch
---

Leftovers of the API clean-up in the core.

- `StoreRegistryMismatched`'s message names the class it was raised by, `EventStore.for(registry): …` (or
  `EventStoreReader.for(registry): …`), not the service key `causalog/EventStore`. The `service` field still holds
  the key.
- `findByIdOf` (`causalog/internal`) keeps the registry type of the `getById` it is given, so a store author
  building an `EventStoreShape<Reg>` gets a `FindById<Reg>`, with typed events, back.
- Wording: `Requirement.Refuses`' `or` writes `new Refused({ name })`, `ChainBacklinks` names the optional backlink
  as `Registry.optional(…)`, and `SyncPorts` no longer names a file that was renamed.
