/**
 * `Sync.layerDevice`: a device assembled in one call, with its origin and its
 * registry given once.
 *
 * ```ts
 * import { Effect, Schema as S } from "effect"
 * import { Model, Registry } from "causalog"
 * import { ReplicationStream, Sync } from "@causalog/sync/device"
 *
 * const registry = Registry.define({
 *   Shipping: {
 *     PackageScanned: { payload: { hub: S.String }, oneFactPer: "occurrence", authoring: "device" },
 *   },
 * })
 * const { Filter } = Model.kit(registry)
 * const scansAt = ReplicationStream.make("scansAt", (p: { readonly hub: string }) =>
 *   Filter.tag("PackageScanned").where({ hub: p.hub })
 * )
 *
 * declare const token: string
 *
 * export const device = Sync.layerDevice(registry, {
 *   origin: "courier-phone-17",
 *   hub: Sync.http("https://events.example.com/rpc", { bearer: token }), // or Sync.rpc(makeClient, { bearer }) in a test
 *   push: { selectors: [], holdBack: "2 hours" },
 *   pull: [scansAt({ hub: "cairo" })],
 *   state: Sync.layerStateInMemory, // or Sync.layerStateInBacking(streamStateBacking(backing)) of @causalog/kv
 * }) // Layer<Sync.Device, never, Store.Device | HttpClient>
 *
 * export const sync = Effect.gen(function* () {
 *   const report = yield* Sync.drain({ within: "25 seconds" }) // pushes what is pending, then pulls each selection
 *   const health = yield* Sync.health // its failureKind is "UNREACHABLE" or "STORAGE_FAILED" after a failure
 *   return { report, health }
 * })
 * ```
 *
 * The parts it assembles (`PushWorker`, `PushScheduler`, `Replicator`,
 * `StreamState` and `HubClient`) stay for a device that needs them apart.
 *
 * Errors: `Sync.drain` fails only with what the device has to act on: the
 * hub refused its credentials (`SyncAuthDenied`: sign in again), the hub and
 * the device share no protocol version (`ProtocolTooOld`, `ProtocolTooNew`:
 * update), or the hub served events that break their own ids or that the
 * device's store cannot hold (`ReplicatedEventRejected`,
 * `ReplicationUnsupported`). A hub that does not answer and a store that
 * fails are waited out: they end the drain early and are reported in
 * `Sync.health`.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Clock, Context, DateTime, Duration, Effect, Layer, Option, Redacted, SubscriptionRef } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"

import { Hub, SyncAuthDenied, SyncQueue } from "causalog/sync-ports"

import { handshakeRequest } from "../protocol/SyncProtocol.js"
import { rpc as rpcHub } from "../protocol/HubClient.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { layerBearerClient, layerProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import type { SyncAuthMiddleware, SyncProtocolMiddleware } from "../protocol/SyncRpcMiddleware.js"
import { PushScheduler, layer as pushSchedulerLayer } from "./PushScheduler.js"
import { Replicator, layer as replicatorLayer } from "./Replicator.js"
import { layerKv, layerMemory } from "./StreamState.js"
import { defaultConfig as defaultWorkerConfig, drainPending, handshake } from "./PushWorker.js"

import type { Scope } from "effect"
import type { HttpClient } from "effect/http"
import type { RpcClientError, RpcMiddleware } from "effect/rpc"
import type { Registry } from "causalog"
import type { Store } from "causalog/store"
import type { HubService, ProtocolTooNew, ProtocolTooOld, StreamStateKV } from "causalog/sync-ports"

import type { PushSelector } from "./PushScheduler.js"
import type { ReplicationStreamDescriptor } from "./ReplicationStream.js"
import type { ReplicatedEventRejected, ReplicationUnsupported, RunStats } from "./Replicator.js"
import type { StreamStateStore } from "./StreamState.js"
import type { DrainResult, SyncFailureKind, SyncHealth } from "./PushWorker.js"

export type { SyncFailureKind, SyncHealth } from "./PushWorker.js"

// ============================================================================
// The hub
// ============================================================================

/**
 * A device's bearer token.
 *
 * @since 0.1.0
 * @experimental
 */
export type Bearer = string | Redacted.Redacted<string>

/**
 * How a device reaches its hub: {@link rpc} or {@link http}. `E` and `R` are
 * what making the connection may fail with and requires.
 *
 * @since 0.1.0
 * @experimental
 */
export interface HubConnection<out E = never, out R = never> {
	/** The hub, connected for the device `origin`, in the device's scope. */
	readonly connect: (origin: string) => Effect.Effect<HubService, E, R | Scope.Scope>
}

/**
 * An RPC client of the sync RPCs.
 *
 * @since 0.1.0
 * @experimental
 */
export type SyncRpcClient = RpcClient.FromGroup<typeof EventSyncRpcs, RpcClientError.RpcClientError>

/** The client middlewares a device provides when it makes its client: its credentials and its protocol version. */
type DeviceMiddlewares = RpcMiddleware.ForClient<SyncAuthMiddleware> | RpcMiddleware.ForClient<SyncProtocolMiddleware>

/**
 * What {@link rpc} and {@link http} take besides the client.
 *
 * @since 0.1.0
 * @experimental
 */
export interface HubOptions {
	/** The device's token, sent as `authorization: Bearer <token>` with every call. */
	readonly bearer: Bearer
	/** The largest batch to send, in bytes of its chains' JSON encoding; `SYNC_MAX_BATCH_BYTES` by default. */
	readonly maxBytes?: number | undefined
}

/**
 * The hub behind the RPC client that `makeClient` makes
 * (`RpcTest.makeClient(SyncRpc.EventSyncRpcs)` in a test). The device makes it
 * with its own middlewares provided: its bearer token and its protocol
 * version, so the hub's layer carries neither.
 *
 * **Example** (A hub in the same process, for a test)
 *
 * ```ts
 * import { RpcTest } from "effect/rpc"
 * import { SyncRpc } from "@causalog/sync"
 * import { Sync } from "@causalog/sync/device"
 *
 * declare const token: string
 *
 * // The device's client talks to the hub's RPC handlers in memory, with no network.
 * export const hub = Sync.rpc(RpcTest.makeClient(SyncRpc.EventSyncRpcs), { bearer: token })
 * // pass it as `hub` to Sync.layerDevice; provide the hub's handlers to run it
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const rpc = <E, R>(
	makeClient: Effect.Effect<SyncRpcClient, E, R>,
	options: HubOptions
): HubConnection<E, Exclude<R, DeviceMiddlewares | Scope.Scope>> => ({
	connect: (origin) =>
		makeClient.pipe(
			Effect.provide(Layer.mergeAll(layerBearerClient(options.bearer), layerProtocolClient())),
			Effect.map((client) =>
				rpcHub(client, { origin, ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }) })
			)
		) as Effect.Effect<HubService, E, Exclude<R, DeviceMiddlewares | Scope.Scope> | Scope.Scope>,
})

/**
 * The hub served at `url` over HTTP (NDJSON), through the `HttpClient` in
 * context (`FetchHttpClient.layer` in a browser or on Node).
 *
 * **Example** (A hub over HTTP)
 *
 * ```ts
 * import { Redacted } from "effect"
 * import { Sync } from "@causalog/sync/device"
 *
 * declare const token: Redacted.Redacted<string>
 *
 * // Batches of at most 1 MB of chains, each call carrying the device's token.
 * export const hub = Sync.http("https://library.example.com/rpc", { bearer: token, maxBytes: 1_000_000 })
 * // HubConnection<never, HttpClient>: provide FetchHttpClient.layer
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const http = (url: string, options: HubOptions): HubConnection<never, HttpClient.HttpClient> =>
	rpc(
		RpcClient.make(EventSyncRpcs).pipe(
			Effect.provide(RpcClient.layerProtocolHttp({ url }).pipe(Layer.provide(RpcSerialization.layerNdjson)))
		),
		options
	)

// ============================================================================
// The state of what the device pulls
// ============================================================================

/**
 * Where the device keeps the state of its selections (cursors and
 * watermarks), in memory: each restart probes every selection once.
 *
 * @since 0.1.0
 * @experimental
 */
export const layerStateInMemory: Layer.Layer<StreamStateStore> = layerMemory

/**
 * Where the device keeps the state of its selections, in a key-value
 * backing (`streamStateBacking(backing)` of `@causalog/kv`), beside the
 * events it describes: a restart while offline still serves what converged.
 *
 * **Example** (Selections' state that survives a restart)
 *
 * ```ts
 * import { Sync } from "@causalog/sync/device"
 * import type { StreamStateKV } from "causalog/sync-ports"
 *
 * // `streamStateBacking(backing)` of @causalog/kv, over the device's own key-value store.
 * declare const backing: StreamStateKV
 *
 * export const state = Sync.layerStateInBacking(backing) // Layer<StreamStateStore>
 * // pass it as `state` to Sync.layerDevice
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerStateInBacking = (backing: StreamStateKV): Layer.Layer<StreamStateStore> => layerKv(backing)

// ============================================================================
// The device
// ============================================================================

/**
 * What the device pushes.
 *
 * @since 0.1.0
 * @experimental
 */
export interface PushOptions {
	/** The push selectors (DR-25): what goes first. */
	readonly selectors: ReadonlyArray<PushSelector>
	/**
	 * Keeps back events younger than this: they leave only through a selector
	 * (measured on `occurredAt`); absent, everything pending is pushed.
	 */
	readonly holdBack?: Duration.Input | undefined
}

/**
 * What {@link layerDevice} takes besides the registry.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DeviceOptions<E, R> {
	/** The device's name, which every push names (DR-25) and the hub's device ledger records. */
	readonly origin: string
	readonly hub: HubConnection<E, R>
	readonly push: PushOptions
	/** The selections the device pulls, each run once per {@link drain}, in order. */
	readonly pull: ReadonlyArray<ReplicationStreamDescriptor>
	/** {@link layerStateInMemory} or {@link layerStateInBacking}. */
	readonly state: Layer.Layer<StreamStateStore>
}

/**
 * Why a drain's pull stopped: every selection ran (`DONE`), no answer from
 * the hub, the device's store failed, the window closed, or the push ended
 * the drain before the pull began (`NOT_RUN`).
 *
 * @since 0.1.0
 * @experimental
 */
export type PullStop = "DONE" | "UNREACHABLE" | "STORAGE_FAILED" | "DEADLINE" | "NOT_RUN"

/**
 * What a drain's pull did.
 *
 * @since 0.1.0
 * @experimental
 */
export interface PullResult {
	/** Each selection that ran to its end, in order; one cut by the window or a failure is not listed. */
	readonly runs: ReadonlyArray<RunStats>
	readonly stoppedBy: PullStop
	/** The failure's message, for `UNREACHABLE` and `STORAGE_FAILED`. */
	readonly failure?: string
}

/**
 * What one {@link drain} did.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DrainReport {
	/** The push: its cycles, the events acknowledged, and why it stopped. */
	readonly pushed: DrainResult
	/** The pull: the selections run, and why it stopped. */
	readonly pulled: PullResult
}

/** A pull that did not begin. */
const notPulled: PullResult = { runs: [], stoppedBy: "NOT_RUN" }

/** A pull the window closed on before it began. */
const windowClosed: PullResult = { runs: [], stoppedBy: "DEADLINE" }

/**
 * What {@link drain} fails with: what the device has to act on (the module's comment).
 *
 * @since 0.1.0
 * @experimental
 */
export type DrainError =
	| SyncAuthDenied
	| ProtocolTooOld
	| ProtocolTooNew
	| ReplicatedEventRejected
	| ReplicationUnsupported

/**
 * The device {@link layerDevice} assembles.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DeviceService {
	readonly drain: (options: { readonly within: Duration.Input }) => Effect.Effect<DrainReport, DrainError>
	/** The link's health; a UI can follow its `changes`. */
	readonly health: SubscriptionRef.SubscriptionRef<SyncHealth>
}

/**
 * The device, as {@link layerDevice} provides it.
 *
 * @since 0.1.0
 * @experimental
 */
export class Device extends Context.Service<Device, DeviceService>()("causalog/sync/Device") {}

/** A push that stopped before its first cycle. */
const noPush = (stoppedBy: DrainResult["stoppedBy"], failure?: string): DrainResult => ({
	cycles: 0,
	acked: 0,
	stoppedBy,
	...(failure === undefined ? {} : { failure }),
})

const errorMessage = (error: { readonly _tag: string }): string =>
	"message" in error && typeof error.message === "string" && error.message.length > 0 ? error.message : error._tag

/**
 * The device: its hub, its push scheduler, a replicator for its selections
 * with their state in `options.state`, over the device store in context.
 *
 * **Example** (A front-desk tablet of the library)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { FetchHttpClient } from "effect/http"
 * import { ReplicationStream, Sync } from "@causalog/sync/device"
 * import { Filter, library } from "./library.js"
 *
 * declare const token: string
 * const loans = ReplicationStream.make("loans", (_: {}) => Filter.tag("BookLoaned"))
 *
 * export const device = Sync.layerDevice(library, {
 *   origin: "front-desk-tablet",
 *   hub: Sync.http("https://library.example.com/rpc", { bearer: token }),
 *   push: { selectors: [], holdBack: "1 hour" },
 *   pull: [loans({})],
 *   state: Sync.layerStateInMemory,
 * }).pipe(Layer.provide(FetchHttpClient.layer)) // Layer<Sync.Device, never, Store.Device>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerDevice = <E = never, R = never>(
	registry: Registry.Any,
	options: DeviceOptions<E, R>
): Layer.Layer<Device, E, Store.Device | R> => {
	const { origin } = options
	const holdBack = options.push.holdBack
	const parts = replicatorLayer.pipe(
		Layer.provideMerge(options.state),
		Layer.provideMerge(
			Layer.mergeAll(
				pushSchedulerLayer(origin, {
					selectors: options.push.selectors,
					deadline: holdBack === undefined ? undefined : Duration.fromInputUnsafe(holdBack),
				}),
				Layer.effect(Hub, options.hub.connect(origin))
			)
		)
	)
	const request = handshakeRequest(registry, origin)

	return Layer.effect(
		Device,
		Effect.gen(function* () {
			// Everything the drain runs against: the parts, and the device's store.
			const context = yield* Effect.context<Hub | PushScheduler | SyncQueue>()
			const replicator = yield* Replicator
			const health = yield* SubscriptionRef.make<SyncHealth>({
				lastContactAt: Option.none(),
				failingSince: Option.none(),
				lastFailure: Option.none(),
				failureKind: undefined,
			})

			const contacted = Effect.flatMap(DateTime.now, (now) =>
				SubscriptionRef.set(health, {
					lastContactAt: Option.some(now),
					failingSince: Option.none(),
					lastFailure: Option.none(),
					failureKind: undefined,
				})
			)
			const failed = (kind: SyncFailureKind, message: string) =>
				Effect.flatMap(DateTime.now, (now) =>
					SubscriptionRef.update(health, (h) => ({
						...h,
						failingSince: Option.isSome(h.failingSince) ? h.failingSince : Option.some(now),
						lastFailure: Option.some(message),
						failureKind: kind,
					}))
				)

			/**
			 * Pulls each selection in turn while the window is open. A selection
			 * still running when the window closes is interrupted there, which
			 * may be in the middle of a call or of a page. Nothing is lost or
			 * duplicated: the cursor moves only after a page's events are
			 * stored, so the next drain resumes from there, and an event it
			 * fetches again is already local.
			 */
			const pullAll = (deadline: number) =>
				Effect.gen(function* () {
					const runs: Array<RunStats> = []
					// Whether the window cut a selection short.
					let cut = false
					for (const selection of options.pull) {
						const left = deadline - (yield* Clock.currentTimeMillis)
						if (left <= 0) return { runs, stoppedBy: "DEADLINE" } satisfies PullResult
						const run = yield* replicator.run(selection).pipe(Effect.timeoutOption(Duration.millis(left)), Effect.result)
						if (run._tag === "Success") {
							// Cut by the window: the check above ends the pull.
							if (Option.isNone(run.success)) {
								cut = true
								continue
							}
							runs.push(run.success.value)
							yield* contacted
							continue
						}
						const error = run.failure
						switch (error._tag) {
							case "ReplicationDenied":
								return yield* new SyncAuthDenied()
							case "ReplicationUnavailable":
								yield* failed("UNREACHABLE", error.message)
								return { runs, stoppedBy: "UNREACHABLE", failure: error.message } satisfies PullResult
							case "StorageUnreachable":
							case "StorageBusy":
							case "StorageRejected":
								yield* failed("STORAGE_FAILED", errorMessage(error))
								return { runs, stoppedBy: "STORAGE_FAILED", failure: errorMessage(error) } satisfies PullResult
							default:
								return yield* Effect.fail(error)
						}
					}
					return { runs, stoppedBy: cut ? "DEADLINE" : "DONE" } satisfies PullResult
				})

			const drain = (drainOptions: { readonly within: Duration.Input }) =>
				Effect.gen(function* () {
					const start = yield* Clock.currentTimeMillis
					const deadline = start + Duration.toMillis(Duration.fromInputUnsafe(drainOptions.within))
					if (deadline <= start) return { pushed: noPush("DEADLINE"), pulled: windowClosed } satisfies DrainReport

					// A session first: the hub's watermark, and the chain budgets it splits by.
					const opened = yield* handshake(request).pipe(Effect.result)
					if (opened._tag === "Failure") {
						const error = opened.failure
						switch (error._tag) {
							case "HubUnreachable":
								yield* failed("UNREACHABLE", errorMessage(error))
								return { pushed: noPush("UNREACHABLE", errorMessage(error)), pulled: notPulled } satisfies DrainReport
							case "StorageUnreachable":
							case "StorageBusy":
							case "StorageRejected":
								yield* failed("STORAGE_FAILED", errorMessage(error))
								return { pushed: noPush("STORAGE_FAILED", errorMessage(error)), pulled: notPulled } satisfies DrainReport
							default:
								return yield* Effect.fail(error)
						}
					}
					yield* contacted

					// Push, then pull: what the device wrote reaches the hub before the device reads the hub's.
					const pushed = yield* drainPending({
						batchSize: defaultWorkerConfig.batchSize,
						maxEventsPerBatch: defaultWorkerConfig.maxEventsPerBatch,
						chainBudgets: opened.success.response.budgets,
						deadline: DateTime.makeUnsafe(deadline),
					})
					switch (pushed.stoppedBy) {
						case "UNREACHABLE":
							yield* failed("UNREACHABLE", pushed.failure ?? "no answer from the hub")
							return { pushed, pulled: notPulled } satisfies DrainReport
						case "STORAGE_FAILED":
							yield* failed("STORAGE_FAILED", pushed.failure ?? "the device's store failed")
							return { pushed, pulled: notPulled } satisfies DrainReport
						case "DEADLINE":
							yield* contacted
							return { pushed, pulled: windowClosed } satisfies DrainReport
						default:
							yield* contacted
					}
					const pulled = yield* pullAll(deadline)
					return { pushed, pulled } satisfies DrainReport
				}).pipe(Effect.provideContext(context))

			return { drain, health }
		})
	).pipe(Layer.provide(parts))
}

/**
 * Pushes what the device holds, then pulls each of its selections, within
 * `within`. The push checks the window before each cycle, so it overruns it
 * by at most one cycle (one submit, sent in as many calls as the hub's byte
 * cap needs); a selection still running when the window closes is
 * interrupted there, which may be mid-call or mid-page, and the next drain
 * resumes it from its last stored page, losing and duplicating nothing. A
 * window of 0 does nothing.
 *
 * **Example** (A background task with 25 seconds to run)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Sync } from "@causalog/sync/device"
 *
 * export const backgroundSync = Effect.gen(function* () {
 *   const report = yield* Sync.drain({ within: "25 seconds" })
 *   yield* Effect.logInfo(`${report.pushed.acked} pushed, ${report.pulled.runs.length} selections pulled`)
 *   return report.pulled.stoppedBy // "DONE", "UNREACHABLE", "STORAGE_FAILED", "DEADLINE" or "NOT_RUN"
 * }) // Effect<PullStop, Sync.DrainError, Sync.Device>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const drain = (options: { readonly within: Duration.Input }): Effect.Effect<DrainReport, DrainError, Device> =>
	Effect.gen(function* () {
		return yield* (yield* Device).drain(options)
	})

/**
 * The device's link health, as its last drain saw it.
 *
 * @since 0.1.0
 * @experimental
 */
export const health: Effect.Effect<SyncHealth, never, Device> = Effect.gen(function* () {
	return yield* SubscriptionRef.get((yield* Device).health)
})
