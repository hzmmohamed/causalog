/**
 * #214 (C03): `DurableObjectSql.layer({ storage })` is a `SqlClient` over a Durable Object's SQL storage, and the
 * SQLite store runs on it unchanged. The storage here is the Node shim (`@causalog/do/testing`), which refuses what
 * a Durable Object refuses: transaction statements, more than 100 bound parameters, a value over 8 MiB.
 *
 * A recording storage wraps the shim: it keeps every statement the client sends and counts the storage's
 * transactions (`transactionSync` and `transaction`) opened at the top level, not inside another.
 */
import { describe, expect, it } from "@effect/vitest"
import { Data, Effect, Layer, Schema as S, Stream } from "effect"
import { SqlClient, SqlError } from "effect/sql"

import { differential, libraryRegistry } from "@causalog/testing/store"
import { Sqlite } from "@causalog/sqlite"
import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import * as Do from "../index.js"
import { DurableObjectStorage } from "../testing.js"

import type { DurableObjectStorage as ObjectStorage, SqlStorageCursor, SqlStorageValue } from "../index.js"

/** The shape of `DurableObjectSql.layer`: a `SqlClient` over an object's storage. */
type SqlLayer = (options: { readonly storage: ObjectStorage }) => Layer.Layer<SqlClient.SqlClient>

// ---------------------------------------------------------------------------
// The recording storage
// ---------------------------------------------------------------------------

interface Recording {
	readonly storage: ObjectStorage
	/** Every statement sent to `sql.exec`, as sent. */
	readonly statements: Array<string>
	/** How many transactions were opened at the top level, by either method. */
	readonly topLevel: () => number
	/** Forgets what was recorded so far. */
	readonly reset: () => void
}

/** `inner`, recording what the client sends it. */
const recording = (inner: ObjectStorage): Recording => {
	const statements: Array<string> = []
	let opened = 0
	let depth = 0
	const enter = () => {
		if (depth === 0) opened += 1
		depth += 1
	}
	const storage: ObjectStorage = {
		sql: {
			exec: <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: Array<unknown>): SqlStorageCursor<T> => {
				statements.push(query)
				return inner.sql.exec<T>(query, ...bindings)
			},
			get databaseSize() {
				return inner.sql.databaseSize
			},
		},
		transactionSync: (closure) => {
			enter()
			try {
				return inner.transactionSync(closure)
			} finally {
				depth -= 1
			}
		},
		transaction: async (closure) => {
			enter()
			try {
				return await inner.transaction(closure)
			} finally {
				depth -= 1
			}
		},
	}
	return {
		storage,
		statements,
		topLevel: () => opened,
		reset: () => {
			statements.length = 0
			opened = 0
		},
	}
}

/** A statement that opens, ends or marks a transaction, which a Durable Object refuses. */
const isTransactionSql = (statement: string): boolean =>
	/^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(statement.replace(/^(\s*--[^\n]*\n|\s*\/\*[\s\S]*?\*\/)*/, ""))

/** The SQLite store of `registry` over `storage`, through the client `sqlLayer` makes, within 100 parameters. */
const storeOn = (
	sqlLayer: SqlLayer,
	storage: ObjectStorage,
	registry: Registry.Any,
	tableName?: string
): Layer.Layer<EventStore, unknown> =>
	Sqlite.layer(registry, { maxBoundParameters: 100, ...(tableName === undefined ? {} : { tableName }) }).pipe(
		Layer.provide(sqlLayer({ storage }))
	)

/** Every id the store holds, sorted. */
const heldIds = (registry: Registry.Any) =>
	Effect.flatMap(EventStore, (store) =>
		Stream.runCollect(store.queryEncoded(Model.kit(registry).Filter.tag(...Object.keys(registry.events))))
	).pipe(Effect.map((events) => Array.from(events, (event) => String(event.id)).sort()))

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const parcels = Registry.define({
	Shipping: {
		ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
		ParcelNoted: {
			payload: { note: S.String },
			backlinks: { parcel: "ParcelRegistered" },
			oneFactPer: ["note"],
		},
	},
})

class Boom extends Data.TaggedError("Boom")<{ readonly step: string }> {}

describe("#214: a SqlClient over a Durable Object's storage", () => {
	it.live.fails(
		"#214: the SQLite store reads the same on a Durable Object's storage as in memory",
		() =>
			Effect.gen(function* () {
				// @ts-expect-error #214: not built yet
				const sqlLayer: SqlLayer = Do.DurableObjectSql.layer
				const opened: Array<DurableObjectStorage.Shim> = []
				const fresh = () => {
					const storage = DurableObjectStorage.make()
					opened.push(storage)
					return storage
				}
				yield* Effect.gen(function* () {
					// A fresh object for each of 40 histories.
					yield* differential((registry) => storeOn(sqlLayer, fresh(), registry), { runs: 40 })

					// Two stores with their own tables on one object, each with 20 histories of its own.
					opened.length = 0
					yield* differential((registry) => storeOn(sqlLayer, fresh(), registry, "alpha_events"), { runs: 20 })
					const shared = [...opened]
					const alpha = yield* Effect.forEach(shared, (storage) =>
						heldIds(libraryRegistry).pipe(Effect.provide(storeOn(sqlLayer, storage, libraryRegistry, "alpha_events")))
					)
					let next = 0
					// The beta store of each history shares the object of an alpha history, in the same order: it holds
					// only its own events, or the differential fails.
					yield* differential(
						(registry) => storeOn(sqlLayer, next < shared.length ? shared[next++]! : fresh(), registry, "beta_events"),
						{ runs: 20 }
					)
					expect(next).toBe(20)
					// Each alpha store still holds what it held before the beta store shared its object.
					const alphaAfter = yield* Effect.forEach(shared, (storage) =>
						heldIds(libraryRegistry).pipe(Effect.provide(storeOn(sqlLayer, storage, libraryRegistry, "alpha_events")))
					)
					expect(alphaAfter).toEqual(alpha)
					const beta = yield* Effect.forEach(shared, (storage) =>
						heldIds(libraryRegistry).pipe(Effect.provide(storeOn(sqlLayer, storage, libraryRegistry, "beta_events")))
					)
					// Not vacuous: both tables held events.
					expect(alpha.flat().length).toBeGreaterThan(0)
					expect(beta.flat().length).toBeGreaterThan(0)
				}).pipe(Effect.ensuring(Effect.sync(() => opened.forEach((storage) => storage.close()))))
			}),
		60_000
	)

	it.effect.fails("#214: a transaction never sends transaction SQL, and rolls back whole", () =>
		Effect.gen(function* () {
			// @ts-expect-error #214: not built yet
			const sqlLayer: SqlLayer = Do.DurableObjectSql.layer

			// The client's transactions.
			const rows = recording(DurableObjectStorage.make())
			yield* Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const insert = (ref: string) => sql`INSERT INTO parcels (ref) VALUES (${ref})`
				const refs = sql<{ readonly ref: string }>`SELECT ref FROM parcels ORDER BY ref`.pipe(
					Effect.map((found) => found.map((row) => row.ref))
				)
				yield* sql`CREATE TABLE parcels (ref TEXT PRIMARY KEY)`

				yield* sql.withTransaction(Effect.andThen(insert("p1"), insert("p2")))
				expect(yield* refs).toEqual(["p1", "p2"])
				expect(rows.topLevel()).toBe(1)

				// A failure after the first insert: no row stays, and the failure comes out as it went in.
				const boom = new Boom({ step: "after p3" })
				const failed = yield* Effect.flip(
					sql.withTransaction(insert("p3").pipe(Effect.andThen(Effect.fail(boom)), Effect.andThen(insert("p4"))))
				)
				expect(failed).toBe(boom)
				expect(yield* refs).toEqual(["p1", "p2"])

				// A nested transaction that fails and is caught loses only its own rows.
				const inner = new Boom({ step: "inside" })
				yield* sql.withTransaction(
					Effect.gen(function* () {
						yield* insert("p5")
						const caught = yield* Effect.flip(sql.withTransaction(insert("p6").pipe(Effect.andThen(Effect.fail(inner)))))
						expect(caught).toBe(inner)
						yield* insert("p7")
					})
				)
				expect(yield* refs).toEqual(["p1", "p2", "p5", "p7"])
			}).pipe(Effect.provide(sqlLayer({ storage: rows.storage })))
			expect(rows.statements.length).toBeGreaterThan(0)
			expect(rows.statements.filter(isTransactionSql)).toEqual([])

			// Building the store runs its 11 layout steps, each in a transaction of its own; building it again runs none.
			const shim = DurableObjectStorage.make()
			const store = recording(shim)
			const migrations = () =>
				shim.sql.exec<{ readonly n: number }>("SELECT count(*) AS n FROM events_schema_meta WHERE key LIKE 'migration:%'").one().n
			yield* Effect.scoped(Layer.build(storeOn(sqlLayer, store.storage, parcels)))
			expect(store.topLevel()).toBe(11)
			expect(migrations()).toBe(11)
			expect(shim.sql.exec<{ readonly value: string }>("SELECT value FROM events_schema_meta WHERE key = 'layout_version'").one().value).toBe("11")
			expect(store.statements.filter(isTransactionSql)).toEqual([])

			store.reset()
			yield* Effect.scoped(Layer.build(storeOn(sqlLayer, store.storage, parcels)))
			expect(store.topLevel()).toBe(0)
			expect(migrations()).toBe(11)
			shim.close()
		})
	)

	it.effect.fails("#214: a statement the object refuses is a storage failure that says why", () =>
		Effect.gen(function* () {
			// @ts-expect-error #214: not built yet
			const sqlLayer: SqlLayer = Do.DurableObjectSql.layer

			// 101 parameters: a SqlError, not a defect, and the client answers the next statement.
			const client = DurableObjectStorage.make()
			yield* Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const params = Array.from({ length: 101 }, (_, i) => i)
				const refused = yield* Effect.flip(sql.unsafe(`SELECT ${params.map(() => "?").join(", ")}`, params))
				expect(SqlError.isSqlError(refused)).toBe(true)
				expect(yield* sql<{ readonly one: number }>`SELECT 1 AS one`).toEqual([{ one: 1 }])
			}).pipe(Effect.provide(sqlLayer({ storage: client })))
			client.close()

			// Through the store: a 9 MB payload fails the append with StorageRejected, and nothing of its chain is stored.
			const shim = DurableObjectStorage.make()
			yield* Effect.gen(function* () {
				const store = yield* EventStore
				let chain = DraftEventChain.make(parcels).add("parcel", {
					tag: "ParcelRegistered",
					payload: { ref: "p1" },
					backlinks: {},
				})
				// Enough events that the insert takes more than one statement within 100 parameters; the large one last.
				for (let i = 0; i < 20; i++) {
					chain = chain.add((ctx) => ({ tag: "ParcelNoted" as const, payload: { note: `note ${i}` }, backlinks: { parcel: ctx.refs.parcel } }))
				}
				chain = chain.add((ctx) => ({
					tag: "ParcelNoted" as const,
					payload: { note: "x".repeat(9_000_000) },
					backlinks: { parcel: ctx.refs.parcel },
				}))
				const failure = yield* Effect.flip(store.append(chain))
				expect(failure._tag).toBe("StorageRejected")
				expect(yield* store.count(Model.kit(parcels).Filter.tag("ParcelRegistered", "ParcelNoted"))).toBe(0)
				expect(shim.sql.exec<{ readonly n: number }>("SELECT count(*) AS n FROM events").one().n).toBe(0)
			}).pipe(Effect.provide(storeOn(sqlLayer, shim, parcels)))
			shim.close()
		})
	)
})
