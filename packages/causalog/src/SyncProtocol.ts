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
import { Schema as S, SchemaGetter } from "effect"

import { EventChainSchema } from "./EventChain.js"
import { EventIdSchema } from "./EventHash.js"
import { ID_FORMAT_VERSION } from "./Migrations.js"
import { describe as describeRegistry, fingerprint as registryFingerprint } from "./Registry.js"
import {
	ChainResultSchema,
	ProtocolTooNew,
	ProtocolTooOld,
	SeedFilterSchema,
	SyncErrorSchema,
} from "./SyncPorts.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { HandshakeRequest, SyncError } from "./SyncPorts.js"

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
// FetchByFilter Schemas
// ============================================================================

/**
 * Request for a page of the events matching any of `filters`: `limit` is
 * clamped to 1..100 on decode, `cursor` is the previous page's `nextCursor`.
 * The response is `FetchByFilterResponseSchema` (`SyncPorts.ts`).
 */
export const FetchByFilterRequestSchema = S.Struct({
	filters: S.Array(SeedFilterSchema),
	limit: S.Number.pipe(
		S.decode({
			decode: SchemaGetter.transform((n: number) => Math.min(100, Math.max(1, n))),
			encode: SchemaGetter.passthrough(),
		})
	),
	cursor: S.optional(S.String),
}).annotate({
	identifier: "FetchByFilterRequest",
	title: "Fetch By Filter Request",
	description: "Request for a page of events matching any of the filters",
})

/** A `FetchByFilter` request as code builds it (ids as plain strings). */
export type FetchByFilterRequest = typeof FetchByFilterRequestSchema.Encoded

// ============================================================================
// IsProcessed (version 1 only, `docs/spec/sync-protocol.md` §13)
// ============================================================================

/** Version 1's `IsProcessed` request: was this chain acknowledged? */
export const IsProcessedRequestSchema = S.Struct({
	chainId: S.String.check(S.isUUID()),
}).annotate({ identifier: "IsProcessedRequest", title: "Is Processed Request (v1)" })

/** Version 1's `IsProcessed` answer. */
export const IsProcessedResponseSchema = S.Struct({
	processed: S.Boolean,
}).annotate({ identifier: "IsProcessedResponse", title: "Is Processed Response (v1)" })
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
