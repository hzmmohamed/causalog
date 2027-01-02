/**
 * A transaction inside another is refused at once by `DurableObjectSql.layer`: the adopted client's nested storage
 * transaction never resumes over the shim, so without the refusal it would hang. Nesting comes with the store's
 * synchronous commit.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Schema as S } from "effect"
import { SqlClient, SqlError } from "effect/sql"

import { Sqlite } from "@causalog/sqlite"
import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import * as Do from "../index.js"
import { DurableObjectStorage } from "../testing.js"

const parcels = Registry.define({
	Shipping: { ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
})

const registered = (ref: string) =>
	DraftEventChain.make(parcels).add("parcel", { tag: "ParcelRegistered", payload: { ref }, backlinks: {} })

/** A refusal is immediate; a nested transaction that hangs fails the test at this timeout. */
const fast = 2_000

const refusal = /A transaction inside another is not supported on a Durable Object yet/

describe("DurableObjectSql: a transaction inside another", () => {
	it.live("two appends inside one sql.withTransaction fail at once, saying why, and store nothing", () =>
		Effect.gen(function* () {
			const storage = DurableObjectStorage.make()
			const store = Sqlite.layerDurableObject(parcels).pipe(Layer.provideMerge(Do.DurableObjectSql.layer({ storage })))
			yield* Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const events = yield* EventStore
				const exit = yield* Effect.exit(
					sql.withTransaction(Effect.andThen(events.append(registered("p1")), events.append(registered("p2"))))
				)
				expect(Exit.isFailure(exit)).toBe(true)
				expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toMatch(refusal)
				// Nothing of either append stayed, and the store answers the next append.
				const count = events.count(Model.kit(parcels).Filter.tag("ParcelRegistered"))
				expect(yield* count).toBe(0)
				yield* events.append(registered("p3"))
				expect(yield* count).toBe(1)
			}).pipe(Effect.provide(store))
			storage.close()
		}),
		fast
	)

	it.live("a nested sql.withTransaction is a SqlError, and the outer one rolls back whole", () =>
		Effect.gen(function* () {
			const storage = DurableObjectStorage.make()
			yield* Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql`CREATE TABLE parcels (ref TEXT PRIMARY KEY)`
				const failed = yield* Effect.flip(
					sql.withTransaction(
						Effect.andThen(
							sql`INSERT INTO parcels (ref) VALUES ('p1')`,
							sql.withTransaction(sql`INSERT INTO parcels (ref) VALUES ('p2')`)
						)
					)
				)
				expect(SqlError.isSqlError(failed)).toBe(true)
				expect(failed.message).toMatch(refusal)
				expect(yield* sql`SELECT ref FROM parcels`).toEqual([])
				// One after the other, not nested: both commit.
				yield* sql.withTransaction(sql`INSERT INTO parcels (ref) VALUES ('p1')`)
				yield* sql.withTransaction(sql`INSERT INTO parcels (ref) VALUES ('p2')`)
				expect(yield* sql`SELECT ref FROM parcels ORDER BY ref`).toEqual([{ ref: "p1" }, { ref: "p2" }])
			}).pipe(Effect.provide(Do.DurableObjectSql.layer({ storage })))
			storage.close()
		}),
		fast
	)
})
