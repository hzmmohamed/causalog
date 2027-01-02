/**
 * The whole conformance suite on the SQLite store over a Durable Object's storage: `Sqlite.layer` with
 * `maxBoundParameters: 100` over `DurableObjectSql.layer`, with every capability, the sync queue included; the
 * storage is the Node shim, which refuses what the object refuses. The unit store, `UnitStore.layer`, runs the suite
 * in `UnitStoreConformance.test.ts`.
 */
import { Effect, Layer } from "effect"

import { Conformance } from "@causalog/testing/store"
import { Sqlite } from "@causalog/sqlite"
import * as Do from "../index.js"
import { DurableObjectStorage } from "../testing.js"

import type { Registry } from "causalog"
import type { RetentionOptions } from "causalog/store"

/** The store of `registry` on `storage`, through the client over it. */
const storeOn = (storage: Do.DurableObjectStorage, registry: Registry.Any, options?: RetentionOptions) =>
	Sqlite.layer(registry, { ...options, maxBoundParameters: 100 }).pipe(Layer.provide(Do.DurableObjectSql.layer({ storage })))

/** A fresh, empty object each build, closed when the layer's scope closes. */
const freshStore = (registry: Registry.Any, options?: RetentionOptions) =>
	Layer.unwrap(
		Effect.acquireRelease(
			Effect.sync(() => DurableObjectStorage.make()),
			(storage) => Effect.sync(() => storage.close())
		).pipe(Effect.map((storage) => storeOn(storage, registry, options)))
	)

// Its gaps against the contract: none. The three reducer cases #683 fixed pass here too.
Conformance.suite({
	name: "SQLite store on a Durable Object",
	layer: freshStore,
	capabilities: Conformance.everyCapability,
	views: (registry) => freshStore(registry),
	// One object, opened under each registry in turn.
	reopen: () => {
		const storage = DurableObjectStorage.make()
		return (registry) => storeOn(storage, registry)
	},
})
