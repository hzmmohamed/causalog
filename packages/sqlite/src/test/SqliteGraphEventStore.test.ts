import { sequenceOf } from "../../../causalog/src/Position.js"
import { Sequenced, Prunable } from "../../../causalog/src/StoreCapabilities.js"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Cause, Effect, Exit, Layer, Schema as S, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { StoredPayloadUndecodable } from "../../../causalog/src/StoreErrors.js"
import { make } from "../Store.js"
import { Sqlite } from "../index.js"
import { Verify } from "@causalog/testing"
import type { Report } from "@causalog/testing/internal"
import { Library } from "../../../testing/src/test/libraryModel.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { everyCapability, libraryRegistry, runConformance, runDifferential } from "@causalog/testing/store"
import * as Store from "../../../causalog/src/store.js"
import * as Filter from "../../../causalog/src/Filter.js"
import { Memory } from "../../../causalog/src/memory.js"
import { stored } from "../../../causalog/src/test/registryEvolutionFixtures.js"
import { SyncInbox, SyncQueue } from "../../../causalog/src/SyncPorts.js"
import { pendingEvents } from "../../../causalog/src/test/pendingEvents.js"

import type { SealedEventRegistry } from "../../../causalog/src/EventRegistry.js"
import type { RetentionOptions } from "../../../causalog/src/Retention.js"

/**
 * A fresh in-memory SQLite store per layer build. `SqliteClient.layer` can fail
 * with ConfigError, which is why the contract helpers accept a failable layer.
 */
const sqliteTestLayer = (registry: SealedEventRegistry, options?: RetentionOptions) =>
	Sqlite.layer(registry, options).pipe(
		Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
	)

/** One SQLite file per call, opened under each registry in turn. */
const sqliteReopen = () => {
	const filename = join(mkdtempSync(join(tmpdir(), "causalog-reopen-")), "events.db")
	return (registry: SealedEventRegistry) =>
		Sqlite.layer(registry).pipe(Layer.provide(SqliteClient.layer({ filename })))
}

/** The reader and writer views of the store layer: one instance. */
const sqliteViews = (registry: SealedEventRegistry) => sqliteTestLayer(registry)

const registry = Registry.define({
	Test: {
		Thing: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})

describe("SQLite store", () => {
	it.effect("appends and counts", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* store.append(
				DraftEventChain.create(registry).add("t", {
					tag: "Thing",
					payload: { name: "a" },
					backlinks: {},
				})
			)
			expect(yield* store.count(makeLineageEventFilter(registry, "Thing"))).toBe(1)
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)

	it.effect("a lookup that failed is retried, not cached (B11)", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const inbox = yield* SyncInbox
			const later = stored("Thing", { name: "later" }, {})
			expect(
				yield* store.getById(later.id).pipe(
					Effect.flip,
					Effect.map((e) => e._tag)
				)
			).toBe("EventNotFoundError")
			yield* inbox.insertReplicatedEvent(later)
			expect(String((yield* store.getById(later.id)).id)).toBe(String(later.id))
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)

	it.effect("ids are bound, never spliced into SQL (B22)", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const queue = yield* SyncQueue
			const prunable = yield* Prunable
			const { all: ids } = yield* store.append(
				DraftEventChain.create(registry).add("t", {
					tag: "Thing",
					payload: { name: "a" },
					backlinks: {},
				})
			)
			// Spliced, this id would read `id IN ('x') OR 1=1 --')` and mark every event.
			yield* queue.recordSyncOutcome(["x') OR 1=1 --"], { _tag: "Synced" })
			expect((yield* pendingEvents).map((e) => String(e.id)).sort()).toEqual(
				ids.map(String).sort()
			)
			expect(yield* prunable.deleteEvents(["x') OR 1=1 --"])).toBe(0)
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)

	it.effect("a long chain is inserted in chunks under the bound-parameter limit", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const sequenced = yield* Sequenced
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 25 generated node names
			let chain: any = DraftEventChain.create(registry)
			for (let i = 0; i < 25; i++)
				chain = chain.add(`t${i}`, { tag: "Thing", payload: { name: `n${i}` }, backlinks: {} })
			const result = yield* (store.append(chain) as Effect.Effect<
				{ readonly appended: ReadonlyArray<string> },
				unknown
			>)
			expect(result.appended).toHaveLength(25)
			expect(yield* sequenced.head.current).toBe(25)
			const numbers = Array.from(
				yield* store
					.query(makeLineageEventFilter(registry, "Thing"), { decode: false })
					.pipe(Effect.flatMap(Stream.runCollect))
			).map((e) => sequenceOf(e))
			expect(numbers).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
		}).pipe(
			Effect.provide(
				Sqlite.layer(registry, { maxBoundParameters: 100 }).pipe(
					Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
				)
			)
		)
	)

	it.effect("two tables in one database each get their own indexes (B6)", () =>
		Effect.gen(function* () {
			yield* make(registry, { tableName: "first" })
			yield* make(registry, { tableName: "second" })
			const sql = yield* SqlClient.SqlClient
			const indexes = yield* sql<{ name: string; tbl_name: string }>`
				SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name LIKE '%idx_%' ORDER BY name
			`
			const of = (table: string) =>
				indexes.filter((i) => i.tbl_name === table).map((i) => i.name)
			expect(of("first")).toEqual([
				"first_idx_is_replicated",
				"first_idx_is_synced",
				"first_idx_sequence",
				"first_idx_synced_at",
				"first_idx_tag",
			])
			expect(of("second")).toEqual([
				"second_idx_is_replicated",
				"second_idx_is_synced",
				"second_idx_sequence",
				"second_idx_synced_at",
				"second_idx_tag",
			])
		}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
	)

	// A row of a tag this build's registry does not know (written by another
	// build) is never selected by a read of known tags; read by id, it dies
	// named, as UNKNOWN_TAG (B20).
	it.effect("a row of an unknown tag: reads of known tags skip it; getById dies named (B20)", () =>
		Effect.gen(function* () {
			const withGone = {
				events: {
					...registry.events,
					...Registry.define({ Test: { Gone: { payload: {}, oneFactPer: [] } } }).events,
				},
			}
			const writer = yield* make(withGone)
			const { all: ids } = yield* writer.append(
				DraftEventChain.create(withGone).add("g", { tag: "Gone", payload: {}, backlinks: {} })
			)
			yield* writer.append(
				DraftEventChain.create(registry).add("t", {
					tag: "Thing",
					payload: { name: "kept" },
					backlinks: {},
				})
			)
			const reader = yield* make(registry)
			const things = yield* reader
				.query(makeLineageEventFilter(registry, "Thing"))
				.pipe(Effect.flatMap(Stream.runCollect))
			const gone = yield* reader.getById(String(ids[0])).pipe(Effect.exit)
			const defect = Exit.isFailure(gone) ? Cause.squash(gone.cause) : undefined
			expect({
				things: Array.from(things).map((e) => e.payload),
				defect:
					defect instanceof StoredPayloadUndecodable
						? [defect.tag, defect.detail.split(" ")[0]]
						: String(defect),
			}).toEqual({ things: [{ name: "kept" }], defect: ["Gone", "UNKNOWN_TAG"] })
		}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
	)

	it.effect("a store at layout 1 seeds its sequence counter from its rows", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const store = yield* make(registry)
			yield* store.append(
				DraftEventChain.create(registry)
					.add("a", { tag: "Thing", payload: { name: "a" }, backlinks: {} })
					.add("b", { tag: "Thing", payload: { name: "b" }, backlinks: {} })
			)
			// As a layout-1 build left it: no counter, old index names.
			yield* sql`DELETE FROM events_schema_meta WHERE key IN ('last_sequence_number', 'migration:2', 'migration:3', 'migration:4', 'migration:5')`
			yield* sql`UPDATE events_schema_meta SET value = '1' WHERE key = 'layout_version'`
			const upgraded = yield* make(registry)
			expect(upgraded.layout.version).toBe(11)
			expect(yield* upgraded.head.current).toBe(2)
		}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
	)
})

runConformance(
	"SQLite store",
	sqliteTestLayer,
	everyCapability,
	// SQLite's divergences from the contract (`docs/architecture/module-analysis.md` §2): none.
	[],
	sqliteViews,
	{ reopen: sqliteReopen }
)

describe("SQLite store: differential", () => {
	runDifferential("SQLite store", (registry) => sqliteTestLayer(registry))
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

describe("#229: export and import between the memory store and SQLite", () => {
	it.effect(
		"#229: SQLite: a memory export imports into SQLite, and SQLite's export imports back into memory",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const memory = yield* libraryMemoryStore
					yield* Effect.provide(libraryHistory, memory)
					const expected = yield* Effect.provide(readLibrary, memory)
					expect(expected).toHaveLength(40)

					// Memory to SQLite.
					const first = collectedSegments()
					const exportMemory: Effect.Effect<unknown, unknown> = Store.Export.run(memory, { to: first.to })
					yield* exportMemory
					const store = yield* Layer.build(Layer.fresh(sqliteTestLayer(libraryRegistry)))
					const importStore: Effect.Effect<unknown, unknown> = Store.Import.run(store, { from: first.from })
					yield* importStore
					expect(yield* Effect.provide(readLibrary, store)).toEqual(expected)
					expect(yield* Effect.provide(countLibrary, store)).toBe(40)

					// SQLite's own export back into a fresh memory store.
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
// #372 (API G9a): Verify.stores on this store's layerTest
// ============================================================================

/** Until #372 builds Verify.stores, the call is `any`: typed here, so the test's requirements stay `never`. */
const runStores = (effect: Effect.Effect<{ readonly summary: Report.Summary }, unknown>) => effect

describe("Verify.stores (#372)", () => {
	it.effect.fails(
		"#372: SQLite: Verify.stores runs the store laws on Sqlite.layerTest",
		() =>
			Effect.gen(function* () {
				// @ts-expect-error #372: not built yet
				const passed = yield* runStores(Verify.stores(Library, [Sqlite.layerTest], { histories: 4, maxEvents: 6 }))
				expect(passed.summary.passed).toBe(true)
				expect(passed.summary.lines.filter((line) => line.section === "Checked" && line.detail.includes("idempotence"))).toHaveLength(1)
			}),
		60_000
	)
})
