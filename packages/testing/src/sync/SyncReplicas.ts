/**
 * Replicas over the real sync path (V11): the `"sync"` {@link Transport} of
 * `Replicas` (`@causalog/testing/laws`), each replica a device of one hub.
 *
 * - **The hub.** One memory store served by `Sync.hub`, admission on
 *   (`Admission.make`: authentication by the in-process port, budgets, write
 *   authority, standing, path agreements, canonical form). By default
 *   (`devicesMayWrite: "everything"`) the hub's registry is the model's with
 *   every tag of authoring class `"device"` and every write relation
 *   permissive, so admission judges the events and admits them; with
 *   `"as declared"` it is the model's own, and a `"hub"` tag a replica writes
 *   is refused (`AuthoringClassRefused`).
 * - **The devices.** Replica `r` is a memory store with the device's push
 *   worker (`PushScheduler`, `SyncClient`) and its own port to the hub
 *   (origin `replica-r`, a test actor whose account is the origin). It shakes
 *   hands once, when the cluster is made.
 * - **A sync step** from `from` to `to` pushes everything `from` has pending
 *   (`SyncClient.drainPending`: the device cuts its history into chains within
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
 */
import { Registry } from "causalog"
import { Memory } from "causalog/memory"
import { writeRelationOf } from "causalog/internal"
import { SyncProtocol } from "@causalog/sync"
import { Admission, Sync, SyncServer } from "@causalog/sync/hub"
import { PushScheduler, SyncClient } from "@causalog/sync/device"
import { Context, Effect, Layer } from "effect"

import { Hub } from "../internal/coreSource.js"
import { callerOf, inProcess } from "./hubInProcess.js"

import type { Actor } from "causalog"
import type { SealedEventRegistry } from "causalog/store"
import type { FetchEventResponse } from "../internal/coreSource.js"
import type { Carried, ReplicaStore, Transport, Withheld } from "../laws/Replicas.js"
import type { HubPort } from "./hubInProcess.js"

export type { HubPort } from "./hubInProcess.js"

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
 */
export const deviceAuthored = (registry: SealedEventRegistry): SealedEventRegistry =>
	Object.freeze({
		events: Object.freeze(
			Object.fromEntries(
				Object.entries(registry.events).map(([tag, definition]) => [
					tag,
					definition.authoring === "device" ? definition : Object.freeze({ ...definition, authoring: "device" as const }),
				])
			)
		),
	}) as SealedEventRegistry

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
					Sync.hub({
						admit: Admission.make<Actor.Value, string>(hubRegistry, {
							relations,
							standing: () => Effect.succeed(Admission.everything),
							published: [Registry.describe(registry)],
							...(options.budgets === undefined ? {} : { budgets: options.budgets }),
						}),
						receive: Admission.receiveAll,
						// A hub in process is never restored from a backup: its watermark is its head.
						backupSafe: SyncServer.backupSafeAtHead,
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
							PushScheduler.PushSchedulerLive(origin).pipe(Layer.provideMerge(Layer.orDie(Layer.fresh(Memory.layer(registry)))))
						)
					)
					yield* SyncClient.handshake(SyncProtocol.handshakeRequest(registry, origin)).pipe(
						Effect.provide(context),
						Effect.orDie
					)
					return { origin, port, context }
				})
			)

			const push = (replica: number) =>
				Effect.gen(function* () {
					const drained = yield* SyncClient.drainPending({
						batchSize: 16,
						maxEventsPerBatch: options.maxEventsPerBatch ?? 256,
						deadline: Number.POSITIVE_INFINITY,
					}).pipe(Effect.provide(devices[replica]!.context))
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
						const fetched = yield* devices[to]!.port.fetchEvent(event.id).pipe(Effect.result)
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
