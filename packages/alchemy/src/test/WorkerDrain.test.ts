// #224 (C13): the drain in a Worker, as the `process` function of a Queue consumer (`consumeQueueMessages`), over the
// Worker's Postgres store Layer (`CausalogCloudflare.layerPostgres`). The Hyperdrive binding is the only stand-in, as in
// `WorkerPostgres.test.ts`: `Connect` hands the Layer the local Postgres's connection string. The Queue is not run: the
// test hands `process` a stream of messages whose `ack` and `retry` record their calls. The declared projectors live
// in scratch schemas on the same database, set up by the test (the deploy step's part). Needs `GES_PG_URL` (skipped
// without it, as every Postgres suite).
import { expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Logger, Redacted, References, Schema as S, Stream } from "effect"
import type { Scope } from "effect"
import { SqlClient } from "effect/sql"
import { Model, Registry } from "causalog"
import { Budget } from "causalog/store"
import { Postgres } from "@causalog/postgres"

import * as CausalogCloudflare from "../Cloudflare.js"
import { Hyperdrive, RuntimeContext } from "../internal/alchemy.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { Wake } from "../../../causalog/src/Wake.js"
import { describePg, pgLayer, pgUrl } from "../../../postgres/src/test/postgresFixtures.js"
import { ddl } from "../../../projection/src/Ddl.js"
import { Freshness } from "../../../projection/src/Freshness.js"
import { quoteIdent } from "../../../projection/src/SqlText.js"
import { Projector } from "../../../projection-postgres/src/Builder.js"
import { raw } from "../../../projection-postgres/src/SqlIntent.js"
import * as ProjectorTesting from "../../../projection-postgres/src/testing.js"

const registry = Registry.define({
	T: {
		Counted: { payload: { n: S.Number }, oneFactPer: ["n"] },
		Noted: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

const Counter = Model.make("Counter", { events: registry, commands: [], queries: [] })

/** A declared projector in `schema`: one row per applied event of `tags`. */
const declare = (id: string, schema: string, freshness: Freshness, tags: ReadonlyArray<"Counted" | "Noted">) =>
	Projector.for(registry)
		.withId(id)
		.withName(id)
		.withSchema(schema)
		.freshness(freshness)
		.table("applied", ddl`CREATE TABLE applied (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`)
		.events(tags)
		.on("Counted", (e, ctx) =>
			Effect.succeed([
				raw(ctx.sql`INSERT INTO applied (event_id, n) VALUES (${e.id}, ${e.payload.n})`, { writes: ["applied"] }),
			])
		)
		.on("Noted", (e, ctx) =>
			Effect.succeed([
				raw(ctx.sql`INSERT INTO applied (event_id, n) VALUES (${e.id}, ${e.payload.n})`, { writes: ["applied"] }),
			])
		)
		.build()

type Declared = ReturnType<typeof declare>

/** The binding as `alchemy dev` emulates it: every accessor reads the local Postgres (as `WorkerPostgres.test.ts`'s). */
const LocalHyperdrive = Layer.succeed(Hyperdrive.Connect, () => {
	const url = new URL(pgUrl ?? "postgres://unset")
	return Effect.succeed({
		raw: Effect.die("no runtime Hyperdrive object outside workerd"),
		connectionString: Effect.succeed(Redacted.make(url.toString())),
		host: Effect.succeed(url.hostname),
		port: Effect.succeed(Number(url.port || 5432)),
		user: Effect.succeed(decodeURIComponent(url.username)),
		password: Effect.succeed(Redacted.make(decodeURIComponent(url.password))),
		database: Effect.succeed(url.pathname.slice(1)),
	})
})

/** Only the stand-in binding is called with it. */
const connection = {} as Hyperdrive.Connection

/**
 * The Worker's store Layer on `tableName`, after the deploy step's part (the layout, then the table emptied), with the
 * stand-in binding and the runtime's context. Each append's signal goes to `onAppended`, as a wake's `notify` would.
 */
const workerStore = (tableName: string, onAppended: (signal: Wake.Signal) => Effect.Effect<void>) =>
	Layer.unwrap(CausalogCloudflare.layerPostgres(registry, connection, { tableName, onAppended })).pipe(
		Layer.provide(LocalHyperdrive),
		Layer.provide(RuntimeContext.phantom),
		Layer.provide(
			Layer.effectDiscard(
				Effect.gen(function* () {
					yield* Postgres.migrate({ tableName })
					const sql = yield* SqlClient.SqlClient
					yield* sql`DELETE FROM ${sql(tableName)}`
				}).pipe(Effect.orDie)
			).pipe(Layer.provide(pgLayer({ maxConnections: 1 })))
		)
	)

/** A queue message as Cloudflare's runtime hands it (`Message<Body>`), whose `ack` and `retry` record their calls. */
interface Recorded {
	readonly id: string
	readonly timestamp: Date
	readonly body: string
	readonly attempts: number
	ack(): void
	retry(options?: unknown): void
}

const encodeSignal = S.encodeSync(S.fromJsonString(Wake.Signal))

/** The messages of `bodies`, in order, and what was called on each, by id. */
const messagesOf = (bodies: ReadonlyArray<string>) => {
	const acked: Array<string> = []
	const retried: Array<string> = []
	const messages: ReadonlyArray<Recorded> = bodies.map((body, i) => ({
		id: `message-${i + 1}`,
		timestamp: new Date(),
		body,
		attempts: 1,
		ack: () => void acked.push(`message-${i + 1}`),
		retry: () => void retried.push(`message-${i + 1}`),
	}))
	return { messages, stream: Stream.fromIterable(messages), acked, retried }
}

/** What a Worker's queue handler has: the store, and a client on the same database (the projectors' tables). */
type Services = Layer.Success<ReturnType<typeof workerStore>> | SqlClient.SqlClient

/**
 * The consumer's type, as `consumeQueueMessages` takes it: a stream of messages in, run with the handler's services.
 * Until `drain` exists the call is marked; once it exists, its `process` must be assignable to this.
 */
type Consume = (stream: Stream.Stream<Recorded>) => Effect.Effect<void, unknown, Services | Scope.Scope>

interface Setup {
	readonly interactive: Declared
	readonly near: Declared
	/** The Worker's store and a client on the same database (the projectors' tables). */
	readonly context: Context.Context<Services>
	/** Every append's signal, in order. */
	readonly signals: ReadonlyArray<Wake.Signal>
	readonly append: (tag: "Counted" | "Noted", ns: ReadonlyArray<number>) => Effect.Effect<void>
	readonly head: Effect.Effect<number>
	readonly checkpoint: (projector: Declared) => Effect.Effect<number>
	readonly rows: (projector: Declared) => Effect.Effect<number>
}

/**
 * Two declared projectors, one INTERACTIVE (reads `Counted`) and one NEAR (reads `Counted` and `Noted`), each set up
 * in its own scratch schema, over a fresh Worker store on `tableName`; `body` runs with them.
 */
const withSetup = <A, E>(tableName: string, body: (setup: Setup) => Effect.Effect<A, E, never>) =>
	ProjectorTesting.withScratchSchema("c13_interactive", (interactiveSchema) =>
		ProjectorTesting.withScratchSchema("c13_near", (nearSchema) =>
			Effect.gen(function* () {
				const interactive = declare("c13_interactive", interactiveSchema, Freshness.INTERACTIVE, ["Counted"])
				const near = declare("c13_near", nearSchema, Freshness.NEAR, ["Counted", "Noted"])
				const signals: Array<Wake.Signal> = []
				const store = yield* Layer.build(
					workerStore(tableName, (signal) => Effect.sync(() => void signals.push(signal)))
				)
				const context = Context.merge(store, Context.make(SqlClient.SqlClient, yield* SqlClient.SqlClient))
				yield* Effect.orDie(Effect.provideContext(interactive.catchUp.setup, context))
				yield* Effect.orDie(Effect.provideContext(near.catchUp.setup, context))
				const run = <X, Y>(effect: Effect.Effect<X, Y, Services>) =>
					Effect.orDie(Effect.provideContext(effect, context))
				return yield* body({
					interactive,
					near,
					context,
					signals,
					append: (tag, ns) =>
						run(
							Effect.flatMap(EventStore, (s) =>
								s.append(
									DraftEventChain.concat(
										ns.map((n) => DraftEventChain.make(registry).add({ tag, payload: { n }, backlinks: {} }))
									)
								)
							)
						),
					head: run(Effect.flatMap(Sequenced, (s) => s.head.current)),
					checkpoint: (projector) => run(projector.getCheckpoint),
					rows: (projector) =>
						run(
							Effect.flatMap(SqlClient.SqlClient, (sql) =>
								sql
									.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM ${quoteIdent(projector.schema)}.applied`)
									.withoutTransform.pipe(Effect.map((rows) => rows[0]?.n ?? 0))
							)
						),
				})
			})
		)
	).pipe(Effect.scoped, Effect.provide(pgLayer({ maxConnections: 4 })))

/** What a log line says, its message and its annotations, as one string. */
const logText = (message: unknown, annotations: unknown) => JSON.stringify([message, annotations])

describePg("CausalogCloudflare.drain (#224)", () => {
	it.live(
		"#224: a Queue-woken consumer steps the projectors and a read sees the projection",
		() =>
			withSetup("worker_drain_c1_events", (setup) =>
				Effect.gen(function* () {
					yield* setup.append("Counted", [1, 2, 3])
					yield* setup.append("Counted", [4, 5])
					expect(setup.signals).toHaveLength(2)
					const { stream, acked, retried } = messagesOf(setup.signals.map((signal) => encodeSignal(signal)))

					const consume: Consume = CausalogCloudflare.drain(Counter, {
						classes: ["INTERACTIVE", "NEAR"],
						budget: "20 seconds",
						projectors: [setup.interactive, setup.near],
					})
					yield* Effect.provideContext(Effect.scoped(consume(stream)), setup.context)

					expect(acked).toEqual(["message-1", "message-2"])
					expect(retried).toEqual([])
					const head = yield* setup.head
					expect(yield* setup.checkpoint(setup.interactive)).toBe(head)
					expect(yield* setup.checkpoint(setup.near)).toBe(head)
					expect(yield* setup.rows(setup.interactive)).toBe(5)
					expect(yield* setup.rows(setup.near)).toBe(5)
				})
			),
		30_000
	)

	it.live(
		"#224: messages the drain left behind are retried",
		() =>
			Effect.gen(function* () {
				// A budget of 0: the drain stops before any unit reaches the head, so neither message is done.
				yield* withSetup("worker_drain_c2_budget_events", (setup) =>
					Effect.gen(function* () {
						yield* setup.append("Counted", [1, 2, 3])
						yield* setup.append("Counted", [4, 5])
						const { stream, acked, retried } = messagesOf(setup.signals.map((signal) => encodeSignal(signal)))

						const consume: Consume = CausalogCloudflare.drain(Counter, {
							classes: ["INTERACTIVE", "NEAR"],
							budget: "0 millis",
							projectors: [setup.interactive, setup.near],
						})
						yield* Effect.provideContext(Effect.scoped(consume(stream)), setup.context)

						expect(acked).toEqual([])
						expect(retried).toEqual(["message-1", "message-2"])
						const head = yield* setup.head
						expect(yield* setup.checkpoint(setup.interactive)).toBeLessThan(head)
						expect(yield* setup.checkpoint(setup.near)).toBeLessThan(head)
					})
				)

				// A consumer of INTERACTIVE only, woken by an append whose tags only the NEAR projector reads: nothing of
				// its classes is behind, so the message is acked, and the NEAR projector is left for its own consumer.
				yield* withSetup("worker_drain_c2_class_events", (setup) =>
					Effect.gen(function* () {
						const nearBefore = yield* setup.checkpoint(setup.near)
						yield* setup.append("Noted", [1])
						expect(setup.signals.map((signal) => signal.tags)).toEqual([["Noted"]])
						const { stream, acked, retried } = messagesOf(setup.signals.map((signal) => encodeSignal(signal)))

						const consume: Consume = CausalogCloudflare.drain(Counter, {
							classes: ["INTERACTIVE"],
							budget: "20 seconds",
							projectors: [setup.interactive, setup.near],
						})
						yield* Effect.provideContext(Effect.scoped(consume(stream)), setup.context)

						expect(acked).toEqual(["message-1"])
						expect(retried).toEqual([])
						expect(yield* setup.checkpoint(setup.near)).toBe(nearBefore)
						expect(yield* setup.rows(setup.near)).toBe(0)
					})
				)
			}),
		30_000
	)

	it.live(
		"#224: a message that is not a wake signal is acked and logged, not retried",
		() =>
			withSetup("worker_drain_c3_events", (setup) =>
				Effect.gen(function* () {
					yield* setup.append("Counted", [1, 2, 3, 4, 5])
					const { stream, acked, retried } = messagesOf([`{"not":"a wake signal"}`, encodeSignal(setup.signals[0]!)])

					const warnings: Array<string> = []
					const capturing = Logger.make(({ logLevel, message, fiber }) => {
						if (logLevel === "Warn") warnings.push(logText(message, fiber.getRef(References.CurrentLogAnnotations)))
					})
					const consume: Consume = CausalogCloudflare.drain(Counter, {
						classes: ["INTERACTIVE", "NEAR"],
						budget: "20 seconds",
						projectors: [setup.interactive, setup.near],
					})
					yield* Effect.provideContext(Effect.scoped(consume(stream)), setup.context).pipe(
						Effect.provide(Logger.layer([capturing]))
					)

					// The bad one is acked (a retry would never decode), the good one drained and acked.
					expect([...acked].sort()).toEqual(["message-1", "message-2"])
					expect(retried).toEqual([])
					expect(warnings.filter((line) => line.includes("message-1"))).toHaveLength(1)
					expect(warnings.filter((line) => line.includes("message-2"))).toHaveLength(0)
					const head = yield* setup.head
					expect(yield* setup.checkpoint(setup.interactive)).toBe(head)
					expect(yield* setup.checkpoint(setup.near)).toBe(head)
					expect(yield* setup.rows(setup.interactive)).toBe(5)
				})
			),
		30_000
	)
})

/** Messages of `bodies` of any value (a JSON message's body is its decoded value), recording `ack` and `retry`. */
const valueMessagesOf = (bodies: ReadonlyArray<unknown>) => {
	const acked: Array<string> = []
	const retried: Array<string> = []
	const messages = bodies.map((body, i) => ({
		id: `message-${i + 1}`,
		body,
		ack: () => void acked.push(`message-${i + 1}`),
		retry: () => void retried.push(`message-${i + 1}`),
	}))
	return { stream: Stream.fromIterable(messages), acked, retried }
}

const encodeSignalValue = S.encodeSync(Wake.Signal)

describePg("CausalogCloudflare.drain, beyond the criteria", () => {
	it.live(
		"a body Cloudflare decoded from JSON (contentType json) is a wake signal: drained and acked",
		() =>
			withSetup("worker_drain_json_body_events", (setup) =>
				Effect.gen(function* () {
					yield* setup.append("Counted", [1, 2, 3])
					const { stream, acked, retried } = valueMessagesOf(setup.signals.map((signal) => encodeSignalValue(signal)))
					const consume = CausalogCloudflare.drain(Counter, {
						classes: ["INTERACTIVE", "NEAR"],
						budget: "20 seconds",
						projectors: [setup.interactive, setup.near],
					})
					yield* Effect.provideContext(consume(stream), setup.context)

					expect(acked).toEqual(["message-1"])
					expect(retried).toEqual([])
					const head = yield* setup.head
					expect(yield* setup.checkpoint(setup.interactive)).toBe(head)
					expect(yield* setup.checkpoint(setup.near)).toBe(head)
				})
			),
		30_000
	)

	it.live(
		"without a budget, the run reads the Budget in context",
		() =>
			Effect.gen(function* () {
				for (const [tableName, remaining, reaches] of [
					["worker_drain_budget_ctx_events", "20 seconds", true],
					["worker_drain_budget_ctx_zero_events", "0 millis", false],
				] as const)
					yield* withSetup(tableName, (setup) =>
						Effect.gen(function* () {
							yield* setup.append("Counted", [1, 2])
							const { stream, acked, retried } = valueMessagesOf(
								setup.signals.map((signal) => encodeSignal(signal))
							)
							const consume = CausalogCloudflare.drain(Counter, {
								classes: ["INTERACTIVE"],
								projectors: [setup.interactive],
							})
							yield* Effect.provideContext(consume(stream), setup.context).pipe(
								Effect.provide(Budget.layerFixed(remaining))
							)

							const head = yield* setup.head
							if (reaches) {
								expect(acked).toEqual(["message-1"])
								expect(retried).toEqual([])
								expect(yield* setup.checkpoint(setup.interactive)).toBe(head)
							} else {
								expect(acked).toEqual([])
								expect(retried).toEqual(["message-1"])
								expect(yield* setup.checkpoint(setup.interactive)).toBeLessThan(head)
							}
						})
					)
			}),
		30_000
	)
})
