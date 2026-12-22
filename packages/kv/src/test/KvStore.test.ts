import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Exit, Layer, Schema as S, Stream } from "effect"

import * as Store from "causalog/store"
import { EventStore, Filter, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { DraftEventChain, makeLineageEventFilter, Prunable, Sequenced } from "causalog/store"
import type { RetentionOptions, SealedEventRegistry } from "causalog/store"
import type { EventIdBrand } from "causalog"
import { everyCapability, libraryRegistry, runConformance, runDifferential } from "@causalog/testing/store"
import type { CapabilitiesOf } from "@causalog/testing/store"
import type { SyncInbox, SyncQueue, SyncStatus } from "causalog/sync-ports"

import { Kv, ListenableKeyValueStore, withStoreCallLabel } from "../index.js"
import type { KvStoreMetric } from "../index.js"
import { Verify } from "@causalog/testing"
import type { Report } from "@causalog/testing/internal"
import { Library } from "../../../testing/src/test/libraryModel.js"

/** A fresh memory backing per layer build. */
const kvTestLayer = (registry: SealedEventRegistry, options?: RetentionOptions) =>
	Kv.layer(registry, { store: ListenableKeyValueStore.memory(), ...options })

const kvCapabilities: CapabilitiesOf<Sequenced | Prunable | SyncQueue | SyncInbox | SyncStatus> = everyCapability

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
			store.set("causalog:meta:layout", "6")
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

// The instance id lives in the layout meta key (`meta:instance`); a restore
// is a new instance (`docs/architecture/operations.md` §1), so every position
// and context issued before it is foreign to the restored store (T27d).
describe("key-value store: instance id", () => {
	/** The backing's every key, copied into a fresh memory backing: a snapshot restored. */
	const restore = (from: ListenableKeyValueStore, newInstance: boolean) => {
		const to = ListenableKeyValueStore.memory()
		for (const key of from.keys("")) to.set(key, from.get(key)!)
		if (newInstance) to.set("causalog:meta:instance", "restored-0123456789abcdef")
		return to
	}
	const append = (name: string) =>
		Effect.flatMap(EventStore, (store) =>
			store.append(DraftEventChain.create(registry).add({ tag: "Thing", payload: { name }, backlinks: {} }))
		)

	const before = (store: ListenableKeyValueStore) =>
		Effect.gen(function* () {
			const events = yield* EventStore
			const appended = yield* events.append(
				DraftEventChain.create(registry).add("thing", { tag: "Thing", payload: { name: "before" }, backlinks: {} })
			)
			const filters = { things }
			const context = yield* events.captureContext(filters)
			return { appended, context }
		}).pipe(Effect.provide(Kv.layer(registry, { store })))

	it.effect("a restore under a new instance id refuses the positions and contexts issued before it", () =>
		Effect.gen(function* () {
			const original = ListenableKeyValueStore.memory()
			const issued = yield* before(original)
			const restored = restore(original, true)

			yield* Effect.gen(function* () {
				const events = yield* EventStore
				const read = yield* events.query(things, { upTo: issued.appended.position }).pipe(Effect.flip)
				expect(read._tag).toBe("PositionFromAnotherInstance")
				const count = yield* events.count(things, { upTo: issued.appended.position }).pipe(Effect.flip)
				expect(count._tag).toBe("PositionFromAnotherInstance")
				yield* append("after")
				const stale = yield* events
					.append(
						DraftEventChain.create(registry).add({
							tag: "Thing",
							payload: { name: "against the old context" },
							backlinks: {},
						}),
						{ validatedAgainst: issued.context }
					)
					.pipe(Effect.flip)
				expect(stale._tag).toBe("PositionFromAnotherInstance")
				// A fresh position reads every event, the restored ones included.
				const filters = { things }
				const now = yield* events.captureContext(filters)
				const names = Array.from(yield* Stream.runCollect(yield* events.query(things, { upTo: now.at }))).map(
					(e) => e.payload.name
				)
				expect(names).toEqual(["before", "after"])
			}).pipe(Effect.provide(Kv.layer(registry, { store: restored })))
		})
	)

	it.effect("the same backing reopened keeps its instance id: its positions and contexts still hold", () =>
		Effect.gen(function* () {
			const store = ListenableKeyValueStore.memory()
			const issued = yield* before(store)
			const instance = store.get("causalog:meta:instance")
			expect(instance).toMatch(/^[0-9a-f]{32}$/)

			yield* Effect.gen(function* () {
				const events = yield* EventStore
				expect(yield* events.count(things, { upTo: issued.appended.position })).toBe(1)
				// Nothing matched since the context: the append goes through.
				yield* events.append(
					DraftEventChain.create(registry).add({ tag: "Part", payload: { name: "x" }, backlinks: { thing: issued.appended.ids.thing } }),
					{ validatedAgainst: issued.context }
				)
				// A match since the context: the append conflicts.
				yield* append("later")
				const conflict = yield* events
					.append(DraftEventChain.create(registry).add({ tag: "Thing", payload: { name: "late" }, backlinks: {} }), {
						validatedAgainst: issued.context,
					})
					.pipe(Effect.flip)
				expect(conflict._tag).toBe("OptimisticLockError")
			}).pipe(Effect.provide(Kv.layer(registry, { store })))
			expect(store.get("causalog:meta:instance")).toBe(instance)
		})
	)

	it.effect("two fresh backings mint different instance ids", () =>
		Effect.gen(function* () {
			const a = ListenableKeyValueStore.memory()
			const issued = yield* before(a)
			const b = ListenableKeyValueStore.memory()
			yield* Layer.build(Kv.layer(registry, { store: b })).pipe(Effect.scoped)
			expect(b.get("causalog:meta:instance")).not.toBe(a.get("causalog:meta:instance"))
			const read = yield* Effect.flatMap(EventStore, (events) =>
				Effect.flip(events.count(things, { upTo: issued.appended.position }))
			).pipe(Effect.provide(Kv.layer(registry, { store: b })))
			expect(read._tag).toBe("PositionFromAnotherInstance")
		})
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
	 * Appends the three events, marks them synced in the backing at hub
	 * sequence 1 with the hub's backup-safe watermark at 1 (as a sync that
	 * recorded its outcome leaves them: below the watermark, so deletable)
	 * unless `synced` is false, reopens the store and runs `f`.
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
					store.set(key.replace("causalog:event:", "causalog:synced:"), JSON.stringify({ hubSeq: 1 }))
				}
				store.set(
					"causalog:meta:backupWatermark",
					JSON.stringify({ hubInstance: "hub-1", backupSafe: '{"v":1,"kind":"seq","seq":1}', seq: 1 })
				)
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
					// The second event record's deletion fails (a sync mark's deletion is not counted).
					if (key.includes("event:")) deletes += 1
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

// ============================================================================
// #229: export and import across stores (operations.md §1)
// ============================================================================

/** A member, a book, the member's loan of it and its return: four events, each loan and return backlinking. */
const returnedLoan = (i: number) =>
	DraftEventChain.create(libraryRegistry)
		.add("member", { tag: "MemberRegistered", payload: { name: `Member ${i}` }, backlinks: {} })
		.add("book", { tag: "BookAdded", payload: { title: `Title ${i}`, isbn: `isbn-${i}` }, backlinks: {} })
		.add("loan", (ctx) => ({
			tag: "BookLoaned",
			payload: {},
			backlinks: { book: ctx.refs.book, member: ctx.refs.member },
		}))
		.add("return", (ctx) => ({ tag: "BookReturned", payload: {}, backlinks: { loan: ctx.refs.loan } }))

/** The library fixture's history of 40 events: ten chains of four. */
const libraryHistory = Effect.flatMap(EventStore, (store) =>
	Effect.forEach(Array.from({ length: 10 }, (_, i) => i), (i) => store.append(returnedLoan(i)), { discard: true })
)

const everyLibraryTag = Filter.tag(libraryRegistry, Object.keys(libraryRegistry.events) as never)

const canonicalJson = (value: unknown): string =>
	JSON.stringify(value, (_, v: unknown) =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: v
	)

/** Every event the store holds, in its read's (position) order: id, tag, stored payload and parents. */
const readLibrary = Effect.gen(function* () {
	const store = yield* EventStore
	const nodes = yield* Effect.flatMap(store.query(everyLibraryTag, { decode: false }), Stream.runCollect)
	return Array.from(nodes, (node) => ({
		id: String(node.id),
		tag: node.tag,
		payload: canonicalJson(node.encodedPayload),
		parents: canonicalJson(node.parents),
	}))
})

const countLibrary = Effect.flatMap(EventStore, (store) => store.count(everyLibraryTag))

/** A destination the test collects: each segment's text by its key; and a source over what it collected. */
const collectedSegments = () => {
	const segments = new Map<string, string>()
	return {
		to: { write: (key: string, text: string) => Effect.sync(() => void segments.set(key, text)) },
		from: {
			keys: Effect.sync(() => [...segments.keys()]),
			read: (key: string) => Effect.sync(() => segments.get(key) ?? ""),
		},
	}
}

/** A fresh memory store of the library, built in the test's scope. */
const libraryMemoryStore = Layer.build(Layer.fresh(Memory.layer(libraryRegistry)))

describe("#229: export and import between the memory store and the key-value store", () => {
	it.effect(
		"#229: KV: a memory export imports into the key-value store, and its export imports back into memory",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const memory = yield* libraryMemoryStore
					yield* Effect.provide(libraryHistory, memory)
					const expected = yield* Effect.provide(readLibrary, memory)
					expect(expected).toHaveLength(40)

					// Memory to the key-value store.
					const first = collectedSegments()
					const exportMemory: Effect.Effect<unknown, unknown> = Store.Export.run(memory, { to: first.to })
					yield* exportMemory
					const store = yield* Layer.build(Layer.fresh(kvTestLayer(libraryRegistry)))
					const importStore: Effect.Effect<unknown, unknown> = Store.Import.run(store, { from: first.from })
					yield* importStore
					expect(yield* Effect.provide(readLibrary, store)).toEqual(expected)
					expect(yield* Effect.provide(countLibrary, store)).toBe(40)

					// The key-value store's own export back into a fresh memory store.
					const second = collectedSegments()
					const exportStore: Effect.Effect<unknown, unknown> = Store.Export.run(store, { to: second.to })
					yield* exportStore
					const back = yield* libraryMemoryStore
					const importBack: Effect.Effect<unknown, unknown> = Store.Import.run(back, { from: second.from })
					yield* importBack
					expect(yield* Effect.provide(readLibrary, back)).toEqual(expected)
					expect(yield* Effect.provide(countLibrary, back)).toBe(40)
				})
			)
	)
})

// ============================================================================
// #241: the "any of" lineage leaf (A08): the or of its traces-to leaves
// ============================================================================

const depotRegistry = Registry.define({
	Test: {
		Depot: { payload: { name: S.String }, oneFactPer: ["name"] },
		Case: { payload: { name: S.String }, backlinks: { depot: "Depot" }, oneFactPer: ["name"] },
	},
})

/** `depots` depots, each with two cases under it: the depots' ids, and each depot's cases' ids. */
const seedDepots = (depots: number) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const seeded: Array<{ readonly depot: string; readonly cases: ReadonlyArray<string> }> = []
		for (let d = 1; d <= depots; d++) {
			const { ids } = yield* store.append(
				DraftEventChain.create(depotRegistry)
					.add("depot", { tag: "Depot", payload: { name: `depot ${d}` }, backlinks: {} })
					.add("a", (ctx) => ({ tag: "Case", payload: { name: `case ${d}a` }, backlinks: { depot: ctx.refs.depot } }))
					.add("b", (ctx) => ({ tag: "Case", payload: { name: `case ${d}b` }, backlinks: { depot: ctx.refs.depot } }))
			)
			seeded.push({ depot: String(ids.depot), cases: [String(ids.a), String(ids.b)] })
		}
		return seeded
	})

/** The ids a filter selects on the store, sorted. */
const selectedIds = (filter: Parameters<EventStore["Service"]["query"]>[0]) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.map(Effect.flatMap(store.query(filter), Stream.runCollect), (nodes) =>
			Array.from(nodes, (node) => String(node.id)).sort()
		)
	)

describe("#241: the traces-to-any leaf on the key-value store", () => {
	it.effect("#241: KV: a traces-to-any leaf selects what the or of its traces-to leaves selects", () =>
		Effect.gen(function* () {
			const cases = Filter.tag(depotRegistry, "Case")
			// Three depots, any of the first two; five depots, any of the second, fourth and fifth.
			for (const [depots, picked] of [
				[3, [0, 1]],
				[5, [1, 3, 4]],
			] as const) {
				yield* Effect.gen(function* () {
					const store = yield* EventStore
					const seeded = yield* seedDepots(depots)
					const ids = picked.map((i) => seeded[i]!.depot as EventIdBrand<"Depot">)
					const expected = picked.flatMap((i) => seeded[i]!.cases).sort()
					const others = seeded.filter((_, i) => !(picked as ReadonlyArray<number>).includes(i)).flatMap((d) => d.cases)
					const anyOf = cases.tracesToAny(ids, { via: "depot" })
					const rewrite = Filter.or(...ids.map((id) => cases.tracesTo(id, { via: "depot" })))

					const selected = yield* selectedIds(anyOf)
					expect({ depots, picked, selected }).toEqual({ depots, picked, selected: expected })
					expect(selected.filter((id) => others.includes(id))).toEqual([])
					expect(yield* store.count(anyOf)).toBe(expected.length)
					// The same as its rewrite as an or, one traces-to leaf per id.
					expect(selected).toEqual(yield* selectedIds(rewrite))
					expect(yield* store.count(anyOf)).toBe(yield* store.count(rewrite))
				}).pipe(Effect.provide(kvTestLayer(depotRegistry)))
			}
		})
	)
})

// ============================================================================
// #372 (API G9a): Verify.stores on this store's layerTest
// ============================================================================

/** Until #372 builds Verify.stores, the call is `any`: typed here, so the test's requirements stay `never`. */
const runStores = (effect: Effect.Effect<{ readonly summary: Report.Summary }, unknown>) => effect

describe("Verify.stores (#372)", () => {
	it.effect.fails(
		"#372: KV: Verify.stores runs the store laws on Kv.layerTest",
		() =>
			Effect.gen(function* () {
				// @ts-expect-error #372: not built yet
				const passed = yield* runStores(Verify.stores(Library, [Kv.layerTest], { histories: 4, maxEvents: 6 }))
				expect(passed.summary.passed).toBe(true)
				expect(passed.summary.lines.filter((line) => line.section === "Checked" && line.detail.includes("idempotence"))).toHaveLength(1)
			}),
		60_000
	)
})
