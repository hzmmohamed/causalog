/**
 * Laws over the real sync path (`@causalog/sync`): a hub and a device, each
 * on its own store, exchanging events through the hub's `SyncServer` and the
 * device's push worker and replicator.
 *
 * - {@link evolutionAcrossReplicas} (`docs/architecture/evolution.md`
 *   §2): a device on registry revision n and a hub on n+1 sync both ways with
 *   every event kept on both; the device keeps what it cannot decode, and
 *   decodes it once its registry updates; a tag n+1 deprecates, written by
 *   the device before it knew, is accepted (rule 4).
 * - {@link skewedClocks} (`docs/architecture/threat-model.md` §5): three
 *   devices, one clock correct, one 10 minutes fast, one a day slow, write in
 *   turn; no event is refused, every event is eventually admitted, no admitted
 *   event is ever claimed more than the hub's window ahead of its clock (a fast
 *   clock cannot win early), and once released the fold by `(occurredAt, id)`
 *   equals the fold with correct clocks.
 *
 * This entry (`@causalog/testing/sync`) is the only one of the package that
 * imports `@causalog/sync`, an optional peer: the suite and the other laws
 * run without it.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Actor, EventStore, Model, Registry } from "causalog"
import { DeviceClock, DraftEventChain, makeLineageEventFilter } from "causalog/store"
import { EventIdSchema } from "causalog/store/authoring"
import { SyncProtocol } from "@causalog/sync"
import { Admission, BackupSafe, Quarantine, Receive, Sync, SyncRpcServer, SyncServer } from "@causalog/sync/hub"
import { PushScheduler, ReplicationStream, Replicator, StreamState, PushWorker } from "@causalog/sync/device"
import { Context, DateTime, Duration, Effect, Layer, Schema as S, Stream } from "effect"
import { TestClock } from "effect/testing"

import { Hub, SyncInbox, SyncQueue } from "../internal/coreSource.js"
import * as History from "../laws/History.js"
import { StoreLawViolated } from "../laws/StoreLaws.js"

// ============================================================================
// Inputs
// ============================================================================

/**
 * The hub's store: a Layer that builds an empty store of `registry` every
 * time it is built, with what a hub needs of it (`Sync.HubStore`: the event
 * store, its sequence, the sync inbox, the device ledger and the alias
 * table).
 *
 * @since 0.1.0
 * @experimental
 */
export type HubStoreLayer<R = never> = (registry: Registry.Any) => Layer.Layer<Sync.HubStore, unknown, R>

/**
 * What a device needs of its store: the event store and the two sync ports the push worker and the replicator use.
 *
 * @since 0.1.0
 * @experimental
 */
export type DeviceStore = EventStore | SyncInbox | SyncQueue

/**
 * A device's storage: `open(registry)` opens it under a registry. Opening it
 * again under another registry is the app updating on the same device.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DeviceStorage<R = never> {
	readonly open: (registry: Registry.Any) => Layer.Layer<DeviceStore, unknown, R>
}

/**
 * The two sides of {@link evolutionAcrossReplicas}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Sides<R = never> {
	readonly hub: HubStoreLayer<R>
	/**
	 * A new device: each call gives one device's storage, empty. The law opens
	 * it under `before`, closes it, and opens it again under `after`.
	 */
	readonly device: () => DeviceStorage<R>
	/**
	 * Whether the device's storage holds its events across a restart (a
	 * key-value store over one backing: true). False for the memory store: an
	 * update starts it empty, and the law checks that a pull from the hub gives
	 * the device every event again. Default true.
	 */
	readonly persistent?: boolean
}

/**
 * The histories {@link evolutionAcrossReplicas} writes: one on the device (under `before`), one on the hub (under `after`).
 *
 * @since 0.1.0
 * @experimental
 */
export interface ReplicaPlans {
	readonly device: History.HistoryPlan
	readonly hub: History.HistoryPlan
}

/**
 * What {@link evolutionAcrossReplicas} covered for one pair of plans.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ReplicaEvolutionCoverage {
	/** Events the device wrote and pushed. */
	readonly pushed: number
	/** Events the hub wrote and the device pulled. */
	readonly pulled: number
	/** Events the device held before its update and could not decode (`UNKNOWN_TAG`, `NEWER_REVISION`). */
	readonly keptUndecoded: number
	/** Events of a tag `after` deprecates, written by the device under `before` and accepted by the hub (rule 4). */
	readonly deprecatedAccepted: number
}

// ============================================================================
// The hub in process
// ============================================================================

const ORIGIN = "device-under-law"

/** The device's caller, as the hub's authentication would give it. */
const deviceCaller = { actor: Actor.test({ principals: { account: ORIGIN } }) as Actor.Value }

/** The `Hub` port over a `SyncServer` in the same process: no sockets, no RPC; the device's batches are `origin`'s. */
const inProcess = (server: SyncServer.SyncServerService, origin: string, caller = deviceCaller) =>
	Hub.of({
		handshake: ({ protocolVersion, registry, origin: presenting }) =>
			Effect.gen(function* () {
				const refused = SyncProtocol.checkProtocolVersion(protocolVersion)
				if (refused !== undefined) return yield* refused
				// As the RPC hub does: the presented registry is kept, never failing the handshake.
				if (registry !== undefined) yield* server.present(presenting ?? origin, registry).pipe(Effect.ignore)
				const { storeInstance, backupSafe } = yield* server.watermark().pipe(Effect.orDie)
				return {
					protocolVersion,
					minimumVersion: SyncProtocol.MINIMUM_PROTOCOL_VERSION,
					hubInstance: storeInstance,
					serverTime: yield* DateTime.now,
					aliasVersion: yield* server.aliasVersion.pipe(Effect.orDie),
					backupSafe,
					// As the RPC hub answers: the chain budgets devices split by (#350).
					budgets: server.chainBudgets,
				}
			}),
		// As the RPC hub answers version 5: the results, then the hub store's instance and watermark.
		submit: (chains) =>
			Effect.gen(function* () {
				const outcomes = yield* server.processBatch({ chains: [...chains], origin }, caller)
				const { storeInstance, backupSafe } = yield* server.watermark().pipe(Effect.orDie)
				return { results: outcomes.map(SyncRpcServer.chainResult), watermark: { hubInstance: storeInstance, backupSafe } }
			}),
		fetchEvent: (eventId) => server.fetchEvent({ eventId: EventIdSchema.make(eventId) }, caller),
		fetchByFilter: (seeds, limit, cursor) =>
			server.fetchByFilter({ filters: seeds, limit, ...(cursor === undefined ? {} : { cursor }) }, caller),
		fetchAliases: (after) => server.fetchAliases({ after }, caller),
	})

// ============================================================================
// Evolution across replicas
// ============================================================================

/** One held event as the law compares it. */
interface Held {
	readonly tag: string
	/** The encoded payload and backlinks, as canonical JSON. */
	readonly content: string
}

/** Canonical JSON: object keys sorted at every depth. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, v: unknown) =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: v
	)

const describeFailure = (error: unknown): string =>
	error !== null && typeof error === "object" && "_tag" in error ? `${String(error._tag)}: ${JSON.stringify(error)}` : String(error)

/**
 * A device on registry revision n (`before`) and a hub on n+1 (`after`, a
 * superset: rule 1 of `evolution.md` §2) sync both ways through
 * `@causalog/sync`, every event kept on both.
 *
 * 1. The hub's store is built under `after`, served by `Sync.layerHub` with
 *    `before` among its published builds; the device's storage is opened
 *    under `before`, and it presents `before` in its handshake.
 * 2. The device appends `plans.device` (realised under `before`: its tags
 *    must be of authoring class `"device"`, or the hub refuses them); the hub
 *    appends `plans.hub` (realised under `after`: tags the device does not
 *    know, payload revisions newer than its own).
 * 3. The device pushes with `PushWorker.drainPending` and pulls every tag of
 *    `after` with the `Replicator`.
 * 4. Both stores hold every event of both plans, as written (tag, encoded
 *    payload, backlinks); the device's read reports the events it cannot
 *    decode as `UNKNOWN_TAG` or `NEWER_REVISION` and decodes the rest. Every
 *    device event of a tag `after` deprecates was accepted (rule 4: the hub
 *    recorded `before`, which predates the deprecation).
 * 5. The device's storage is opened again under `after` (its app updated) and
 *    it presents `after`: a persistent store holds every event before any
 *    pull; then a pull, and every event of both plans decodes with nothing
 *    reported.
 *
 * Fails with a {@link StoreLawViolated} (law `"evolution"`) naming the step;
 * returns what it covered.
 *
 * **Example** (A device one registry revision behind its hub)
 *
 * ```ts
 * import { SyncLaws } from "@causalog/testing/sync"
 * import type { Registry } from "causalog"
 *
 * declare const before: Registry.Any // the registry the device still runs
 * declare const after: Registry.Any // the hub's, a superset of `before`
 * declare const sides: SyncLaws.Sides
 * declare const plans: SyncLaws.ReplicaPlans
 *
 * const law = SyncLaws.evolutionAcrossReplicas(before, after, sides, plans)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const evolutionAcrossReplicas = <R>(
	before: Registry.Any,
	after: Registry.Any,
	sides: Sides<R>,
	plans: ReplicaPlans
): Effect.Effect<ReplicaEvolutionCoverage, StoreLawViolated, R> => {
	const violation = (message: string) => new StoreLawViolated({ law: "evolution", message })
	const pushedChains = History.realise(before, plans.device)
	const pulledChains = History.realise(after, plans.hub)
	/** Every event of both plans as its writer stored it, by id: filled after each side's append. */
	const want = new Map<string, Held>()
	const written = (got: ReadonlyMap<string, Held>, ids: ReadonlyArray<string>) => {
		for (const id of ids) want.set(id, got.get(id)!)
		return new Set(ids)
	}
	const allTags = Object.keys(after.events)
	const everything = Model.kit(after).Filter.tag(...allTags)
	const deprecated = new Set(allTags.filter((tag) => after.events[tag].deprecation !== undefined))
	const pullAll = ReplicationStream.constant(
		"everything",
		allTags.map((tag) => makeLineageEventFilter(after, tag, { lineage: {} }))
	)
	const persistent = sides.persistent ?? true

	/** What the store in context holds of every tag of `after`, as stored. */
	const held = (where: string) =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const nodes = yield* Stream.runCollect(store.queryEncoded(everything))
			return new Map(
				Array.from(nodes, (node) => [
					String(node.id),
					{ tag: node.tag, content: canonical({ payload: node.encodedPayload, backlinks: { ...node.parents } }) },
				])
			)
		}).pipe(Effect.mapError((e) => violation(`${where}: reading what it holds failed: ${describeFailure(e)}`)))

	/** Fails unless `got` holds every event of both plans, as written, and nothing else. */
	const holdsAll = (where: string, got: ReadonlyMap<string, Held>) =>
		Effect.gen(function* () {
			const missing = [...want.keys()].filter((id) => !got.has(id))
			const extra = [...got.keys()].filter((id) => !want.has(id))
			if (missing.length > 0 || extra.length > 0) {
				const tags = missing.map((id) => want.get(id)!.tag)
				return yield* violation(
					`${where} holds ${got.size} events, expected ${want.size}: missing ${JSON.stringify(missing)} (${JSON.stringify(tags)}), unexpected ${JSON.stringify(extra)}`
				)
			}
			for (const [id, w] of want) {
				const g = got.get(id)!
				if (g.tag !== w.tag || g.content !== w.content) {
					return yield* violation(`${where}: event ${id} (${w.tag}) is held as ${g.tag} ${g.content}, written as ${w.content}`)
				}
			}
		})

	/** The device's read of every tag: the ids it decoded and the undecodable reports. */
	const read = (where: string) =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const reports: Array<{ readonly id: string; readonly tag: string; readonly reason: string }> = []
			const nodes = yield* Stream.runCollect(
				store.query(everything, {
					onUndecodable: (e) => Effect.sync(() => void reports.push({ id: String(e.eventId), tag: e.tag, reason: e.reason })),
				})
			)
			return { decoded: Array.from(nodes, (node) => String(node.id)), reports }
		}).pipe(Effect.mapError((e) => violation(`${where}: reading failed: ${describeFailure(e)}`)))

	/** The device's sync with the hub, as its worker runs it: handshake, push everything, pull every tag. */
	const sync = (registry: Registry.Any, where: string) =>
		Effect.gen(function* () {
			const hub = yield* Hub
			yield* hub
				.handshake(SyncProtocol.handshakeRequest(registry, ORIGIN))
				.pipe(Effect.mapError((e) => violation(`${where}: the handshake failed: ${describeFailure(e)}`)))
			const drained = yield* PushWorker.drainPending({
				batchSize: 16,
				maxEventsPerBatch: 256,
			})
			if (drained.stoppedBy !== "DONE") {
				return yield* violation(`${where}: the push stopped by ${drained.stoppedBy}: ${drained.failure ?? ""}`)
			}
			const replicator = yield* Replicator.make.pipe(Effect.provide(StreamState.layerMemory))
			yield* replicator.run(pullAll).pipe(Effect.mapError((e) => violation(`${where}: the pull failed: ${describeFailure(e)}`)))
		})

	return Effect.scoped(
		Effect.gen(function* () {
			// The hub: built once, kept across the device's update.
			const hubContext = yield* Layer.build(
				Layer.fresh(
					Sync.layerHub({
						admit: Admission.make(after, {
							standing: () => Effect.succeed(Admission.everything),
							published: [Registry.describe(before)],
						}),
						receive: Receive.everything,
						// A hub in process is never restored from a backup: its watermark is its head.
						backupSafe: BackupSafe.atHead,
					})
				).pipe(Layer.provideMerge(Layer.orDie(Layer.fresh(sides.hub(after)))))
			)
			const server = Context.get(hubContext, SyncServer.SyncServer)
			const port = Layer.succeed(Hub, inProcess(server, ORIGIN))
			const onHub = <A, E>(effect: Effect.Effect<A, E, EventStore>) => Effect.provide(effect, hubContext)
			const storage = sides.device()
			const deviceLayer = (registry: Registry.Any) =>
				Layer.mergeAll(port, PushScheduler.layer(ORIGIN).pipe(Layer.provideMerge(Layer.orDie(Layer.fresh(storage.open(registry))))))

			// 2. Both sides write.
			const hubAppended = yield* onHub(History.append(pulledChains)).pipe(
				Effect.mapError((e) => violation(`the hub could not append its history under n+1: ${describeFailure(e)}`))
			)
			const pulledIds = written(yield* onHub(held("the hub")), hubAppended)

			// 3–4. The device under n: write, sync, hold everything, decode what it knows.
			let pushedIds: ReadonlySet<string> = new Set()
			const keptUndecoded = yield* Effect.gen(function* () {
				const appended = yield* History.append(pushedChains).pipe(
					Effect.mapError((e) => violation(`the device could not append its history under n: ${describeFailure(e)}`))
				)
				pushedIds = written(yield* held("the device"), appended)
				yield* sync(before, "the device on n")
				yield* holdsAll("the device on n", yield* held("the device on n"))
				const { decoded, reports } = yield* read("the device on n")
				const wrong = reports.filter((r) => r.reason !== "UNKNOWN_TAG" && r.reason !== "NEWER_REVISION")
				if (wrong.length > 0 || decoded.length + reports.length !== want.size) {
					return yield* violation(
						`the device on n decoded ${decoded.length} events and reported ${JSON.stringify(reports)}, of ${want.size}: an event it holds is neither decoded nor kept as unknown or newer`
					)
				}
				const known = reports.filter((r) => r.tag in before.events && r.reason === "UNKNOWN_TAG")
				if (known.length > 0) return yield* violation(`the device on n reported tags it knows as unknown: ${JSON.stringify(known)}`)
				return reports.length
			}).pipe(Effect.scoped, Effect.provide(deviceLayer(before)))

			yield* holdsAll("the hub", yield* onHub(held("the hub")))
			const deprecatedAccepted = [...pushedIds].filter((id) => deprecated.has(want.get(id)!.tag)).length

			// 5. The device's app updates: its storage opened under n+1.
			yield* Effect.gen(function* () {
				if (persistent) yield* holdsAll("the device after its update, before any sync", yield* held("the updated device"))
				yield* sync(after, "the device on n+1")
				yield* holdsAll("the device on n+1", yield* held("the device on n+1"))
				const { decoded, reports } = yield* read("the device on n+1")
				if (reports.length > 0 || decoded.length !== want.size) {
					return yield* violation(
						`the device on n+1 decoded ${decoded.length} of ${want.size} events; undecodable: ${JSON.stringify(reports)}`
					)
				}
			}).pipe(Effect.scoped, Effect.provide(deviceLayer(after)))

			return {
				pushed: pushedIds.size,
				pulled: [...pulledIds].filter((id) => !pushedIds.has(id)).length,
				keptUndecoded,
				deprecatedAccepted,
			} satisfies ReplicaEvolutionCoverage
		})
	)
}

// ============================================================================
// Skewed clocks (TM02)
// ============================================================================

/**
 * The registry {@link skewedClocks} writes: notes by a device (`writer`) with
 * their write's index (`n`), each a `NoteOpened` or a `NoteContinued`, which
 * backlinks the last note the same device opened.
 *
 * @since 0.1.0
 * @experimental
 */
export const skewedClocksRegistry = Registry.define({
	Notes: {
		NoteOpened: { payload: { writer: S.String, n: S.Number }, oneFactPer: "occurrence", authoring: "device" },
		NoteContinued: {
			payload: { writer: S.String, n: S.Number },
			backlinks: { thread: "NoteOpened" },
			oneFactPer: "occurrence",
			authoring: "device",
		},
	},
})

/**
 * The three devices of {@link skewedClocks}, by their clocks.
 *
 * @since 0.1.0
 * @experimental
 */
export type SkewedDevice = "correct" | "fast" | "slow"

/**
 * One write of {@link skewedClocks}: which device writes, and whether it continues the last note it opened.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SkewedWrite {
	readonly device: SkewedDevice
	readonly follows: boolean
}

/**
 * The two sides of {@link skewedClocks}: the hub's store, and a new device's storage per call.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SkewedSides<R = never> {
	readonly hub: HubStoreLayer<R>
	readonly device: () => DeviceStorage<R>
}

/**
 * What {@link skewedClocks} covered for one list of writes.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SkewedClocksCoverage {
	readonly written: number
	/** Events the hub quarantined for `ClockAhead` when they were pushed. */
	readonly heldForClockAhead: number
	/** Notes that continued one the hub held for `ClockAhead` when they were pushed. */
	readonly continuedHeld: number
}

/** The hub's `ClockAhead` window the law runs with: DR-23's 5 minutes. */
const WINDOW = Duration.minutes(5)

/** The devices' clock offsets: correct, 10 minutes fast, a day slow. */
const OFFSETS: Readonly<Record<SkewedDevice, Duration.Duration>> = {
	correct: Duration.zero,
	fast: Duration.minutes(10),
	slow: Duration.negate(Duration.days(1)),
}

/**
 * Hub time between two writes: more than the fast and the slow clocks lie
 * apart (a day and 10 minutes), so that correct clocks and skewed ones order
 * the writes alike, and the fold with correct clocks is the order of writing.
 */
const STEP = Duration.sum(Duration.days(1), Duration.hours(1))

/** Where the hub's clock starts. */
const START = DateTime.makeUnsafe("2026-06-01T00:00:00.000Z")

/**
 * Three devices, one with a correct clock, one 10 minutes fast, one a day slow
 * (each a `DeviceClock` offset over the test clock), write `writes` in turn
 * against a hub on `Sync.layerHub` (its `ClockAhead` window the default, 5
 * minutes), each pushing its write at once; the hub's clock moves on by a day
 * and an hour between writes.
 *
 * 1. **None is refused**: every push settles every event `admitted` or
 *    `quarantined`.
 * 2. **A fast clock cannot win early**: after every push, every event in the
 *    hub's log is claimed at most the window ahead of the hub's clock (the
 *    fast device's notes are held for `ClockAhead`, and an event backlinking
 *    one is held with it).
 * 3. **Every event is eventually admitted**: with the hub's clock past every
 *    claimed time, its next batch releases them all; its quarantine is empty
 *    and its log holds every note written, none twice.
 * 4. **The fold equals the fold with correct clocks**: the hub's notes in
 *    `(occurredAt, id)` order are the writes in the order they were written
 *    (where correct clocks would put them, `STEP` apart), whatever order the
 *    released notes joined the log in.
 *
 * The law runs on its own test clock and registry ({@link skewedClocksRegistry}).
 * Fails with a {@link StoreLawViolated} (law `"skewedClocks"`) naming the
 * step; returns what it covered.
 *
 * **Example** (Devices with wrong clocks)
 *
 * ```ts
 * import { Memory } from "causalog/memory"
 * import { SyncLaws } from "@causalog/testing/sync"
 *
 * const sides: SyncLaws.SkewedSides = {
 *   hub: (registry) => Memory.layer(registry),
 *   device: () => ({ open: (registry) => Memory.layer(registry) }),
 * }
 *
 * const law = SyncLaws.skewedClocks(sides, [
 *   { device: "fast", follows: false },
 *   { device: "slow", follows: false },
 * ])
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const skewedClocks = <R>(
	sides: SkewedSides<R>,
	writes: ReadonlyArray<SkewedWrite>,
	options: {
		/** The hub's `clockAhead` option (default the law's window, 5 minutes): to show the law catches a hub without it. */
		readonly clockAhead?: SyncServer.ClockAheadOption
	} = {}
): Effect.Effect<SkewedClocksCoverage, StoreLawViolated, R> => {
	const registry = skewedClocksRegistry
	const violation = (message: string) => new StoreLawViolated({ law: "skewedClocks", message })
	const notes = [
		makeLineageEventFilter(registry, "NoteOpened", { lineage: {} }),
		makeLineageEventFilter(registry, "NoteContinued", { lineage: {} }),
	]

	/** The hub's notes, as stored: id, claimed time, writer and index. */
	const hubNotes = Effect.gen(function* () {
		const store = yield* EventStore
		const nodes = (yield* Effect.forEach(notes, (filter) => Stream.runCollect(store.query(filter)))).flatMap(
			(chunk) => Array.from(chunk)
		)
		return nodes.map((node) => ({
			id: String(node.id),
			occurredAt: DateTime.toEpochMillis(node.occurredAt),
			...(node.payload as { readonly writer: string; readonly n: number }),
		}))
	})

	return Effect.scoped(
		Effect.gen(function* () {
			yield* TestClock.setTime(DateTime.toEpochMillis(START))
			const hubContext = yield* Layer.build(
				Layer.fresh(
					Sync.layerHub({
						admit: Admission.make(registry, { standing: () => Effect.succeed(Admission.everything) }),
						receive: Receive.everything,
						backupSafe: BackupSafe.atHead,
						clockAhead: options.clockAhead ?? WINDOW,
					})
				).pipe(Layer.provideMerge(Layer.orDie(Layer.fresh(sides.hub(registry)))))
			)
			const server = Context.get(hubContext, SyncServer.SyncServer)
			const onHub = <A, E>(effect: Effect.Effect<A, E, Sync.HubStore>) =>
				Effect.provide(effect, hubContext).pipe(
					Effect.mapError((e) => violation(`reading the hub failed: ${describeFailure(e)}`))
				)

			// Each device: its storage, its hub port (its own origin and caller) and its clock.
			const devices = new Map<SkewedDevice, Context.Context<DeviceStore | Hub | PushScheduler.PushScheduler>>()
			for (const name of ["correct", "fast", "slow"] as const) {
				const origin = `device-${name}`
				const caller = { actor: Actor.test({ principals: { account: origin } }) as Actor.Value }
				const port = Layer.succeed(Hub, inProcess(server, origin, caller))
				devices.set(
					name,
					yield* Layer.build(
						Layer.mergeAll(port, PushScheduler.layer(origin)).pipe(
							Layer.provideMerge(Layer.orDie(Layer.fresh(sides.device().open(registry))))
						)
					)
				)
			}

			/** Each device's last opened note, and whether the hub held it when it was pushed. */
			const opened = new Map<SkewedDevice, { readonly id: string; readonly held: boolean }>()
			const written: Array<string> = []
			let heldForClockAhead = 0
			let continuedHeld = 0
			for (const [n, write] of writes.entries()) {
				const writer = devices.get(write.device)!
				yield* TestClock.setTime(DateTime.toEpochMillis(START) + n * Duration.toMillis(STEP))
				const thread = write.follows ? opened.get(write.device) : undefined

				// The device writes on its own clock.
				const { ids } = yield* Effect.flatMap(EventStore, (store) =>
					store.append(
						DraftEventChain.make(registry).add("note", {
							tag: thread === undefined ? "NoteOpened" : "NoteContinued",
							payload: { writer: write.device, n },
							backlinks: thread === undefined ? {} : { thread: thread.id },
						} as never)
					)
				).pipe(
					Effect.provide(DeviceClock.layer({ offset: OFFSETS[write.device] })),
					Effect.provide(writer),
					Effect.mapError((e) => violation(`write ${n} (${write.device}) could not be appended: ${describeFailure(e)}`))
				)
				const id = String((ids as Record<string, string>)["note"])
				written.push(id)

				// It pushes at once: every event admitted or quarantined, none refused.
				const cycle = yield* PushWorker.pushOnce({ batchSize: 16, maxEventsPerBatch: 256 }).pipe(Effect.provide(writer))
				if (cycle._tag !== "Sent") return yield* violation(`write ${n} (${write.device}): the push ended ${JSON.stringify(cycle)}`)
				if (cycle.refused > 0) return yield* violation(`write ${n} (${write.device}): the hub refused ${cycle.refused} event(s)`)
				heldForClockAhead += cycle.quarantined
				if (thread === undefined) opened.set(write.device, { id, held: cycle.quarantined > 0 })
				else if (thread.held) continuedHeld += 1

				// No admitted event is claimed more than the window ahead of the hub's clock.
				const now = DateTime.toEpochMillis(yield* DateTime.now)
				const early = (yield* onHub(hubNotes)).filter((note) => note.occurredAt > now + Duration.toMillis(WINDOW))
				if (early.length > 0) {
					return yield* violation(
						`after write ${n}, the hub's log holds notes claimed more than ${Duration.format(WINDOW)} ahead of its clock: ${JSON.stringify(early)}`
					)
				}
			}

			// The hub's clock passes every claimed time; its next batch releases them.
			yield* TestClock.setTime(DateTime.toEpochMillis(START) + writes.length * Duration.toMillis(STEP))
			yield* server.processBatch({ chains: [], origin: "device-correct" }, deviceCaller)
			const held = yield* onHub(Quarantine.list())
			if (held.length > 0) {
				return yield* violation(
					`with the hub's clock past every claimed time, its quarantine still holds ${JSON.stringify(held.map((h) => [h.event.id, h.reason]))}`
				)
			}

			const stored = yield* onHub(hubNotes)
			const ids = new Set(stored.map((note) => note.id))
			if (stored.length !== writes.length || ids.size !== writes.length || !written.every((id) => ids.has(id))) {
				return yield* violation(`the hub's log holds ${stored.length} notes (${ids.size} distinct), of ${writes.length} written`)
			}

			// The fold by (occurredAt, id), against the order of writing.
			const folded = [...stored]
				.sort((a, b) => a.occurredAt - b.occurredAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
				.map((note) => `${note.writer}#${note.n}`)
			const correct = writes.map((write, n) => `${write.device}#${n}`)
			if (folded.join(",") !== correct.join(",")) {
				return yield* violation(
					`the fold by (occurredAt, id) is ${JSON.stringify(folded)}; with correct clocks it is ${JSON.stringify(correct)}`
				)
			}
			return { written: writes.length, heldForClockAhead, continuedHeld } satisfies SkewedClocksCoverage
		})
	).pipe(Effect.provide(TestClock.layer()))
}
