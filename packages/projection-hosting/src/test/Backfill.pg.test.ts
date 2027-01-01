/**
 * #673 (L08a): `Backfill.run`, the fill a deploy and the command line both call. It sets up each unit it is given
 * (a declared projector, or a warm query's from `Warm.projectors`), steps it to the store's head within one budget,
 * and reports progress per unit as it goes. An interrupted run is taken up by the next one where it stopped, two
 * runs at once share the work, and a run that cannot finish fails naming the unit and how far it got, leaving what
 * it committed. Runs with `GES_PG_URL` set.
 *
 * The events are in a memory store; the projectors' tables are in scratch schemas of the test database. A handler
 * counts each event it applies (`times`, per event id), so an event applied twice is seen, not hidden by an upsert.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Effect, Fiber, Layer, Option, Schema as S } from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../../../postgres/src/test/postgresFixtures.js"
import * as Causalog from "../../../causalog/src/index.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore, EventStoreReader } from "../../../causalog/src/EventStore.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { sequencePosition } from "../../../causalog/src/Position.js"
import { queryKit } from "../../../causalog/src/Query.js"
import { WarmFolds } from "../../../causalog/src/WarmFolds.js"
import { Projector } from "../../../projection-postgres/src/Builder.js"
import * as Warm from "../../../projection-postgres/src/Warm.js"
import * as ProjectorTesting from "../../../projection-postgres/src/testing.js"
import { ddl } from "../../../projection/src/Ddl.js"
import { Freshness } from "../../../projection/src/Freshness.js"
import { quoteIdent } from "../../../projection/src/SqlText.js"
import { raw } from "../../../projection-postgres/src/SqlIntent.js"
import * as Hosting from "../index.js"

import type { AnyQuery } from "../../../causalog/src/QueryRegistry.js"

const registry = Registry.define({
	T: {
		Counted: { payload: { n: S.Int }, oneFactPer: ["n"] },
	},
})

type StoreContext = Effect.Success<ReturnType<typeof ProjectorTesting.memoryStore>>

const EVENTS = 5_000

/** Appends `Counted` 1 to `count`, 500 to an append. */
const appendCounted = (store: StoreContext, count: number) =>
	Effect.provide(
		Effect.flatMap(EventStore, (s) =>
			Effect.forEach(
				Arr.chunksOf(Arr.range(1, count), 500),
				(ns) =>
					s.append(
						DraftEventChain.concat(
							Arr.map(ns, (n) => DraftEventChain.make(registry).add({ tag: "Counted", payload: { n }, backlinks: {} }))
						)
					),
				{ discard: true }
			)
		),
		store
	)

const headOf = (store: StoreContext) =>
	Effect.provide(
		Effect.flatMap(Sequenced, (s) => s.head.current),
		store
	)

/**
 * A declared projector in `schema` counting each event it applies: one row per event id, `times` the applications.
 * `sleep` seconds per event slow it down (so a budget ends first, or a run is interrupted mid-way); `failOn` is the
 * `n` of an event its handler fails on.
 */
const counter = (id: string, schema: string, options: { readonly sleep?: number; readonly failOn?: number } = {}) =>
	Projector.for(registry)
		.withId(id)
		.withName(`Counter ${id}`)
		.withSchema(schema)
		.freshness(Freshness.INTERACTIVE)
		.table("applied", ddl`CREATE TABLE applied (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL, times INTEGER NOT NULL)`)
		.events(["Counted"])
		.on("Counted", (e, ctx) =>
			e.payload.n === options.failOn
				? Effect.fail(new Error(`poisoned event ${e.payload.n}`))
				: Effect.succeed([
						raw(
							ctx.sql`INSERT INTO applied (event_id, n, times) SELECT ${e.id}, ${e.payload.n}, 1 FROM pg_sleep(${options.sleep ?? 0})
								ON CONFLICT (event_id) DO UPDATE SET times = applied.times + 1`,
							{ writes: ["applied"] }
						),
					])
		)
		.build()

/** How many events the counter in `schema` applied, and the most times any one was. */
const appliedOf = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{ rows: number; most: number | null }>(
				`SELECT count(*)::int AS rows, max(times)::int AS most FROM ${quoteIdent(schema)}.applied`
			)
			.withoutTransform.pipe(Effect.map((rows) => ({ rows: rows[0]?.rows ?? 0, most: rows[0]?.most ?? 0 })))
	)

/** A unit's checkpoint in `schema` (0 with no row yet). */
const checkpointOf = (schema: string, id: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{ n: number }>(
				`SELECT last_sequence_number::float8 AS n FROM ${quoteIdent(schema)}.projection_checkpoints WHERE projection_id = $1`,
				[id]
			)
			.withoutTransform.pipe(Effect.map((rows) => rows[0]?.n ?? 0))
	)

/** One call of `onProgress`, as the tests record it. */
interface Progress {
	readonly unit: string
	readonly checkpoint: number
	readonly head: number
}

/**
 * An `onProgress` that records each call, and runs `also` on it. It records when called, so it serves a callback
 * whose result is run as an effect and one whose result is ignored alike.
 */
const recorder = (also: (p: Progress) => void = () => {}) => {
	const calls: Array<Progress> = []
	const onProgress = (p: Progress) => {
		calls.push({ unit: p.unit, checkpoint: p.checkpoint, head: p.head })
		also(p)
		return Effect.void
	}
	return { calls, onProgress }
}

/**
 * What a run that cannot finish fails with: a tagged error naming the unit and, when it stopped short, how far it
 * got (its checkpoint and the head), or the cause.
 */
interface Incomplete {
	readonly _tag: string
	readonly unit: string
	readonly message: string
	readonly checkpoint?: number
	readonly head?: number
	readonly cause?: unknown
}

/** A backfill run: the drain's report, or the unit it could not finish. */
type Fill = Effect.Effect<Hosting.Drain.DrainReport, Incomplete, SqlClient.SqlClient | EventStoreReader | Sequenced>

/** The text a failure carries: its message and its cause's. */
const textOf = (error: unknown): string => {
	const e = error as { readonly message?: unknown; readonly cause?: { readonly message?: unknown } }
	return `${String(e.message)} ${String(e.cause?.message ?? e.cause ?? "")}`
}

const kit = queryKit(registry)

/** How many events are counted, and the sum of their `n`: kept warm. */
const totals = kit.Query.make("CountedTotals", {
	description: "How many events are counted, and the sum of their n.",
	params: {},
	sources: () => kit.Filter.tag("Counted"),
	fold: (f) => f.all({ n: f.count(), total: f.sum("Counted", "payload.n") }),
	bound: { events: 10_000 },
	materialize: Causalog.Materialize.alwaysWarm(),
}) as unknown as AnyQuery

const model = Causalog.Model.make("Counting", { events: registry, commands: [], queries: [totals] })

/** The warm query's projector id: `warm_` and its main table, named after the query's name and fingerprint. */
const warmIdOf = (query: AnyQuery) => {
	const analysis = Warm.analyse(query)
	if (analysis._tag !== "Warmable") throw new Error(`${query.name} is not warmable`)
	return `warm_${analysis.plan.table}`
}

describePg("#673 Backfill.run", () => {
	it.live(
		"#673: a backfill sets up and fills each unit, reporting progress",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* appendCounted(store, EVENTS)
					const head = yield* headOf(store)
					yield* ProjectorTesting.withScratchSchema("backfill_fill", (schema) =>
						Effect.gen(function* () {
							const projector = counter("backfill_counter", schema)
							const warmId = warmIdOf(totals)
							const { calls, onProgress } = recorder()
							const units = [projector.id, warmId]

							// Neither unit is set up: the run sets up and fills both.
							const filling: Fill = Hosting.Backfill.run([projector, ...Warm.projectors(model, { schema })], { budget: "60 seconds", onProgress })
							const first = yield* Effect.provide(filling, store)
							expect(first).toBeDefined()
							expect(yield* checkpointOf(schema, projector.id)).toBe(head)
							expect(yield* checkpointOf(schema, warmId)).toBe(head)
							expect(yield* appliedOf(schema)).toEqual({ rows: EVENTS, most: 1 })

							// Progress: at least twice per unit, with its checkpoint and the head; never back; last at the head.
							for (const unit of units) {
								const mine = calls.filter((c) => c.unit === unit)
								expect(mine.length, `${unit}: ${JSON.stringify(mine)}`).toBeGreaterThanOrEqual(2)
								for (const c of mine) expect(c.head).toBe(head)
								for (let i = 1; i < mine.length; i++) expect(mine[i]!.checkpoint).toBeGreaterThanOrEqual(mine[i - 1]!.checkpoint)
								expect(mine[mine.length - 1]!.checkpoint).toBe(head)
							}
							expect(calls.every((c) => units.includes(c.unit)), JSON.stringify(calls.filter((c) => !units.includes(c.unit)))).toBe(true)

							// The warm query, read under Warm.layer, answers from its table as the reference fold.
							const expected = { n: EVENTS, total: (EVENTS * (EVENTS + 1)) / 2 }
							const read = yield* Effect.scoped(
								Effect.gen(function* () {
									const live = yield* Effect.provide(Layer.build(Warm.layer(model, { schema })), store)
									return yield* Effect.flatMap(WarmFolds, (w) => w.read(totals, {}, sequencePosition(head))).pipe(
										Effect.provide(live)
									)
								})
							)
							expect(Option.isSome(read)).toBe(true)
							expect(Option.getOrThrow(read)).toEqual(expected)
							const reference = yield* Effect.provide(Causalog.Queries.run(totals as never, {} as never, { explain: true }), store)
							expect(reference.value).toEqual(expected)

							// A second run applies nothing: every event was applied once, the checkpoints are where they were.
							const again = recorder()
							const refilling: Fill = Hosting.Backfill.run([projector, ...Warm.projectors(model, { schema })], { budget: "60 seconds", onProgress: again.onProgress })
							const second = yield* Effect.provide(refilling, store)
							expect(Hosting.Drain.appliedOf(second)).toBe(0)
							expect(yield* appliedOf(schema)).toEqual({ rows: EVENTS, most: 1 })
							expect(yield* checkpointOf(schema, projector.id)).toBe(head)
							expect(yield* checkpointOf(schema, warmId)).toBe(head)
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"#673: an interrupted backfill goes on from where it stopped",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* appendCounted(store, EVENTS)
					const head = yield* headOf(store)

					// Interrupted once the unit has passed 1,000, then run again.
					yield* ProjectorTesting.withScratchSchema("backfill_resume", (schema) =>
						Effect.gen(function* () {
							const projector = counter("backfill_resume", schema, { sleep: 0.001 })
							let passed: () => void = () => {}
							const past = new Promise<void>((resolve) => (passed = resolve))
							const { onProgress } = recorder((p) => {
								if (p.checkpoint > 1_000) passed()
							})
							const interrupted: Fill = Hosting.Backfill.run([projector], { budget: "60 seconds", onProgress })
							const fiber = yield* Effect.forkChild(
								Effect.provide(interrupted, store)
							)
							// Once past 1,000; a run that ends first is a failure of this test, not a wait for its timeout.
							yield* Effect.raceFirst(
								Effect.promise(() => past),
								Effect.andThen(Fiber.await(fiber), Effect.die("the run ended before its unit passed 1,000"))
							)
							yield* Fiber.interrupt(fiber)
							const stopped = yield* checkpointOf(schema, projector.id)
							expect(stopped).toBeGreaterThan(1_000)
							expect(stopped).toBeLessThan(head)
							// What it committed, and nothing past it.
							expect(yield* appliedOf(schema)).toEqual({ rows: stopped, most: 1 })

							const again = recorder()
							const resumed: Fill = Hosting.Backfill.run([projector], { budget: "60 seconds", onProgress: again.onProgress })
							yield* Effect.provide(resumed, store)
							expect(again.calls.length).toBeGreaterThan(0)
							expect(again.calls[0]!.checkpoint).toBeGreaterThanOrEqual(stopped)
							expect(yield* checkpointOf(schema, projector.id)).toBe(head)
							expect(yield* appliedOf(schema)).toEqual({ rows: EVENTS, most: 1 })
						})
					)

					// Two runs of the same unit at once: both succeed, each at the head when it returns, each event applied once.
					yield* ProjectorTesting.withScratchSchema("backfill_twice", (schema) =>
						Effect.gen(function* () {
							const projector = counter("backfill_twice", schema)
							const racing: Fill = Hosting.Backfill.run([projector], { budget: "60 seconds" })
							const once = Effect.provide(racing, store).pipe(Effect.andThen(checkpointOf(schema, projector.id)))
							const [a, b] = yield* Effect.all([once, once], { concurrency: 2 })
							expect([a, b]).toEqual([head, head])
							expect(yield* appliedOf(schema)).toEqual({ rows: EVENTS, most: 1 })
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"#673: a backfill that cannot finish fails naming the unit and how far it got",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* appendCounted(store, EVENTS)
					const head = yield* headOf(store)

					// A budget that ends first: the error names the unit, its checkpoint and the head; its steps stay.
					yield* ProjectorTesting.withScratchSchema("backfill_budget", (schema) =>
						Effect.gen(function* () {
							const projector = counter("backfill_budget", schema, { sleep: 0.001 })
							const outOfTime: Fill = Hosting.Backfill.run([projector], { budget: "1500 millis" })
							const error = yield* Effect.flip(
								Effect.provide(outOfTime, store)
							)
							expect(typeof error._tag).toBe("string")
							expect(error.unit).toBe(projector.id)
							expect(error.head).toBe(head)
							const reached = yield* checkpointOf(schema, projector.id)
							expect(reached).toBeGreaterThan(0)
							expect(reached).toBeLessThan(head)
							expect(error.checkpoint).toBe(reached)
							expect(yield* appliedOf(schema)).toEqual({ rows: reached, most: 1 })
						})
					)

					// A handler that fails on one event: the error names the unit and the cause; the other unit's steps stay.
					yield* ProjectorTesting.withScratchSchema("backfill_healthy", (healthySchema) =>
						ProjectorTesting.withScratchSchema("backfill_poisoned", (poisonedSchema) =>
							Effect.gen(function* () {
								const healthy = counter("backfill_healthy", healthySchema)
								const poisoned = counter("backfill_poisoned", poisonedSchema, { failOn: 3_000 })
								const poisonedRun: Fill = Hosting.Backfill.run([healthy, poisoned], { budget: "60 seconds" })
								const error = yield* Effect.flip(
									Effect.provide(poisonedRun, store)
								)
								expect(typeof error._tag).toBe("string")
								expect(error.unit).toBe(poisoned.id)
								expect(textOf(error)).toContain("poisoned event 3000")
								// The healthy unit's committed steps stay: every event up to its checkpoint applied, once.
								const healthyAt = yield* checkpointOf(healthySchema, healthy.id)
								expect(healthyAt).toBeGreaterThan(0)
								expect(yield* appliedOf(healthySchema)).toEqual({ rows: healthyAt, most: 1 })
								// The poisoned unit's steps before the event stay too, and none past it.
								const poisonedAt = yield* checkpointOf(poisonedSchema, poisoned.id)
								expect(poisonedAt).toBeLessThan(3_000)
								expect(yield* appliedOf(poisonedSchema)).toEqual({ rows: poisonedAt, most: poisonedAt === 0 ? 0 : 1 })
							})
						)
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)
})

describePg("Backfill.run beyond the criteria", () => {
	it.live(
		"a run to a given position fills to it, and a callback that returns nothing is called too",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* appendCounted(store, 1_200)
					yield* ProjectorTesting.withScratchSchema("backfill_to", (schema) =>
						Effect.gen(function* () {
							const projector = counter("backfill_to", schema)
							const calls: Array<Progress> = []
							const report = yield* Effect.provide(
								Hosting.Backfill.run([projector], {
									budget: "30 seconds",
									to: 700,
									onProgress: (p) => {
										calls.push(p)
									},
								}),
								store
							)
							expect(report.head).toBe(700)
							expect(yield* checkpointOf(schema, projector.id)).toBe(700)
							expect(yield* appliedOf(schema)).toEqual({ rows: 700, most: 1 })
							expect(calls[0]).toEqual({ unit: projector.id, checkpoint: 0, head: 700 })
							expect(calls[calls.length - 1]).toEqual({ unit: projector.id, checkpoint: 700, head: 700 })
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.live(
		"a unit whose setup fails ends the run with the failure as its cause, and no step is taken",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* appendCounted(store, 100)
					yield* ProjectorTesting.withScratchSchema("backfill_setup", (schema) =>
						Effect.gen(function* () {
							const broken = Projector.for(registry)
								.withId("backfill_broken")
								.withName("Broken setup")
								.withSchema(schema)
								.freshness(Freshness.NEAR)
								.table("broken", ddl`CREATE TABLE broken (event_id TEXT PRIMARY KEY, n no_such_type NOT NULL)`)
								.events(["Counted"])
								.build()
							const calls: Array<Progress> = []
							const error = yield* Effect.flip(
								Effect.provide(
									Hosting.Backfill.run([broken], { budget: "30 seconds", onProgress: (p) => Effect.sync(() => calls.push(p)) }),
									store
								)
							)
							expect(error._tag).toBe("UnitIncomplete")
							expect(error.unit).toBe("backfill_broken")
							expect(error.cause).toBeDefined()
							expect(error.checkpoint).toBeUndefined()
							expect(error.message).toContain("its setup failed")
							expect((error.cause as { readonly _tag?: string })._tag).toBe("DeclarationUnreadable")
							expect(calls).toEqual([])
							expect(yield* checkpointOf(schema, "backfill_broken").pipe(Effect.orElseSucceed(() => 0))).toBe(0)
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)
})
