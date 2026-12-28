import { Effect, Option, Stream } from "effect"

import { EventStoreReader } from "../EventStore.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import type { EncodedEventNode } from "../EventStore.js"

/**
 * The stored form of the event `id` (its payload and backlinks exactly as
 * stored, the bytes its id was hashed from): a read event is plain decoded
 * data, so this reads it for its tag, then by tag and id without decoding.
 */
export const storedFormOf = (id: string): Effect.Effect<EncodedEventNode, unknown, EventStoreReader> =>
	Effect.gen(function* () {
		const store = yield* EventStoreReader
		const event = yield* store.getById(id)
		const stream = store.queryEncoded(
			makeLineageEventFilter(store.registry, event.tag, { lineage: {}, ids: [event.id] })
		)
		return Option.getOrThrow(yield* Stream.runHead(stream))
	})
