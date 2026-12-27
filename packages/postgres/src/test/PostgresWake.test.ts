/**
 * The Postgres store and the `Wake` port (L03, #207): `onAppended` is given a
 * `Wake.Signal` (L03-1) after the append's commit, and nothing it does fails
 * the append. A store that LISTENs needs no Wake (L03-2).
 */
import { SqlClient } from "effect/sql"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Queue, Schedule, Schema as S, Sink, Stream } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import * as Store from "../../../causalog/src/store.js"
import { Postgres, type PostgresStoreOptions } from "../index.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

const registry = Registry.define({
	Test: {
		Note: { payload: { n: S.Number }, oneFactPer: ["n"] },
		Scan: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

type Tag = "Note" | "Scan"

/** What the test uses of a wake: the port's `notify`. */
interface Notifies {
	readonly notify: (signal: {
		readonly position: Store.Position
		readonly tags: ReadonlyArray<string>
	}) => Effect.Effect<void>
}

/** A chain of one event per item. */
const chainOf = (items: ReadonlyArray<readonly [Tag, number]>) =>
	DraftEventChain.concat(
		items.map(([tag, n]) => DraftEventChain.make(registry).add({ tag, payload: { n }, backlinks: {} }))
	)

const appendChain = (items: ReadonlyArray<readonly [Tag, number]>) =>
	Effect.flatMap(EventStore, (store) => store.append(chainOf(items)))

/** The store on a table of its own, emptied first. */
/**
 * A store on `table`, emptied as it builds: the serverless one over the layout `Postgres.migrate` applied first,
 * or, with `live`, `Postgres.layer`.
 */
const storeLayer = (table: string, options: Omit<PostgresStoreOptions, "tableName">, live = false) =>
	(live
		? Postgres.layer(registry, { tableName: table, ...options })
		: Postgres.layerServerless(registry, { tableName: table, ...options }).pipe(
				Layer.provide(Layer.effectDiscard(Postgres.migrate({ tableName: table })))
			)
	).pipe(
		Layer.provideMerge(TestSqlLayer),
		Layer.tap((context) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql`DELETE FROM ${sql(table)}`
			}).pipe(Effect.provide(context), Effect.orDie)
		)
	)

/** What the table holds: each row's tag and payload's n, in sequence order, and the last sequence number. */
const held = (table: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ tag: string; n: number; seq: number }>`
			SELECT tag, (payload->>'n')::int AS n, sequence_number::float8 AS seq
			FROM ${sql(table)} ORDER BY sequence_number
		`.withoutTransform.pipe(
			Effect.map((rows) => ({
				events: rows.map((r) => [r.tag, r.n] as const),
				last: rows.at(-1)?.seq ?? 0,
			}))
		)
	)

/** Waits (real time, at most 3 s) until `ready` holds. */
const eventually = (ready: () => boolean) =>
	Effect.suspend(() => (ready() ? Effect.void : Effect.fail("not yet" as const))).pipe(
		Effect.retry({ schedule: Schedule.spaced("20 millis"), times: 150 }),
		Effect.orElseSucceed(() => undefined)
	)

describePg("Postgres store: the Wake port (#207)", () => {
	it.live(
		"#207: an append succeeds when its wake fails",
		() =>
			Effect.gen(function* () {
				const chain = [
					["Note", 1],
					["Note", 2],
					["Note", 3],
				] as const

				// A wake whose near sink fails every send: the append succeeds, and the store holds its events.
				let nearSends = 0
				const failing = Sink.forEach((_message: string) =>
					Effect.suspend(() => {
						nearSends++
						return Effect.fail(new Error("the queue refuses"))
					})
				)
				const wake: Notifies = Store.Wake.fromSinks({
					near: failing,
					now: Sink.drain,
					debounce: "2 seconds",
					interactiveTags: ["Scan"],
				})
				const failsLayer = storeLayer("wake_fails_events", { onAppended: wake.notify })
				const fails = yield* Effect.gen(function* () {
					const exit = yield* Effect.exit(appendChain(chain))
					yield* eventually(() => nearSends > 0)
					return { exit: exit._tag, held: (yield* held("wake_fails_events")).events }
				}).pipe(
					Effect.provide(failsLayer)
				)
				expect(fails).toEqual({ exit: "Success", held: chain })
				// The wake ran: its sink was sent the append, and failed.
				expect(nearSends).toBeGreaterThan(0)

				// An onAppended that dies: the append succeeds too.
				const dies = yield* Effect.gen(function* () {
					const exit = yield* Effect.exit(appendChain(chain))
					return { exit: exit._tag, held: (yield* held("wake_dies_events")).events }
				}).pipe(
					Effect.provide(
						storeLayer("wake_dies_events", {
														onAppended: () => Effect.die(new Error("the hook dies")),
						})
					)
				)
				expect(dies).toEqual({ exit: "Success", held: chain })

				// A recording onAppended: one signal per append, after its commit, with the chain's tags and the
				// append's last position.
				const signals: Array<{ readonly position: string; readonly tags: ReadonlyArray<string> }> = []
				const record = (signal: Store.Wake.Signal) => Effect.sync(() => void signals.push(signal))
				const recorded = yield* Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					// Inside an outer transaction: nothing is signalled until it commits.
					const beforeCommit = yield* sql.withTransaction(
						Effect.andThen(
							appendChain([
								["Note", 10],
								["Scan", 11],
								["Note", 12],
							]),
							Effect.sync(() => signals.length)
						)
					)
					const first = (yield* held("wake_records_events")).last
					const afterFirst = signals.length
					yield* appendChain([["Scan", 20]])
					const second = (yield* held("wake_records_events")).last
					return { beforeCommit, afterFirst, first, second }
				}).pipe(
					Effect.provide(
						storeLayer("wake_records_events", {
														onAppended: record,
						})
					)
				)
				expect(recorded.beforeCommit).toBe(0)
				expect(recorded.afterFirst).toBe(1)
				expect(signals.map((s) => ({ position: s.position, tags: [...new Set(s.tags)].sort() }))).toEqual([
					{ position: Store.sequencePosition(recorded.first), tags: ["Note", "Scan"] },
					{ position: Store.sequencePosition(recorded.second), tags: ["Scan"] },
				])

				// Control (L03-2): a store that LISTENs, with no onAppended, delivers an append to a live
				// subscriber within 3 seconds.
				const delivered = yield* Effect.scoped(
					Effect.gen(function* () {
						const store = yield* EventStore
						const notes = makeLineageEventFilter(registry, "Note", { lineage: {} })
						const stream = yield* store.subscribe(notes, { from: "now" })
						const seen = yield* Queue.unbounded<number>()
						yield* Stream.runForEach(stream, (d) =>
							Queue.offer(seen, (d.event.payload as { n: number }).n)
						).pipe(Effect.forkScoped)
						yield* appendChain([["Note", 30]])
						return yield* Queue.take(seen).pipe(Effect.timeout("3 seconds"))
					})
				).pipe(Effect.provide(storeLayer("wake_live_events", {}, true)))
				expect(delivered).toBe(30)
			}),
		30_000
	)

	it.live(
		"an onAppended that throws when called does not roll the append back",
		() =>
			Effect.gen(function* () {
				const chain = [
					["Note", 1],
					["Scan", 2],
				] as const
				let calls = 0
				// Not an Effect that fails: the hook itself throws, before it returns one.
				const throwing = (_signal: Store.Wake.Signal): Effect.Effect<void> => {
					calls++
					throw new Error("the hook throws")
				}
				const outcome = yield* Effect.gen(function* () {
					const exit = yield* Effect.exit(appendChain(chain))
					return { exit: exit._tag, held: (yield* held("wake_throws_events")).events }
				}).pipe(
					Effect.provide(storeLayer("wake_throws_events", { onAppended: throwing }))
				)
				expect(outcome).toEqual({ exit: "Success", held: chain })
				// It was called, after the commit.
				expect(calls).toBe(1)
			}),
		30_000
	)
})
