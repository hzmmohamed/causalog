/**
 * #501 (SQ-1): a Cloudflare Durable Object binds at most 100 parameters a statement, and
 * `Sqlite.layerDurableObject` is the SQLite store with that limit. A spy on `Statement.CurrentTransformer`, provided
 * around the append, records how many parameters each statement binds.
 */
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, Schema as S } from "effect"
import { SqlClient } from "effect/sql"
import * as Statement from "effect/sql/Statement"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { Sqlite } from "../index.js"

import type { Store } from "causalog/store"

const registry = Registry.define({
	Shipping: {
		ParcelScanned: { payload: { scan: S.Number }, oneFactPer: ["scan"] },
	},
})

/** A chain of `count` one-field events. */
const chainOf = (count: number) => {
	let chain = DraftEventChain.create(registry)
	for (let scan = 0; scan < count; scan++) {
		chain = chain.add({ tag: "ParcelScanned", payload: { scan }, backlinks: {} })
	}
	return chain
}

/**
 * Appends a chain of `count` events to the store `layer` builds over an in-memory database, and answers how many
 * were appended, the bound-parameter count of each statement the append ran, and the rows of `table`.
 */
const appendCounting = (
	layer: Layer.Layer<Store.Device, unknown, SqlClient.SqlClient>,
	count: number,
	table = "events"
) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const bound: Array<number> = []
		const result = yield* store.append(chainOf(count)).pipe(
			Effect.provideService(Statement.CurrentTransformer, (self) => {
				bound.push(self.compile()[1].length)
				return Effect.succeed(self)
			})
		)
		const sql = yield* SqlClient.SqlClient
		const rows = yield* sql<{ readonly n: number }>`SELECT count(*) AS n FROM ${sql(table)}`
		return { appended: result.all.length, bound, rows: rows[0]!.n }
	}).pipe(Effect.provide(Layer.provideMerge(layer, SqliteClient.layer({ filename: ":memory:" }))))

describe("#501: the Durable Object's SQLite store", () => {
	it.effect.fails("#501: a Durable Object's SQLite store binds at most 100 parameters a statement", () =>
		Effect.gen(function* () {
			// @ts-expect-error #501: not built yet
			const sixty = yield* appendCounting(Sqlite.layerDurableObject(registry), 60)
			expect(sixty.appended).toBe(60)
			expect(sixty.bound.length).toBeGreaterThan(1)
			expect(Math.max(...sixty.bound)).toBeLessThanOrEqual(100)

			// @ts-expect-error #501: not built yet
			const named = Sqlite.layerDurableObject(registry, { tableName: "do_events" })
			const twoHundred = yield* appendCounting(named, 200, "do_events")
			expect(twoHundred.appended).toBe(200)
			expect(Math.max(...twoHundred.bound)).toBeLessThanOrEqual(100)
			expect(twoHundred.rows).toBe(200)
		})
	)

	it.effect("#501: the SQLite store's own default still binds a chain in few statements", () =>
		Effect.gen(function* () {
			const sixty = yield* appendCounting(Sqlite.layer(registry), 60)
			expect(sixty.appended).toBe(60)
			expect(Math.max(...sixty.bound)).toBeGreaterThan(100)
		})
	)
})
