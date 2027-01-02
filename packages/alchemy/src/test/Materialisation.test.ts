// #210 (L08b): `Causalog.Materialisation`, the deploy step that fills a warm query (or a declared projector) before the
// deploy returns. A stack is applied in process, as `StoreSchema.test.ts` applies one (`alchemy dev`'s local
// providers, the state in memory), with a logger that keeps the resource's progress notes (Alchemy reports each
// `session.note` as an `apply.resource.note` event). Each test has a database of its own on the `GES_PG_URL` server,
// so the store is the default `events` table; the warm tables are in a schema of that database. `runOn` (C5) is a
// recording runner over the function's handler (`CausalogAws.backfill`), which reaches the database the deploying
// machine cannot: no AWS account is used. The suites need `GES_PG_URL` (skipped without it).
//
// The contract the tests read, beside the block's names: the resource's attributes are `{ query, fingerprint, head }`
// (`query` is a declared projector's id in its second form); a progress note reads `<query> … <checkpoint> of <head>`;
// `runOn` is `{ invoke, slice }`, `invoke` taking a slice request `{ _tag: "BackfillSlice", query, fingerprint, slice }`
// (`slice` in milliseconds) and answering `{ _tag: "BackfillProgress", unit, checkpoint, head }`.
import { expect, it } from "@effect/vitest"
import { PgClient } from "@effect/sql-pg"
import { Context, Deferred, Duration, Effect, Fiber, Layer, Logger, Option, Redacted, Schema as S } from "effect"
import * as Arr from "effect/Array"
import { SqlClient } from "effect/sql"
import { Backfill } from "@causalog/projection-hosting"
import { Deployment, Materialize, Model, Queries, Registry } from "causalog"
import { Postgres } from "@causalog/postgres"

import * as Causalog from "../index.js"
import * as CausalogAws from "../Aws.js"
import { AlchemyContext, Apply, InMemoryState, Lambda, Plan, Stack, Stage } from "../internal/alchemy.js"
import { describePg, pgUrl } from "./harness.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { sequencePosition } from "../../../causalog/src/Position.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { WarmFolds } from "../../../causalog/src/WarmFolds.js"
import { ddl } from "../../../projection/src/Ddl.js"
import { Freshness } from "../../../projection/src/Freshness.js"
import { quoteIdent } from "../../../projection/src/SqlText.js"
import { Projector } from "../../../projection-postgres/src/Builder.js"
import * as Declared from "../../../projection-postgres/src/Projector.js"
import { raw } from "../../../projection-postgres/src/SqlIntent.js"
import * as Warm from "../../../projection-postgres/src/Warm.js"

import type { Scope } from "effect"
import type { AnyQuery } from "../../../causalog/src/QueryRegistry.js"

// ============================================================================
// The model: loans, and a warm query over them in three definitions
// ============================================================================

const registry = Registry.define({
	Lending: {
		LoanMade: { payload: { n: S.Int, amount: S.Int }, oneFactPer: ["n"] },
	},
})

const { Query, Filter } = Model.kit(registry)

const loanTotals = {
	description: "The loans made so far, folded into figures.",
	params: {},
	sources: () => Filter.tag("LoanMade"),
	bound: { events: 10_000 },
	materialize: Materialize.alwaysWarm(),
} as const

/** The first definition: how many loans. */
const LoanCount = Query.make("LoanTotals", { ...loanTotals, fold: (f) => f.count("LoanMade") })
/** The second: their amounts summed (another fold, so another generation of tables). */
const LoanSum = Query.make("LoanTotals", { ...loanTotals, fold: (f) => f.sum("LoanMade", "payload.amount") })
/** The third: both. */
const LoanBoth = Query.make("LoanTotals", {
	...loanTotals,
	fold: (f) => f.all({ loans: f.count("LoanMade"), total: f.sum("LoanMade", "payload.amount") }),
})

/** The reference of a declared projector's row count: a fold over the same events. */
const LoanRowsReference = Query.make("LoanRowsReference", {
	description: "How many loans were made, as a fold.",
	params: {},
	sources: () => Filter.tag("LoanMade"),
	fold: (f) => f.count("LoanMade"),
	bound: { events: 10_000 },
})

const lending = (...queries: ReadonlyArray<AnyQuery>) =>
	Model.make("Lending", { events: registry, commands: [], queries: queries as never })

/** The schema of the warm tables. */
const WARM = "l08b_warm"

/**
 * A declared projector in `schema`: one row per loan, with the version that wrote it. With `delay`, every 200th loan
 * takes that long to apply, so each step of 200 events lasts at least that long, whether a step applies its events
 * one at a time or together (a fill that lasts, for the slices of C5).
 */
const loanRows = (schema: string, options: { readonly version?: number; readonly delay?: Duration.Input } = {}) => {
	const version = options.version ?? 1
	const delay = options.delay
	return Projector.for(registry)
		.withId("loan_rows")
		.withName("Loan rows")
		.withSchema(schema)
		.freshness(Freshness.INTERACTIVE)
		.version(version)
		.table(
			"loan_rows",
			ddl`CREATE TABLE loan_rows (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL, v INTEGER NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())`
		)
		.events(["LoanMade"])
		.on("LoanMade", (e, ctx) =>
			(delay === undefined || e.payload.n % 200 !== 0 ? Effect.void : Effect.sleep(delay)).pipe(
				Effect.as([
					raw(ctx.sql`INSERT INTO loan_rows (event_id, n, v) VALUES (${e.id}, ${e.payload.n}, ${version})`, {
						writes: ["loan_rows"],
					}),
				])
			)
		)
		.build()
}

type LoanRows = ReturnType<typeof loanRows>

/** The query a declared projector answers: how many rows it holds. */
const loanRowsQuery = (projector: LoanRows) =>
	Declared.query(projector, "LoanRows", {
		description: "How many loans the projector's table holds.",
		params: {},
		read: () =>
			Effect.flatMap(SqlClient.SqlClient, (sql) =>
				sql
					.unsafe<{ readonly n: number }>(`SELECT count(*)::int AS n FROM ${quoteIdent(projector.schema)}.loan_rows`)
					.withoutTransform.pipe(Effect.map((rows) => rows[0]?.n ?? 0))
			),
	}) as unknown as AnyQuery

// ============================================================================
// A database of the test's own, its store, and what the tests read from it
// ============================================================================

/** The URL of `database` on the `GES_PG_URL` server. */
const urlOf = (database: string) => {
	const url = new URL(pgUrl ?? "postgres://unset")
	url.pathname = `/${database}`
	return url.toString()
}

const adminLayer = () => PgClient.layer({ url: Redacted.make(pgUrl ?? "postgres://unset"), maxConnections: 1 })

/** A fresh database for `body`, dropped afterwards; `body` gets its URL. */
const withDatabase = <A, E, R>(name: string, body: (url: string) => Effect.Effect<A, E, R>) => {
	const database = `l08b_${name}_${Math.random().toString(36).slice(2, 8)}`
	return Effect.acquireUseRelease(
		Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`CREATE DATABASE ${quoteIdent(database)}`)).pipe(
			Effect.provide(adminLayer()),
			Effect.orDie
		),
		() => body(urlOf(database)),
		() =>
			Effect.flatMap(SqlClient.SqlClient, (sql) =>
				sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`)
			).pipe(Effect.provide(adminLayer()), Effect.orDie)
	)
}

/** What the test reads and writes with: the store over the test's database, and a client on it. */
type Services = Layer.Success<ReturnType<typeof storeLayer>>

const storeLayer = (url: string) =>
	Postgres.layer(registry).pipe(
		Layer.provideMerge(PgClient.layer({ url: Redacted.make(url), maxConnections: 4 }))
	)

interface World {
	readonly url: string
	readonly context: Context.Context<Services>
	readonly run: <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.Effect<A>
	/** Appends `LoanMade` n = from … to (amount n mod 7 + 1), 500 to an append. */
	readonly append: (from: number, to: number) => Effect.Effect<void>
	readonly head: Effect.Effect<number>
}

/** The store's layout applied to the test's database (the store schema's part), then the store over it. */
const withWorld = <A, E>(url: string, body: (world: World) => Effect.Effect<A, E, Scope.Scope>) =>
	Effect.gen(function* () {
		yield* Postgres.migrate({}).pipe(
			Effect.provide(PgClient.layer({ url: Redacted.make(url), maxConnections: 1 })),
			Effect.scoped,
			Effect.orDie
		)
		const context = yield* Layer.build(storeLayer(url)).pipe(Effect.orDie)
		const run = <X, Y>(effect: Effect.Effect<X, Y, Services>) => Effect.orDie(Effect.provideContext(effect, context))
		return yield* body({
			url,
			context,
			run,
			append: (from, to) =>
				run(
					Effect.flatMap(EventStore, (store) =>
						Effect.forEach(
							Arr.chunksOf(Arr.range(from, to), 500),
							(ns) =>
								store.append(
									DraftEventChain.concat(
										ns.map((n) =>
											DraftEventChain.make(registry).add({ tag: "LoanMade", payload: { n, amount: (n % 7) + 1 }, backlinks: {} })
										)
									)
								),
							{ discard: true }
						)
					)
				),
			head: run(Effect.flatMap(Sequenced, (s) => s.head.current)),
		})
	}).pipe(Effect.scoped)

/** Each checkpoint of `schema` by projector id (none when its table is not there). */
const checkpoints = (schema: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const [table] = yield* sql.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [
			`${quoteIdent(schema)}.projection_checkpoints`,
		]).withoutTransform
		if (table?.present !== true) return {} as Readonly<Record<string, number>>
		const rows = yield* sql.unsafe<{ readonly id: string; readonly n: number }>(
			`SELECT projection_id AS id, last_sequence_number::float8 AS n FROM ${quoteIdent(schema)}.projection_checkpoints`
		).withoutTransform
		return Object.fromEntries(rows.map((r) => [r.id, r.n])) as Readonly<Record<string, number>>
	})

/** Whether `schema`.`table` exists. */
const exists = (schema: string, table: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [
				`${quoteIdent(schema)}.${quoteIdent(table)}`,
			])
			.withoutTransform.pipe(Effect.map((rows) => rows[0]?.present === true))
	)

/** How many rows `table` holds. */
const countOf = (qualified: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{ readonly n: number }>(`SELECT count(*)::int AS n FROM ${qualified}`)
			.withoutTransform.pipe(Effect.map((rows) => rows[0]?.n ?? 0))
	)

/** A warm query's generation: its main table and its projector's id (`warm_` and the table). */
const generationOf = (query: AnyQuery) => {
	const analysis = Warm.analyse(query)
	if (analysis._tag !== "Warmable") throw new Error(`${query.name} is not warmable: ${analysis.reason}`)
	return { table: analysis.plan.table, unit: `warm_${analysis.plan.table}` }
}

/** The reference engine's answer of `query` over the store. */
const referenceOf = (world: World, query: AnyQuery) =>
	world.run(Effect.map(Queries.run(query as never, {} as never, { explain: true }), (answer) => answer.value as unknown))

/** `query`'s answer from its warm table at `head`, read under `Warm.layer` on the warm schema. */
const warmRead = (world: World, model: Model.Model, query: AnyQuery, head: number) =>
	Effect.scoped(
		Effect.gen(function* () {
			const warm = yield* Layer.build(Warm.layer(model, { schema: WARM })).pipe(Effect.provideContext(world.context))
			return yield* Effect.flatMap(WarmFolds, (folds) => folds.read(query, {}, sequencePosition(head))).pipe(
				Effect.provideContext(warm),
				Effect.orDie
			)
		})
	)

/** A declared query's answer under `Warm.layer`, at its projector's checkpoint. */
const declaredRead = (world: World, model: Model.Model, query: AnyQuery) =>
	Effect.scoped(
		Effect.gen(function* () {
			const warm = yield* Layer.build(Warm.layer(model, { schema: WARM })).pipe(Effect.provideContext(world.context))
			return yield* (Queries.run(query as never, {} as never) as Effect.Effect<{ readonly value: unknown }, unknown, any>).pipe(
				Effect.provideContext(Context.merge(world.context, warm)),
				Effect.map((answer) => answer.value),
				Effect.orDie
			)
		})
	)

// ============================================================================
// A stack applied in process, with its progress notes
// ============================================================================

/** A progress note: the resource's logical id and what it said. */
interface Note {
	readonly id: string
	readonly message: string
}

/** What a stack's program needs: the package's providers and the stack services. */
type Program<A> = Effect.Effect<A, never, any>

interface TestStack {
	readonly plan: <A>(program: Program<A>) => Effect.Effect<Record<string, string>, unknown>
	readonly deploy: <A>(program: Program<A>) => Effect.Effect<{ readonly actions: Record<string, string>; readonly output: unknown }, unknown>
	/** Each resource's state row by logical id. */
	readonly rows: () => Record<string, { readonly props: unknown; readonly resourceType: string }>
	/** Every progress note so far, in order. */
	readonly notes: Array<Note>
}

/** A stack with empty state, as `harness.ts`'s `testStack`, whose logger keeps the notes. */
const testStack = (): TestStack => {
	const state = {}
	const notes: Array<Note> = []
	const keepNotes = Logger.make(({ message }) => {
		for (const item of Array.isArray(message) ? message : [message]) {
			const event = item as { readonly type?: unknown; readonly id?: unknown; readonly message?: unknown } | null
			if (event !== null && typeof event === "object" && event.type === "apply.resource.note")
				notes.push({ id: String(event.id), message: String(event.message) })
		}
	})
	const run = <A, B>(program: Program<A>, then: (plan: Plan.Plan) => Effect.Effect<B, unknown, any>) =>
		Effect.gen(function* () {
			const compiled = yield* Stack(
				"Test",
				{ providers: Causalog.providers(), state: InMemoryState.inMemoryState(state as never, {} as never) },
				program
			)
			const plan = yield* Plan.make(compiled).pipe(Effect.provideContext(compiled.services))
			return yield* then(plan).pipe(Effect.provideContext(compiled.services))
		}).pipe(
			Effect.scoped,
			Effect.provide(
				Layer.mergeAll(
					Layer.succeed(Stage, "test"),
					Layer.succeed(AlchemyContext, { dotAlchemy: ".alchemy", dev: true, adopt: false })
				)
			),
			Effect.provide(Logger.layer([keepNotes]))
		) as Effect.Effect<B, unknown>
	const actionsOf = (plan: Plan.Plan): Record<string, string> =>
		Object.fromEntries(Object.entries(plan.resources).map(([fqn, node]) => [fqn, node.action]))
	return {
		notes,
		rows: () =>
			Object.fromEntries(
				Object.values(state as Record<string, Record<string, Record<string, { props: unknown; resourceType: string }>>>).flatMap(
					(stages) => Object.values(stages).flatMap((byId) => Object.entries(byId))
				)
			),
		plan: (program) => run(program, (plan) => Effect.succeed(actionsOf(plan))),
		deploy: (program) =>
			run(program, (plan) =>
				Effect.map(Apply.apply(plan) as Effect.Effect<unknown, unknown, any>, (output) => ({ actions: actionsOf(plan), output }))
			),
	}
}

/**
 * The checkpoints `notes` give for resource `id`, in order: each note that names `name` and reads `<checkpoint> of
 * <head>`.
 */
const notedCheckpoints = (notes: ReadonlyArray<Note>, id: string, name: string, head: number) =>
	notes.flatMap((note) => {
		if (note.id !== id || !note.message.includes(name)) return []
		const found = new RegExp(`(\\d+) of ${head}\\b`).exec(note.message)
		return found === null ? [] : [Number(found[1])]
	})

/** What a note's checkpoints must be: never going back, rising at least once, ending at `head`. */
const expectRising = (checkpoints: ReadonlyArray<number>, head: number, what: string) => {
	expect(checkpoints.length, `${what}: ${JSON.stringify(checkpoints)}`).toBeGreaterThanOrEqual(2)
	for (let i = 1; i < checkpoints.length; i++)
		expect(checkpoints[i]!, `${what}: ${JSON.stringify(checkpoints)}`).toBeGreaterThanOrEqual(checkpoints[i - 1]!)
	expect(checkpoints[0]!, `${what}: ${JSON.stringify(checkpoints)}`).toBeLessThan(head)
	expect(checkpoints.at(-1), `${what}: ${JSON.stringify(checkpoints)}`).toBe(head)
}

/**
 * A prop as the stack's state writes it: each `Redacted` as the marker Alchemy's state encoding writes, keys holding
 * `undefined` left out (JSON has no such key). Anything else is kept as it is, so a function or a class instance
 * does not survive the round trip.
 */
const asStored = (value: unknown): unknown => {
	if (Redacted.isRedacted(value)) return { __redacted__: asStored(Redacted.value(value)) }
	if (Array.isArray(value)) return value.map(asStored)
	if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
		return Object.fromEntries(
			Object.entries(value)
				.filter(([, v]) => v !== undefined)
				.map(([k, v]) => [k, asStored(v)])
		)
	return value
}

// ============================================================================
// The function's side, for runOn (C5)
// ============================================================================

/** A slice of a fill, as the deploy asks the function for one. */
interface SliceRequest {
	readonly _tag: "BackfillSlice"
	/** The warm query's name, or the declared projector's id. */
	readonly query: string
	readonly fingerprint: string
	/** How long this call may take, in milliseconds. */
	readonly slice: number
}

/** What the function answers: where the unit is, or why it refused. */
type SliceAnswer =
	| { readonly _tag: "BackfillProgress"; readonly unit: string; readonly checkpoint: number; readonly head: number }
	| { readonly _tag: "BackfillRefused"; readonly query: string; readonly message: string }

/** A Lambda function's listener, as `CausalogAws.backfill` returns it: an event it does not take is left (void). */
type BackfillHandler = (
	event: unknown
) => Effect.Effect<SliceAnswer, never, Services | Lambda.HandlerContext> | void

/** The Lambda handler context of an invocation with `remainingMillis` left. */
const handlerContextOf = (remainingMillis: number) => {
	const until = Date.now() + remainingMillis
	return {
		functionName: "backfill",
		functionVersion: "$LATEST",
		invokedFunctionArn: "arn:aws:lambda:eu-west-1:000000000000:function:backfill",
		memoryLimitInMB: "1024",
		awsRequestId: "request-1",
		logGroupName: "/aws/lambda/backfill",
		logStreamName: "stream",
		callbackWaitsForEmptyEventLoop: false,
		getRemainingTimeInMillis: () => Math.max(0, until - Date.now()),
		done: () => undefined,
		fail: () => undefined,
		succeed: () => undefined,
	} as unknown as Lambda.HandlerContext["Service"]
}

/** One call of the recording runner: the slice it was given, how long it took, what it answered. */
interface Call {
	readonly slice: number
	readonly elapsed: number
	readonly answer: SliceAnswer
}

/** A runner over `handler`, as a function inside the database's network runs it: each call recorded in `calls`. */
const recordingRunner = (world: World, handler: BackfillHandler, calls: Array<Call>) => (request: SliceRequest) =>
	Effect.gen(function* () {
		const started = Date.now()
		const answered = handler(request)
		if (!Effect.isEffect(answered)) return yield* Effect.die(new Error("the backfill handler left a slice request"))
		const answer = yield* answered.pipe(
			Effect.provideContext(
				Context.add(world.context, Lambda.HandlerContext, handlerContextOf(request.slice))
			)
		)
		calls.push({ slice: request.slice, elapsed: Date.now() - started, answer })
		return answer
	})

/** The resource's attributes, as the tests read them (each may be an Output until the apply resolves it). */
interface Attributes {
	readonly query: unknown
	readonly fingerprint: unknown
	readonly head: unknown
}

/** A connection string nothing listens on: the deploying machine cannot reach the database. */
const UNREACHABLE = "postgres://causalog@127.0.0.1:1/unreachable"

// ============================================================================
// The criteria
// ============================================================================

describePg("#210 Causalog.Materialisation", () => {
	it.live(
		"#210: a new warm query is filled before the deploy returns",
		() =>
			withDatabase("c1", (url) =>
				withWorld(url, (world) =>
					Effect.gen(function* () {
						yield* world.append(1, 2_000)
						const head = yield* world.head
						expect(head).toBe(2_000)

						// A warm query: filled by the apply, before it returns.
						const model = lending(LoanCount)
						const stack = testStack()
						const resource = Causalog.Materialisation("LoanTotals", { model, query: LoanCount, schema: WARM, url })
						const deployed = yield* stack.deploy(
							Effect.map(resource, (r: Attributes) => ({ query: r.query, fingerprint: r.fingerprint, head: r.head }))
						)
						expect(deployed.actions).toEqual({ LoanTotals: "create" })
						const { unit } = generationOf(LoanCount)
						expect((yield* world.run(checkpoints(WARM)))[unit]).toBe(head)
						expect(yield* world.run(Warm.leftovers(model, { schema: WARM }))).toEqual([])
						expect(yield* warmRead(world, model, LoanCount, head)).toEqual(Option.some(yield* referenceOf(world, LoanCount)))
						expect(yield* referenceOf(world, LoanCount)).toBe(2_000)

						// Its attributes name the query, its fingerprint and the head it reached; its notes, a rising checkpoint.
						expect(deployed.output).toEqual({ query: "LoanTotals", fingerprint: Deployment.queryFingerprint(LoanCount), head })
						expectRising(notedCheckpoints(stack.notes, "LoanTotals", "LoanTotals", head), head, "LoanTotals's notes")

						// Second set: a declared projector, filled the same way.
						const declaredSchema = "l08b_declared"
						yield* world.run(
							Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`CREATE SCHEMA ${quoteIdent(declaredSchema)}`))
						)
						const rows = loanRows(declaredSchema)
						const LoanRows = loanRowsQuery(rows)
						const declaredModel = lending(LoanRows)
						const declaredStack = testStack()
						const declared = Causalog.Materialisation("LoanRows", { projector: rows, url })
						const filled = yield* declaredStack.deploy(
							Effect.map(declared, (r: Attributes) => ({ query: r.query, fingerprint: r.fingerprint, head: r.head }))
						)
						expect(filled.actions).toEqual({ LoanRows: "create" })
						expect((yield* world.run(checkpoints(declaredSchema)))[rows.id]).toBe(head)
						expect(yield* world.run(Warm.leftovers(declaredModel, { schema: declaredSchema }))).toEqual([])
						expect(yield* declaredRead(world, declaredModel, LoanRows)).toEqual(yield* referenceOf(world, LoanRowsReference))
						expect(filled.output).toMatchObject({ query: rows.id, head })
						expect(typeof (filled.output as { readonly fingerprint?: unknown }).fingerprint).toBe("string")
						expectRising(notedCheckpoints(declaredStack.notes, "LoanRows", rows.id, head), head, "LoanRows's notes")
					})
				)
			),
		120_000
	)

	it.live(
		"#210: an unchanged query plans nothing, and a changed one is filled again",
		() =>
			withDatabase("c2", (url) =>
				withWorld(url, (world) =>
					Effect.gen(function* () {
						yield* world.append(1, 2_000)
						const head = yield* world.head
						const stack = testStack()
						const materialise = (query: AnyQuery) => Causalog.Materialisation("LoanTotals", { model: lending(query), query, schema: WARM, url })

						yield* stack.deploy(materialise(LoanCount))
						// Nothing changed: no change for the resource.
						expect(yield* stack.plan(materialise(LoanCount))).toEqual({ LoanTotals: "noop" })

						// The fold changed: an update, whose apply fills the new tables to the head.
						expect(yield* stack.plan(materialise(LoanSum))).toEqual({ LoanTotals: "update" })
						expect((yield* stack.deploy(materialise(LoanSum))).actions).toEqual({ LoanTotals: "update" })
						expect((yield* world.run(checkpoints(WARM)))[generationOf(LoanSum).unit]).toBe(head)
						expect(yield* warmRead(world, lending(LoanSum), LoanSum, head)).toEqual(Option.some(yield* referenceOf(world, LoanSum)))

						// Every prop in the state survives a JSON round trip, and none holds the connection string in the clear.
						const rows = stack.rows()
						expect(Object.keys(rows)).toEqual(["LoanTotals"])
						for (const [key, value] of Object.entries(rows["LoanTotals"]!.props as Record<string, unknown>)) {
							const stored = asStored(value)
							expect(JSON.parse(JSON.stringify(stored)), `prop ${key}`).toStrictEqual(stored)
						}
						expect(JSON.stringify(rows["LoanTotals"]!.props)).not.toContain(url)

						// A declared projector's .version bumped: an update that replays it.
						const declaredSchema = "l08b_declared"
						yield* world.run(
							Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`CREATE SCHEMA ${quoteIdent(declaredSchema)}`))
						)
						const declaredStack = testStack()
						const declare = (version: number) => Causalog.Materialisation("LoanRows", { projector: loanRows(declaredSchema, { version }), url })
						yield* declaredStack.deploy(declare(1))
						const table = `${quoteIdent(declaredSchema)}.loan_rows`
						expect(yield* world.run(countOf(`${table} WHERE v = 1`))).toBe(head)
						expect(yield* declaredStack.plan(declare(1))).toEqual({ LoanRows: "noop" })
						expect(yield* declaredStack.plan(declare(2))).toEqual({ LoanRows: "update" })
						expect((yield* declaredStack.deploy(declare(2))).actions).toEqual({ LoanRows: "update" })
						// Replayed: every row written again by version 2, none left from version 1.
						expect(yield* world.run(countOf(`${table} WHERE v = 2`))).toBe(head)
						expect(yield* world.run(countOf(table))).toBe(head)
						expect((yield* world.run(checkpoints(declaredSchema)))["loan_rows"]).toBe(head)
						for (const row of Object.values(declaredStack.rows())) {
							for (const [key, value] of Object.entries(row.props as Record<string, unknown>)) {
								const stored = asStored(value)
								expect(JSON.parse(JSON.stringify(stored)), `prop ${key}`).toStrictEqual(stored)
							}
							expect(JSON.stringify(row.props)).not.toContain(url)
						}
					})
				)
			),
		120_000
	)

	it.live(
		"#210: a deploy that runs out of time fails, and the next one goes on from there",
		() =>
			withDatabase("c3", (url) =>
				withWorld(url, (world) =>
					Effect.gen(function* () {
						yield* world.append(1, 2_000)
						const head = yield* world.head
						const model = lending(LoanSum)
						// The first half filled by an earlier run, as a deploy cut off halfway leaves it (`Backfill.run`, the
						// function the resource runs, to 1,000).
						yield* world.run(Backfill.run(Warm.projectors(model, { schema: WARM }), { budget: "1 minute", to: 1_000 }))
						const { unit } = generationOf(LoanSum)
						expect((yield* world.run(checkpoints(WARM)))[unit]).toBe(1_000)

						// A timeout shorter than the fill: the apply fails, naming the query, its checkpoint and the head.
						const stack = testStack()
						const short = Causalog.Materialisation("LoanTotals", { model, query: LoanSum, schema: WARM, url, timeout: "1 millis" })
						const error = (yield* Effect.flip(stack.deploy(short))) as {
							readonly _tag?: unknown
							readonly message?: unknown
							readonly query?: unknown
							readonly checkpoint?: unknown
							readonly head?: unknown
						}
						expect(typeof error._tag, String(error)).toBe("string")
						expect(error).toMatchObject({ query: "LoanTotals", checkpoint: 1_000, head })
						expect(String(error.message)).toContain("LoanTotals")

						// Again with the default timeout: it succeeds, going on from that checkpoint, and no event is applied twice.
						const notesBefore = stack.notes.length
						const again = Causalog.Materialisation("LoanTotals", { model, query: LoanSum, schema: WARM, url })
						yield* stack.deploy(again)
						const noted = notedCheckpoints(stack.notes.slice(notesBefore), "LoanTotals", "LoanTotals", head)
						expect(noted[0], JSON.stringify(noted)).toBe(1_000)
						expect(noted.at(-1)).toBe(head)
						expect((yield* world.run(checkpoints(WARM)))[unit]).toBe(head)
						expect(yield* warmRead(world, model, LoanSum, head)).toEqual(Option.some(yield* referenceOf(world, LoanSum)))
					})
				)
			),
		120_000
	)

	it.live(
		"#210: a deploy keeps the previous version's tables and drops the one before",
		() =>
			withDatabase("c4", (url) =>
				withWorld(url, (world) =>
					Effect.gen(function* () {
						yield* world.append(1, 2_000)
						const head = yield* world.head
						const stack = testStack()
						const materialise = (query: AnyQuery) => Causalog.Materialisation("LoanTotals", { model: lending(query), query, schema: WARM, url })
						const [first, second, third] = [LoanCount, LoanSum, LoanBoth].map(generationOf)
						const present = (g: { readonly table: string }) => world.run(exists(WARM, g.table))

						yield* stack.deploy(materialise(LoanCount))
						expect(yield* present(first!)).toBe(true)

						// The fold changed: the first generation's tables stay beside the second's.
						yield* stack.deploy(materialise(LoanSum))
						expect([yield* present(first!), yield* present(second!)]).toEqual([true, true])

						// Changed again: the first is dropped; the second (the previous) and the third stay.
						yield* stack.deploy(materialise(LoanBoth))
						expect([yield* present(first!), yield* present(second!), yield* present(third!)]).toEqual([false, true, true])
						expect((yield* world.run(checkpoints(WARM)))[first!.unit]).toBeUndefined()
						expect((yield* world.run(checkpoints(WARM)))[third!.unit]).toBe(head)

						// Going back to the second: its table is at the head, so no event is applied.
						const notesBefore = stack.notes.length
						yield* stack.deploy(materialise(LoanSum))
						const noted = notedCheckpoints(stack.notes.slice(notesBefore), "LoanTotals", "LoanTotals", head)
						expect(noted.length, JSON.stringify(stack.notes.slice(notesBefore))).toBeGreaterThan(0)
						for (const checkpoint of noted) expect(checkpoint, JSON.stringify(noted)).toBe(head)
						expect(yield* warmRead(world, lending(LoanSum), LoanSum, head)).toEqual(Option.some(yield* referenceOf(world, LoanSum)))

						// The resource removed from the stack: both generations it holds are dropped, and no event.
						yield* stack.deploy(Effect.void)
						expect([yield* present(second!), yield* present(third!)]).toEqual([false, false])
						expect(yield* world.run(countOf(`${quoteIdent("events")}`))).toBe(2_000)
						expect(yield* world.head).toBe(head)
					})
				)
			),
		120_000
	)

	it.live(
		"#210: with runOn the fill runs in slices on a function",
		() =>
			withDatabase("c5", (url) =>
				withWorld(url, (world) =>
					Effect.gen(function* () {
						yield* world.append(1, 2_000)
						const head = yield* world.head
						// Every 200th event takes 300 ms to apply, so the fill (3 seconds or more) outlasts a 2-second slice.
						const schemaOf = (part: string) => `l08b_runon_${part}`
						for (const part of ["a", "b", "c", "d"])
							yield* world.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`CREATE SCHEMA ${quoteIdent(schemaOf(part))}`)))
						const projectorOf = (part: string) => loanRows(schemaOf(part), { delay: "300 millis" })
						const table = (part: string) => `${quoteIdent(schemaOf(part))}.loan_rows`
						const checkpointOf = (part: string) => Effect.map(world.run(checkpoints(schemaOf(part))), (all) => all["loan_rows"])
						const handlerOf = (part: string): BackfillHandler => {
							return CausalogAws.backfill(lending(), { schema: WARM, projectors: [projectorOf(part)] })
						}
						type Invoke = (request: SliceRequest) => Effect.Effect<SliceAnswer, unknown>
						const program = (part: string, invoke: Invoke) => {
							return Causalog.Materialisation("LoanRows", { projector: projectorOf(part), url: UNREACHABLE, runOn: { invoke, slice: "2 seconds" } })
						}

						// The apply succeeds over a url it cannot reach: the function fills the table, one slice a call.
						const calls: Array<Call> = []
						yield* testStack().deploy(program("a", recordingRunner(world, handlerOf("a"), calls)))
						expect(yield* checkpointOf("a")).toBe(head)
						expect(yield* world.run(countOf(table("a")))).toBe(head)
						expect(calls.length, JSON.stringify(calls)).toBeGreaterThan(1)
						for (const call of calls) expect(call.elapsed, JSON.stringify(call)).toBeLessThanOrEqual(call.slice)
						expect(calls.at(-1)?.answer).toMatchObject({ _tag: "BackfillProgress", checkpoint: head, head })

						// Interrupted after the first slice: no further slice starts.
						const interrupted: Array<Call> = []
						let started = 0
						const firstDone = yield* Deferred.make<void>()
						const record = recordingRunner(world, handlerOf("b"), interrupted)
						const held: Invoke = (request) =>
							Effect.gen(function* () {
								started++
								const answer = yield* record(request)
								if (started === 1) {
									yield* Deferred.succeed(firstDone, undefined)
									return yield* Effect.never
								}
								return answer
							})
						const stackB = testStack()
						const fiber = yield* Effect.forkChild(stackB.deploy(program("b", held)))
						yield* Deferred.await(firstDone)
						yield* Fiber.interrupt(fiber)
						const interruptedAt = yield* world.run(
							Effect.flatMap(SqlClient.SqlClient, (sql) =>
								sql.unsafe<{ readonly at: Date }>(`SELECT clock_timestamp() AS at`).withoutTransform
							)
						)
						yield* Effect.sleep("2 seconds")
						expect(started).toBe(1)
						const after = yield* checkpointOf("b")
						expect(after).toBe((interrupted[0]?.answer as { readonly checkpoint?: number } | undefined)?.checkpoint)
						expect(after).toBeGreaterThan(0)
						expect(after).toBeLessThan(head)

						// A second apply goes on from the checkpoint: the rows before it are the first slice's, kept as they were.
						yield* stackB.deploy(program("b", recordingRunner(world, handlerOf("b"), [])))
						expect(yield* checkpointOf("b")).toBe(head)
						expect(yield* world.run(countOf(table("b")))).toBe(head)
						expect(
							yield* world.run(
								Effect.flatMap(SqlClient.SqlClient, (sql) =>
									sql
										.unsafe<{ readonly n: number }>(`SELECT count(*)::int AS n FROM ${table("b")} WHERE applied_at <= $1`, [
											interruptedAt[0]!.at,
										])
										.withoutTransform.pipe(Effect.map((rows) => rows[0]?.n ?? 0))
								)
							)
						).toBe(after)

						// A slice that fails is retried.
						const flaky: Array<Call> = []
						let attempts = 0
						const recordC = recordingRunner(world, handlerOf("c"), flaky)
						const failOnce: Invoke = (request) =>
							++attempts === 2 ? Effect.fail(new Error("the function timed out")) : recordC(request)
						yield* testStack().deploy(program("c", failOnce))
						expect(attempts).toBeGreaterThan(2)
						expect(yield* checkpointOf("c")).toBe(head)
						expect(yield* world.run(countOf(table("c")))).toBe(head)

						// After 3 failures in a row, the apply fails with their cause.
						const boom = new Error("the function cannot be invoked")
						let failures = 0
						const failing: Invoke = () => Effect.suspend(() => (failures++, Effect.fail(boom)))
						const error = yield* Effect.flip(testStack().deploy(program("d", failing)))
						expect(failures).toBe(3)
						expect([error, (error as { readonly cause?: unknown }).cause]).toContain(boom)
					})
				)
			),
		180_000
	)
})

// ============================================================================
// Beyond the criteria: the paths they do not reach
// ============================================================================

describePg("Causalog.Materialisation, beyond the criteria", () => {
	it.live(
		"a warm query's slices reach the function with its name and fingerprint",
		() =>
			withDatabase("warm_runon", (url) =>
				withWorld(url, (world) =>
					Effect.gen(function* () {
						yield* world.append(1, 2_000)
						const head = yield* world.head
						const model = lending(LoanCount)
						const requests: Array<SliceRequest> = []
						const record = recordingRunner(world, CausalogAws.backfill(model, { schema: WARM }), [])
						const invoke = (request: SliceRequest) => Effect.suspend(() => (requests.push(request), record(request)))
						const deployed = yield* testStack().deploy(
							Effect.map(
								Causalog.Materialisation("LoanTotals", {
									model,
									query: LoanCount,
									schema: WARM,
									url: UNREACHABLE,
									runOn: { invoke, slice: "10 seconds" },
								}),
								(r: Attributes) => ({ query: r.query, fingerprint: r.fingerprint, head: r.head })
							)
						)
						const fingerprint = Deployment.queryFingerprint(LoanCount)
						expect(requests.length).toBeGreaterThan(0)
						for (const request of requests)
							expect(request).toMatchObject({ _tag: "BackfillSlice", query: "LoanTotals", fingerprint })
						expect(deployed.output).toEqual({ query: "LoanTotals", fingerprint, head })
						expect((yield* world.run(checkpoints(WARM)))[generationOf(LoanCount).unit]).toBe(head)

						// Removed from the stack: the deploying machine cannot reach the database, so the tables stay.
						const stack = testStack()
						yield* stack.deploy(
							Causalog.Materialisation("LoanTotals", {
								model,
								query: LoanCount,
								schema: WARM,
								url: UNREACHABLE,
								runOn: { invoke, slice: "10 seconds" },
							})
						)
						yield* stack.deploy(Effect.void)
						expect(yield* world.run(exists(WARM, generationOf(LoanCount).table))).toBe(true)
					})
				)
			),
		60_000
	)

	it.live(
		"a slice the function refuses fails the apply at once, with its message",
		() =>
			withDatabase("refused", (url) =>
				withWorld(url, (world) =>
					Effect.gen(function* () {
						yield* world.append(1, 500)
						const model = lending(LoanCount)
						let calls = 0
						// The function runs a model without the query.
						const record = recordingRunner(world, CausalogAws.backfill(lending(), { schema: WARM }), [])
						const invoke = (request: SliceRequest) => Effect.suspend(() => (calls++, record(request)))
						const error = yield* Effect.flip(
							testStack().deploy(
								Causalog.Materialisation("LoanTotals", {
									model,
									query: LoanCount,
									schema: WARM,
									url: UNREACHABLE,
									runOn: { invoke, slice: "5 seconds" },
								})
							)
						)
						expect(calls).toBe(1)
						// No slice answered: the deploying machine does not know the checkpoint or the head, and says so.
						expect(error).toMatchObject({ _tag: "MaterialisationIncomplete", query: "LoanTotals" })
						expect((error as { readonly checkpoint?: unknown }).checkpoint).toBeUndefined()
						expect((error as { readonly head?: unknown }).head).toBeUndefined()
						const message = String((error as { readonly message?: unknown }).message)
						expect(message).toContain("refused")
						expect(message).toContain("unknown")
						expect(message).not.toContain(" of 0")
					})
				)
			),
		60_000
	)

	it.live(
		"slices that make no progress fail the apply after three",
		() =>
			Effect.gen(function* () {
				let calls = 0
				const stuck = () =>
					Effect.sync(() => (calls++, { _tag: "BackfillProgress", unit: "loan_rows", checkpoint: 10, head: 2_000 }))
				const error = yield* Effect.flip(
					testStack().deploy(
						Causalog.Materialisation("LoanRows", {
							projector: loanRows("l08b_stuck"),
							url: UNREACHABLE,
							runOn: { invoke: stuck, slice: "1 second" },
						})
					)
				)
				// The first answer advances from 0 to 10; the next three do not.
				expect(calls).toBe(4)
				expect(error).toMatchObject({ _tag: "MaterialisationIncomplete", query: "loan_rows", checkpoint: 10, head: 2_000 })
				expect(String((error as { readonly cause?: unknown }).cause)).toContain("no progress")
			}),
		30_000
	)

	it.live(
		"three failed slices before any answer fail the apply with the checkpoint and the head unknown",
		() =>
			Effect.gen(function* () {
				const boom = new Error("the function cannot be invoked")
				let calls = 0
				const error = yield* Effect.flip(
					testStack().deploy(
						Causalog.Materialisation("LoanRows", {
							projector: loanRows("l08b_never"),
							runOn: { invoke: () => Effect.suspend(() => (calls++, Effect.fail(boom))), slice: "1 second" },
						})
					)
				)
				expect(calls).toBe(3)
				expect(error).toMatchObject({ _tag: "MaterialisationIncomplete", query: "loan_rows", cause: boom })
				expect((error as { readonly checkpoint?: unknown }).checkpoint).toBeUndefined()
				expect((error as { readonly head?: unknown }).head).toBeUndefined()
				const message = String((error as { readonly message?: unknown }).message)
				expect(message).toContain("unknown")
				expect(message).toContain("before any slice answered")
				expect(message).not.toContain(" of 0")
			}),
		30_000
	)

	it.live(
		"a timeout that passes before any slice answered leaves the checkpoint and the head unknown",
		() =>
			Effect.gen(function* () {
				let calls = 0
				// The one slice fails only after the whole timeout has passed.
				const slow = () =>
					Effect.suspend(() => (calls++, Effect.delay(Effect.fail(new Error("the function timed out")), "200 millis")))
				const error = yield* Effect.flip(
					testStack().deploy(
						Causalog.Materialisation("LoanRows", {
							projector: loanRows("l08b_late"),
							timeout: "50 millis",
							runOn: { invoke: slow, slice: "1 second" },
						})
					)
				)
				expect(calls).toBe(1)
				expect(error).toMatchObject({ _tag: "MaterialisationIncomplete", query: "loan_rows" })
				expect((error as { readonly checkpoint?: unknown }).checkpoint).toBeUndefined()
				expect((error as { readonly head?: unknown }).head).toBeUndefined()
				const message = String((error as { readonly message?: unknown }).message)
				expect(message).toContain("ran out of")
				expect(message).toContain("unknown")
			}),
		30_000
	)

	it.live(
		"a query that is not kept warm is refused when the stack is built",
		() =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(
					testStack().plan(
						Causalog.Materialisation("LoanRowsReference", {
							model: lending(LoanRowsReference),
							query: LoanRowsReference,
							schema: WARM,
							url: UNREACHABLE,
						})
					)
				)
				expect(exit._tag).toBe("Failure")
				expect(String(exit._tag === "Failure" ? exit.cause : "")).toContain("is not an alwaysWarm query")
			}),
		30_000
	)
})
