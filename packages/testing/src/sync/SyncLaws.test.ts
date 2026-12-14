/**
 * The evolution law across replicas (EV03) on a memory hub and a memory device, and on a device store that
 * drops the events it cannot decode (it fails the law).
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Logger } from "effect"
import * as fc from "fast-check"

import { Memory } from "causalog/memory"
import { Hub, SyncInbox } from "../internal/coreSource.js"
import * as History from "../laws/History.js"
import { after, before } from "./revisions.js"
import { evolutionAcrossReplicas } from "./SyncLaws.js"

import type { SealedEventRegistry } from "causalog/store"
import type { ReplicaPlans, Sides } from "./SyncLaws.js"

const plans: fc.Arbitrary<ReplicaPlans> = fc.record({
	device: History.accepted(before, { maxEvents: 8 }).arbitrary,
	hub: History.accepted(after, { maxEvents: 8 }).arbitrary,
})

/** The hub's per-fetch INFO lines, left out. */
const quiet = Effect.provide(Logger.layer([]))

const memory: Sides = {
	hub: (registry) => Memory.layer(registry),
	device: () => ({ open: (registry) => Memory.layer(registry) }),
	persistent: false,
}

/** A memory store whose replication drops every event of a tag its registry does not declare. */
const dropsUnknownTags = (registry: SealedEventRegistry) =>
	Layer.effect(
		SyncInbox,
		Effect.map(Effect.service(SyncInbox), (inbox) =>
			SyncInbox.of({
				...inbox,
				replicateFromRemote: (eventId) =>
					Effect.gen(function* () {
						const event = yield* (yield* Hub).fetchEvent(eventId).pipe(Effect.orDie)
						return event.tag in registry.events
							? yield* inbox.replicateFromRemote(eventId)
							: { _tag: "Fetched" as const, event }
					}),
			})
		)
	).pipe(Layer.provideMerge(Memory.layer(registry)))

describe("SyncLaws.evolutionAcrossReplicas (EV03)", () => {
	it("holds on a memory hub and a memory device", async () => {
		const totals = { pushed: 0, pulled: 0, keptUndecoded: 0, deprecatedAccepted: 0 }
		await fc.assert(
			fc.asyncProperty(plans, async (p) => {
				const covered = await Effect.runPromise(evolutionAcrossReplicas(before, after, memory, p).pipe(quiet))
				for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += covered[key]
			}),
			{ numRuns: 40 }
		)
		// The generated histories reach what the law is about.
		expect(totals.keptUndecoded).toBeGreaterThan(0)
		expect(totals.deprecatedAccepted).toBeGreaterThan(0)
		expect(totals.pushed).toBeGreaterThan(0)
		expect(totals.pulled).toBeGreaterThan(0)
	}, 120_000)

	it("fails on a device store that drops the tags it does not know", async () => {
		const broken: Sides = { ...memory, device: () => ({ open: dropsUnknownTags }) }
		const failures = await fc.sample(
			plans.filter((p) => p.hub.events.some((event) => event.tag === "ReviewWritten")),
			{ numRuns: 5, seed: 7 }
		).reduce(
			async (count, p) =>
				(await count) +
				(await Effect.runPromise(
					evolutionAcrossReplicas(before, after, broken, p).pipe(
						quiet,
						Effect.match({ onFailure: (e) => (e.message.includes("missing") ? 1 : 0), onSuccess: () => 0 })
					)
				)),
			Promise.resolve(0)
		)
		expect(failures).toBe(5)
	}, 60_000)
})
