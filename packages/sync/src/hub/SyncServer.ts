/**
 * SyncServer Module
 *
 * Server-side service for receiving, validating, and persisting event chains.
 * Handles external backlink validation, cross-chain dependencies, and idempotency.
 *
 * @module
 */
import { EventStore, Filter, InvalidBacklinkTag, PersistedStorageError } from "causalog"
import type { Actor } from "causalog"
import {
	actorPrincipalsOf,
	authoringOf,
	checkCanonical,
	decodePosition,
	sequenceOf,
	toWireBacklinks,
	toWireEventId,
	toWireEventIds,
} from "causalog/internal"
import {
	AliasTable,
	EventIdSchema,
	PayloadNotCanonical,
	Sequenced,
	StoredPayloadUndecodable,
	hashEvent,
	makeLineageEventFilter,
	sequencePosition,
} from "causalog/store"
import { Context, DateTime, Effect, Option, Result, Layer, Stream } from "effect"

import { externalBacklinks, internalIds, validateInternal } from "../protocol/WireChain.js"

import type { Admission, ReadableNode, Receive, ReceiveVia } from "./Admission.js"
import { knownBuilds, knowsDeprecation, toRecord } from "./Skew.js"

import type { EventIdBrand } from "causalog"
import type { EventChain as EventChainType } from "causalog/internal"
import type { EncodedEventNode, LineageEventFilter, Position, QueryBounds, SealedEventRegistry } from "causalog/store"
import type { FetchByFilterRequest, FetchEventRequest, SubmitBatchRequest } from "../protocol/SyncProtocol.js"
import {
	AuthorizationError,
	AuthoringClassRefused,
	AuthorMismatch,
	type ChainError,
	type FetchByFilterResult,
	type FetchAliasesResponse,
	BacklinkTagMismatchError,
	ChainValidationError,
	EventNotFoundInRemoteError,
	type FetchEventResponse,
	MissingParentError,
	PendingDependencyError,
	type SyncError,
	type DeviceRecord,
	type DeviceRegistry,
	DeviceLedger,
	SyncInbox,
	SyncPersistenceError,
} from "causalog/internal"

// ============================================================================
// The hub's options (SEC04)
// ============================================================================

/**
 * What a hub judges its devices by (`Sync.hub`): `admit`, the application's
 * write relations and standing, judged as of the device's last acknowledged
 * position, and `receive`, what a device may receive. Both take the caller's
 * `Actor` as the authentication middleware provides it (I03), with the
 * application's type `App` as its `app`.
 */
export interface HubOptions<App = unknown> {
	readonly admit: Admission<Actor.Value<App>>
	readonly receive: Receive<Actor.Value<App>>
	/**
	 * The hub's backup-safe watermark (T51, `docs/architecture/operations.md`
	 * §1): given the hub store's head, a position at or below it that every
	 * backup of the store holds (at least the point-in-time-recovery window
	 * behind the head). Devices delete synced events only below it. Required:
	 * no production hub gets a silent default; {@link backupSafeBehind} is the
	 * head minus a window of sequence numbers, {@link backupSafeAtHead} the
	 * head itself (a hub with no backups to restore, as in tests).
	 */
	readonly backupSafe: BackupSafe
}

/**
 * How a hub declares its backup-safe watermark: from the store's head (an
 * instance-less store position, as hub commit tokens are) to a position at or
 * below it. A position past the head is read as the head.
 */
export type BackupSafe = (head: Position) => Effect.Effect<Position, PersistedStorageError>

/**
 * The head itself: every acknowledged event is in every backup. For a hub
 * whose store is never restored (memory, tests); `SyncServerLive`'s.
 */
export const backupSafeAtHead: BackupSafe = (head) => Effect.succeed(head)

/**
 * The head minus `window` sequence numbers (never below 0): for a store whose
 * backups lag its head by at most that many events (the point-in-time-recovery
 * window, sized by the host).
 */
export const backupSafeBehind =
	(window: number): BackupSafe =>
	(head) =>
		Effect.succeed(sequencePosition(Math.max(0, sequenceOfPosition(head) - Math.max(0, Math.floor(window)))))

/** The sequence a hub position names (0 when it does not decode). */
const sequenceOfPosition = (position: Position): number => {
	const envelope = decodePosition(position)
	return Option.isSome(envelope) ? envelope.value.seq : 0
}

/**
 * A trusted hub's options ({@link layerTrusted}): it judges no caller, and
 * declares its backup-safe watermark by `backupSafe`.
 */
export interface TrustedHubOptions {
	readonly backupSafe: BackupSafe
}

/**
 * The hub's identity and backup-safe watermark (T51): the hub store's
 * instance id (a restore changes it) and the watermark, an instance-less
 * position of that store at or below its head.
 */
export interface HubWatermarkNow {
	readonly storeInstance: string
	readonly backupSafe: Position
}

/** Who is calling: the `Actor` the RPC's authentication middleware provided. */
export interface Caller {
	readonly actor: Actor.Value
}

// ============================================================================
// Dependency Graph Types
// ============================================================================

/**
 * Represents dependencies between chains in a batch.
 */
interface DependencyGraph {
	/** Map from event ID to the chain that creates it */
	readonly eventToChain: Map<string, string>
	/** Map from chain ID to the set of chain IDs it depends on */
	readonly dependencies: Map<string, Set<string>>
}

// ============================================================================
// Service Interface
// ============================================================================

/**
 * A chain the hub stored (or already held: storing is idempotent per event).
 */
export interface ChainAdmitted {
	readonly chainId: string
	/** The hub store's head after the chain's events, as a number (`Sequenced`). */
	readonly sequence: number
	/** The same head as a store position: the hub commit token's. */
	readonly position: Position
	readonly persistedAt: DateTime.Utc
}

/** One chain of a batch with what the hub did with it. */
export interface ChainOutcome {
	readonly chain: EventChainType
	readonly result: Result.Result<ChainAdmitted, ChainError>
}

/**
 * Server-side sync service interface.
 */
export interface SyncServerService {
	/**
	 * Process one chain: validates it, admits its authors (each event's tag of
	 * authoring class `"device"`, each actor backlink the caller's: I05) and
	 * its external backlinks, stores its events. A chain whose events are all held already is admitted again
	 * (storing is idempotent per event).
	 */
	readonly processChain: (
		chain: EventChainType,
		caller?: Caller
	) => Effect.Effect<ChainAdmitted, ChainError>

	/**
	 * Process multiple chains, handling cross-chain dependencies: chains are
	 * processed in dependency order, and the outcomes are answered **in the
	 * request's order**, one per chain. On a hub built with {@link HubOptions},
	 * each chain is admitted for the `caller` as of the device's last
	 * acknowledged position (the {@link DeviceLedger}'s, by the request's
	 * `origin`) before it is processed. The highest position the batch
	 * reached is then recorded as the device's.
	 */
	readonly processBatch: (
		request: SubmitBatchRequest,
		caller?: Caller
	) => Effect.Effect<ReadonlyArray<ChainOutcome>>

	/**
	 * Whether the hub holds every one of these events. `false` when it cannot
	 * tell (a read failed).
	 */
	readonly holdsAll: (eventIds: ReadonlyArray<string>) => Effect.Effect<boolean>

	/**
	 * Keeps the registry a device presented in its handshake (EV02). Nothing
	 * judges the device by it until its next acknowledged sync records it,
	 * and only if it moves forward (`docs/architecture/evolution.md` §2).
	 */
	readonly present: (origin: string, registry: DeviceRegistry) => Effect.Effect<void, PersistedStorageError>

	/**
	 * The hub store's instance id and its backup-safe watermark now (T51), as
	 * the handshake and every `SubmitBatch` answer declare them (protocol
	 * version 4).
	 */
	readonly watermark: () => Effect.Effect<HubWatermarkNow, PersistedStorageError>

	/**
	 * Fetch a single event by ID from this store.
	 * Used by other stores to replicate events.
	 */
	readonly fetchEvent: (
		request: FetchEventRequest,
		caller?: Caller
	) => Effect.Effect<FetchEventResponse, EventNotFoundInRemoteError | PersistedStorageError>

	/**
	 * Fetch events matching filters with pagination.
	 * Used by mobile clients to replicate server-owned events.
	 * On a hub built with {@link HubOptions}, events the caller may not
	 * receive are left out of the page.
	 */
	readonly fetchByFilter: (
		request: FetchByFilterRequest,
		caller?: Caller
	) => Effect.Effect<FetchByFilterResult, PersistedStorageError>

	/** The hub's alias-map version: how many history rewrites its store holds (`AliasTable`, RW02). */
	readonly aliasVersion: Effect.Effect<number, PersistedStorageError>

	/**
	 * The hub's history rewrites after the first `after`, oldest first, each
	 * with its aliases (`FetchAliases`, protocol version 4). On a hub built
	 * with {@link HubOptions}, an alias whose event the caller may not receive
	 * (the event its id stands for now) is left out: whether that event exists
	 * is not theirs to learn.
	 */
	readonly fetchAliases: (
		request: { readonly after: number },
		caller?: Caller
	) => Effect.Effect<FetchAliasesResponse, PersistedStorageError>
}

/**
 * Context tag for the sync server service.
 */
export class SyncServer extends Context.Service<SyncServer, SyncServerService>()(
	"@causalog/SyncServer"
) {}

// ============================================================================
// Dependency Graph Utilities
// ============================================================================

/**
 * Build a dependency graph from a batch of chains.
 *
 * A chain A depends on chain B if any event in A has a backlink
 * that points to an event created by chain B.
 */
const buildDependencyGraph = (chains: readonly EventChainType[]): DependencyGraph => {
	const eventToChain = new Map<string, string>()
	const dependencies = new Map<string, Set<string>>()

	// First pass: map all events to their chains
	for (const chain of chains) {
		dependencies.set(chain.chainId, new Set())
		for (const event of chain.events) {
			eventToChain.set(event.id, chain.chainId)
		}
	}

	// Second pass: find cross-chain dependencies
	for (const chain of chains) {
		const internal = internalIds(chain)

		for (const event of chain.events) {
			for (const targetId of Object.values(event.backlinks)) {
				// Check if this backlink points to another chain in the batch
				if (internal.has(targetId)) continue
				const depChainId = eventToChain.get(targetId)
				if (depChainId === undefined || depChainId === chain.chainId) continue
				const chainDeps = dependencies.get(chain.chainId)
				// Every chain got a Set in the first pass above, keyed by the same chainId.
				if (chainDeps === undefined) continue
				chainDeps.add(depChainId)
			}
		}
	}

	return { eventToChain, dependencies }
}

/**
 * Topologically sort chains by their dependencies.
 *
 * Returns chains in an order such that if chain A depends on chain B,
 * chain B appears before chain A.
 *
 * Throws if a cycle is detected.
 */
const topologicalSort = (chains: readonly EventChainType[]): readonly EventChainType[] => {
	const graph = buildDependencyGraph(chains)
	const sorted: EventChainType[] = []
	const visited = new Set<string>()
	const visiting = new Set<string>()
	const chainMap = new Map(chains.map((c) => [c.chainId, c]))

	const visit = (chainId: string): void => {
		if (visited.has(chainId)) return
		if (visiting.has(chainId)) {
			throw new Error(`Cycle detected involving chain ${chainId}`)
		}

		visiting.add(chainId)

		for (const depId of graph.dependencies.get(chainId) ?? []) {
			visit(depId)
		}

		visiting.delete(chainId)
		visited.add(chainId)

		const chain = chainMap.get(chainId)
		if (chain) {
			sorted.push(chain)
		}
	}

	for (const chain of chains) {
		visit(chain.chainId)
	}

	return sorted
}

// ============================================================================
// Layer Implementation
// ============================================================================

/** The {@link PayloadNotCanonical} refusal of a pushed event, if it breaks the canonical-form rules. */
const canonicalRefusal = (event: Parameters<typeof checkCanonical>[0]): PayloadNotCanonical | undefined => {
	try {
		checkCanonical(event)
		return undefined
	} catch (e) {
		if (e instanceof PayloadNotCanonical) return e
		throw e
	}
}

/**
 * The most events the hub stores in one store transaction (SC01): the device's
 * `maxEventsPerBatch` default. The store holds its append lock for the whole
 * transaction, so a chain longer than this (a device sends its first chain
 * whole whatever its size) is stored in slices of this many, each whole or
 * not at all.
 */
const maxEventsPerTransaction = 500

/**
 * The event of `events` an {@link InvalidBacklinkTag} refusal names: the first
 * of that tag whose backlink `backlinkKey` points at `targetId`, as
 * `insertReplicatedEvents` reports the first event that fails.
 */
const refusedEventId = (
	events: ReadonlyArray<{ readonly id: string; readonly tag: string; readonly backlinks: unknown }>,
	refusal: InvalidBacklinkTag
): string =>
	events.find(
		(event) =>
			event.tag === refusal.eventTag &&
			(event.backlinks as Record<string, string>)[refusal.backlinkKey] === refusal.targetId
	)?.id ?? refusal.targetId

/** A stored event as served to a peer: its stored form, as the id was hashed from it. */
type ServedNode = EncodedEventNode

/**
 * Create the SyncServer service. Without `options` the hub admits by
 * structure only and serves every event to every caller.
 */
export const make = (options?: HubOptions | TrustedHubOptions) => Effect.gen(function* () {
	const backupSafeOption = options?.backupSafe
	// The hub's judgement of callers, when it has one (`Sync.hub`); a trusted hub has none.
	const judged: HubOptions | undefined = options !== undefined && "admit" in options ? options : undefined
	const eventStore = yield* EventStore
	const inbox = yield* SyncInbox
	const sequenced = yield* Sequenced
	const ledger = yield* DeviceLedger
	// The registry builds a device's recorded fingerprint is looked up in (rule 4).
	const known = knownBuilds(eventStore.registry, judged?.admit.published)
	const aliasTable = yield* AliasTable

	/**
	 * Of the events about to be served, which the caller may receive. With
	 * no options, all; with options and no caller, none (fail closed).
	 */
	const receivable = (
		caller: Caller | undefined,
		via: ReceiveVia,
		nodes: ReadonlyArray<ReadableNode>
	): Effect.Effect<ReadonlyArray<boolean>, PersistedStorageError> =>
		judged === undefined
			? Effect.succeed(nodes.map(() => true))
			: caller === undefined
				? Effect.succeed(nodes.map(() => false))
				: judged.receive(caller.actor, { via, nodes })

	/**
	 * The position the device `origin` is judged as of: the last the hub
	 * acknowledged to it, or, for a device it never acknowledged anything
	 * to, the hub's head now.
	 */
	const asOfFor = (record: DeviceRecord | undefined): Effect.Effect<Position, PersistedStorageError> =>
		// Sequence 0 is a record the hub acknowledged nothing to (a presented registry only).
		record !== undefined && record.sequence > 0
			? Effect.succeed(record.position)
			: Effect.map(sequenced.head.current, sequencePosition)

	/**
	 * Rule 4 (`docs/architecture/evolution.md` §2): an event of a tag the hub's
	 * registry deprecates is refused when the device's **recorded** registry
	 * knows the deprecation (`DeprecatedTagFromCurrentDevice`, an admission
	 * refusal), and accepted from a device whose recorded registry predates it.
	 */
	const admitDeprecated = (
		record: Result.Result<DeviceRecord | undefined, PersistedStorageError>,
		chain: EventChainType
	): Effect.Effect<void, AuthorizationError | SyncPersistenceError> => {
		const deprecated = chain.events.filter((event) => eventStore.registry.events[event.tag]?.deprecation !== undefined)
		if (deprecated.length === 0) return Effect.void
		if (Result.isFailure(record)) {
			return Effect.fail(
				new SyncPersistenceError({
					chainId: chain.chainId,
					message: `could not read the device's recorded registry: ${String(record.failure)}`,
					retryable: true,
				})
			)
		}
		const refused = deprecated.find((event) => knowsDeprecation(known, record.success, event.tag))
		return refused === undefined
			? Effect.void
			: Effect.fail(
					new AuthorizationError({
						reason: `DeprecatedTagFromCurrentDevice: ${refused.tag} ${refused.id} is deprecated, and the registry the hub recorded for this device (${record.success?.fingerprint}) knows it`,
						metadata: { refusal: "DeprecatedTagFromCurrentDevice", tag: refused.tag, eventId: refused.id },
					})
				)
	}

	/** A held event as a hub function sees it (id, tag, causal past); none when not held. */
	const readableNode = (id: string): Effect.Effect<Option.Option<ReadableNode>, PersistedStorageError> =>
		heldTag(id).pipe(
			Effect.flatMap(
				Option.match({
					onNone: () => Effect.succeed(Option.none<ReadableNode>()),
					onSome: (tag) =>
						eventStore
							.query(
								makeLineageEventFilter(eventStore.registry, tag as never, { lineage: {}, ids: [id as EventIdBrand] }),
								{ decode: false }
							)
							.pipe(
								Effect.flatMap(Stream.runHead),
								Effect.map(Option.map((node): ReadableNode => node)),
								Effect.mapError(
									(e) => new PersistedStorageError({ message: `reading ${id}: ${String(e)}`, cause: e })
								)
							),
				})
			)
		)

	/**
	 * Admission of one chain for `actor` as of `asOf`, before admission's own
	 * checks (SEC02): every backlink to an event the hub already holds must
	 * point inside the actor's standing as of `asOf`, or into the same
	 * submission (`submitted`, the batch's event ids). A chain that fails is
	 * refused (`AuthorizationError`); quarantine replaces the refusal with
	 * PR140.
	 */
	const admitChain = (
		admission: Admission<Actor.Value>,
		actor: Actor.Value,
		asOf: Position,
		submitted: ReadonlySet<string>,
		chain: EventChainType
	): Effect.Effect<void, AuthorizationError | SyncPersistenceError> =>
		Effect.gen(function* () {
			const externals = externalBacklinks(chain).filter((ext) => !submitted.has(ext.targetId))
			if (externals.length === 0) return
			const retryable = (e: PersistedStorageError) =>
				new SyncPersistenceError({
					chainId: chain.chainId,
					message: `could not judge the chain's standing: ${String(e)}`,
					retryable: true,
				})
			const standing = yield* admission.standing(actor, asOf).pipe(Effect.mapError(retryable))
			for (const ext of externals) {
				const node = yield* readableNode(ext.targetId).pipe(Effect.mapError(retryable))
				// A parent the hub does not hold is the structural check's to refuse.
				if (Option.isNone(node)) continue
				const inside = yield* standing.includes(node.value).pipe(Effect.mapError(retryable))
				if (!inside) {
					return yield* new AuthorizationError({
						reason: `backlink ${ext.backlinkKey} of ${ext.eventId} points outside the author's standing as of ${asOf}`,
					})
				}
			}
		})

	/**
	 * The tag of the event `id` as held, whether or not this registry reads it:
	 * an event of an unknown tag or a newer `rev` is held all the same, encoded
	 * (`docs/architecture/evolution.md` §2 rule 2), and sync passes it on.
	 */
	const heldTag = (id: string): Effect.Effect<Option.Option<string>, PersistedStorageError> =>
		eventStore.getById(id).pipe(
			Effect.map((event): Option.Option<string> => Option.some(event.tag)),
			Effect.catchTag("EventNotFoundError", () => Effect.succeed(Option.none<string>())),
			Effect.catchDefect((defect) =>
				defect instanceof StoredPayloadUndecodable ? Effect.succeed(Option.some(defect.tag)) : Effect.die(defect)
			)
		)

	/**
	 * Validate that all external backlinks exist in the event store. A read
	 * that fails is the hub's own transient failure (a retryable
	 * `SyncPersistenceError`), never evidence that the parent is missing.
	 */
	const validateExternalBacklinks = (
		chain: EventChainType
	): Effect.Effect<void, MissingParentError | SyncPersistenceError> =>
		Effect.gen(function* () {
			const externals = externalBacklinks(chain)

			for (const ext of externals) {
				const exists = yield* heldTag(ext.targetId).pipe(
					Effect.map(Option.isSome),
					Effect.catchTag("PersistedStorageError", (e) =>
						Effect.fail(
							new SyncPersistenceError({
								chainId: chain.chainId,
								message: `could not check backlink ${ext.backlinkKey} to ${ext.targetId}: ${String(e)}`,
								retryable: true,
							})
						)
					)
				)

				if (!exists) {
					return yield* Effect.fail(
						new MissingParentError({
							chainId: chain.chainId,
							eventId: EventIdSchema.make(ext.eventId),
							backlinkKey: ext.backlinkKey,
							missingParentId: EventIdSchema.make(ext.targetId),
						})
					)
				}
			}
		}).pipe(
			Effect.withSpan("sync_server.validate_external_backlinks", {
				attributes: {
					"chain.id": chain.chainId,
					"chain.external_backlink_count": externalBacklinks(chain).length,
				},
			})
		)

	/**
	 * Persist a chain to the event store.
	 *
	 * Preserves client wire-format IDs. Idempotent via `ON CONFLICT DO NOTHING`.
	 *
	 * **No longer recomputes ancestor closures here.** It used to, in about sixty
	 * lines that walked in-chain and external parents and folded their closures
	 * together — necessary back when a closure could be supplied over the wire
	 * and had to be distrusted. `insertReplicatedEvents` now derives it in the
	 * store, so this would be the same derivation written twice, in two places
	 * free to disagree.
	 *
	 * The chain goes to the store in one call (SC01): one transaction, one
	 * parent read, one multi-row insert. A chain is topologically sorted by
	 * contract, so each event's in-chain parents come before it and the store
	 * resolves them inside the batch, in order. An external parent the store
	 * cannot find refuses the chain and nothing of it is stored. A chain longer
	 * than {@link maxEventsPerTransaction} goes in slices of that many.
	 */
	const persistChain = (
		chain: EventChainType
	): Effect.Effect<ChainAdmitted, SyncPersistenceError | BacklinkTagMismatchError> =>
		Effect.gen(function* () {
			const now = yield* DateTime.now
			const events = chain.events

			const replicated = events.map((event) => ({
				id: event.id,
				tag: event.tag,
				payload: event.payload,
				backlinks: event.backlinks,
				occurredAt: event.occurredAt ?? now,
				persistedAt: now,
				...(event.rev === undefined ? {} : { rev: event.rev }),
			}))

			// One store transaction per slice of at most `maxEventsPerTransaction`
			// events (idempotent via ON CONFLICT DO NOTHING); a chain no longer
			// than that is stored whole or not at all.
			for (let start = 0; start < replicated.length; start += maxEventsPerTransaction) {
				const slice = replicated.slice(start, start + maxEventsPerTransaction)
				yield* inbox
					.insertReplicatedEvents(slice)
					.pipe(
						// `InvalidBacklinkTag` is a verdict, not a transient failure —
						// surfaced as its own final SyncError rather than folded into
						// the generic retryable one, so a permanently-wrong-tag event
						// is never retried forever (a verdict folded into a retryable
						// error is retried without end). `catchTags`
						// rather than `catchTag` + `mapError` so the mismatch verdict
						// isn't itself re-wrapped by a mapError running after it.
						Effect.catchTags({
							InvalidBacklinkTag: (e: InvalidBacklinkTag) =>
								Effect.fail(
									new BacklinkTagMismatchError({
										chainId: chain.chainId,
										eventId: EventIdSchema.make(refusedEventId(slice, e)),
										backlinkKey: e.backlinkKey,
										targetId: EventIdSchema.make(e.targetId),
										actualTag: e.actualTag,
										expectedTags: e.expectedTags,
									})
								),
							// The event itself is wrong (it breaks the canonical-form
							// rules, its content does not hash to its id, or its `rev`
							// says it must carry a "from-now" backlink it lacks): final,
							// never retried.
							BacklinkMissing: (e) =>
								Effect.fail(
									new SyncPersistenceError({
										chainId: chain.chainId,
										message: String(e),
										retryable: false,
									})
								),
							PayloadNotCanonical: (e) =>
								Effect.fail(
									new SyncPersistenceError({
										chainId: chain.chainId,
										message: String(e),
										retryable: false,
									})
								),
							ContentAddressMismatch: (e) =>
								Effect.fail(
									new SyncPersistenceError({
										chainId: chain.chainId,
										message: String(e),
										retryable: false,
									})
								),
							MissingCausalParent: (e) =>
								Effect.fail(
									new SyncPersistenceError({
										chainId: chain.chainId,
										message: String(e),
										retryable: true,
									})
								),
							PersistedStorageError: (e) =>
								Effect.fail(
									new SyncPersistenceError({
										chainId: chain.chainId,
										message: String(e),
										retryable: true,
									})
								),
						})
					)
			}

			// The head after the chain's events. Read after they are stored: when it
			// fails, the chain is a retryable failure, not a defect; sent again, its
			// events are held already and it is admitted.
			const sequence = yield* sequenced.head.current.pipe(
				Effect.mapError(
					(e) =>
						new SyncPersistenceError({
							chainId: chain.chainId,
							message: `stored, but the hub's head could not be read: ${String(e)}`,
							retryable: true,
						})
				)
			)

			return {
				chainId: chain.chainId,
				sequence,
				position: sequencePosition(sequence),
				persistedAt: now,
			} satisfies ChainAdmitted
		}).pipe(
			Effect.withSpan("sync_server.persist_chain", {
				attributes: {
					"chain.id": chain.chainId,
					"chain.event_count": chain.events.length,
				},
			})
		)

	/**
	 * Process a single chain.
	 */
	/**
	 * Admission's authorship checks (I05), per event, from the hub's registry: a
	 * tag of authoring class `"hub"` is refused (`AuthoringClassRefused`), and an
	 * actor backlink that is not the caller's principal of its kind
	 * (`AuthorMismatch`). A tag the hub does not know is left to the store,
	 * which refuses it.
	 */
	const authorshipRefusal = (
		chain: EventChainType,
		principals: Readonly<Record<string, string | undefined>>
	): AuthorMismatch | AuthoringClassRefused | undefined => {
		const registry = eventStore.registry
		for (const event of chain.events) {
			if (registry.events[event.tag] === undefined) continue
			if (authoringOf(registry, event.tag) !== "device")
				return new AuthoringClassRefused({ chainId: chain.chainId, eventId: event.id, tag: event.tag })
			for (const [key, principal] of actorPrincipalsOf(registry, event.tag)) {
				const target = event.backlinks[key]
				if (target === undefined || target === principals[principal]) continue
				return new AuthorMismatch({
					chainId: chain.chainId,
					eventId: event.id,
					tag: event.tag,
					backlinkKey: key,
					principal,
					targetId: target,
				})
			}
		}
		return undefined
	}

	const processChain = (chain: EventChainType, caller?: Caller): Effect.Effect<ChainAdmitted, ChainError> =>
		Effect.gen(function* () {

			// A resent chain is not refused: its events are content-addressed and
			// storing them is idempotent, so it runs through the same checks and is
			// admitted again (idempotency is the store's, not a list of chain ids).

			// 1. Validate internal structure
			const validation = validateInternal(chain)
			if (validation._tag === "Invalid") {
				return yield* Effect.fail(
					new ChainValidationError({
						chainId: chain.chainId,
						message: validation.reason,
						eventIndex: validation.eventIndex,
						eventId:
							validation.eventId === undefined ? undefined : EventIdSchema.make(validation.eventId),
						backlinkKey: validation.backlinkKey,
					})
				)
			}

			// 3a. Every event keeps the canonical-form rules (`docs/spec/event-id.md`
			// §6), checked before it is hashed: a string the hub's `jsonb` cannot
			// hold, or one not NFC, is refused here rather than at the insert.
			for (const [eventIndex, event] of chain.events.entries()) {
				const refusal = canonicalRefusal(event)
				if (refusal !== undefined) {
					return yield* Effect.fail(
						new ChainValidationError({
							chainId: chain.chainId,
							message: refusal.message,
							eventIndex,
							eventId: EventIdSchema.make(event.id),
						})
					)
				}
			}

			// 3. Every id must be the content address of what was sent. This is the
			// trust boundary: once stored, an event that does not re-hash to its id
			// fails every replica that pulls it, and nothing short of rewriting
			// history repairs it. A device once shipped twenty such events (hashed
			// over a sub-millisecond occurredAt the wire cannot carry) and they were
			// stored as-is, because nothing on this path checked.
			const forged = chain.events.findIndex(
				(event) =>
					hashEvent({
						tag: event.tag,
						payload: event.payload,
						occurredAt: event.occurredAt,
						backlinks: event.backlinks,
					}) !== event.id
			)
			const forgedEvent = forged >= 0 ? chain.events[forged] : undefined
			if (forgedEvent !== undefined) {
				const event = forgedEvent
				return yield* Effect.fail(
					new ChainValidationError({
						chainId: chain.chainId,
						message: `content address mismatch: ${event.tag} ${event.id} does not hash to its id`,
						eventIndex: forged,
						eventId: event.id,
					})
				)
			}

			// 3b. Admission's authorship checks (I05): each event's tag may be
			// authored by a device, and its actor backlinks name the caller. After
			// the hash check, so the ids they name are the content's.
			// Without a caller, no actor backlink names it: none is admitted.
			const refusal = authorshipRefusal(chain, caller?.actor.principals ?? {})
			if (refusal !== undefined) return yield* Effect.fail(refusal)

			// 4. Validate external backlinks
			yield* validateExternalBacklinks(chain)

			// 5. Persist and return ACK
			return yield* persistChain(chain)
		}).pipe(
			Effect.withSpan("sync_server.process_chain", {
				attributes: {
					"chain.id": chain.chainId,
					"chain.event_count": chain.events.length,
				},
			})
		)

	/**
	 * Process a batch of chains with dependency handling and authorization:
	 * in dependency order, answered in the request's order.
	 */
	const processBatch = (
		request: SubmitBatchRequest,
		caller?: Caller
	): Effect.Effect<ReadonlyArray<ChainOutcome>> =>
		Effect.gen(function* () {
			const { chains } = request

			if (chains.length === 0) {
				return []
			}

			const submitted = new Set(chains.flatMap((chain) => chain.events.map((event) => event.id)))

			// The device's record, read once for the batch: what it is judged as
			// of, and the registry the hub recorded for it.
			const record = yield* ledger.device(request.origin).pipe(
				Effect.map(Option.getOrUndefined),
				Effect.result
			)

			// What each chain is admitted by: rule 4 (deprecated tags, by the
			// recorded registry), then nothing beyond structure without options;
			// with options, the caller's standing as of the device's last
			// acknowledged position.
			const admitByOptions: (chain: EventChainType) => Effect.Effect<void, ChainError> =
				judged === undefined
					? () => Effect.void
					: caller === undefined
						? () =>
								Effect.fail(
									new AuthorizationError({ reason: "no authenticated actor: the hub admits nothing" })
								)
						: yield* (Result.isSuccess(record)
								? asOfFor(record.success)
								: Effect.fail(record.failure)
							).pipe(
								Effect.map(
									(asOf) => (chain: EventChainType) =>
										admitChain(judged.admit, caller.actor, asOf, submitted, chain)
								),
								Effect.catch((e) =>
									Effect.succeed((chain: EventChainType) =>
										Effect.fail(
											new SyncPersistenceError({
												chainId: chain.chainId,
												message: `could not read the device's acknowledged position: ${String(e)}`,
												retryable: true,
											})
										)
									)
								)
							)
			const admit = (chain: EventChainType): Effect.Effect<void, ChainError> =>
				Effect.andThen(admitDeprecated(record, chain), admitByOptions(chain))

			// A chain id names one chain of the batch: a later chain with the same
			// id is refused (its result could not be told from the first's).
			const firstIndex = new Map<string, number>()
			chains.forEach((chain, index) => {
				if (!firstIndex.has(chain.chainId)) firstIndex.set(chain.chainId, index)
			})
			const isRepeat = (chain: EventChainType, index: number) => firstIndex.get(chain.chainId) !== index
			const distinct = chains.filter((chain, index) => !isRepeat(chain, index))

			const byChain = new Map<string, Result.Result<ChainAdmitted, ChainError>>()

			// Sort chains by dependencies
			let sorted: readonly EventChainType[] | undefined
			try {
				sorted = topologicalSort(distinct)
			} catch (e) {
				// Cycle detected - every chain fails
				for (const chain of distinct) {
					byChain.set(
						chain.chainId,
						Result.fail(
							new ChainValidationError({
								chainId: chain.chainId,
								message: `Dependency cycle detected in batch: ${String(e)}`,
							})
						)
					)
				}
			}

			const persistedChainIds = new Set<string>()
			const failedChainIds = new Set<string>()
			const graph = buildDependencyGraph(distinct)

			for (const chain of sorted ?? []) {
				// Check if any dependency failed
				const deps = graph.dependencies.get(chain.chainId) ?? new Set()
				const failedDep = Array.from(deps).find((d) => failedChainIds.has(d))
				const missingDep = Array.from(deps).find(
					(d) => !persistedChainIds.has(d) && !failedChainIds.has(d)
				)

				if (failedDep) {
					// Dependency failed - this chain fails too
					byChain.set(
						chain.chainId,
						Result.fail(
							new PendingDependencyError({
								chainId: chain.chainId,
								dependsOnChainId: failedDep,
								retryAfterMs: 0, // Don't retry - dependency failed
							})
						)
					)
					failedChainIds.add(chain.chainId)
					continue
				}

				if (missingDep) {
					// Dependency not yet processed (shouldn't happen with topological sort)
					byChain.set(
						chain.chainId,
						Result.fail(
							new PendingDependencyError({
								chainId: chain.chainId,
								dependsOnChainId: missingDep,
								retryAfterMs: 1000,
							})
						)
					)
					continue
				}

				// Admit, then process the chain. A refusal fails this chain
				// only (and, below, the chains that depend on it).
				const result = yield* admit(chain).pipe(Effect.andThen(processChain(chain, caller)), Effect.result)

				byChain.set(chain.chainId, result)
				if (result._tag === "Success") {
					persistedChainIds.add(chain.chainId)
				} else {
					failedChainIds.add(chain.chainId)
				}
			}

			// The device has now been told of every admitted chain's position:
			// record the highest as its own (the ledger never moves it back). A
			// failure to record leaves the older position, which only judges
			// the device's next batch as of an earlier point; it does not undo
			// what was stored.
			const reached = [...byChain.values()].reduce<ChainAdmitted | undefined>(
				(highest, result) =>
					Result.isSuccess(result) && (highest === undefined || result.success.sequence > highest.sequence)
						? result.success
						: highest,
				undefined
			)
			if (reached !== undefined) {
				yield* ledger
					.acknowledge(request.origin, { sequence: reached.sequence, position: reached.position })
					.pipe(
						Effect.catch((e) =>
							Effect.logWarning(`[sync] could not record device ${request.origin}'s position: ${String(e)}`)
						)
					)
				// The sync is acknowledged: record the registry the device presented
				// when it moves forward, or see the recorded one again (EV02).
				const registry = Result.isSuccess(record) ? toRecord(known, record.success) : undefined
				if (registry !== undefined) {
					yield* ledger
						.record(request.origin, registry, Date.now())
						.pipe(
							Effect.catch((e) =>
								Effect.logWarning(`[sync] could not record device ${request.origin}'s registry: ${String(e)}`)
							)
						)
				}
			}

			// One outcome per chain, in the request's order.
			return chains.map(
				(chain, index): ChainOutcome => ({
					chain,
					result:
						(isRepeat(chain, index) ? undefined : byChain.get(chain.chainId)) ??
						Result.fail(
							new ChainValidationError({
								chainId: chain.chainId,
								message: `chain id ${chain.chainId} appears more than once in the batch`,
							})
						),
				})
			)
		}).pipe(
			Effect.withSpan("sync_server.process_batch", {
				attributes: {
					"batch.chain_count": request.chains.length,
					"batch.has_authz_metadata": request.authzMetadata !== undefined,
					"batch.pending_count": request.pendingEventCount ?? 0,
				},
			})
		)

	const holdsAll = (eventIds: ReadonlyArray<string>): Effect.Effect<boolean> =>
		Effect.forEach(eventIds, (id) =>
			eventStore.getById(id).pipe(
				Effect.as(true),
				Effect.catch(() => Effect.succeed(false))
			)
		).pipe(Effect.map((held) => held.every(Boolean)))

	/**
	 * Fetch a single event by ID from this store.
	 * Used by other stores to replicate events.
	 *
	 * Content-address audit — no path re-encodes a decoded stored payload:
	 * - append paths encode NEW current-shape payloads, then hash them;
	 * - replicate paths hash the payload exactly as received over the wire;
	 * - push paths (`getPendingChains` → `persistChain`) send raw stored payloads;
	 * - serve paths (`fetchEvent`, `fetchByFilter`) send the node's `encodedPayload`.
	 */
	const fetchEvent = (
		request: FetchEventRequest,
		caller?: Caller
	): Effect.Effect<FetchEventResponse, EventNotFoundInRemoteError | PersistedStorageError> =>
		Effect.gen(function* () {
			// Of any tag it holds, decodable here or not (evolution rule 2).
			const tag = yield* heldTag(request.eventId).pipe(
				Effect.flatMap(
					Option.match({
						onNone: () => Effect.fail(new EventNotFoundInRemoteError({ eventId: request.eventId })),
						onSome: Effect.succeed,
					})
				)
			)
			// The stored form, which a read event does not carry: the same event,
			// read by its tag and id without decoding.
			const node: ServedNode = yield* eventStore
				.query(
					makeLineageEventFilter(eventStore.registry, tag as never, {
						lineage: {},
						ids: [request.eventId],
					}),
					{ decode: false }
				)
				.pipe(
					Effect.flatMap(Stream.runHead),
					Effect.flatMap(
						Option.match({
							onNone: () => Effect.fail(new EventNotFoundInRemoteError({ eventId: request.eventId })),
							onSome: Effect.succeed,
						})
					)
				)

			// An event the caller may not read is answered as absent: whether it
			// exists is not theirs to learn.
			const readable = yield* receivable(caller, "FetchEvent", [node])
			if (readable[0] !== true) {
				return yield* new EventNotFoundInRemoteError({ eventId: request.eventId })
			}

			// Send the payload and backlinks exactly as stored: the id was hashed
			// from them. Re-encoding the decoded `payload` is not equivalent —
			// decoding may upcast a revised payload shape — nor is a read
			// event's `parents`, which carries read-time migrated backlinks. The
			// receiver's content-address check would reject either.
			return {
				id: toWireEventId(node.id),
				tag: node.tag,
				payload: node.encodedPayload,
				occurredAt: node.occurredAt,
				persistedAt: node.stored.persistedAt,
				backlinks: toWireBacklinks(node.parents as Record<string, EventIdBrand>),
				...(node.rev === undefined ? {} : { rev: node.rev }),
			} satisfies FetchEventResponse
		}).pipe(
			Effect.withSpan("sync_server.fetch_event", {
				attributes: {
					"event.id": request.eventId,
				},
			})
		)

	/**
	 * Fetch events matching filters with pagination.
	 */
	const fetchByFilter = (
		request: FetchByFilterRequest,
		caller?: Caller
	): Effect.Effect<FetchByFilterResult, PersistedStorageError> =>
		Effect.gen(function* () {
			// 1. Parse cursor: an encoded store position (the one `nextCursor`
			// returned). One that does not decode is refused here; one another
			// store instance issued is refused by the read.
			const from =
				request.cursor === undefined || request.cursor === ""
					? undefined
					: Option.map(decodePosition(request.cursor as Position), () => request.cursor as Position)
			if (from !== undefined && Option.isNone(from)) {
				return yield* new PersistedStorageError({
					message: `Invalid cursor: "${request.cursor}" is not a store position`,
				})
			}
			const bounds: QueryBounds = from === undefined ? {} : { from: from.value }

			// 2. Validate filters
			if (request.filters.length === 0) {
				return yield* new PersistedStorageError({
					message: "FetchByFilter requires at least one filter",
				})
			}

			const filterTags = request.filters.map((f) => f.eventTag)
			yield* Effect.logInfo(
				`[SyncServer] fetchByFilter: tags=[${filterTags.join(", ")}], limit=${request.limit}, cursor=${request.cursor ?? "none"}`
			)

			const filters = request.filters.map((f) => ({
				_tag: "LineageEventFilter" as const,
				eventTag: f.eventTag,
				payloadPredicate: f.payloadPredicate ?? true,
				lineage: f.tracesTo ?? {},
			}))

			// TS limitation, confirmed by removing the cast (TS2345, then TS2352 for
			// a direct `as`): `filters` is built at runtime from the wire request
			// (any registry, any tag, any JsonLogic predicate), but
			// `count`/`query` each infer their own `Reg`/`T` per call
			// from a statically-known filter array — there is no `Reg` this dynamic
			// construction can name. Same "registry generic narrowing requires
			// cast" family the store clients already carry (takes 2/3): "Types of
			// property 'payloadPredicate' are incompatible… Type '{}' is not
			// assignable to type 'TypedRulesLogic<any>'," and the two types don't
			// overlap enough for a direct `as` (TS2352), hence `as unknown as`.
			type AnyLineageFilters = ReadonlyArray<LineageEventFilter<SealedEventRegistry, string>>

			// 3. Count matching events
			const totalCount = yield* eventStore
				.count(Filter.or(...(filters as unknown as AnyLineageFilters)), bounds)
				.pipe(
					Effect.catch(
						(e) =>
							new PersistedStorageError({
								message: `count failed for tags=[${filterTags.join(", ")}]: ${String(e)}`,
								cause: e,
							})
					)
				)

			// 4. Stream matching events up to limit
			const stream = yield* eventStore
				.query(Filter.or(...(filters as unknown as AnyLineageFilters)), { ...bounds, decode: false })
				.pipe(
					Effect.catch(
						(e) =>
							new PersistedStorageError({
								message: `query failed for tags=[${filterTags.join(", ")}]: ${String(e)}`,
								cause: e,
							})
					)
				)

			const matched: ReadonlyArray<ServedNode> = yield* stream.pipe(
				Stream.take(request.limit),
				Stream.runCollect,
				Effect.map((chunk) => Array.from(chunk)),
				Effect.catch((e) =>
					Effect.fail(
						new PersistedStorageError({
							message: `Stream collection failed for tags=[${filterTags.join(", ")}]: ${String(e)}`,
							cause: e,
						})
					)
				)
			)

			// 5. Leave out what the caller may not receive. The cursor below still
			// follows `matched`, so a page thinned by `receive` doesn't end the
			// paging early. `totalCount` stays the unfiltered count: clients use
			// it only to notice change.
			const readable = yield* receivable(caller, "FetchByFilter", matched)
			const nodes = matched.filter((_, i) => readable[i] === true)

			// 6. Map to response format — payloads and backlinks go out exactly as
			// stored (see fetchEvent), never re-encoded from the decoded view.
			const events = nodes.map(
				(node) =>
					({
						id: toWireEventId(node.id),
						tag: node.tag,
						payload: node.encodedPayload,
						occurredAt: node.occurredAt,
						persistedAt: node.stored.persistedAt,
						backlinks: toWireBacklinks(node.parents as Record<string, EventIdBrand>),
						...(node.rev === undefined ? {} : { rev: node.rev }),
					}) satisfies FetchEventResponse
			)

			// The closure of the page, deduplicated and with the page subtracted:
			// a seed is replicated in its own right, so naming it as its own
			// ancestor would just make the caller subtract it again.
			const pageIds = new Set(events.map((event) => String(event.id)))
			const ancestorIds = new Set<string>()
			for (const node of nodes) {
				for (const id of node.ancestors) {
					if (!pageIds.has(String(id))) ancestorIds.add(String(id))
				}
			}

			const lastEvent = matched[matched.length - 1]
			const lastSeq = lastEvent === undefined ? undefined : sequenceOf(lastEvent)
			const nextCursor =
				matched.length >= request.limit && lastSeq ? sequencePosition(lastSeq) : undefined

			yield* Effect.logInfo(
				`[SyncServer] fetchByFilter: returning ${events.length}/${totalCount} events, nextCursor=${nextCursor ?? "none"}`
			)

			return {
				events,
				totalCount,
				nextCursor,
				ancestorIds: toWireEventIds(ancestorIds as Iterable<EventIdBrand>),
			}
		}).pipe(
			Effect.catchCause((cause) =>
				Effect.gen(function* () {
					yield* Effect.logError(`[SyncServer] fetchByFilter failed`, { cause })
					return yield* new PersistedStorageError({
						message: `fetchByFilter internal error: ${cause}`,
						cause,
					})
				})
			),
			Effect.withSpan("sync_server.fetch_by_filter", {
				attributes: {
					"filter.count": request.filters.length,
					"filter.tags": request.filters.map((f) => f.eventTag).join(","),
					"request.limit": request.limit,
				},
			})
		)

	const fetchAliases = (
		request: { readonly after: number },
		caller?: Caller
	): Effect.Effect<FetchAliasesResponse, PersistedStorageError> =>
		Effect.gen(function* () {
			const records = yield* aliasTable.rewrites()
			const rewrites: Array<FetchAliasesResponse["rewrites"][number]> = []
			for (const record of records.slice(Math.max(0, request.after))) {
				let pairs = yield* aliasTable.aliasesOf(record.id)
				if (judged !== undefined) {
					// Judged by the event each alias stands for now (a later rewrite may have replaced it).
					const nodes = yield* Effect.forEach(pairs, ([, newId]) =>
						aliasTable.resolve(newId).pipe(
							Effect.flatMap((later) => readableNode(Option.getOrElse(later, () => newId)))
						)
					)
					const held = nodes.flatMap((node) => (Option.isSome(node) ? [node.value] : []))
					const verdicts = yield* receivable(caller, "FetchAliases", held)
					const allowed = new Set(held.filter((_, i) => verdicts[i] === true))
					pairs = pairs.filter((_, i) => {
						const node = nodes[i]!
						return Option.isSome(node) && allowed.has(node.value)
					})
				}
				rewrites.push({
					id: record.id,
					transform: record.transform,
					appliedAt: record.appliedAt,
					aliases: pairs.map(([oldId, newId]) => [EventIdSchema.make(oldId), EventIdSchema.make(newId)] as const),
				})
			}
			return { version: records.length, rewrites }
		}).pipe(Effect.withSpan("sync_server.fetch_aliases", { attributes: { "request.after": request.after } }))

	const declareBackupSafe = backupSafeOption ?? backupSafeAtHead

	/** The store's instance (from a context's position) and the watermark, clamped to the head. */
	const watermark = (): Effect.Effect<HubWatermarkNow, PersistedStorageError> =>
		Effect.gen(function* () {
			const context = yield* eventStore.captureContext({})
			const storeInstance = Option.getOrUndefined(decodePosition(context.at))?.instance ?? ""
			const head = sequencePosition(yield* sequenced.head.current)
			const declared = yield* declareBackupSafe(head)
			const backupSafe =
				sequenceOfPosition(declared) > sequenceOfPosition(head) ? head : sequencePosition(sequenceOfPosition(declared))
			return { storeInstance, backupSafe }
		})

	return {
		processChain,
		processBatch,
		holdsAll,
		watermark,
		present: (origin, registry) => ledger.present(origin, registry),
		fetchEvent,
		fetchByFilter,
		aliasVersion: Effect.map(aliasTable.rewrites(), (records) => records.length),
		fetchAliases,
	} satisfies SyncServerService
})

/** The services a hub's {@link SyncServer} runs on: its store's, with the {@link DeviceLedger} and its {@link AliasTable}. */
export type HubStore = EventStore | Sequenced | SyncInbox | DeviceLedger | AliasTable

/**
 * The {@link SyncServer} of a hub judging its devices by `options` (what
 * `Sync.hub` builds the hub from).
 */
export const layer = <App = unknown>(options: HubOptions<App>): Layer.Layer<SyncServer, never, HubStore> =>
	Layer.effect(SyncServer, make(options as HubOptions))

/**
 * The {@link SyncServer} of a trusted hub (as {@link SyncServerLive}: it
 * admits by structure only and serves every event to every caller) that
 * declares its backup-safe watermark by `options.backupSafe` (T51).
 */
export const layerTrusted = (options: TrustedHubOptions): Layer.Layer<SyncServer, never, HubStore> =>
	Layer.effect(SyncServer, make(options))

/**
 * The {@link SyncServer} of a hub that admits by structure only and serves
 * every event to every caller: a trusted hub, or a test's. It still records
 * each device's acknowledged position. Its backup-safe watermark is the head
 * ({@link backupSafeAtHead}).
 */
export const SyncServerLive: Layer.Layer<SyncServer, never, HubStore> = Layer.effect(SyncServer, make())
