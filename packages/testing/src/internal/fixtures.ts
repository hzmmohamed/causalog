/**
 * Small fixtures the suite shares, owned here: copies of the core's test helpers
 * (`packages/causalog/src/test/pendingEvents.ts`, `storedForm.ts`, and `stored` from
 * `registryEvolutionFixtures.ts`), written against the core's entries.
 */
import { DateTime, Effect, Option, Stream } from "effect"
import { EventStoreReader, makeLineageEventFilter } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { toWireEventId } from "causalog/internal"
import type { EventId } from "causalog"
import type { EncodedEventNode } from "causalog/store/authoring"

import { SyncQueue } from "./syncPorts.js"

/** The ids of the events a store's sync queue still has to send, sorted. */
export const pendingIds = Effect.map(
	Effect.flatMap(SyncQueue, (queue) =>
		Effect.map(queue.getPendingChains("test-device"), (chains) => chains.flatMap((chain) => chain.events))
	),
	(events) => events.map((e) => String(e.id)).sort()
)

const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z")

/** An event as an older build stored it: its id hashed from its tag, payload and backlinks at a fixed time. */
export const stored = (tag: string, payload: unknown, backlinks: Record<string, EventId>) => {
	const id = toWireEventId(hashEvent({ tag, payload, occurredAt: at, backlinks }))
	return { id, tag, payload, backlinks, occurredAt: at, persistedAt: at }
}

/**
 * The stored form of the event `id` (its payload and backlinks exactly as stored, the bytes its id was
 * hashed from): it reads the event for its tag, then by tag and id without decoding.
 */
export const storedFormOf = (id: string): Effect.Effect<EncodedEventNode, unknown, EventStoreReader> =>
	Effect.gen(function* () {
		const store = yield* EventStoreReader
		const event = yield* store.getById(id)
		const stream = yield* store.query(
			makeLineageEventFilter(store.registry, event.tag, { lineage: {}, ids: [event.id] }),
			{ decode: false }
		)
		return Option.getOrThrow(yield* Stream.runHead(stream))
	})
