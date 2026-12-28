/**
 * #537 (G6f: ST-1, ST-8): the SQLite store's reads. A `query` or `queryEncoded` reads when its stream runs, with
 * one SELECT from the events table a run, and none when it is built; `findById` looks the event up by id (and in
 * the alias table), never by scanning. A spy on `Statement.CurrentTransformer`, provided around each read, records
 * the SQL of every statement it runs.
 */
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, Option, Schema as S, Stream } from "effect"
import * as Statement from "effect/sql/Statement"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import * as Filter from "../../../causalog/src/Filter.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { Sqlite } from "../index.js"

import type { StoredEvent } from "../../../causalog/src/Event.js"
import type { EncodedEventNode, Resolved } from "../../../causalog/src/EventStore.js"
import type { PositionFromAnotherInstance } from "../../../causalog/src/Position.js"
import type { EventTagMismatched, ReadFailure, StorageFailure } from "../../../causalog/src/StoreErrors.js"

const registry = Registry.define({
	Test: {
		Ping: { payload: { n: S.Number }, oneFactPer: ["n"] },
		Pong: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

type Reg = typeof registry

const pings = Filter.tag(registry, "Ping")

/** The SQLite store of the registry over a fresh in-memory database, with the table named `tableName` when given. */
const sqlite = (tableName?: string) =>
	Layer.fresh(
		Layer.provideMerge(
			tableName === undefined ? Sqlite.layer(registry) : Sqlite.layer(registry, { tableName }),
			SqliteClient.layer({ filename: ":memory:" })
		)
	)

const append = (tag: "Ping" | "Pong", n: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(registry).add("event", { tag, payload: { n }, backlinks: {} }))
	)

/** Runs `effect` with a spy on every statement, and answers its result and the SQL of each statement it ran. */
const spied = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const statements: Array<string> = []
		const result = yield* effect.pipe(
			Effect.provideService(Statement.CurrentTransformer, (statement) => {
				statements.push(statement.compile()[0])
				return Effect.succeed(statement)
			})
		)
		return { result, statements }
	})

/** Whether `sql` reads the table `table` itself (not `<table>_aliases`), quoted or not. */
const readsTable = (sql: string, table: string) => new RegExp(`\\bFROM\\s+"?${table}"?(?![\\w"])`, "i").test(sql)

/** The statements among `statements` that select from `table`. */
const selectsFrom = (statements: ReadonlyArray<string>, table: string) =>
	statements.filter((sql) => /^\s*SELECT\b/i.test(sql) && readsTable(sql, table))

/** Whether `sql` selects from `table` by id: `WHERE id = ?` and no other condition on the rows. */
const selectsById = (sql: string, table: string) =>
	readsTable(sql, table) && /\bWHERE\s+id\s*=\s*\?\s*$/i.test(sql.trim()) && !/\btag\b\s*=/i.test(sql)

/** The payloads' `n` of a read's events, in order. */
const ns = (events: Iterable<{ readonly payload: { readonly n: number } }>) => Array.from(events, (e) => e.payload.n)

describe("#537: the SQLite store's reads", () => {
	it.effect.fails("#537: a SQLite query reads when its stream runs, once a run", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const store = yield* EventStore
				yield* append("Ping", 1)
				yield* append("Ping", 2)

				const built = yield* spied(
					Effect.sync(() => {
						// @ts-expect-error #537: not built yet
						const read: Stream.Stream<StoredEvent<Reg, "Ping">, ReadFailure | PositionFromAnotherInstance> = store.query(pings)
						return read
					})
				)
				const read = built.result
				expect(selectsFrom(built.statements, "events")).toEqual([])

				const firstRun = yield* spied(Stream.runCollect(read))
				expect(selectsFrom(firstRun.statements, "events")).toHaveLength(1)
				expect(ns(firstRun.result)).toEqual([1, 2])

				yield* append("Ping", 3)
				const secondRun = yield* spied(Stream.runCollect(read))
				expect(selectsFrom(secondRun.statements, "events")).toHaveLength(1)
				expect(ns(secondRun.result)).toEqual([1, 2, 3])
			}).pipe(Effect.provide(sqlite()))

			yield* Effect.gen(function* () {
				const store = yield* EventStore
				yield* append("Ping", 1)
				const second = yield* append("Ping", 2)
				yield* append("Ping", 3)

				const built = yield* spied(
					Effect.sync(() => {
						// @ts-expect-error #537: not built yet
						const read: Stream.Stream<EncodedEventNode<"Ping">, StorageFailure | PositionFromAnotherInstance> = store.queryEncoded(pings, { upTo: second.position })
						return read
					})
				)
				const read = built.result
				expect(built.statements).toEqual([])

				for (let run = 0; run < 2; run++) {
					const ran = yield* spied(Stream.runCollect(read))
					expect(selectsFrom(ran.statements, "ledger")).toHaveLength(1)
					expect(Array.from(ran.result, (e) => e.encodedPayload)).toEqual([{ n: 1 }, { n: 2 }])
				}
			}).pipe(Effect.provide(sqlite("ledger")))
		})
	)

	it.effect.fails("#537: a SQLite findById looks up by id, and never scans", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const store = yield* EventStore
				const pingId = (yield* append("Ping", 1)).ids.event
				yield* append("Pong", 2)

				// @ts-expect-error #537: not built yet
				const absentRead: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById("bafkreinotheld")
				const absent = yield* spied(absentRead)
				expect(absent.result).toEqual(Option.none())
				expect(absent.statements.length).toBeGreaterThan(0)
				expect(absent.statements.filter((sql) => !selectsById(sql, "events") && !readsTable(sql, "events_aliases"))).toEqual([])
				expect(absent.statements.filter((sql) => selectsById(sql, "events"))).toHaveLength(1)

				// @ts-expect-error #537: not built yet
				const heldRead: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(pingId)
				expect(Option.getOrThrow(yield* heldRead).payload).toEqual({ n: 1 })

				const getFailure = yield* Effect.flip(store.getById(pingId, "Pong"))
				expect(getFailure).toMatchObject({ _tag: "EventTagMismatched", id: pingId, expectedTag: "Pong", actualTag: "Ping" })
				// @ts-expect-error #537: not built yet
				const mismatched: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(pingId, "Pong")
				expect(yield* Effect.flip(mismatched)).toEqual(getFailure)
			}).pipe(Effect.provide(sqlite()))

			yield* Effect.gen(function* () {
				const store = yield* EventStore
				yield* append("Ping", 1)

				// @ts-expect-error #537: not built yet
				const absentRead: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById("bafkreinotheld")
				const absent = yield* spied(absentRead)
				expect(absent.result).toEqual(Option.none())
				expect(absent.statements.filter((sql) => !selectsById(sql, "ledger") && !readsTable(sql, "ledger_aliases"))).toEqual([])
				expect(absent.statements.filter((sql) => selectsById(sql, "ledger"))).toHaveLength(1)
				expect(absent.statements.some((sql) => readsTable(sql, "events") || readsTable(sql, "events_aliases"))).toBe(false)
			}).pipe(Effect.provide(sqlite("ledger")))
		})
	)
})
