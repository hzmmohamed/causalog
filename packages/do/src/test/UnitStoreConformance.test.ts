/**
 * The whole conformance suite on the unit store: `UnitStore.layer` over a Durable Object's storage, the storage
 * being the Node shim, which refuses what the object refuses.
 */
import { Effect, Layer } from "effect"

import { Conformance } from "@causalog/testing/store"
import * as Do from "../index.js"
import { DurableObjectStorage } from "../testing.js"

import type { Registry } from "causalog"
import type { RetentionOptions } from "causalog/store"
import type { SyncQueue } from "causalog/sync-ports"
import type { CapabilitiesOf, Capability } from "@causalog/testing/store"

/** The capabilities of a unit: every one but `SyncQueue`, as a unit has no hub to push to. */
type UnitCapability = Exclude<Capability, SyncQueue>

/** The unit store of `registry` on `storage`. */
const storeOn = (storage: Do.DurableObjectStorage, registry: Registry.Any, options?: RetentionOptions) =>
	Do.UnitStore.layer(registry, { ...options, storage })

/** A fresh, empty object each build, closed when the layer's scope closes. */
const freshStore = (registry: Registry.Any, options?: RetentionOptions) =>
	Layer.unwrap(
		Effect.acquireRelease(
			Effect.sync(() => DurableObjectStorage.make()),
			(storage) => Effect.sync(() => storage.close())
		).pipe(Effect.map((storage) => storeOn(storage, registry, options)))
	)

/** What the unit store's layer provides, by its type. */
const capabilities: CapabilitiesOf<UnitCapability> = { ...Conformance.everyCapability, syncQueue: false }

// Its gaps against the contract: none. Only the cases of SyncQueue are skipped, by its type. The SQLite store with
// every capability runs the suite on the same storage in `Conformance.test.ts`.
Conformance.suite<UnitCapability>({
	name: "the unit store (UnitStore.layer) on a Durable Object",
	layer: freshStore,
	capabilities,
	views: (registry) => freshStore(registry),
	// One object, opened under each registry in turn.
	reopen: () => {
		const storage = DurableObjectStorage.make()
		return (registry) => storeOn(storage, registry)
	},
})
