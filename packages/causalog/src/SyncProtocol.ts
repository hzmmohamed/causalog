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
import { ChainValidationError, MissingParentError, SyncErrorSchema, SyncPersistenceError } from "./SyncPorts.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { SyncError } from "./SyncPorts.js"

// ============================================================================
// Protocol version (`docs/spec/sync-protocol.md`, DR-21)
// ============================================================================

/**
 * The sync protocol version this code speaks (`docs/spec/sync-protocol.md`).
 * Every change to the wire edits the spec and bumps it in the same pull request.
 */
export const PROTOCOL_VERSION = 1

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
// Response Schemas
// ============================================================================

/**
 * Acknowledgment for a successfully persisted chain.
 */
export const ChainAckSchema = S.Struct({
	chainId: S.String.check(S.isUUID()),
	serverSequence: S.Number,
	persistedAt: S.DateTimeUtcFromString,
	eventCount: S.Number,
}).annotate({
	identifier: "ChainAck",
	title: "Chain Acknowledgment",
	description: "Confirmation that a chain was successfully persisted",
})

export type ChainAck = typeof ChainAckSchema.Type

/**
 * Result of processing a single chain (either ACK or error).
 */
export const ChainResultSchema = S.Union([
	S.Struct({
		_tag: S.Literal("Ack"),
		ack: ChainAckSchema,
	}),
	S.Struct({
		_tag: S.Literal("Error"),
		error: SyncErrorSchema,
	}),
]).annotate({
	identifier: "ChainResult",
	title: "Chain Result",
	description: "Result of processing a single chain submission",
})

export type ChainResult = typeof ChainResultSchema.Type

/**
 * Response to a batch submission.
 */
export const SubmitBatchResponseSchema = S.Struct({
	results: S.Array(ChainResultSchema),
	serverTime: S.DateTimeUtcFromString,
}).annotate({
	identifier: "SubmitBatchResponse",
	title: "Submit Batch Response",
	description: "Response containing results for all chains in a batch",
})

export type SubmitBatchResponse = typeof SubmitBatchResponseSchema.Type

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
	 * Create a successful chain result.
	 */
	export const ack = (ack: ChainAck): ChainResult => ({
		_tag: "Ack",
		ack,
	})

	/**
	 * Create a failed chain result.
	 */
	export const error = (error: SyncError): ChainResult => ({
		_tag: "Error",
		error,
	})

	/**
	 * Check if a chain result is successful.
	 */
	export const isAck = (result: ChainResult): result is { _tag: "Ack"; ack: ChainAck } =>
		result._tag === "Ack"

	/**
	 * Check if a chain result is an error.
	 */
	export const isError = (result: ChainResult): result is { _tag: "Error"; error: SyncError } =>
		result._tag === "Error"

	/**
	 * Extract all successful ACKs from batch results.
	 */
	export const getAcks = (results: readonly ChainResult[]): ChainAck[] =>
		results.filter(isAck).map((r) => r.ack)

	/**
	 * Extract all errors from batch results.
	 */
	export const getErrors = (results: readonly ChainResult[]): SyncError[] =>
		results.filter(isError).map((r) => r.error)

	/**
	 * Check if an error is retryable.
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

	/**
	 * Get suggested retry delay for an error (in milliseconds).
	 * Returns undefined for non-retryable errors.
	 */
	export const getRetryDelay = (error: SyncError): number | undefined => {
		switch (error._tag) {
			case "PendingDependencyError":
				return error.retryAfterMs
			case "SyncPersistenceError":
				return error.retryable ? 1000 : undefined
			default:
				return undefined
		}
	}
}

// ============================================================================
// Data Constructors (for convenience)
// ============================================================================

/**
 * Construct a ChainValidationError.
 */
export const chainValidationError = (params: {
	chainId: string
	message: string
	eventIndex?: number
	eventId?: string
	backlinkKey?: string
}): ChainValidationError =>
	new ChainValidationError({
		chainId: params.chainId,
		message: params.message,
		eventIndex: params.eventIndex,
		eventId: params.eventId === undefined ? undefined : EventIdSchema.make(params.eventId),
		backlinkKey: params.backlinkKey,
	})

/**
 * Construct a MissingParentError.
 */
export const missingParentError = (params: {
	chainId: string
	eventId: string
	backlinkKey: string
	missingParentId: string
}): MissingParentError =>
	new MissingParentError({
		chainId: params.chainId,
		eventId: EventIdSchema.make(params.eventId),
		backlinkKey: params.backlinkKey,
		missingParentId: EventIdSchema.make(params.missingParentId),
	})

/**
 * Construct a SyncPersistenceError.
 */
export const syncPersistenceError = (params: {
	chainId: string
	message: string
	retryable: boolean
}): SyncPersistenceError =>
	new SyncPersistenceError({
		chainId: params.chainId,
		message: params.message,
		retryable: params.retryable,
	})
