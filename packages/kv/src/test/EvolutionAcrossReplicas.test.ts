/**
 * The evolution law across replicas (EV03, `SyncLaws.evolutionAcrossReplicas`) on a memory hub and a
 * key-value device: the device's backing is kept across its update, so the store opened under revision n+1
 * holds, and decodes, what the store under n kept encoded.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Logger } from "effect"
import * as fc from "fast-check"

import { Memory } from "causalog/memory"
import { History } from "@causalog/testing/internal"
import { SyncLaws } from "@causalog/testing/sync"
import { after, before } from "../../../testing/src/sync/revisions.js"
import { Kv, ListenableKeyValueStore } from "../index.js"

const sides: SyncLaws.Sides = {
	hub: (registry) => Memory.layer(registry),
	device: () => {
		const store = ListenableKeyValueStore.memory()
		return { open: (registry) => Kv.layer(registry, { store }) }
	},
	persistent: true,
}

describe("SyncLaws.evolutionAcrossReplicas on a key-value device (EV03)", () => {
	it("a device on n and a memory hub on n + 1 sync both ways, and the device decodes everything after its update", async () => {
		let keptUndecoded = 0
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					device: History.accepted(before, { maxEvents: 8 }).arbitrary,
					hub: History.accepted(after, { maxEvents: 8 }).arbitrary,
				}),
				async (plans) => {
					const covered = await Effect.runPromise(
						SyncLaws.evolutionAcrossReplicas(before, after, sides, plans).pipe(Effect.provide(Logger.layer([])))
					)
					keptUndecoded += covered.keptUndecoded
				}
			),
			{ numRuns: 40 }
		)
		expect(keptUndecoded).toBeGreaterThan(0)
	}, 120_000)
})
