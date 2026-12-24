/**
 * The live demo's network: a dispatcher console and two courier phones, each with a store of its own, and the hub
 * they sync through. A command runs on the device it is sent to; its events reach the other devices only through
 * the sync path (a push to the hub, a pull from it), and only while the device's link is up.
 */
import { Actor, Commands, Model } from "causalog"
import { SyncQueue } from "causalog/sync-ports"
import { makeLineageEventFilter } from "causalog/store"
import { Clock, Context, Effect, Fiber, Layer, Result, Scope, Semaphore, SubscriptionRef } from "effect"
import { SyncProtocol } from "@causalog/sync"
import { Replicator, ReplicationStream, StreamState, SyncClient } from "@causalog/sync/device"

import { company, courier } from "../Company.ts"
import { timeOf } from "../Day.ts"
import { dagEvent, readAll } from "../Story.ts"
import { deviceLayer, hubLayer } from "./Link.ts"
import { ruleBreaks } from "./Rules.ts"

import type { DagEvent, Stored } from "../Story.ts"
import type { AnyModel } from "./Link.ts"
import type { AuthoredSyncState, HubService } from "causalog/sync-ports"

/** The three devices: the dispatcher's console and the two couriers' phones. */
export type DeviceId = "dispatcher" | "amira" | "omar"

/** An event as the demo draws it: where it stands with the hub, and who wrote it. */
export interface LiveEvent extends DagEvent {
	/** The hub holds it: the device sent it and the hub acknowledged, or the hub sent it to the device. */
	readonly synced: boolean
	/** The device that authored it; `hub` for an event no device authored. */
	readonly origin: DeviceId | "hub"
	/** The hub's verdict when it turned the event down. */
	readonly verdict?: "refused" | "quarantined"
}

/** One device: its link, what it waits to send, and every event its own store holds. */
export interface DeviceState {
	readonly id: DeviceId
	readonly online: boolean
	/** Events written here that the hub has not yet taken (neither acknowledged nor turned down). */
	readonly waiting: number
	readonly lastAction?: { readonly text: string; readonly time: string }
	/** `HH:MM` of the last sync that reached the hub. */
	readonly lastReachedHub?: string
	readonly events: ReadonlyArray<LiveEvent>
}

/** A rule of the model that the events of the network, merged, no longer satisfy. */
export interface RuleBreak {
	readonly rule: string
	readonly about: string
	readonly events: ReadonlyArray<{ readonly id: string; readonly origin: DeviceId | "hub" }>
}

export interface NetworkState {
	readonly model: "safe" | "unsafe"
	readonly devices: Readonly<Record<DeviceId, DeviceState>>
	readonly hub: { readonly position: number; readonly events: ReadonlyArray<LiveEvent> }
	readonly breaks: ReadonlyArray<RuleBreak>
}

/** What a command did on a device. */
export type RunResult =
	| { readonly _tag: "Done"; readonly ids: Record<string, string> }
	| { readonly _tag: "NeedsHub"; readonly command: string }
	| { readonly _tag: "Refused"; readonly message: string }

type AnyCommand = Parameters<typeof Commands.run>[0]

export interface Network {
	readonly state: SubscriptionRef.SubscriptionRef<NetworkState>
	/**
	 * Runs `command` on `device`. A command decided online only (`offline: false`) is not run while the device is
	 * offline: the answer is `NeedsHub`.
	 */
	readonly run: (device: DeviceId, command: AnyCommand, input: unknown) => Effect.Effect<RunResult>
	readonly setOnline: (device: DeviceId, online: boolean) => Effect.Effect<void>
	/** Pushes what `device` waits to send, then pulls what the hub holds. */
	readonly sync: (device: DeviceId) => Effect.Effect<void>
	/** Stops the background sync; the devices stay as they are. */
	readonly dispose: Effect.Effect<void>
}

export interface NetworkOptions {
	/** How often each online device syncs by itself, in ms; 0 turns it off. Default 1000. */
	readonly tickMs?: number
	/** A layer of a device's own on its port to the hub (for a test that answers or cuts calls). */
	readonly wrap?: Partial<Record<DeviceId, (port: HubService) => HubService>>
	/** Called each time a device starts a sync, before it reaches for the hub (for a test that counts attempts). */
	readonly onSync?: (device: DeviceId) => void
}

const noStates: ReadonlyMap<string, AuthoredSyncState> = new Map()

const deviceIds: ReadonlyArray<DeviceId> = ["dispatcher", "amira", "omar"]

const origins: Record<DeviceId, string> = { dispatcher: "dispatcher-console", amira: "amira-phone", omar: "omar-phone" }

/** The courier whose phone it is; the dispatcher acts as no courier. */
const actors = { dispatcher: undefined, amira: "Amira", omar: "Omar" } as const

const timeOfDay = (millis: number) => new Date(millis).toISOString().slice(11, 16)

/** Where the demo's day goes on after the seed (which ends at 11:02 UTC): visitor commands run from here. */
const demoStart = timeOf("11:05")

/** `PKG-20261212-0041` → `PKG-0041`. */
const shortRef = (ref: unknown) => `PKG-${String(ref).split("-").at(-1)}`

/** What the device's last action reads as, from the event it appended. */
const describeAction = (event: Stored, byId: ReadonlyMap<string, Stored>, command: string, device: DeviceId): string => {
	const parent = (e: Stored | undefined, role: string) => byId.get(e?.backlinks[role] ?? "")
	switch (event.tag) {
		case "PackageScanned":
			return `scanned ${shortRef(parent(parent(event, "assignment"), "package")?.payload["ref"])}`
		case "PackageAssigned":
			return `assigned ${shortRef(parent(event, "package")?.payload["ref"])}`
		case "PackageRegistered":
			return `registered ${shortRef(event.payload["ref"])}`
		case "CaseOpened": {
			const about = shortRef(parent(parent(parent(event, "about"), "assignment"), "package")?.payload["ref"])
			return device === "dispatcher" ? `opened a case about ${about}` : `flagged ${about}`
		}
		case "CaseResolved":
			return "resolved a case"
		default:
			return command
	}
}

/**
 * Builds the network: the hub, three devices and (unless `tickMs` is 0) a background fiber that syncs every online
 * device each `tickMs`. It lives as long as the scope; `dispose` stops the background sync earlier.
 */
export const makeNetwork = (model: AnyModel, options: NetworkOptions = {}): Effect.Effect<Network, never, Scope.Scope> =>
	Effect.gen(function* () {
		const tickMs = options.tickMs ?? 1000
		// The demo's clock continues the seed's day: 11:05 on the seed's date, plus the real time since the network
		// was made. A clock someone else provided (the seed stops it at its own times) is left alone.
		const base = yield* Clock.clockWith((clock) => Effect.succeed(clock))
		const realStart = base.currentTimeMillisUnsafe()
		const demoMillis = () => demoStart + (base.currentTimeMillisUnsafe() - realStart)
		const demoClock: Clock.Clock = Object.assign(Object.create(base) as Clock.Clock, {
			currentTimeMillisUnsafe: demoMillis,
			currentTimeMillis: Effect.sync(demoMillis),
			currentTimeNanosUnsafe: () => BigInt(demoMillis()) * 1_000_000n,
			currentTimeNanos: Effect.sync(() => BigInt(demoMillis()) * 1_000_000n),
		})
		const demoTime = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
			Clock.clockWith((clock) => (clock === base ? Effect.provideService(effect, Clock.Clock, demoClock) : effect))
		const now = demoTime(Clock.clockWith((clock) => Effect.map(clock.currentTimeMillis, timeOfDay)))
		const tags = Object.keys(model.registry.events)
		const hub = yield* Layer.build(Layer.fresh(hubLayer(model))).pipe(Effect.orDie)

		const meta = Object.fromEntries(
			deviceIds.map((id) => [id, { online: true } as { online: boolean; lastAction?: DeviceState["lastAction"]; lastReachedHub?: string }])
		) as Record<DeviceId, { online: boolean; lastAction?: DeviceState["lastAction"]; lastReachedHub?: string }>

		const contexts = {} as Record<DeviceId, Context.Context<any>>
		for (const id of deviceIds) {
			contexts[id] = (yield* Layer.build(
				Replicator.ReplicatorLive.pipe(
					Layer.provideMerge(Layer.effect(StreamState.StreamStateStore, StreamState.makeMemoryStreamStateStore)),
					Layer.provideMerge(Layer.fresh(deviceLayer(model, origins[id], () => meta[id].online, options.wrap?.[id]))),
					Layer.provide(Layer.succeedContext(hub))
				)
			).pipe(Effect.orDie)) as Context.Context<any>
		}
		const on = <A, E>(id: DeviceId, effect: Effect.Effect<A, E, any>) =>
			effect.pipe(Effect.provide(contexts[id])) as Effect.Effect<A, E>
		const onHub = <A, E>(effect: Effect.Effect<A, E, any>) => effect.pipe(Effect.provide(hub)) as Effect.Effect<A, E>

		/** Which device authored each event, learned as the commands run. */
		const authored = new Map<string, DeviceId>()
		const readStore = (id: DeviceId | "hub") => (id === "hub" ? onHub(readAll.pipe(Effect.orDie)) : on(id, readAll.pipe(Effect.orDie)))
		/** The pull of everything: one selection per event tag (an unfiltered pull is not offered over RPC). */
		const everything = ReplicationStream.constant(
			"all",
			tags.map((tag) => makeLineageEventFilter(model.registry, tag as never, {}))
		)

		const live = (stored: ReadonlyMap<string, Stored>, mine: DeviceId | "hub", extra: (id: string) => Partial<LiveEvent>): ReadonlyArray<LiveEvent> =>
			[...stored.values()].map((event, index) => ({
				...dagEvent(event, index + 1, stored),
				synced: true,
				origin: authored.get(event.id) ?? "hub",
				...extra(event.id),
			}))

		const deviceEvents = (id: DeviceId) =>
			Effect.gen(function* () {
				const stored = yield* readStore(id)
				const pending = new Set(
					(yield* on(
						id,
						Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains(origins[id])).pipe(
							Effect.map((chains) => chains.flatMap((chain) => chain.events.map((event) => String(event.id))))
						)
					))
				)
				const states = yield* on(
					id,
					Effect.flatMap(SyncQueue, (queue) => (queue.authoredStates === undefined ? Effect.succeed(noStates) : queue.authoredStates()))
				)
				const events = live(stored, id, (eventId) => {
					const verdict = states.get(eventId)
					const rejected = verdict?.state === "refused" || verdict?.state === "quarantined"
					return {
						synced: !pending.has(eventId) && !rejected,
						...(rejected ? { verdict: verdict.state } : {}),
					}
				})
				return { events, waiting: pending.size }
			})

		const snapshot = Effect.gen(function* () {
			const entries = yield* Effect.forEach(deviceIds, (id) =>
				Effect.map(deviceEvents(id), ({ events, waiting }): readonly [DeviceId, DeviceState] => [
					id,
					{
						id,
						online: meta[id].online,
						waiting,
						...(meta[id].lastAction === undefined ? {} : { lastAction: meta[id].lastAction }),
						...(meta[id].lastReachedHub === undefined ? {} : { lastReachedHub: meta[id].lastReachedHub }),
						events,
					},
				])
			)
			const hubEvents = live(yield* readStore("hub"), "hub", () => ({}))
			const breaks = yield* onHub(ruleBreaks(model, (id) => authored.get(id) ?? "hub"))
			return {
				model: model.commands.OpenCase.metadata.offline ? "unsafe" : "safe",
				devices: Object.fromEntries(entries) as Record<DeviceId, DeviceState>,
				hub: { position: hubEvents.length, events: hubEvents },
				breaks,
			} satisfies NetworkState
		})

		const state = yield* SubscriptionRef.make<NetworkState>(yield* Effect.orDie(snapshot))
		/** Snapshots are numbered when their read starts; an older one never replaces a newer one. */
		let started = 0
		let published = 0
		const refresh = Effect.suspend(() => {
			const version = ++started
			return Effect.flatMap(Effect.orDie(snapshot), (next) =>
				Effect.suspend(() => {
					if (version < published) return Effect.void
					published = version
					return SubscriptionRef.set(state, next)
				})
			)
		})

		const lock = Semaphore.makeUnsafe(1)

		const run: Network["run"] = (device, command, input) =>
			lock.withPermits(1)(
				Effect.gen(function* () {
					if (!meta[device].online && command.metadata.offline === false) {
						return { _tag: "NeedsHub", command: command.name } as const
					}
					// An online-only command decides on the hub's view: bring the device up to date first, and send its
					// events straight after, all under the lock, so no other online-only command runs in between.
					const online = command.metadata.offline === false && meta[device].online
					if (online) yield* syncOnce(device)
					const before = new Set((yield* readStore(device)).keys())
					const outcome = yield* Effect.result(
						on(device, demoTime(Commands.run(command, input as never).pipe(Actor.provide(courier(actors[device]))))) as Effect.Effect<
							{ readonly ids: Record<string, string> },
							{ readonly message?: string; readonly _tag?: string }
						>
					)
					if (Result.isFailure(outcome)) {
						const error = outcome.failure
						return { _tag: "Refused", message: error.message ?? error._tag ?? "refused" } as const
					}
					const after = yield* readStore(device)
					const fresh = [...after.values()].filter((event) => !before.has(event.id))
					for (const event of fresh) authored.set(event.id, device)
					const last = fresh.at(-1)
					if (last !== undefined) {
						meta[device].lastAction = { text: describeAction(last, after, command.name, device), time: yield* now }
					}
					if (online) yield* syncOnce(device)
					yield* refresh
					return { _tag: "Done", ids: { ...outcome.success.ids } } as const
				})
			)

		/** One sync; a failure of the link or the store is logged and leaves the device as it was. */
		const syncOnce = (device: DeviceId): Effect.Effect<void> =>
			Effect.gen(function* () {
				options.onSync?.(device)
				const drained = yield* on(
					device,
					SyncClient.drainPending({
						batchSize: 16,
						maxEventsPerBatch: 256,
						deadline: Number.POSITIVE_INFINITY,
						handshake: SyncProtocol.handshakeRequest(model.registry, origins[device]),
					})
				)
				if (drained.stoppedBy === "DONE") {
					const pulled = yield* Effect.result(
						on(device, Effect.flatMap(Replicator.Replicator, (replicator) => replicator.run(everything)))
					)
					if (Result.isSuccess(pulled)) meta[device].lastReachedHub = yield* now
				}
				yield* refresh
			}).pipe(Effect.catchCause((cause) => Effect.logDebug(`sync of ${device} failed`, cause)))
		const sync: Network["sync"] = (device) => lock.withPermits(1)(syncOnce(device))

		const setOnline: Network["setOnline"] = (device, online) =>
			// Under the lock, so a sync already in flight finishes first: once this returns, an offline device is never synced.
			lock.withPermits(1)(
				Effect.suspend(() => {
					meta[device].online = online
					return refresh
				})
			)

		const ticker =
			tickMs > 0
				? yield* Effect.forkIn(
						Effect.forever(
							Effect.sleep(tickMs).pipe(
								Effect.andThen(Effect.suspend(() => Effect.forEach(deviceIds, (id) => lock.withPermits(1)(Effect.suspend(() => (meta[id].online ? syncOnce(id) : Effect.void))), { discard: true })))
							)
						),
						yield* Effect.scope
					)
				: undefined

		return {
			state,
			run,
			setOnline,
			sync,
			dispose: ticker === undefined ? Effect.void : Fiber.interrupt(ticker).pipe(Effect.asVoid),
		}
	})
