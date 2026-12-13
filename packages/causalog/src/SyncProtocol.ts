/**
 * SyncProtocol Module
 *
 * Defines the RPC contract between sync client and server.
 * Includes error types, request/response schemas, and protocol utilities.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Schema as S } from "effect"

import { EventChainSchema } from "./EventChain.js"
import { EventIdSchema } from "./EventHash.js"
import { ID_FORMAT_VERSION } from "./Migrations.js"
import { describe as describeRegistry, fingerprint as registryFingerprint } from "./Registry.js"
import { Position } from "./Position.js"
import {
	AuthorizationError,
	BacklinkTagMismatchError,
	ChainValidationError,
	EventNotFoundInRemoteError,
	MissingParentError,
	PendingDependencyError,
	SyncErrorSchema,
	SyncPersistenceError,
} from "./SyncPorts.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { SyncError } from "./SyncPorts.js"

// ============================================================================
// Protocol version (`docs/spec/sync-protocol.md`, DR-21)
// ============================================================================

/**
 * The sync protocol version this code speaks (`docs/spec/sync-protocol.md`).
 * Every change to the wire edits the spec and bumps it in the same pull request.
 */
export const PROTOCOL_VERSION = 2

/**
 * The oldest protocol version a hub of this code still answers: the current and
 * the previous version (DR-21), never below 1.
 */
export const MINIMUM_PROTOCOL_VERSION = 1

/**
 * The request header that carries the protocol version on every RPC but
 * `Handshake` (which carries it in its body). Like the RPC marker header it
 * rides in the RPC envelope's headers, so it reaches the server's middleware
 * whatever the transport.
 */
export const SYNC_PROTOCOL_HEADER = "x-causalog-protocol"

/**
 * The device speaks a protocol version older than the hub still answers:
 * `minimum` is the oldest it does ("update required"). Final for that build.
 */
export class ProtocolTooOld extends S.TaggedError<ProtocolTooOld>()("ProtocolTooOld", {
	minimum: S.Number,
}) {}

/**
 * The device speaks a protocol version newer than the hub knows: `maximum` is
 * the newest the hub does. Hubs deploy first, so this is a deployment fault.
 */
export class ProtocolTooNew extends S.TaggedError<ProtocolTooNew>()("ProtocolTooNew", {
	maximum: S.Number,
}) {}

/** Refusal of a protocol version outside the hub's window. */
export const ProtocolVersionErrorSchema = S.Union([ProtocolTooOld, ProtocolTooNew])

/**
 * Checks a requested version against the window
 * [`MINIMUM_PROTOCOL_VERSION`, `PROTOCOL_VERSION`]. A missing or non-integer
 * version is older than every version (`ProtocolTooOld`).
 */
export const checkProtocolVersion = (
	version: number | undefined
): ProtocolTooOld | ProtocolTooNew | undefined =>
	version === undefined || !Number.isInteger(version) || version < MINIMUM_PROTOCOL_VERSION
		? new ProtocolTooOld({ minimum: MINIMUM_PROTOCOL_VERSION })
		: version > PROTOCOL_VERSION
			? new ProtocolTooNew({ maximum: PROTOCOL_VERSION })
			: undefined

/** Reads the version header's value: a decimal integer, or `undefined`. */
export const parseProtocolHeader = (value: string | undefined): number | undefined =>
	value !== undefined && /^[0-9]{1,9}$/.test(value.trim()) ? Number(value.trim()) : undefined

// ============================================================================
// Handshake
// ============================================================================

/**
 * What a device opens a session with: the protocol version it speaks, its
 * registry's fingerprint and per-tag payload revisions, the id format version
 * it writes, and optionally its origin (a device or replica name).
 */
export const HandshakeRequestSchema = S.Struct({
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

export type HandshakeRequest = typeof HandshakeRequestSchema.Type

/**
 * The hub's answer: the version the session speaks, the oldest version the hub
 * answers, the hub instance's id and the hub's clock.
 */
export const HandshakeResponseSchema = S.Struct({
	protocolVersion: S.Number,
	minimumVersion: S.Number,
	hubInstance: S.String,
	serverTime: S.DateTimeUtcFromString,
}).annotate({
	identifier: "HandshakeResponse",
	title: "Handshake Response",
	description: "The negotiated protocol version, the hub's minimum, its instance id and clock",
})

export type HandshakeResponse = typeof HandshakeResponseSchema.Type

/** A device's handshake for `registry` at this code's protocol and id format versions. */
export const handshakeRequest = (
	registry: SealedEventRegistry,
	origin?: string
): HandshakeRequest => ({
	protocolVersion: PROTOCOL_VERSION,
	registry: {
		fingerprint: registryFingerprint(registry),
		revisions: Object.fromEntries(
			Object.entries(describeRegistry(registry)).map(([tag, d]) => [tag, d.revision])
		),
	},
	idFormat: ID_FORMAT_VERSION,
	...(origin === undefined ? {} : { origin }),
})

// ============================================================================
// Error Types
// ============================================================================

/**
 * The whole SubmitBatch was refused for its size: its chains' encoding is
 * `bytes`, over the server's `maxBytes`.
 * Nothing was persisted. A client splits the batch and sends the halves; a
 * batch of one chain is {@link ChainTooLargeError}.
 */
export class BatchTooLargeError extends S.TaggedError<BatchTooLargeError>()("BatchTooLargeError", {
	bytes: S.Number,
	maxBytes: S.Number,
	chains: S.Number,
}) {}

// ============================================================================
// Batch size
// ============================================================================

/**
 * The largest SubmitBatch, in bytes of its chains' JSON encoding: 4 MiB, under
 * the 6 MB request limit common to serverless hosts, with room for the envelope. The server refuses
 * more with {@link BatchTooLargeError}; clients split their batches below it.
 */
export const SYNC_MAX_BATCH_BYTES = 4 * 1024 * 1024

const encodeChain = S.encodeSync(EventChainSchema)

/** UTF-8 length of a string without encoding it (not every runtime has `Buffer`). */
const utf8Length = (text: string): number =>
	text.length +
	(text.match(/[\u0080-\u07FF]/g)?.length ?? 0) +
	2 * (text.match(/[\u0800-\uD7FF\uE000-\uFFFF]/g)?.length ?? 0) +
	// A surrogate pair is two UTF-16 units and four bytes.
	2 * (text.match(/[\uD800-\uDBFF]/g)?.length ?? 0)

/** A chain's size on the wire: the UTF-8 bytes of its JSON encoding. */
export const encodedChainBytes = (chain: typeof EventChainSchema.Type): number =>
	utf8Length(JSON.stringify(encodeChain(chain)))

/** A batch's size on the wire: its chains, plus the array's commas and brackets. */
export const encodedBatchBytes = (chains: ReadonlyArray<typeof EventChainSchema.Type>): number =>
	chains.reduce((total, chain) => total + encodedChainBytes(chain), 0) + chains.length + 1

/** A chain with its measured size, as {@link splitByBytes} groups them. */
export interface SizedChain<C> {
	readonly chain: C
	readonly index: number
	readonly bytes: number
}

/**
 * Groups chains, in order, into batches of at most `maxBytes` (each chain's
 * bytes plus one separator, plus the brackets). A chain that alone exceeds the
 * cap goes to `oversized` instead: no batch can carry it. `index` is the
 * chain's position in the input, so results can be put back in order.
 */
export const splitByBytes = <C>(
	chains: ReadonlyArray<C>,
	maxBytes: number,
	bytesOf: (chain: C) => number
): {
	readonly batches: ReadonlyArray<ReadonlyArray<SizedChain<C>>>
	readonly oversized: ReadonlyArray<SizedChain<C>>
} => {
	const sized = chains.map((chain, index) => ({ chain, index, bytes: bytesOf(chain) + 1 }))
	const fits = (c: SizedChain<C>) => c.bytes + 1 <= maxBytes
	const grouped = sized.filter(fits).reduce<{
		readonly done: ReadonlyArray<ReadonlyArray<SizedChain<C>>>
		readonly open: ReadonlyArray<SizedChain<C>>
		readonly openBytes: number
	}>((acc, c) => (acc.open.length > 0 && acc.openBytes + c.bytes > maxBytes ? { done: [...acc.done, acc.open], open: [c], openBytes: 1 + c.bytes } : { done: acc.done, open: [...acc.open, c], openBytes: acc.openBytes + c.bytes }), { done: [], open: [], openBytes: 1 })
	return {
		batches: grouped.open.length > 0 ? [...grouped.done, grouped.open] : grouped.done,
		oversized: sized.filter((c) => !fits(c)).map((c) => ({ ...c, bytes: c.bytes - 1 })),
	}
}

// ============================================================================
// Request Schemas
// ============================================================================

/**
 * Request to submit a single chain for synchronization.
 */
export const SubmitChainRequestSchema = S.Struct({
	chain: EventChainSchema,
	clientSequence: S.Number,
}).annotate({
	identifier: "SubmitChainRequest",
	title: "Submit Chain Request",
	description: "Request to synchronize a single event chain to the server",
})

export type SubmitChainRequest = typeof SubmitChainRequestSchema.Type

/**
 * Request to submit multiple chains as a batch.
 *
 * Batch submission allows the server to handle cross-chain dependencies
 * within the batch by processing chains in topological order.
 */
/**
 * Authorization metadata attached to sync requests.
 *
 * This is an opaque bag at the protocol level - the application
 * defines the concrete schema and uses it in both client enricher
 * and server gatekeeper.
 */
export const AuthzMetadataSchema = S.Record(S.String, S.Unknown).annotate({
	identifier: "AuthzMetadata",
	title: "Authorization Metadata",
	description: "Opaque authorization metadata attached by client, validated by server",
})

export type AuthzMetadata = typeof AuthzMetadataSchema.Type

export const SubmitBatchRequestSchema = S.Struct({
	chains: S.Array(EventChainSchema),
	deviceId: S.Trimmed.check(S.isNonEmpty()),
	authzMetadata: S.optional(AuthzMetadataSchema),
	pendingEventCount: S.optional(S.Number),
	lastSyncedAt: S.optional(S.DateTimeUtcFromString),
}).annotate({
	identifier: "SubmitBatchRequest",
	title: "Submit Batch Request",
	description: "Request to synchronize multiple event chains to the server",
})

export type SubmitBatchRequest = typeof SubmitBatchRequestSchema.Type

// ============================================================================
// Response Schemas (version 2)
// ============================================================================

/**
 * What the hub did with one event of a pushed chain: `admitted` (stored),
 * `quarantined` (held apart, not served; stored by a later version of the hub)
 * or `refused` (not stored), with an optional reason.
 */
export const EventVerdictSchema = S.Struct({
	eventId: EventIdSchema,
	verdict: S.Literals(["admitted", "quarantined", "refused"]),
	reason: S.optional(S.String),
}).annotate({
	identifier: "EventVerdict",
	title: "Event Verdict",
	description: "The hub's verdict on one pushed event: admitted, quarantined or refused",
})

export type EventVerdict = typeof EventVerdictSchema.Type

/**
 * A hub commit token: the hub store's position after it stored the chain's
 * admitted events (the `CommitToken` shape of `Queries.ts`). The device keeps
 * it in place of its local one for those events.
 */
export const HubCommitTokenSchema = S.Struct({
	position: Position,
}).annotate({
	identifier: "HubCommitToken",
	title: "Hub Commit Token",
	description: "The hub store's position after the chain's admitted events",
})

export type HubCommitToken = typeof HubCommitTokenSchema.Type

/**
 * A chain error a version 2 hub answers (`docs/spec/sync-protocol.md` §9.2):
 * `DuplicateChainError` is gone (a resent chain is acknowledged) and
 * `ChainTooLargeError` is the device's own verdict, never on the wire.
 */
export const ChainErrorSchema = S.Union([
	ChainValidationError,
	MissingParentError,
	BacklinkTagMismatchError,
	PendingDependencyError,
	SyncPersistenceError,
	AuthorizationError,
	EventNotFoundInRemoteError,
])

export type ChainError = typeof ChainErrorSchema.Type

/**
 * The hub's result for one chain of a batch (version 2): the chain's id, one
 * verdict per event, the hub commit token when events were admitted, and the
 * chain-level error when the chain was not stored. A chain refused for good
 * has every event `refused` (reason: the error's tag); a chain the hub could
 * not process now (a retryable error) has no verdicts: its events are neither
 * admitted nor refused, and the device sends them again.
 */
export const ChainResultSchema = S.Struct({
	chainId: S.String.check(S.isUUID()),
	verdicts: S.Array(EventVerdictSchema),
	token: S.optional(HubCommitTokenSchema),
	error: S.optional(ChainErrorSchema),
}).annotate({
	identifier: "ChainResult",
	title: "Chain Result",
	description: "The hub's result for one chain: per-event verdicts, the hub commit token, or the chain's error",
})

export type ChainResult = typeof ChainResultSchema.Type

/**
 * Response to a batch submission (version 2): one result per chain, **in the
 * request's order**, each naming its chain.
 */
export const SubmitBatchResponseV2Schema = S.Struct({
	results: S.Array(ChainResultSchema),
	serverTime: S.DateTimeUtcFromString,
}).annotate({
	identifier: "SubmitBatchResponse",
	title: "Submit Batch Response",
	description: "One result per chain of the batch, in the request's order",
})

export type SubmitBatchResponseV2 = typeof SubmitBatchResponseV2Schema.Type

// ============================================================================
// Version 1 response shapes (answered to version 1 devices, `docs/spec/sync-protocol.md` §13)
// ============================================================================

/**
 * Version 1's acknowledgment of a stored chain. A version 2 hub answers it only
 * to a version 1 device.
 */
export const ChainAckSchema = S.Struct({
	chainId: S.String.check(S.isUUID()),
	serverSequence: S.Number,
	persistedAt: S.DateTimeUtcFromString,
	eventCount: S.Number,
}).annotate({
	identifier: "ChainAck",
	title: "Chain Acknowledgment (v1)",
	description: "Version 1: confirmation that a chain was persisted",
})

export type ChainAck = typeof ChainAckSchema.Type

/** Version 1's result of one chain: an `Ack`, or an `Error` with any version 1 chain error. */
export const ChainResultV1Schema = S.Union([
	S.Struct({
		_tag: S.Literal("Ack"),
		ack: ChainAckSchema,
	}),
	S.Struct({
		_tag: S.Literal("Error"),
		error: SyncErrorSchema,
	}),
]).annotate({
	identifier: "ChainResultV1",
	title: "Chain Result (v1)",
	description: "Version 1: the result of one chain, Ack or Error",
})

export type ChainResultV1 = typeof ChainResultV1Schema.Type

/** Version 1's batch response: results in the hub's processing order. */
export const SubmitBatchResponseV1Schema = S.Struct({
	results: S.Array(ChainResultV1Schema),
	serverTime: S.DateTimeUtcFromString,
}).annotate({
	identifier: "SubmitBatchResponseV1",
	title: "Submit Batch Response (v1)",
	description: "Version 1: one result per chain",
})

export type SubmitBatchResponseV1 = typeof SubmitBatchResponseV1Schema.Type

/**
 * What `SubmitBatch` answers: the version 2 shape, or the version 1 shape to a
 * version 1 device (the hub answers the version the request names).
 */
export const SubmitBatchResponseSchema = S.Union([
	SubmitBatchResponseV2Schema,
	SubmitBatchResponseV1Schema,
])

export type SubmitBatchResponse = typeof SubmitBatchResponseSchema.Type

/** Whether a `SubmitBatch` answer is in the version 2 shape. */
export const isSubmitBatchResponseV2 = (
	response: SubmitBatchResponse
): response is SubmitBatchResponseV2 => response.results.every((r) => !("_tag" in r))

// ============================================================================
// FetchEvent Schemas
// ============================================================================

/**
 * Request to fetch a single event by ID from a remote store.
 */
export const FetchEventRequestSchema = S.Struct({
	eventId: EventIdSchema,
}).annotate({
	identifier: "FetchEventRequest",
	title: "Fetch Event Request",
	description: "Request to fetch a single event from a remote store",
})

export type FetchEventRequest = typeof FetchEventRequestSchema.Type
// ============================================================================
// Protocol Utilities
// ============================================================================

/**
 * Utilities for working with sync protocol types.
 */
// eslint-disable-next-line @typescript-eslint/no-namespace -- companion namespace for type helpers/utilities
export namespace SyncProtocol {
	/**
	 * Whether the device should send a chain again after this error: the hub's
	 * own transient failure, or a dependency still in flight.
	 */
	export const isRetryable = (error: SyncError): boolean => {
		switch (error._tag) {
			case "SyncPersistenceError":
				return error.retryable
			case "PendingDependencyError":
				return true
			case "ChainValidationError":
			case "MissingParentError":
			case "BacklinkTagMismatchError":
			case "DuplicateChainError":
			case "AuthorizationError":
			case "EventNotFoundInRemoteError":
			case "ChainTooLargeError":
				return false
		}
	}
}
