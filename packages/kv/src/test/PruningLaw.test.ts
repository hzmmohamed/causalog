/**
 * The pruning law (T50, `laws/StoreLaws.ts`) on the key-value store: deleting
 * any set the store accepts never turns a refused check into an allowed one.
 * The fixture and the check ("granted and not revoked") are the other stores'
 * (`packages/postgres/src/test/PruningLaw.test.ts`).
 */
import { describe, expect, it } from "@effect/vitest"
import { Layer, ManagedRuntime } from "effect"
import * as fc from "fast-check"

import { History, StoreLaws } from "@causalog/testing/internal"
import { accessRegistry, allowedSubjects, NEGATING } from "../../../causalog/src/test/accessFixtures.js"

import { Kv, ListenableKeyValueStore } from "../index.js"

describe("pruning law: key-value store (T50)", () => {
	it("deleting any set the store accepts never turns a refused check into an allowed one", async () => {
		const layer: StoreLaws.PruningStoreLayer = (registry, options) =>
			Kv.layer(registry, { store: ListenableKeyValueStore.memory(), ...options })
		const runtime = ManagedRuntime.make(Layer.empty)
		const tally = StoreLaws.emptyTally()
		try {
			await fc.assert(
				fc.asyncProperty(History.accepted(accessRegistry, { maxEvents: 10 }).arbitrary, fc.nat(), async (plan, seed) => {
					const pruning = await runtime.runPromise(
						StoreLaws.pruning(accessRegistry, layer, plan, { negatingTags: NEGATING, check: allowedSubjects, seed })
					)
					StoreLaws.record(tally, plan, undefined, undefined, { pruning })
				}),
				{ numRuns: 200 }
			)
		} finally {
			await runtime.dispose()
		}
		console.log(StoreLaws.describeTally("key-value, pruning", tally))
		expect(tally.negatesHeld).toBeGreaterThan(0)
		expect(tally.pruned).toBeGreaterThan(0)
	}, 120_000)
})
