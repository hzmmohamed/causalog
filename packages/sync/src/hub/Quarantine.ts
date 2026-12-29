/**
 * The hub's quarantine (`docs/architecture/threat-model.md` §3): the
 * events admission held back, and the two hub commands that settle one.
 *
 * ```ts
 * import { Effect, Schema as S } from "effect"
 * import { Registry } from "causalog"
 * import { Quarantine } from "@causalog/sync/hub"
 *
 * export const events = Registry.define({
 *   Catalog: { BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] } },
 *   Quarantine: Quarantine.events,
 * })
 *
 * export const settle = Effect.gen(function* () {
 *   const [first, second] = yield* Quarantine.list() // oldest received first
 *   if (first !== undefined) yield* Quarantine.accept(first.event.id) // joins the folds now
 *   if (second !== undefined) yield* Quarantine.reject(second.event.id, "forged") // a rejection is recorded
 * })
 * ```
 *
 * A quarantined event is stored on the hub apart from its log, with its
 * reason, its device's `origin` and when it was received; it is in no read
 * of the log (`query`, `count`, `subscribe`, `readRange`), no fold, no
 * last-writer-wins stamp and no sync fetch, and the device was told
 * (`quarantined` in its `syncProgress`) and does not offer it again.
 *
 * - {@link accept} stores it in the log as a new arrival: it joins the folds
 *   at its position of acceptance (its `persistedAt` is the acceptance);
 *   positions issued before it do not include it.
 * - {@link reject} appends a rejection event ({@link events}, which the
 *   application includes in its registry) naming it, and releases it.
 *
 * These are library commands, not authorization: the application runs them
 * from a command of its own that decides who may.
 *
 * - {@link releaseDue} accepts the events held for `ClockAhead` whose
 *   claimed time the hub's clock has passed. The hub runs it before each
 *   batch it judges; a host may also run it from a fiber of its own.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { DateTime, Effect, Option, Schema as S } from "effect"

import { EventStore } from "causalog"
import { DraftEventChain, Sequenced, sequencePosition } from "causalog/store"
import { QuarantineStore, SyncInbox } from "causalog/sync-ports"

import { CLOCK_AHEAD } from "./Admission.js"

import type { StorageFailure } from "causalog"
import type { Position } from "causalog/store"
import type { AppendError, ReplicatedEventRefused } from "causalog/internal"
import type { QuarantinedEvent } from "causalog/sync-ports"

/**
 * The tag of the rejection event {@link reject} appends.
 *
 * @since 0.1.0
 * @experimental
 */
export const REJECTED_TAG = "QuarantinedEventRejected"

/**
 * The library's events of the quarantine, as a domain of
 * `Registry.define`: the rejection {@link reject} appends, one fact per
 * rejected event, naming it (its id, tag and device) and why.
 *
 * @since 0.1.0
 * @experimental
 */
export const events = {
	[REJECTED_TAG]: {
		payload: { eventId: S.String, tag: S.String, origin: S.String, reason: S.String },
		oneFactPer: ["eventId"],
		description: "A hub command rejected an event admission had quarantined",
	},
} as const

/**
 * No event of this id is held in the quarantine.
 *
 * @since 0.1.0
 * @experimental
 */
export class QuarantinedEventNotFound extends S.TaggedError<QuarantinedEventNotFound>()("QuarantinedEventNotFound", {
	eventId: S.String,
}) {}

/**
 * The event cannot be accepted yet: a parent of it is still in the
 * quarantine. Accept the parent first (or reject both).
 *
 * @since 0.1.0
 * @experimental
 */
export class ParentStillQuarantined extends S.TaggedError<ParentStillQuarantined>()("ParentStillQuarantined", {
	eventId: S.String,
	parentId: S.String,
}) {}

/**
 * The events in the quarantine, oldest received first; with `origin`, only
 * those that device pushed.
 *
 * **Example** (What one device's pushes left held)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Quarantine } from "@causalog/sync/hub"
 *
 * export const fromAnasPhone = Effect.gen(function* () {
 *   const held = yield* Quarantine.list({ origin: "ana-phone" })
 *   return held.map((entry) => `${entry.event.tag}: ${entry.reason}`)
 * })
 * // Effect<ReadonlyArray<string>, StorageFailure, QuarantineStore>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const list = (options?: {
	readonly origin?: string
}): Effect.Effect<ReadonlyArray<QuarantinedEvent>, StorageFailure, QuarantineStore> =>
	Effect.flatMap(QuarantineStore, (quarantine) => quarantine.list()).pipe(
		Effect.map((held) =>
			options?.origin === undefined ? held : held.filter((entry) => entry.origin === options.origin)
		)
	)

/** The held event of this id, or {@link QuarantinedEventNotFound}. */
const held = (eventId: string) =>
	Effect.flatMap(QuarantineStore, (quarantine) => quarantine.get(eventId)).pipe(
		Effect.flatMap(
			Option.match({
				onNone: () => Effect.fail(new QuarantinedEventNotFound({ eventId })),
				onSome: Effect.succeed,
			})
		)
	)

/**
 * What {@link accept} did: the event's position in the log and its `persistedAt`, the acceptance.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Accepted {
	readonly eventId: string
	readonly position: Position
	readonly persistedAt: DateTime.Utc
}

/**
 * Accepts a quarantined event: stores it in the log as a new arrival, so it
 * joins the folds at its position of acceptance, and releases it from the
 * quarantine. Fails {@link ParentStillQuarantined} when a parent of it is
 * still held there.
 *
 * **Example** (A librarian's command accepts the oldest held event)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Quarantine } from "@causalog/sync/hub"
 *
 * export const acceptOldest = Effect.gen(function* () {
 *   const [oldest] = yield* Quarantine.list()
 *   if (oldest === undefined) return undefined
 *   const { position } = yield* Quarantine.accept(oldest.event.id)
 *   return position
 * })
 * // Effect<Position | undefined, …, QuarantineStore | SyncInbox | Sequenced>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const accept = (
	eventId: string
): Effect.Effect<
	Accepted,
	QuarantinedEventNotFound | ParentStillQuarantined | StorageFailure | ReplicatedEventRefused,
	QuarantineStore | SyncInbox | Sequenced
> =>
	Effect.gen(function* () {
		const quarantine = yield* QuarantineStore
		const entry = yield* held(eventId)
		for (const parentId of Object.values(entry.event.backlinks)) {
			if (Option.isSome(yield* quarantine.get(parentId))) {
				return yield* new ParentStillQuarantined({ eventId, parentId })
			}
		}
		const accepted = { ...entry.event, persistedAt: yield* DateTime.now }
		yield* (yield* SyncInbox).insertReplicatedEvent(accepted)
		yield* quarantine.release(eventId)
		const sequence = yield* (yield* Sequenced).head.current
		return { eventId, position: sequencePosition(sequence), persistedAt: accepted.persistedAt }
	}).pipe(Effect.withSpan("causalog.quarantine.accept", { attributes: { "event.id": eventId } }))

/**
 * What {@link reject} did: the rejection event's id.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Rejected {
	readonly eventId: string
	readonly rejection: string
}

/**
 * Rejects a quarantined event: appends a rejection event (of
 * {@link REJECTED_TAG}, which the store's registry must include:
 * {@link events}) naming it and `reason`, then releases it from the
 * quarantine. It never enters the log.
 *
 * **Example** (A librarian's command rejects a held loan)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Quarantine } from "@causalog/sync/hub"
 *
 * declare const loanId: string
 *
 * export const rejection = Quarantine.reject(loanId, "the book was never in the catalogue").pipe(
 *   Effect.map(({ rejection }) => rejection)
 * )
 * // Effect<string, …, QuarantineStore | EventStore>: the rejection event's id
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const reject = (
	eventId: string,
	reason: string
): Effect.Effect<Rejected, QuarantinedEventNotFound | StorageFailure | AppendError, QuarantineStore | EventStore> =>
	Effect.gen(function* () {
		const quarantine = yield* QuarantineStore
		const entry = yield* held(eventId)
		const store = yield* EventStore
		const { ids } = yield* store.append(
			DraftEventChain.make(store.registry).add("rejection", {
				tag: REJECTED_TAG,
				payload: { eventId, tag: entry.event.tag, origin: entry.origin, reason },
				backlinks: {},
			} as never)
		)
		yield* quarantine.release(eventId)
		return { eventId, rejection: String((ids as Record<string, string>)["rejection"]) }
	}).pipe(Effect.withSpan("causalog.quarantine.reject", { attributes: { "event.id": eventId } }))

/**
 * Accepts ({@link accept}) every event held for `ClockAhead`
 * (`docs/architecture/threat-model.md` §5) whose claimed time (`occurredAt`) the
 * hub's clock has passed, parents before children: one whose parent is still
 * held waits for it (a parent held for another reason keeps it held until a
 * hub command decides). Returns the ids accepted, in the order they joined the
 * log.
 *
 * **Example** (A fiber of the host's that releases held events every minute)
 *
 * ```ts
 * import { Effect, Schedule } from "effect"
 * import { Quarantine } from "@causalog/sync/hub"
 *
 * export const releasing = Quarantine.releaseDue().pipe(
 *   Effect.tap((ids) => Effect.logInfo(`released ${ids.length} events`)),
 *   Effect.repeat(Schedule.spaced("1 minute"))
 * )
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const releaseDue = (): Effect.Effect<
	ReadonlyArray<string>,
	StorageFailure | ReplicatedEventRefused,
	QuarantineStore | SyncInbox | Sequenced
> =>
	Effect.gen(function* () {
		const quarantine = yield* QuarantineStore
		const now = DateTime.toEpochMillis(yield* DateTime.now)
		const released: Array<string> = []
		let due = (yield* quarantine.list()).filter(
			(entry) => entry.reason === CLOCK_AHEAD && DateTime.toEpochMillis(entry.event.occurredAt) <= now
		)
		// Each round accepts the due events whose parents left the quarantine; a
		// round that accepts none ends it.
		while (due.length > 0) {
			const waiting: typeof due = []
			for (const entry of due) {
				const outcome = yield* accept(entry.event.id).pipe(
					Effect.map(() => "accepted" as const),
					Effect.catchTags({
						ParentStillQuarantined: () => Effect.succeed("waiting" as const),
						// Released meanwhile (a hub command, another pass): nothing to do.
						QuarantinedEventNotFound: () => Effect.succeed("gone" as const),
					})
				)
				if (outcome === "accepted") released.push(entry.event.id)
				else if (outcome === "waiting") waiting.push(entry)
			}
			if (waiting.length === due.length) break
			due = waiting
		}
		return released
	}).pipe(Effect.withSpan("causalog.quarantine.release_due"))
