/**
 * What the conformance suite cannot reach on the unit store, and the cache's size. The suite marks events synced
 * through `SyncQueue`, which a unit has not, so its deletion cases skip there (`UnitStoreConformance.test.ts`):
 * here `Prunable.deleteEvents` runs on `UnitStore.layer` itself. And `cacheCapacity`, which the unit store sets, bounds
 * the SQLite store's event cache, a value below 1 counting as 1.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Layer, Metric, Schema as S, Stream } from "effect"

import { Sqlite } from "@causalog/sqlite"
import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain, Prunable } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { SyncInbox } from "causalog/sync-ports"
import * as Do from "../index.js"
import { DurableObjectStorage } from "../testing.js"

import type { FetchEventResponse } from "causalog/sync-ports"

const notes = Registry.define({
	Notes: {
		ProjectOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})
const kit = Model.kit(notes)

/** A project from the hub, its id its content address. */
const remoteProject = (name: string, ms: number): FetchEventResponse => {
	const occurredAt = DateTime.makeUnsafe(Date.UTC(2027, 0, 1) + ms)
	const payload = { name }
	const id = hashEvent({ tag: "ProjectOpened", payload, occurredAt, backlinks: {} })
	return { id, tag: "ProjectOpened", payload, backlinks: {}, occurredAt, persistedAt: occurredAt } as FetchEventResponse
}

/** A new, empty object's storage, closed when the scope closes. */
const freshStorage = Effect.acquireRelease(
	Effect.sync(() => DurableObjectStorage.make()),
	(storage) => Effect.sync(() => storage.close())
)

const held = Effect.flatMap(EventStore, (store) => Stream.runCollect(store.queryEncoded(kit.Filter.tag("ProjectOpened")))).pipe(
	Effect.map((events) => Array.from(events, (event) => String(event.id)).sort())
)

/** The store's cache misses while reading two events by id in `order` ("a" and "b"), with this cache capacity. */
const missesReading = (cacheCapacity: number | undefined, order: ReadonlyArray<"a" | "b">) =>
	Effect.gen(function* () {
		const storage = yield* freshStorage
		const store = Sqlite.layer(notes, { maxBoundParameters: 100, ...(cacheCapacity === undefined ? {} : { cacheCapacity }) }).pipe(
			Layer.provide(Do.DurableObjectSql.layer({ storage }))
		)
		return yield* Effect.gen(function* () {
			const events = yield* EventStore
			const { all } = yield* events.append(
				DraftEventChain.make(notes)
					.add({ tag: "ProjectOpened", payload: { name: "a" }, backlinks: {} })
					.add({ tag: "ProjectOpened", payload: { name: "b" }, backlinks: {} })
			)
			const ids = { a: String(all[0]), b: String(all[1]) }
			const misses = Metric.counter("causalog_cache_misses_total", { description: "Total cache misses" })
			const before = (yield* Metric.value(misses)).count
			for (const name of order) yield* events.getById(ids[name])
			return (yield* Metric.value(misses)).count - before
		}).pipe(Effect.provide(Layer.fresh(store)))
	}).pipe(Effect.scoped)

describe("the unit store, beyond the conformance suite", () => {
	it.effect("deleteEvents on the unit store deletes a received event, and it reads as gone", () =>
		Effect.gen(function* () {
			const storage = yield* freshStorage
			const result = yield* Effect.gen(function* () {
				const kept = remoteProject("kept", 0)
				const dropped = remoteProject("dropped", 1)
				yield* Effect.flatMap(SyncInbox, (inbox) => inbox.insertReplicatedEvents([kept, dropped]))
				const before = yield* held
				const deleted = yield* Effect.flatMap(Prunable, (prunable) => prunable.deleteEvents([dropped.id]))
				const again = yield* Effect.flatMap(Prunable, (prunable) => prunable.deleteEvents([dropped.id]))
				const after = yield* held
				const read = yield* Effect.exit(Effect.flatMap(EventStore, (store) => store.getById(dropped.id)))
				return { kept: kept.id, dropped: dropped.id, before, deleted, again, after, read }
			}).pipe(Effect.provide(Layer.fresh(Do.UnitStore.layer(notes, { storage }))))
			expect(result.before).toEqual([result.kept, result.dropped].sort())
			expect(result.deleted).toBe(1)
			expect(result.again).toBe(0)
			expect(result.after).toEqual([result.kept])
			expect(Exit.isFailure(result.read)).toBe(true)

			// Built again on the same storage, the deletion holds.
			const reopened = yield* held.pipe(Effect.provide(Layer.fresh(Do.UnitStore.layer(notes, { storage }))))
			expect(reopened).toEqual([result.kept])
		}).pipe(Effect.scoped)
	)

	it.effect("cacheCapacity bounds the store's cache, and a value below 1 counts as 1", () =>
		Effect.gen(function* () {
			// Reading A, B, then A again: the default cache keeps A; a cache of one event has let it go for B.
			expect(yield* missesReading(undefined, ["a", "b", "a"])).toBe(2)
			expect(yield* missesReading(1, ["a", "b", "a"])).toBe(3)
			// Reading A twice: a cache of 0 would miss both times; it holds one event, as a cache of 1 does.
			expect(yield* missesReading(0, ["a", "a"])).toBe(1)
			expect(yield* missesReading(0, ["a", "b", "a"])).toBe(3)
		})
	)
})
