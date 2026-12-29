/**
 * SyncServer Module
 *
 * Server-side service for receiving, validating, and persisting event chains.
 * Handles external backlink validation, cross-chain dependencies, and idempotency.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import {
	EventNotFound,
	EventStore,
	Model,
	BacklinkTagInvalid,
	PathAgreementViolated,
	StorageBusy,
	StorageRejected,
	StorageUnreachable,
	Unauthenticated,
	type StorageFailure,
} from "causalog"
import type { Actor } from "causalog"
import {
	actorPrincipalsOf,
	authoringOf,
	checkCanonical,
	pathAgreementViolations,
	writeRelationOf,
	decodePosition,
	isStorageFailure,
	LEDGER_ORIGIN_POSITION,
	sequenceOf,
	toWireBacklinks,
	toWireEventId,
	toWireEventIds,
} from "causalog/internal"
import {
	ContentAddressMismatched,
	PayloadNotCanonical,
	Sequenced,
	StoredPayloadUndecodable,
	makeLineageEventFilter,
	sequencePosition,
} from "causalog/store"
import { AliasTable, EventIdSchema, hashEvent, storageFailureOf } from "causalog/store/authoring"
import { Context, DateTime, Duration, Effect, Option, Result, Layer, Stream } from "effect"

import { internalIds, validateInternal } from "../protocol/WireChain.js"

import {
	admitted,
	answered,
	CLOCK_AHEAD,
	chainOverBudget,
	defaultBudgets,
	judge,
	parentQuarantined,
	quarantined,
	refused,
} from "./Admission.js"
import { releaseDue } from "./Quarantine.js"
import { knownBuilds, knowsDeprecation, toRecord } from "./Skew.js"
import type {
	Admission,
	Check,
	Relation,
	CheckContext,
	OverBudget,
	ReadableNode,
	Refusal,
	Standing,
	SubmittedEvent,
	Verdict,
} from "./Admission.js"
import type { BackupSafe } from "./BackupSafe.js"
import type { Receive, ReceiveVia } from "./Receive.js"

import type { EventId } from "causalog"
import type { PathAgreementNode } from "causalog/internal"
import type { EventChain as EventChainType } from "causalog/sync-ports"
import type { LineageEventFilter, Position, PositionFromAnotherInstance, QueryBounds } from "causalog/store"
import type { Registry } from "causalog"
import type { EncodedEventNode } from "causalog/store/authoring"
import type { FetchByFilterRequest, FetchEventRequest, SubmitBatchRequest } from "../protocol/SyncProtocol.js"
import { clampFetchLimit } from "../protocol/SyncProtocol.js"
import {
	AuthoringClassRefused,
	AuthorMismatched,
	type ChainBudgets,
	type ChainError,
	ChainMalformed,
	ChainRefused,
	DependencyPending,
	DependencyRefused,
	DeprecatedEventSubmitted,
	DeviceLedger,
	type DeviceRecord,
	type DeviceRegistry,
	type EventVerdict,
	type FetchAliasesResponse,
	type FetchByFilterResult,
	type FetchEventResponse,
	type FetchEventResponse as StoredEventResponse,
	FetchFilterMissing,
	ParentUnavailable,
	QuarantineStore,
	type SyncError,
	SyncInbox,
} from "causalog/sync-ports"

// ============================================================================
// The hub's options (SEC04)
// ============================================================================

/**
 * What a hub judges its devices by (`Sync.layerHub`): `admit`, the application's
 * write relations and standing, judged as of the device's last acknowledged
 * position, and `receive`, what a device may receive. Both take the caller's
 * `Actor` as the authentication middleware provides it, with the
 * application's type `App` as its `app`.
 *
 * @since 0.1.0
 * @experimental
 */
export interface HubOptions<App = unknown> {
	readonly admit: Admission<Actor.Value<App>>
	readonly receive: Receive<Actor.Value<App>>
	/**
	 * The hub's backup-safe watermark (`docs/architecture/operations.md`
	 * §1): given the hub store's head, a position at or below it that every
	 * backup of the store holds (at least the point-in-time-recovery window
	 * behind the head). Devices delete synced events only below it. Required:
	 * no production hub gets a silent default; `BackupSafe.behind({ events })`
	 * is the head minus a window of sequence numbers, `BackupSafe.atHead` the
	 * head itself (a hub with no backups to restore, as in tests).
	 */
	readonly backupSafe: BackupSafe
	/**
	 * How far ahead of the hub's clock an event's claimed time (`occurredAt`)
	 * may be before admission quarantines it (`ClockAhead`,
	 * `docs/architecture/threat-model.md` §5); `false` turns the check off.
	 * Default 5 minutes. A quarantined event is released into the log once the
	 * hub's clock passes its claimed time ({@link ClockAheadOption}).
	 */
	readonly clockAhead?: ClockAheadOption
}

/**
 * The `clockAhead` option of a hub: the window an event's claimed time may run
 * ahead of the hub's clock (default 5 minutes), or `false` for none. Never a
 * refusal: `occurredAt` is in the id, so a refused event could never be sent
 * again with a corrected time. Held `ClockAhead` events are released (as
 * `Quarantine.accept` does) at the start of each `SubmitBatch` once the hub's
 * clock has passed their claimed time, or by `Quarantine.releaseDue` from a
 * fiber of the host's.
 *
 * @since 0.1.0
 * @experimental
 */
export type ClockAheadOption = Duration.Input | false

/**
 * DR-23's window: 5 minutes.
 *
 * @since 0.1.0
 * @experimental
 */
export const DEFAULT_CLOCK_AHEAD: Duration.Duration = Duration.minutes(5)

/**
 * The flag an admitted event's verdict carries when its claimed time is older
 * than the device's last acknowledged sync (`docs/architecture/threat-model.md`
 * §5): admitted all the same (devices are offline for days), shown in the
 * device's `syncProgress`.
 *
 * @since 0.1.0
 * @experimental
 */
export const OLDER_THAN_LAST_SYNC = "older than last sync"

/** The sequence a hub position names (0 when it does not decode). */
const sequenceOfPosition = (position: Position): number => {
	const envelope = decodePosition(position)
	return Option.isSome(envelope) ? envelope.value.seq : 0
}

/**
 * A trusted hub's options (`Sync.layerHubTrusted`): it judges no caller, and
 * declares its backup-safe watermark by `backupSafe`.
 *
 * @since 0.1.0
 * @experimental
 */
export interface TrustedHubOptions {
	readonly backupSafe: BackupSafe
	/** As {@link HubOptions}' `clockAhead`: default 5 minutes, `false` for none. */
	readonly clockAhead?: ClockAheadOption
}

/**
 * The hub's identity and backup-safe watermark: the hub store's
 * instance id (a restore changes it) and the watermark, an instance-less
 * position of that store at or below its head.
 *
 * @since 0.1.0
 * @experimental
 */
export interface HubWatermarkNow {
	readonly storeInstance: string
	readonly backupSafe: Position
}

/**
 * Who is calling: the `Actor` the RPC's authentication middleware provided.
 *
 * @since 0.1.0
 * @experimental
 */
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
 * A chain the hub judged per event and settled: its admitted events
 * stored (or already held: storing is idempotent per event), its quarantined
 * ones held in the quarantine, its refused ones neither.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ChainAdmitted {
	readonly chainId: string
	/** The hub store's head after the chain's events, as a number (`Sequenced`). */
	readonly sequence: number
	/** The same head as a store position: the hub commit token's, when an event was admitted. */
	readonly position: Position
	readonly persistedAt: DateTime.Utc
	/** One verdict per event, in the chain's order. */
	readonly verdicts: ReadonlyArray<EventVerdict>
	/** The first refusal's error, when an event was refused. */
	readonly refusal?: ChainError | undefined
}

/**
 * One chain of a batch with what the hub did with it.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ChainOutcome {
	readonly chain: EventChainType
	readonly result: Result.Result<ChainAdmitted, ChainError>
}

/**
 * Server-side sync service interface.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SyncServerService {
	/**
	 * Process one chain: validates it, admits its authors (each event's tag of
	 * authoring class `"device"`, each actor backlink the caller's) and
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
	 * The first of admission's budgets (DR-22) the submission is over,
	 * if any, before any of its events is judged: events a chain, depth
	 * inside a chain, then events waiting on a missing parent (`Admission`'s
	 * `Budgets`; the hub's, or DR-22's defaults). The RPC refuses such a
	 * submission whole with `BatchTooLarge` naming the budget. A read
	 * that fails counts the parent as held: the event's own judgement reads it
	 * again.
	 */
	readonly overBudget: (request: SubmitBatchRequest) => Effect.Effect<OverBudget | undefined>

	/**
	 * The chain budgets {@link overBudget} holds a submission to (`Admission`'s
	 * `chainEvents` and `chainDepth`; the hub's, or DR-22's defaults): what
	 * `Handshake` announces from version 9 (#350), so devices split by them.
	 */
	readonly chainBudgets: ChainBudgets

	/**
	 * Whether the hub holds every one of these events. `false` when it cannot
	 * tell (a read failed).
	 */
	readonly holdsAll: (eventIds: ReadonlyArray<string>) => Effect.Effect<boolean>

	/**
	 * Keeps the registry a device presented in its handshake. Nothing
	 * judges the device by it until its next acknowledged sync records it,
	 * and only if it moves forward (`docs/architecture/evolution.md` §2).
	 */
	readonly present: (origin: string, registry: DeviceRegistry) => Effect.Effect<void, StorageFailure>

	/**
	 * The hub store's instance id and its backup-safe watermark now, as
	 * the handshake and every `SubmitBatch` answer declare them (protocol
	 * version 4).
	 */
	readonly watermark: () => Effect.Effect<HubWatermarkNow, StorageFailure>

	/**
	 * Fetch a single event by ID from this store.
	 * Used by other stores to replicate events.
	 */
	readonly fetchEvent: (
		request: FetchEventRequest,
		caller?: Caller
	) => Effect.Effect<FetchEventResponse, EventNotFound | StorageUnreachable | StorageBusy>

	/**
	 * Fetch events matching filters with pagination.
	 * Used by mobile clients to replicate server-owned events.
	 * On a hub built with {@link HubOptions}, events the caller may not
	 * receive are left out of the page. With no filter it fails with
	 * `FetchFilterMissing`: the hub serves no "everything" page.
	 */
	readonly fetchByFilter: (
		request: FetchByFilterRequest,
		caller?: Caller
	) => Effect.Effect<
		FetchByFilterResult,
		StorageUnreachable | StorageBusy | PositionFromAnotherInstance | FetchFilterMissing
	>

	/** The hub's alias-map version: how many history rewrites its store holds (`AliasTable`). */
	readonly aliasVersion: Effect.Effect<number, StorageFailure>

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
	) => Effect.Effect<FetchAliasesResponse, StorageUnreachable | StorageBusy>
}

/**
 * Context tag for the sync server service.
 *
 * @since 0.1.0
 * @experimental
 */
export class SyncServer extends Context.Service<SyncServer, SyncServerService>()(
	"causalog/SyncServer"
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

/**
 * The quarantine reason of an event with a backlink outside the author's
 * standing (row 19): its prefix marks it as answered to the device as
 * {@link ParentUnavailable}, as a resend of it and its followers are.
 */
const outsideStandingReason = (backlinkKey: string, eventId: string, targetId: string, asOf: Position): string =>
	`ParentUnavailable: backlink ${backlinkKey} of ${eventId} names ${targetId}, outside the author's standing as of ${asOf}`

/** The backlink and parent a quarantine reason of {@link outsideStandingReason} names. */
const outsideStanding = (reason: string): { readonly backlinkKey: string; readonly targetId: string } | undefined => {
	const match = /^ParentUnavailable: backlink (\S+) of \S+ names (\S+),/.exec(reason)
	return match === null ? undefined : { backlinkKey: match[1]!, targetId: match[2]! }
}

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
 * The most events the hub stores in one store transaction: the device's
 * `maxEventsPerBatch` default. The store holds its append lock for the whole
 * transaction, so a chain longer than this (a device sends its first chain
 * whole whatever its size) is stored in slices of this many, each whole or
 * not at all.
 */
const maxEventsPerTransaction = 500

/**
 * The tags a read of decoded events fails with beyond storage, when an event
 * stored before an added backlink cannot be migrated (`BacklinkMigrationFailure`
 * less the storage failures).
 */
const migrationFailureTags = [
	"BacklinkMigrationThrew",
	"BacklinkMigrationAnswerRejected",
	"StoredPayloadUndecodable",
	"StoredTagUndeclared",
	"BacklinkMissing",
	"CausalParentMissing",
] as const

/**
 * The event of `events` an {@link BacklinkTagInvalid} refusal names: the first
 * of that tag whose backlink `backlinkKey` points at `targetId`, as
 * `insertReplicatedEvents` reports the first event that fails.
 */
const refusedEventId = (
	events: ReadonlyArray<{ readonly id: string; readonly tag: string; readonly backlinks: unknown }>,
	refusal: BacklinkTagInvalid
): string =>
	events.find(
		(event) =>
			event.tag === refusal.eventTag &&
			(event.backlinks as Record<string, string>)[refusal.backlinkKey] === refusal.targetId
	)?.id ?? refusal.targetId

/** An event's verdict as the wire carries it (`EventVerdict`). */
const eventVerdict = (eventId: string, judged: Verdict, flag?: string): EventVerdict => {
	const verdict = answered(judged)
	return {
		eventId: EventIdSchema.make(eventId),
		verdict: verdict._tag === "Admitted" ? "admitted" : verdict._tag === "Quarantined" ? "quarantined" : "refused",
		...(verdict._tag === "Admitted" ? {} : { reason: verdict.reason }),
		...(verdict._tag === "Admitted" && flag !== undefined ? { flag } : {}),
	}
}

/** The chain error a refusal answers with: the check's own, else `ChainRefused` naming the event and the check's reason. */
const refusalError = (chain: EventChainType, verdict: Refusal, eventIndex: number): ChainError =>
	verdict.error ??
	new ChainRefused({
		chainId: chain.chainId,
		eventId: EventIdSchema.make(chain.events[eventIndex]?.id ?? ""),
		reason:
			verdict.follows === undefined ? verdict.reason : `parent ${verdict.follows} was refused (${verdict.reason})`,
	})

/**
 * A storage failure as the hub answers a chain with it: the tag alone, never
 * the store's text or the driver's error (logged here). `StorageUnreachable`
 * and `StorageBusy` are sent again; a `StorageRejected` is final, and logged
 * as an error.
 */
const storageAnswer = (failure: StorageFailure, doing: string): Effect.Effect<never, StorageFailure> => {
	switch (failure._tag) {
		case "StorageUnreachable":
			return Effect.logWarning(`[SyncServer] the store was unreachable ${doing}`, { failure }).pipe(
				Effect.andThen(Effect.fail(new StorageUnreachable({ message: "The hub's store is unreachable." })))
			)
		case "StorageBusy":
			return Effect.logWarning(`[SyncServer] the store was busy ${doing}`, { failure }).pipe(
				Effect.andThen(Effect.fail(new StorageBusy({ message: "The hub's store is busy." })))
			)
		case "StorageRejected":
			return Effect.logError(`[SyncServer] the store refused a statement ${doing}`, { failure }).pipe(
				Effect.andThen(Effect.fail(new StorageRejected({ message: "The hub's store refused the chain." })))
			)
	}
}

/** An event of the submission as the path-agreement check reads it. */
interface SubmittedNode {
	readonly tag: string
	readonly backlinks: { readonly [key: string]: string }
}

/** The path-agreement check's view of an event: its backlinks and causal past, no materialised paths. */
type AgreementNode = PathAgreementNode

/** The events of a submission's chains, by id. */
const submittedNodes = (chains: ReadonlyArray<EventChainType>): ReadonlyMap<string, SubmittedNode> =>
	new Map(chains.flatMap((chain) => chain.events.map((event) => [event.id, event] as const)))

/** A stored event as served to a peer: its stored form, as the id was hashed from it. */
type ServedNode = EncodedEventNode

/**
 * Create the SyncServer service. With {@link HubOptions} the hub judges its
 * callers by them; with {@link TrustedHubOptions} it admits by structure only
 * and serves every event to every caller. Either way it declares its
 * backup-safe watermark by `options.backupSafe`.
 *
 * **Example** (A trusted SyncServer for tests)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { BackupSafe, SyncServer } from "@causalog/sync/hub"
 *
 * export const server = Layer.effect(SyncServer.SyncServer, SyncServer.make({ backupSafe: BackupSafe.atHead }))
 * // Layer<SyncServer, never, HubStore>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const make = (options: HubOptions | TrustedHubOptions) => Effect.gen(function* () {
	// The hub's judgement of callers, when it has one (`Sync.layerHub`); a trusted hub has none.
	const judged: HubOptions | undefined = "admit" in options ? options : undefined
	const eventStore = yield* EventStore
	const inbox = yield* SyncInbox
	const sequenced = yield* Sequenced
	const ledger = yield* DeviceLedger
	const quarantine = yield* QuarantineStore
	// The registry builds a device's recorded fingerprint is looked up in (rule 4).
	const known = knownBuilds(eventStore.registry, judged?.admit.published)
	const aliasTable = yield* AliasTable
	// The `ClockAhead` window, in milliseconds; none when the check is off.
	const clockAheadMillis =
		options.clockAhead === false
			? undefined
			: Duration.toMillis(Duration.fromInputUnsafe(options.clockAhead ?? DEFAULT_CLOCK_AHEAD))

	/**
	 * Of the events about to be served, which the caller may receive. On a
	 * trusted hub, all; on a judging hub with no caller, none (fail closed).
	 */
	const receivable = (
		caller: Caller | undefined,
		via: ReceiveVia,
		nodes: ReadonlyArray<ReadableNode>
	): Effect.Effect<ReadonlyArray<boolean>, StorageFailure> =>
		judged === undefined
			? Effect.succeed(nodes.map(() => true))
			: caller === undefined
				? Effect.succeed(nodes.map(() => false))
				: judged.receive(caller.actor, { via, nodes })

	/**
	 * Of `ids`, the ones the hub holds and the caller may receive, in order.
	 * What `FetchByFilter` lists as a page's ancestors.
	 */
	const readableIds = (
		caller: Caller | undefined,
		ids: ReadonlyArray<string>
	): Effect.Effect<ReadonlySet<string>, StorageFailure> =>
		Effect.gen(function* () {
			const held = (yield* Effect.forEach(ids, readableNode, { concurrency: 10 })).flatMap(Option.toArray)
			const readable = yield* receivable(caller, "FetchByFilter", held)
			return new Set(held.filter((_, i) => readable[i] === true).map((node) => String(node.id)))
		})

	/**
	 * The position the device `origin` is judged as of: the last the hub
	 * acknowledged to it, or, for a device it never acknowledged anything
	 * to, the hub's head now.
	 */
	const asOfFor = (record: DeviceRecord | undefined): Effect.Effect<Position, StorageFailure> =>
		// Sequence 0 is a record the hub acknowledged nothing to (a presented registry only).
		record !== undefined && record.sequence > 0
			? Effect.succeed(record.position)
			: Effect.map(sequenced.head.current, sequencePosition)

	/**
	 * Rule 4 (`docs/architecture/evolution.md` §2): an event of a tag the hub's
	 * registry deprecates is refused when the device's **recorded** registry
	 * knows the deprecation (`DeprecatedEventSubmitted`, an admission
	 * refusal of the whole chain, before its events are judged), and accepted
	 * from a device whose recorded registry predates it.
	 */
	const admitDeprecated = (
		record: Result.Result<DeviceRecord | undefined, StorageFailure>,
		chain: EventChainType
	): Effect.Effect<void, DeprecatedEventSubmitted | StorageFailure> => {
		const deprecated = chain.events.filter((event) => eventStore.registry.events[event.tag]?.deprecation !== undefined)
		if (deprecated.length === 0) return Effect.void
		if (Result.isFailure(record)) return storageAnswer(record.failure, "reading the device's recorded registry")
		const refusedEvent = deprecated.find((event) => knowsDeprecation(known, record.success, event.tag))
		return refusedEvent === undefined
			? Effect.void
			: Effect.fail(
					new DeprecatedEventSubmitted({
						chainId: chain.chainId,
						eventId: EventIdSchema.make(refusedEvent.id),
						tag: refusedEvent.tag,
					})
				)
	}

	/** A held event as stored (its parents and causal past included); none when not held. */
	const storedNode = (id: string): Effect.Effect<Option.Option<EncodedEventNode>, StorageFailure> =>
		heldTag(id).pipe(
			Effect.flatMap(
				Option.match({
					onNone: () => Effect.succeed(Option.none<EncodedEventNode>()),
					onSome: (tag) =>
						Stream.runHead(
							eventStore.queryEncoded(
								makeLineageEventFilter(eventStore.registry, tag as never, { lineage: {}, ids: [id as EventId] })
							)
						).pipe(
							Effect.map(Option.map((node): EncodedEventNode => node)),
							Effect.mapError(
								(e) => storageFailureOf(e, `reading ${id}: ${String(e)}`)
							)
						),
				})
			)
		)

	/** A held event as a hub function sees it (id, tag, causal past); none when not held. */
	const readableNode = (id: string): Effect.Effect<Option.Option<ReadableNode>, StorageFailure> =>
		Effect.map(
			storedNode(id),
			Option.map((node): ReadableNode => ({ id: node.id, tag: node.tag, ancestors: node.ancestors }))
		)

	/** A read of `id` that a read-time backlink migration refused: the store's refusal, as main answered it. */
	const heldButUnmigrated = (
		id: string,
		failure: { readonly _tag: string; readonly message: string }
	): Effect.Effect<never, StorageFailure> =>
		storageAnswer(new StorageRejected({ message: `${failure._tag}: ${failure.message}` }), `reading ${id}`)

	/**
	 * The tag of the event `id` as held, whether or not this registry reads it:
	 * an event of an unknown tag or a newer `rev` is held all the same, encoded
	 * (`docs/architecture/evolution.md` §2 rule 2), and sync passes it on.
	 */
	const heldTag = (id: string): Effect.Effect<Option.Option<string>, StorageFailure> =>
		eventStore.findById(id).pipe(
			Effect.map(Option.map((event) => event.tag)),
			// The event itself does not decode here: held all the same, of its stored tag.
			Effect.catchTag("StoredPayloadUndecodable", (failure) =>
				failure.eventId === id ? Effect.succeed(Option.some(failure.tag)) : heldButUnmigrated(id, failure)
			),
			// An event stored before an added backlink whose migration fails: the
			// store refuses the read, so admission refuses that chain alone and the
			// rest of the batch goes on (B-2); `fetchEvent` answers it as a fault of
			// the hub.
			Effect.catchTag(
				["BacklinkMigrationThrew", "BacklinkMigrationAnswerRejected", "StoredTagUndeclared", "BacklinkMissing", "CausalParentMissing"],
				(failure) => heldButUnmigrated(id, failure)
			),
			// The stores' reads die with `StoredPayloadUndecodable` for a row this build
			// cannot decode. Of the event itself: held, of its stored tag. Of an ancestor
			// its migration reads: the event's read is refused, as above; the ancestor's
			// tag is not the event's.
			Effect.catchDefect((defect) =>
				!(defect instanceof StoredPayloadUndecodable)
					? Effect.die(defect)
					: defect.eventId === id
						? Effect.succeed(Option.some(defect.tag))
						: heldButUnmigrated(id, defect)
			)
		)

	/** Where the hub holds the event `id`: in its log, in its quarantine, or not at all. */
	const whereHeld = (id: string): Effect.Effect<"log" | "quarantine" | "none", StorageFailure> =>
		heldTag(id).pipe(
			Effect.flatMap((tag) =>
				Option.isSome(tag)
					? Effect.succeed("log" as const)
					: Effect.map(quarantine.get(id), (held) => (Option.isSome(held) ? ("quarantine" as const) : ("none" as const)))
			)
		)

	/** A refusal by one of the hub's own checks: its reason is the chain error's tag. */
	const refusedWith = (error: ChainError): Verdict => refused(error._tag, error)

	// The hub's own checks (`Admission`'s module comment), run before the
	// application's, in this order.

	/**
	 * Every event keeps the canonical-form rules (`docs/spec/event-id.md` §6),
	 * checked before it is hashed: a string the hub's `jsonb` cannot hold, or
	 * one not NFC, is refused here rather than at the insert.
	 */
	const canonicalForm: Check<unknown> = (event) =>
		Effect.sync(() => {
			const refusal = canonicalRefusal(event)
			return refusal === undefined
				? undefined
				: refusedWith(refusal)
		})

	/**
	 * Every id must be the content address of what was sent. This is the trust
	 * boundary: once stored, an event that does not re-hash to its id fails
	 * every replica that pulls it, and nothing short of rewriting history
	 * repairs it. A device once shipped twenty such events (hashed over a
	 * sub-millisecond occurredAt the wire cannot carry) and they were stored
	 * as-is, because nothing on this path checked.
	 */
	const contentAddress: Check<unknown> = (event) =>
		Effect.sync(() => {
			const computed = hashEvent({
				tag: event.tag,
				payload: event.payload,
				occurredAt: event.occurredAt,
				backlinks: event.backlinks,
			})
			return computed === event.id
				? undefined
				: refusedWith(new ContentAddressMismatched({ requested: event.id, computed }))
		})

	/**
	 * An event the hub holds already keeps its verdict: in the log, admitted
	 * again (storing is idempotent); in the quarantine, quarantined again for
	 * its first reason. A resent chain is not refused: its events are
	 * content-addressed (idempotency is the store's, not a list of chain ids).
	 */
	const alreadyHeld: Check<unknown> = (event) =>
		heldTag(event.id).pipe(
			Effect.flatMap((tag) =>
				Option.isSome(tag)
					? Effect.succeed<Verdict | undefined>(admitted)
					: Effect.map(quarantine.get(event.id), (held): Verdict | undefined => {
							if (Option.isNone(held)) return undefined
							// Held for a backlink outside the standing: answered as at first (row 19).
							const outside = outsideStanding(held.value.reason)
							return outside === undefined
								? quarantined(held.value.reason)
								: {
										_tag: "Quarantined",
										reason: held.value.reason,
										answer: parentUnavailable(event, outside.backlinkKey, outside.targetId),
									}
						})
			)
		)

	/** The refusal of an event whose backlink `backlinkKey` names an event it cannot have as a parent (row 19). */
	const parentUnavailable = (event: SubmittedEvent, backlinkKey: string, targetId: string): Refusal => ({
		_tag: "Refused",
		reason: "ParentUnavailable",
		error: new ParentUnavailable({
			chainId: event.chainId,
			eventId: EventIdSchema.make(event.id),
			backlinkKey,
			parentId: EventIdSchema.make(targetId),
		}),
	})

	/**
	 * Every parent outside the chain is held. One in the quarantine makes the
	 * event follow it (quarantined), so a quarantined event never blocks its
	 * device's later events; one the hub does not hold refuses it
	 * (`ParentUnavailable`, row 19). A parent quarantined for a backlink
	 * outside the standing is answered as a missing one. A read that fails is
	 * the hub's own transient failure, never evidence that the parent is
	 * missing.
	 */
	const parentsHeld =
		(internal: ReadonlySet<string>): Check<unknown> =>
		(event) =>
			Effect.gen(function* () {
				for (const [backlinkKey, targetId] of Object.entries(event.backlinks)) {
					if (internal.has(targetId)) continue
					const where = yield* whereHeld(targetId)
					if (where === "quarantine") {
						const held = yield* quarantine.get(targetId)
						// A parent the clock alone holds is not followed (`clockHold` holds the event after its checks).
						if (Option.isSome(held) && held.value.reason === CLOCK_AHEAD) continue
						const masked = Option.isSome(held) && outsideStanding(held.value.reason) !== undefined
						return masked
							? {
									_tag: "Quarantined",
									reason: parentQuarantined(targetId),
									answer: parentUnavailable(event, backlinkKey, targetId),
								}
							: quarantined(parentQuarantined(targetId))
					}
					if (where === "none") return parentUnavailable(event, backlinkKey, targetId)
				}
				return undefined
			})

	/**
	 * Every path agreement of the event's tag (`agree`, from the hub's
	 * registry) holds, from the backlink paths alone, as a local append checks
	 * them: a parent is read from the submission, else from the store. One
	 * that does not refuses the event (`PathAgreementViolated`).
	 */
	const pathAgreements =
		(submission: ReadonlyMap<string, SubmittedNode>): Check<unknown> =>
		(event) =>
			Effect.gen(function* () {
				const registry = eventStore.registry
				if (registry.events[event.tag] === undefined) return undefined
				const nodes = new Map<string, AgreementNode>()
				const nodeOf = (id: string): Effect.Effect<AgreementNode, StorageFailure> =>
					Effect.gen(function* () {
						const known = nodes.get(id)
						if (known !== undefined) return known
						const sent = submission.get(id)
						let node: AgreementNode
						if (sent !== undefined) {
							const ancestors = new Set<string>()
							for (const parent of Object.values(sent.backlinks)) {
								ancestors.add(parent)
								const parentNode = yield* Effect.option(nodeOf(parent))
								if (Option.isSome(parentNode)) for (const a of parentNode.value.ancestorClosure) ancestors.add(a)
							}
							node = { id, tag: sent.tag, backlinks: sent.backlinks, backlinkPaths: {}, ancestorClosure: [...ancestors] }
						} else {
							const stored = yield* storedNode(id)
							if (Option.isNone(stored)) {
								// A parent the hub holds but has not stored (one held with a ClockAhead event): its
								// caller reads the parent as unknown (`Effect.option`).
								return yield* Effect.fail(new StorageRejected({ message: `no event ${id}` }))
							}
							node = {
								id,
								tag: stored.value.tag,
								backlinks: stored.value.parents,
								backlinkPaths: {},
								ancestorClosure: stored.value.ancestors,
							}
						}
						nodes.set(id, node)
						return node
					})
				const violations = yield* pathAgreementViolations(registry, yield* nodeOf(event.id), {
					node: nodeOf,
					withTag: (ids, tag) =>
						Effect.map(
							Effect.forEach(ids, (id) => {
								const sent = submission.get(id)
								return sent !== undefined
									? Effect.succeed(sent.tag === tag ? [id] : [])
									: Effect.map(heldTag(id), (held) => (Option.contains(held, tag) ? [id] : []))
							}),
							(found) => found.flat()
						),
				}).pipe(
					// A parent the hub holds nowhere is `parentsHeld`'s to judge; here the rule is skipped.
					Effect.catch(() => Effect.succeed([]))
				)
				return violations.length === 0
					? undefined
					: refusedWith(
							new PathAgreementViolated({
								violations: violations.map((v) => ({
									eventTag: v.eventTag,
									pathA: v.pathA,
									pathB: v.pathB,
									resolvedA: v.resolvedA,
									resolvedB: v.resolvedB,
								})),
								chainId: event.chainId,
								eventId: event.id,
							})
						)
			})

	/**
	 * Every backlink to an event the hub already held points inside the
	 * actor's standing as of `asOf`, or into the same submission; otherwise
	 * the event is quarantined (`docs/architecture/threat-model.md` §3), and
	 * answered to the device as a backlink to a missing event
	 * (`ParentUnavailable`, row 19).
	 */
	const insideStanding =
		(standingOf: Effect.Effect<Standing, StorageFailure>): Check<unknown> =>
		(event, context) =>
			Effect.gen(function* () {
				for (const [backlinkKey, targetId] of Object.entries(event.backlinks)) {
					if (context.submitted.has(targetId)) continue
					const node = yield* readableNode(targetId)
					// A parent the hub does not hold is `parentsHeld`'s to judge.
					if (Option.isNone(node)) continue
					const standing = yield* standingOf
					if (!(yield* standing.includes(node.value))) {
						return {
							_tag: "Quarantined",
							reason: outsideStandingReason(backlinkKey, event.id, targetId, context.asOf),
							answer: parentUnavailable(event, backlinkKey, targetId),
						}
					}
				}
				return undefined
			})

	/**
	 * The write relation a `"device"` tag declares (`authoring: { device: {
	 * relation, at } }`) holds for the author at the event its backlink `at`
	 * names, as of `asOf` (`threat-model.md` §3); otherwise the event is
	 * quarantined. An anchor in the same submission is the device's own (its
	 * verdict, which this event follows, judges it); an absent anchor (an
	 * optional backlink left unset) quarantines the event.
	 */
	const writeRelation =
		(relations: { readonly [name: string]: Relation<Actor.Value> }): Check<unknown> =>
		(event, context) =>
			Effect.gen(function* () {
				const declared = writeRelationOf(eventStore.registry, event.tag)
				if (declared === undefined) return undefined
				const anchor = event.backlinks[declared.at]
				if (anchor === undefined) {
					return quarantined(
						`write relation ${declared.relation} of ${event.id}: its anchor backlink ${declared.at} is not set`
					)
				}
				if (context.submitted.has(anchor)) return undefined
				const relation = relations[declared.relation]
				const holds =
					relation === undefined ? false : yield* relation(context.actor as Actor.Value, anchor, context.asOf)
				return holds
					? undefined
					: quarantined(
							`write relation ${declared.relation} does not hold for the author at ${declared.at} ${anchor} of ${event.id} as of ${context.asOf}`
						)
			})

	/**
	 * `ClockAhead` (`docs/architecture/threat-model.md` §5), run by
	 * `judge` on every event its checks admitted: an event claimed more than
	 * the window ahead of the hub's clock is quarantined, never refused (unless
	 * the log holds it already: accepted early by a hub command), and so is one
	 * that backlinks an event held for it in an earlier submission.
	 */
	const clockHold: Check<unknown> | undefined =
		clockAheadMillis === undefined
			? undefined
			: (event, context) =>
					Effect.gen(function* () {
						const now = DateTime.toEpochMillis(yield* DateTime.now)
						if (DateTime.toEpochMillis(event.occurredAt) > now + clockAheadMillis) {
							return Option.isNone(yield* heldTag(event.id)) ? quarantined(CLOCK_AHEAD) : undefined
						}
						for (const targetId of Object.values(event.backlinks)) {
							if (context.submitted.has(targetId)) continue
							const held = yield* quarantine.get(targetId)
							if (Option.isSome(held) && held.value.reason === CLOCK_AHEAD) return quarantined(CLOCK_AHEAD)
						}
						return undefined
					})

	/**
	 * Accepts the events held for `ClockAhead` whose claimed time the hub's
	 * clock has passed (`Quarantine.releaseDue`), before a batch is judged. A
	 * failure is logged: the events stay held until the next pass.
	 */
	const releaseClockAhead: Effect.Effect<void> =
		clockAheadMillis === undefined
			? Effect.void
			: releaseDue().pipe(
					Effect.provideService(QuarantineStore, quarantine),
					Effect.provideService(SyncInbox, inbox),
					Effect.provideService(Sequenced, sequenced),
					Effect.catchCause((cause) => Effect.logWarning("causalog hub: releasing ClockAhead events failed", cause)),
					Effect.asVoid
				)

	/** The hub's own checks of a chain (with the caller's principals for authorship), before the standing and the application's. */
	const structuralChecks = (
		chain: EventChainType,
		principals: Readonly<Record<string, string | undefined>>,
		submission: ReadonlyMap<string, SubmittedNode> = submittedNodes([chain])
	): ReadonlyArray<Check<unknown>> => [
		canonicalForm,
		contentAddress,
		authorship(principals),
		alreadyHeld,
		parentsHeld(internalIds(chain)),
		pathAgreements(submission),
	]

	/**
	 * Hold a chain's quarantined events, then store its admitted ones; refused
	 * events are neither. Preserves client wire-format IDs; storing is
	 * idempotent.
	 *
	 * Ancestor closures are derived by the store (`insertReplicatedEvents`),
	 * never here. The admitted events go to the store in one call: one
	 * transaction, in chain order; a chain is topologically sorted by contract
	 * and an admitted event's parents are all admitted (a follower of a parent
	 * not admitted is not), so the store resolves them inside the batch. A
	 * chain longer than {@link maxEventsPerTransaction} goes in slices of that
	 * many.
	 */
	/** A chain's event as the hub keeps it, received `now`. */
	const receivedAt = (event: EventChainType["events"][number], now: DateTime.Utc): StoredEventResponse => ({
		id: event.id,
		tag: event.tag,
		payload: event.payload,
		backlinks: event.backlinks,
		occurredAt: event.occurredAt ?? now,
		persistedAt: now,
		...(event.rev === undefined ? {} : { rev: event.rev }),
	})

	/** Hold a chain's quarantined events in the quarantine. */
	const holdQuarantined = (
		chain: EventChainType,
		verdicts: ReadonlyArray<Verdict>,
		origin: string
	): Effect.Effect<void, StorageFailure> =>
		Effect.gen(function* () {
			const now = yield* DateTime.now
			for (const [index, event] of chain.events.entries()) {
				const verdict = verdicts[index]
				if (verdict?._tag !== "Quarantined") continue
				yield* quarantine
					.hold({ event: receivedAt(event, now), reason: verdict.reason, origin, receivedAt: now })
					.pipe(Effect.catch((e) => storageAnswer(e, `quarantining ${event.id}`)))
			}
		})

	const settleChain = (
		chain: EventChainType,
		verdicts: ReadonlyArray<Verdict>,
		origin: string,
		lastSyncAt: number | undefined
	): Effect.Effect<ChainAdmitted, ChainError> =>
		Effect.gen(function* () {
			const now = yield* DateTime.now
			const admittedEvents: Array<StoredEventResponse> = chain.events.flatMap((event, index) =>
				verdicts[index]?._tag === "Admitted" ? [receivedAt(event, now)] : []
			)
			yield* holdQuarantined(chain, verdicts, origin)

			for (let start = 0; start < admittedEvents.length; start += maxEventsPerTransaction) {
				const slice = admittedEvents.slice(start, start + maxEventsPerTransaction)
				yield* inbox.insertReplicatedEvents(slice).pipe(
					// `BacklinkTagInvalid` is a verdict, not a transient failure:
					// the store's own tag, final, naming the chain and the refused
					// event, so a permanently-wrong-tag event is never retried
					// forever (a verdict folded into a retryable error is retried
					// without end).
					Effect.catchTags({
						BacklinkTagInvalid: (e: BacklinkTagInvalid) =>
							Effect.fail(
								new BacklinkTagInvalid({
									eventTag: e.eventTag,
									backlinkKey: e.backlinkKey,
									targetId: e.targetId,
									actualTag: e.actualTag,
									expectedTags: e.expectedTags,
									chainId: chain.chainId,
									eventId: refusedEventId(slice, e),
								})
							),
						// The event itself is wrong (it breaks the canonical-form
						// rules, its content does not hash to its id, or its `rev`
						// says it must carry a "from-now" backlink it lacks), or a
						// parent is not held: the store's own refusal, final.
						BacklinkMissing: (e) => Effect.fail(e),
						PayloadNotCanonical: (e) => Effect.fail(e),
						ContentAddressMismatched: (e) => Effect.fail(e),
						CausalParentMissing: (e) => Effect.fail(e),
						// The store's failure: its tag, without its text (B-2: a refused statement is final).
						StorageUnreachable: (e) => storageAnswer(e, "storing a chain"),
						StorageBusy: (e) => storageAnswer(e, "storing a chain"),
						StorageRejected: (e) => storageAnswer(e, "storing a chain"),
					})
				)
			}

			// The head after the chain's events. Read after they are stored: when it
			// fails, the chain is a retryable failure, not a defect; sent again, its
			// events are held already and it is admitted.
			const sequence = yield* sequenced.head.current.pipe(
				Effect.catch((e) => storageAnswer(e, "reading the head after storing a chain"))
			)

			const answers = verdicts.map(answered)
			const refusal = answers.find((v) => v._tag === "Refused")
			return {
				chainId: chain.chainId,
				sequence,
				position: sequencePosition(sequence),
				persistedAt: now,
				verdicts: chain.events.map((event, index) =>
					eventVerdict(
						event.id,
						verdicts[index] ?? admitted,
						lastSyncAt !== undefined &&
							event.occurredAt !== undefined &&
							DateTime.toEpochMillis(event.occurredAt) < lastSyncAt
							? OLDER_THAN_LAST_SYNC
							: undefined
					)
				),
				...(refusal?._tag === "Refused" ? { refusal: refusalError(chain, refusal, answers.indexOf(refusal)) } : {}),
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
	 * Judge a chain's events by `checks` (`Admission.judge`) and settle them: a
	 * chain whose structure is broken, or every event of which is refused,
	 * fails whole; otherwise its admitted events are stored, its quarantined
	 * ones held, and the result names each event's verdict.
	 */
	/**
	 * Admission's authorship checks, per event, from the hub's registry: a
	 * tag of authoring class `"hub"` (the default) is refused
	 * (`AuthoringClassRefused`), and an actor backlink that is not the caller's
	 * principal of its kind (`AuthorMismatched`). A tag the hub does not know is
	 * left to the store, which refuses it. After the hash check, so the ids
	 * they name are the content's; without a caller, no actor backlink names
	 * it, so none is admitted.
	 */
	const authorship =
		(principals: Readonly<Record<string, string | undefined>>): Check<unknown> =>
		(event) =>
			Effect.sync(() => {
				const registry = eventStore.registry
				if (registry.events[event.tag] === undefined) return undefined
				if (authoringOf(registry, event.tag) !== "device")
					return refusedWith(
						new AuthoringClassRefused({
							chainId: event.chainId,
							eventId: EventIdSchema.make(event.id),
							tag: event.tag,
						})
					)
				for (const [key, principal] of actorPrincipalsOf(registry, event.tag)) {
					const target = event.backlinks[key]
					if (target === undefined || target === principals[principal]) continue
					return refusedWith(
						new AuthorMismatched({
							chainId: event.chainId,
							eventId: EventIdSchema.make(event.id),
							tag: event.tag,
							backlinkKey: key,
							principal,
							targetId: EventIdSchema.make(target),
						})
					)
				}
				return undefined
			})

	const judgeChain = (
		chain: EventChainType,
		checks: ReadonlyArray<Check<unknown>>,
		context: CheckContext<unknown>,
		earlier?: Map<string, Verdict>,
		lastSyncAt?: number
	): Effect.Effect<ChainAdmitted, ChainError> =>
		Effect.gen(function* () {
			// 1. The chain's own structure: whole-chain.
			const validation = validateInternal(chain)
			if (validation._tag === "Invalid") {
				return yield* Effect.fail(
					new ChainMalformed({
						chainId: chain.chainId,
						reason: "backlinkBeforeDefinition",
						eventIndex: validation.eventIndex,
						eventId: validation.eventId === undefined ? undefined : EventIdSchema.make(validation.eventId),
						backlinkKey: validation.backlinkKey,
					})
				)
			}

			// 2. Per event: the verdicts.
			const verdicts = yield* judge(
				checks,
				chain.events.map(
					(event, index): SubmittedEvent => ({
						id: event.id,
						tag: event.tag,
						payload: event.payload,
						backlinks: event.backlinks,
						occurredAt: event.occurredAt,
						...(event.rev === undefined ? {} : { rev: event.rev }),
						chainId: chain.chainId,
						index,
					})
				),
				context,
				earlier,
				clockHold
			).pipe(Effect.catch((e) => storageAnswer(e, "judging a chain")))

			// What the submission's later chains follow.
			chain.events.forEach((event, index) => earlier?.set(event.id, verdicts[index] ?? admitted))

			// 3. Every event refused (as the device is answered): the chain fails
			// whole, with the first refusal; its events answered as quarantined
			// for a backlink outside the standing are held all the same.
			const first = verdicts[0] === undefined ? undefined : answered(verdicts[0])
			if (first?._tag === "Refused" && verdicts.every((v) => answered(v)._tag === "Refused")) {
				yield* holdQuarantined(chain, verdicts, context.origin)
				return yield* Effect.fail(refusalError(chain, first, 0))
			}

			// 4. Store the admitted, hold the quarantined.
			return yield* settleChain(chain, verdicts, context.origin, lastSyncAt)
		}).pipe(
			Effect.withSpan("sync_server.process_chain", {
				attributes: {
					"chain.id": chain.chainId,
					"chain.event_count": chain.events.length,
				},
			})
		)

	/** The submission's budgets: the hub's (`Admission.make`'s `budgets`), else DR-22's defaults. */
	const budgets = judged?.admit.budgets ?? defaultBudgets

	const overBudget = (request: SubmitBatchRequest): Effect.Effect<OverBudget | undefined> =>
		Effect.gen(function* () {
			for (const chain of request.chains) {
				const over = chainOverBudget(chain, budgets)
				if (over !== undefined) return over
			}
			// Parked: events with a backlink outside the submission to an event
			// the hub holds nowhere. Only when more events reach outside than the
			// budget allows is the hub read.
			const submitted = new Set(request.chains.flatMap((chain) => chain.events.map((event) => event.id)))
			const reaching = request.chains.flatMap((chain) =>
				chain.events.flatMap((event) => {
					const outside = Object.values(event.backlinks).filter((id) => !submitted.has(id))
					return outside.length === 0 ? [] : [outside]
				})
			)
			if (reaching.length <= budgets.parkedEvents) return undefined
			const missing = new Map<string, boolean>()
			let parked = 0
			for (const outside of reaching) {
				let waits = false
				for (const id of outside) {
					let isMissing = missing.get(id)
					if (isMissing === undefined) {
						isMissing = yield* whereHeld(id).pipe(
							Effect.map((where) => where === "none"),
							Effect.orElseSucceed(() => false)
						)
						missing.set(id, isMissing)
					}
					if (isMissing) waits = true
				}
				if (waits) parked += 1
			}
			return parked > budgets.parkedEvents
				? { budget: "parkedEvents" as const, limit: budgets.parkedEvents, count: parked }
				: undefined
		})

	/**
	 * Process a single chain by the hub's structural checks alone (no
	 * caller: no standing, no application checks), for its own `origin`.
	 */
	const processChain = (chain: EventChainType, caller?: Caller): Effect.Effect<ChainAdmitted, ChainError> =>
		judgeChain(chain, structuralChecks(chain, caller?.actor.principals ?? {}), {
			actor: caller?.actor,
			origin: chain.origin,
			asOf: LEDGER_ORIGIN_POSITION,
			submitted: internalIds(chain),
		})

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

			// The events the hub's clock has caught up with leave the quarantine
			// first (an empty batch too: a device with nothing to push still syncs).
			yield* releaseClockAhead

			if (chains.length === 0) {
				return []
			}

			const submitted = new Set(chains.flatMap((chain) => chain.events.map((event) => event.id)))
			const submission = submittedNodes(chains)

			// What each chain is judged by: the hub's structural checks without
			// options; with options, also the caller's standing as of the
			// device's last acknowledged position (read once for the batch) and
			// the application's checks.
			// The device's record, read once for the batch: what it is judged as
			// of, and the registry the hub recorded for it.
			const record = yield* ledger.device(request.origin).pipe(Effect.map(Option.getOrUndefined), Effect.result)
			// When the hub last acknowledged a position to the device: an admitted
			// event claimed before it is flagged (`OLDER_THAN_LAST_SYNC`).
			const lastSyncAt =
				Result.isSuccess(record) && record.success !== undefined && record.success.sequence > 0
					? record.success.acknowledgedAt
					: undefined

			// The verdicts of the chains judged so far: their descendants in later chains follow them.
			const earlier = new Map<string, Verdict>()
			const judgeByOptions: (chain: EventChainType) => Effect.Effect<ChainAdmitted, ChainError> =
				judged === undefined
					? (chain) =>
							judgeChain(chain, structuralChecks(chain, caller?.actor.principals ?? {}, submission), {
								actor: caller?.actor,
								origin: request.origin,
								asOf: LEDGER_ORIGIN_POSITION,
								submitted,
							}, earlier, lastSyncAt)
					: caller === undefined
						? () =>
								Effect.fail(new Unauthenticated())
						: yield* (Result.isSuccess(record) ? asOfFor(record.success) : Effect.fail(record.failure)).pipe(
								Effect.flatMap((asOf) =>
									Effect.map(
										Effect.cached(judged.admit.standing(caller.actor, asOf)),
										(standingOf) => (chain: EventChainType) =>
											judgeChain(
												chain,
												[
													...structuralChecks(chain, caller.actor.principals, submission),
													insideStanding(standingOf),
													writeRelation(judged.admit.relations),
													...(judged.admit.checks as ReadonlyArray<Check<unknown>>),
												],
												{ actor: caller.actor, origin: request.origin, asOf, submitted },
												earlier,
												lastSyncAt
											)
									)
								),
								Effect.catch((e) =>
									Effect.succeed(() => storageAnswer(e, "reading the device's acknowledged position"))
								)
							)

			// Rule 4 (deprecated tags, by the recorded registry) first, whole-chain.
			const judgeBy = (chain: EventChainType): Effect.Effect<ChainAdmitted, ChainError> =>
				Effect.andThen(admitDeprecated(record, chain), judgeByOptions(chain))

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
			} catch {
				// Cycle detected - every chain fails
				for (const chain of distinct) {
					byChain.set(
						chain.chainId,
						Result.fail(new ChainMalformed({ chainId: chain.chainId, reason: "dependencyCycle" }))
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
							new DependencyRefused({ chainId: chain.chainId, dependsOnChainId: failedDep })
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
							new DependencyPending({ chainId: chain.chainId, dependsOnChainId: missingDep, retryAfterMs: 1000 })
						)
					)
					continue
				}

				// Judge and settle the chain. A whole-chain failure fails this
				// chain only (and, below, the chains that depend on it).
				const result = yield* judgeBy(chain).pipe(Effect.result)

				byChain.set(chain.chainId, result)
				if (result._tag === "Success") {
					persistedChainIds.add(chain.chainId)
				} else {
					failedChainIds.add(chain.chainId)
				}
			}

			// The device has now been told of every position a chain with an
			// admitted event answered with (a token goes with them only):
			// record the highest as its own (the ledger never moves it back). A
			// failure to record leaves the older position, which only judges
			// the device's next batch as of an earlier point; it does not undo
			// what was stored.
			const reached = [...byChain.values()].reduce<ChainAdmitted | undefined>(
				(highest, result) =>
					Result.isSuccess(result) &&
					result.success.verdicts.some((v) => v.verdict === "admitted") &&
					(highest === undefined || result.success.sequence > highest.sequence)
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
						Result.fail(new ChainMalformed({ chainId: chain.chainId, reason: "duplicateId" })),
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
	 * A storage failure as the hub answers a device's read: `StorageUnreachable`
	 * and `StorageBusy` keep their tag, without the store's message or the
	 * driver's error (logged here);
	 * a `StorageRejected` is logged here and answered as a defect with no
	 * detail, so no statement's text leaves the hub.
	 */
	const answeredToDevice = <A, E, R>(
		effect: Effect.Effect<A, E, R>
	): Effect.Effect<A, Exclude<E, StorageFailure> | StorageUnreachable | StorageBusy, R> =>
		Effect.catch(effect, (e): Effect.Effect<never, Exclude<E, StorageFailure> | StorageUnreachable | StorageBusy> => {
			if (!isStorageFailure(e)) return Effect.fail(e as Exclude<E, StorageFailure>)
			if (e._tag === "StorageRejected")
				return Effect.logError("[SyncServer] the store refused a statement", { failure: e }).pipe(
					Effect.andThen(Effect.die("the hub's store failed"))
				)
			return Effect.logWarning("[SyncServer] the store could not answer a read now", { failure: e }).pipe(
				Effect.andThen(
					Effect.fail(
						e._tag === "StorageUnreachable"
							? new StorageUnreachable({ message: "The hub's store is unreachable." })
							: new StorageBusy({ message: "The hub's store is busy." })
					)
				)
			)
		})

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
	): Effect.Effect<FetchEventResponse, EventNotFound | StorageUnreachable | StorageBusy> =>
		Effect.gen(function* () {
			// Of any tag it holds, decodable here or not (evolution rule 2).
			const tag = yield* heldTag(request.eventId).pipe(
				Effect.flatMap(
					Option.match({
						onNone: () => Effect.fail(new EventNotFound({ id: request.eventId })),
						onSome: Effect.succeed,
					})
				)
			)
			// The stored form, which a read event does not carry: the same event,
			// read by its tag and id without decoding.
			const node: ServedNode = yield* Stream.runHead(
				eventStore.queryEncoded(
					makeLineageEventFilter(eventStore.registry, tag as never, {
						lineage: {},
						ids: [request.eventId],
					})
				)
			).pipe(
				Effect.flatMap(
					Option.match({
						onNone: () => Effect.fail(new EventNotFound({ id: request.eventId })),
						onSome: Effect.succeed,
					})
				)
			)

			// An event the caller may not read is answered as absent: whether it
			// exists is not theirs to learn.
			const readable = yield* receivable(caller, "FetchEvent", [node])
			if (readable[0] !== true) {
				return yield* new EventNotFound({ id: request.eventId })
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
				backlinks: toWireBacklinks(node.parents as Record<string, EventId>),
				...(node.rev === undefined ? {} : { rev: node.rev }),
			} satisfies FetchEventResponse
		}).pipe(
			answeredToDevice,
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
	): Effect.Effect<
		FetchByFilterResult,
		StorageUnreachable | StorageBusy | PositionFromAnotherInstance | FetchFilterMissing
	> =>
		Effect.gen(function* () {
			// 1. The cursor: an encoded store position (the one `nextCursor`
			// returned). The read refuses one that does not decode, or that
			// another store instance issued, as `PositionFromAnotherInstance`.
			const bounds: QueryBounds =
				request.cursor === undefined || request.cursor === "" ? {} : { from: request.cursor as Position }

			// 2. Validate filters
			if (request.filters.length === 0) return yield* new FetchFilterMissing()

			// The decoder clamps too, but an in-process caller never meets it.
			const limit = clampFetchLimit(request.limit)
			const filterTags = request.filters.map((f) => f.eventTag)
			yield* Effect.logInfo(
				`[SyncServer] fetchByFilter: tags=[${filterTags.join(", ")}], limit=${limit}, cursor=${request.cursor ?? "none"}`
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
			type AnyLineageFilters = ReadonlyArray<LineageEventFilter<Registry.Any, string>>

			// 3. Count matching events
			const totalCount = yield* eventStore
				.count(Model.kit(eventStore.registry).Filter.or(...(filters as unknown as AnyLineageFilters)), bounds)
				.pipe(
					Effect.catch((e) =>
						Effect.fail(
							e._tag === "PositionFromAnotherInstance"
								? e
								: storageFailureOf(e, `count failed for tags=[${filterTags.join(", ")}]: ${String(e)}`)
						)
					)
				)

			// 4. Stream matching events up to limit
			// A cursor another instance issued fails the read as it fails the count: passed on as is.
			const matched: ReadonlyArray<ServedNode> = yield* eventStore
				.queryEncoded(Model.kit(eventStore.registry).Filter.or(...(filters as unknown as AnyLineageFilters)), bounds)
				.pipe(
					Stream.take(limit),
					Stream.runCollect,
					Effect.map((chunk) => Array.from(chunk)),
					Effect.catch((e) =>
						Effect.fail(
							e._tag === "PositionFromAnotherInstance"
								? e
								: storageFailureOf(e, `query failed for tags=[${filterTags.join(", ")}]: ${String(e)}`)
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
						backlinks: toWireBacklinks(node.parents as Record<string, EventId>),
						...(node.rev === undefined ? {} : { rev: node.rev }),
					}) satisfies FetchEventResponse
			)

			// The closure of the page, deduplicated and with the page subtracted:
			// a seed is replicated in its own right, so naming it as its own
			// ancestor would just make the caller subtract it again.
			const pageIds = new Set(events.map((event) => String(event.id)))
			const closure = new Set<string>()
			for (const node of nodes) {
				for (const id of node.ancestors) {
					if (!pageIds.has(String(id))) closure.add(String(id))
				}
			}
			// An ancestor is listed only when the caller may receive it, as the
			// page's own events are: naming one the gate hides would tell the
			// caller it exists. Without a gate every event is readable.
			const ancestorIds = judged === undefined ? closure : yield* readableIds(caller, [...closure])

			const lastEvent = matched[matched.length - 1]
			const lastSeq = lastEvent === undefined ? undefined : sequenceOf(lastEvent)
			const nextCursor =
				matched.length >= limit && lastSeq ? sequencePosition(lastSeq) : undefined

			yield* Effect.logInfo(
				`[SyncServer] fetchByFilter: returning ${events.length}/${totalCount} events, nextCursor=${nextCursor ?? "none"}`
			)

			return {
				events,
				totalCount,
				nextCursor,
				ancestorIds: toWireEventIds(ancestorIds as Iterable<EventId>),
			}
		}).pipe(
			// A storage failure keeps its tag, and a defect stays a defect.
			Effect.tapCause((cause) => Effect.logError(`[SyncServer] fetchByFilter failed`, { cause })),
			answeredToDevice,
			Effect.withSpan("sync_server.fetch_by_filter", {
				attributes: {
					"filter.count": request.filters.length,
					"filter.tags": request.filters.map((f) => f.eventTag).join(","),
					"request.limit": clampFetchLimit(request.limit),
				},
			})
		)

	const fetchAliases = (
		request: { readonly after: number },
		caller?: Caller
	): Effect.Effect<FetchAliasesResponse, StorageUnreachable | StorageBusy> =>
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
		}).pipe(answeredToDevice, Effect.withSpan("sync_server.fetch_aliases", { attributes: { "request.after": request.after } }))

	const declareBackupSafe = options.backupSafe

	/** The store's instance (from a context's position) and the watermark, clamped to the head. */
	const watermark = (): Effect.Effect<HubWatermarkNow, StorageFailure> =>
		Effect.gen(function* () {
			// No filter, so nothing is read or migrated: only the position.
			const context = yield* eventStore.captureContext({}).pipe(
				Effect.catchTag(migrationFailureTags, (failure) => Effect.die(failure))
			)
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
		overBudget,
		chainBudgets: { chainEvents: budgets.chainEvents, chainDepth: budgets.chainDepth },
		holdsAll,
		watermark,
		present: (origin, registry) => ledger.present(origin, registry),
		fetchEvent,
		fetchByFilter,
		aliasVersion: Effect.map(aliasTable.rewrites(), (records) => records.length),
		fetchAliases,
	} satisfies SyncServerService
})

/**
 * The services a hub's {@link SyncServer} runs on: its store's, with the
 * {@link DeviceLedger}, its {@link AliasTable} and the {@link QuarantineStore}.
 *
 * @since 0.1.0
 * @experimental
 */
export type HubStore = EventStore | Sequenced | SyncInbox | DeviceLedger | AliasTable | QuarantineStore

/**
 * The {@link SyncServer} of a hub judging its devices by `options` (what
 * `Sync.layerHub` builds the hub from).
 *
 * **Example** (The SyncServer of a judging hub, and a read from it)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { BackupSafe, Receive, SyncServer } from "@causalog/sync/hub"
 * import type { Actor } from "causalog"
 * import type { Admission } from "@causalog/sync/hub"
 *
 * declare const admit: Admission.Admission<Actor.Value>
 *
 * export const server = SyncServer.layer({ admit, receive: Receive.everything, backupSafe: BackupSafe.atHead })
 * export const rewrites = Effect.gen(function* () {
 *   const hub = yield* SyncServer.SyncServer
 *   return yield* hub.aliasVersion
 * })
 * // Effect<number, StorageFailure, SyncServer>: how many history rewrites the hub holds
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layer = <App = unknown>(options: HubOptions<App>): Layer.Layer<SyncServer, never, HubStore> =>
	Layer.effect(SyncServer, make(options as HubOptions))
