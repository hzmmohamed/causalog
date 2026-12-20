# @causalog/kv

The key-value store of [causalog](../causalog#readme): the store layer over any synchronous key-value
storage that tells its listeners which key changed (`ListenableKeyValueStore`). It ships a memory backing
and no driver: an application adapts its own storage (a phone's key-value store, for one) to the port.

```sh
npm install causalog @causalog/kv effect
```

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

```ts
import { Kv, ListenableKeyValueStore } from "@causalog/kv"

const layer = Kv.layer(registry, { store: ListenableKeyValueStore.memory() })
```

`Kv.layer(registry, options)` provides `EventStore`, its reader and writer, `Sequenced`, `Prunable` and the
sync inbox. Its options include the store's retention options (`RetentionOptions` of `causalog/store`):
`localOnlyTags` (kept, never sent) and `negatingTags` (a revocation, a return: never deleted while an event it
backlinks stays, `NEGATES_HELD`). A chain is written with one `setMany` when the backing has it, so a failed write leaves nothing;
without it, events are written parents first and a failure leaves a valid prefix of the chain. The entry's
API is in `api/causalog-kv.api.md`. Peers: `causalog` and `effect` at `^4.2.1`.

MIT — see [LICENSE](./LICENSE).
