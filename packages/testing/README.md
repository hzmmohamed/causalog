# @causalog/testing

What an application's tests reuse (`@causalog/testing`: `Verify`, `Story`, `expectDomainMap`), and what a store
needs to prove itself (`@causalog/testing/store`):

```sh
npm install -D @causalog/testing
npm install -D vitest @effect/vitest    # for @causalog/testing/store, which registers vitest suites
```

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

- **The conformance suite**, `Conformance.suite({ … })` from `@causalog/testing/store`: every contract case of the
  store contract, run on one store from its layer. A case that needs a capability the store lacks is skipped, visibly; which ones is fixed
  by the layer's type.
- **The differential test**, `runDifferential` (or `differential`, an Effect failing with the smallest history the
  store differs on, or `compare`, one history):
  random histories of a registry, payloads drawn from `Arbitrary.schema` of each event's schema, appended
  to the memory store and to the store under test; the two must hold the same events, each read listing
  every event after its parents.
- **The library fixture**, from `@causalog/testing/store`: `libraryRegistry` (books, members, loans, returns),
  `seedLibrary`, `MARY`, `BOOK`.
- **The laws**, from `@causalog/testing/internal` (not public API: no semver promise, as `causalog/internal`):
  `History` (generated histories), `Orders`, `OrderIndependence`, `Explore` (the command explorer), `Rules`,
  `Replicas` (rules under merge) and `StoreLaws`, `Report` (the model report's sections and summary), `Shrink`
  (a counterexample made smaller: commands dropped with what depends on them, staleness, payloads) and `Lock`
  (the rule lock).
- **The laws over sync**, from `@causalog/testing/sync` (needs `@causalog/sync`, an optional peer):
  `SyncLaws.evolutionAcrossReplicas(before, after, { hub, device }, plans)`, a device on registry revision n
  and a hub on n + 1 syncing both ways through `@causalog/sync`, every event kept on both, and the device
  decoding what it kept once its storage is opened under n + 1 (`docs/architecture/evolution.md` §2);
  `SyncLaws.skewedClocks({ hub, device }, writes)`, three devices (a correct clock, one 10 minutes fast,
  one a day slow) writing through a hub with the test clock: none refused, every event eventually admitted,
  no admitted event claimed past the hub's `ClockAhead` window, and the fold by `(occurredAt, id)` as with
  correct clocks (`docs/architecture/threat-model.md` §5).
- **`Verify.model(model, options)`**: every law over one model in one call (the rules on one store, the
  queries' order-independence, the store laws on each store, the rules under merge, seeded walks), with
  the report: *By construction*, *Checked*, *Under merge*, *Reached*, *Sampled*, *Left out*, *Assumed*,
  *Not done*, as text and as a `Schema`-typed summary a gate can read. A pass means the whole check was
  done: a search cut short at its budget fails unless `allow: { truncated: true }`.
  Each broken rule's counterexample is shrunk and printed as a story, with its DAG in Mermaid.
  With `lock: "./Model.lock.json"` every rule is checked against the model's lock file (name, kind,
  footprint, merge class, source text): a rule deleted, weakened or downgraded fails with its name.
  `UPDATE_VERIFY_LOCK=1` rewrites the lock, never under `CI` or `ALCHEMY_PHASE`; the report carries the
  lock's hash for `Causalog.Gate`. `require: { byConstruction, underMerge }` pins what must hold.
- **`Story`**: given a chain, when a command, then the events it appends or its refusal, on a fresh memory
  store, strict about what is not asserted; the model's rules are checked after the last step. A
  counterexample's story, pasted into a test, fails the same way.

`@causalog/testing/store` runs under vitest with `@effect/vitest` (optional peer dependencies: the root entry
imports neither, so `Verify.model` also runs from a plain Node script). The suite imports nothing Node-only (the
rule lock imports `node:fs` when it checks a lock file).

## Running the suite against a new store

```ts example
// test/conformance.test.ts
import { describe } from "@effect/vitest"
import { Conformance, runDifferential } from "@causalog/testing/store"
import { Memory } from "causalog/memory"
import type { Registry } from "causalog"

// An empty store of `registry` every time the layer is built: here the memory store, in a store package its own.
const layer = (registry: Registry.Any) => Memory.layer(registry)

Conformance.suite({ name: "my store", layer, capabilities: Conformance.everyCapability })
describe("my store: differential", () => runDifferential("my store", layer))
```

`Conformance.everyCapability` claims every capability and sync port (`Sequenced`, `Prunable`, `SyncQueue`,
`SyncInbox`, `SyncStatus`); `Conformance.noCapability` claims none. The flags are typed
`Conformance.CapabilitiesOf<Caps>`, where `Caps` is what the layer provides, so a flag that disagrees with the
layer does not compile, and the cases of a capability the store lacks are skipped.

The options take more: `knownGaps`, the cases the store fails today, each by its full title with why
(`{ case: "…", because: "B20: …" }`), which run as `it.fails`, so fixing the store turns the case red until its
gap comes off the list (a gap naming no case is an error); `views`, a factory of the store's separately built
reader and writer views, without which that case is skipped; `live: false` for a store built without its live
machinery; and `reopen`, the store's backing opened under several registries.

The memory store runs both in this package's own tests (`src/test/MemoryConformance.test.ts`); the SQLite
and Postgres stores in theirs.

## Status

Published with the other 0.1 packages (T47) and built like them (`dist/`, ESM and CommonJS). Its peers are
`causalog` and `effect`, and, optional, `vitest` and `@effect/vitest` (for `./store`) and `@causalog/sync`
(for `./sync`): the suite runs on the application's own copy of the core. It reaches the core only through the core's entries (`causalog`, the store contract
`causalog/store`, the store author's kit `causalog/store/authoring`, `causalog/memory`, `causalog/sync-ports` for the sync ports' service keys (`src/internal/syncPorts.ts`), and the store kit
`causalog/internal`), and the library registry
is a copy of the core's walkthrough's (`src/library/`). `src/internal/coreSource.ts` lists each. Within this
repository the store packages' tests still load the package from its source, through vitest aliases and
tsconfig `paths`.
