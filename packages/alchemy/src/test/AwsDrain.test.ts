// #209 (L06): the drain on an AWS function, woken by the wake's SQS queues. The function's store Layer is
// `CausalogAws.layerPostgres`'s, over a stand-in `RDS.Connect` on the local Postgres (as `AwsPostgres.test.ts`'s); the
// queues' bindings are stand-ins too: `SQS.QueueSink` records what each queue was sent (as `AwsWake.test.ts`'s), and
// `SQS.QueueEventSource` records each consumer a function registers, so the test runs its handler on a Lambda SQS
// event of its own. Lambda's handler context is a stand-in whose remaining time the test sets. No AWS account is used:
// the run in one is the owner's check. The declared projectors live in scratch schemas on the same database, set up
// by the test (the deploy step's part). The Postgres suites need `GES_PG_URL` (skipped without it); C4 needs none.
import { describe, expect, it } from "@effect/vitest"
import { Clock, Context, Duration, Effect, Layer, Logger, References, Schema as S, Sink } from "effect"
import { TestClock } from "effect/testing"
import { SqlClient, Statement } from "effect/sql"
import { Model, Registry } from "causalog"
import { Budget } from "causalog/store"
import { Postgres } from "@causalog/postgres"

import * as CausalogAws from "../Aws.js"
import * as Internal from "../internal/alchemy.js"
import { RuntimeContext, Stack } from "../internal/alchemy.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { sequencePosition } from "../../../causalog/src/Position.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { Wake } from "../../../causalog/src/Wake.js"
import { describePg, pgLayer, pgUrl } from "../../../postgres/src/test/postgresFixtures.js"
import { ddl } from "../../../projection/src/Ddl.js"
import { Freshness } from "../../../projection/src/Freshness.js"
import { quoteIdent } from "../../../projection/src/SqlText.js"
import { Projector } from "../../../projection-postgres/src/Builder.js"
import { raw } from "../../../projection-postgres/src/SqlIntent.js"
import * as ProjectorTesting from "../../../projection-postgres/src/testing.js"

type Tag = "Counted" | "Noted" | "Broken"

const registry = Registry.define({
	T: {
		Counted: { payload: { n: S.Number }, oneFactPer: ["n"] },
		Noted: { payload: { n: S.Number }, oneFactPer: ["n"] },
		Broken: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

const Counter = Model.make("Counter", { events: registry, commands: [], queries: [] })

/** A declared projector in `schema`: one row per applied event of `tags`; a `Broken` event fails its handler. */
const declare = (id: string, schema: string, freshness: Freshness, tags: ReadonlyArray<Tag>) =>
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
		.on("Broken", () => Effect.die(new Error("this projector's handler fails")))
		.build()

type Declared = ReturnType<typeof declare>

/** A stand-in for `RDS.Connect`'s service: every execution logs in as the login `GES_PG_URL` names. */
const standInConnect = (_resource: unknown, _options: unknown) => {
	const url = new URL(pgUrl ?? "postgres://unset")
	return Effect.succeed(
		Effect.succeed({
			host: url.hostname,
			port: Number(url.port || 5432),
			database: decodeURIComponent(url.pathname.slice(1)),
			username: decodeURIComponent(url.username),
			password: decodeURIComponent(url.password),
			ssl: false,
			url: url.toString(),
		})
	)
}

/** The deploy step's part: the layout, applied by `Postgres.migrate` on its own pool, then the table emptied. */
const migrated = (tableName: string) =>
	Effect.gen(function* () {
		yield* Postgres.migrate({ tableName })
		const sql = yield* SqlClient.SqlClient
		yield* sql`DELETE FROM ${sql(tableName)}`
	}).pipe(Effect.provide(pgLayer({ maxConnections: 1 })), Effect.orDie)

/** What a drain's handler has: the function's store, and a client on the same database (the projectors' tables). */
type Services = CausalogAws.AwsPostgresServices | SqlClient.SqlClient

/** Lambda's partial-batch response, as the drain answers it. */
interface BatchResponse {
	readonly batchItemFailures: ReadonlyArray<{ readonly itemIdentifier: string }>
}

/**
 * The drain's type, as the test calls it: a Lambda SQS event in, the batch response out, run with the handler's
 * services. Until `drain` exists the call is marked; once it exists, its value must be assignable to this.
 */
type AwsDrain = (event: Internal.SQS.SQSEvent) => Effect.Effect<BatchResponse, unknown, Services>

interface Setup {
	readonly interactive: Declared
	readonly near: Declared
	readonly analytic: Declared
	readonly broken: Declared
	/** The function's store and a client on the same database. */
	readonly context: Context.Context<Services>
	/** Every append's signal, in order. */
	readonly signals: ReadonlyArray<Wake.Signal>
	readonly append: (tag: Tag, ns: ReadonlyArray<number>) => Effect.Effect<void>
	readonly head: Effect.Effect<number>
	readonly checkpoint: (projector: Declared) => Effect.Effect<number>
	readonly rows: (projector: Declared) => Effect.Effect<number>
}

/**
 * Four declared projectors, each in its own scratch schema: INTERACTIVE (reads `Counted`), NEAR (reads `Counted` and
 * `Noted`), ANALYTIC (reads `Counted`) and a NEAR one whose handler fails (reads `Broken`), over a fresh function store
 * on `tableName` (its execution built once, its wake recording each signal); `body` runs with them.
 */
const withSetup = <A, E>(tableName: string, body: (setup: Setup) => Effect.Effect<A, E, never>) =>
	ProjectorTesting.withScratchSchema("l06_interactive", (interactiveSchema) =>
		ProjectorTesting.withScratchSchema("l06_near", (nearSchema) =>
			ProjectorTesting.withScratchSchema("l06_analytic", (analyticSchema) =>
				ProjectorTesting.withScratchSchema("l06_broken", (brokenSchema) =>
					Effect.gen(function* () {
						const interactive = declare("l06_interactive", interactiveSchema, Freshness.INTERACTIVE, ["Counted"])
						const near = declare("l06_near", nearSchema, Freshness.NEAR, ["Counted", "Noted"])
						const analytic = declare("l06_analytic", analyticSchema, Freshness.ANALYTIC, ["Counted"])
						const broken = declare("l06_broken", brokenSchema, Freshness.NEAR, ["Broken"])
						yield* migrated(tableName)
						const signals: Array<Wake.Signal> = []
						const recordingWake = Layer.succeed(Wake, {
							notify: (signal) => Effect.sync(() => void signals.push(signal)),
						})
						// The construction phase binds the cluster; the execution builds the store's Layer.
						const storeLayer = yield* CausalogAws.layerPostgres(registry, {} as never, { tableName }).pipe(
							Effect.provide(Layer.succeed(Internal.RDS.Connect, standInConnect as never))
						)
						const store = yield* Layer.build(
							storeLayer.pipe(Layer.provide(Layer.mergeAll(recordingWake, RuntimeContext.phantom)))
						).pipe(Effect.orDie)
						const context = Context.merge(store, Context.make(SqlClient.SqlClient, yield* SqlClient.SqlClient))
						for (const projector of [interactive, near, analytic, broken])
							yield* Effect.orDie(Effect.provideContext(projector.catchUp.setup, context))
						const run = <X, Y>(effect: Effect.Effect<X, Y, Services>) =>
							Effect.orDie(Effect.provideContext(effect, context))
						return yield* body({
							interactive,
							near,
							analytic,
							broken,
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
			)
		)
	).pipe(Effect.scoped, Effect.provide(pgLayer({ maxConnections: 4 })))

const encodeSignal = S.encodeSync(S.fromJsonString(Wake.Signal))
const decodeSignal = S.decodeUnknownSync(S.fromJsonString(Wake.Signal))

/** An SQS record of the Lambda event, with `body` (as `AwsWake.test.ts`'s). */
const sqsRecord = (messageId: string, body: string): Internal.SQS.SQSRecord => ({
	messageId,
	receiptHandle: `receipt-${messageId}`,
	body,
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
})

/** The Lambda SQS event of `bodies`, whose message ids are `message-1`, `message-2`, … */
const sqsEvent = (bodies: ReadonlyArray<string>): Internal.SQS.SQSEvent => ({
	Records: bodies.map((body, i) => sqsRecord(`message-${i + 1}`, body)),
})

/** The message ids a batch response names. */
const failedIds = (response: BatchResponse | void) =>
	(response?.batchItemFailures ?? []).map((item) => item.itemIdentifier)

/** What a log line says, its message and its annotations, as one string. */
const logText = (message: unknown, annotations: unknown) => JSON.stringify([message, annotations])

/** A stack to declare the queues in, as the function's construction phase has one; `resources` is what was declared. */
const stackOf = () => {
	const stack: Stack["Service"] = { name: "Test", stage: "test", resources: {}, bindings: {}, actions: {} }
	return { resources: stack.resources, layer: Layer.succeed(Stack, stack) }
}
const stackLayer = () => stackOf().layer

/**
 * A checkpoint on what the entry returns. Until the call exists it is marked, and the explicit type keeps the test's
 * own types; once it exists, its value must be assignable to it.
 */
const typed =
	<A, E = unknown, R = never>() =>
	(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		effect

/** What a function's construction phase provides the subscribing call: the stack and the queue event source. */
type Construction = Internal.SQS.QueueEventSource | Stack | RuntimeContext

/** A declared queue, as the stand-ins read it: its ids and its props. */
interface DeclaredQueue {
	readonly FQN: string
	readonly LogicalId: string
	readonly Props: {
		readonly visibilityTimeout?: Duration.Input
		readonly redrivePolicy?: { readonly maxReceiveCount: number }
		readonly messageRetentionPeriod?: unknown
	}
}

/** One consumer a function registered through `SQS.QueueEventSource`: its queue, its props and its handler. */
interface Registered {
	readonly queue: DeclaredQueue
	readonly props: { readonly maximumBatchingWindow?: Duration.Input }
	readonly process: (event: Internal.SQS.SQSEvent) => Effect.Effect<BatchResponse | void, unknown, unknown>
}

/** A stand-in for `SQS.QueueEventSource`'s service: it records each consumer and runs nothing. */
const recordingEventSource = () => {
	const registered: Array<Registered> = []
	const service = <E, Req>(
		queue: Internal.SQS.Queue,
		props: Internal.SQS.MessagesProps,
		process: Internal.SQS.QueueMessagesHandler<E, Req>
	) =>
		Effect.sync(() => {
			registered.push({ queue: queue as unknown as DeclaredQueue, props, process })
		})
	return { registered, layer: Layer.succeed(Internal.SQS.QueueEventSource, service) }
}

/** Runs a registered handler on `event`, with `handler` (Lambda's handler context) provided, as one invocation. */
const invoke = <ROut>(consumer: Registered, event: Internal.SQS.SQSEvent, handler: Layer.Layer<ROut>) =>
	Effect.provide(consumer.process(event), handler) as Effect.Effect<BatchResponse | void, unknown, never>

/** The consumer registered on the queue whose logical id is `logicalId`. */
const consumerOf = (registered: ReadonlyArray<Registered>, logicalId: string) => {
	const found = registered.filter((r) => r.queue.LogicalId === logicalId)
	expect(found, `one consumer on ${logicalId}`).toHaveLength(1)
	return found[0]!
}

const millisOf = (input: Duration.Input | undefined) =>
	input === undefined ? 0 : Duration.toMillis(Duration.fromInputUnsafe(input))

describePg("CausalogAws.drain (#209)", () => {
	it.live(
		"#209: an SQS batch of wakes steps the projectors and a read sees the projection",
		() =>
			Effect.gen(function* () {
				yield* withSetup("aws_drain_c1_events", (setup) =>
					Effect.gen(function* () {
						yield* setup.append("Counted", [1, 2, 3])
						yield* setup.append("Counted", [4, 5])
						expect(setup.signals).toHaveLength(2)
						const event = sqsEvent(setup.signals.map((signal) => encodeSignal(signal)))

						const consume: AwsDrain = CausalogAws.drain(Counter, {
							classes: ["INTERACTIVE", "NEAR"],
							projectors: [setup.interactive, setup.near],
							budget: "20 seconds",
						})
						const response = yield* Effect.provideContext(consume(event), setup.context)

						expect(response).toEqual({ batchItemFailures: [] })
						const head = yield* setup.head
						expect(yield* setup.checkpoint(setup.interactive)).toBe(head)
						expect(yield* setup.checkpoint(setup.near)).toBe(head)
						expect(yield* setup.rows(setup.interactive)).toBe(5)
						expect(yield* setup.rows(setup.near)).toBe(5)
					})
				)

				// Second set: a budget of 0, so the drain stops before any projector reaches the head.
				yield* withSetup("aws_drain_c1_budget_events", (setup) =>
					Effect.gen(function* () {
						yield* setup.append("Counted", [1, 2, 3])
						yield* setup.append("Counted", [4, 5])
						const event = sqsEvent(setup.signals.map((signal) => encodeSignal(signal)))

						const consume: AwsDrain = CausalogAws.drain(Counter, {
							classes: ["INTERACTIVE", "NEAR"],
							projectors: [setup.interactive, setup.near],
							budget: "0 millis",
						})
						const response = yield* Effect.provideContext(consume(event), setup.context)

						expect([...failedIds(response)].sort()).toEqual(["message-1", "message-2"])
						const head = yield* setup.head
						expect(yield* setup.checkpoint(setup.interactive)).toBeLessThan(head)
						expect(yield* setup.checkpoint(setup.near)).toBeLessThan(head)
					})
				)
			}),
		30_000
	)

	it.live(
		"#209: a batch answers per message, by the same rules as the Worker's drain",
		() =>
			Effect.gen(function* () {
				// A signal whose projectors reach the head, one only the failing projector reads, and a body that is not a
				// signal: only the second is retried; the third is not (a retry would never read it), and is logged once.
				yield* withSetup("aws_drain_c2_events", (setup) =>
					Effect.gen(function* () {
						yield* setup.append("Counted", [1, 2, 3])
						yield* setup.append("Broken", [4])
						expect(setup.signals.map((signal) => signal.tags)).toEqual([["Counted"], ["Broken"]])
						const event = sqsEvent([
							encodeSignal(setup.signals[0]!),
							encodeSignal(setup.signals[1]!),
							`{"not":"a wake signal"}`,
						])

						const warnings: Array<string> = []
						const capturing = Logger.make(({ logLevel, message, fiber }) => {
							if (logLevel === "Warn") warnings.push(logText(message, fiber.getRef(References.CurrentLogAnnotations)))
						})
						const consume: AwsDrain = CausalogAws.drain(Counter, {
							classes: ["INTERACTIVE", "NEAR"],
							projectors: [setup.interactive, setup.near, setup.broken],
							budget: "20 seconds",
						})
						const response = yield* Effect.provideContext(consume(event), setup.context).pipe(
							Effect.provide(Logger.layer([capturing]))
						)

						expect(failedIds(response)).toEqual(["message-2"])
						expect(warnings.filter((line) => line.includes("message-3"))).toHaveLength(1)
						expect(warnings.filter((line) => line.includes("message-1"))).toHaveLength(0)
						const head = yield* setup.head
						expect(yield* setup.checkpoint(setup.interactive)).toBe(head)
						expect(yield* setup.checkpoint(setup.near)).toBe(head)
						expect(yield* setup.checkpoint(setup.broken)).toBeLessThan(head)
					})
				)

				// Second set: a consumer of INTERACTIVE only, woken by an append only the NEAR projector reads. Nothing of
				// its classes is behind, so no message fails, and the NEAR projector is left for its own consumer.
				yield* withSetup("aws_drain_c2_class_events", (setup) =>
					Effect.gen(function* () {
						const nearBefore = yield* setup.checkpoint(setup.near)
						yield* setup.append("Noted", [1])
						expect(setup.signals.map((signal) => signal.tags)).toEqual([["Noted"]])
						const event = sqsEvent(setup.signals.map((signal) => encodeSignal(signal)))

						const consume: AwsDrain = CausalogAws.drain(Counter, {
							classes: ["INTERACTIVE"],
							projectors: [setup.interactive, setup.near],
							budget: "20 seconds",
						})
						const response = yield* Effect.provideContext(consume(event), setup.context)

						expect(failedIds(response)).toEqual([])
						expect(yield* setup.checkpoint(setup.near)).toBe(nearBefore)
						expect(yield* setup.rows(setup.near)).toBe(0)
					})
				)
			}),
		30_000
	)
})

/** Two tags: a loan (INTERACTIVE, as the wake is told) and a book (NEAR). */
const lending = Registry.define({
	Lending: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
		LoanOpened: { payload: { member: S.String }, oneFactPer: ["member"] },
	},
})
const Lending = Model.make("Lending", { events: lending, commands: [], queries: [], rules: [] })

/** One message a queue was sent, with the clock's time when it was sent. */
interface Sent {
	readonly at: number
	readonly body: string
}

/**
 * A stand-in for `SQS.QueueSink`'s service: the sink bound to a queue records each message body, with the clock's
 * time, under that queue's fully qualified name; the queues named in `failing` fail every send.
 */
const recordingSinks = (failing: ReadonlyArray<string> = []) => {
	const sent: Record<string, Array<Sent>> = {}
	const service = (queue: { readonly FQN: string }) =>
		Effect.succeed(
			Sink.forEach((entry: { readonly MessageBody?: string | undefined }) =>
				failing.includes(queue.FQN)
					? Effect.die(new Error(`${queue.FQN} refuses the send`))
					: Effect.map(Clock.currentTimeMillis, (at) => {
							;(sent[queue.FQN] ??= []).push({ at, body: entry.MessageBody ?? "" })
						})
			)
		)
	return { sent, service }
}

/** Lets forked work (a send the wake runs on its own fiber) run before the clock moves. */
const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true })

/** Moves the TestClock to `ms` after `start`, running what falls due on the way. */
const to = (start: number, ms: number) =>
	Effect.flatMap(Clock.currentTimeMillis, (now) =>
		Effect.andThen(TestClock.adjust(Duration.millis(Math.max(0, start + ms - now))), settle)
	)

const loan = (seq: number) => ({ position: sequencePosition(seq), tags: ["LoanOpened"] })
const book = (seq: number) => ({ position: sequencePosition(seq), tags: ["BookAdded"] })

describe("CausalogAws.wake (#209)", () => {
	it.effect("#209: every append reaches the minute queue, and an idle model runs nothing", () =>
		Effect.gen(function* () {
			// The queues: ANALYTIC as well, with its dead-letter queue, under the model's logical ids.
			const declared = yield* CausalogAws.wakeQueues(Lending).pipe(Effect.provide(stackLayer()))
			const analyticQueue = declared.ANALYTIC as unknown as DeclaredQueue
			const analyticDeadLetter = declared.deadLetters.ANALYTIC as unknown as DeclaredQueue
			expect(analyticQueue.LogicalId).toBe("LendingWakeANALYTIC")
			expect(analyticDeadLetter.LogicalId).toBe("LendingWakeANALYTICDeadLetter")
			expect(analyticQueue.Props.redrivePolicy?.maxReceiveCount).toBe(5)

			const debounce = 2_000
			/** A wake over recording sinks, in one stack; `failing` names the queues whose sends fail. */
			const wakeWith = (failing: (queues: { readonly ANALYTIC: string }) => ReadonlyArray<string>) =>
				Effect.gen(function* () {
					const stack = stackLayer()
					const queues = yield* CausalogAws.wakeQueues(Lending).pipe(Effect.provide(stack))
					const analyticFqn: string = queues.ANALYTIC.FQN
					const fqn = { INTERACTIVE: queues.INTERACTIVE.FQN, NEAR: queues.NEAR.FQN, ANALYTIC: analyticFqn }
					const sinks = recordingSinks(failing(fqn))
					const wake = yield* Layer.build(
						CausalogAws.wake(Lending, { interactiveTags: ["LoanOpened"], debounce: Duration.millis(debounce) }).pipe(
							Layer.provide(Layer.mergeAll(Layer.succeed(Internal.SQS.QueueSink, sinks.service), stack))
						)
					)
					const sentTo = (queue: keyof typeof fqn) =>
						(sinks.sent[fqn[queue]] ?? []).map((s) => ({ at: s.at, signal: decodeSignal(s.body) }))
					return { notify: Context.get(wake, Wake).notify, sentTo }
				})

			yield* Effect.scoped(
				Effect.gen(function* () {
					const { notify, sentTo } = yield* wakeWith(() => [])
					const start = yield* Clock.currentTimeMillis
					// An INTERACTIVE append: one message on INTERACTIVE and one on ANALYTIC, at once.
					yield* notify(loan(1))
					yield* settle
					expect(sentTo("INTERACTIVE").map((s) => s.signal)).toEqual([loan(1)])
					expect(sentTo("ANALYTIC")).toEqual([{ at: start, signal: loan(1) }])

					// Three NEAR appends within one debounce window: three messages on ANALYTIC, each at once.
					for (const [i, ms] of [100, 600, 1_100].entries()) {
						yield* to(start, ms)
						yield* notify(book(i + 2))
						yield* settle
					}
					expect(sentTo("ANALYTIC")).toEqual([
						{ at: start, signal: loan(1) },
						{ at: start + 100, signal: book(2) },
						{ at: start + 600, signal: book(3) },
						{ at: start + 1_100, signal: book(4) },
					])

					// The NEAR window ends (its trailing send), then no append for twice the window: nothing more is sent.
					yield* to(start, 100 + debounce)
					const counts = () => ["INTERACTIVE", "NEAR", "ANALYTIC"].map((q) => sentTo(q as "NEAR").length)
					const settled = counts()
					yield* to(start, 100 + 3 * debounce)
					expect(counts(), "an idle model: no message on any queue").toEqual(settled)
					expect(settled).toEqual([1, 2, 4])
				})
			)

			// Second set: the ANALYTIC queue refuses every send, and the other queues are still sent theirs.
			yield* Effect.scoped(
				Effect.gen(function* () {
					const { notify, sentTo } = yield* wakeWith((queues) => [queues.ANALYTIC])
					yield* notify(loan(1))
					yield* settle
					yield* notify(book(2))
					yield* settle
					expect(sentTo("INTERACTIVE").map((s) => s.signal)).toEqual([loan(1)])
					expect(sentTo("NEAR").map((s) => s.signal)).toEqual([book(2)])
					expect(sentTo("ANALYTIC")).toEqual([])
				})
			)
		})
	)
})

/** The stand-in handler context's remaining time, as Lambda's `context.getRemainingTimeInMillis()` answers it. */
const handlerContextOf = (remainingMillis: number) => ({
	functionName: "drain",
	functionVersion: "$LATEST",
	invokedFunctionArn: "arn:aws:lambda:eu-west-1:000000000000:function:drain",
	memoryLimitInMB: "1024",
	awsRequestId: "request-1",
	logGroupName: "/aws/lambda/drain",
	logStreamName: "stream",
	callbackWaitsForEmptyEventLoop: false,
	getRemainingTimeInMillis: () => remainingMillis,
	done: () => undefined,
	fail: () => undefined,
	succeed: () => undefined,
})

describePg("CausalogAws.consumeWakes (#209)", () => {
	it.live(
		"#209: consumeWakes subscribes one function to the three queues",
		() =>
			withSetup("aws_drain_c5_events", (setup) =>
				Effect.gen(function* () {
					const source = recordingEventSource()
					const stack = stackOf()
					// The function's construction phase: one call subscribes it to the wake's queues.
					const subscribe = typed<void, unknown, Construction>()(
						CausalogAws.consumeWakes(Counter, {
							projectors: [setup.interactive, setup.near, setup.analytic],
							services: Layer.succeedContext(setup.context),
						})
					)
					yield* Effect.provide(subscribe, Layer.mergeAll(source.layer, stack.layer, RuntimeContext.phantom))
					// It declares the wake's queues and nothing else: no schedule.
					expect(Object.keys(stack.resources).sort()).toEqual(
						["ANALYTIC", "INTERACTIVE", "NEAR"].flatMap((c) => [`CounterWake${c}`, `CounterWake${c}DeadLetter`]).sort()
					)

					// Three consumers, no schedule: INTERACTIVE with no batching window, NEAR 2 seconds, ANALYTIC 1 minute.
					expect(source.registered.map((r) => r.queue.LogicalId).sort()).toEqual([
						"CounterWakeANALYTIC",
						"CounterWakeINTERACTIVE",
						"CounterWakeNEAR",
					])
					const interactive = consumerOf(source.registered, "CounterWakeINTERACTIVE")
					const near = consumerOf(source.registered, "CounterWakeNEAR")
					const analytic = consumerOf(source.registered, "CounterWakeANALYTIC")
					expect(millisOf(interactive.props.maximumBatchingWindow)).toBe(0)
					expect(millisOf(near.props.maximumBatchingWindow)).toBe(2_000)
					expect(millisOf(analytic.props.maximumBatchingWindow)).toBe(60_000)
					// A message stays hidden for at least the drain function's run (60 seconds at most), and ANALYTIC's for
					// its batching window as well.
					expect(millisOf(interactive.queue.Props.visibilityTimeout)).toBeGreaterThanOrEqual(60_000)
					expect(millisOf(near.queue.Props.visibilityTimeout)).toBeGreaterThanOrEqual(60_000)
					expect(millisOf(analytic.queue.Props.visibilityTimeout)).toBeGreaterThanOrEqual(180_000)

					const handler = Layer.succeed(Internal.Lambda.HandlerContext, handlerContextOf(20_000))

					// An empty batch runs no SQL statement.
					const statements: Array<string> = []
					for (const consumer of [interactive, near, analytic])
						yield* invoke(consumer, sqsEvent([]), handler).pipe(
							Effect.provideService(Statement.CurrentTransformer, (statement) => {
								statements.push(statement.compile()[0])
								return Effect.succeed(statement)
							})
						)
					expect(statements, "an empty batch: no statement").toEqual([])

					// A tag all three projectors read. The INTERACTIVE queue's handler steps INTERACTIVE and NEAR only.
					yield* setup.append("Counted", [1, 2, 3])
					const event = sqsEvent(setup.signals.map((signal) => encodeSignal(signal)))
					expect(failedIds(yield* invoke(interactive, event, handler))).toEqual([])
					const head = yield* setup.head
					expect(yield* setup.checkpoint(setup.interactive)).toBe(head)
					expect(yield* setup.checkpoint(setup.near)).toBe(head)
					expect(yield* setup.checkpoint(setup.analytic)).toBeLessThan(head)

					// Another append puts all three behind; the ANALYTIC queue's handler, woken by it, steps all three.
					yield* setup.append("Counted", [4, 5])
					const later = sqsEvent([encodeSignal(setup.signals[setup.signals.length - 1]!)])
					const newHead = yield* setup.head
					for (const projector of [setup.interactive, setup.near, setup.analytic])
						expect(yield* setup.checkpoint(projector), `${projector.id} behind before ANALYTIC runs`).toBeLessThan(newHead)
					expect(failedIds(yield* invoke(analytic, later, handler))).toEqual([])
					expect(yield* setup.checkpoint(setup.interactive)).toBe(newHead)
					expect(yield* setup.checkpoint(setup.near)).toBe(newHead)
					expect(yield* setup.checkpoint(setup.analytic)).toBe(newHead)
					expect(yield* setup.rows(setup.interactive)).toBe(5)
					expect(yield* setup.rows(setup.near)).toBe(5)
					expect(yield* setup.rows(setup.analytic)).toBe(5)
				})
			),
		30_000
	)

	it.live(
		"#209: the drain's budget is the invocation's remaining time less a margin",
		() =>
			Effect.gen(function* () {
				const remaining = Effect.flatMap(Budget, (budget) => budget.remaining)
				// The remaining time less the margin (3 seconds unless given), never below zero.
				for (const [left, margin, expected] of [
					[10_000, undefined, 7_000],
					[10_000, "1 second", 9_000],
					[2_000, undefined, 0],
				] as const) {
					const handler = Layer.succeed(Internal.Lambda.HandlerContext, handlerContextOf(left))
					const layer: Layer.Layer<Budget> = Layer.provide(CausalogAws.layerBudget(margin === undefined ? {} : { margin }), handler)
					const read = yield* remaining.pipe(Effect.provide(layer))
					expect(Duration.toMillis(read), `${left} ms left, margin ${margin ?? "default"}`).toBe(expected)
				}

				// consumeWakes without a budget reads it: with 2,000 ms left, the default margin leaves none.
				yield* withSetup("aws_drain_c6_events", (setup) =>
					Effect.gen(function* () {
						const source = recordingEventSource()
						const subscribe = typed<void, unknown, Construction>()(
							CausalogAws.consumeWakes(Counter, {
								projectors: [setup.interactive],
								services: Layer.succeedContext(setup.context),
							})
						)
						yield* Effect.provide(subscribe, Layer.mergeAll(source.layer, stackLayer(), RuntimeContext.phantom))
						const before = yield* setup.checkpoint(setup.interactive)
						yield* setup.append("Counted", [1, 2])
						const event = sqsEvent(setup.signals.map((signal) => encodeSignal(signal)))

						const handler = Layer.succeed(Internal.Lambda.HandlerContext, handlerContextOf(2_000))
						const response = yield* invoke(consumerOf(source.registered, "CounterWakeINTERACTIVE"), event, handler)

						expect(failedIds(response)).toEqual(["message-1"])
						expect(yield* setup.checkpoint(setup.interactive)).toBe(before)
					})
				)
			}),
		30_000
	)

	it.live(
		"consumeWakes: a given budget or margin, and services that fail to build",
		() =>
			withSetup("aws_drain_options_events", (setup) =>
				Effect.gen(function* () {
					/** The NEAR queue's consumer of `consumeWakes` with `options`, over the NEAR projector. */
					const nearConsumer = (options: {
						readonly budget?: Duration.Input
						readonly margin?: Duration.Input
						readonly services?: Layer.Layer<Services, string>
					}) =>
						Effect.gen(function* () {
							const source = recordingEventSource()
							yield* CausalogAws.consumeWakes(Counter, {
								projectors: [setup.near],
								services: options.services ?? Layer.succeedContext(setup.context),
								...(options.budget === undefined ? {} : { budget: options.budget }),
								...(options.margin === undefined ? {} : { margin: options.margin }),
							}).pipe(Effect.provide(Layer.mergeAll(source.layer, stackLayer())))
							return consumerOf(source.registered, "CounterWakeNEAR")
						})
					const latest = () => sqsEvent([encodeSignal(setup.signals[setup.signals.length - 1]!)])

					// A given budget: no handler context is read.
					yield* setup.append("Noted", [1])
					const budgeted = yield* nearConsumer({ budget: "20 seconds" })
					expect(failedIds(yield* invoke(budgeted, latest(), Layer.empty))).toEqual([])
					expect(yield* setup.checkpoint(setup.near)).toBe(yield* setup.head)

					// A margin of 1 second leaves 1 of 2 seconds: enough for the step.
					yield* setup.append("Noted", [2])
					const margined = yield* nearConsumer({ margin: "1 second" })
					const handler = Layer.succeed(Internal.Lambda.HandlerContext, handlerContextOf(2_000))
					expect(failedIds(yield* invoke(margined, latest(), handler))).toEqual([])
					expect(yield* setup.checkpoint(setup.near)).toBe(yield* setup.head)

					// Services that fail to build fail the batch, so SQS delivers every message again.
					yield* setup.append("Noted", [3])
					const broken = yield* nearConsumer({ budget: "20 seconds", services: Layer.effectContext(Effect.fail("down")) })
					const exit = yield* Effect.exit(invoke(broken, latest(), Layer.empty))
					expect(exit._tag).toBe("Failure")
					expect(yield* setup.checkpoint(setup.near)).toBeLessThan(yield* setup.head)
				})
			),
		30_000
	)
})
