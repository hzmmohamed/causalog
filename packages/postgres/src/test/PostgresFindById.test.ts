/**
 * The Postgres store's `findById` is a lookup by id, never a scan: of a table holding many events, every statement
 * it runs reads the events table by id (`WHERE id = ANY(…)`, the batched lookup) or reads its alias table, and it
 * decodes the one event asked for and none for an id the table does not hold. A read of the tag, the control, scans
 * the table and decodes every event.
 */
import { SqlClient, Statement } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema as S, SchemaTransformation, Stream } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import * as Filter from "../../../causalog/src/Filter.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { Postgres } from "../index.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

const TABLE = "find_by_id_events"

/** Payload decodes run so far, by {@link CountedNumber}. */
const decodes = { count: 0 }

/** A number stored as a string, counting its decodes. */
const CountedNumber = S.String.pipe(
	S.decodeTo(
		S.Number,
		SchemaTransformation.transform({
			decode: (s: string) => {
				decodes.count += 1
				return Number(s)
			},
			encode: (n: number) => String(n),
		})
	)
)

const registry = Registry.define({
	Test: {
		Ping: { payload: { n: CountedNumber }, oneFactPer: ["n"] },
		Pong: { payload: { n: CountedNumber }, oneFactPer: ["n"] },
	},
})

/** A Postgres store on its own table, emptied every time the layer builds. */
const store = Postgres.layer(registry, { tableName: TABLE }).pipe(
	Layer.provideMerge(TestSqlLayer),
	Layer.tap((context) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* sql`DELETE FROM ${sql(TABLE)}`
		}).pipe(Effect.provide(context), Effect.orDie)
	)
)

const append = (tag: "Ping" | "Pong", n: number) =>
	Effect.flatMap(EventStore, (events) =>
		events.append(DraftEventChain.make(registry).add("event", { tag, payload: { n: String(n) }, backlinks: {} }))
	)

/** Whether `sql` reads the events table itself (not `<table>_aliases`), quoted or not. */
const readsEvents = (sql: string) => new RegExp(`\\bFROM\\s+"?${TABLE}"?(?![\\w"])`, "i").test(sql)
/** Whether `sql` reads the alias table. */
const readsAliases = (sql: string) => sql.includes(`${TABLE}_aliases`)
/** Whether `sql` selects events by id and by nothing else. */
const byId = (sql: string) =>
	readsEvents(sql) && /\bWHERE\s+id\s*=\s*(ANY\(|\$1\s*$)/i.test(sql.trim()) && !/\btag\b\s*=/i.test(sql)

/** What `effect` ran: the SQL of each statement and the payloads it decoded; and its result. */
const spied = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const statements: Array<string> = []
		const before = decodes.count
		const result = yield* effect.pipe(
			Effect.provideService(Statement.CurrentTransformer, (statement) => {
				statements.push(statement.compile()[0])
				return Effect.succeed(statement)
			})
		)
		return { result, statements, decodes: decodes.count - before }
	})

/** The statements among `statements` that read the events table some other way than by id (the alias table is read by old id). */
const scans = (statements: ReadonlyArray<string>) => statements.filter((sql) => readsEvents(sql) && !byId(sql))

describePg("Postgres findById: a lookup by id", () => {
	it.effect(
		"reads the events table by id and decodes the one event asked for, and none for an absent id",
		() =>
			Effect.gen(function* () {
				const events = yield* EventStore
				const ids: Array<string> = []
				for (let n = 1; n <= 20; n++) ids.push((yield* append("Ping", n)).ids.event)
				const pong = (yield* append("Pong", 99)).ids.event

				// Control: a read of the tag scans the table and decodes every event, so the spies can see a scan.
				const scan = yield* spied(Stream.runCollect(events.query(Filter.tag(registry, "Ping"))))
				expect(scan.decodes).toBe(20)
				expect(scan.statements.filter((sql) => readsEvents(sql) && !byId(sql))).toHaveLength(1)

				const absent = yield* spied(events.findById("bafkreinotheld"))
				expect(absent.result).toEqual(Option.none())
				expect(absent.decodes).toBe(0)
				expect(absent.statements.filter(byId)).toHaveLength(1)
				expect(scans(absent.statements)).toEqual([])

				const absentPing = yield* spied(events.findById("bafkreinotheld", "Ping"))
				expect(absentPing.result).toEqual(Option.none())
				expect(scans(absentPing.statements)).toEqual([])

				const held = yield* spied(events.findById(ids[7]!))
				expect(Option.getOrThrow(held.result).payload).toEqual({ n: 8 })
				expect(held.decodes).toBe(1)
				expect(scans(held.statements)).toEqual([])

				const tagged = yield* spied(events.findById(ids[3]!, "Ping"))
				expect(Option.getOrThrow(tagged.result).payload).toEqual({ n: 4 })
				expect(scans(tagged.statements)).toEqual([])

				const mismatched = yield* spied(Effect.flip(events.findById(pong, "Ping")))
				expect(mismatched.result).toMatchObject({ _tag: "EventTagMismatched", id: pong, expectedTag: "Ping", actualTag: "Pong" })
				expect(scans(mismatched.statements)).toEqual([])
			}).pipe(Effect.provide(store)),
		30_000
	)
})
