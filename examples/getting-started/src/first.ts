// Step 1 of the guide (docs-site/guide/install.md): a first program, to check the install.
//
//   node src/first.ts
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import { EventStore, Registry } from "causalog"
import { Memory } from "causalog/memory"

/** No events yet: the registry is where step 2 starts. */
const registry = Registry.define({})

/** Opens a memory store over the registry and counts the event types it knows (none yet). */
export const program = Effect.gen(function* () {
	// The store, typed by the registry: its reads know the registry's tags.
	const store = yield* EventStore.for(registry)
	return Object.keys(store.registry.events).length
}).pipe(Effect.provide(Memory.layer(registry)))

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	console.log(`a memory store is open; it knows ${await Effect.runPromise(program)} event types`)
}
