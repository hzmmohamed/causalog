/**
 * The projector's one range read: the stored rows of some tags numbered in
 * `(after, upTo]`, in sequence order, at most `limit` of them, and how far
 * the read is complete. The feed's fills and catch-ups, a step's read and a
 * runtime catching up all read through it.
 *
 * Native where the store has `Sequenced.readRange` (Postgres); elsewhere one
 * fallback over `query`, which stops after `limit` events, with the same
 * completeness rule: every row of the tags in `(after, complete]` is in
 * `items`, where `complete` is `upTo` when the read returned fewer than
 * `limit` rows, else the last row's sequence.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Effect, Option, Ref, Stream } from "effect"
import * as Arr from "effect/Array"
import type { Context } from "effect"

import { EventStoreReader } from "../../causalog/src/EventStore.js"
import type { UndecodableEvent } from "../../causalog/src/EventStore.js"
import { or } from "../../causalog/src/Filter.js"
import { makeLineageEventFilter } from "../../causalog/src/LineageEventFilter.js"
import { ownPositions, sequenceOf, sequenceRange } from "../../causalog/src/Position.js"
import { Sequenced } from "../../causalog/src/StoreCapabilities.js"
import type { RangeItem, RangeRead, RangeReadOptions } from "../../causalog/src/StoreCapabilities.js"
import type { StorageFailure } from "../../causalog/src/StoreErrors.js"

/** The size a fallback read estimates for a row's JSON columns beyond its payload, in bytes. */
const ROW_OVERHEAD_BYTES = 128

const bySequence = (a: RangeItem, b: RangeItem) =>
	sequenceOf(a.item) < sequenceOf(b.item) ? -1 : sequenceOf(a.item) > sequenceOf(b.item) ? 1 : 0

/** A range read is a function of its options. */
export type ReadRange = (options: RangeReadOptions) => Effect.Effect<RangeRead, StorageFailure>

/**
 * The range read of a store: its own `readRange` when it has one, else the
 * bounded fallback over `query`. `tags` absent reads every tag the store's
 * registry knows; a tag it does not know has no rows to read.
 */
export const readRangeOf = (
	store: Context.Service.Shape<typeof EventStoreReader>,
	sequenced: Sequenced["Service"]
): ReadRange =>
	sequenced.readRange ??
	((options) =>
		Effect.gen(function* () {
			const known = store.registry.events as Readonly<Record<string, unknown>>
			const tags = Arr.filter(options.tags ?? Object.keys(known), (tag) => known[tag] !== undefined)
			const limit = Math.max(1, options.limit)
			if (!Arr.isReadonlyArrayNonEmpty(tags) || options.upTo <= options.after)
				return { items: [], complete: Math.max(options.after, options.upTo) }
			const filters = Arr.map(tags, (tag) => makeLineageEventFilter(store.registry, tag, { lineage: {} }))
			const undecodable = yield* Ref.make<ReadonlyArray<UndecodableEvent>>([])
			const stream = yield* ownPositions(
				store.query(or(...filters), {
					...sequenceRange({ after: options.after, upTo: options.upTo }),
					onUndecodable: (u) => Ref.update(undecodable, Arr.append(u)),
				})
			)
			const events = yield* Stream.runCollect(Stream.take(stream, limit))
			const all = Arr.sort(
				[
					...Arr.map(
						Arr.fromIterable(events),
						(e): RangeItem => ({
							item: e,
							storedBytes: JSON.stringify(e.payload ?? null).length + ROW_OVERHEAD_BYTES,
						})
					),
					...Arr.map(yield* Ref.get(undecodable), (u): RangeItem => ({ item: u, storedBytes: ROW_OVERHEAD_BYTES })),
				],
				bySequence
			)
			// At most `limit` rows. The read is cut when the stream stopped at
			// `limit` events, or when markers among the rows passed `limit`: it is
			// then complete up to the last row kept, which is at or below the last
			// event read (a marker reported past it is read again next time).
			// Otherwise every row of `(after, upTo]` was read.
			const items = Arr.take(all, limit)
			const cut = events.length >= limit || items.length < all.length
			return {
				items,
				complete: cut
					? Option.match(Arr.last(items), { onNone: () => options.after, onSome: (r) => sequenceOf(r.item) })
					: options.upTo,
			}
		}))

/** {@link readRangeOf} of the store in context. */
export const readRange = (
	options: RangeReadOptions
): Effect.Effect<RangeRead, StorageFailure, EventStoreReader | Sequenced> =>
	Effect.flatMap(Effect.all([EventStoreReader, Sequenced]), ([store, sequenced]) =>
		readRangeOf(store, sequenced)(options)
	)
