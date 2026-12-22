/**
 * The drain's budget from context (L03, #207): `Drain.run` without a `budget`
 * reads the `Budget` port (L03-5), provided by `Budget.layerFixed(duration)` or
 * `Budget.layerUntil(deadline)`; a budget passed to the run wins.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { DateTime, Duration, Effect, HashMap, Layer, Option, Schema as S } from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../../causalog/src/Registry.js"
import { EventStore } from "../../../../causalog/src/EventStore.js"
import { Sequenced } from "../../../../causalog/src/StoreCapabilities.js"
import * as Store from "../../../../causalog/src/store.js"
import { Projector } from "../../../../causalog/src/projector/Builder.js"
import type { CatchUpUnit } from "../../../../causalog/src/projector/CatchUp.js"
import * as Drain from "../../../../causalog/src/projector/Drain.js"
import { ddl } from "../../../../causalog/src/projector/Ddl.js"
import { Freshness } from "../../../../causalog/src/projector/Freshness.js"
import { quoteIdent } from "../../../../causalog/src/projector/SqlText.js"
import { raw } from "../../../../causalog/src/projector/SqlIntent.js"
import * as ProjectorTesting from "../../../../causalog/src/projector/testing.js"

const registry = Registry.define({
	T: {
		Counted: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

type StoreContext = Effect.Success<ReturnType<typeof ProjectorTesting.memoryStore>>

/** A declared projector: one row per applied event, under a primary key (as `CatchUp.pg.test.ts`'s). */
const declared = Projector.for(registry)
	.withId("budgeted")
	.withName("Budgeted")
	.withSchema("budgeted")
	.freshness(Freshness.INTERACTIVE)
	.table("applied", ddl`CREATE TABLE applied (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`)
	.events(["Counted"])
	.on("Counted", (e, ctx) =>
		Effect.succeed([
			raw(ctx.sql`INSERT INTO applied (event_id, n) VALUES (${e.id}, ${e.payload.n})`, {
				writes: ["applied"],
			}),
		])
	)
	.build()

const appendFive = (store: StoreContext) =>
	Effect.provide(
		Effect.flatMap(EventStore, (s) =>
			s.append(
				DraftEventChain.concat(
					Arr.map(Arr.range(1, 5), (n) =>
						DraftEventChain.create(registry).add({ tag: "Counted", payload: { n }, backlinks: {} })
					)
				)
			)
		),
		store
	)

const appliedCount = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM ${quoteIdent(schema)}.applied`)
			.withoutTransform.pipe(Effect.map((rows) => rows[0]?.n ?? 0))
	)

/** A fresh unit (its own scratch schema, set up) over a store with 5 events pending: `body` drains it. */
const withPending = <A, E, R>(
	body: (unit: CatchUpUnit<string>, store: StoreContext, schema: string, head: number) => Effect.Effect<A, E, R>
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const store = yield* ProjectorTesting.memoryStore(registry)
			yield* appendFive(store)
			const head = yield* Effect.provide(
				Effect.flatMap(Sequenced, (s) => s.head.current),
				store
			)
			return yield* ProjectorTesting.withBuilt(declared, store, (h) =>
				Effect.gen(function* () {
					const unit = h.projector.catchUp
					yield* Effect.provide(unit.setup, store)
					return yield* body(unit, store, h.schema, head)
				})
			)
		})
	)

/** A drain run with its budget and store provided (it still needs the target's client). */
const drained = (run: Effect.Effect<Drain.DrainReport, never, SqlClient.SqlClient>) => run

const outcomeOf = (report: Drain.DrainReport, unit: CatchUpUnit<string>) =>
	Option.getOrUndefined(HashMap.get(report.byUnit, unit.id))

describePg("#207: the drain's budget from context", () => {
	it.live.fails(
		"#207: a drain without a budget reads the Budget in context",
		() =>
			Effect.gen(function* () {
				// @ts-expect-error #207: not built yet
				const zero = Store.Budget.layerFixed(Duration.zero)
				// @ts-expect-error #207: not built yet
				const thirty = Store.Budget.layerFixed("30 seconds")
				// @ts-expect-error #207: not built yet
				const past = Store.Budget.layerUntil(DateTime.makeUnsafe(Date.now() - 60_000))

				// Under a zero budget: out of time, nothing applied. Under 30 seconds: to the head.
				yield* withPending((unit, store, schema, head) =>
					Effect.gen(function* () {
						// L03-5: a run without a budget requires `Budget`, so with only the store provided it does not
						// type-check. Never run. This line stays when the markers go (on main the missing budget is the error).
						void (() =>
							// @ts-expect-error -- a drain without a budget and without Budget in context
							drained(Drain.run({ units: [unit], concurrency: 1 }).pipe(Effect.provide(Layer.succeedContext(store))))
						)
						// @ts-expect-error #207: not built yet
						const late = yield* drained(Drain.run({ units: [unit], concurrency: 1 }).pipe(
							Effect.provide(Layer.merge(zero, Layer.succeedContext(store)))
						))
						expect(outcomeOf(late, unit)).toMatchObject({ _tag: "OutOfTime", applied: 0 })
						expect(yield* appliedCount(schema)).toBe(0)
						// @ts-expect-error #207: not built yet
						const full = yield* drained(Drain.run({ units: [unit], concurrency: 1 }).pipe(
							Effect.provide(Layer.merge(thirty, Layer.succeedContext(store)))
						))
						expect(outcomeOf(full, unit)).toMatchObject({ _tag: "CaughtUp", checkpoint: head, applied: 5 })
						expect(yield* appliedCount(schema)).toBe(5)
					})
				)

				// A budget passed to the run wins over the context's.
				yield* withPending((unit, store, schema, head) =>
					Effect.gen(function* () {
						// @ts-expect-error #207: not built yet
						const report = yield* drained(Drain.run({ units: [unit], concurrency: 1, budget: Duration.seconds(30) }).pipe(
							Effect.provide(Layer.merge(zero, Layer.succeedContext(store)))
						))
						expect(outcomeOf(report, unit)).toMatchObject({ _tag: "CaughtUp", checkpoint: head, applied: 5 })
						expect(yield* appliedCount(schema)).toBe(5)
					})
				)

				// A deadline already past behaves as zero.
				yield* withPending((unit, store, schema) =>
					Effect.gen(function* () {
						// @ts-expect-error #207: not built yet
						const report = yield* drained(Drain.run({ units: [unit], concurrency: 1 }).pipe(
							Effect.provide(Layer.merge(past, Layer.succeedContext(store)))
						))
						expect(outcomeOf(report, unit)).toMatchObject({ _tag: "OutOfTime", applied: 0 })
						expect(yield* appliedCount(schema)).toBe(0)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)
})
