// #210 (L08b): the Lambda half of `Causalog.Materialisation`'s `runOn`. `CausalogAws.backfill(model, { schema,
// projectors })` is a function's listener: given a slice request from the deploy (`{ _tag: "BackfillSlice", query,
// fingerprint, slice }`, `slice` in milliseconds), it fills the query's warm tables (or the declared projector's) for
// that long and answers where the unit is (`{ _tag: "BackfillProgress", unit, checkpoint, head }`), or refuses
// (`{ _tag: "BackfillRefused", query, message }`); any other event (an SQS batch) it leaves to the function's other
// listeners. The function's store is the Postgres store over a database of the test's own on the `GES_PG_URL` server,
// and its handler context is a stand-in with the time left: no AWS account is used. Needs `GES_PG_URL` (skipped
// without it).
import { expect, it } from "@effect/vitest"
import { PgClient } from "@effect/sql-pg"
import { Context, Effect, Layer, Redacted, Schema as S } from "effect"
import * as Arr from "effect/Array"
import { SqlClient } from "effect/sql"
import { Deployment, Materialize, Model, Registry } from "causalog"
import { Postgres } from "@causalog/postgres"

import * as CausalogAws from "../Aws.js"
import { Lambda } from "../internal/alchemy.js"
import { describePg, pgUrl } from "./harness.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { quoteIdent } from "../../../projection/src/SqlText.js"
import * as Warm from "../../../projection-postgres/src/Warm.js"

const registry = Registry.define({
	Lending: {
		LoanMade: { payload: { n: S.Int, amount: S.Int }, oneFactPer: ["n"] },
	},
})

const { Query, Filter } = Model.kit(registry)

const LoanTotals = Query.make("LoanTotals", {
	description: "How many loans were made.",
	params: {},
	sources: () => Filter.tag("LoanMade"),
	fold: (f) => f.count("LoanMade"),
	bound: { events: 10_000 },
	materialize: Materialize.alwaysWarm(),
})

const Lending = Model.make("Lending", { events: registry, commands: [], queries: [LoanTotals] })

/** The schema of the warm tables. */
const WARM = "l08b_warm"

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

/** What a handler's run has: the function's store and a client on the same database. */
type Services = Layer.Success<ReturnType<typeof storeLayer>>

/** A Lambda function's listener, as `CausalogAws.backfill` returns it: an event it does not take is left (void). */
type BackfillHandler = (
	event: unknown
) => Effect.Effect<SliceAnswer, never, Services | Lambda.HandlerContext> | void

const storeLayer = (url: string) =>
	Postgres.layerServerless(registry).pipe(
		Layer.provideMerge(PgClient.layer({ url: Redacted.make(url), maxConnections: 4 }))
	)

/** The URL of `database` on the `GES_PG_URL` server. */
const urlOf = (database: string) => {
	const url = new URL(pgUrl ?? "postgres://unset")
	url.pathname = `/${database}`
	return url.toString()
}

const adminLayer = () => PgClient.layer({ url: Redacted.make(pgUrl ?? "postgres://unset"), maxConnections: 1 })

/** A fresh database for `body`, its layout applied, dropped afterwards; `body` gets the store over it. */
const withStore = <A, E>(body: (context: Context.Context<Services>) => Effect.Effect<A, E>) => {
	const database = `l08b_aws_${Math.random().toString(36).slice(2, 8)}`
	return Effect.acquireUseRelease(
		Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`CREATE DATABASE ${quoteIdent(database)}`)).pipe(
			Effect.provide(adminLayer()),
			Effect.orDie
		),
		() =>
			Effect.gen(function* () {
				const url = urlOf(database)
				yield* Postgres.migrate({}).pipe(
					Effect.provide(PgClient.layer({ url: Redacted.make(url), maxConnections: 1 })),
					Effect.scoped,
					Effect.orDie
				)
				const context = yield* Layer.build(storeLayer(url)).pipe(Effect.orDie)
				return yield* body(context)
			}).pipe(Effect.scoped),
		() =>
			Effect.flatMap(SqlClient.SqlClient, (sql) =>
				sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`)
			).pipe(Effect.provide(adminLayer()), Effect.orDie)
	)
}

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

/** The relations of `schema` and its checkpoints: what a refused request must leave as it was. */
const snapshot = (schema: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const relations = yield* sql.unsafe<{ readonly name: string }>(
			`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			 WHERE n.nspname = $1 AND c.relkind IN ('r', 'v', 'p', 'm') ORDER BY 1`,
			[schema]
		).withoutTransform
		return { relations: relations.map((r) => r.name), checkpoints: yield* checkpoints(schema) }
	})

/** An SQS batch, as the function's queue listeners are given one. */
const sqsEvent = {
	Records: [
		{
			messageId: "message-1",
			receiptHandle: "receipt-message-1",
			body: "{}",
			attributes: {
				ApproximateReceiveCount: "1",
				SentTimestamp: "1766491200000",
				SenderId: "AIDATEST",
				ApproximateFirstReceiveTimestamp: "1766491200001",
			},
			messageAttributes: {},
			md5OfBody: "0",
			eventSource: "aws:sqs",
			eventSourceARN: "arn:aws:sqs:eu-west-1:000000000000:wake",
			awsRegion: "eu-west-1",
		},
	],
}

describePg("#210 CausalogAws.backfill", () => {
	it.live(
		"#210: a Lambda function answers a backfill slice",
		() =>
			withStore((store) =>
				Effect.gen(function* () {
					const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.orDie(Effect.provideContext(effect, store))
					yield* run(
						Effect.flatMap(EventStore, (s) =>
							Effect.forEach(
								Arr.chunksOf(Arr.range(1, 2_000), 500),
								(ns) =>
									s.append(
										DraftEventChain.concat(
											ns.map((n) =>
												DraftEventChain.make(registry).add({ tag: "LoanMade", payload: { n, amount: (n % 7) + 1 }, backlinks: {} })
											)
										)
									),
								{ discard: true }
							)
						)
					)
					const head = yield* run(Effect.flatMap(Sequenced, (s) => s.head.current))
					expect(head).toBe(2_000)

					const handler: BackfillHandler = CausalogAws.backfill(Lending, { schema: WARM, projectors: [] })
					/** The handler's answer to `event`, with 10 seconds left; `undefined` when it leaves the event. */
					const answer = (event: unknown) => {
						const answered = handler(event)
						return Effect.isEffect(answered)
							? Effect.map(
									Effect.provideContext(answered, Context.add(store, Lambda.HandlerContext, handlerContextOf(10_000))),
									(a): SliceAnswer | undefined => a
								)
							: Effect.succeed(undefined)
					}
					const fingerprint = Deployment.queryFingerprint(LoanTotals)
					const unit = Warm.projectors(Lending, { schema: WARM })[0]!.catchUp.id
					const before = yield* run(snapshot(WARM))

					// A query the function's model does not hold: refused, naming it and its fingerprint; nothing changes.
					const unknown = yield* answer({ _tag: "BackfillSlice", query: "LoanAverages", fingerprint: "f-unknown", slice: 10_000 })
					expect(unknown).toMatchObject({ _tag: "BackfillRefused", query: "LoanAverages" })
					const unknownMessage = (unknown as { readonly message: string }).message
					expect(unknownMessage).toContain("LoanAverages")
					expect(unknownMessage).toContain("f-unknown")
					expect(yield* run(snapshot(WARM))).toEqual(before)

					// A fingerprint that differs (the deploy's query is not the function's): refused, naming both.
					const stale = yield* answer({ _tag: "BackfillSlice", query: "LoanTotals", fingerprint: "f-deployed", slice: 10_000 })
					expect(stale).toMatchObject({ _tag: "BackfillRefused", query: "LoanTotals" })
					const staleMessage = (stale as { readonly message: string }).message
					expect(staleMessage).toContain("f-deployed")
					expect(staleMessage).toContain(fingerprint)
					expect(yield* run(snapshot(WARM))).toEqual(before)

					// The query's slice: it answers the unit, its checkpoint and the head, and the checkpoint advanced.
					const first = yield* answer({ _tag: "BackfillSlice", query: "LoanTotals", fingerprint, slice: 10_000 })
					expect(first).toMatchObject({ _tag: "BackfillProgress", unit, head })
					const reached = (first as { readonly checkpoint: number }).checkpoint
					expect(reached).toBeGreaterThan(0)
					expect((yield* run(checkpoints(WARM)))[unit]).toBe(reached)

					// Asked again until done, it reaches the head.
					let last = reached
					for (let i = 0; i < 20 && last < head; i++) {
						const next = yield* answer({ _tag: "BackfillSlice", query: "LoanTotals", fingerprint, slice: 10_000 })
						expect(next).toMatchObject({ _tag: "BackfillProgress", unit, head })
						const checkpoint = (next as { readonly checkpoint: number }).checkpoint
						expect(checkpoint).toBeGreaterThanOrEqual(last)
						last = checkpoint
					}
					expect(last).toBe(head)
					expect((yield* run(checkpoints(WARM)))[unit]).toBe(head)

					// An SQS batch is left to the function's other listeners.
					expect(yield* answer(sqsEvent)).toBeUndefined()
				})
			),
		30_000
	)
})

describePg("CausalogAws.serveBackfill, beyond the criteria", () => {
	it.live(
		"registers a listener that answers a slice over its services and leaves other events",
		() =>
			withStore((store) =>
				Effect.gen(function* () {
					const listeners: Array<(event: unknown) => unknown> = []
					// A stand-in for the function being constructed (Alchemy's `Self` of a Lambda function): it keeps what is
					// registered.
					const host = { listen: (listener: (event: unknown) => unknown) => Effect.sync(() => void listeners.push(listener)) }
					const construction = Context.makeUnsafe<never>(new Map([["Alchemy::Self<AWS.Lambda.Function>", host]]))
					yield* (
						CausalogAws.serveBackfill(Lending, { schema: WARM, services: Layer.succeedContext(store) }) as Effect.Effect<void>
					).pipe(Effect.provideContext(construction))
					expect(listeners).toHaveLength(1)
					const listener = listeners[0]!
					expect(listener(sqsEvent)).toBeUndefined()
					const answered = listener({
						_tag: "BackfillSlice",
						query: "LoanTotals",
						fingerprint: Deployment.queryFingerprint(LoanTotals),
						slice: 10_000,
					}) as Effect.Effect<SliceAnswer, never, Lambda.HandlerContext>
					const answer = yield* Effect.provideService(answered, Lambda.HandlerContext, handlerContextOf(10_000))
					// An empty store: the unit is at the head at once.
					expect(answer).toMatchObject({ _tag: "BackfillProgress", checkpoint: 0, head: 0 })
				})
			),
		30_000
	)
})
