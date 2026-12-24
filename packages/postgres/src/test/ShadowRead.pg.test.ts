/**
 * #461 (Q07b), on Postgres: a query's own accelerator is given the store's dialect, events table and frontier,
 * reads the store's `SqlClient`, and answers as the fold does; under `Queries.shadow()` an accelerator that answers
 * otherwise dies with `ShadowReadDiffered`. Runs with `GES_PG_URL` set.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Cause, DateTime, Effect, Exit, Layer, Option, Result } from "effect"

import { describePg, pgLayer } from "./postgresFixtures.js"
import { Postgres } from "../index.js"
import * as Causalog from "../../../causalog/src/index.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import * as Model from "../../../causalog/src/Model.js"
import { decodePosition } from "../../../causalog/src/Position.js"
import * as Queries from "../../../causalog/src/Queries.js"
import { shop } from "../../../testing/src/conformance/reducerContract.js"

import type { Accelerate } from "../../../causalog/src/index.js"

const { Query, Filter, Id } = Model.kit(shop)

const T0 = 1_700_000_000_000
const at = (ms: number) => DateTime.makeUnsafe(T0 + ms)

/** North lists two items (prices 5 and 7, the dearer one first), south one. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(shop)
			.add("north", { tag: "StoreOpened", payload: { name: "North" }, backlinks: {}, occurredAt: at(0) })
			.add("south", { tag: "StoreOpened", payload: { name: "South" }, backlinks: {}, occurredAt: at(0) })
			.add("mug", (c) => ({
				tag: "ItemListed",
				payload: { sku: "b-mug", price: 5, featured: true },
				backlinks: { store: c.refs.north },
				occurredAt: at(200),
			}))
			.add("half", (c) => ({
				tag: "ItemListed",
				payload: { sku: "a-half", price: 7, featured: false },
				backlinks: { store: c.refs.north },
				occurredAt: at(100),
			}))
			.add("cup", (c) => ({
				tag: "ItemListed",
				payload: { sku: "c-cup", price: 2, featured: false },
				backlinks: { store: c.refs.south },
				occurredAt: at(100),
			}))
	)
	return ids
})

/** A store's skus in `(occurredAt, id)` order as of `ctx.upTo`, in Postgres SQL. */
const skusSql = (ctx: Accelerate.Context, seen: Array<Accelerate.Context>) =>
	Effect.gen(function* () {
		seen.push(ctx)
		const sql = yield* SqlClient.SqlClient
		const upTo = Option.getOrThrow(decodePosition(ctx.upTo)).seq
		const rows = yield* sql.unsafe<{ readonly sku: string }>(
			`SELECT payload ->> 'sku' AS sku FROM "${ctx.table}"
			 WHERE tag = 'ItemListed' AND backlinks ->> 'store' = $1 AND sequence_number <= $2
			 ORDER BY occurred_at, id COLLATE "C"`,
			[(ctx.params as { readonly store: string }).store, upTo]
		)
		return rows.map((row) => row.sku)
	})

const skusListed = (accelerate: Accelerate.Accelerator<ReadonlyArray<string>>) =>
	Query.make("SkusInOrder", {
		description: "A store's skus, in order.",
		params: { store: Id("StoreOpened") },
		sources: ({ store }) => Filter.tag("ItemListed").tracesTo(store, { via: "store" }),
		fold: (f) => f.list((item) => item.payload.sku),
		accelerate,
	})

const connection = pgLayer({ maxConnections: 4, applicationName: "shadow-read" })
const table = "events_shadow_read"

describePg("#461: a query's own accelerator (Postgres)", () => {
	it.effect(
		"the accelerator is given the Postgres dialect, table and frontier, answers as the fold, and a wrong one dies under the shadow",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const store = yield* Layer.build(Postgres.layer(shop, { tableName: table, migrate: true }))
				yield* sql.unsafe(`DELETE FROM "${table}"`)
				yield* Effect.gen(function* () {
					const ids = yield* seed
					const seen: Array<Accelerate.Context> = []
					const SkusInOrder = skusListed(Causalog.Accelerate.sql((ctx) => skusSql(ctx, seen)))
					const shadow = Queries.shadow()
					for (const [where, expected] of [
						[ids.north, ["a-half", "b-mug"]],
						[ids.south, ["c-cup"]],
					] as const) {
						const answer = yield* Queries.run(SkusInOrder, { store: where }).pipe(Effect.provide(shadow))
						expect(answer.value).toEqual(expected)
					}
					expect(seen.map(({ dialect, table }) => ({ dialect, table }))).toEqual([
						{ dialect: "postgres", table },
						{ dialect: "postgres", table },
					])

					const Reversed = skusListed(
						Causalog.Accelerate.sql((ctx) => Effect.map(skusSql(ctx, []), (skus) => [...skus].reverse()))
					)
					const exit = yield* Effect.exit(Queries.run(Reversed, { store: ids.north }).pipe(Effect.provide(shadow)))
					expect(Exit.isFailure(exit)).toBe(true)
					if (Exit.isFailure(exit)) {
						expect(Cause.hasFails(exit.cause)).toBe(false)
						const defect = Cause.findDefect(exit.cause)
						expect(Result.isSuccess(defect) ? defect.success : undefined).toMatchObject({
							query: "SkusInOrder",
							engine: "accelerator",
							answer: ["b-mug", "a-half"],
							reference: ["a-half", "b-mug"],
						})
					}
				}).pipe(Effect.provide(store))
			}).pipe(Effect.scoped, Effect.provide(connection)),
		30_000
	)
})
