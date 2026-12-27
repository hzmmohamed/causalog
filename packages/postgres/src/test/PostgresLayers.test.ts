// The Postgres store's options as layers (#504, G6c: PG-2, PG-3, PG-4): the outbound queue is a layer
// (`Postgres.layerQueue`), the reader that waits for the deploy's migration is `{ layout: "check" }`, the
// short-lived host's store is `Postgres.layerServerless`, and the layout steps are `Postgres.migrate`,
// `Postgres.layout` and `Postgres.describe` over one options value (`Postgres.options`). The layout a default
// `Postgres.layer` creates, and the hash today's deployed stores were stamped with, do not move.
import { readFileSync } from "node:fs"

import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Fiber, Layer, Option } from "effect"
import { SqlClient } from "effect/sql"
import type { PgClient } from "@effect/sql-pg"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { SyncQueue, SyncStatus } from "../../../causalog/src/SyncPorts.js"
import { layoutRegistry } from "../../../causalog/src/test/layoutContract.js"
import * as Evolution from "../../../causalog/src/test/registryEvolutionFixtures.js"
import { Postgres } from "../index.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

/** The services a store layer of these tests provides, as far as the tests read them. */
type StoreLayer<S = never> = Layer.Layer<EventStore | SyncStatus | S, unknown, PgClient.PgClient>

/** What `Postgres.layout` reads, as far as the tests read it. */
interface Stored {
	readonly table: string
	readonly layout: number
	readonly ddlHash: string | undefined
}

/** What `Postgres.migrate` did, as far as the tests read it. */
interface Migrated extends Stored {
	readonly from: number
	readonly applied: ReadonlyArray<{ readonly id: number; readonly name: string }>
}

/** A layout step over the database. */
type Step<A> = Effect.Effect<A, unknown, PgClient.PgClient>

/** The tables of the public schema named `table` or `<table>_*`, sorted. */
const tablesOf = (table: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ name: string }>`
			SELECT table_name AS name FROM information_schema.tables
			WHERE table_schema = 'public' AND (table_name = ${table} OR starts_with(table_name, ${`${table}_`}))
			ORDER BY table_name
		`.pipe(Effect.map((rows) => rows.map((row) => row.name)))
	)

/** Drops every table named `table` or `<table>_*`, so the test starts on a fresh table. */
const fresh = (table: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		for (const name of yield* tablesOf(table)) yield* sql.unsafe(`DROP TABLE IF EXISTS "${name}" CASCADE`)
	})

const things = makeLineageEventFilter(layoutRegistry, "Thing", {})

/** Appends `count` Things named `<prefix>-<i>` in one chain; their ids, in order. */
const appendThings = (prefix: string, count: number) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		let chain = DraftEventChain.make(layoutRegistry)
		for (let i = 0; i < count; i++) {
			chain = chain.add(`t${i}`, { tag: "Thing", payload: { name: `${prefix}-${i}` }, backlinks: {} })
		}
		const appended = yield* store.append(chain)
		return appended.all as ReadonlyArray<string>
	})

const pendingIds = Effect.gen(function* () {
	const queue = yield* SyncQueue
	const chains = yield* queue.getPendingChains("device")
	return chains.flatMap((chain) => chain.events.map((event) => event.id as string)).sort()
})

/** The old trip's rows of `<table>_backlink_migrations`, by key. */
const backlinkRows = (table: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ key: string }>`
			SELECT key FROM ${sql(`${table}_backlink_migrations`)} WHERE event_id = ${Evolution.oldTrip.id} ORDER BY key
		`.pipe(Effect.map((rows) => rows.map((row) => row.key)))
	)

/** The keys of `<table>_schema_meta` that start with `prefix`. */
const metaKeys = (table: string, prefix: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ key: string }>`
			SELECT key FROM ${sql(`${table}_schema_meta`)} WHERE starts_with(key, ${prefix}) ORDER BY key
		`.pipe(Effect.map((rows) => rows.map((row) => row.key)))
	)

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

describe("Postgres.describe and the package's exports (#504)", () => {
	it.fails("#504: Postgres.describe gives the structure and hash today's deployed stores were stamped with", () => {
		// @ts-expect-error #504: not built yet
		const plain = Postgres.describe(Postgres.options({ tableName: "a_events" }))
		expect(plain.table).toBe("a_events")
		expect(plain.ddlHash).toBe("4b6dcf1fe0255a58666a0c438c04a9cda6103551f8159a7424bc0b1b4cc55d82")
		expect(plain.objects).toHaveLength(19)
		expect(plain.syncTable).toBe(false)

		// @ts-expect-error #504: not built yet
		const queued = Postgres.describe(Postgres.options({ tableName: "a_events", syncQueue: true }))
		expect(queued.ddlHash).toBe("78e255c700dce8252b15488e8f27edaa2cf08f95e6bebefd4a92248da5e457e1")
		expect(queued.objects).toHaveLength(21)
		expect(queued.syncTable).toBe(true)

		// @ts-expect-error #504: not built yet
		const indexed = Postgres.describe(Postgres.options({ tableName: "b_events", payloadIndexes: [{ tag: "Thing", field: "name" }] }))
		expect(indexed.ddlHash).toBe("91643ed4c79c77c0f24e74a42ba917890cce0df738edb15e5162a63fc08b90c8")

		// @ts-expect-error #504: not built yet
		const defaults = Postgres.describe()
		expect(defaults.table).toBe("events")
		expect(defaults.ddlHash).toBe("89b7a55098d52433b788c36ef385e6d4c0bc90015e96caae9d8660d0eec40fb1")
	})

	it.fails("#504: the Postgres package exports its layers and layout steps in its namespace, and no loose schema functions", async () => {
		const pkg: Record<string, unknown> = await import("../index.js")
		const keys = Object.keys(pkg)
		expect(keys).toContain("Postgres")
		for (const gone of ["applyStoreSchema", "readStoreSchema", "postgresStoreSchema"]) expect(keys).not.toContain(gone)

		const namespace = Object.keys(pkg["Postgres"] as object)
		for (const name of ["layer", "layerQueue", "layerServerless", "layerReader", "layerWriter", "layerTest", "migrate", "layout", "describe", "options"]) {
			expect(namespace).toContain(name)
		}
		expect(namespace).not.toContain("readerLayer")
		expect(namespace).not.toContain("writerLayer")

		// The exports the report lists, without its source paths (a source file may keep its name).
		const report = readFileSync(new URL("../../../../api/causalog-postgres.api.md", import.meta.url), "utf8").replaceAll(/`src\/[^`]*`/g, "")
		for (const word of [
			"AppliedStoreSchema",
			"PostgresStoreSchema",
			"PostgresStoreSchemaOptions",
			"StoredStoreSchema",
			"applyStoreSchema",
			"readStoreSchema",
			"postgresStoreSchema",
		]) {
			expect(report).not.toMatch(new RegExp(`\\b${word}\\b`))
		}
		expect(report).toContain("| `Postgres` |")
		expect(report).toContain("| `PostgresStoreOptions` |")
	})
})

describePg("Postgres store options as layers (#504)", () => {
	it.effect.fails("#504: Postgres.layerQueue keeps the outbound queue, and Postgres.layer keeps none", () =>
		Effect.gen(function* () {
			// The queue's layer: SyncQueue lists what is pending until it is marked synced.
			const queuedTable = "g6c_queue_events"
			yield* fresh(queuedTable)
			// @ts-expect-error #504: not built yet
			const queued: StoreLayer<SyncQueue> = Postgres.layerQueue(layoutRegistry, Postgres.options({ tableName: queuedTable, syncQueue: true }))
			const pending = yield* Effect.gen(function* () {
				const ids = yield* appendThings("queued", 3)
				const all = yield* pendingIds
				const queue = yield* SyncQueue
				yield* queue.recordSyncOutcome(ids.slice(0, 2), { _tag: "Synced" })
				return { ids, all, after: yield* pendingIds }
			}).pipe(Effect.provide(queued))
			expect(pending.all).toEqual([...pending.ids].sort())
			expect(pending.after).toEqual([pending.ids[2]])
			expect(yield* tablesOf(queuedTable)).toContain(`${queuedTable}_sync_status`)

			// The plain layer: no queue, no side table, every event received.
			const plainTable = "g6c_plain_events"
			yield* fresh(plainTable)
			const plain = yield* Effect.gen(function* () {
				const queue = yield* Effect.serviceOption(SyncQueue)
				yield* appendThings("plain", 5)
				const status = yield* SyncStatus
				return { queue, progress: yield* status.syncProgress() }
			}).pipe(Effect.provide(Postgres.layer(layoutRegistry, { tableName: plainTable })))
			expect(Option.isNone(plain.queue)).toBe(true)
			expect(yield* tablesOf(plainTable)).not.toContain(`${plainTable}_sync_status`)
			expect(plain.progress.map((row) => [row.tag, row.received, row.pending])).toEqual([["Thing", 5, 0]])

			// The plain layer over options that describe the queue: the layout has the side table, the layer no queue.
			const describedTable = "g6c_described_events"
			yield* fresh(describedTable)
			// @ts-expect-error #504: not built yet
			const described: StoreLayer = Postgres.layer(layoutRegistry, Postgres.options({ tableName: describedTable, syncQueue: true }))
			const describedQueue = yield* Effect.serviceOption(SyncQueue).pipe(Effect.provide(described))
			expect(Option.isNone(describedQueue)).toBe(true)
			expect(yield* tablesOf(describedTable)).toContain(`${describedTable}_sync_status`)
		}).pipe(Effect.provide(TestSqlLayer)),
		60_000
	)

	it.effect.fails("#504: Postgres.migrate applies the layout Postgres.describe computes, and Postgres.layout reads it back", () =>
		Effect.gen(function* () {
			for (const [tableName, syncQueue] of [["g6c_layout_a_events", false], ["g6c_layout_b_events", true]] as const) {
				yield* fresh(tableName)
				// @ts-expect-error #504: not built yet
				const options = syncQueue ? Postgres.options({ tableName, syncQueue: true }) : Postgres.options({ tableName })
				// @ts-expect-error #504: not built yet
				const described: { readonly layout: number; readonly ddlHash: string } = Postgres.describe(options)

				// @ts-expect-error #504: not built yet
				const before: Step<Stored> = Postgres.layout(options)
				expect(yield* before).toEqual({ table: tableName, layout: 0, ddlHash: undefined })

				// @ts-expect-error #504: not built yet
				const first: Migrated = yield* (Postgres.migrate(options) as Step<Migrated>)
				expect(first.from).toBe(0)
				expect(first.applied.map((step) => step.id)).toEqual(range(1, described.layout))
				expect(first.ddlHash).toBe(described.ddlHash)

				// @ts-expect-error #504: not built yet
				const after: Step<Stored> = Postgres.layout(options)
				expect(yield* after).toEqual({ table: tableName, layout: described.layout, ddlHash: described.ddlHash })

				// @ts-expect-error #504: not built yet
				const second: Migrated = yield* (Postgres.migrate(options) as Step<Migrated>)
				expect(second.applied).toEqual([])

				const tables = yield* tablesOf(tableName)
				if (syncQueue) expect(tables).toContain(`${tableName}_sync_status`)
				else expect(tables).not.toContain(`${tableName}_sync_status`)
			}
		}).pipe(Effect.provide(TestSqlLayer)),
		60_000
	)

	it.live.fails("#504: a layer that checks the layout waits for the deploy's migration and runs no DDL", () =>
		Effect.gen(function* () {
			for (const [tableName, syncQueue] of [["g6c_check_a_events", false], ["g6c_check_b_events", true]] as const) {
				yield* fresh(tableName)
				// @ts-expect-error #504: not built yet
				const options = syncQueue ? Postgres.options({ tableName, syncQueue: true }) : { tableName }
				let checking: StoreLayer
				if (syncQueue) {
					// @ts-expect-error #504: not built yet
					checking = Postgres.layerQueue(layoutRegistry, { ...options, layout: "check" })
				} else {
					// @ts-expect-error #504: not built yet
					checking = Postgres.layer(layoutRegistry, { tableName, layout: "check" })
				}

				const fiber = yield* Effect.forkChild(
					Effect.gen(function* () {
						const queue = yield* Effect.serviceOption(SyncQueue)
						yield* appendThings(tableName, 1)
						const store = yield* EventStore
						return { queue, count: yield* store.count(things) }
					}).pipe(Effect.provide(checking))
				)
				yield* Effect.sleep("3 seconds")
				expect(fiber.pollUnsafe()).toBeUndefined()
				expect(yield* tablesOf(tableName)).toEqual([])

				// @ts-expect-error #504: not built yet
				yield* (Postgres.migrate(options) as Step<Migrated>)
				const built = yield* Fiber.join(fiber)
				expect(built.count).toBe(1)
				expect(Option.isSome(built.queue)).toBe(syncQueue)
			}
		}).pipe(Effect.provide(TestSqlLayer)),
		60_000
	)

	it.live.fails("#504: Postgres.layerServerless appends and reads without DDL, listening or subscriptions", () =>
		Effect.gen(function* () {
			for (const [tableName, size] of [["g6c_serverless_a_events", 2], ["g6c_serverless_b_events", 7]] as const) {
				yield* fresh(tableName)
				// @ts-expect-error #504: not built yet
				const serverless: StoreLayer = Postgres.layerServerless(layoutRegistry, { tableName })

				const before = yield* Effect.exit(Layer.build(serverless).pipe(Effect.scoped)).pipe(Effect.timeoutOption("2 seconds"))
				expect(Option.isSome(before)).toBe(true)
				const exit = Option.getOrThrow(before)
				expect(Exit.isFailure(exit)).toBe(true)
				if (Exit.isFailure(exit)) {
					expect(Option.map(Cause.findErrorOption(exit.cause), (e) => (e as { _tag: string })._tag)).toEqual(
						Option.some("StoreLayoutNotMigrated")
					)
				}
				expect(yield* tablesOf(tableName)).toEqual([])

				// @ts-expect-error #504: not built yet
				yield* (Postgres.migrate({ tableName }) as Step<Migrated>)
				const read = yield* Effect.gen(function* () {
					yield* appendThings(tableName, size)
					const store = yield* EventStore
					const count = yield* store.count(things)
					const subscribed = yield* Effect.exit(store.subscribe(things))
					return { count, subscribed }
				}).pipe(Effect.provide(serverless))
				expect(read.count).toBe(size)
				expect(Exit.hasDies(read.subscribed)).toBe(true)
				expect(Cause.pretty((read.subscribed as Exit.Failure<unknown, unknown>).cause)).toContain("layerServerless")
			}
		}).pipe(Effect.provide(TestSqlLayer)),
		60_000
	)

	it.effect.fails("#504: the backlink backfill runs in Postgres.migrate when it is given the registry", () =>
		Effect.gen(function* () {
			const seeded = (tableName: string) =>
				Effect.asVoid(Evolution.seed).pipe(Effect.provide(Postgres.layer(Evolution.base, { tableName })))
			const expected = ["network", "note", "originRoute"]

			// A table migrated without the registry first: nothing backfills it but migrate with the registry.
			const first = "g6c_backfill_a_events"
			yield* fresh(first)
			yield* seeded(first)
			// @ts-expect-error #504: not built yet
			yield* (Postgres.migrate({ tableName: first }) as Step<Migrated>)
			expect(yield* backlinkRows(first)).toEqual([])
			// @ts-expect-error #504: not built yet
			yield* Effect.scoped(Layer.build(Postgres.layerServerless(Evolution.registry, { tableName: first }) as StoreLayer))
			expect(yield* backlinkRows(first)).toEqual([])
			// @ts-expect-error #504: not built yet
			yield* Effect.scoped(Layer.build(Postgres.layer(Evolution.registry, { tableName: first, layout: "check" })))
			expect(yield* backlinkRows(first)).toEqual([])

			// @ts-expect-error #504: not built yet
			yield* (Postgres.migrate({ tableName: first }, { backfill: Evolution.registry }) as Step<Migrated>)
			expect(yield* backlinkRows(first)).toEqual(expected)
			const watermarks = yield* metaKeys(first, "backlink_migrations:")
			expect(watermarks.some((key) => key.startsWith("backlink_migrations:TripObserved"))).toBe(true)

			// A second table, whose first Postgres.migrate is the one with the registry.
			const second = "g6c_backfill_b_events"
			yield* fresh(second)
			yield* seeded(second)
			// @ts-expect-error #504: not built yet
			yield* (Postgres.migrate({ tableName: second }, { backfill: Evolution.registry }) as Step<Migrated>)
			expect(yield* backlinkRows(second)).toEqual(expected)
		}).pipe(Effect.provide(TestSqlLayer)),
		60_000
	)

	it.effect("#504: Postgres.layer on a fresh table creates the same tables as before", () =>
		Effect.gen(function* () {
			for (const tableName of ["g6c_guard_a_events", "g6c_guard_b_events"]) {
				yield* fresh(tableName)
				yield* Effect.scoped(Layer.build(Postgres.layer(layoutRegistry, { tableName })))
				expect(yield* tablesOf(tableName)).toEqual([
					tableName,
					`${tableName}_aliases`,
					`${tableName}_backlink_migrations`,
					`${tableName}_devices`,
					`${tableName}_quarantine`,
					`${tableName}_schema_meta`,
				])
				const sql = yield* SqlClient.SqlClient
				const rows = yield* sql<{ value: string }>`
					SELECT value FROM ${sql(`${tableName}_schema_meta`)} WHERE key = 'layout_version'
				`
				expect(rows.map((row) => row.value)).toEqual(["8"])
			}
		}).pipe(Effect.provide(TestSqlLayer)),
		60_000
	)
})
