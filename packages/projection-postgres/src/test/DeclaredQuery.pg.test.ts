/**
 * #203 (Q08): a declared projector read as a query. `Projector.query(projector, name, { params, read, answer?,
 * materialize? })` turns a declared projector's tables into a core `Query` that `Queries.run` answers at the
 * projector's checkpoint, kept by `Warm.layer` (`alwaysWarm()` by default). The query is fingerprinted by the
 * projector's declaration and its name and parameters, never by the read function (DR-76), and without a layer that
 * keeps it `Queries.run` refuses it with `QueryUnserved { query }`. Postgres tests run with `GES_PG_URL` set.
 *
 * The fixture is the library: a projector that keeps the books and the open loans (a loan's row is deleted by its
 * return). The reference answers are core queries (`Query.make`) over the same events, run at the declared answer's
 * frontier.
 *
 * A projector is made to lag as in #204's tests: another connection holds a lock on its open-loans table, so it cannot
 * write the loans appended after the lock, and its checkpoint stays where it was until the lock goes. The lock is
 * EXCLUSIVE rather than #204's ACCESS EXCLUSIVE: it refuses the projector's writes but not a read, so the query can
 * still be answered from the table while the projector lags.
 */
import { describe, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Cause, Clock, Context, DateTime, Deferred, Duration, Effect, Exit, Layer, Logger, Option, Schedule, Schema, Stream } from "effect"

import { describePg, pgLayer } from "../../../postgres/src/test/postgresFixtures.js"
import { Postgres } from "../../../postgres/src/index.js"
import * as Causalog from "../../../causalog/src/index.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { decodePosition } from "../../../causalog/src/Position.js"
import { queryKit } from "../../../causalog/src/Query.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { WarmFolds } from "../../../causalog/src/WarmFolds.js"
import { del, stamp, upsert } from "../../../projection/src/Intent.js"
import { ddl } from "../../../projection/src/Ddl.js"
import { Freshness } from "../../../projection/src/Freshness.js"
import { quoteIdent } from "../../../projection/src/SqlText.js"
import { Projector } from "../Builder.js"
import * as ProjectionPostgres from "../index.js"

import type { Scope } from "effect"
import type { Position } from "../../../causalog/src/Position.js"
import type { AnyEvent } from "../Lookup.js"
import type { Intent } from "../SqlIntent.js"

const connection = pgLayer({ maxConnections: 8, applicationName: "declared-query-it" })

const kit = queryKit(libraryRegistry)

const backlink = (e: AnyEvent, key: string) => (e.backlinks as Readonly<Record<string, string>>)[key] ?? ""

// ============================================================================
// The declared projector and its reads
// ============================================================================

/**
 * The library's books and open loans, in `schema`. With `dueColumn`, the open-loans table has one column more: a
 * changed declaration, for the fingerprint.
 */
const libraryProjector = (schema: string, options: { readonly dueColumn?: boolean } = {}) =>
	Projector.for(libraryRegistry)
		.withId("library_loans")
		.withName("Library loans")
		.withSchema(schema)
		.freshness(Freshness.ANALYTIC)
		.table("books", ddl`CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT NOT NULL, isbn TEXT NOT NULL)`, {
			lww: ["row"],
		})
		.table(
			"open_loans",
			options.dueColumn === true
				? ddl`CREATE TABLE open_loans (id TEXT PRIMARY KEY, book_id TEXT NOT NULL, member_id TEXT NOT NULL, due_at TIMESTAMPTZ)`
				: ddl`CREATE TABLE open_loans (id TEXT PRIMARY KEY, book_id TEXT NOT NULL, member_id TEXT NOT NULL)`,
			{ lww: ["row"] }
		)
		.events(["BookAdded", "BookLoaned", "BookReturned"])
		.on("BookAdded", (e) =>
			Effect.succeed<ReadonlyArray<Intent>>([
				upsert("books", { id: e.id }, { title: e.payload.title, isbn: e.payload.isbn }, stamp(e), { insert: {} }),
			])
		)
		.on("BookLoaned", (e) =>
			Effect.succeed<ReadonlyArray<Intent>>([
				upsert(
					"open_loans",
					{ id: e.id },
					{ book_id: backlink(e as never, "book"), member_id: backlink(e as never, "member") },
					stamp(e),
					{ insert: {} }
				),
			])
		)
		.on("BookReturned", (e) =>
			Effect.succeed<ReadonlyArray<Intent>>([del("open_loans", { id: backlink(e as never, "loan") }, stamp(e))])
		)
		.build()

/** The book's open loans, from the projector's table: their ids, in order. */
const openLoansRead =
	(schema: string) =>
	({ book }: { readonly book: string }) =>
		Effect.flatMap(SqlClient.SqlClient, (sql) =>
			sql
				.unsafe<{ readonly id: string }>(
					`SELECT id FROM ${quoteIdent(schema)}.open_loans WHERE book_id = $1 ORDER BY id`,
					[book]
				)
				.withoutTransform.pipe(Effect.map((rows) => rows.map((r) => r.id)))
		)

/** The same read, its body written another way (DR-76: a function is not hashed). */
const openLoansReadRewritten =
	(schema: string) =>
	({ book }: { readonly book: string }) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const rows = yield* sql.unsafe<{ readonly loan: string }>(
				`SELECT o.id AS loan FROM ${quoteIdent(schema)}.open_loans AS o WHERE o.book_id = $1 ORDER BY 1`,
				[book]
			).withoutTransform
			return rows.map((r) => r.loan)
		})

/** How many books the projector's table holds. */
const bookCountRead = (schema: string) => () =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{ readonly n: number }>(`SELECT count(*)::int AS n FROM ${quoteIdent(schema)}.books`)
			.withoutTransform.pipe(Effect.map((rows) => rows[0]!.n))
	)

// ============================================================================
// The reference queries
// ============================================================================

/** The book's open loans, folded from its loans and their returns. */
const referenceOpenLoans = kit.Query.make("ReferenceOpenLoansOf", {
	description: "A book's open loans, as a fold over its loans and returns.",
	params: { book: kit.Id("BookAdded") },
	sources: ({ book }) =>
		kit.Filter.or(
			kit.Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
			kit.Filter.tag("BookReturned").tracesTo(book, { via: "loan.book" })
		),
	fold: (f) => f.set("BookLoaned", "id").exclude("BookReturned", "loan"),
	bound: { events: 1000 },
})

/** How many books were added. */
const referenceBookCount = kit.Query.make("ReferenceBookCount", {
	description: "How many books were added, as a fold.",
	params: {},
	sources: () => kit.Filter.tag("BookAdded"),
	fold: (f) => f.count(),
	bound: { events: 1000 },
})

/** A set of ids (or a list of them) as a sorted list: the two engines' answers compare so. */
const sorted = (ids: unknown): ReadonlyArray<string> => [...(ids as Iterable<string>)].sort()

// ============================================================================
// Histories
// ============================================================================

/**
 * One event of a chain: its backlinks name an earlier event of the chain by its name, or a stored id. `at` is its
 * `occurredAt`, in seconds after a fixed start: a return's delete outranks its loan's row only when it is later (a
 * row's stamp is its event's time, then its id).
 */
interface Step {
	readonly name: string
	readonly at: number
	readonly tag: "BookAdded" | "MemberRegistered" | "BookLoaned" | "BookReturned"
	readonly payload: object
	readonly backlinks?: Readonly<Record<string, string>>
}

const start = DateTime.makeUnsafe("2026-10-01T00:00:00Z")

/** Appends `steps` as one chain; the ids by name, and the position after the chain. */
const appendSteps = (store: Context.Context<EventStore>, steps: ReadonlyArray<Step>) =>
	Effect.provide(
		Effect.flatMap(EventStore, (s) => {
			let chain = DraftEventChain.make(libraryRegistry) as never as { add: (k: string, f: unknown) => unknown }
			for (const step of steps)
				chain = chain.add(step.name, (ctx: { refs: Readonly<Record<string, string>> }) => ({
					tag: step.tag,
					payload: step.payload,
					occurredAt: DateTime.add(start, { seconds: step.at }),
					backlinks: Object.fromEntries(
						Object.entries(step.backlinks ?? {}).map(([k, v]) => [k, ctx.refs[v] ?? v])
					),
				})) as typeof chain
			return s.append(chain as never)
		}),
		store
	).pipe(
		Effect.map((r) => ({
			ids: (r as { readonly ids: Readonly<Record<string, string>> }).ids,
			position: (r as { readonly position: Position }).position,
		}))
	)

/**
 * Three books and six members; book a lent four times (to m0 to m3) and b once (to m0); a's loan to m0 returned.
 * Book a has 3 open loans, b 1, c none.
 */
const seed: ReadonlyArray<Step> = [
	...["a", "b", "c"].map(
		(b, i): Step => ({ name: b, at: i, tag: "BookAdded", payload: { title: `Book ${b}`, isbn: `isbn-${b}` } })
	),
	...[0, 1, 2, 3, 4, 5].map(
		(i): Step => ({ name: `m${i}`, at: 10 + i, tag: "MemberRegistered", payload: { name: `Member ${i}` } })
	),
	...[0, 1, 2, 3].map(
		(i): Step => ({ name: `a${i}`, at: 20 + i, tag: "BookLoaned", payload: {}, backlinks: { book: "a", member: `m${i}` } })
	),
	{ name: "b0", at: 30, tag: "BookLoaned", payload: {}, backlinks: { book: "b", member: "m0" } },
	{ name: "ret", at: 40, tag: "BookReturned", payload: {}, backlinks: { loan: "a0" } },
]

// ============================================================================
// Postgres helpers (as #204's tests)
// ============================================================================

/** A scratch schema, dropped first if a run before left it. */
const scratch = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			.pipe(Effect.andThen(sql.unsafe(`CREATE SCHEMA ${quoteIdent(schema)}`)))
	)

/** The sequence number of a position. */
const seqOf = (position: Position) => Option.getOrThrow(decodePosition(position)).seq

/** The store's head, as a sequence number. */
const headOf = (store: Context.Context<EventStore>) =>
	Effect.provide(
		Effect.flatMap(EventStore, (s) => s.captureContext({})).pipe(Effect.map(({ at }) => seqOf(at))),
		store
	)

/** The checkpoint of projector `id` in `schema`, as a sequence number; fails while it has none. */
const checkpointOf = (schema: string, id: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const [table] = yield* sql.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [
			`${quoteIdent(schema)}.projection_checkpoints`,
		]).withoutTransform
		if (table?.present !== true) return yield* Effect.fail("no checkpoint table yet")
		const [row] = yield* sql.unsafe<{ readonly n: string | number | bigint }>(
			`SELECT last_sequence_number AS n FROM ${quoteIdent(schema)}.projection_checkpoints WHERE projection_id = $1`,
			[id]
		).withoutTransform
		return row === undefined ? yield* Effect.fail(`no checkpoint for ${id} yet`) : Number(row.n)
	})

/** Waits until the checkpoint of projector `id` in `schema` is `seq`; fails after `within`. */
const checkpointReaches = (schema: string, id: string, seq: number, within: Duration.Input) =>
	checkpointOf(schema, id).pipe(
		Effect.flatMap((n) => (n === seq ? Effect.void : Effect.fail(`checkpoint ${n}, not yet at ${seq}`))),
		Effect.retry({ while: () => true, schedule: Schedule.spaced("50 millis") }),
		Effect.timeoutOrElse({ duration: within, orElse: () => Effect.fail(`the checkpoint did not reach ${seq} in time`) })
	)

/**
 * Takes an EXCLUSIVE lock on each of `tables` in `schema` (no writes, reads still run), on a connection of its own,
 * and holds it until the returned effect runs (or the scope closes).
 */
const lockTables = (schema: string, tables: ReadonlyArray<string>): Effect.Effect<Effect.Effect<void>, unknown, Scope.Scope> =>
	Effect.gen(function* () {
		const other = yield* Layer.build(pgLayer({ maxConnections: 1, applicationName: "declared-query-lock" }))
		const sql = Context.get(other, SqlClient.SqlClient)
		const locked = yield* Deferred.make<void>()
		const release = yield* Deferred.make<void>()
		const names = tables.map((t) => `${quoteIdent(schema)}.${quoteIdent(t)}`).join(", ")
		yield* sql
			.withTransaction(
				sql
					.unsafe(`LOCK TABLE ${names} IN EXCLUSIVE MODE`)
					.pipe(Effect.andThen(Deferred.succeed(locked, undefined)), Effect.andThen(Deferred.await(release)))
			)
			.pipe(Effect.forkScoped)
		yield* Deferred.await(locked)
		return Deferred.succeed(release, undefined).pipe(Effect.asVoid)
	})

/** An answer of `Queries.run`: its value and its frontier. */
interface Answered {
	readonly value: unknown
	readonly position: Position
}

/** `Queries.run` of `query` for `params` against `env`'s store and layer (`options` as `run` takes them). */
const runIn = (
	env: { readonly store: Context.Context<EventStore>; readonly warm: Context.Context<WarmFolds> },
	query: unknown,
	params: unknown,
	options?: Causalog.Queries.RunOptions
): Effect.Effect<Answered, unknown> =>
	Effect.suspend(
		() =>
			(Causalog.Queries.run as (q: unknown, p: unknown, o?: unknown) => Effect.Effect<Answered, unknown, never>)(
				query,
				params,
				options
			)
	).pipe(Effect.provide(env.warm), Effect.provide(env.store))

/** `Queries.run` of a reference query at `at`, against the store alone (no layer). */
const referenceAt = (store: Context.Context<EventStore>, query: unknown, params: unknown, at: Position) =>
	Effect.suspend(
		() =>
			(Causalog.Queries.run as (q: unknown, p: unknown, o?: unknown) => Effect.Effect<Answered, unknown, never>)(
				query,
				params,
				{ upTo: { position: at } }
			)
	).pipe(Effect.provide(store))

/**
 * A scratch store, and `Warm.layer` over the queries `queriesOf(schema)` makes, in a scope of its own (its projectors
 * stop before the schema is dropped); the schema dropped after.
 */
const withLayer = <A>(
	name: string,
	queriesOf: (schema: string) => ReadonlyArray<unknown>,
	body: (env: {
		readonly schema: string
		readonly store: Context.Context<EventStore>
		readonly warm: Context.Context<WarmFolds | ProjectionPostgres.Warm.WarmHealth>
		readonly model: Causalog.Model.Model
	}) => Effect.Effect<A, unknown, SqlClient.SqlClient | Scope.Scope>
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const table = `events_declared_query_${name}`
		const schema = `zz_projtest_declared_query_${name}`
		const store = yield* Layer.build(Postgres.layer(libraryRegistry, { tableName: table }))
		yield* sql.unsafe(`DELETE FROM ${quoteIdent(table)}`)
		yield* scratch(schema)
		const model = Causalog.Model.make("Library", {
			events: libraryRegistry,
			commands: [],
			queries: queriesOf(schema) as never,
		})
		yield* Effect.scoped(
			Effect.gen(function* () {
				const warm = yield* Layer.build(ProjectionPostgres.Warm.layer(model, { schema })).pipe(Effect.provide(store))
				return yield* body({ schema, store, warm, model })
			})
		)
		yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
	}).pipe(Effect.scoped, Effect.provide(connection))

const PROJECTOR = "library_loans"

describePg("#203 declared projectors as queries", () => {
	it.live(
		"#203: a declared projector read as a query answers from its tables at its checkpoint",
		() =>
			Effect.gen(function* () {
				const makeQueries = (schema: string) => {
					const library = libraryProjector(schema)
					const openLoans = ProjectionPostgres.Projector.query(library, "OpenLoansOf", {
						params: { book: kit.Id("BookAdded") },
						read: openLoansRead(schema),
					})
					const bookCount = ProjectionPostgres.Projector.query(library, "BookCount", {
						params: {},
						read: bookCountRead(schema),
					})
					return [openLoans, bookCount]
				}
				yield* withLayer("answers", makeQueries, (env) =>
					Effect.gen(function* () {
						const [openLoans, bookCount] = env.model.queries as unknown as ReadonlyArray<unknown>
						// 4 loans and 1 return (and the books and members), then the checkpoint at the head.
						const { ids } = yield* appendSteps(env.store, seed)
						const head = yield* headOf(env.store)
						yield* checkpointReaches(env.schema, PROJECTOR, head, "10 seconds")

						// The book's 3 open loans, at the checkpoint (the head), as the reference fold has them there.
						const a = yield* runIn(env, openLoans, { book: ids["a"] })
						expect(sorted(a.value)).toEqual(sorted([ids["a1"], ids["a2"], ids["a3"]]))
						expect(seqOf(a.position)).toBe(yield* checkpointOf(env.schema, PROJECTOR))
						expect(seqOf(a.position)).toBe(head)
						const aReference = yield* referenceAt(env.store, referenceOpenLoans, { book: ids["a"] }, a.position)
						expect(sorted(a.value)).toEqual(sorted(aReference.value))

						// Another book: its one open loan; the third: none.
						const b = yield* runIn(env, openLoans, { book: ids["b"] })
						expect(sorted(b.value)).toEqual([ids["b0"]])
						expect(sorted(b.value)).toEqual(sorted((yield* referenceAt(env.store, referenceOpenLoans, { book: ids["b"] }, b.position)).value))
						const c = yield* runIn(env, openLoans, { book: ids["c"] })
						expect(sorted(c.value)).toEqual([])

						// Second set: a count of the books table, the same.
						const count = yield* runIn(env, bookCount, {})
						expect(count.value).toBe(3)
						expect(seqOf(count.position)).toBe(head)
						expect(count.value).toBe((yield* referenceAt(env.store, referenceBookCount, {}, count.position)).value)
					})
				)
			}),
		30_000
	)

	it.live(
		"#203: a query over a lagging projector reports the projector's frontier",
		() =>
			Effect.gen(function* () {
				const makeQueries = (schema: string) => {
					const library = libraryProjector(schema)
					const openLoans = ProjectionPostgres.Projector.query(library, "OpenLoansOf", {
						params: { book: kit.Id("BookAdded") },
						read: openLoansRead(schema),
						materialize: Causalog.Materialize.alwaysWarm({ freshness: "2 seconds" }),
					})
					return [openLoans]
				}
				yield* withLayer("lagging", makeQueries, (env) =>
					Effect.gen(function* () {
						const [openLoans] = env.model.queries as unknown as ReadonlyArray<unknown>
						const { ids } = yield* appendSteps(env.store, seed)
						const caughtUp = yield* headOf(env.store)
						yield* checkpointReaches(env.schema, PROJECTOR, caughtUp, "10 seconds")

						// The open-loans table locked, then 2 more loans of book a: the projector cannot write them.
						const release = yield* lockTables(env.schema, ["open_loans"])
						const start = yield* Clock.currentTimeMillis
						const newest = yield* appendSteps(env.store, [
							{ name: "a4", at: 50, tag: "BookLoaned", payload: {}, backlinks: { book: ids["a"]!, member: ids["m4"]! } },
							{ name: "a5", at: 51, tag: "BookLoaned", payload: {}, backlinks: { book: ids["a"]!, member: ids["m5"]! } },
						])
						const head = yield* headOf(env.store)
						expect(head).toBe(caughtUp + 2)

						// The rows at the checkpoint, and its frontier is the checkpoint: 2 events behind the head.
						const behind = yield* runIn(env, openLoans, { book: ids["a"] })
						expect(sorted(behind.value)).toEqual(sorted([ids["a1"], ids["a2"], ids["a3"]]))
						expect(seqOf(behind.position)).toBe(yield* checkpointOf(env.schema, PROJECTOR))
						expect(seqOf(behind.position)).toBe(head - 2)

						// Once the 2-second requirement passes, Warm.health shows the query late (above 1×, at most 3×).
						const readings: Array<{ readonly at: number; readonly health: string | undefined; readonly ratio: number | undefined }> = []
						while (readings.length === 0 || readings[readings.length - 1]!.at < 5_000) {
							const report = yield* ProjectionPostgres.Warm.health(env.model).pipe(Effect.provide(env.warm))
							const entry = report.find((h) => h.query === "OpenLoansOf")
							readings.push({ at: (yield* Clock.currentTimeMillis) - start, health: entry?.health, ratio: entry?.ratio })
							if (entry?.health === "late") break
							yield* Effect.sleep("250 millis")
						}
						const label = JSON.stringify(readings)
						const late = readings.find((r) => r.health === "late")
						expect(late, label).toBeDefined()
						expect(late!.ratio!, label).toBeGreaterThan(1)
						expect(late!.ratio!, label).toBeLessThanOrEqual(3)

						// Read-your-writes past the checkpoint: the store's token-not-met failure, not an answer behind it.
						const refused = yield* Effect.flip(runIn(env, openLoans, { book: ids["a"] }, { after: { position: newest.position } }))
						expect((refused as { readonly _tag?: string })._tag, JSON.stringify(refused)).toBe("PositionAhead")

						// After the release, the answer reaches the head: 5 open loans, as the reference has them there.
						yield* release
						yield* checkpointReaches(env.schema, PROJECTOR, head, "10 seconds")
						const caught = yield* runIn(env, openLoans, { book: ids["a"] })
						expect(seqOf(caught.position)).toBe(head)
						expect(sorted(caught.value)).toEqual(
							sorted([ids["a1"], ids["a2"], ids["a3"], newest.ids["a4"], newest.ids["a5"]])
						)
						const reference = yield* referenceAt(env.store, referenceOpenLoans, { book: ids["a"] }, caught.position)
						expect(sorted(caught.value)).toEqual(sorted(reference.value))
						// And with the token, now met.
						const met = yield* runIn(env, openLoans, { book: ids["a"] }, { after: { position: newest.position } })
						expect(seqOf(met.position)).toBe(head)
					})
				)
			}),
		30_000
	)
})

describe("#203 a declared query without its layer", () => {
	it.effect("#203: a declared query is fingerprinted and refused where no layer keeps it", () =>
		Effect.gen(function* () {
			const schema = "library"
			const params = { book: kit.Id("BookAdded") }
			const declared = ProjectionPostgres.Projector.query(libraryProjector(schema), "OpenLoansOf", {
				params,
				read: openLoansRead(schema),
			})
			// One column more in the projector's declaration: another fingerprint.
			const widened = ProjectionPostgres.Projector.query(libraryProjector(schema, { dueColumn: true }), "OpenLoansOf", {
				params,
				read: openLoansRead(schema),
			})
			// The read function's body written another way: the same fingerprint (DR-76).
			const rewritten = ProjectionPostgres.Projector.query(libraryProjector(schema), "OpenLoansOf", {
				params,
				read: openLoansReadRewritten(schema),
			})
			const fingerprint = Causalog.Deployment.queryFingerprint(declared)
			expect(typeof fingerprint).toBe("string")
			expect(Causalog.Deployment.queryFingerprint(widened)).not.toBe(fingerprint)
			expect(Causalog.Deployment.queryFingerprint(rewritten)).toBe(fingerprint)

			// No Warm.layer in context: QueryUnserved, naming the query.
			const refused = yield* Effect.gen(function* () {
				const { ids } = yield* Effect.flatMap(EventStore, (s) =>
					s.append(
						DraftEventChain.make(libraryRegistry).add("book", {
							tag: "BookAdded",
							payload: { title: "Book a", isbn: "isbn-a" },
							backlinks: {},
						})
					)
				)
				return yield* Effect.flip(
					(Causalog.Queries.run as (q: unknown, p: unknown) => Effect.Effect<unknown, unknown, never>)(declared, {
						book: ids.book,
					})
				)
			}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
			expect(refused, JSON.stringify(refused)).toMatchObject({ _tag: "QueryUnserved", query: "OpenLoansOf" })
		})
	)
})

// ============================================================================
// Beyond the criteria: the paths they do not reach
// ============================================================================

/** A failure of the query's read: SQL (a missing table) or not. */
const missingTableRead = (schema: string) => () =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.unsafe(`SELECT 1 FROM ${quoteIdent(schema)}.no_such_table`).withoutTransform.pipe(Effect.as(0))
	)

describe("declared queries, beyond the criteria", () => {
	const schema = "library"
	const params = { book: kit.Id("BookAdded") }
	const openLoansOf = (projector = libraryProjector(schema)) =>
		ProjectionPostgres.Projector.query(projector, "OpenLoansOf", { params, read: openLoansRead(schema) })

	it("is a query of the projector's events, kept always warm by default, with no fold to run", () => {
		const query = openLoansOf()
		expect(query.materialize).toEqual(Causalog.Materialize.alwaysWarm())
		expect(query.declared.projector).toBe(PROJECTOR)
		expect(query.description).toContain("Library loans")
		expect(query.answer).toBeUndefined()
		expect(() => query.fold.run([])).toThrow(/only Warm.layer answers it/)
		const model = Causalog.Model.make("Library", { events: libraryRegistry, commands: [], queries: [query] })
		expect(model.warnings).toEqual([])
		const store = { table: "events", ddlHash: "d41d8c", layout: 1, syncTable: false }
		const [deployed] = Causalog.Deployment.manifest(model, { store }).queries
		expect(deployed).toEqual({ name: "OpenLoansOf", fingerprint: Causalog.Deployment.queryFingerprint(query) })
	})

	it("is fingerprinted by its policy and the projector's events, and takes a description and an answer schema", () => {
		const base = Causalog.Deployment.queryFingerprint(openLoansOf())
		const onActivity = ProjectionPostgres.Projector.query(libraryProjector(schema), "OpenLoansOf", {
			params,
			read: openLoansRead(schema),
			materialize: Causalog.Materialize.warmOnActivity(),
			description: "A book's open loans.",
			answer: Schema.Array(Schema.String),
		})
		expect(onActivity.description).toBe("A book's open loans.")
		expect(onActivity.answer).toBeDefined()
		expect(Causalog.Deployment.queryFingerprint(onActivity)).not.toBe(base)
		expect(Causalog.Deployment.queryFingerprint(openLoansOf(libraryProjector("elsewhere")))).not.toBe(base)
	})

	it.effect("is refused by a warm layer that does not keep it, and takes no upTo, explain or watch", () =>
		Effect.gen(function* () {
			const query = openLoansOf()
			const run = Causalog.Queries.run as unknown as (q: unknown, p: unknown, o?: unknown) => Effect.Effect<unknown, unknown, never>
			const { ids } = yield* Effect.flatMap(EventStore, (s) =>
				s.append(
					DraftEventChain.make(libraryRegistry).add("book", {
						tag: "BookAdded",
						payload: { title: "Book a", isbn: "isbn-a" },
						backlinks: {},
					})
				)
			)
			const book = ids.book
			// A layer of warm folds only, and one that keeps other declared queries.
			const foldsOnly = Layer.succeed(WarmFolds, { read: () => Effect.succeed(Option.none()) })
			const others = Layer.succeed(WarmFolds, {
				read: () => Effect.succeed(Option.none()),
				declared: () => Effect.succeed(Option.none()),
			})
			for (const layer of [foldsOnly, others]) {
				const refused = yield* Effect.flip(run(query, { book }).pipe(Effect.provide(layer)))
				expect(refused).toMatchObject({ _tag: "QueryUnserved", query: "OpenLoansOf" })
			}
			// A layer that answers it: at its checkpoint, as the head's position with the checkpoint's sequence.
			const answering = Layer.succeed(WarmFolds, {
				read: () => Effect.succeed(Option.none()),
				declared: () => Effect.succeed(Option.some({ value: ["x"], checkpoint: 0 })),
			})
			const answered = (yield* run(query, { book }).pipe(Effect.provide(answering))) as Answered
			expect(answered.value).toEqual(["x"])
			expect(seqOf(answered.position)).toBe(0)
			const ahead = yield* Effect.flip(
				run(query, { book }, { after: { position: (yield* Effect.flatMap(EventStore, (s) => s.captureContext({}))).at } }).pipe(
					Effect.provide(answering)
				)
			)
			expect((ahead as { readonly _tag?: string })._tag).toBe("PositionAhead")
			// No upTo, no explain, no watch.
			const head = (yield* Effect.flatMap(EventStore, (s) => s.captureContext({}))).at
			for (const options of [{ upTo: { position: head } }, { explain: true }]) {
				const exit = yield* Effect.exit(run(query, { book }, options).pipe(Effect.provide(answering)))
				expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause), JSON.stringify(options)).toBe(true)
			}
			const watched = yield* Effect.exit(
				Stream.runHead(
					(Causalog.Queries.watch as unknown as (q: unknown, p: unknown) => Stream.Stream<unknown, unknown, never>)(query, { book })
				)
			)
			expect(Exit.isFailure(watched) && Cause.hasDies(watched.cause)).toBe(true)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})

describePg("declared queries on Postgres, beyond the criteria", () => {
	it.live(
		"a warmOnActivity query starts its projector on the first read, and answers at each checkpoint it reads",
		() =>
			Effect.gen(function* () {
				const makeQueries = (schema: string) => [
					ProjectionPostgres.Projector.query(libraryProjector(schema), "OpenLoansOf", {
						params: { book: kit.Id("BookAdded") },
						read: openLoansRead(schema),
						materialize: Causalog.Materialize.warmOnActivity({ idle: "1 hour" }),
					}),
				]
				yield* withLayer("on_activity", makeQueries, (env) =>
					Effect.gen(function* () {
						const [openLoans] = env.model.queries as unknown as ReadonlyArray<unknown>
						const { ids } = yield* appendSteps(env.store, seed)
						const head = yield* headOf(env.store)
						// Not started before a read: no checkpoint yet.
						expect(Exit.isFailure(yield* Effect.exit(checkpointOf(env.schema, PROJECTOR)))).toBe(true)
						// The first read starts it and waits for its first checkpoint; its answer is the tables' there.
						const first = yield* runIn(env, openLoans, { book: ids["a"] })
						const reference = yield* referenceAt(env.store, referenceOpenLoans, { book: ids["a"] }, first.position)
						expect(sorted(first.value)).toEqual(sorted(reference.value))
						yield* checkpointReaches(env.schema, PROJECTOR, head, "10 seconds")
						const caught = yield* runIn(env, openLoans, { book: ids["a"] })
						expect(seqOf(caught.position)).toBe(head)
						expect(sorted(caught.value)).toEqual(sorted([ids["a1"], ids["a2"], ids["a3"]]))
						const report = yield* ProjectionPostgres.Warm.health(env.model).pipe(Effect.provide(env.warm))
						expect(report.map((h) => h.query)).toEqual(["OpenLoansOf"])
					})
				)
			}),
		30_000
	)

	it.live(
		"a read's SQL failure is the run's storage failure; another failure is a defect",
		() =>
			Effect.gen(function* () {
				const makeQueries = (schema: string) => {
					const library = libraryProjector(schema)
					return [
						ProjectionPostgres.Projector.query(library, "Broken", { params: {}, read: missingTableRead(schema) }),
						ProjectionPostgres.Projector.query(library, "Throws", {
							params: {},
							read: () => Effect.fail(new Error("not a SQL failure")),
						}),
					]
				}
				yield* withLayer("failures", makeQueries, (env) =>
					Effect.gen(function* () {
						const [broken, throws] = env.model.queries as unknown as ReadonlyArray<unknown>
						const failed = yield* Effect.flip(runIn(env, broken, {}))
						expect((failed as { readonly _tag?: string })._tag, JSON.stringify(failed)).toBe("StorageRejected")
						const died = yield* Effect.exit(runIn(env, throws, {}))
						expect(Exit.isFailure(died) && Cause.hasDies(died.cause)).toBe(true)
					})
				)
			}),
		30_000
	)
})

describePg("declared queries over one projector", () => {
	const openLoansWith = (schema: string, name: string, materialize: Causalog.Materialize.AlwaysWarm | Causalog.Materialize.WarmOnActivity) =>
		ProjectionPostgres.Projector.query(libraryProjector(schema), name, {
			params: { book: kit.Id("BookAdded") },
			read: openLoansRead(schema),
			materialize,
		})

	it.live(
		"one alwaysWarm query keeps the projector always warm, whatever the others over it ask",
		() =>
			withLayer(
				"merge_always",
				(schema) => [
					openLoansWith(schema, "OnActivity", Causalog.Materialize.warmOnActivity({ idle: "1 hour" })),
					openLoansWith(schema, "Always", Causalog.Materialize.alwaysWarm()),
				],
				(env) =>
					Effect.gen(function* () {
						// No read: the projector runs from the layer's start and follows the head.
						yield* appendSteps(env.store, seed)
						yield* checkpointReaches(env.schema, PROJECTOR, yield* headOf(env.store), "10 seconds")
					})
			),
		30_000
	)

	it.live(
		"of two warmOnActivity queries, the shorter idle stops the projector",
		() =>
			withLayer(
				"merge_idle",
				(schema) => [
					openLoansWith(schema, "Long", Causalog.Materialize.warmOnActivity({ idle: "1 hour" })),
					openLoansWith(schema, "Short", Causalog.Materialize.warmOnActivity({ idle: "300 millis" })),
				],
				(env) =>
					Effect.gen(function* () {
						const [long] = env.model.queries as unknown as ReadonlyArray<unknown>
						const { ids } = yield* appendSteps(env.store, seed)
						const head = yield* headOf(env.store)
						// A read starts it; it catches up, then 300 ms pass with no read.
						yield* runIn(env, long, { book: ids["a"] })
						yield* checkpointReaches(env.schema, PROJECTOR, head, "10 seconds")
						yield* Effect.sleep("1500 millis")
						// Stopped: an event appended now is not taken, though its idle ticks would take it while running.
						yield* appendSteps(env.store, [
							{ name: "a4", at: 50, tag: "BookLoaned", payload: {}, backlinks: { book: ids["a"]!, member: ids["m4"]! } },
						])
						yield* Effect.sleep("1500 millis")
						expect(yield* checkpointOf(env.schema, PROJECTOR)).toBe(head)
					})
			),
		30_000
	)

	it.live(
		"two different declarations under one id: the layer keeps the first, and warns",
		() =>
			Effect.gen(function* () {
				const warnings: Array<string> = []
				const capture = Logger.make(({ logLevel, message }) => {
					if (logLevel === "Warn") warnings.push((Array.isArray(message) ? message : [message]).map(String).join(" "))
				})
				yield* withLayer(
					"two_declarations",
					(schema) => [
						ProjectionPostgres.Projector.query(libraryProjector(schema), "Narrow", { params: {}, read: bookCountRead(schema) }),
						ProjectionPostgres.Projector.query(libraryProjector(schema, { dueColumn: true }), "Wide", {
							params: {},
							read: bookCountRead(schema),
						}),
					],
					() => Effect.void
				).pipe(Effect.provide(Logger.layer([capture], { mergeWithExisting: true })))
				expect(warnings.filter((w) => w.includes("Wide and Narrow declare different projectors")), JSON.stringify(warnings)).toHaveLength(1)
			}),
		30_000
	)

	/**
	 * A book's open loans, read inside the caller's transaction, that first appends a loan of the book through a store
	 * of its own connection (outside the transaction) and waits for the projector to commit it, while `moves` says so:
	 * the checkpoint moves between the layer's two reads of it. Counts its calls.
	 */
	const movingRead = (schema: string, state: { calls: number; moves: (call: number) => boolean; other?: Context.Context<EventStore | SqlClient.SqlClient>; book?: string; members?: ReadonlyArray<string> }) =>
		({ book }: { readonly book: string }) =>
			Effect.gen(function* () {
				state.calls++
				const rows = yield* openLoansRead(schema)({ book })
				if (state.moves(state.calls)) {
					const other = state.other!
					const member = state.members![state.calls % state.members!.length]!
					const { position } = yield* appendSteps(other as Context.Context<EventStore>, [
						{ name: `late${state.calls}`, at: 100 + state.calls, tag: "BookLoaned", payload: {}, backlinks: { book, member } },
					])
					yield* checkpointReaches(schema, PROJECTOR, seqOf(position), "10 seconds").pipe(Effect.provide(other))
				}
				return rows
			})

	/** A store over the same table on a connection of its own, for appends outside the caller's transaction. */
	const otherStore = (name: string) =>
		Effect.gen(function* () {
			const sql = yield* Layer.build(pgLayer({ maxConnections: 2, applicationName: "declared-query-other" }))
			const store = yield* Layer.build(
				Postgres.layer(libraryRegistry, { tableName: `events_declared_query_${name}` }).pipe(Layer.provide(Layer.succeedContext(sql)))
			)
			return Context.merge(sql, store) as Context.Context<EventStore | SqlClient.SqlClient>
		})

	it.live(
		"inside a caller's transaction, a read the projector commits during is read again, at the new checkpoint",
		() => {
			const state: Parameters<typeof movingRead>[1] = { calls: 0, moves: (call) => call === 1 }
			return withLayer(
				"in_transaction",
				(schema) => [
					ProjectionPostgres.Projector.query(libraryProjector(schema), "OpenLoansOf", {
						params: { book: kit.Id("BookAdded") },
						read: movingRead(schema, state),
					}),
				],
				(env) =>
					Effect.gen(function* () {
						const [openLoans] = env.model.queries as unknown as ReadonlyArray<unknown>
						const { ids } = yield* appendSteps(env.store, seed)
						yield* checkpointReaches(env.schema, PROJECTOR, yield* headOf(env.store), "10 seconds")
						state.other = yield* otherStore("in_transaction")
						state.members = [ids["m4"]!, ids["m5"]!]
						const sql = yield* SqlClient.SqlClient
						const answered = yield* sql.withTransaction(runIn(env, openLoans, { book: ids["a"] }))
						// The first pass saw the checkpoint move; the second is the answer, with the late loan.
						expect(state.calls).toBe(2)
						const head = yield* headOf(env.store)
						expect(seqOf(answered.position)).toBe(head)
						expect(seqOf(answered.position)).toBe(yield* checkpointOf(env.schema, PROJECTOR))
						expect((answered.value as ReadonlyArray<string>).length).toBe(4)
						const reference = yield* referenceAt(env.store, referenceOpenLoans, { book: ids["a"] }, answered.position)
						expect(sorted(answered.value)).toEqual(sorted(reference.value))
					})
			)
		},
		30_000
	)

	it.live(
		"inside a caller's transaction, a checkpoint that moves on every pass fails the run after 10 passes",
		() => {
			const state: Parameters<typeof movingRead>[1] = { calls: 0, moves: () => true }
			return withLayer(
				"in_transaction_bound",
				(schema) => [
					ProjectionPostgres.Projector.query(libraryProjector(schema), "OpenLoansOf", {
						params: { book: kit.Id("BookAdded") },
						read: movingRead(schema, state),
					}),
				],
				(env) =>
					Effect.gen(function* () {
						const [openLoans] = env.model.queries as unknown as ReadonlyArray<unknown>
						const { ids } = yield* appendSteps(env.store, seed)
						yield* checkpointReaches(env.schema, PROJECTOR, yield* headOf(env.store), "10 seconds")
						state.other = yield* otherStore("in_transaction_bound")
						state.members = [ids["m4"]!, ids["m5"]!]
						const sql = yield* SqlClient.SqlClient
						const failed = yield* Effect.flip(sql.withTransaction(runIn(env, openLoans, { book: ids["a"] })))
						expect(state.calls).toBe(10)
						expect((failed as { readonly _tag?: string })._tag).toMatch(/^Storage(Rejected|Busy|Unreachable)$/)
						expect((failed as { readonly message?: string }).message).toContain("OpenLoansOf")
					})
			)
		},
		60_000
	)
})
