/**
 * `@causalog/alchemy/Cloudflare`: the Cloudflare Layers.
 *
 * This entry holds the Worker's Postgres Layer ({@link layerPostgres}), {@link serve}, the generated surfaces of an
 * `Api` on one Worker `fetch`, and {@link drain}, a Queue consumer that steps the declared projectors; units, wake,
 * archive, blobs and identity come later (`docs/architecture/alchemy-integration.md` §3.2).
 */
import { PgClient } from "@effect/sql-pg"
import { Context, Duration, Effect, Layer, Option, Ref, Scope, Stream } from "effect"
import type { SqlClient } from "effect/sql"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Api } from "@causalog/api"
import { Postgres } from "@causalog/postgres"
import type { PostgresStoreOptions } from "@causalog/postgres"
import type { Budget, EventStoreReader, Position, Sequenced } from "causalog/store"
import { Authentication } from "causalog"
import type { Model, Registry } from "causalog"
import { Drain } from "@causalog/projection-hosting"
import { storageFailureOf } from "causalog/store/authoring"
import type { HttpServerError } from "effect/http"
import { Hyperdrive } from "./internal/alchemy.js"
import * as SharedDrain from "./internal/drain.js"
import * as Unit from "./internal/unit.js"
import { storeBuildResponse } from "./internal/unit.js"
import type { RuntimeContext } from "./internal/alchemy.js"
import type { SyncHub } from "@causalog/do/sync"
import type { FilterExpr, Store } from "causalog/store"

/**
 * The options of {@link layerPostgres}: the Postgres store's, without the live machinery. A Worker is a short-lived
 * host: it neither listens, polls, migrates nor backfills (the store is `Postgres.layerServerless`), so the options
 * that tune the live machinery are not offered, and neither is the outbound queue (`syncQueue`). The store's layout
 * is the deploy step's. The registry is {@link layerPostgres}'s first argument.
 *
 * @since 0.1.0
 * @experimental
 */
export type WorkerPostgresOptions = Omit<
	PostgresStoreOptions,
	"listenCycleInterval" | "livePollInterval" | "gapTimeout" | "stallWarnAfter" | "syncQueue"
>

/**
 * The services {@link layerPostgres}'s Layer provides: the store and its capabilities, without the outbound queue.
 *
 * @since 0.1.0
 * @experimental
 */
export type WorkerPostgresServices = Layer.Success<ReturnType<typeof storeLayerOf>>

/**
 * Why {@link layerPostgres}'s Layer fails to build: a storage failure (`StorageUnreachable` when the database cannot be
 * reached), the schema not applied yet, or a newer layout.
 *
 * @since 0.1.0
 * @experimental
 */
export type WorkerPostgresError = Layer.Error<ReturnType<typeof storeLayerOf>>

const storeLayerOf = (registry: Registry.Any, options: WorkerPostgresOptions) =>
	Postgres.layerServerless(registry, { ...options, syncQueue: false })

/**
 * The Postgres store of `registry` in a Cloudflare Worker, over Hyperdrive: `@effect/sql-pg` runs unchanged over
 * the Workers TCP socket that Hyperdrive's binding opens.
 *
 * Run it in the Worker's construction phase: it binds `connection` to the Worker (so the deploy writes the
 * Hyperdrive binding and `alchemy dev` emulates it against the connection's `dev` origin; no environment variable is
 * written by hand) and returns the store's Layer. Provide that Layer to each handler, not to the construction
 * phase: a workerd socket, and Hyperdrive's host and password, belong to the event that opened them, so the Layer
 * opens its connection and builds the store per event (one round trip, the store's instance id), and closes the
 * connection when the event settles.
 *
 * The store is `Postgres.layerServerless`: no LISTEN, no frontier poll, no DDL, no backfill; `subscribe` is
 * unavailable and `Sequenced.head` is the highest sequence number. Its build fails with `StoreLayoutNotMigrated`
 * until the deploy step has applied the layout (`Causalog.StoreSchema`, or `Postgres.migrate`).
 *
 * **Example** (The Postgres store in a Worker)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { HttpServerRequest, HttpServerResponse } from "effect/http"
 * import { Actor, Commands } from "causalog"
 * import * as CausalogCloudflare from "@causalog/alchemy/Cloudflare"
 * import { BookAdded, library } from "./library.js"
 *
 * // The stack's Hyperdrive connection (`Cloudflare.Hyperdrive.Connection(…)`).
 * type Connection = Parameters<typeof CausalogCloudflare.layerPostgres>[1]
 *
 * // Unauthenticated: every request runs as the anonymous actor.
 * const addBook = Effect.gen(function* () {
 *   const query = new URL((yield* HttpServerRequest.HttpServerRequest).url).searchParams
 *   const added = yield* Commands.run(BookAdded, { title: query.get("title") ?? "", isbn: query.get("isbn") ?? "" })
 *   return yield* HttpServerResponse.json({ position: added.position })
 * }).pipe(Actor.provide(Actor.anonymous))
 *
 * // The Worker's construction phase; the Worker provides `Cloudflare.Hyperdrive.ConnectBinding`.
 * export const construct = (connection: Connection) =>
 *   Effect.gen(function* () {
 *     const store = yield* CausalogCloudflare.layerPostgres(library, connection, { tableName: "library_events" })
 *     return { fetch: addBook.pipe(Effect.provide(store)) }
 *   })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerPostgres = (
	registry: Registry.Any,
	connection: Hyperdrive.Connection,
	options: WorkerPostgresOptions = {}
): Effect.Effect<
	Layer.Layer<WorkerPostgresServices, WorkerPostgresError, RuntimeContext>,
	never,
	Hyperdrive.Connect
> =>
	Effect.map(Hyperdrive.Connect(connection), (hyperdrive) =>
		storeLayerOf(registry, options).pipe(
			Layer.provide(
				Layer.unwrap(
					// The pool opens its connections on first use; Hyperdrive pools the ones to the origin.
					// The client's own failure is a storage failure too, named by the driver's error.
					Effect.map(hyperdrive.connectionString, (url) =>
						Layer.effectContext(
							Layer.build(PgClient.layer({ url })).pipe(
								Effect.mapError((error) => storageFailureOf(error, "connecting to the store"))
							)
						)
					)
				)
			)
		)
	)

// --- serve ---

/**
 * The response header that carries a command's commit token: the position its append left the store at, as the
 * command's answer has it (`position`). A response that ran several commands (an RPC batch) carries the last one's.
 * A host that forwards the request to another host forwards this header back.
 *
 * @since 0.1.0
 * @experimental
 */
export const commitTokenHeader = "causalog-commit-token" as const

/**
 * The options of {@link serve}: which surfaces, where, and the store. All three surfaces are on unless turned off.
 * A request context is the `Api`'s own (`Api.withRequestContext`); one that needs the Worker request reads
 * `HttpServerRequest`.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ServeOptions<S = never, SE = never, SR = never> {
	/** The HTTP endpoints (`POST /commands/{name}`, `POST /queries/{name}`) and `GET /openapi.json`; `false` leaves them out. */
	readonly http?: false | Api.HttpOptions
	/** Where the RPC group is served (what `Api.clientHttp` calls); `/rpc` unless given; `false` leaves it out. */
	readonly rpc?: false | HttpRouter.PathInput
	/** The MCP endpoint's options (`/mcp` unless `path` says otherwise); `false` leaves it out. */
	readonly mcp?: false | Api.McpOptions
	/**
	 * The store's Layer ({@link layerPostgres}'s), built per request. If it fails to build, the cause is logged and the
	 * request answers by it: `StorageUnreachable` or `StorageBusy` answer 503 with their tag (retryable); anything
	 * else answers 500 with no body. Without it, `fetch` needs
	 * the store's services from the Worker.
	 */
	readonly store?: Layer.Layer<S, SE, SR>
}

/**
 * What {@link serve} gives the Worker: its `fetch`.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Served<R> {
	/**
	 * The Worker's `fetch`: every enabled surface of the `Api` on one router. It needs `R` per request: the store's
	 * services (provide {@link layerPostgres}'s Layer to it) and what the request context needs.
	 */
	readonly fetch: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		HttpServerError.HttpServerError,
		HttpServerRequest.HttpServerRequest | Scope.Scope | R
	>
}

/**
 * The services the `fetch` of `serve(api)` needs per request: the `Api`'s (`Api.Services`), less the Worker request,
 * which `fetch` is given.
 *
 * @since 0.1.0
 * @experimental
 */
export type ServeServices<A extends Api.Any> = Exclude<Api.Services<A>, HttpServerRequest.HttpServerRequest>

/** The per-request cell the commands' procedures write their commit token to. */
class CommitTokenCell extends Context.Service<CommitTokenCell, Ref.Ref<Option.Option<Position>>>()(
	"causalog/alchemy/CommitTokenCell"
) {}

/** `api` with each command's success writing its position to the request's {@link CommitTokenCell}. */
const recordingCommitTokens = <A extends Api.Any>(api: A): A =>
	Api.tap(api, {
		command: (_name, success) =>
			Effect.flatMap(Effect.serviceOption(CommitTokenCell), (cell) =>
				Option.isSome(cell) ? Ref.set(cell.value, Option.some(success.position)) : Effect.void
			),
	})

/**
 * The generated surfaces of `api` on one Worker `fetch` (`Api.layer`): the HTTP endpoints with their OpenAPI
 * document (`Api.layerHttp`), the RPC group (`Api.layerRpc`, at `/rpc`) and the MCP tools (`Api.layerMcp`, at `/mcp`).
 *
 * Run it in the Worker's construction phase. The router is built once per isolate, on the first request, and
 * kept (workerd never tears an isolate down, so its scope is never closed); MCP sessions live in it, so a
 * sessionful MCP client reaches the same isolate or opens a new session. The store is not part of it: `fetch`
 * needs the store's services per request, so the Layer {@link layerPostgres} returns is provided to `fetch` and opens
 * its connection per request.
 *
 * The services the exposed commands' handlers read (the `Actor`) come from the `Api`'s own request context
 * (`Api.withRequestContext`, `Api.withAuthentication`), built per call from the request's headers and the procedure
 * called; one that needs the Worker request itself reads `HttpServerRequest`, which every surface provides. A response to a request that ran a command carries the command's commit token in {@link commitTokenHeader}.
 * Failures answer with the error catalogue's statuses (DR-10), as each surface does on its own.
 *
 * **Example** (The Api's HTTP, RPC and MCP surfaces on a Worker)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Authentication } from "causalog"
 * import { Api } from "@causalog/api"
 * import * as CausalogCloudflare from "@causalog/alchemy/Cloudflare"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * // The stack's Hyperdrive connection (`Cloudflare.Hyperdrive.Connection(…)`).
 * type Connection = Parameters<typeof CausalogCloudflare.layerPostgres>[1]
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * // The Worker's construction phase; the Worker provides `Cloudflare.Hyperdrive.ConnectBinding`. Each request runs as
 * // the subject of its bearer token, which `provider` verifies (`Oidc.provider` of `@causalog/auth-oidc`, say).
 * export const construct = (connection: Connection, provider: Authentication.Provider) =>
 *   Effect.gen(function* () {
 *     const store = yield* CausalogCloudflare.layerPostgres(library, connection, { tableName: "library_events" })
 *     const api = yield* CausalogCloudflare.serve(Api.withAuthentication(LibraryApi, { provider }), { store })
 *     return { fetch: api.fetch }
 *   })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const serve = <A extends Api.Any, S = never, SE = never, SR = never>(
	api: A,
	options?: ServeOptions<S, SE, SR>
): Effect.Effect<Served<Exclude<ServeServices<A>, S> | SR>> =>
	Effect.gen(function* () {
		const served = recordingCommitTokens(api)

		const app = Api.layer(served, {
			...(options?.http === undefined ? {} : { http: options.http }),
			rpc: options?.rpc === false ? false : { path: options?.rpc ?? Api.rpcPath },
			...(options?.mcp === undefined ? {} : { mcp: options.mcp }),
		}).pipe(Layer.provide(HttpRouter.disableLogger))

		// Built in an empty context, so that nothing of the first request (its store, its Worker request) is
		// captured by the handlers: each request's services come from that request's fiber.
		const router = yield* Effect.cached(
			Effect.flatMap(Scope.make(), (scope) =>
				HttpRouter.toHttpEffect(app as Layer.Layer<never>).pipe(
					Effect.updateContext(() => Context.make(Scope.Scope, scope)),
					Effect.orDie
				)
			)
		)

		const store = options?.store
		const fetch = Effect.gen(function* () {
			const handle = yield* router
			const cell = yield* Ref.make(Option.none<Position>())
			let request = Effect.provideService(handle, CommitTokenCell, cell)
			if (store !== undefined) {
				const services = yield* Effect.exit(Layer.build(store))
				if (services._tag === "Failure") {
					yield* Effect.logError("@causalog/alchemy: the store could not be built", services.cause)
					return storeBuildResponse(services.cause)
				}
				request = Effect.provideContext(request, services.value as Context.Context<never>)
			}
			const response = yield* request
			const token = yield* Ref.get(cell)
			return Option.isSome(token)
				? HttpServerResponse.setHeader(response, commitTokenHeader, token.value)
				: response
		})
		return { fetch } as unknown as Served<Exclude<ServeServices<A>, S> | SR>
	})

// --- unit ---

/**
 * The options of {@link unit}: the unit's epoch, where Cloudflare keeps its object, and the optional sync hub and
 * live sockets beside the `Api`.
 *
 * @since 0.1.0
 * @experimental
 */
export interface UnitOptions<Reg extends Registry.Any = Registry.Any> {
	/**
	 * The unit's epoch (`UnitStore.layer`'s), 1 unless given: raise it after a point-in-time restore of the object,
	 * so the positions issued before the restore are refused and devices offer again what it took away.
	 */
	readonly epoch?: number
	/**
	 * Keep the object only inside this jurisdiction (`"eu"`, `"fedramp"`, …). An object in a jurisdiction is another
	 * object than the one of the same name outside it, so choose it before the first deploy. None unless given.
	 */
	readonly jurisdiction?: Jurisdiction | (string & {})
	/**
	 * Create the object near this location (`"weur"`, `"enam"`, …) instead of near the Worker that first reaches it.
	 * An object stays where it was created. None unless given.
	 */
	readonly locationHint?: LocationHint | (string & {})
	/**
	 * The sync hub (`SyncHub.make`'s options of `@causalog/do/sync`) on the unit's store: devices sync at `path`
	 * (`/sync` unless given) and the paths below it, as `Sync.http` sends them, authenticated by the `Authentication`
	 * service the construction phase is given. Without it, `/sync` is the `Api`'s (404), and `@causalog/sync` is
	 * never loaded.
	 */
	readonly sync?: SyncHub.Options & { readonly path?: string }
	/**
	 * Live clients on the unit's store (`Subscriptions.make` of `@causalog/do`): a WebSocket upgrade at `path`
	 * (`/events` unless given), which `Subscriptions.connect` opens. `filter` is the permission check, asked once with
	 * the upgrade request. Without it, `/events` is the `Api`'s (404).
	 */
	readonly sockets?: {
		readonly filter: (request: Request) => Effect.Effect<FilterExpr<Reg> | Response>
		readonly path?: string
	}
}

/** Cloudflare's names for where an object is kept. */
type Jurisdiction = NonNullable<Unit.Placement["jurisdiction"]>
type LocationHint = NonNullable<Unit.Placement["locationHint"]>

/**
 * What {@link unit} gives the Worker: its `fetch`.
 *
 * @since 0.1.0
 * @experimental
 */
export interface UnitServed {
	/** The Worker's `fetch`: every request forwarded to the unit's object, where the `Api` and the hub answer it. */
	readonly fetch: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		HttpServerError.HttpServerError,
		HttpServerRequest.HttpServerRequest | Scope.Scope
	>
}

/**
 * What {@link unit} needs from the Worker's construction phase: the Worker it declares its class on, and the
 * `Authentication` service when the `Api` reads it (an `Api.withAuthentication` without a `provider`) or devices
 * sync.
 *
 * @since 0.1.0
 * @experimental
 */
export type UnitServices<A extends Api.Any, O> =
	| Unit.Worker
	| Extract<ServeServices<A>, Authentication.Service>
	| (O extends { readonly sync: object } ? Authentication.Service : never)

/**
 * One causalog unit on one Durable Object: the whole store of `api`'s model in one object's SQLite storage
 * (`UnitStore.layer` of `@causalog/do`), with the `Api`'s HTTP, RPC and MCP surfaces ({@link serve}'s) running in the
 * object beside it, and the Worker's `fetch` forwarding each request there.
 *
 * Run it in the Worker's construction phase. It declares one Durable Object class, `<Model>Unit` (`LibraryUnit` for
 * the model `Library`), with SQLite storage, and every request reaches its one object, named after the model,
 * inside `jurisdiction` and created near `locationHint` when they are given. A command's reads run where the events
 * are, so a command costs the Worker one round trip to the object, however much it reads.
 *
 * The object opens its store on its first request and keeps it while it is awake, so a request runs no layout
 * statement; a store that failed to open is opened again at the next request, and a unit a newer build wrote answers
 * 500 with no detail, its log naming both layouts. An object that is overloaded answers 503 `StorageBusy`, and one
 * that cannot be reached, or restarted before it answered, 503 `StorageUnreachable`, both retryable: the Worker sends
 * no request twice, since a command may have run, and the client decides. A command's answer carries its commit token
 * ({@link commitTokenHeader}). Only the `Authentication` service of the construction phase reaches the object.
 *
 * One object is one single-threaded writer (about 1,000 requests a second) and stores at most 10 GB: a model
 * that outgrows it is served by {@link layerPostgres} and {@link serve} instead. MCP sessions live in the object, so
 * a client opens a new one once the object hibernates.
 *
 * **Example** (The library on one Durable Object, in the EU)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Authentication } from "causalog"
 * import { Api } from "@causalog/api"
 * import * as CausalogCloudflare from "@causalog/alchemy/Cloudflare"
 * import { Library, commands, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * // The Worker's construction phase. Each request runs as the subject of its bearer token, which `provider`
 * // verifies (`Oidc.provider` of `@causalog/auth-oidc`, say). The jurisdiction is chosen before the first deploy.
 * export const construct = (provider: Authentication.Provider) =>
 *   Effect.gen(function* () {
 *     const unit = yield* CausalogCloudflare.unit(Api.withAuthentication(LibraryApi, { provider }), {
 *       jurisdiction: "eu",
 *     })
 *     return { fetch: unit.fetch }
 *   })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const unit = <A extends Api.Any, const O extends UnitOptions<A["model"]["events"]> = {}>(
	api: A,
	options?: O
): Effect.Effect<UnitServed, never, UnitServices<A, O>> =>
	Effect.gen(function* () {
		const served = yield* serve(api)
		const authentication = yield* Effect.serviceOption(Authentication.Service)
		// `@causalog/sync` is loaded only for a unit that syncs.
		const sync =
			options?.sync === undefined
				? undefined
				: yield* Effect.promise(() => import("@causalog/do/sync")).pipe(
						Effect.map(({ SyncHub }) => {
							const { path, ...hub } = options.sync!
							return { path: path ?? "/sync", hub: SyncHub.make(api.model.events, hub) }
						})
					)
		return yield* Unit.declare({
			registry: api.model.events,
			model: api.model.name,
			epoch: options?.epoch,
			placement: {
				...(options?.jurisdiction === undefined ? {} : { jurisdiction: options.jurisdiction as Jurisdiction }),
				...(options?.locationHint === undefined ? {} : { locationHint: options.locationHint as LocationHint }),
			},
			api: served.fetch as Unit.WorkerFetch<Store.Hub | Authentication.Service>,
			authentication,
			sync,
			sockets:
				options?.sockets === undefined
					? undefined
					: { path: options.sockets.path ?? "/events", filter: options.sockets.filter as never },
		})
	}) as Effect.Effect<UnitServed, never, UnitServices<A, O>>

// --- drain ---

/**
 * A declared projector as {@link drain} steps it: the one `Projector.for(registry)…build()` of
 * `@causalog/projection-postgres` returns, or anything with its catch-up unit.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DrainProjector {
	readonly catchUp: Drain.DrainOptions["units"][number]
}

/**
 * The options of {@link drain}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DrainOptions {
	/**
	 * The freshness classes this consumer steps: the tiers its projectors declare (`Freshness.INTERACTIVE`, `NEAR` or
	 * `ANALYTIC`, or the tier of `Freshness.of(duration)`). A projector of another class, or with no declared
	 * freshness, is left alone.
	 */
	readonly classes: ReadonlyArray<"INTERACTIVE" | "NEAR" | "ANALYTIC">
	/**
	 * The budget of one batch's run: no step starts after it, and the one in flight rolls back. Without it, the run
	 * reads the `Budget` service of `causalog/store` when it starts, which the Worker must then provide.
	 */
	readonly budget?: Duration.Input
	/** The declared projectors, set up by the deploy step (the drain runs no setup); none by default. */
	readonly projectors?: ReadonlyArray<DrainProjector>
}

/**
 * A queue message as {@link drain} reads it: Cloudflare's `Message`, which `consumeQueueMessages` hands its
 * `process` function.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DrainMessage {
	readonly id: string
	/** A wake signal: its JSON text, or the value a JSON message decoded to. */
	readonly body: unknown
	ack(): void
	retry(): void
}

/** What a drain run needs from the handler: the store and a client on the projectors' database. */
type DrainServices = SharedDrain.Services

/**
 * A Queue consumer that steps the declared projectors of `classes`: the `process` function
 * `Cloudflare.Queues.consumeQueueMessages` takes, for a queue of wake signals (`Wake.Signal`'s JSON, one per append).
 *
 * A batch is one run of the drain (`Drain.run` of `@causalog/projection-hosting`) within `budget`: each projector of
 * `classes` whose events a signal of the batch names is stepped to the store's head. A message whose projectors all
 * reached the head (or were stepped by whoever holds their lock) is acked, as is one no projector of `classes` reads;
 * one whose projectors the run left behind (the budget ran out, a step failed, a row is paused) is retried, and the
 * queue's `maxRetries` and `retryDelay` apply. A body that is not a wake signal is acked, since a retry would never
 * read it, with one warning log that names the message id.
 *
 * The projectors of a batch are stepped one at a time (each step holds a connection, and a Worker has few), so a
 * slow one can use up the budget: the ones after it end short of the head and their messages are retried, and a
 * later batch finds the caught-up ones at the head at the cost of one read each.
 *
 * Provide the handler the store (the Layer {@link layerPostgres} returns) and a `SqlClient` on the projectors'
 * database, both built per event: a client built in the construction phase would hold a socket of another event.
 * The drain runs no setup and never fails: every problem is a projector's outcome. Leases, the long-running runtime and the shared feed are not for this host.
 *
 * **Example** (The drain of a wake queue)
 *
 * ```ts
 * import { PgClient } from "@effect/sql-pg"
 * import { Effect, Layer, Redacted, Stream } from "effect"
 * import * as CausalogCloudflare from "@causalog/alchemy/Cloudflare"
 * import { Library, library } from "./library.js"
 *
 * // The stack's Hyperdrive connection (`Cloudflare.Hyperdrive.Connection(…)`).
 * type Connection = Parameters<typeof CausalogCloudflare.layerPostgres>[1]
 *
 * // The Worker's construction phase. `projectors` are the declared projectors (`Projector.for(library)…build()`);
 * // `connectionString` is the binding's accessor, `(yield* Cloudflare.Hyperdrive.Connect(connection)).connectionString`,
 * // which reads the event's own string each time it runs. `consume` is what `consumeQueueMessages` takes.
 * export const construct = (
 *   connection: Connection,
 *   connectionString: Effect.Effect<Redacted.Redacted>,
 *   projectors: ReadonlyArray<CausalogCloudflare.DrainProjector>
 * ) =>
 *   Effect.gen(function* () {
 *     const store = yield* CausalogCloudflare.layerPostgres(library, connection, { tableName: "library_events" })
 *     // The projectors' client, built per event as the store is: a workerd socket belongs to the event that opened it.
 *     const target = Layer.unwrap(Effect.map(connectionString, (url) => PgClient.layer({ url })))
 *     const process = CausalogCloudflare.drain(Library, {
 *       classes: ["INTERACTIVE", "NEAR"],
 *       budget: "20 seconds",
 *       projectors,
 *     })
 *     const consume = (stream: Stream.Stream<CausalogCloudflare.DrainMessage>) =>
 *       process(stream).pipe(Effect.provide(Layer.merge(store, target)))
 *     return { consume }
 *   })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export function drain(
	model: Model.Model,
	options: DrainOptions & { readonly budget: Duration.Input }
): (
	stream: Stream.Stream<DrainMessage>
) => Effect.Effect<void, never, SqlClient.SqlClient | EventStoreReader | Sequenced>
export function drain(
	model: Model.Model,
	options: DrainOptions
): (
	stream: Stream.Stream<DrainMessage>
) => Effect.Effect<void, never, SqlClient.SqlClient | EventStoreReader | Sequenced | Budget>
export function drain(
	model: Model.Model,
	options: DrainOptions
): (stream: Stream.Stream<DrainMessage>) => Effect.Effect<void, never, DrainServices | Budget> {
	const step = SharedDrain.stepper(options)
	return (stream) =>
		Effect.gen(function* () {
			const { signals, unreadable } = yield* SharedDrain.signalsOf(yield* Stream.runCollect(stream), "acked")
			// A retry would never read it.
			for (const message of unreadable) message.ack()
			const reached = yield* step(signals.map(({ signal }) => signal))
			signals.forEach(({ message }, i) => (reached[i] ? message.ack() : message.retry()))
		}).pipe(Effect.annotateLogs({ model: model.name }))
}
