/**
 * #367 (G4a, RG-1): on SQLite a fold's `backlinks.<key>` selector is planned into SQL (`ReducerSql`) and answers as
 * the reference fold of the memory store does, over the same events.
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Option } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Model from "../../../causalog/src/Model.js"
import * as Queries from "../../../causalog/src/Queries.js"
import { ReducerSql } from "../../../causalog/src/ReducerSql.js"
import { BOOK, libraryRegistry, MARY } from "../../../causalog/src/test/libraryFixture.js"
import { Sqlite } from "../index.js"

const library = Model.kit(libraryRegistry)
const ALI = { name: "Ali" }
const BOOK2 = { title: "The Death and Life of Great American Cities", isbn: "978-0679741954" }
const at = (second: number) => DateTime.makeUnsafe(`2026-01-01T00:00:0${second}Z`)

/** #367's C2 events: two books, Mary and Ali; Mary borrows both, then Ali borrows the first. */
const seedLoans = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {}, occurredAt: at(0) })
			.add("book2", { tag: "BookAdded", payload: BOOK2, backlinks: {}, occurredAt: at(0) })
			.add("mary", { tag: "MemberRegistered", payload: MARY, backlinks: {}, occurredAt: at(0) })
			.add("ali", { tag: "MemberRegistered", payload: ALI, backlinks: {}, occurredAt: at(0) })
			.add("loan1", (c) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: c.refs.book, member: c.refs.mary }, occurredAt: at(1) }))
			.add("loan2", (c) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: c.refs.book2, member: c.refs.mary }, occurredAt: at(2) }))
			.add("loan3", (c) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: c.refs.book, member: c.refs.ali }, occurredAt: at(3) }))
	)
	return ids
})

const sqliteLayer = Sqlite.layer(libraryRegistry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))

/** The store's `ReducerSql`, counting the statements it answers: a fold SQLite planned, not one it folded by reference. */
const countingSql = (calls: { n: number }) =>
	Layer.effect(
		ReducerSql,
		Effect.map(ReducerSql, (inner) => ({
			answer: (...args: Parameters<typeof inner.answer>) => {
				calls.n++
				return inner.answer(...args)
			},
		}))
	) as unknown as Layer.Layer<ReducerSql>

type Row = { readonly loan: string; readonly book: string }
const byLoan = (rows: ReadonlyArray<Row>) => [...rows].sort((a, b) => (a.loan < b.loan ? -1 : 1))

describe("#367: backlinks.<key> on SQLite", () => {
	it.effect.fails("#367: the SQL fold reads backlinks.<key> as the reference fold does", () =>
		Effect.gen(function* () {
			// @ts-expect-error #367: not built yet
			const Borrowers = library.Query.make("Borrowers", { description: "q", params: {}, sources: () => library.Filter.tag("BookLoaned"), fold: (f) => f.all({ last: f.latest("BookLoaned", "backlinks.member"), members: f.set("BookLoaned", "backlinks.member") }) })
			// @ts-expect-error #367: not built yet
			const LoanRows = library.Query.make("LoanRows", { description: "q", params: {}, sources: () => library.Filter.tag("BookLoaned"), fold: (f) => f.list({ loan: "id", book: "backlinks.book" }) })

			const answers = Effect.gen(function* () {
				const ids = yield* seedLoans
				const sql = yield* Effect.serviceOption(ReducerSql)
				const calls = { n: 0 }
				const borrowers = (yield* Queries.run(Borrowers, {}).pipe(Option.isSome(sql) ? Effect.provide(countingSql(calls)) : (self) => self)).value
				return {
					ids,
					sql: Option.isSome(sql),
					statements: calls.n,
					borrowers,
					rows: byLoan((yield* Queries.run(LoanRows, {})).value as ReadonlyArray<Row>),
				}
			})
			const onSqlite = yield* answers.pipe(Effect.provide(sqliteLayer))
			const inMemory = yield* answers.pipe(Effect.provide(Memory.layer(libraryRegistry)))

			// SQLite answers Borrowers with a statement it planned; the memory store folds by reference. LoanRows is an
			// f.list, which Queries.run never plans, so SQLite folds it by reference too: it checks the read events.
			expect([onSqlite.sql, inMemory.sql]).toEqual([true, false])
			expect(onSqlite.statements).toBeGreaterThan(0)
			// The same events have the same ids in both stores.
			expect(onSqlite.ids).toEqual(inMemory.ids)
			const { ids } = inMemory
			expect(onSqlite.borrowers).toEqual(inMemory.borrowers)
			expect(onSqlite.rows).toEqual(inMemory.rows)
			// And both are #367's C2 answers.
			expect(inMemory.borrowers).toEqual({ last: Option.some(ids.ali), members: [ids.mary, ids.ali].sort() })
			expect(inMemory.rows).toEqual(
				byLoan([
					{ loan: ids.loan1, book: ids.book },
					{ loan: ids.loan2, book: ids.book2 },
					{ loan: ids.loan3, book: ids.book },
				])
			)
		})
	)
})
