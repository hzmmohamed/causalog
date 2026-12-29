/**
 * Replicas over the real sync path: the `"sync"` {@link Transport} of
 * `Replicas` (`@causalog/testing/internal`), each replica a device of one hub.
 *
 * - **The hub.** One memory store served by `Sync.layerHub`, admission on
 *   (`Admission.make`: authentication by the in-process port, budgets, write
 *   authority, standing, path agreements, canonical form). By default
 *   (`devicesMayWrite: "everything"`) the hub's registry is the model's with
 *   every tag of authoring class `"device"` and every write relation
 *   permissive, so admission judges the events and admits them; with
 *   `"as declared"` it is the model's own, and a `"hub"` tag a replica writes
 *   is refused (`AuthoringClassRefused`).
 * - **The devices.** Replica `r` is a memory store with the device's push
 *   worker (`PushScheduler`, `PushWorker`) and its own port to the hub
 *   (origin `replica-r`, a test actor whose account is the origin). It shakes
 *   hands once, when the cluster is made.
 * - **Time.** The cluster's commands run at logical times (`Explore.EPOCH`
 *   plus a second a step); the hub's calls run on a fixed hub clock a year
 *   after the epoch ({@link HUB_TIME}), so no event is ahead of the hub's
 *   clock (`ClockAhead`) and the run is the same under a test clock and
 *   the wall clock. Clock skew is not what this transport explores.
 * - **A sync step** from `from` to `to` pushes everything `from` has pending
 *   (`PushWorker.drainPending`: the device cuts its history into chains within
 *   the hub's budgets, the hub admits, refuses or quarantines each event and
 *   the device records the verdicts), then `to` fetches the chosen events from
 *   the hub (`FetchEvent`, as `to`'s caller) in the step's delivery order. The
 *   cluster inserts what arrives through `to`'s `insertReplicatedEvent`,
 *   parking a child that arrives before its parent. An event the hub does not
 *   serve is **withheld**: refused or quarantined (with the hub's reason), or
 *   not held by the hub at all (a hub that lost it).
 *
 * The convergence and under-merge results under this transport are the same
 * as under `Replicas.merge`: {@link Replicas.agree} checks it.
 *
 * This module lives in `@causalog/testing/sync`, the only entry importing
 * `@causalog/sync` (an optional peer); `Replicas` only knows the
 * {@link Transport} interface, so there is no dependency between the two
 * packages' other entries.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Registry } from "causalog"
import { Memory } from "causalog/memory"
import { writeRelationOf } from "causalog/internal"
import { SyncProtocol } from "@causalog/sync"
import { Admission, BackupSafe, Receive, Sync, SyncServer } from "@causalog/sync/hub"
import { PushScheduler, PushWorker } from "@causalog/sync/device"
import { Clock, Context, Effect, Layer } from "effect"

import { Hub } from "../internal/coreSource.js"
import * as Explore from "../laws/Explore.js"
import { callerOf, inProcess } from "./hubInProcess.js"

import type { Actor } from "causalog"
import type { FetchEventResponse } from "../internal/coreSource.js"
import type { Carried, ReplicaStore, Transport, Withheld } from "../laws/Replicas.js"
import type { HubPort } from "./hubInProcess.js"

export type { HubPort } from "./hubInProcess.js"

/**
 * @since 0.1.0
 * @experimental
 */
export interface SyncTransportOptions {
	/**
	 * Which tags the hub admits from a device: `"everything"` (the default:
	 * the hub's registry declares every tag `"device"`, with permissive write
	 * relations) or `"as declared"` (the model's registry as is: a `"hub"` tag
	 * a replica writes is refused).
	 */
	readonly devicesMayWrite?: "everything" | "as declared"
	/** The hub's budgets (`Admission.Budgets`; DR-22's defaults where not given). */
	readonly budgets?: Partial<Admission.Budgets>
	/**
	 * Wraps replica `replica`'s port to the hub: a broken hub, for a test that
	 * the transports' agreement catches it.
	 */
	readonly hub?: (port: HubPort, replica: number) => HubPort
	/** The most events a push batch carries (default 256). */
	readonly maxEventsPerBatch?: number
}

/**
 * `registry` with every tag of authoring class `"device"` (a tag already
 * `"device"` keeps its write relation).
 *
 * **Example** (Letting devices write every tag)
 *
 * ```ts
 * import { SyncReplicas } from "@causalog/testing/sync"
 * import { library } from "./library.js"
 *
 * const hubRegistry = SyncReplicas.deviceAuthored(library)
 *
 * console.log(hubRegistry.events.BookLoaned?.authoring) // "device"
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const deviceAuthored = (registry: Registry.Any): Registry.Any =>
	Object.freeze({
		events: Object.freeze(
			Object.fromEntries(
				Object.entries(registry.events).map(([tag, definition]) => [
					tag,
					definition.authoring === "device" ? definition : Object.freeze({ ...definition, authoring: "device" as const }),
				])
			)
		),
	}) as Registry.Any

/**
 * The hub's clock, in seconds after `Explore.EPOCH`: a year, past any logical time a cluster reaches.
 *
 * @since 0.1.0
 * @experimental
 */
export const HUB_TIME = 365 * 24 * 60 * 60

/** Runs `effect` with the hub's clock (see {@link HUB_TIME}). */
const onHubTime = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, Clock.Clock, Explore.fixedClock(HUB_TIME))

/** A write relation that holds for every actor and anchor. */
const permissive: Admission.Relation<Actor.Value> = () => Effect.succeed(true)

/** The hub's verdict on an event, as its replies to the devices said it. */
interface Heard {
	readonly verdict: "refused" | "quarantined"
	readonly reason: string
}

/**
 * The `"sync"` transport: each replica a device of one hub, every sync step
 * a push to the hub and a fetch from it (see the module comment).
 *
 * **Example** (Checking the sync path against in-memory merging)
 *
 * ```ts
 * import { Replicas } from "@causalog/testing/internal"
 * import { SyncReplicas } from "@causalog/testing/sync"
 * import { Library } from "./library.js"
 *
 * const agreement = Replicas.agree(Library, ["merge", SyncReplicas.transport()], { seed: 1 })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const transport = (options: SyncTransportOptions = {}): Transport => ({
	name: "sync",
	connect: (registry, replicas) =>
		Effect.gen(function* () {
			const hubRegistry = (options.devicesMayWrite ?? "everything") === "everything" ? deviceAuthored(registry) : registry
			const relations = Object.fromEntries(
				Object.keys(hubRegistry.events).flatMap((tag) => {
					const declared = writeRelationOf(hubRegistry, tag)
					return declared === undefined ? [] : [[declared.relation, permissive] as const]
				})
			)
			const hubContext = yield* Layer.build(
				Layer.fresh(
					Sync.layerHub({
						admit: Admission.make(hubRegistry, {
							relations,
							standing: () => Effect.succeed(Admission.everything),
							published: [Registry.describe(registry)],
							...(options.budgets === undefined ? {} : { budgets: options.budgets }),
						}),
						receive: Receive.everything,
						// A hub in process is never restored from a backup: its watermark is its head.
						backupSafe: BackupSafe.atHead,
					})
				).pipe(Layer.provideMerge(Layer.orDie(Layer.fresh(Memory.layer(hubRegistry)))))
			)
			const server = Context.get(hubContext, SyncServer.SyncServer)

			/** What the hub answered about each event it did not admit, by id. */
			const heard = new Map<string, Heard>()
			/** The port with the hub's verdicts noted as the device reads them. */
			const listening = (port: HubPort): HubPort => ({
				...port,
				submit: (chains) =>
					Effect.tap(port.submit(chains), ({ results }) =>
						Effect.sync(() => {
							for (const result of results)
								for (const v of result.verdicts)
									if (v.verdict === "admitted") heard.delete(String(v.eventId))
									else heard.set(String(v.eventId), { verdict: v.verdict, reason: v.reason ?? result.error?._tag ?? "unspecified" })
						})
					),
			})

			const devices = yield* Effect.forEach(Array.from({ length: replicas }, (_, r) => r), (r) =>
				Effect.gen(function* () {
					const origin = `replica-${r}`
					const own = listening(inProcess(server, origin, callerOf(origin)))
					const port = options.hub === undefined ? own : options.hub(own, r)
					const context = yield* Layer.build(
						Layer.mergeAll(
							Layer.succeed(Hub, Hub.of(port)),
							PushScheduler.layer(origin).pipe(Layer.provideMerge(Layer.orDie(Layer.fresh(Memory.layer(registry)))))
						)
					)
					yield* PushWorker.handshake(SyncProtocol.handshakeRequest(registry, origin)).pipe(
						Effect.provide(context),
						Effect.orDie,
						onHubTime
					)
					return { origin, port, context }
				})
			)

			const push = (replica: number) =>
				Effect.gen(function* () {
					const drained = yield* PushWorker.drainPending({
						batchSize: 16,
						maxEventsPerBatch: options.maxEventsPerBatch ?? 256,
					}).pipe(Effect.provide(devices[replica]!.context), onHubTime)
					if (drained.stoppedBy !== "DONE")
						return yield* Effect.die(
							new Error(`SyncReplicas: replica ${replica}'s push stopped by ${drained.stoppedBy}: ${drained.failure ?? ""}`)
						)
				})

			const carry = (from: number, to: number, events: ReadonlyArray<FetchEventResponse>) =>
				Effect.gen(function* () {
					yield* push(from)
					const arrived: Array<FetchEventResponse> = []
					const withheld: Array<Withheld> = []
					for (const event of events) {
						const fetched = yield* devices[to]!.port.fetchEvent(event.id).pipe(Effect.result, onHubTime)
						if (fetched._tag === "Success") {
							arrived.push(fetched.success)
							continue
						}
						const verdict = heard.get(event.id)
						withheld.push({
							id: event.id,
							reason:
								verdict === undefined
									? `the hub does not hold it (${fetched.failure._tag})`
									: `${verdict.verdict} by the hub: ${verdict.reason}`,
						})
					}
					return { arrived, withheld } satisfies Carried
				})

			return {
				stores: devices.map(({ context }): ReplicaStore => Layer.succeedContext(context)),
				carry,
			}
		}),
})
