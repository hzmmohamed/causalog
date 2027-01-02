/**
 * `@causalog/alchemy/Aws`: the AWS Layers, imported as `CausalogAws`:
 *
 *     import * as CausalogAws from "@causalog/alchemy/Aws"
 *
 * This entry holds the Postgres store on a function ({@link layerPostgres}, over `RDS.Connect`), the wake as one SQS
 * queue per class ({@link wake}, {@link wakeQueues}), {@link fromSqs}, which reads an SQS batch back as wake
 * signals, and the drain on those queues: {@link consumeWakes} subscribes one function to all three, {@link drain}
 * is one queue's handler, and {@link layerBudget} gives it the invocation's time. {@link alarms} declares the
 * CloudWatch alarms on those queues. Archive, blobs and identity come
 * later (`docs/architecture/alchemy-integration.md` §3.2). No environment variable is read: the deploy writes the
 * bindings, and the function reaches the database and the queues through them.
 *
 * @module
 */
import { PgClient } from "@effect/sql-pg"
import { Duration, Effect, Layer, Redacted, Schema as S, Sink, Stream } from "effect"
import { Postgres } from "@causalog/postgres"
import type { PostgresStoreOptions } from "@causalog/postgres"
import { Budget, Wake } from "causalog/store"
import type { EventStoreReader, Sequenced } from "causalog/store"
import type { Registry } from "causalog"
import { storageFailureOf } from "causalog/store/authoring"
import type { Model } from "causalog"
import type { SqlClient } from "effect/sql"
import { CloudWatch, Lambda, RDS, SQS, Stack } from "./internal/alchemy.js"
import type { Input, RuntimeContext } from "./internal/alchemy.js"
import * as SharedDrain from "./internal/drain.js"
import { Deployment } from "causalog"
import { Warm } from "@causalog/projection-postgres"
import { Backfill } from "@causalog/projection-hosting"
import { projectorFingerprint } from "./Materialisation.js"
import type { BackfillAnswer, BackfillSlice, MaterialisedProjector } from "./Materialisation.js"

// --- layerPostgres ---

/**
 * The options of {@link layerPostgres}: the Postgres store's, without the live machinery. A function is a short-lived
 * host: it neither listens, polls, migrates nor backfills (the store is `Postgres.layerServerless`), so the options
 * that tune the live machinery are not offered, and neither is the outbound queue (`syncQueue`). The store's layout
 * is the deploy step's. `onAppended` is not offered either: the store hands each append to the {@link Wake} it is
 * provided ({@link wake}'s, or `Wake.layerNone`). The registry is {@link layerPostgres}'s first argument.
 *
 * @since 0.1.0
 * @experimental
 */
export interface AwsPostgresOptions
	extends Omit<
		PostgresStoreOptions,
		"onAppended" | "listenCycleInterval" | "livePollInterval" | "gapTimeout" | "stallWarnAfter" | "syncQueue"
	> {
	/**
	 * How the function logs in: `RDS.Connect`'s options. By secret unless given (the database's managed master user
	 * secret, or `secret`); `{ auth: "iam", username }` logs in by an IAM token, minted per execution. The VPC
	 * attachment (`subnetIds`, `securityGroupIds`) and the `database` go here too.
	 */
	readonly connect?: RDS.ConnectOptions
	/**
	 * How the connection's TLS is checked, when the binding asks for TLS (an IAM login always does). Unless given, the
	 * connection is encrypted but the server's certificate is not verified: what `RDS.Connect`'s own `sslmode=no-verify`
	 * means, and enough against an eavesdropper inside the VPC, not against an impersonated server. With `{ ca }` the
	 * certificate is verified against that bundle (PEM text), and its name against the host: give it the RDS bundle
	 * (`https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`, or the region's) to refuse any other server.
	 */
	readonly tls?: { readonly ca: string | ReadonlyArray<string> }
}

/**
 * The services {@link layerPostgres}'s Layer provides: the store and its capabilities, without the outbound queue.
 *
 * @since 0.1.0
 * @experimental
 */
export type AwsPostgresServices = Layer.Success<ReturnType<typeof storeLayerOf>>

/**
 * Why {@link layerPostgres}'s Layer fails to build: the login, a storage failure (`StorageUnreachable` when the database
 * cannot be reached), the schema not applied yet, or a newer layout.
 *
 * @since 0.1.0
 * @experimental
 */
export type AwsPostgresError =
	| Layer.Error<ReturnType<typeof storeLayerOf>>
	| Effect.Error<Effect.Success<ReturnType<RDS.Connect["Service"]>>>

const storeLayerOf = (
	registry: Registry.Any,
	options: Omit<AwsPostgresOptions, "connect" | "tls">,
	onAppended: Wake["Service"]["notify"]
) =>
	Postgres.layerServerless(registry, { ...options, syncQueue: false, onAppended })

/**
 * The Postgres store of `registry` on an AWS function (Lambda), over `RDS.Connect`: `@effect/sql-pg`'s client, opened per
 * execution from the `ConnectionInfo` the binding resolves.
 *
 * Run it in the function's construction phase: it binds `cluster` (an Aurora cluster, an RDS instance, a proxy or a
 * proxy endpoint) to the function, so the deploy grants the login's permission (`secretsmanager:GetSecretValue`
 * on the secret, or `rds-db:connect` for an IAM user) and writes the address; no environment variable is written by
 * hand. It returns the store's Layer. Provide that Layer to each handler, not to the construction phase: each
 * execution resolves the login once (an IAM token is minted per execution, and lives 15 minutes), opens its pool
 * with it, builds the store (one round trip, the store's instance id), and closes the pool when the execution ends.
 *
 * TLS: when the binding asks for it, the connection is encrypted without verifying the server's certificate, unless
 * `tls: { ca }` names the bundle to verify it against (the RDS one). The client is built from the `ConnectionInfo`'s
 * host, port, database, username and password.
 *
 * The store is `Postgres.layerServerless`: no LISTEN, no frontier poll, no DDL, no backfill; `subscribe` is
 * unavailable and `Sequenced.head` is the highest sequence number. Its build fails with `StoreLayoutNotMigrated`
 * until the deploy step has applied the layout (`Causalog.StoreSchema`, or `Postgres.migrate`). Each append's signal goes to the
 * {@link Wake} the Layer is provided.
 *
 * **Example** (The Postgres store on a Lambda function)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { HttpServerRequest, HttpServerResponse } from "effect/http"
 * import { Actor, Commands } from "causalog"
 * import { Wake } from "causalog/store"
 * import * as CausalogAws from "@causalog/alchemy/Aws"
 * import { BookAdded, library } from "./library.js"
 *
 * // The stack's database: an Aurora cluster (`AWS.RDS.Aurora(…)`'s `cluster`), an RDS instance or a proxy.
 * type Cluster = Parameters<typeof CausalogAws.layerPostgres>[1]
 *
 * // Unauthenticated: every request runs as the anonymous actor.
 * const addBook = Effect.gen(function* () {
 *   const query = new URL((yield* HttpServerRequest.HttpServerRequest).url, "http://library").searchParams
 *   const added = yield* Commands.run(BookAdded, { title: query.get("title") ?? "", isbn: query.get("isbn") ?? "" })
 *   return yield* HttpServerResponse.json({ position: added.position })
 * }).pipe(Actor.provide(Actor.anonymous))
 *
 * // The function's construction phase; the function provides `AWS.RDS.ConnectHttp`.
 * export const construct = (cluster: Cluster) =>
 *   Effect.gen(function* () {
 *     const store = yield* CausalogAws.layerPostgres(library, cluster, { tableName: "library_events" })
 *     // Built per execution; no drain to wake, so each append's signal goes nowhere.
 *     return { fetch: addBook.pipe(Effect.provide(store), Effect.provide(Wake.layerNone)) }
 *   })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerPostgres = (
	registry: Registry.Any,
	cluster: RDS.ConnectResource,
	options: AwsPostgresOptions = {}
): Effect.Effect<
	Layer.Layer<AwsPostgresServices, AwsPostgresError, RuntimeContext | Wake>,
	never,
	RDS.Connect
> => {
	const { connect: connectOptions, tls, ...storeOptions } = options
	return Effect.map(RDS.Connect(cluster, connectOptions ?? {}), (connect) =>
		Layer.unwrap(
			Effect.gen(function* () {
				const wake = yield* Wake
				// Once per execution: by IAM token, a new token each time.
				const info = yield* connect
				// The client's own failure is a storage failure too, named by the driver's error.
				const client = Layer.effectContext(
					Layer.build(PgClient.layer(clientConfig(info, tls))).pipe(
						Effect.mapError((error) => storageFailureOf(error, "connecting to the store"))
					)
				)
				return storeLayerOf(registry, storeOptions, wake.notify).pipe(Layer.provide(client))
			})
		)
	)
}

/**
 * The client's settings from the binding's `ConnectionInfo`, by its parts: its `url` carries `sslmode=no-verify`,
 * which `@effect/sql-pg` does not read.
 */
const clientConfig = (info: RDS.ConnectionInfo, tls: AwsPostgresOptions["tls"]): PgClient.PgClientConfig => ({
	host: info.host,
	port: info.port,
	...(info.database !== undefined ? { database: info.database } : {}),
	...(info.username !== undefined ? { username: info.username } : {}),
	...(info.password !== undefined ? { password: Redacted.make(info.password) } : {}),
	ssl: !info.ssl ? false : tls === undefined ? { rejectUnauthorized: false } : { ca: [tls.ca].flat() },
})

// --- wake ---

/**
 * The wake's queues, one per class, as {@link wakeQueues} declares them, each with its dead-letter queue.
 *
 * @since 0.1.0
 * @experimental
 */
export interface WakeQueues {
	/** Signals with an INTERACTIVE tag, each sent at once. */
	readonly INTERACTIVE: SQS.Queue
	/** Every other signal, debounced per instance. */
	readonly NEAR: SQS.Queue
	/**
	 * Every signal, each sent at once: its consumer gathers them for up to a minute ({@link consumeWakes}), and wakes
	 * the ANALYTIC projectors. An idle model sends it nothing, so nothing runs.
	 */
	readonly ANALYTIC: SQS.Queue
	/** Where a message goes after it was received 5 times without being deleted. */
	readonly deadLetters: {
		readonly INTERACTIVE: SQS.Queue
		readonly NEAR: SQS.Queue
		readonly ANALYTIC: SQS.Queue
	}
}

/** How many receives a wake message gets before it moves to its dead-letter queue. */
const deadLetterAfter = 5

/** The wake's classes, each with its queue. */
type WakeClass = "INTERACTIVE" | "NEAR" | "ANALYTIC"

/**
 * How long a received message stays hidden: six times a drain function's timeout of 60 seconds, plus the consumer's
 * batching window, as AWS advises for a Lambda event source. Fixed, not derived from the drain function: the writer
 * and the stack declare the same queues and do not know its timeout.
 */
const visibilityTimeout: Record<WakeClass, Duration.Input> = {
	INTERACTIVE: "6 minutes",
	NEAR: "362 seconds",
	ANALYTIC: "7 minutes",
}

/** One class's queue and its dead-letter queue, with logical ids from the model's name. */
const classQueue = (model: string, wakeClass: WakeClass) =>
	Effect.gen(function* () {
		const declare = yield* SQS.Queue
		const deadLetter = yield* declare(`${model}Wake${wakeClass}DeadLetter`, {
			messageRetentionPeriod: "14 days",
		})
		const queue = yield* declare(`${model}Wake${wakeClass}`, {
			visibilityTimeout: visibilityTimeout[wakeClass],
			redrivePolicy: { deadLetterTargetArn: deadLetter.queueArn, maxReceiveCount: deadLetterAfter },
		})
		return { queue, deadLetter }
	})

/**
 * The wake's queues in the stack: one SQS queue per wake class (`INTERACTIVE`, `NEAR`, `ANALYTIC`), each with a
 * dead-letter queue, under logical ids made from the model's name (`<Model>WakeINTERACTIVE`, `<Model>WakeNEAR`,
 * `<Model>WakeANALYTIC`, and `…DeadLetter`). The ids are stable, so every call in one stack names the same queues:
 * the writer's {@link wake} and the drain's {@link consumeWakes} agree without either passing a URL.
 *
 * A received message stays hidden for six times a drain function's timeout of 60 seconds plus its consumer's batching
 * window, as AWS advises: 6 minutes (INTERACTIVE), 6 minutes 2 seconds (NEAR), 7 minutes (ANALYTIC). The values are
 * fixed, since the writer and the stack declare the same queues and do not know the drain function's timeout. A batch
 * whose function crashed or timed out therefore waits up to that long before it is delivered again; in exchange, a
 * batch Lambda throttles is not counted towards the 5 receives after which a message moves to its dead-letter queue,
 * where it is kept 14 days. A drain function's timeout above the visibility timeout is refused by AWS when the
 * event-source mapping is created; one between 60 seconds and the visibility timeout is accepted, but a batch may
 * then be delivered again while it is still running.
 *
 * Call it in the stack, or in a function's construction phase; it needs only the stack.
 *
 * **Example** (Declaring the wake's queues in the stack)
 *
 * ```ts
 * import { Effect } from "effect"
 * import * as CausalogAws from "@causalog/alchemy/Aws"
 * import { Library } from "./library.js"
 *
 * // The stack's body, once: `LibraryWakeINTERACTIVE`, `LibraryWakeNEAR`, `LibraryWakeANALYTIC` and their
 * // dead-letter queues. `CausalogAws.wake(Library, …)` in a function names the same queues.
 * export const resources = Effect.gen(function* () {
 *   const queues = yield* CausalogAws.wakeQueues(Library)
 *   return { interactive: queues.INTERACTIVE.queueUrl, near: queues.NEAR.queueUrl, analytic: queues.ANALYTIC.queueUrl }
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const wakeQueues = (model: Model.Model): Effect.Effect<WakeQueues, never, Stack> =>
	Effect.gen(function* () {
		// Read so the type says what declaring a resource needs: the stack it registers in.
		yield* Stack
		const interactive = yield* classQueue(model.name, "INTERACTIVE")
		const near = yield* classQueue(model.name, "NEAR")
		const analytic = yield* classQueue(model.name, "ANALYTIC")
		return {
			INTERACTIVE: interactive.queue,
			NEAR: near.queue,
			ANALYTIC: analytic.queue,
			deadLetters: { INTERACTIVE: interactive.deadLetter, NEAR: near.deadLetter, ANALYTIC: analytic.deadLetter },
		}
	})

/**
 * The options of {@link wake}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface AwsWakeOptions {
	/**
	 * The tags whose appends are INTERACTIVE: a signal with one of them is sent at once to the INTERACTIVE queue, and
	 * only there. Every other signal goes to NEAR.
	 */
	readonly interactiveTags: ReadonlyArray<string>
	/** NEAR's debounce window, per instance: a leading send, then one trailing send per window. 2 seconds unless given. */
	readonly debounce?: Duration.Input
}

/** A message sink of `SQS.QueueSink`'s, taking the message's body. */
const bodies = <E, R>(sink: Sink.Sink<void, SQS.QueueSinkEntry, ReadonlyArray<SQS.QueueSinkEntry>, E, R>) =>
	Sink.mapInput(sink, (body: string): SQS.QueueSinkEntry => ({ MessageBody: body }))

/**
 * The {@link Wake} of a function, over the model's {@link wakeQueues}: `Wake.fromSinks` with an `SQS.QueueSink` on
 * each queue. A signal with an `interactiveTags` tag goes to INTERACTIVE at once; any other goes to NEAR, debounced
 * per instance (`debounce`, 2 seconds unless given). Every signal also goes to ANALYTIC at once, whose consumer
 * gathers them for a minute: it wakes the ANALYTIC projectors, and repairs a NEAR trailing send lost when the
 * function was frozen inside its window. Each message is the JSON of a `Wake.Signal`. `notify` never fails: a send
 * that fails is logged, the other queues are still sent theirs, and the append it follows has committed.
 *
 * Build it in the function's construction phase, so its window outlives one execution, and provide it under
 * {@link layerPostgres}'s Layer. It binds a sender to each queue: the deploy grants `sqs:SendMessage` on those three
 * only.
 *
 * **Example** (Waking the drains after each append)
 *
 * ```ts
 * import { Effect, Layer, Scope } from "effect"
 * import { HttpServerResponse } from "effect/http"
 * import { Actor, Commands } from "causalog"
 * import * as CausalogAws from "@causalog/alchemy/Aws"
 * import { Library, MemberRegistered, library } from "./library.js"
 *
 * // The stack's database: an Aurora cluster (`AWS.RDS.Aurora(…)`'s `cluster`), an RDS instance or a proxy.
 * type Cluster = Parameters<typeof CausalogAws.layerPostgres>[1]
 *
 * // Unauthenticated: every request runs as the anonymous actor.
 * const register = Commands.run(MemberRegistered, { name: "Ada" }).pipe(
 *   Actor.provide(Actor.anonymous),
 *   Effect.flatMap((registered) => HttpServerResponse.json({ position: registered.position }))
 * )
 *
 * // The function's construction phase; the function provides `AWS.RDS.ConnectHttp`, and `AWS.SQS.QueueSinkHttp`
 * // over the `AWS.SQS.SendMessageBatchHttp` it needs.
 * export const construct = (cluster: Cluster) =>
 *   Effect.gen(function* () {
 *     const store = yield* CausalogAws.layerPostgres(library, cluster)
 *     // Built once per instance, so NEAR's debounce window spans executions. A `BookLoaned` append's signal goes
 *     // to INTERACTIVE at once; any other (a registration here) to NEAR.
 *     const wake = yield* Layer.buildWithScope(
 *       CausalogAws.wake(Library, { interactiveTags: ["BookLoaned"] }),
 *       yield* Scope.make()
 *     )
 *     return { fetch: register.pipe(Effect.provide(store), Effect.provideContext(wake)) }
 *   })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const wake = (
	model: Model.Model,
	options: AwsWakeOptions
): Layer.Layer<Wake, never, SQS.QueueSink | Stack> =>
	Layer.effect(
		Wake,
		Effect.gen(function* () {
			const queues = yield* wakeQueues(model)
			const now = yield* SQS.QueueSink(queues.INTERACTIVE)
			const near = yield* SQS.QueueSink(queues.NEAR)
			const analytic = bodies(yield* SQS.QueueSink(queues.ANALYTIC))
			const classed = Wake.fromSinks({
				now: bodies(now),
				near: bodies(near),
				debounce: options.debounce ?? "2 seconds",
				interactiveTags: options.interactiveTags,
			})
			return {
				// Neither send waits for the other; neither fails.
				notify: (signal: Wake.Signal) =>
					Effect.all([classed.notify(signal), sendEvery(analytic, signal)], { concurrency: 2, discard: true }),
			}
		})
	)

const encodeSignal = S.encodeEffect(S.fromJsonString(Wake.Signal))

/** Sends `signal` to the ANALYTIC queue; never fails, a failure or a defect is logged. */
const sendEvery = <E, R>(sink: Sink.Sink<unknown, string, unknown, E, R>, signal: Wake.Signal) =>
	encodeSignal(signal).pipe(
		Effect.flatMap((message) => Stream.run(Stream.make(message), sink)),
		Effect.exit,
		Effect.flatMap((exit) =>
			exit._tag === "Success"
				? Effect.void
				: Effect.logWarning("wake send failed", { to: "ANALYTIC", position: signal.position, cause: exit.cause })
		)
	)

// --- fromSqs ---

/**
 * The part of a Lambda SQS event {@link fromSqs} reads: each record's id and body.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SqsEvent {
	readonly Records: ReadonlyArray<{ readonly messageId: string; readonly body: string }>
}

/**
 * What {@link fromSqs} reads from an SQS event.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SqsWakes {
	/** The records whose bodies are wake signals, in record order, each with its message id. */
	readonly signals: ReadonlyArray<{ readonly messageId: string; readonly signal: Wake.Signal }>
	/** The records whose bodies are not a wake signal: report them as the batch's failures, or drop them. */
	readonly failed: ReadonlyArray<{ readonly messageId: string }>
}

const decodeSignal = S.decodeUnknownEffect(S.fromJsonString(Wake.Signal))

/**
 * The wake signals in an SQS event (the queue consumer's batch), in record order, each with its message id. A
 * record whose body is not a signal's JSON is a `failed` item naming its message id; it fails nothing else.
 *
 * **Example** (Reading a wake queue's batch)
 *
 * ```ts
 * import { Effect } from "effect"
 * import * as CausalogAws from "@causalog/alchemy/Aws"
 *
 * // A drain's queue consumer: it acts on each signal and reports the unreadable records as the batch's failures.
 * export const consume = (event: CausalogAws.SqsEvent) =>
 *   Effect.gen(function* () {
 *     const { signals, failed } = yield* CausalogAws.fromSqs(event)
 *     yield* Effect.forEach(signals, ({ signal }) =>
 *       Effect.log(`appended ${signal.tags.join(", ")} up to ${signal.position}`)
 *     )
 *     return { batchItemFailures: failed.map(({ messageId }) => ({ itemIdentifier: messageId })) }
 *   })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const fromSqs = (event: SqsEvent): Effect.Effect<SqsWakes> =>
	Effect.gen(function* () {
		const signals: Array<{ readonly messageId: string; readonly signal: Wake.Signal }> = []
		const failed: Array<{ readonly messageId: string }> = []
		for (const record of event.Records) {
			const decoded = yield* Effect.exit(decodeSignal(record.body))
			if (decoded._tag === "Success") signals.push({ messageId: record.messageId, signal: decoded.value })
			else failed.push({ messageId: record.messageId })
		}
		return { signals, failed }
	})

// --- drain ---

/**
 * A declared projector as {@link drain} steps it: the one `Projector.for(registry)…build()` of
 * `@causalog/projection-postgres` returns, or anything with its catch-up unit.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DrainProjector extends SharedDrain.Projector {}

/**
 * The options of {@link drain}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface AwsDrainOptions {
	/**
	 * The freshness classes this handler steps: the tiers its projectors declare (`Freshness.INTERACTIVE`, `NEAR` or
	 * `ANALYTIC`, or the tier of `Freshness.of(duration)`). A projector of another class, or with no declared
	 * freshness, is left alone.
	 */
	readonly classes: ReadonlyArray<"INTERACTIVE" | "NEAR" | "ANALYTIC">
	/**
	 * The budget of one batch's run: no step starts after it, and the one in flight rolls back. Without it, the run
	 * reads the `Budget` service of `causalog/store` when it starts ({@link layerBudget}'s, from the invocation).
	 */
	readonly budget?: Duration.Input
	/** The declared projectors, set up by the deploy step (the drain runs no setup); none by default. */
	readonly projectors?: ReadonlyArray<DrainProjector>
}

/**
 * Lambda's partial-batch response, as {@link drain} answers it: the message ids to deliver again. Every other
 * message of the batch is deleted.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SqsBatchResponse {
	readonly batchItemFailures: Array<{ readonly itemIdentifier: string }>
}

/**
 * The handler of a wake queue's batches that steps the declared projectors of `classes`: it takes the Lambda SQS
 * event (`SQS.consumeQueueMessages`'s handler is given it) and answers Lambda's partial-batch response.
 *
 * A batch is one run of the drain (`Drain.run` of `@causalog/projection-hosting`) within `budget`: each projector of
 * `classes` whose events a signal of the batch names is stepped to the store's head. A message whose projectors all
 * reached the head (or were stepped by whoever holds their lock) is deleted, as is one no projector of `classes`
 * reads; one whose projectors the run left behind (the budget ran out, a step failed, a row is paused) is named in
 * `batchItemFailures`, so SQS delivers it again after the queue's visibility timeout, and moves it to the
 * dead-letter queue after 5 receives. A body that is not a wake signal is deleted, since a retry would never read it,
 * with one warning log that names the message id. These are the rules of `CausalogCloudflare.drain`.
 *
 * The projectors of a batch are stepped one at a time, so a slow one can use up the budget: the ones after it end
 * short of the head and their messages are delivered again.
 *
 * Provide the handler the store (the Layer {@link layerPostgres} returns) and a `SqlClient` on the projectors'
 * database, both built per invocation. The drain runs no setup and never fails: every problem is a projector's
 * outcome. {@link consumeWakes} subscribes a function to the three queues with it.
 *
 * **Example** (The handler of one wake queue)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import type { SqlClient } from "effect/sql"
 * import * as CausalogAws from "@causalog/alchemy/Aws"
 * import { Library } from "./library.js"
 *
 * // `projectors` are the declared projectors (`Projector.for(library)…build()`); `services` builds the store
 * // (`CausalogAws.layerPostgres`'s Layer) and the projectors' client, per invocation.
 * export const handlerOf = (
 *   projectors: ReadonlyArray<CausalogAws.DrainProjector>,
 *   services: Layer.Layer<CausalogAws.AwsPostgresServices | SqlClient.SqlClient>
 * ) => {
 *   const process = CausalogAws.drain(Library, { classes: ["INTERACTIVE", "NEAR"], budget: "20 seconds", projectors })
 *   // What `SQS.consumeQueueMessages(queue, handler)` takes.
 *   return (event: CausalogAws.SqsEvent) => process(event).pipe(Effect.provide(services))
 * }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export function drain(
	model: Model.Model,
	options: AwsDrainOptions & { readonly budget: Duration.Input }
): (event: SqsEvent) => Effect.Effect<SqsBatchResponse, never, SqlClient.SqlClient | EventStoreReader | Sequenced>
export function drain(
	model: Model.Model,
	options: AwsDrainOptions
): (
	event: SqsEvent
) => Effect.Effect<SqsBatchResponse, never, SqlClient.SqlClient | EventStoreReader | Sequenced | Budget>
export function drain(
	model: Model.Model,
	options: AwsDrainOptions
): (event: SqsEvent) => Effect.Effect<SqsBatchResponse, never, SharedDrain.Services | Budget> {
	const step = SharedDrain.stepper(options)
	return (event) =>
		Effect.gen(function* () {
			const { signals } = yield* SharedDrain.signalsOf(
				event.Records.map((record) => ({ id: record.messageId, body: record.body })),
				"deleted"
			)
			const reached = yield* step(signals.map(({ signal }) => signal))
			return {
				batchItemFailures: signals
					.filter((_, i) => !reached[i])
					.map(({ message }) => ({ itemIdentifier: message.id })),
			}
		}).pipe(Effect.annotateLogs({ model: model.name }))
}

// --- layerBudget ---

/**
 * The options of {@link layerBudget}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface AwsBudgetOptions {
	/**
	 * The time kept back from the invocation's remaining time: for the step in flight to roll back and the response
	 * to be sent. 3 seconds unless given; Alchemy interrupts a handler one second before Lambda's own limit, so keep it
	 * above a second.
	 */
	readonly margin?: Duration.Input
}

/**
 * The `Budget` of `causalog/store` for one Lambda invocation: at each read, the time the invocation has left
 * (`context.getRemainingTimeInMillis()`, from Alchemy's `Lambda.HandlerContext`) less `margin` (3 seconds unless
 * given), never below zero. A drain run without its own budget reads it when it starts.
 *
 * Provide it to a handler, where the Lambda dispatcher provides the handler context; {@link consumeWakes} does so
 * when it is given no `budget`.
 *
 * **Example** (A drain that runs for the invocation's time)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import type { SqlClient } from "effect/sql"
 * import * as CausalogAws from "@causalog/alchemy/Aws"
 * import { Library } from "./library.js"
 *
 * export const handlerOf = (
 *   projectors: ReadonlyArray<CausalogAws.DrainProjector>,
 *   services: Layer.Layer<CausalogAws.AwsPostgresServices | SqlClient.SqlClient>
 * ) => {
 *   // No `budget`: the run reads the invocation's remaining time, less 5 seconds.
 *   const process = CausalogAws.drain(Library, { classes: ["NEAR"], projectors })
 *   return (event: CausalogAws.SqsEvent) =>
 *     process(event).pipe(Effect.provide(Layer.merge(services, CausalogAws.layerBudget({ margin: "5 seconds" }))))
 * }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerBudget = (options: AwsBudgetOptions = {}): Layer.Layer<Budget, never, Lambda.HandlerContext> => {
	const margin = Duration.toMillis(Duration.fromInputUnsafe(options.margin ?? "3 seconds"))
	return Layer.effect(
		Budget,
		Effect.gen(function* () {
			const context = yield* Lambda.HandlerContext
			return {
				remaining: Effect.sync(() => Duration.millis(Math.max(0, context.getRemainingTimeInMillis() - margin))),
			}
		})
	)
}

// --- consumeWakes ---

/**
 * The options of {@link consumeWakes}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ConsumeWakesOptions<E = never, R = never> {
	/** The declared projectors, set up by the deploy step; each is stepped by the queues of its class. */
	readonly projectors: ReadonlyArray<DrainProjector>
	/**
	 * What a batch's run needs, built per invocation: the store ({@link layerPostgres}'s Layer, with its `Wake`) and a
	 * `SqlClient` on the projectors' database. It may need what the Lambda dispatcher provides a handler
	 * (`RuntimeContext`, `Lambda.HandlerContext`, `Scope`) and nothing else. If it fails to build, the batch fails and
	 * SQS delivers every message again.
	 */
	readonly services: Layer.Layer<SharedDrain.Services, E, R>
	/** One batch's budget. Unless given, the invocation's remaining time less `margin` ({@link layerBudget}). */
	readonly budget?: Duration.Input
	/** The margin of {@link layerBudget}, when no `budget` is given: 3 seconds unless given. */
	readonly margin?: Duration.Input
}

/** Each queue's consumer: what it steps, and how long Lambda gathers a batch for it. */
const consumers: ReadonlyArray<{
	readonly queue: WakeClass
	readonly classes: ReadonlyArray<WakeClass>
	readonly props: SQS.MessagesProps
}> = [
	{ queue: "INTERACTIVE", classes: ["INTERACTIVE", "NEAR"], props: {} },
	{ queue: "NEAR", classes: ["INTERACTIVE", "NEAR"], props: { maximumBatchingWindow: "2 seconds" } },
	{
		queue: "ANALYTIC",
		classes: ["INTERACTIVE", "NEAR", "ANALYTIC"],
		props: { maximumBatchingWindow: "1 minute", batchSize: 10_000 },
	},
]

/**
 * Subscribes the function to the model's three wake queues ({@link wakeQueues}), each with a {@link drain} handler:
 *
 * - INTERACTIVE, with no batching window: it steps the INTERACTIVE and NEAR projectors;
 * - NEAR, gathering for up to 2 seconds: the INTERACTIVE and NEAR projectors;
 * - ANALYTIC, gathering for up to a minute (10,000 messages at most): every projector, ANALYTIC ones included.
 *
 * There is no schedule: each queue is sent a message per append ({@link wake}), so an idle model invokes nothing
 * and sends the database no query. An ANALYTIC projector runs at most a minute behind its last append.
 *
 * Call it in the drain function's construction phase, with `Lambda.QueueEventSource` provided (the event-source
 * mappings and the runtime dispatch). Each batch builds `services`, then runs the drain within `budget`, or within
 * the invocation's remaining time less `margin`; an empty batch builds nothing. Give the function a timeout of at
 * most 60 seconds: the queues' visibility timeouts are six times that plus the batching window ({@link wakeQueues}).
 * A batch whose function crashed waits up to that long before it is delivered again. A longer timeout is refused by
 * AWS once it exceeds the visibility timeout, and below that risks a batch delivered again while it still runs.
 *
 * **Example** (The drain function's construction phase)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import type { SqlClient } from "effect/sql"
 * import * as CausalogAws from "@causalog/alchemy/Aws"
 * import { Library } from "./library.js"
 *
 * // `projectors` are the declared projectors (`Projector.for(library)…build()`); `services` builds the store
 * // (`CausalogAws.layerPostgres`'s Layer) and the projectors' client, per invocation. The function provides
 * // `AWS.Lambda.QueueEventSource`.
 * export const construct = (
 *   projectors: ReadonlyArray<CausalogAws.DrainProjector>,
 *   services: Layer.Layer<CausalogAws.AwsPostgresServices | SqlClient.SqlClient>
 * ) =>
 *   Effect.gen(function* () {
 *     yield* CausalogAws.consumeWakes(Library, { projectors, services })
 *     return {}
 *   })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const consumeWakes = <E = never, R = never>(
	model: Model.Model,
	options: ConsumeWakesOptions<E, R>
): Effect.Effect<void, never, SQS.QueueEventSource | Stack> =>
	Effect.gen(function* () {
		const queues = yield* wakeQueues(model)
		const budget =
			options.budget !== undefined
				? undefined
				: layerBudget(options.margin === undefined ? {} : { margin: options.margin })
		for (const consumer of consumers) {
			const process = drain(model, {
				classes: consumer.classes,
				projectors: options.projectors,
				...(options.budget === undefined ? {} : { budget: options.budget }),
			})
			yield* SQS.consumeQueueMessages(queues[consumer.queue], consumer.props, (event: SqsEvent) =>
				event.Records.length === 0
					? Effect.succeed<SqsBatchResponse>({ batchItemFailures: [] })
					: process(event).pipe(
							Effect.provide(budget === undefined ? options.services : Layer.merge(options.services, budget))
						)
			)
		}
	})

// --- alarms ---

/**
 * The options of {@link alarms}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface AwsAlarmsOptions {
	/**
	 * Who to tell: the ARNs of the SNS topics (or other CloudWatch actions) each alarm notifies when it fires and when
	 * it clears. Without it the alarms have no action, and show only in the CloudWatch console.
	 */
	readonly notify?: ReadonlyArray<Input<string>>
	/**
	 * How old a class's oldest message may be before its age alarm fires: 1 minute for INTERACTIVE and NEAR and 3
	 * minutes for ANALYTIC, whose messages wait up to a minute by design, unless given. At least a minute: SQS reports
	 * the age once a minute.
	 */
	readonly age?: { readonly [C in WakeClass]?: Duration.Input }
	/** How many messages in a class's dead-letter queue fire its alarm: 1 unless given. At least 1. */
	readonly deadLetters?: { readonly [C in WakeClass]?: number }
}

/**
 * The alarms {@link alarms} declares, one on each wake queue's oldest message and one on each of its dead-letter queues,
 * in the shape of {@link WakeQueues}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface WakeAlarms {
	/** Fires when the INTERACTIVE queue's oldest message has been over its age limit for two minutes in a row. */
	readonly INTERACTIVE: CloudWatch.Alarm
	/** Fires when the NEAR queue's oldest message has been over its age limit for two minutes in a row. */
	readonly NEAR: CloudWatch.Alarm
	/** Fires when the ANALYTIC queue's oldest message has been over its age limit for two minutes in a row. */
	readonly ANALYTIC: CloudWatch.Alarm
	/** Each fires when its dead-letter queue holds at least as many messages as its limit, 1 unless given. */
	readonly deadLetters: {
		readonly INTERACTIVE: CloudWatch.Alarm
		readonly NEAR: CloudWatch.Alarm
		readonly ANALYTIC: CloudWatch.Alarm
	}
}

const wakeClasses: ReadonlyArray<WakeClass> = ["INTERACTIVE", "NEAR", "ANALYTIC"]

/** The age limit of each class's oldest message unless given. ANALYTIC's consumer gathers for up to a minute. */
const defaultAge: Record<WakeClass, Duration.Input> = {
	INTERACTIVE: "1 minute",
	NEAR: "1 minute",
	ANALYTIC: "3 minutes",
}

/** The age limit of `wakeClass`, in whole seconds; dies on one under a minute. */
const ageLimitOf = (wakeClass: WakeClass, given: Duration.Input | undefined): Effect.Effect<number> =>
	Effect.suspend(() => {
		const seconds = Math.round(Duration.toSeconds(Duration.fromInputUnsafe(given ?? defaultAge[wakeClass])))
		return seconds < 60
			? Effect.die(
					new Error(
						`CausalogAws.alarms: the ${wakeClass} age limit is ${seconds} seconds, under a minute. SQS reports the age of ` +
							`a queue's oldest message once a minute, so the limit must be at least "1 minute".`
					)
				)
			: Effect.succeed(seconds)
	})

/** The dead-letter limit of `wakeClass`; dies on one under 1. */
const deadLetterLimitOf = (wakeClass: WakeClass, given: number | undefined): Effect.Effect<number> =>
	given === undefined
		? Effect.succeed(1)
		: Number.isInteger(given) && given >= 1
			? Effect.succeed(given)
			: Effect.die(
					new Error(`CausalogAws.alarms: the ${wakeClass} dead-letter limit is ${given}; it must be a whole number of at least 1.`)
				)

/**
 * The CloudWatch alarms on the model's {@link wakeQueues}, six per model, under logical ids made from its name:
 *
 * - `<Model>WakeINTERACTIVEAge`, `<Model>WakeNEARAge` and `<Model>WakeANALYTICAge` fire when the queue's oldest
 *   message (`ApproximateAgeOfOldestMessage`, its maximum over 60-second periods) has been over its age limit for two
 *   periods in a row: the projectors of that class are behind, or the drain function ({@link consumeWakes}) is not
 *   running. The limit is 1 minute for INTERACTIVE and NEAR and 3 minutes for ANALYTIC unless given, so an alarm fires
 *   about three minutes after a drain stops (five for ANALYTIC).
 * - `<Model>WakeINTERACTIVEDeadLetters`, `<Model>WakeNEARDeadLetters` and `<Model>WakeANALYTICDeadLetters` fire when
 *   the class's dead-letter queue holds a message (`ApproximateNumberOfMessagesVisible`, 1 or more unless given): a
 *   wake was received 5 times without its drain succeeding. While a long fill runs, a message whose projector is
 *   still behind can end there too.
 *
 * Missing data is not breaching, so a queue that has never had a message stays `OK`. With `notify`, every alarm
 * tells those ARNs when it fires and when it clears. SQS reports the age once a minute, so an age limit under a minute
 * fails while the stack is built.
 *
 * Call it in the stack; it needs only the stack, and declares the same queues as {@link wakeQueues}.
 *
 * **Example** (Declaring the alarms of a model's wake in the stack)
 *
 * ```ts
 * import { Effect } from "effect"
 * import * as CausalogAws from "@causalog/alchemy/Aws"
 * import { Library } from "./library.js"
 *
 * // The stack's body: six alarms on Library's wake queues, each telling the on-call topic, with NEAR allowed five
 * // minutes before it fires.
 * export const resources = Effect.gen(function* () {
 *   const alarms = yield* CausalogAws.alarms(Library, {
 *     notify: ["arn:aws:sns:eu-west-1:123456789012:on-call"],
 *     age: { NEAR: "5 minutes" },
 *   })
 *   return { near: alarms.NEAR.alarmArn }
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const alarms = (model: Model.Model, options: AwsAlarmsOptions = {}): Effect.Effect<WakeAlarms, never, Stack> =>
	Effect.gen(function* () {
		const limits = yield* Effect.forEach(wakeClasses, (wakeClass) =>
			Effect.all({
				age: ageLimitOf(wakeClass, options.age?.[wakeClass]),
				deadLetters: deadLetterLimitOf(wakeClass, options.deadLetters?.[wakeClass]),
			})
		)
		const queues = yield* wakeQueues(model)
		const declare = yield* CloudWatch.Alarm
		const actions = options.notify === undefined ? {} : { AlarmActions: [...options.notify], OKActions: [...options.notify] }
		const declared = yield* Effect.forEach(wakeClasses, (wakeClass, i) =>
			Effect.gen(function* () {
				const limit = limits[i]!
				const age = yield* declare(`${model.name}Wake${wakeClass}Age`, {
					AlarmDescription:
						`${model.name}'s ${wakeClass} wake queue has held a message over ${limit.age} seconds for two minutes: its ` +
						`projectors are behind, or its drain function is not running.`,
					Namespace: "AWS/SQS",
					MetricName: "ApproximateAgeOfOldestMessage",
					Dimensions: [{ Name: "QueueName", Value: queues[wakeClass].queueName }],
					Statistic: "Maximum",
					Period: 60,
					EvaluationPeriods: 2,
					DatapointsToAlarm: 2,
					Threshold: limit.age,
					ComparisonOperator: "GreaterThanThreshold",
					TreatMissingData: "notBreaching",
					...actions,
				})
				const deadLetters = yield* declare(`${model.name}Wake${wakeClass}DeadLetters`, {
					AlarmDescription:
						`${model.name}'s ${wakeClass} dead-letter queue holds a wake its drain failed 5 times: see the drain ` +
						`function's logs, and redrive the queue once it is fixed.`,
					Namespace: "AWS/SQS",
					MetricName: "ApproximateNumberOfMessagesVisible",
					Dimensions: [{ Name: "QueueName", Value: queues.deadLetters[wakeClass].queueName }],
					Statistic: "Maximum",
					Period: 60,
					EvaluationPeriods: 1,
					Threshold: limit.deadLetters,
					ComparisonOperator: "GreaterThanOrEqualToThreshold",
					TreatMissingData: "notBreaching",
					...actions,
				})
				return { age, deadLetters }
			})
		)
		const [interactive, near, analytic] = declared as [(typeof declared)[number], (typeof declared)[number], (typeof declared)[number]]
		return {
			INTERACTIVE: interactive.age,
			NEAR: near.age,
			ANALYTIC: analytic.age,
			deadLetters: { INTERACTIVE: interactive.deadLetters, NEAR: near.deadLetters, ANALYTIC: analytic.deadLetters },
		}
	})

// --- backfill ---

/**
 * The options of {@link backfill}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface AwsBackfillOptions {
	/** The schema of the warm tables, as the deploy's `Causalog.Materialisation` names it. */
	readonly schema: string
	/** The declared projectors a deploy may ask to fill; none by default. */
	readonly projectors?: ReadonlyArray<MaterialisedProjector>
	/**
	 * The time kept back from each slice, for the step in flight to roll back and the answer to be sent: a quarter of
	 * the slice, and at most 3 seconds, unless given.
	 */
	readonly margin?: Duration.Input
}

/** Whether `event` is a slice request of the deploy's `Causalog.Materialisation`. */
const isSlice = (event: unknown): event is BackfillSlice =>
	typeof event === "object" &&
	event !== null &&
	(event as { readonly _tag?: unknown })._tag === "BackfillSlice" &&
	typeof (event as { readonly query?: unknown }).query === "string" &&
	typeof (event as { readonly fingerprint?: unknown }).fingerprint === "string" &&
	typeof (event as { readonly slice?: unknown }).slice === "number"

/**
 * A Lambda function's listener for the slices of `Causalog.Materialisation`'s `runOn`: given a slice request
 * (`{ _tag: "BackfillSlice", query, fingerprint, slice }`), it fills the query's warm tables in `schema`, or the
 * declared projector's, for at most `slice` milliseconds (and never past the invocation's remaining time), less a
 * margin, and answers where the unit is: `{ _tag: "BackfillProgress", unit, checkpoint, head }`. Any other event
 * (an SQS batch, an HTTP request) it leaves to the function's other listeners, by returning nothing.
 *
 * It refuses a slice, changing nothing, when the function's model holds no `alwaysWarm` query of that name and
 * none of `projectors` has that id, or when the query's fingerprint differs from the deploy's (the function runs
 * other code than the deploy): `{ _tag: "BackfillRefused", query, message }`, naming both fingerprints. A handler
 * that fails fails the invocation, which the deploy retries.
 *
 * Provide each answer the store (`Postgres.layerServerless`, or {@link layerPostgres}'s Layer) and a `SqlClient`
 * on the database, built per invocation, and the handler context the Lambda dispatcher provides;
 * {@link serveBackfill} registers the listener with them.
 *
 * **Example** (The listener, given its services)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import type { SqlClient } from "effect/sql"
 * import * as CausalogAws from "@causalog/alchemy/Aws"
 * import { Library } from "./library.js"
 *
 * // `services` builds the store (`CausalogAws.layerPostgres`'s Layer) and a client on the same database.
 * export const listenerOf = (services: Layer.Layer<CausalogAws.AwsPostgresServices | SqlClient.SqlClient>) => {
 *   const answer = CausalogAws.backfill(Library, { schema: "warm" })
 *   // What `host.listen` takes: a slice request is answered, any other event left to the next listener.
 *   return (event: unknown) => {
 *     const answered = answer(event)
 *     return answered === undefined ? undefined : answered.pipe(Effect.provide(services))
 *   }
 * }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const backfill = (
	model: Model.Model,
	options: AwsBackfillOptions
): ((
	event: unknown
) =>
	| Effect.Effect<BackfillAnswer, never, SqlClient.SqlClient | EventStoreReader | Sequenced | Lambda.HandlerContext>
	| undefined) => {
	const warm = Warm.projectors(model, { schema: options.schema })
	const margin =
		options.margin === undefined ? undefined : Duration.toMillis(Duration.fromInputUnsafe(options.margin))
	/** The unit a request names, and the fingerprint the function has for it; none when it holds neither. */
	const unitOf = (name: string) => {
		const declared = (options.projectors ?? []).find((p) => p.id === name)
		if (declared !== undefined) return { unit: declared, fingerprint: projectorFingerprint(declared) }
		const query = model.queries.find((q) => q.name === name)
		const found = warm.find((p) => p.query === name)
		return query === undefined || found === undefined
			? undefined
			: { unit: found, fingerprint: Deployment.queryFingerprint(query) }
	}
	return (event) => {
		if (!isSlice(event)) return undefined
		return Effect.gen(function* () {
			const found = unitOf(event.query)
			if (found === undefined)
				return {
					_tag: "BackfillRefused",
					query: event.query,
					message: `${model.name} keeps no warm query and no projector named ${event.query} (the deploy's fingerprint ${event.fingerprint}): deploy the function with the deploy's model`,
				} satisfies BackfillAnswer
			if (found.fingerprint !== event.fingerprint)
				return {
					_tag: "BackfillRefused",
					query: event.query,
					message: `${event.query}'s fingerprint is ${found.fingerprint} on the function, ${event.fingerprint} in the deploy: deploy the function with the deploy's model first`,
				} satisfies BackfillAnswer
			const context = yield* Lambda.HandlerContext
			const time = Math.max(0, Math.min(event.slice, context.getRemainingTimeInMillis()))
			const budget = Math.max(0, time - (margin ?? Math.min(3_000, time / 4)))
			const unit = found.unit.catchUp
			return yield* Backfill.run([found.unit], { budget: Duration.millis(budget), concurrency: 1 }).pipe(
				Effect.map(
					(report): BackfillAnswer => ({
						_tag: "BackfillProgress",
						unit: unit.id,
						checkpoint: report.head,
						head: report.head,
					})
				),
				Effect.catchTag("UnitIncomplete", (incomplete) =>
					incomplete.outcome._tag === "OutOfTime" && incomplete.checkpoint !== undefined && incomplete.head !== undefined
						? Effect.succeed<BackfillAnswer>({
								_tag: "BackfillProgress",
								unit: unit.id,
								checkpoint: incomplete.checkpoint,
								head: incomplete.head,
							})
						: Effect.die(incomplete)
				)
			)
		}).pipe(Effect.annotateLogs({ model: model.name, query: event.query }))
	}
}

// --- serveBackfill ---

/**
 * The options of {@link serveBackfill}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ServeBackfillOptions<E = never, R = never> extends AwsBackfillOptions {
	/**
	 * What a slice needs, built per invocation: the store ({@link layerPostgres}'s Layer, with its `Wake`) and a
	 * `SqlClient` on the same database. It may need what the Lambda dispatcher provides a handler
	 * (`RuntimeContext`, `Lambda.HandlerContext`, `Scope`) and nothing else. If it fails to build, the invocation
	 * fails and the deploy retries it.
	 */
	readonly services: Layer.Layer<SharedDrain.Services, E, R>
}

/**
 * Registers {@link backfill}'s listener on the function being constructed: the function that answers the slices of
 * `Causalog.Materialisation`'s `runOn`, inside the database's network. Each slice builds `services`, then fills for
 * the slice's time. Other events go to the function's other listeners, so one function can drain the wake's queues
 * ({@link consumeWakes}) and answer slices.
 *
 * Call it in the function's construction phase. Give the function a timeout a few seconds above the deploy's
 * `runOn.slice`, and at most Lambda's 15 minutes.
 *
 * **Example** (The backfill function's construction phase)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import type { SqlClient } from "effect/sql"
 * import * as CausalogAws from "@causalog/alchemy/Aws"
 * import { Library } from "./library.js"
 *
 * // `services` builds the store (`CausalogAws.layerPostgres`'s Layer) and a client on the same cluster, per
 * // invocation; the deploy's `Causalog.Materialisation` keeps the warm tables in "warm".
 * export const construct = (services: Layer.Layer<CausalogAws.AwsPostgresServices | SqlClient.SqlClient>) =>
 *   Effect.gen(function* () {
 *     yield* CausalogAws.serveBackfill(Library, { schema: "warm", services })
 *     return {}
 *   })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const serveBackfill = <E = never, R = never>(
	model: Model.Model,
	options: ServeBackfillOptions<E, R>
): Effect.Effect<void, never, Lambda.Function> =>
	Effect.gen(function* () {
		const host = yield* Lambda.Function
		const answer = backfill(model, options)
		// The dispatcher provides each invocation its handler context, scope and runtime context.
		yield* host.listen((event: unknown) => {
			const answered = answer(event)
			return answered === undefined
				? undefined
				: (answered.pipe(Effect.provide(options.services), Effect.orDie) as Effect.Effect<BackfillAnswer>)
		})
	})
