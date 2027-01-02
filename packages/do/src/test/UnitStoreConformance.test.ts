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

// Its gaps against the contract: none. The cases that need SyncQueue are skipped, by its type: 37 in all, the 20 of
// the pending chains, and also the 9 of deleteEvents, 3 of export and import, 3 of local-only events and 2 that
// subscribe, since the suite marks events synced through SyncQueue before it deletes, exports or reads them so.
// Prunable is covered on the unit store itself in `UnitStoreOptions.test.ts`, and those 37 cases run on the same
// storage and client, on the SQLite store with every capability, in `Conformance.test.ts`.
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
