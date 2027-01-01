/**
 * #674 (RX02b): a schedule and a reaction to it over Postgres (`docs/architecture/queries.md` §8, DR-33). Two
 * processes, each with its own clients on one database, run the schedule (`Reaction.schedule`, one `DayStarted` per
 * period) and a reaction on its tag that records `DayClosed`, over one Postgres store and the Postgres cursor. Both
 * schedules record every period; the store holds one event per period, since each is stamped with its bucket's start
 * (`docs/spec/event-id.md` §5). One replica runs the reaction, so the run is called once per period. Runs with
 * `GES_PG_URL` set.
 */
import { expect, it } from "@effect/vitest"
import { Context, DateTime, Effect, Exit, Layer, Schema as S, Scope, Stream } from "effect"

import { describePg, pgLayer, pgUrl } from "../../../postgres/src/test/postgresFixtures.js"
import { Postgres } from "../../../postgres/src/index.js"
import { libraryDomains } from "../../../causalog/examples/library/registry.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import * as Causalog from "../../../causalog/src/index.js"
import * as Model from "../../../causalog/src/Model.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { StorageUnreachable } from "../../../causalog/src/StoreErrors.js"
import * as ProjectionPostgres from "../index.js"
import * as ProjectorTesting from "../testing.js"

const registry = Registry.define({
	...libraryDomains,
	Opening: {
		/** The library's day, here a second long: one event per period, whoever records it. */
		DayStarted: { payload: { bucket: S.String }, oneFactPer: ["bucket"] },
		/** The day's closing, recorded by the reaction to its start. */
		DayClosed: { payload: {}, backlinks: { day: "DayStarted" }, oneFactPer: "occurrence" },
	},
})

const { Command, Filter, Id } = Model.kit(registry)
const { Commands, Reaction } = Causalog

const CloseDay = Command.make("CloseDay", {
	description: "Records the closing of a day the library opened.",
	offline: false,
	input: { day: Id.existing("DayStarted") },
	emits: ["DayClosed"],
	handle: (input, chain) => chain.add("closed", { tag: "DayClosed", payload: {}, backlinks: { day: input.day } }),
})

/** The reaction key: 32 bytes. */
const KEY = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i)

type Ctx = Context.Context<any>

/** Opens `layer` over `context` in a scope of its own: `close` closes it. */
const open = <ROut, E, RIn>(layer: Layer.Layer<ROut, E, RIn>, context: Ctx) =>
	Effect.gen(function* () {
		const scope = yield* Scope.make()
		const built: Ctx = yield* Layer.buildWithScope(layer as Layer.Layer<any, any, any>, scope).pipe(Effect.provide(context))
		return { context: Context.merge(context, built), close: Scope.close(scope, Exit.void) }
	})

/** Runs `check` until it holds, 20 ms apart, at most `tries` times. */
const eventually = <A>(check: Effect.Effect<A, unknown, any>, holds: (a: A) => boolean, what: string, tries = 1_000) =>
	Effect.gen(function* () {
		for (let i = 0; i < tries; i++) {
			const value = yield* check
			if (holds(value)) return value
			yield* Effect.sleep("20 millis")
		}
		return yield* Effect.die(new Error(`never held: ${what}`))
	})

/** The stored events of `tag`, in the store's order. */
const eventsOf = (tag: "DayStarted" | "DayClosed") =>
	Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(Filter.tag(tag)))).pipe(
		Effect.map((events) => Array.from(events as Iterable<any>))
	)

describePg("a schedule over Postgres", () => {
	it.live.fails(
		"#674: a reaction to a schedule runs once per period over Postgres",
		() =>
			ProjectorTesting.withScratchSchema("reaction_schedule", (schema) =>
				Effect.gen(function* () {
					const tableName = `events_${schema}`
					/** Once armed, each replica's store fails the schedule's next append once, as a lost connection does. */
					const failure = { armed: false, failed: [] as Array<string> }
					const runs: Array<{ readonly replica: string; readonly day: string }> = []

					/** One process: its own clients, its store, its schedule and its reaction over the Postgres cursor. */
					const replica = (name: string) =>
						Effect.gen(function* () {
							const store = yield* open(
								Postgres.layer(registry, { tableName, livePollInterval: "200 millis" }).pipe(
									Layer.provideMerge(pgLayer({ applicationName: `schedule-${name}` }))
								),
								Context.empty() as Ctx
							)
							let failedHere = false
							const flaky = Layer.effect(
								EventStore,
								Effect.map(EventStore, (inner) => ({
									...inner,
									append: ((chain: any, options: any) =>
										Effect.suspend(() => {
											if (!failure.armed || failedHere) return inner.append(chain, options)
											failedHere = true
											failure.failed.push(name)
											return Effect.fail(new StorageUnreachable({ message: "the database restarts" }))
										})) as typeof inner.append,
								}))
							)
							// @ts-expect-error #674: not built yet
							const daily = Reaction.schedule("DayStarted", { events: registry, every: "1 second" })
							// @ts-expect-error #674: not built yet
							const schedules = yield* open(Reaction.layerSchedules([daily]).pipe(Layer.provide(flaky)), store.context)
							const close = Reaction.make("CloseDay", {
								on: Filter.tag("DayStarted"),
								from: "beginning",
								run: (day: any) =>
									Effect.andThen(
										Effect.sync(() => runs.push({ replica: name, day: day.id })),
										Commands.run(CloseDay, { day: day.id })
									),
							})
							const reactions = yield* open(
								Reaction.layer([close], { key: KEY }).pipe(
									Layer.provide(ProjectionPostgres.ReactionCursor.layer({ schema, pollInterval: "200 millis" })),
									Layer.provide(ProjectorTesting.layerFor(pgUrl!))
								),
								store.context
							)
							return { store, schedules, reactions }
						})

					const a = yield* replica("a")
					const b = yield* replica("b")
					const days = eventsOf("DayStarted").pipe(Effect.provide(a.store.context))
					const closed = eventsOf("DayClosed").pipe(Effect.provide(a.store.context))

					// Two periods in, each replica's next append fails once; then at least three periods more.
					yield* eventually(days, (d) => d.length >= 2, "two periods")
					failure.armed = true
					const armedAt = (yield* days).length
					yield* eventually(days, (d) => d.length >= armedAt + 3, "three periods more", 1_000)
					yield* a.schedules.close
					yield* b.schedules.close

					// The schedules closed: the reaction catches up, a DayClosed for each DayStarted.
					const started = yield* days
					yield* eventually(closed, (c) => c.length >= started.length, "a DayClosed per DayStarted")
					yield* Effect.sleep("1 second")
					const ended = yield* closed
					yield* a.reactions.close
					yield* b.reactions.close

					// The failure struck both replicas, so a period is there only if the schedule retried its append.
					expect(failure.failed.sort()).toEqual(["a", "b"])
					// One DayStarted per period: consecutive seconds from the first, none missing, none twice, each at its start.
					const first = Date.parse(started[0].payload.bucket)
					expect(first % 1_000).toBe(0)
					expect(started.map((day: any) => day.payload.bucket)).toEqual(
						started.map((_: any, i: number) => new Date(first + i * 1_000).toISOString())
					)
					for (const day of started) expect(DateTime.formatIso(day.occurredAt)).toBe(day.payload.bucket)
					// One DayClosed per period, and the reaction's run called once per period in all.
					expect(ended.length).toBe(started.length)
					expect(new Set(ended.map((c: any) => c.backlinks.day))).toEqual(new Set(started.map((day: any) => day.id)))
					expect(runs.length).toBe(started.length)
					expect(new Set(runs.map((run) => run.day))).toEqual(new Set(started.map((day: any) => day.id)))
					yield* a.store.close
					yield* b.store.close
				})
			).pipe(Effect.scoped, Effect.provide(ProjectorTesting.layer)) as Effect.Effect<void, unknown>,
		30_000
	)
})
