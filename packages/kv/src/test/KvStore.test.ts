import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Exit, Layer, Schema as S, Stream } from "effect"

import { EventStore, Registry } from "causalog"
import { DraftEventChain, makeLineageEventFilter, Prunable, Sequenced } from "causalog/store"
import type { RetentionOptions, SealedEventRegistry } from "causalog/store"
import { runConformance, runDifferential } from "@causalog/testing"
import type { CapabilitiesOf } from "@causalog/testing"
import type { SyncInbox } from "causalog/internal"

import { Kv, ListenableKeyValueStore, withStoreCallLabel } from "../index.js"
import type { KvStoreMetric } from "../index.js"

/** A fresh memory backing per layer build. */
const kvTestLayer = (registry: SealedEventRegistry, options?: RetentionOptions) =>
	Kv.layer(registry, { store: ListenableKeyValueStore.memory(), ...options })

const kvCapabilities: CapabilitiesOf<Sequenced | Prunable | SyncInbox> = {
	sequenced: true,
	prunable: true,
	syncQueue: false,
	syncInbox: true,
	syncStatus: false,
}

runConformance(
	"key-value store",
	kvTestLayer,
	kvCapabilities,
	// The key-value store's divergences from the contract (`docs/architecture/module-analysis.md` §2): none.
	[],
	(registry) => kvTestLayer(registry),
	{
		// One memory backing, opened under each registry in turn.
		reopen: () => {
			const store = ListenableKeyValueStore.memory()
			return (registry) => Kv.layer(registry, { store })
		},
	}
)

describe("key-value store: differential", () => {
	runDifferential("key-value store", (registry) => kvTestLayer(registry))
})

const registry = Registry.define({
	Test: {
		Thing: { payload: { name: S.String }, oneFactPer: ["name"] },
		Part: { payload: { name: S.String }, backlinks: { thing: "Thing" }, oneFactPer: ["name"] },
	},
})

const things = makeLineageEventFilter(registry, "Thing")
const parts = makeLineageEventFilter(registry, "Part")

/** A chain of three events, each after the one before: a thing and two parts of it. */
const threeEvents = () =>
	DraftEventChain.create(registry)
		.add("thing", { tag: "Thing", payload: { name: "a" }, backlinks: {} })
		.add("p1", (ctx) => ({ tag: "Part", payload: { name: "p1" }, backlinks: { thing: ctx.refs.thing } }))
		.add("p2", (ctx) => ({ tag: "Part", payload: { name: "p2" }, backlinks: { thing: ctx.refs.thing } }))

/**
 * A memory backing whose third write of an event fails: with `setMany`, the
 * call that would make it writes nothing; without, the single `set` throws
 * after two events are written.
 */
const failingOnThirdEvent = (withSetMany: boolean) => {
	const inner = ListenableKeyValueStore.memory()
	let eventWrites = 0
	const count = (key: string) => {
		if (!key.includes("event:")) return
		eventWrites += 1
		if (eventWrites === 3) throw new Error("disk full")
	}
	const store: ListenableKeyValueStore = {
		...inner,
		set: (key, value) => {
			count(key)
			inner.set(key, value)
		},
		...(withSetMany
			? {
					setMany: (entries) => {
						entries.forEach(([key]) => count(key))
						inner.setMany!(entries)
					},
				}
			: { setMany: undefined }),
	}
	return { store, inner }
}

const eventKeysOf = (store: ListenableKeyValueStore) => store.keys("causalog:event:")

describe("key-value store: atomic chains", () => {
	it.effect("a chain whose third write fails leaves nothing written, with setMany", () =>
		Effect.gen(function* () {
			const { store, inner } = failingOnThirdEvent(true)
			const exit = yield* Effect.gen(function* () {
				const events = yield* EventStore
				return yield* events.append(threeEvents())
			}).pipe(Effect.provide(Kv.layer(registry, { store })), Effect.exit)
			expect(Exit.isFailure(exit)).toBe(true)
			expect(eventKeysOf(inner)).toEqual([])

			// Reopened over the same backing: nothing held.
			const reopened = yield* Effect.gen(function* () {
				const events = yield* EventStore
				const sequenced = yield* Sequenced
				return { count: yield* events.count(things), head: yield* sequenced.head.current }
			}).pipe(Effect.provide(Kv.layer(registry, { store: inner })))
			expect(reopened).toEqual({ count: 0, head: 0 })
		})
	)

	it.effect("a chain whose third write fails leaves a valid prefix, without setMany", () =>
		Effect.gen(function* () {
			const { store, inner } = failingOnThirdEvent(false)
			const during = yield* Effect.gen(function* () {
				const events = yield* EventStore
				const exit = yield* Effect.exit(events.append(threeEvents()))
				return {
					failed: Exit.isFailure(exit),
					things: yield* events.count(things),
					parts: yield* events.count(parts),
				}
			}).pipe(Effect.provide(Kv.layer(registry, { store })))
			// The thing and its first part: every written event's parent is written.
			expect(during).toEqual({ failed: true, things: 1, parts: 1 })
			expect(eventKeysOf(inner)).toHaveLength(2)

			const reopened = yield* Effect.gen(function* () {
				const events = yield* EventStore
				const sequenced = yield* Sequenced
				const before = yield* sequenced.head.current
				// A retry writes the rest, and numbers it after the prefix.
				const retried = yield* events.append(threeEvents())
				return {
					before,
					appended: retried.appended.length,
					parts: yield* events.count(parts),
					head: yield* sequenced.head.current,
				}
			}).pipe(Effect.provide(Kv.layer(registry, { store: inner })))
			expect(reopened).toEqual({ before: 2, appended: 1, parts: 2, head: 3 })
		})
	)
})

describe("key-value store: layout and reopening", () => {
	it.effect("a reopened store holds what was written, at the same positions", () =>
		Effect.gen(function* () {
			const store = ListenableKeyValueStore.memory()
			const first = yield* Effect.gen(function* () {
				const events = yield* EventStore
				return yield* events.append(threeEvents())
			}).pipe(Effect.provide(Kv.layer(registry, { store })))
			const read = yield* Effect.gen(function* () {
				const events = yield* EventStore
				const all = yield* Stream.runCollect(yield* events.query(parts))
				const count = yield* events.count(parts, { upTo: first.position })
				return { names: all.map((e) => e.payload.name), count }
			}).pipe(Effect.provide(Kv.layer(registry, { store })))
			expect(read).toEqual({ names: ["p1", "p2"], count: 2 })
		})
	)

	it.effect("a deleted event's number is not reused after reopening", () =>
		Effect.gen(function* () {
			const store = ListenableKeyValueStore.memory()
			yield* Effect.gen(function* () {
				const events = yield* EventStore
				const prunable = yield* Prunable
				const { all } = yield* events.append(threeEvents())
				// Authored here and never synced: local-only tags may go.
				return yield* prunable.deleteEvents([all[2]!])
			}).pipe(
				Effect.provide(Kv.layer(registry, { store, localOnlyTags: ["Part"] }))
			)
			const head = yield* Effect.gen(function* () {
				const sequenced = yield* Sequenced
				return yield* sequenced.head.current
			}).pipe(Effect.provide(Kv.layer(registry, { store })))
			expect(head).toBe(3)
		})
	)

	it.effect("a backing at a newer layout is refused", () =>
		Effect.gen(function* () {
			const store = ListenableKeyValueStore.memory()
			store.set("causalog:meta:layout", "2")
			const exit = yield* Effect.exit(Layer.build(Kv.layer(registry, { store })).pipe(Effect.scoped))
			expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("StoreLayoutTooNew")
		})
	)

	it.effect("two stores over one backing: the second hears the first's appends", () =>
		Effect.gen(function* () {
			const store = ListenableKeyValueStore.memory()
			const reader = yield* Layer.build(Kv.layer(registry, { store, prefix: "shared:" }))
			const writer = yield* Layer.build(Kv.layer(registry, { store, prefix: "shared:" }))
			const readStore = Context.get(reader, EventStore)
			const writeStore = Context.get(writer, EventStore)
			yield* writeStore.append(threeEvents())
			expect(yield* readStore.count(parts)).toBe(2)
			expect(store.keys("causalog:")).toEqual([])
		}).pipe(Effect.scoped)
	)
})

describe("key-value store: metrics", () => {
	it.effect("reports a measured call, labelled", () =>
		Effect.gen(function* () {
			const metrics: Array<KvStoreMetric> = []
			yield* Effect.gen(function* () {
				const events = yield* EventStore
				yield* events.append(threeEvents())
				yield* events.count(parts).pipe(withStoreCallLabel("parts"))
			}).pipe(
				Effect.provide(
					Kv.layer(registry, { store: ListenableKeyValueStore.memory(), onMetric: (m) => metrics.push(m) })
				)
			)
			expect(metrics.map((m) => m.op)).toEqual(["INDEX_BUILD", "PUBLISH", "APPEND", "QUERY_COUNT"])
			expect(metrics.at(-1)).toMatchObject({ op: "QUERY_COUNT", label: "parts", scanned: 2, hits: 2 })
		})
	)
})

describe("key-value store: deleteEvents", () => {
	/**
	 * Appends the three events, marks them synced in the backing (as a sync
	 * that recorded its outcome leaves them; the sync queue is not this store's
	 * yet) unless `synced` is false, reopens the store and runs `f`.
	 */
	const withThree = <A, E>(
		store: ListenableKeyValueStore,
		f: (ids: ReadonlyArray<string>, prunable: Prunable["Service"]) => Effect.Effect<A, E, EventStore>,
		synced = true
	) =>
		Effect.gen(function* () {
			const { all } = yield* Effect.flatMap(EventStore, (events) => events.append(threeEvents())).pipe(
				Effect.provide(Kv.layer(registry, { store }))
			)
			if (synced) {
				for (const key of eventKeysOf(store)) {
					store.set(key, JSON.stringify({ ...JSON.parse(store.get(key)!), synced: true }))
				}
			}
			return yield* Effect.flatMap(Prunable, (prunable) => f(all, prunable)).pipe(
				Effect.provide(Kv.layer(registry, { store }))
			)
		})

	it.effect("refuses an event with a stored descendant, and deletes it with its descendants", () =>
		Effect.gen(function* () {
			const store = ListenableKeyValueStore.memory()
			const result = yield* withThree(store, (ids, prunable) =>
				Effect.gen(function* () {
					const refused = yield* Effect.flip(prunable.deleteEvents([ids[0]!]))
					const deleted = yield* prunable.deleteEvents(ids)
					return { refused: refused._tag, deleted }
				})
			)
			expect(result).toEqual({ refused: "EventDeletionRefused", deleted: 3 })
			expect(eventKeysOf(store)).toEqual([])
		})
	)

	it.effect("refuses a pending event and deletes nothing", () =>
		Effect.gen(function* () {
			const store = ListenableKeyValueStore.memory()
			const refused = yield* withThree(store, (ids, prunable) => Effect.flip(prunable.deleteEvents([ids[2]!])), false)
			expect(refused).toMatchObject({ _tag: "EventDeletionRefused", refused: [{ reason: "PENDING" }] })
			expect(eventKeysOf(store)).toHaveLength(3)
		})
	)

	it.effect("a deletion that fails midway leaves no event without its parent", () =>
		Effect.gen(function* () {
			const inner = ListenableKeyValueStore.memory()
			let deletes = 0
			const store: ListenableKeyValueStore = {
				...inner,
				delete: (key) => {
					deletes += 1
					if (deletes === 2) throw new Error("disk gone")
					return inner.delete(key)
				},
			}
			const result = yield* withThree(store, (ids, prunable) =>
				Effect.gen(function* () {
					const exit = yield* Effect.exit(prunable.deleteEvents(ids))
					const events = yield* EventStore
					return { failed: Exit.isFailure(exit), things: yield* events.count(things), parts: yield* events.count(parts) }
				})
			)
			// Descendants first: one part went, the thing and the other part stay.
			expect(result).toEqual({ failed: true, things: 1, parts: 1 })
			expect(eventKeysOf(inner)).toHaveLength(2)
		})
	)
})
