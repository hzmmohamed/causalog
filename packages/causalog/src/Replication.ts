/**
 * Replication shared by the three stores.
 *
 * Every store used to carry its own `replicateFromRemote` (the Postgres store
 * died instead) and its own replicated-insert checks, each in a slightly
 * different order. They live here once:
 *
 * - {@link checkReplicated}: the checks a replicated event passes before a
 *   store holds it, in one order on every store: its content keeps the
 *   canonical-form rules (`docs/spec/event-id.md` §6), its content hashes to its
 *   id, every parent is stored (contract rule 1), every parent has a tag its
 *   backlink declares where this registry can tell; then its ancestor closure
 *   is derived from the parents, never taken from the sender. A store runs it
 *   before its "already held" shortcut, so an event the store holds is not a
 *   way around the checks. An event of a tag this registry does not know, or
 *   of a newer recorded `rev`, is not refused: the store keeps it encoded
 *   (`docs/architecture/evolution.md` §2 rule 2).
 * - {@link replicateFromRemote}: fetch one event, parents first, over a store's
 *   {@link ReplicationInbox} and the {@link Hub} port.
 *
 * @module
 */
import { storageFailureOf } from "./StorageFailure.js"
import { Effect, Option, Result } from "effect"

import { PayloadNotCanonical, checkCanonical, hashEvent } from "./EventHash.js"
import { backlinkTagMismatch, isRequiredFromNow } from "./EventRegistry.js"
import {
	BacklinkMissing,
	ContentAddressMismatch,
	InvalidBacklinkTag,
	MissingCausalParent,
	StorageUnreachable,
	type StorageFailure,
} from "./StoreErrors.js"
import { Hub } from "./SyncPorts.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FetchEventResponse, ReplicationResult } from "./SyncPorts.js"

/** Why a store refuses a replicated event. */
export type ReplicatedEventRefused =
	| PayloadNotCanonical
	| ContentAddressMismatch
	| MissingCausalParent
	| InvalidBacklinkTag
	| BacklinkMissing

/** What {@link checkRequiredFrom} reads of an event. */
export interface RecordedEvent {
	readonly tag: string
	/** The payload revision it was recorded at; absent is revision 0. */
	readonly rev?: number | undefined
	readonly backlinks: Readonly<Record<string, unknown>>
}

/**
 * The `"from-now"` backlinks an event must carry, by its recorded `rev`
 * (`docs/architecture/required-backlinks.md` §1–§2): a key required from
 * revision `r` is refused absent when `r ≤ rev ≤` the registry's latest for the
 * tag. An event recorded before `r` (or without `rev`) is an old one and may
 * lack it; one of a newer `rev`, or of a tag this registry does not know, is
 * kept encoded unchecked (`evolution.md` §2 rule 2). The one check behind
 * every store's append and replicated insert, so they cannot diverge.
 */
export const checkRequiredFrom = (
	registry: SealedEventRegistry,
	event: RecordedEvent
): BacklinkMissing | undefined => {
	const definition = (registry.events as Partial<SealedEventRegistry["events"]>)[event.tag]
	if (definition === undefined) return undefined
	const rev = event.rev ?? 0
	if (rev > (definition.revision ?? 0)) return undefined
	for (const [key, declared] of Object.entries(definition.backlinks)) {
		if (isRequiredFromNow(declared) && rev >= declared.requiredFrom && !Object.hasOwn(event.backlinks, key))
			return new BacklinkMissing({ eventTag: event.tag, backlinkKey: key, rev, requiredFrom: declared.requiredFrom })
	}
	return undefined
}

/** What {@link checkReplicated} reads of a stored parent. */
export interface ReplicatedParent {
	readonly tag: string
	/** Its ancestor closure (`flat_ids`). */
	readonly flatIds: Iterable<string>
}

/**
 * The checks a replicated event passes, in order: its content keeps the
 * canonical-form rules (`PayloadNotCanonical`, `docs/spec/event-id.md` §6:
 * NFC strings, no U+0000 or lone surrogate, whole-millisecond `occurredAt`,
 * well-formed `$personal` commitments, a `rev` that is a revision index); its
 * content hashes to its id (`ContentAddressMismatch`); every backlink names a
 * stored parent (`MissingCausalParent`, the first missing one by backlink
 * order); every parent has a tag declared for its backlink key
 * (`InvalidBacklinkTag`); it carries every `"from-now"` backlink its recorded
 * `rev` requires (`BacklinkMissing`, {@link checkRequiredFrom}). On success,
 * the event's ancestor closure: its
 * parents, then each parent's closure, without repeats.
 *
 * Evolution rule 2 (`docs/architecture/evolution.md` §2): an event of a tag
 * the registry does not know, or whose recorded `rev` is newer than the
 * registry's latest for its tag, passes. Its backlink tags are not checked,
 * since only the newer registry that wrote it declares them; nor is a
 * backlink to a parent of an unknown tag, which a newer registry may have
 * added to the backlink's targets. Everything else (canonical form, the
 * re-hash, parents held) is checked as for any event.
 *
 * `parents` holds the stored events among the event's backlink targets, by id;
 * a target absent from it is missing. Pure, so the memory store can run it
 * inside its transaction.
 */
export const checkReplicated = (
	registry: SealedEventRegistry,
	event: FetchEventResponse,
	parents: ReadonlyMap<string, ReplicatedParent>
): Result.Result<ReadonlyArray<string>, ReplicatedEventRefused> => {
	const backlinks = event.backlinks as Record<string, string>
	try {
		checkCanonical(event)
	} catch (e) {
		if (e instanceof PayloadNotCanonical) return Result.fail(e)
		throw e
	}
	const computed = hashEvent({
		tag: event.tag,
		payload: event.payload,
		occurredAt: event.occurredAt,
		backlinks,
	})
	if (computed !== event.id) {
		return Result.fail(new ContentAddressMismatch({ requested: event.id, computed }))
	}
	const definition = (registry.events as Partial<SealedEventRegistry["events"]>)[event.tag]
	// Kept encoded, unread (rule 2): its backlinks are declared by a newer registry.
	const backlinksKnown =
		definition !== undefined && (event.rev === undefined || event.rev <= (definition.revision ?? 0))
	const entries = Object.entries(backlinks)
	const missing = entries.find(([, parentId]) => !parents.has(parentId))
	if (missing !== undefined) {
		return Result.fail(new MissingCausalParent({ id: missing[1] }))
	}
	const closure = new Set<string>(entries.map(([, parentId]) => parentId))
	for (const [key, parentId] of entries) {
		const parent = parents.get(parentId)!
		const expectedTags =
			backlinksKnown && registry.events[parent.tag] !== undefined
				? backlinkTagMismatch(registry, event.tag, key, parent.tag)
				: undefined
		if (expectedTags !== undefined) {
			return Result.fail(
				new InvalidBacklinkTag({
					eventTag: event.tag,
					backlinkKey: key,
					targetId: parentId,
					actualTag: parent.tag,
					expectedTags,
				})
			)
		}
		for (const id of parent.flatIds) closure.add(id)
	}
	const missingBacklink = checkRequiredFrom(registry, { tag: event.tag, rev: event.rev, backlinks })
	if (missingBacklink !== undefined) return Result.fail(missingBacklink)
	return Result.succeed([...closure])
}

/**
 * {@link checkReplicated} over a chain, in order: an event's parents are the
 * events before it in `events` (their closures derived here) or the stored
 * ones in `stored`. On success, each event's ancestor closure, by index; on
 * failure, the refusal of the first event that fails. A store reads `stored`
 * in one lookup for every distinct parent id of the chain, runs this, then
 * writes the whole chain or nothing.
 */
export const checkReplicatedChain = (
	registry: SealedEventRegistry,
	events: ReadonlyArray<FetchEventResponse>,
	stored: ReadonlyMap<string, ReplicatedParent>
): Result.Result<ReadonlyArray<ReadonlyArray<string>>, ReplicatedEventRefused> => {
	const known = new Map(stored)
	const closures: Array<ReadonlyArray<string>> = []
	for (const event of events) {
		const derived = checkReplicated(registry, event, known)
		if (Result.isFailure(derived)) return Result.fail(derived.failure)
		closures.push(derived.success)
		if (!known.has(event.id)) known.set(event.id, { tag: event.tag, flatIds: derived.success })
	}
	return Result.succeed(closures)
}

/** Every distinct parent id the events of a chain name, in first-seen order. */
export const parentIdsOf = (events: ReadonlyArray<FetchEventResponse>): ReadonlyArray<string> => [
	...new Set(events.flatMap((event) => Object.values(event.backlinks as Record<string, string>))),
]

/** What {@link replicateFromRemote} needs of a store. */
export interface ReplicationInbox {
	/** The event as held, or none. */
	readonly has: (
		eventId: string
	) => Effect.Effect<Option.Option<FetchEventResponse>, StorageFailure>
	/** The store's `insertReplicatedEvent`: {@link checkReplicated}, then the write. */
	readonly insertReplicated: (
		event: FetchEventResponse
	) => Effect.Effect<void, StorageFailure | ReplicatedEventRefused>
}

/**
 * Replicate one event from the {@link Hub}: nothing when the
 * store holds it (`AlreadyExists`); otherwise fetch it, refuse it unless its
 * content hashes to the requested id (the remote is untrusted, so a tampered
 * event is refused before any of its parents is fetched), replicate its
 * parents depth-first, one at a time, and insert it (`Fetched`). A failure of
 * the fetch itself is a storage failure whose cause is the remote's error: a
 * hub out of reach is `StorageUnreachable`, the hub's own `StorageUnreachable`
 * or `StorageBusy` passes through, and anything else (an event the hub does
 * not hold for this device) is `StorageRejected`.
 */
export const replicateFromRemote = (
	inbox: ReplicationInbox,
	eventId: string
): Effect.Effect<ReplicationResult, StorageFailure | ReplicatedEventRefused, Hub> =>
	Effect.gen(function* () {
		const held = yield* inbox.has(eventId)
		if (Option.isSome(held)) {
			return { _tag: "AlreadyExists" as const, event: held.value }
		}

		const hub = yield* Hub
		const fetched = yield* hub.fetchEvent(eventId).pipe(
			Effect.mapError((e) =>
				e._tag === "HubUnreachable"
					? new StorageUnreachable({ message: `Remote fetch failed: ${String(e)}`, cause: e })
					: storageFailureOf(e, `Remote fetch failed: ${String(e)}`)
			)
		)

		yield* Effect.try({
			try: () => checkCanonical(fetched),
			catch: (e) => e as PayloadNotCanonical,
		})
		const computed = hashEvent({
			tag: fetched.tag,
			payload: fetched.payload,
			occurredAt: fetched.occurredAt,
			backlinks: fetched.backlinks as Record<string, string>,
		})
		if (computed !== eventId) {
			return yield* Effect.fail(new ContentAddressMismatch({ requested: eventId, computed }))
		}

		yield* Effect.forEach(
			Object.values(fetched.backlinks as Record<string, string>),
			(parentId) => replicateFromRemote(inbox, parentId),
			{ concurrency: 1, discard: true }
		)
		yield* inbox.insertReplicated(fetched)
		return { _tag: "Fetched" as const, event: fetched }
	}).pipe(
		Effect.withSpan("causalog.replicate_from_remote", {
			attributes: { "event.id": eventId },
		})
	)
