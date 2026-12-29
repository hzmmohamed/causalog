/**
 * `@causalog/alchemy/Aws`: the AWS Layers, imported as `CausalogAws`:
 *
 *     import * as CausalogAws from "@causalog/alchemy/Aws"
 *
 * This entry holds the Postgres store on a function ({@link layerPostgres}, over `RDS.Connect`), the wake as one SQS
 * queue per class ({@link wake}, {@link wakeQueues}), and {@link fromSqs}, which reads an SQS batch back as wake
 * signals. Drains, schedules, archive, blobs and identity come later
 * (`docs/architecture/alchemy-integration.md` §3.2). No environment variable is read: the deploy writes the
 * bindings, and the function reaches the database and the queues through them.
 *
 * @module
 */
import { PgClient } from "@effect/sql-pg"
import { Duration, Effect, Layer, Redacted, Schema as S, Sink } from "effect"
import { Postgres } from "@causalog/postgres"
import type { PostgresStoreOptions } from "@causalog/postgres"
import { Wake } from "causalog/store"
import type { Registry } from "causalog"
import { storageFailureOf } from "causalog/store/authoring"
import type { Model } from "causalog"
import { RDS, SQS, Stack } from "./internal/alchemy.js"
import type { RuntimeContext } from "./internal/alchemy.js"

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
	/** Where a message goes after it was received 5 times without being deleted. */
	readonly deadLetters: {
		readonly INTERACTIVE: SQS.Queue
		readonly NEAR: SQS.Queue
	}
}

/** How many receives a wake message gets before it moves to its dead-letter queue. */
const deadLetterAfter = 5

/** One class's queue and its dead-letter queue, with logical ids from the model's name. */
const classQueue = (model: string, wakeClass: string) =>
	Effect.gen(function* () {
		const declare = yield* SQS.Queue
		const deadLetter = yield* declare(`${model}Wake${wakeClass}DeadLetter`, {
			messageRetentionPeriod: "14 days",
		})
		const queue = yield* declare(`${model}Wake${wakeClass}`, {
			redrivePolicy: { deadLetterTargetArn: deadLetter.queueArn, maxReceiveCount: deadLetterAfter },
		})
		return { queue, deadLetter }
	})

/**
 * The wake's queues in the stack: one SQS queue per wake class (`INTERACTIVE`, `NEAR`), each with a dead-letter
 * queue, under logical ids made from the model's name (`<Model>WakeINTERACTIVE`, `<Model>WakeNEAR`, and
 * `…DeadLetter`). The ids are stable, so every call in one stack names the same queues: the writer's
 * {@link wake} and the drain's event source agree without either passing a URL.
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
 * // The stack's body, once: `LibraryWakeINTERACTIVE`, `LibraryWakeNEAR` and their dead-letter queues.
 * // `CausalogAws.wake(Library, …)` in a function names the same queues.
 * export const resources = Effect.gen(function* () {
 *   const queues = yield* CausalogAws.wakeQueues(Library)
 *   return { interactive: queues.INTERACTIVE.queueUrl, near: queues.NEAR.queueUrl }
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
		return {
			INTERACTIVE: interactive.queue,
			NEAR: near.queue,
			deadLetters: { INTERACTIVE: interactive.deadLetter, NEAR: near.deadLetter },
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
 * per instance (`debounce`, 2 seconds unless given). Each message is the JSON of a `Wake.Signal`. `notify` never
 * fails: a send that fails is logged, and the append it follows has committed.
 *
 * Build it in the function's construction phase, so its window outlives one execution, and provide it under
 * {@link layerPostgres}'s Layer. It binds a sender to each queue: the deploy grants `sqs:SendMessage` on those two only.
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
			return Wake.fromSinks({
				now: bodies(now),
				near: bodies(near),
				debounce: options.debounce ?? "2 seconds",
				interactiveTags: options.interactiveTags,
			})
		})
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
