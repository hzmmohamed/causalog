/**
 * The old builders' producer and gap filler on the shared feed: their
 * consumer pulls a batch of the projector's tags into the builder's queue,
 * and the idle advance moves the checkpoint once the queue has drained.
 * Only the classic builders (`RelationalProjector.ts`) use it; the declared
 * lane is a cursor of its own (`Runtime.ts`).
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Duration, Effect, Option, Ref } from "effect"
import * as Arr from "effect/Array"

import { sequenceOf } from "../Position.js"
import type { Sequenced } from "../StoreCapabilities.js"
import type { PersistedStorageError } from "../StoreErrors.js"
import { idleAdvance } from "./Checkpoint.js"
import type { FeedConsumer } from "./Consumer.js"
import type { FeedItem } from "./Feed.js"


export interface QueueProducerOptions<E, R> {
	readonly consumer: FeedConsumer
	/** The cursor to read from (the checkpoint; the free builder re-reads it, as before). */
	readonly from: number
	readonly batchSize: number
	/** Hands one item to the builder's queue, in sequence order. */
	readonly offer: (item: FeedItem) => Effect.Effect<void>
	/** Whether the builder's checkpoint reaches this item once it is handled. */
	readonly awaitsCommit: (item: FeedItem) => boolean
	/** Resolves when the builder's queue is empty (back-pressure: one batch queued at a time). */
	readonly awaitDrained: Effect.Effect<void>
	readonly isDrained: Effect.Effect<boolean>
	readonly checkpoint: Effect.Effect<number>
	/** The idle advance's checkpoint write: the one the gap filler used to make. */
	readonly advance: (seq: number) => Effect.Effect<void, E, R>
	/** The projector's name, for the idle advance's warning about tags the registry does not know. */
	readonly projector: string
	readonly sequenced: Sequenced["Service"]
	/** How often an idle builder checks for an advance. Default 1 s. */
	readonly idleTick?: Duration.Input
}

/**
 * The old builders' producer and gap filler, on the feed: pulls a batch of
 * the projector's tags, queues it, waits for the queue to drain, pulls again.
 * The idle advance replaces the gap filler: once the queue is empty and the
 * checkpoint has reached the last queued item that needs a commit, the
 * checkpoint moves to the read cursor (every event of the tags up to it was
 * queued, and it is at or below the safe frontier). Their apply latency is
 * not sampled (their handlers commit per event, out of the producer's
 * sight); the current-latency gauge is.
 */
export const runQueueProducer = <E, R>(
	options: QueueProducerOptions<E, R>
): Effect.Effect<never, E | PersistedStorageError, R> =>
	Effect.gen(function* () {
		const { consumer } = options
		const readCursor = yield* Ref.make(options.from)
		const lastAwaited = yield* Ref.make(0)
		const idleTick = options.idleTick ?? "1 second"

		const produce = (cursor: number) =>
			Effect.gen(function* () {
				yield* options.awaitDrained
				yield* consumer.wake(cursor)
				const position = yield* consumer.position
				const taken = yield* consumer.take(cursor, position, consumer.limit(options.batchSize))
				const awaited = Arr.filter(taken.items, options.awaitsCommit)
				// Before the offers: the idle advance must not pass an item in flight.
				yield* Option.match(Arr.last(awaited), {
					onNone: () => Effect.void,
					onSome: (last) => Ref.set(lastAwaited, sequenceOf(last)),
				})
				yield* Effect.forEach(taken.items, options.offer, { discard: true })
				yield* Ref.set(readCursor, taken.upTo)
				// Between batches, every other fiber gets a turn (as the declared lanes do).
				yield* Effect.yieldNow
				return taken.upTo
			})

		const advanceWhenIdle = Effect.gen(function* () {
			const drained = yield* options.isDrained
			const checkpoint = yield* options.checkpoint
			const cursor = yield* Ref.get(readCursor)
			if (!drained || checkpoint < (yield* Ref.get(lastAwaited))) return
			// Everything queued is committed: nothing of ours is in flight.
			yield* consumer.committed([], Option.none())
			if (cursor <= checkpoint) return
			yield* consumer.idle(cursor)
			yield* idleAdvance({
				projector: options.projector,
				sequenced: options.sequenced,
				checkpoint,
				to: cursor,
				advance: options.advance,
			})
		}).pipe(Effect.delay(idleTick), Effect.forever)

		const produceForever = (cursor: number): Effect.Effect<never, E | PersistedStorageError, R> =>
			Effect.flatMap(produce(cursor), produceForever)
		return yield* Effect.raceFirst(produceForever(options.from), advanceWhenIdle)
	})
