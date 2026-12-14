/**
 * Laws over the real sync path (`@causalog/sync`): a hub and a device, each
 * on its own store, exchanging events through the hub's `SyncServer` and the
 * device's push worker and replicator.
 *
 * - {@link evolutionAcrossReplicas} (EV03, `docs/architecture/evolution.md`
 *   §2): a device on registry revision n and a hub on n+1 sync both ways with
 *   every event kept on both; the device keeps what it cannot decode, and
 *   decodes it once its registry updates; a tag n+1 deprecates, written by
 *   the device before it knew, is accepted (rule 4).
 *
 * This entry (`@causalog/testing/sync`) is the only one of the package that
 * imports `@causalog/sync`, an optional peer: the suite and the other laws
 * run without it.
 *
 * @module
 */
import { Actor, EventStore, Filter, Registry } from "causalog"
import { EventIdSchema, makeLineageEventFilter } from "causalog/store"
import { SyncProtocol } from "@causalog/sync"
import { Admission, Sync, SyncRpcServer, SyncServer } from "@causalog/sync/hub"
import { PushScheduler, ReplicationStream, Replicator, SyncClient } from "@causalog/sync/device"
import { Context, DateTime, Effect, Layer, Stream } from "effect"

import { Hub, SyncInbox, SyncQueue } from "../internal/coreSource.js"
import type { SealedEventRegistry } from "causalog/store"
import * as History from "../laws/History.js"
import { StoreLawViolation } from "../laws/StoreLaws.js"

const { tag: tagFilter } = Filter

// ============================================================================
// Inputs
// ============================================================================

/**
 * The hub's store: a Layer that builds an empty store of `registry` every
 * time it is built, with what a hub needs of it (`Sync.HubStore`: the event
 * store, its sequence, the sync inbox, the device ledger and the alias
 * table).
 */
export type HubStoreLayer<R = never> = (registry: SealedEventRegistry) => Layer.Layer<Sync.HubStore, unknown, R>

/** What a device needs of its store: the event store and the two sync ports the push worker and the replicator use. */
export type DeviceStore = EventStore | SyncInbox | SyncQueue

/**
 * A device's storage: `open(registry)` opens it under a registry. Opening it
 * again under another registry is the app updating on the same device.
 */
export interface DeviceStorage<R = never> {
	readonly open: (registry: SealedEventRegistry) => Layer.Layer<DeviceStore, unknown, R>
}

/** The two sides of {@link evolutionAcrossReplicas}. */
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

/** The histories {@link evolutionAcrossReplicas} writes: one on the device (under `before`), one on the hub (under `after`). */
export interface ReplicaPlans {
	readonly device: History.HistoryPlan
	readonly hub: History.HistoryPlan
}

/** What {@link evolutionAcrossReplicas} covered for one pair of plans. */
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
const caller = { actor: Actor.test(undefined, { principals: { account: ORIGIN } }) as Actor.Value }

/** The `Hub` port over a `SyncServer` in the same process: no sockets, no RPC; the device's batches are `origin`'s. */
const inProcess = (server: SyncServer.SyncServerService, origin: string) =>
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
					...(protocolVersion >= SyncProtocol.ALIASES_PROTOCOL_VERSION
						? { aliasVersion: yield* server.aliasVersion.pipe(Effect.orDie) }
						: {}),
					backupSafe,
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
 * 1. The hub's store is built under `after`, served by `Sync.hub` with
 *    `before` among its published builds; the device's storage is opened
 *    under `before`, and it presents `before` in its handshake.
 * 2. The device appends `plans.device` (realised under `before`: its tags
 *    must be of authoring class `"device"`, or the hub refuses them); the hub
 *    appends `plans.hub` (realised under `after`: tags the device does not
 *    know, payload revisions newer than its own).
 * 3. The device pushes with `SyncClient.drainPending` and pulls every tag of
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
 * Fails with a {@link StoreLawViolation} (law `"evolution"`) naming the step;
 * returns what it covered.
 */
export const evolutionAcrossReplicas = <R>(
	before: SealedEventRegistry,
	after: SealedEventRegistry,
	sides: Sides<R>,
	plans: ReplicaPlans
): Effect.Effect<ReplicaEvolutionCoverage, StoreLawViolation, R> => {
	const violation = (message: string) => new StoreLawViolation({ law: "evolution", message })
	const pushedChains = History.realise(before, plans.device)
	const pulledChains = History.realise(after, plans.hub)
	/** Every event of both plans as its writer stored it, by id: filled after each side's append. */
	const want = new Map<string, Held>()
	const written = (got: ReadonlyMap<string, Held>, ids: ReadonlyArray<string>) => {
		for (const id of ids) want.set(id, got.get(id)!)
		return new Set(ids)
	}
	const allTags = Object.keys(after.events)
	const everything = tagFilter(after, allTags)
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
			const nodes = yield* store.query(everything, { decode: false }).pipe(Effect.flatMap(Stream.runCollect))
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
			const nodes = yield* store
				.query(everything, {
					onUndecodable: (e) => Effect.sync(() => void reports.push({ id: String(e.eventId), tag: e.tag, reason: e.reason })),
				})
				.pipe(Effect.flatMap(Stream.runCollect))
			return { decoded: Array.from(nodes, (node) => String(node.id)), reports }
		}).pipe(Effect.mapError((e) => violation(`${where}: reading failed: ${describeFailure(e)}`)))

	/** The device's sync with the hub, as its worker runs it: handshake, push everything, pull every tag. */
	const sync = (registry: SealedEventRegistry, where: string) =>
		Effect.gen(function* () {
			const hub = yield* Hub
			yield* hub
				.handshake(SyncProtocol.handshakeRequest(registry, ORIGIN))
				.pipe(Effect.mapError((e) => violation(`${where}: the handshake failed: ${describeFailure(e)}`)))
			const drained = yield* SyncClient.drainPending({
				batchSize: 16,
				maxEventsPerBatch: 256,
				deadline: Number.POSITIVE_INFINITY,
			})
			if (drained.stoppedBy !== "DONE") {
				return yield* violation(`${where}: the push stopped by ${drained.stoppedBy}: ${drained.failure ?? ""}`)
			}
			const replicator = yield* Replicator.makeReplicator
			yield* replicator.run(pullAll).pipe(Effect.mapError((e) => violation(`${where}: the pull failed: ${describeFailure(e)}`)))
		})

	return Effect.scoped(
		Effect.gen(function* () {
			// The hub: built once, kept across the device's update.
			const hubContext = yield* Layer.build(
				Layer.fresh(
					Sync.hub({
						admit: Admission.make<Actor.Value>(after, {
							standing: () => Effect.succeed(Admission.everything),
							published: [Registry.describe(before)],
						}),
						receive: Admission.receiveAll,
						// A hub in process is never restored from a backup: its watermark is its head.
						backupSafe: SyncServer.backupSafeAtHead,
					})
				).pipe(Layer.provideMerge(Layer.orDie(Layer.fresh(sides.hub(after)))))
			)
			const server = Context.get(hubContext, SyncServer.SyncServer)
			const port = Layer.succeed(Hub, inProcess(server, ORIGIN))
			const onHub = <A, E>(effect: Effect.Effect<A, E, EventStore>) => Effect.provide(effect, hubContext)
			const storage = sides.device()
			const deviceLayer = (registry: SealedEventRegistry) =>
				Layer.mergeAll(port, PushScheduler.PushSchedulerLive(ORIGIN).pipe(Layer.provideMerge(Layer.orDie(Layer.fresh(storage.open(registry))))))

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
