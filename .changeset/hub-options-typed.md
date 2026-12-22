---
"causalog": minor
"@causalog/sync": minor
"@causalog/testing": patch
---

The hub's options take their final shape (SY-8, #433).

- **`Admission.make` is typed from the registry.** `Registry.define`'s registry type now carries each `"device"` tag's write relation as literals (`writeRelation: { relation, at }`, type only: nothing changes at run time, nor in the fingerprint). `Admission.make(registry, { relations })` names exactly the relations the registry declares: a missing or an extra one is a type error, and each relation's `anchor` is typed as the id of the tag its `at` backlink names (`EventIdBrand<"ShiftStarted">`, not `string`). A registry typed as a bare `SealedEventRegistry` takes any names. At run time, a relation the registry does not declare now throws too, naming it, as a missing one already did. `Admission.make`'s type parameters are now `<R extends SealedEventRegistry, Actor = Actor.Value>`, the registry's first, so the typing cannot fall back to a default: an explicit `make<Actor.Value>(…)` no longer compiles. The application's actor is inferred from `standing`'s annotation, or given after the registry's type (`make<typeof registry, Actor.Value<App>>(registry, …)`). The exported `Admission.Admission<Actor, Relations>` interface loses its second type parameter, `Relations`: it is `Admission.Admission<Actor>`, and its `relations` are keyed by `string`.
- **`Receive`** (`@causalog/sync/hub`): `Receive.where((actor, node, via) => boolean)` serves the events a synchronous predicate admits, and `Receive.everything` every event. A `Receive` function over the whole selection is still accepted. `Admission.receiveAll` is removed (use `Receive.everything`), and the `Receive`, `ReceiveSelection` and `ReceiveVia` types move from `Admission` to `Receive`.
- **`BackupSafe`** (`@causalog/sync/hub`): `BackupSafe.behind({ events: 10_000 })` is the head minus that many events, and `BackupSafe.atHead` the head itself. `SyncServer.backupSafeBehind(window)` and `SyncServer.backupSafeAtHead` are removed, and the `BackupSafe` type moves from `SyncServer` to `BackupSafe`.
- **Testing:** the sync laws and replicas build their hubs with `Receive.everything` and `BackupSafe.atHead`.

**Migrating:** `Admission.make<Actor, "a" | "b">(registry, …)` → `Admission.make(registry, …)`, the names typed from the registry; `Admission.make<MyActor>(registry, …)` → `Admission.make(registry, { standing: (actor: MyActor, asOf) => …, … })`, or `Admission.make<typeof registry, MyActor>(registry, …)`; `Admission.Admission<A, "a" | "b">` → `Admission.Admission<A>`; `receive: Admission.receiveAll` → `Receive.everything`; `backupSafe: SyncServer.backupSafeBehind(n)` → `BackupSafe.behind({ events: n })`; `SyncServer.backupSafeAtHead` → `BackupSafe.atHead`.
