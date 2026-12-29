/**
 * The ports the stores share with sync: what a store needs to name to take part
 * in replication, without loading the sync client, the push scheduler or the
 * replication stream.
 *
 * Moved here from `SyncClient.ts`, `SyncProtocol.ts` and
 * `EventStore.ts` so the store contract no longer imports the
 * sync modules, which import the store: no store entry point reaches the sync
 * client. Pure moves; every signature is as it was.
 *
 * Exported from `causalog/sync-ports`, which `@causalog/sync` re-exports: the
 * stores implement these ports, and a device or hub talks through them.
 *
 * @module
 */
import { Context, Data, Schema as S } from "effect"

import { EventIdSchema, PayloadNotCanonical } from "./EventHash.js"
import { decodePosition, Position } from "./Position.js"
import {
	BacklinkMissing,
	BacklinkTagInvalid,
	ContentAddressMismatched,
	CausalParentMissing,
	EventNotFound,
	PathAgreementViolated,
	StorageBusy,
	StorageRejected,
	StorageUnreachable,
	type StorageFailure,
	Unauthenticated,
} from "./StoreErrors.js"

import type { DateTime, Effect, Option } from "effect"

import type { EventChain } from "./EventChain.js"
import type { AnyRegistry } from "./EventRegistry.js"
import type { LineageEventFilter } from "./LineageEventFilter.js"
import type { PendingChainsOptions } from "./PendingChains.js"
import type { ReplicatedEventRefused } from "./Replication.js"
import type { PositionFromAnotherInstance } from "./Position.js"

// ============================================================================
// Sync errors
// ============================================================================

/**
 * The hub's own check, or the application's (`Admission.make`'s `checks`,
 * `Admission.refused`), refused an event of the chain, or the parent it
 * follows: `eventId` names the event, `reason` says why. Final.
 *
 * @since 0.1.0
 * @experimental
 */
export class ChainRefused extends /*#__PURE__*/ S.TaggedError<ChainRefused>()("ChainRefused", {
	chainId: S.String.check(S.isUUID()),
	eventId: EventIdSchema,
	reason: S.String,
}) {}

/**
 * Why a chain's structure is broken ({@link ChainMalformed}): an event
 * backlinks one later in the chain (`backlinkBeforeDefinition`), the
 * batch's chains depend on each other in a cycle (`dependencyCycle`), or a
 * second chain of the batch has the same id (`duplicateId`).
 *
 * @since 0.1.0
 * @experimental
 */
export const ChainMalformation = /*#__PURE__*/ S.Literals(["backlinkBeforeDefinition", "dependencyCycle", "duplicateId"])

/** One of {@link ChainMalformation}'s reasons. */
export type ChainMalformation = typeof ChainMalformation.Type

/**
 * The chain's structure is broken, whatever its events hold: `reason` says
 * how ({@link ChainMalformation}), and `eventIndex`, `eventId` and
 * `backlinkKey` name the backlink when one is at fault. The device built it
 * wrong; final.
 *
 * @since 0.1.0
 * @experimental
 */
export class ChainMalformed extends /*#__PURE__*/ S.TaggedError<ChainMalformed>()("ChainMalformed", {
	chainId: S.String.check(S.isUUID()),
	reason: ChainMalformation,
	eventIndex: S.optional(S.Number),
	eventId: S.optional(EventIdSchema),
	backlinkKey: S.optional(S.String),
}) {}

/**
 * The chain depends on another chain of the batch (`dependsOnChainId`) that
 * the hub refused: final, like the chain it depends on.
 *
 * @since 0.1.0
 * @experimental
 */
export class DependencyRefused extends /*#__PURE__*/ S.TaggedError<DependencyRefused>()("DependencyRefused", {
	chainId: S.String.check(S.isUUID()),
	dependsOnChainId: S.String.check(S.isUUID()),
}) {}

/**
 * The chain depends on another chain of the batch (`dependsOnChainId`) the
 * hub has not processed yet: send it again, after `retryAfterMs` when the
 * hub gives it.
 *
 * @since 0.1.0
 * @experimental
 */
export class DependencyPending extends /*#__PURE__*/ S.TaggedError<DependencyPending>()("DependencyPending", {
	chainId: S.String.check(S.isUUID()),
	dependsOnChainId: S.String.check(S.isUUID()),
	retryAfterMs: S.optional(S.Number),
}) {}

/**
 * An event of the chain is of a tag the hub's registry deprecates, and the
 * registry the hub recorded for the device knows the deprecation
 * (`docs/architecture/evolution.md` §2 rule 4): `tag` and `eventId` name it.
 * The whole chain is refused, before its events are judged. Final.
 *
 * @since 0.1.0
 * @experimental
 */
export class DeprecatedEventSubmitted extends /*#__PURE__*/ S.TaggedError<DeprecatedEventSubmitted>()(
	"DeprecatedEventSubmitted",
	{
		chainId: S.String.check(S.isUUID()),
		eventId: EventIdSchema,
		tag: S.String,
	}
) {}

/**
 * Admission: an event of the chain has an actor backlink (`Registry.define`'s
 * `actor`, read from the hub's registry) that is not the authenticated caller's
 * principal of its kind. "Who recorded it" is an authentication check, not
 * authorization's `Forbidden`: the device's events claim another author.
 * Final.
 *
 * @since 0.1.0
 * @experimental
 */
export class AuthorMismatched extends /*#__PURE__*/ S.TaggedError<AuthorMismatched>()("AuthorMismatched", {
	chainId: S.String.check(S.isUUID()),
	eventId: EventIdSchema,
	tag: S.String,
	backlinkKey: S.String,
	/** The principal kind the backlink names (`account`, `person`, `device`, `service`). */
	principal: S.String,
	/** What the event's backlink names. */
	targetId: S.optional(S.String),
}) {}

/**
 * Admission (DR-E): an event of the chain is of a tag the hub's registry
 * gives authoring class `"hub"` (the default): only the hub writes it, so a
 * device's submission holding one is refused. Final.
 *
 * @since 0.1.0
 * @experimental
 */
export class AuthoringClassRefused extends /*#__PURE__*/ S.TaggedError<AuthoringClassRefused>()("AuthoringClassRefused", {
	chainId: S.String.check(S.isUUID()),
	eventId: EventIdSchema,
	tag: S.String,
}) {}

/**
 * Admission (`threat-model.md` §4 row 19, version 7): a backlink of an
 * event of the chain names an event the device cannot use as a parent: one
 * the hub does not hold, or one outside the author's read standing as of the
 * device's last acknowledged sync. The two are answered alike, so admission
 * is no existence oracle; on the hub the first is not stored and the second
 * is quarantined. Final: the device marks the event refused and stops
 * offering it.
 *
 * @since 0.1.0
 * @experimental
 */
export class ParentUnavailable extends /*#__PURE__*/ S.TaggedError<ParentUnavailable>()("ParentUnavailable", {
	chainId: S.String.check(S.isUUID()),
	eventId: EventIdSchema,
	backlinkKey: S.String,
	parentId: EventIdSchema,
}) {}

/**
 * One chain is larger than a batch may be, so no batch can carry it: a chain
 * is never split. The client's verdict (never sent by the server), and final:
 * the chain is parked like a refused one instead of being retried forever.
 *
 * @since 0.1.0
 * @experimental
 */
export class ChainTooLarge extends /*#__PURE__*/ S.TaggedError<ChainTooLarge>()("ChainTooLarge", {
	chainId: S.String.check(S.isUUID()),
	bytes: S.Number,
	maxBytes: S.Number,
}) {}

/**
 * Admission's budgets (`docs/architecture/threat-model.md` §3, DR-22), by name.
 *
 * @since 0.1.0
 * @experimental
 */
export const AdmissionBudgetSchema = /*#__PURE__*/ S.Literals(["bytes", "chainEvents", "chainDepth", "parkedEvents"])

/**
 * One of admission's budgets: bytes a request, events a chain, depth inside a chain, parked events.
 *
 * @since 0.1.0
 * @experimental
 */
export type AdmissionBudget = typeof AdmissionBudgetSchema.Type

/**
 * The whole SubmitBatch was refused, by one of admission's budgets (DR-22):
 * `budget` names it, `limit` is its limit and `count` what the batch counts
 * against it (its bytes, its largest chain, its deepest event, or its parked
 * events). `bytes` and `chains` are the batch's. Nothing was persisted. A
 * client splits the batch and sends the halves; a batch of one chain is
 * {@link ChainTooLarge}.
 *
 * @since 0.1.0
 * @experimental
 */
export class BatchTooLarge extends /*#__PURE__*/ S.TaggedError<BatchTooLarge>()("BatchTooLarge", {
	bytes: S.Number,
	chains: S.Number,
	budget: AdmissionBudgetSchema,
	limit: S.Number,
	count: S.Number,
}) {}

/**
 * What became of a chain, when it was not stored: the hub's chain errors
 * ({@link ChainError}), the device's own {@link ChainTooLarge}, or
 * {@link HubUnreachable} for a chain the device could not send.
 *
 * @since 0.1.0
 * @experimental
 */
export type SyncError = ChainError | ChainTooLarge | HubUnreachable

// ============================================================================
// What the hub answers (`docs/spec/sync-protocol.md`)
// ============================================================================
//
// Declared here, not in `SyncProtocol.ts`, because the {@link Hub} port names
// them and the stores need the port (`SyncInbox.replicateFromRemote`) without
// loading the sync modules (T16; PR128's default: the port lives in core).
// `SyncProtocol.ts` and `SyncRpc.ts` build their request and response schemas
// from these: each is declared once.

/**
 * A `FetchByFilter` named no filter: the hub serves no "everything" page. The
 * caller's mistake; final.
 *
 * @since 0.1.0
 * @experimental
 */
export class FetchFilterMissing extends /*#__PURE__*/ S.TaggedError<FetchFilterMissing>()("FetchFilterMissing", {}) {}

/**
 * The device speaks a protocol version older than the hub still answers:
 * `minimum` is the oldest it does ("update required"). Final for that build.
 *
 * @since 0.1.0
 * @experimental
 */
export class ProtocolTooOld extends /*#__PURE__*/ S.TaggedError<ProtocolTooOld>()("ProtocolTooOld", {
	minimum: S.Number,
}) {}

/**
 * The device speaks a protocol version newer than the hub knows: `maximum` is
 * the newest the hub does. Hubs deploy first, so this is a deployment fault.
 *
 * @since 0.1.0
 * @experimental
 */
export class ProtocolTooNew extends /*#__PURE__*/ S.TaggedError<ProtocolTooNew>()("ProtocolTooNew", {
	maximum: S.Number,
}) {}

/**
 * Refusal of a protocol version outside the hub's window.
 *
 * @since 0.1.0
 * @experimental
 */
export const ProtocolVersionErrorSchema = /*#__PURE__*/ S.Union([ProtocolTooOld, ProtocolTooNew])

/**
 * Auth rejection, as a TYPED failure rather than a defect.
 *
 * It used to die, which made a rejected or expired token indistinguishable
 * from an unreachable server once it reached the client. Those call for
 * opposite responses: unreachable is a state you wait out, denied is a state
 * you act on. A client that cannot tell them apart reports "working offline"
 * forever for a condition no amount of waiting fixes.
 *
 * Deliberately carries no detail about *why* — a caller that cannot present a
 * valid token learns nothing useful from the distinction between "malformed"
 * and "expired", and an unauthenticated peer should not be told which.
 *
 * @since 0.1.0
 * @experimental
 */
export class SyncAuthDenied extends /*#__PURE__*/ S.TaggedError<SyncAuthDenied>()("SyncAuthDenied", {}) {}

/**
 * What a device opens a session with: the protocol version it speaks, its
 * registry's fingerprint and per-tag payload revisions, the id format version
 * it writes, and optionally its origin (a device or replica name).
 *
 * @since 0.1.0
 * @experimental
 */
export const HandshakeRequestSchema = /*#__PURE__*/ S.Struct({
	protocolVersion: S.Number,
	registry: S.Struct({
		fingerprint: S.String,
		revisions: S.Record(S.String, S.Number),
	}),
	idFormat: S.Number,
	origin: S.optional(S.Trimmed.check(S.isNonEmpty())),
}).annotate({
	identifier: "HandshakeRequest",
	title: "Handshake Request",
	description: "Opens a sync session: protocol version, registry fingerprint and revisions, id format",
})

/**
 * A device's handshake, as {@link HandshakeRequestSchema} decodes it.
 *
 * @since 0.1.0
 * @experimental
 */
export type HandshakeRequest = typeof HandshakeRequestSchema.Type

/**
 * Admission's chain budgets as a hub announces them (version 9, #350;
 * DR-22): the most events in one chain, and the most in-chain ancestors on
 * any path to an event of a chain. A device splits what it sends by them.
 *
 * @since 0.1.0
 * @experimental
 */
export const ChainBudgetsSchema = /*#__PURE__*/ S.Struct({
	chainEvents: S.Number,
	chainDepth: S.Number,
}).annotate({
	identifier: "ChainBudgets",
	title: "Chain Budgets",
	description: "The most events in one chain, and the most in-chain ancestors on any path to an event of it",
})

/**
 * A hub's chain budgets, as its handshake gives them: the most events in one chain, and the most in-chain ancestors on
 * any path to one of its events.
 *
 * @since 0.1.0
 * @experimental
 */
export type ChainBudgets = typeof ChainBudgetsSchema.Type

/**
 * The hub's answer: the version the session speaks, the oldest version the hub
 * answers, the hub instance's id and the hub's clock, and (version 4) the
 * hub's alias-map version: how many history rewrites its store holds
 * (`AliasTable`). A device that holds fewer fetches the rest
 * (`FetchAliases`) and applies them before it continues; (version 5) its
 * backup-safe watermark; and (version 9) its chain budgets (#350).
 *
 * @since 0.1.0
 * @experimental
 */
export const HandshakeResponseSchema = /*#__PURE__*/ S.Struct({
	protocolVersion: S.Number,
	minimumVersion: S.Number,
	hubInstance: S.String,
	serverTime: S.DateTimeUtcFromString,
	aliasVersion: S.optional(S.Number),
	/**
	 * Version 5: the hub's backup-safe watermark, a position of the hub store
	 * every backup of `hubInstance` holds (`docs/spec/sync-protocol.md` §4).
	 * Absent from a version 4 answer.
	 */
	backupSafe: S.optional(Position),
	/**
	 * Version 9: the hub's chain budgets (`docs/spec/sync-protocol.md` §4), its
	 * own where it was given them, else DR-22's defaults. Absent from a version
	 * 8 answer: a device that learns none splits by the defaults.
	 */
	budgets: S.optional(ChainBudgetsSchema),
}).annotate({
	identifier: "HandshakeResponse",
	title: "Handshake Response",
	description: "The negotiated protocol version, the hub's minimum, its instance id and clock",
})

/**
 * The hub's answer to a handshake: the protocol version the session speaks, the oldest the hub answers, its instance
 * id, its clock and its chain budgets.
 *
 * @since 0.1.0
 * @experimental
 */
export type HandshakeResponse = typeof HandshakeResponseSchema.Type

/**
 * `FetchAliases` (version 4): the hub's rewrites after the first `after` (its alias-map version as the device holds
 * it).
 *
 * @since 0.1.0
 * @experimental
 */
export const FetchAliasesRequestSchema = /*#__PURE__*/ S.Struct({
	after: S.Number.check(S.isInt(), S.isGreaterThanOrEqualTo(0)),
}).annotate({
	identifier: "FetchAliasesRequest",
	title: "Fetch Aliases Request",
	description: "The hub's history rewrites after the first `after`",
})

/**
 * A `FetchAliases` request: the hub's history rewrites after the alias-map version `after` names.
 *
 * @since 0.1.0
 * @experimental
 */
export type FetchAliasesRequest = typeof FetchAliasesRequestSchema.Type

/**
 * One history rewrite as the hub serves it: its record and its aliases `[old, new]`.
 *
 * @since 0.1.0
 * @experimental
 */
export const WireRewriteSchema = /*#__PURE__*/ S.Struct({
	id: S.String,
	transform: S.String,
	appliedAt: S.Number,
	aliases: S.Array(S.Tuple([EventIdSchema, EventIdSchema])),
}).annotate({ identifier: "Rewrite", title: "Rewrite", description: "A history rewrite and its aliases" })

/**
 * One history rewrite as the hub serves it: its record and its aliases `[old, new]`.
 *
 * @since 0.1.0
 * @experimental
 */
export type WireRewrite = typeof WireRewriteSchema.Type

/**
 * `FetchAliases`' answer: the hub's alias-map version and its rewrites after `after`, oldest first.
 *
 * @since 0.1.0
 * @experimental
 */
export const FetchAliasesResponseSchema = /*#__PURE__*/ S.Struct({
	version: S.Number,
	rewrites: S.Array(WireRewriteSchema),
}).annotate({
	identifier: "FetchAliasesResponse",
	title: "Fetch Aliases Response",
	description: "The hub's alias-map version and the rewrites after the one asked from",
})

/**
 * `FetchAliases`' answer: the hub's alias-map version and the rewrites after the one asked from, oldest first.
 *
 * @since 0.1.0
 * @experimental
 */
export type FetchAliasesResponse = typeof FetchAliasesResponseSchema.Type

/**
 * What the hub did with one event of a pushed chain: `admitted` (stored),
 * `quarantined` (held apart, not served; stored by a later version of the hub)
 * or `refused` (not stored), with an optional reason. An admitted event may
 * carry a `flag` (protocol version 8): `"older than last sync"` when its
 * claimed time is older than the device's last acknowledged sync
 * (`docs/architecture/threat-model.md` §5).
 *
 * @since 0.1.0
 * @experimental
 */
export const EventVerdictSchema = /*#__PURE__*/ S.Struct({
	eventId: EventIdSchema,
	verdict: S.Literals(["admitted", "quarantined", "refused"]),
	reason: S.optional(S.String),
	flag: S.optional(S.String),
}).annotate({
	identifier: "EventVerdict",
	title: "Event Verdict",
	description: "The hub's verdict on one pushed event: admitted, quarantined or refused",
})

/**
 * The hub's verdict on one pushed event: admitted, quarantined or refused.
 *
 * @since 0.1.0
 * @experimental
 */
export type EventVerdict = typeof EventVerdictSchema.Type

/**
 * A hub commit token: the hub store's position after it stored the chain's
 * admitted events (the `CommitToken` shape of `Queries.ts`). The device keeps
 * it in place of its local one for those events.
 *
 * @since 0.1.0
 * @experimental
 */
export const HubCommitTokenSchema = /*#__PURE__*/ S.Struct({
	position: Position,
}).annotate({
	identifier: "HubCommitToken",
	title: "Hub Commit Token",
	description: "The hub store's position after the chain's admitted events",
})

/**
 * A hub commit token: the hub store's position after the chain's admitted events.
 *
 * @since 0.1.0
 * @experimental
 */
export type HubCommitToken = typeof HubCommitTokenSchema.Type

/**
 * The hub's backup-safe watermark as a device records it
 * (`docs/architecture/operations.md` §1): the hub instance that declared it and
 * the position (of that instance's store) every backup of it holds. A device
 * deletes a synced event only when it was acknowledged at or below it, and
 * offers again every synced event above the last one it recorded when it sees
 * a new instance (a restore).
 *
 * @since 0.1.0
 * @experimental
 */
export interface HubWatermark {
	readonly hubInstance: string
	readonly backupSafe: Position
}

/**
 * The hub sequence a hub position (a commit token's, a watermark's) names, or
 * `undefined` when it does not decode. Hub positions are compared only within
 * one hub instance.
 *
 * **Example** (The hub sequence a position names)
 *
 * ```ts
 * import { sequencePosition } from "causalog/store"
 * import { hubSequenceOf } from "causalog/sync-ports"
 *
 * export const seq = hubSequenceOf(sequencePosition(42)) // 42
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const hubSequenceOf = (position: Position): number | undefined => {
	const envelope = decodePosition(position)
	return envelope._tag === "Some" ? envelope.value.seq : undefined
}

/**
 * A chain error a hub answers (`docs/spec/sync-protocol.md` §9.2): its own
 * checks' and the application's refusals, the store's refusals of an event,
 * and the store's failures, without the store's text. `StorageUnreachable`,
 * `StorageBusy` and `DependencyPending` are worth sending again; every other
 * is final. `ChainTooLarge` is the device's own verdict, never on the wire.
 *
 * @since 0.1.0
 * @experimental
 */
export const ChainErrorSchema = /*#__PURE__*/ S.Union([
	ChainRefused,
	ChainMalformed,
	DependencyRefused,
	DependencyPending,
	DeprecatedEventSubmitted,
	Unauthenticated,
	AuthorMismatched,
	AuthoringClassRefused,
	ParentUnavailable,
	PathAgreementViolated,
	BacklinkTagInvalid,
	PayloadNotCanonical,
	ContentAddressMismatched,
	CausalParentMissing,
	BacklinkMissing,
	StorageUnreachable,
	StorageBusy,
	StorageRejected,
	EventNotFound,
])

/**
 * Why the hub refused a chain: one of the errors `ChainErrorSchema` lists.
 *
 * @since 0.1.0
 * @experimental
 */
export type ChainError = typeof ChainErrorSchema.Type

/**
 * The hub's result for one chain of a batch (version 2): the chain's id, one
 * verdict per event, the hub commit token when events were admitted, and the
 * chain-level error when the chain was not stored. A chain refused for good
 * has every event `refused` (reason: the error's tag); a chain the hub could
 * not process now (a retryable error) has no verdicts: its events are neither
 * admitted nor refused, and the device sends them again.
 *
 * @since 0.1.0
 * @experimental
 */
export const ChainResultSchema = /*#__PURE__*/ S.Struct({
	chainId: S.String.check(S.isUUID()),
	verdicts: S.Array(EventVerdictSchema),
	token: S.optional(HubCommitTokenSchema),
	error: S.optional(ChainErrorSchema),
}).annotate({
	identifier: "ChainResult",
	title: "Chain Result",
	description: "The hub's result for one chain: per-event verdicts, the hub commit token, or the chain's error",
})

/**
 * The hub's result for one chain of a batch: per-event verdicts, the hub commit token, or the chain's error.
 *
 * @since 0.1.0
 * @experimental
 */
export type ChainResult = typeof ChainResultSchema.Type

/**
 * What became of one chain the device sent: the hub's result
 * ({@link ChainResult}), or the device's own verdict in the same shape (a chain
 * too large to send, or one not sent), whose `error` may then be any
 * {@link SyncError}. Always names its chain: results are paired by `chainId`,
 * never by position.
 *
 * @since 0.1.0
 * @experimental
 */
export type ChainReply = Omit<ChainResult, "error"> & { readonly error?: SyncError | undefined }

/**
 * One event as received from a remote.
 *
 * **No ancestor closure.** It used to carry one, and the receiver stored it
 * verbatim — which made every local lineage query a restatement of a remote's
 * claim about reachability, and reachability is what selections are built on. The
 * receiver derives its own closure from parents it already holds, so what
 * crosses the wire is only what the event *is*: its content, and the immediate
 * backlinks that content hashes over.
 *
 * Where a caller needs the closure of a *result set* — to know what it is
 * missing before fetching — `FetchByFilter` answers that once for the whole
 * page rather than repeating it per event.
 *
 * @since 0.1.0
 * @experimental
 */
export const FetchEventResponseSchema = /*#__PURE__*/ S.Struct({
	id: EventIdSchema,
	tag: S.Trimmed.check(S.isNonEmpty()),
	payload: S.Unknown,
	occurredAt: S.DateTimeUtcFromString,
	persistedAt: S.DateTimeUtcFromString,
	backlinks: S.Record(S.String, EventIdSchema),
	/**
	 * The payload revision the writer encoded with (`docs/spec/event-id.md` §2),
	 * outside the id's preimage; absent for events stored before it was recorded.
	 */
	rev: S.optional(S.Number),
}).annotate({
	identifier: "FetchEventResponse",
	title: "Fetch Event Response",
	description: "Full event data from remote store",
})

/**
 * One event as the hub serves it: its full content, as the store holds it.
 *
 * @since 0.1.0
 * @experimental
 */
export type FetchEventResponse = typeof FetchEventResponseSchema.Type

/**
 * A seed filter, as `FetchByFilter` carries it and a replication selection
 * (`ReplicationStream.ts`) stores and hashes it: an event tag, a payload
 * predicate (a JSON Logic rule, or `true`), and tag-keyed lineage
 * reachability. The hub rebuilds the typed filter from it.
 *
 * @since 0.1.0
 * @experimental
 */
export const SeedFilterSchema = /*#__PURE__*/ S.Struct({
	eventTag: S.Trimmed.check(S.isNonEmpty()),
	payloadPredicate: S.Unknown,
	tracesTo: S.Record(S.String, S.Array(EventIdSchema)),
}).annotate({
	identifier: "LineageEventFilterWire",
	title: "Lineage Event Filter (Wire Format)",
})

/**
 * A seed filter as code builds it: {@link SeedFilterSchema}'s encoded shape
 * (ids as plain strings).
 *
 * @since 0.1.0
 * @experimental
 */
export type StreamSeed = typeof SeedFilterSchema.Encoded

/**
 * A page of `FetchByFilter`: the events, how many match from the cursor on,
 * the next page's cursor, and the page's ancestor closure.
 *
 * @since 0.1.0
 * @experimental
 */
export const FetchByFilterResponseSchema = /*#__PURE__*/ S.Struct({
	events: S.Array(FetchEventResponseSchema),
	totalCount: S.Number,
	nextCursor: S.optional(S.String),
	/**
	 * Everything this page's events collectively descend from, minus the page
	 * itself — the **ancestor closure of the result set**, deduplicated once.
	 *
	 * A property of the answer rather than of each event in it. Per-event
	 * closures said the same thing many times over: siblings under one survey
	 * share nearly every ancestor, so a page of 100 repeated the same ~30 ids a
	 * hundred times. One union costs the caller nothing extra — the server reads
	 * it off the rows it already fetched, in the same round trip. The receiver
	 * diffs it against local membership to learn what it must fetch before it
	 * can insert anything.
	 *
	 * Deliberately NOT clamped. The events array is, and a silently truncated
	 * closure is exactly the failure mode that made `FetchByFilter`'s limit of
	 * 100 a lossy cap on a request for 200 routes — except here truncation would
	 * cost a missing ancestor rather than a missing route, which is a broken
	 * backlink instead of a short list. The caller bounds the request; the
	 * closure of a bounded page is bounded by DAG depth.
	 */
	ancestorIds: S.Array(EventIdSchema),
}).annotate({
	identifier: "FetchByFilterResponse",
	title: "Fetch By Filter Response",
	description: "A page of events matching the filters, with the page's ancestor closure",
})

/**
 * A page of the events matching the filters, with the page's ancestor closure.
 *
 * @since 0.1.0
 * @experimental
 */
export type FetchByFilterResult = typeof FetchByFilterResponseSchema.Type

// ============================================================================
// Hub port
// ============================================================================

/**
 * The call itself failed — offline, timeout, DNS, a 5xx, a dead socket, an
 * answer that did not decode.
 *
 * Distinct from every {@link SyncError} on purpose: a `SyncError` is the hub's
 * verdict about a chain, this is the absence of any verdict. Folding one into
 * the other is how a server outage used to park a day of fieldwork as if the
 * hub had refused it.
 *
 * @since 0.1.0
 * @experimental
 */
export class HubUnreachable extends /*#__PURE__*/ Data.TaggedError("HubUnreachable")<{
	readonly message: string
	readonly cause?: unknown
}> {}

/**
 * How any call to the hub may fail as a whole: the protocol version refused,
 * the caller not authenticated, or no answer at all.
 *
 * @since 0.1.0
 * @experimental
 */
export type HubCallError = ProtocolTooOld | ProtocolTooNew | SyncAuthDenied | HubUnreachable

/**
 * How reading one event from the hub (`FetchEvent`) fails: the hub does not
 * hold it, the hub's storage failed (without its text), or the call failed
 * as a whole ({@link HubCallError}).
 *
 * @since 0.1.0
 * @experimental
 */
export type HubFetchError = EventNotFound | StorageFailure | HubCallError

/**
 * The hub, as a device sees it: the one port through which a device talks to
 * its hub (`docs/spec/sync-protocol.md`). `HubClient.rpc` implements it over the
 * sync RPCs; tests implement it in process over a `SyncServer`.
 *
 * Lives here, with the store contract, because a store's
 * `SyncInbox.replicateFromRemote` fetches through it and stores must not load
 * the sync modules.
 *
 * @since 0.1.0
 * @experimental
 */
export interface HubService {
	/** Opens a session (`Handshake`): the hub's version window, instance and clock. */
	readonly handshake: (request: HandshakeRequest) => Effect.Effect<HandshakeResponse, HubCallError>

	/**
	 * Pushes chains (`SubmitBatch`, in as many batches as the hub's byte cap
	 * needs): one reply per chain, in the order given, each naming its chain
	 * (`chainId`).
	 *
	 * Fails with {@link HubUnreachable} when the hub gave no answer at all.
	 * Never fabricate per-chain errors for that case: per-chain errors count
	 * against the events, a transport failure must not.
	 */
	readonly submit: (
		chains: ReadonlyArray<EventChain>
	) => Effect.Effect<SubmitReplies, HubUnreachable>

	/** Reads one event (`FetchEvent`), as the hub stored it. */
	readonly fetchEvent: (eventId: string) => Effect.Effect<FetchEventResponse, HubFetchError>

	/**
	 * Reads a page of the events matching any of `seeds` (`FetchByFilter`),
	 * from `cursor` on; the hub clamps `limit` to 1..100. With no seed it
	 * fails with {@link FetchFilterMissing}.
	 */
	readonly fetchByFilter: (
		seeds: ReadonlyArray<StreamSeed>,
		limit: number,
		cursor?: string
	) => Effect.Effect<
		FetchByFilterResult,
		StorageFailure | PositionFromAnotherInstance | FetchFilterMissing | HubCallError
	>

	/**
	 * The hub's history rewrites after the first `after` (`FetchAliases`,
	 * version 4), oldest first, each with its aliases.
	 */
	readonly fetchAliases: (after: number) => Effect.Effect<FetchAliasesResponse, StorageFailure | HubCallError>
}

/**
 * What a `submit` answers: one reply per chain, in the order given, and the
 * hub's backup-safe watermark when the hub sent one (protocol version 5: the
 * last batch's).
 *
 * @since 0.1.0
 * @experimental
 */
export interface SubmitReplies {
	readonly results: ReadonlyArray<ChainReply>
	readonly watermark?: HubWatermark | undefined
}

/**
 * The hub port ({@link HubService}).
 *
 * @since 0.1.0
 * @experimental
 */
export class Hub extends /*#__PURE__*/ Context.Service<Hub, HubService>()("causalog/Hub") {}

// ============================================================================
// Store-side sync views
// ============================================================================

/**
 * An event this device has stopped trying to send, and why.
 *
 * Parking **propagates but does not spread**. If `P` is parked and `C` is an
 * unsynced descendant, submitting `C` earns a `ParentUnavailable` forever, so
 * discovery must skip it — but `C` is not parked: it is not at fault, it has
 * its own attempt count of zero, and it unblocks the instant `P` resolves.
 * Recording the block on `C` would make an unrelated server hiccup look like a
 * hundred broken events.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ParkedEvent {
	readonly id: string
	readonly tag: string
	readonly occurredAt: number
	readonly attempts: number
	readonly lastError: string
	readonly parkedAt: number
}

/**
 * One selector in a progress request: a selection by lineage, optionally narrowed
 * to a span.
 *
 * Time is here rather than in the selection because a selection must be closed
 * under ancestors, and `occurredAt > T` is not. A selector is the pairing, and it
 * is what a *unit of work* is made of — a survey's observations reach by lineage,
 * its GPS trail only by when it happened.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SelectionSelector {
	readonly selection: ReadonlyArray<LineageEventFilter<AnyRegistry>>
	/** Epoch millis, inclusive. Omit for no lower bound. */
	readonly from?: number
	/** Epoch millis, inclusive. Omit for no upper bound. */
	readonly to?: number
}

/**
 * A named group of selectors — one row on a sync surface.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SelectionProgressRequest {
	readonly key: string
	readonly selectors: ReadonlyArray<SelectionSelector>
}

/**
 * How far a selection's locally authored events have gone to the hub.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SelectionProgress {
	/** Locally authored events in this bucket, sent or not. */
	readonly total: number
	readonly sent: number
	readonly pending: number
	/** Pending events parked, or held behind a parked ancestor. */
	readonly blocked: number
	/**
	 * `occurredAt` of the oldest pending event, or `null` when nothing pends.
	 *
	 * What the deadline floor is measured against, so a row can say *when* work
	 * will leave rather than only that it eventually will. Same axis the
	 * scheduler's `olderThan` uses, so the two cannot disagree about which
	 * events have crossed the line.
	 */
	readonly oldestPendingAt: number | null
}

/**
 * What a device has sent and holds pending, per replication request (`buckets`), and for what matched no request
 * (`unmatched`).
 *
 * @since 0.1.0
 * @experimental
 */
export interface SelectionProgressResult {
	readonly buckets: ReadonlyMap<string, SelectionProgress>
	/**
	 * Everything locally authored that matched **no** request.
	 *
	 * Exact set subtraction, computed in the same pass — never a `NOT` filter,
	 * which the filter grammar makes inexpressible by construction (Heyting, not
	 * Boolean) and should stay that way.
	 *
	 * Its meaning is only as good as the request list: pass every unit and this
	 * is the true residual; pass a filtered subset and it silently absorbs the
	 * units you left out. Callers that render it must enumerate exhaustively.
	 */
	readonly unmatched: SelectionProgress
}

/**
 * Result of replicateFromRemote — indicates whether the event was fetched
 * from the remote store or already existed locally.
 *
 * @since 0.1.0
 * @experimental
 */
export type ReplicationResult =
	| { readonly _tag: "Fetched"; readonly event: FetchEventResponse }
	| { readonly _tag: "AlreadyExists"; readonly event: FetchEventResponse }

/**
 * One reason the hub gave for refusing or quarantining a tag's events, or one
 * flag it put on admitted ones (`Flagged`: uploaded all the same, such as
 * `"older than last sync"`), with how many.
 *
 * @since 0.1.0
 * @experimental
 */
export interface VerdictReason {
	readonly outcome: "Refused" | "Quarantined" | "Flagged"
	readonly reason: string
	readonly count: number
}

/**
 * The per-tag {@link VerdictReason}s of `verdicts` (one per refused,
 * quarantined or flagged event), sorted by outcome then reason: the one ordering every
 * store reports.
 *
 * **Example** (The hub's reasons, counted per outcome)
 *
 * ```ts
 * import { verdictReasons } from "causalog/sync-ports"
 *
 * export const reasons = verdictReasons([
 *   { outcome: "Refused", reason: "author mismatch" },
 *   { outcome: "Quarantined", reason: "older than last sync", count: 2 },
 *   { outcome: "Refused", reason: "author mismatch" },
 * ])
 * // [{ outcome: "Quarantined", reason: "older than last sync", count: 2 }, { outcome: "Refused", reason: "author mismatch", count: 2 }]
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const verdictReasons = (
	verdicts: Iterable<{
		readonly outcome: "Refused" | "Quarantined" | "Flagged"
		readonly reason: string
		/** How many events this entry stands for; 1 when absent. */
		readonly count?: number
	}>
): ReadonlyArray<VerdictReason> => {
	const counts = new Map<string, VerdictReason>()
	for (const { outcome, reason, count = 1 } of verdicts) {
		const key = `${outcome}\u0000${reason}`
		const prev = counts.get(key)
		counts.set(key, { outcome, reason, count: (prev?.count ?? 0) + count })
	}
	return [...counts.values()].sort((a, b) =>
		a.outcome === b.outcome ? (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0) : a.outcome < b.outcome ? -1 : 1
	)
}

/**
 * One event tag's share of a store, by sync state. The seven counts partition
 * the tag's events: every event is exactly one of them.
 *
 * @since 0.1.0
 * @experimental
 */
export interface LocalTagStats {
	readonly tag: string
	/** Authored here and acknowledged by the hub. */
	readonly uploaded: number
	/** Authored here, not yet acknowledged, and sendable. */
	readonly pending: number
	/**
	 * Authored here and not sendable: parked after repeated rejection, or
	 * waiting behind a parked ancestor.
	 */
	readonly blocked: number
	/**
	 * Authored here and refused by the hub at admission: not stored there,
	 * never offered again, kept here (sync deletes nothing).
	 */
	readonly refused: number
	/**
	 * Authored here and quarantined by the hub at admission: held apart there
	 * until an authorized hub command decides (DR-26), never offered again.
	 */
	readonly quarantined: number
	/**
	 * Why the tag's refused and quarantined events were, and the flags the hub
	 * put on its uploaded ones (`Flagged`), one entry per outcome and reason
	 * with its count, sorted by outcome then reason.
	 */
	readonly reasons: ReadonlyArray<VerdictReason>
	/** Arrived from another store — never this device's to upload. */
	readonly received: number
	/** Authored here and kept here: a local-only tag, never sent (`LocalOnlyOptions`). */
	readonly localOnly: number
	/**
	 * `occurredAt` (epoch milliseconds) of the oldest of the tag's `pending`
	 * events, or `null` when none pends. Blocked events are not counted: they
	 * are not leaving until what holds them resolves.
	 */
	readonly oldestPendingAt: number | null
}

// ============================================================================
// Sync ports: the sync members of a store (T28, part 3)
// ============================================================================

/**
 * What became of events a device sent, as the hub's verdicts say:
 *
 * - `Synced`: admitted (stored by the hub). They leave the pending events;
 *   `token`, the hub commit token of their chain, becomes the store's
 *   {@link SyncStatus} `hubToken`, so a read `{ after: token }` against the
 *   hub sees them (read-your-writes after sync).
 * - `Refused`: not stored by the hub, for `reason`.
 * - `Quarantined`: held apart by the hub, for `reason`, until an authorized
 *   hub command decides (DR-26).
 *
 * A `Synced` outcome may carry the hub's `flag` on the events (`"older than
 * last sync"`): they are uploaded all the same, and `syncProgress` counts them
 * under `reasons` as `Flagged`.
 *
 * Refused and quarantined events leave the pending events too, so they are
 * never offered again; they stay stored here, marked (sync deletes nothing),
 * and `syncProgress` counts them with their reasons. A retryable answer is no
 * outcome: nothing is recorded and the events stay pending.
 *
 * @since 0.1.0
 * @experimental
 */
export type SyncOutcome =
	| { readonly _tag: "Synced"; readonly token?: HubCommitToken | undefined; readonly flag?: string | undefined }
	| { readonly _tag: "Refused"; readonly reason: string }
	| { readonly _tag: "Quarantined"; readonly reason: string }

/**
 * The outbound queue: the events authored here that are still to be sent, as
 * chains, and the record of what became of those sent. A store's layer
 * provides it when the store keeps such a queue (Postgres only through
 * `Postgres.layerQueue`).
 *
 * @since 0.1.0
 * @experimental
 */
export class SyncQueue extends /*#__PURE__*/ Context.Service<
	SyncQueue,
	{
		/**
		 * The pending events (authored here, not received from a remote, not
		 * local-only, and with no outcome recorded) as chains ready to send:
		 * each chain is causally closed over its pending ancestors and lists
		 * its events in topological order. `options` narrows the selection to
		 * the pending events a filter matches (and their pending ancestors) and
		 * bounds it by a time window and a batch budget
		 * ({@link PendingChainsOptions}).
		 */
		readonly getPendingChains: (
			origin: string,
			options?: PendingChainsOptions
		) => Effect.Effect<ReadonlyArray<EventChain>, StorageFailure>

		/**
		 * Records the outcome of sending these events ({@link SyncOutcome}),
		 * atomically: all of them or none. `Synced` applies to any event
		 * authored here and replaces an earlier `Refused` or `Quarantined`;
		 * `Refused` and `Quarantined` apply only to events still unsynced (a
		 * synced event stays synced). An id the store does not hold, of a
		 * replicated event or of a local-only event, is ignored. A `Synced`
		 * token is recorded even when no id is.
		 */
		readonly recordSyncOutcome: (
			eventIds: ReadonlyArray<string>,
			outcome: SyncOutcome
		) => Effect.Effect<void, StorageFailure>

		/**
		 * The sync state of every event authored here that the store keeps one
		 * for, by id ({@link AuthoredSyncState}): what `Export.run` writes into
		 * each line (BK01). Local-only and received events are absent; so is an
		 * uploaded event on a store that keeps no state for it (Postgres, unless
		 * the hub flagged it). Without it, an export knows only the pending
		 * events (`getPendingChains`).
		 */
		readonly authoredStates?: () => Effect.Effect<ReadonlyMap<string, AuthoredSyncState>, StorageFailure>
	}
>()("causalog/SyncQueue") {}

/**
 * Where an event authored here stands with the hub (BK01: what an export carries and an import restores):
 * still to send (`pending`), acknowledged (`uploaded`, with the hub's `flag` when it put one), or refused or
 * quarantined at admission, with the hub's reason.
 *
 * @since 0.1.0
 * @experimental
 */
export type AuthoredSyncState =
	| { readonly state: "pending" }
	| { readonly state: "uploaded"; readonly flag?: string | undefined }
	| { readonly state: "refused"; readonly reason: string }
	| { readonly state: "quarantined"; readonly reason: string }

/**
 * Options of `SyncInbox.insertReplicatedEvents`.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ReplicatedInsertOptions {
	/**
	 * Events to hold as authored here, in the sync state given, not as received (`Import.run`, BK01). An
	 * uploaded event is held as synced with its hub position unknown, so it counts as not yet backed up.
	 */
	readonly authored?: ReadonlyMap<string, AuthoredSyncState> | undefined
}

/**
 * The inbound side: events received from a remote, checked before they are held.
 *
 * @since 0.1.0
 * @experimental
 */
export class SyncInbox extends /*#__PURE__*/ Context.Service<
	SyncInbox,
	{
		/**
		 * Holds the event `eventId` locally: `AlreadyExists` when the store
		 * holds it, else `Fetched` after the {@link Hub} served it, its
		 * parents first, and `insertReplicatedEvent` stored it (with that
		 * member's checks). A failed fetch fails with the hub's answer as it
		 * came ({@link HubFetchError}): an event the hub does not hold, its
		 * own storage failure, or no answer at all.
		 */
		readonly replicateFromRemote: (
			eventId: string
		) => Effect.Effect<ReplicationResult, StorageFailure | ReplicatedEventRefused | HubFetchError, Hub>

		/**
		 * Stores an event received from a remote, which is untrusted. Fails,
		 * storing nothing, with `PayloadNotCanonical` when the event breaks the
		 * canonical-form rules (`docs/spec/event-id.md` §6),
		 * `ContentAddressMismatched` when its content does not hash to its id,
		 * `CausalParentMissing` when a parent is not held, and
		 * `BacklinkTagInvalid` when a parent's tag is not one the registry
		 * declares for that backlink key; these checks run before the "already
		 * held" shortcut. The event's ancestors are derived from its parents,
		 * never taken from the sender. An event of a tag the registry does not
		 * declare, or of a recorded `rev` newer than it knows, is stored
		 * encoded: reads skip it and report it (`UNKNOWN_TAG`,
		 * `NEWER_REVISION`), sync serves it as stored
		 * (`docs/architecture/evolution.md` §2 rule 2).
		 */
		readonly insertReplicatedEvent: (
			event: FetchEventResponse
		) => Effect.Effect<void, StorageFailure | ReplicatedEventRefused>

		/**
		 * Stores a chain of events received from a remote, in one transaction:
		 * the checks of {@link insertReplicatedEvent} run on every event in
		 * order, an event's parents being the events before it in `events` or
		 * stored ones (read in one lookup). The first event that fails them
		 * fails the call with its refusal, and nothing of the chain is stored;
		 * events already held are ignored. `insertReplicatedEvent` is this
		 * member with one event.
		 *
		 * The store holds its write lock (Postgres: the append lock) for the
		 * whole batch, so a caller bounds its size: the hub passes at most
		 * `maxEventsPerBatch` (500) events per call.
		 *
		 * `options.authored` names events to hold as authored here, each in its
		 * sync state ({@link AuthoredSyncState}), as `Import.run` restores them
		 * (BK01): a pending one is offered to the hub like one appended here, an
		 * uploaded one is synced with its hub position unknown, a refused or
		 * quarantined one keeps its verdict and reason. An event of a local-only
		 * tag stays local-only, and an event already held keeps its state. A
		 * store that keeps no outbound queue (Postgres without `syncQueue`)
		 * ignores it; Postgres keeps no state for an uploaded event without a
		 * flag, so it holds that one as it holds a received one.
		 */
		readonly insertReplicatedEvents: (
			events: ReadonlyArray<FetchEventResponse>,
			options?: ReplicatedInsertOptions
		) => Effect.Effect<void, StorageFailure | ReplicatedEventRefused>
	}
>()("causalog/SyncInbox") {}

/**
 * The hub's backup-safe watermark as this device last recorded it
 * (`docs/architecture/operations.md` §1). Device stores provide it (memory,
 * key-value, SQLite); with it, `Prunable.deleteEvents` refuses a synced event
 * not yet below the watermark (`ABOVE_BACKUP_WATERMARK`).
 *
 * The store keeps, per synced event, the hub sequence of the commit token it
 * was acknowledged with (`SyncOutcome`'s `token`), and one watermark: the
 * hub instance and the highest backup-safe sequence it declared.
 *
 * @since 0.1.0
 * @experimental
 */
export class SyncWatermark extends /*#__PURE__*/ Context.Service<
	SyncWatermark,
	{
		/**
		 * Records a watermark the hub declared (in a handshake or a
		 * `SubmitBatch` answer), atomically:
		 *
		 * - the first one, or one of the instance already recorded, is kept if
		 *   it is higher than the recorded one (a watermark never moves back);
		 * - one of **another instance** is a restore: every synced event that
		 *   was not at or below the recorded watermark (or that no token placed)
		 *   is pending again, to be offered to the restored hub, and every one
		 *   that was is kept as below every watermark from now on (the restored
		 *   hub holds it). Then the new watermark replaces the old.
		 *
		 * Returns how many events are pending again (0 but on a restore).
		 */
		readonly recordWatermark: (watermark: HubWatermark) => Effect.Effect<number, StorageFailure>

		/** The watermark last recorded, or none before the first. */
		readonly watermark: () => Effect.Effect<Option.Option<HubWatermark>, StorageFailure>
	}
>()("causalog/SyncWatermark") {}

/**
 * What the store holds by sync state.
 *
 * @since 0.1.0
 * @experimental
 */
export class SyncStatus extends /*#__PURE__*/ Context.Service<
	SyncStatus,
	{
		/**
		 * What the store holds, per event tag, by sync state
		 * ({@link LocalTagStats}), counted without reading any payload.
		 */
		readonly syncProgress: () => Effect.Effect<ReadonlyArray<LocalTagStats>, StorageFailure>

		/**
		 * The hub commit token last recorded with a `Synced` outcome
		 * ({@link SyncOutcome}), or none before the first: read the hub
		 * `{ after: token }` to see everything this device has had admitted.
		 */
		readonly hubToken: () => Effect.Effect<Option.Option<HubCommitToken>, StorageFailure>
	}
>()("causalog/SyncStatus") {}

/**
 * A device's registry as the hub knows it: its fingerprint and, per tag, the
 * index of its current payload revision (the handshake's `registry`).
 *
 * @since 0.1.0
 * @experimental
 */
export interface DeviceRegistry {
	readonly fingerprint: string
	readonly revisions: Readonly<Record<string, number>>
}

/**
 * What the hub recorded of one device (`origin`): the last hub position it
 * acknowledged to that device; the registry the device last **presented** in
 * a handshake (a claim, never trusted); and the registry the hub **recorded**
 * for it at its last acknowledged sync, which only moves forward
 * (`docs/architecture/evolution.md` §2, rule 4). Admission judges the
 * device's write relation and standing as of `position`
 * (`docs/architecture/threat-model.md` §3, "As of when"), and its deprecated
 * tags by the recorded registry: what the hub issued or recorded, which the
 * device cannot forge.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DeviceRecord {
	readonly origin: string
	/** The acknowledged position, as the hub store's sequence number. */
	readonly sequence: number
	/** The same position as the hub commit token carried it. */
	readonly position: Position
	/** The device's recorded registry fingerprint, once one is recorded. */
	readonly fingerprint?: string | undefined
	/** The recorded registry's revisions, beside its fingerprint. */
	readonly revisions?: Readonly<Record<string, number>> | undefined
	/** When the recorded registry was last confirmed by an acknowledged sync, in epoch milliseconds. */
	readonly seenAt?: number | undefined
	/** The registry the device presented in its last handshake: what it claims, not what the hub recorded. */
	readonly presented?: DeviceRegistry | undefined
	/** When the position was last moved, in epoch milliseconds. */
	readonly acknowledgedAt: number
}

/**
 * The hub's ledger of devices: per `origin`, the last position the hub
 * acknowledged to it and the registry it recorded for it. A store a
 * hub runs on keeps it beside its events (a table of its own on the SQL
 * stores, its own keys on the key-value store); every store layer that
 * provides {@link SyncInbox} provides it.
 *
 * @since 0.1.0
 * @experimental
 */
export class DeviceLedger extends /*#__PURE__*/ Context.Service<
	DeviceLedger,
	{
		/** The device's record; none when the hub never recorded anything of it. */
		readonly device: (origin: string) => Effect.Effect<Option.Option<DeviceRecord>, StorageFailure>
		/**
		 * Records that the hub acknowledged `position` (numbered `sequence`) to
		 * the device. Never moves a recorded position backwards: an older one
		 * changes nothing.
		 */
		readonly acknowledge: (
			origin: string,
			acknowledged: { readonly sequence: number; readonly position: Position }
		) => Effect.Effect<void, StorageFailure>
		/**
		 * Keeps the registry the device presented in a handshake (replacing the
		 * one it presented before); creates the record at position 0 when the
		 * device has none. Nothing judges a device by it until the hub records it.
		 */
		readonly present: (origin: string, registry: DeviceRegistry) => Effect.Effect<void, StorageFailure>
		/**
		 * Records the device's registry, seen at `seenAt` (epoch milliseconds);
		 * creates the record at position 0 when the device has none. The hub
		 * calls it only with a registry at or after the recorded one.
		 */
		readonly record: (
			origin: string,
			registry: DeviceRegistry,
			seenAt: number
		) => Effect.Effect<void, StorageFailure>
		/** Every device whose recorded registry was seen at or after `since` (epoch milliseconds). */
		readonly seenSince: (since: number) => Effect.Effect<ReadonlyArray<DeviceRecord>, StorageFailure>
	}
>()("causalog/DeviceLedger") {}

/**
 * An event admission quarantined (`docs/architecture/threat-model.md`
 * §3): the event as the device pushed it, why it was held back, which device
 * pushed it and when the hub received it.
 *
 * @since 0.1.0
 * @experimental
 */
export interface QuarantinedEvent {
	/** The event exactly as pushed; its `persistedAt` is `receivedAt`. */
	readonly event: FetchEventResponse
	readonly reason: string
	/** The pushing device's `origin`. */
	readonly origin: string
	readonly receivedAt: DateTime.Utc
}

/**
 * The hub's quarantine: events admission held back, kept **apart from
 * the log** (a table of its own on the SQL stores, its own records on the
 * memory and key-value stores), so no read of the log (`query`, `count`,
 * `subscribe`, `readRange`, the sync fetches) can see them. Accepting one
 * stores it in the log as a new arrival; rejecting one records a rejection;
 * both release it from here (`Quarantine` of `@causalog/sync/hub`). Every
 * store layer that provides {@link SyncInbox} provides it.
 *
 * @since 0.1.0
 * @experimental
 */
export class QuarantineStore extends /*#__PURE__*/ Context.Service<
	QuarantineStore,
	{
		/** Holds an event back. One already held keeps its first record. */
		readonly hold: (entry: QuarantinedEvent) => Effect.Effect<void, StorageFailure>
		/** The held event of this id; none when it is not held. */
		readonly get: (eventId: string) => Effect.Effect<Option.Option<QuarantinedEvent>, StorageFailure>
		/** Every held event, oldest received first (then by id). */
		readonly list: () => Effect.Effect<ReadonlyArray<QuarantinedEvent>, StorageFailure>
		/** Releases the held event of this id; nothing when it is not held. */
		readonly release: (eventId: string) => Effect.Effect<void, StorageFailure>
	}
>()("causalog/QuarantineStore") {}

/**
 * The key-value surface `StreamState.layerKv` (`@causalog/sync/device`) reads and writes.
 * `@causalog/kv` adapts its backing to it (`streamStateBacking`), so a device
 * on the key-value store keeps replication state in the same backing.
 *
 * @since 0.1.0
 * @experimental
 */
export interface StreamStateKV {
	readonly getString: (key: string) => Option.Option<string>
	readonly set: (key: string, value: string) => void
	/** Deletes the key; returns whether it existed. */
	readonly remove: (key: string) => boolean
	readonly getAllKeys: () => ReadonlyArray<string>
}
