/**
 * SyncProtocol Module
 *
 * Defines the RPC contract between sync client and server.
 * Includes error types, request/response schemas, and protocol utilities.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Schema as S, SchemaGetter } from "effect"

import { WireChainSchema } from "./WireChain.js"
import { Position } from "causalog/store"
import { EventIdSchema } from "causalog/store/authoring"
import { ID_FORMAT_VERSION } from "causalog/internal"
import { Registry } from "causalog"
import { ChainResultSchema, ProtocolTooNew, ProtocolTooOld, SeedFilterSchema } from "causalog/sync-ports"

import type { AdmissionBudget, HandshakeRequest, SyncError } from "causalog/sync-ports"

// ============================================================================
// Protocol version (`docs/spec/sync-protocol.md`, DR-21)
// ============================================================================

/**
 * The sync protocol version this code speaks (`docs/spec/sync-protocol.md`).
 * Every change to the wire edits the spec and bumps it in the same pull request.
 *
 * @since 0.1.0
 * @experimental
 */
export const PROTOCOL_VERSION = 10

/**
 * The protocol version that added the alias map: the hub
 * announces its alias-map version in `Handshake` and serves `FetchAliases`.
 *
 * @since 0.1.0
 * @experimental
 */
export const ALIASES_PROTOCOL_VERSION = 4

/**
 * The protocol version that added the backup-safe watermark: the
 * hub answers `backupSafe` in `Handshake`, and `hubInstance` and `backupSafe`
 * in `SubmitBatch`.
 *
 * @since 0.1.0
 * @experimental
 */
export const WATERMARK_PROTOCOL_VERSION = 5

/**
 * The protocol version that added admission's authorship refusals:
 * `AuthorMismatched` and `AuthoringClassRefused` among the chain errors.
 *
 * @since 0.1.0
 * @experimental
 */
export const AUTHORSHIP_PROTOCOL_VERSION = 6

/**
 * The protocol version that added admission's checks and budgets: `ParentUnavailable` and a broken path agreement among the
 * chain errors, and the batch refusal naming the budget a submission is over
 * (`budget`, `limit`, `count`).
 *
 * @since 0.1.0
 * @experimental
 */
export const ADMISSION_PROTOCOL_VERSION = 7

/**
 * The protocol version that added the hub's flag on an admitted event: `SubmitBatch`'s verdicts may carry `flag: "older than last sync"`.
 *
 * @since 0.1.0
 * @experimental
 */
export const CLOCK_PROTOCOL_VERSION = 8

/**
 * The protocol version that added the hub's chain budgets to `Handshake`'s
 * answer (#350, DR-22): a device splits its chains by the budgets its hub
 * announces, and by DR-22's defaults when it learns none.
 *
 * @since 0.1.0
 * @experimental
 */
export const BUDGETS_PROTOCOL_VERSION = 9

/**
 * The protocol version that named storage failures by their cause:
 * `StorageUnreachable` and `StorageBusy` among the read RPCs' errors, in place
 * of one storage error, and a statement the hub's store refused answered as a
 * defect with no detail. Version 10's tags are fixed when the error rule's
 * last part lands (`docs/spec/sync-protocol.md` §12).
 *
 * @since 0.1.0
 * @experimental
 */
export const STORAGE_FAILURES_PROTOCOL_VERSION = 10

/**
 * The oldest protocol version a hub of this code still answers. DR-21 keeps
 * the current and the previous version; version 10 is its one exception
 * before the first publish, and is answered alone.
 *
 * @since 0.1.0
 * @experimental
 */
export const MINIMUM_PROTOCOL_VERSION = 10

/**
 * The request header that carries the protocol version on every RPC but
 * `Handshake` (which carries it in its body). Like the RPC marker header it
 * rides in the RPC envelope's headers, so it reaches the server's middleware
 * whatever the transport.
 *
 * @since 0.1.0
 * @experimental
 */
export const SYNC_PROTOCOL_HEADER = "x-causalog-protocol"

/**
 * Checks a requested version against the window
 * [`MINIMUM_PROTOCOL_VERSION`, `PROTOCOL_VERSION`]. A missing or non-integer
 * version is older than every version (`ProtocolTooOld`).
 *
 * **Example** (Checking a device's version)
 *
 * ```ts
 * import { SyncProtocol } from "@causalog/sync"
 *
 * export const tooOld = SyncProtocol.checkProtocolVersion(SyncProtocol.MINIMUM_PROTOCOL_VERSION - 1)
 * // ProtocolTooOld { minimum: MINIMUM_PROTOCOL_VERSION }
 * export const tooNew = SyncProtocol.checkProtocolVersion(SyncProtocol.PROTOCOL_VERSION + 1)
 * // ProtocolTooNew { maximum: PROTOCOL_VERSION }
 * export const accepted = SyncProtocol.checkProtocolVersion(SyncProtocol.PROTOCOL_VERSION)
 * // undefined
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const checkProtocolVersion = (
	version: number | undefined
): ProtocolTooOld | ProtocolTooNew | undefined =>
	version === undefined || !Number.isInteger(version) || version < MINIMUM_PROTOCOL_VERSION
		? new ProtocolTooOld({ minimum: MINIMUM_PROTOCOL_VERSION })
		: version > PROTOCOL_VERSION
			? new ProtocolTooNew({ maximum: PROTOCOL_VERSION })
			: undefined

/**
 * Reads the version header's value: a decimal integer, or `undefined`.
 *
 * **Example** (Reading the version header)
 *
 * ```ts
 * import { SyncProtocol } from "@causalog/sync"
 *
 * declare const headers: Readonly<Record<string, string | undefined>>
 *
 * export const version = SyncProtocol.parseProtocolHeader(headers[SyncProtocol.SYNC_PROTOCOL_HEADER])
 * // the number for a decimal value such as "12", undefined for a missing header or "v12"
 * export const refused = SyncProtocol.checkProtocolVersion(version)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const parseProtocolHeader = (value: string | undefined): number | undefined =>
	value !== undefined && /^[0-9]{1,9}$/.test(value.trim()) ? Number(value.trim()) : undefined

// ============================================================================
// Handshake
// ============================================================================

/**
 * A device's handshake for `registry` at this code's protocol and id format versions.
 *
 * **Example** (The handshake a device sends)
 *
 * ```ts
 * import { SyncProtocol } from "@causalog/sync"
 * import { library } from "./library.js"
 *
 * export const request = SyncProtocol.handshakeRequest(library, "phone-1")
 * // { protocolVersion: PROTOCOL_VERSION, registry: { fingerprint, revisions }, idFormat, origin: "phone-1" }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const handshakeRequest = (
	registry: Registry.Any,
	origin?: string
): HandshakeRequest => ({
	protocolVersion: PROTOCOL_VERSION,
	registry: {
		fingerprint: Registry.fingerprint(registry),
		revisions: Object.fromEntries(
			Object.entries(Registry.describe(registry)).map(([tag, d]) => [tag, d.revision])
		),
	},
	idFormat: ID_FORMAT_VERSION,
	...(origin === undefined ? {} : { origin }),
})

// ============================================================================
// Error Types
// ============================================================================

/** Admission's budgets, by name: declared with the batch refusal that names them (`causalog/sync-ports`). */
export { AdmissionBudgetSchema } from "causalog/sync-ports"
export type { AdmissionBudget } from "causalog/sync-ports"

// ============================================================================
// Batch size
// ============================================================================

/**
 * The largest SubmitBatch, in bytes of its chains' JSON encoding: 4 MiB, under
 * the 6 MB request limit common to serverless hosts, with room for the envelope. The server refuses
 * more with {@link BatchTooLarge}; clients split their batches below it.
 *
 * @since 0.1.0
 * @experimental
 */
export const SYNC_MAX_BATCH_BYTES = 4 * 1024 * 1024

/**
 * Admission's budgets' defaults (`docs/architecture/threat-model.md` §3,
 * DR-22): 8 MiB a request (the hub's `SyncMaxBatchBytes`; devices send at most
 * {@link SYNC_MAX_BATCH_BYTES}), 2,000 events a chain, 64 ancestors deep
 * inside a chain, and 10,000 parked events a submission: events with a
 * backlink to an event the hub holds nowhere (neither stored nor quarantined)
 * and that is not in the submission, i.e. events waiting on a missing parent.
 * An event whose parents are held, quarantined or sent alongside is never
 * parked, however many a device sends.
 *
 * @since 0.1.0
 * @experimental
 */
export const ADMISSION_BUDGETS = {
	bytes: 8 * 1024 * 1024,
	chainEvents: 2_000,
	chainDepth: 64,
	parkedEvents: 10_000,
} as const satisfies Record<AdmissionBudget, number>

const encodeChain = S.encodeSync(WireChainSchema)

/** UTF-8 length of a string without encoding it (not every runtime has `Buffer`). */
const utf8Length = (text: string): number =>
	text.length +
	(text.match(/[\u0080-\u07FF]/g)?.length ?? 0) +
	2 * (text.match(/[\u0800-\uD7FF\uE000-\uFFFF]/g)?.length ?? 0) +
	// A surrogate pair is two UTF-16 units and four bytes.
	2 * (text.match(/[\uD800-\uDBFF]/g)?.length ?? 0)

/**
 * A chain's size on the wire: the UTF-8 bytes of its JSON encoding.
 *
 * **Example** (Measuring a chain before sending it)
 *
 * ```ts
 * import { SyncProtocol, type EventChain } from "@causalog/sync"
 *
 * declare const chain: EventChain
 *
 * export const bytes = SyncProtocol.encodedChainBytes(chain)
 * // the UTF-8 bytes of its JSON encoding
 * export const fitsOneBatch = bytes + 2 <= SyncProtocol.SYNC_MAX_BATCH_BYTES
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const encodedChainBytes = (chain: typeof WireChainSchema.Type): number =>
	utf8Length(JSON.stringify(encodeChain(chain)))

/**
 * A batch's size on the wire: its chains, plus the array's commas and brackets.
 *
 * **Example** (Measuring a batch)
 *
 * ```ts
 * import { SyncProtocol, type EventChain } from "@causalog/sync"
 *
 * declare const chains: ReadonlyArray<EventChain>
 *
 * export const bytes = SyncProtocol.encodedBatchBytes(chains)
 * // its chains' bytes, plus a comma or bracket each and the closing bracket
 * export const tooLarge = bytes > SyncProtocol.SYNC_MAX_BATCH_BYTES
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const encodedBatchBytes = (chains: ReadonlyArray<typeof WireChainSchema.Type>): number =>
	chains.reduce((total, chain) => total + encodedChainBytes(chain), 0) + chains.length + 1

/**
 * A chain with its measured size, as {@link splitByBytes} groups them.
 *
 * @since 0.1.0
 * @experimental
 */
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
 *
 * **Example** (Splitting chains into batches)
 *
 * ```ts
 * import { SyncProtocol, type EventChain } from "@causalog/sync"
 *
 * declare const chains: ReadonlyArray<EventChain>
 *
 * export const { batches, oversized } = SyncProtocol.splitByBytes(
 *   chains,
 *   SyncProtocol.SYNC_MAX_BATCH_BYTES,
 *   SyncProtocol.encodedChainBytes
 * )
 * // batches: each one SubmitBatch; oversized: chains no batch can carry
 * export const order = batches.flat().map((sized) => sized.index)
 * ```
 *
 * @since 0.1.0
 * @experimental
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
 * defines the concrete schema. The hub does not read it: admission judges
 * a device by its own record of it (`DeviceLedger`), never by what the
 * request claims.
 *
 * @since 0.1.0
 * @experimental
 */
export const AuthzMetadataSchema = S.Record(S.String, S.Unknown).annotate({
	identifier: "AuthzMetadata",
	title: "Authorization Metadata",
	description: "Opaque authorization metadata attached by client, validated by server",
})

/**
 * The authorization metadata a device attaches, as {@link AuthzMetadataSchema} decodes it.
 *
 * @since 0.1.0
 * @experimental
 */
export type AuthzMetadata = typeof AuthzMetadataSchema.Type

/**
 * A device's push: its chains, its origin, and what it reports of its own state (pending events, last sync).
 *
 * @since 0.1.0
 * @experimental
 */
export const SubmitBatchRequestSchema = S.Struct({
	chains: S.Array(WireChainSchema),
	origin: S.Trimmed.check(S.isNonEmpty()),
	authzMetadata: S.optional(AuthzMetadataSchema),
	pendingEventCount: S.optional(S.Number),
	lastSyncedAt: S.optional(S.DateTimeUtcFromString),
}).annotate({
	identifier: "SubmitBatchRequest",
	title: "Submit Batch Request",
	description: "Request to synchronize multiple event chains to the server",
})

/**
 * A push, as {@link SubmitBatchRequestSchema} decodes it.
 *
 * @since 0.1.0
 * @experimental
 */
export type SubmitBatchRequest = typeof SubmitBatchRequestSchema.Type

// ============================================================================
// Response
// ============================================================================

/**
 * Response to a batch submission: one result per chain, **in the request's
 * order**, each naming its chain, and (version 4) the hub instance and its
 * backup-safe watermark. Absent from a version 4 answer.
 *
 * @since 0.1.0
 * @experimental
 */
export const SubmitBatchResponseSchema = S.Struct({
	results: S.Array(ChainResultSchema),
	serverTime: S.DateTimeUtcFromString,
	hubInstance: S.optional(S.String),
	backupSafe: S.optional(Position),
}).annotate({
	identifier: "SubmitBatchResponse",
	title: "Submit Batch Response",
	description: "One result per chain of the batch, in the request's order",
})

/**
 * The hub's answer to a push, as {@link SubmitBatchResponseSchema} decodes it.
 *
 * @since 0.1.0
 * @experimental
 */
export type SubmitBatchResponse = typeof SubmitBatchResponseSchema.Type

// ============================================================================
// FetchEvent Schemas
// ============================================================================

/**
 * Request to fetch a single event by ID from a remote store.
 *
 * @since 0.1.0
 * @experimental
 */
export const FetchEventRequestSchema = S.Struct({
	eventId: EventIdSchema,
}).annotate({
	identifier: "FetchEventRequest",
	title: "Fetch Event Request",
	description: "Request to fetch a single event from a remote store",
})

/**
 * A fetch of one event, as {@link FetchEventRequestSchema} decodes it.
 *
 * @since 0.1.0
 * @experimental
 */
export type FetchEventRequest = typeof FetchEventRequestSchema.Type

// ============================================================================
// FetchByFilter Schemas
// ============================================================================

/**
 * The most events one `FetchByFilter` page carries.
 *
 * @since 0.1.0
 * @experimental
 */
export const FETCH_BY_FILTER_MAX_LIMIT = 100

/**
 * A `FetchByFilter` page size as the hub serves it: an integer in
 * 1..{@link FETCH_BY_FILTER_MAX_LIMIT}. A fraction is rounded down, anything
 * below 1 is 1, anything above the cap (infinity included) is the cap, and a
 * `NaN` is the cap. The RPC decoder and the hub both apply it, so a caller
 * that reaches the hub without the decoder (in process) is held to it too.
 *
 * **Example** (The page size the hub serves)
 *
 * ```ts
 * import { SyncProtocol } from "@causalog/sync"
 *
 * export const capped = SyncProtocol.clampFetchLimit(250) // 100
 * export const floored = SyncProtocol.clampFetchLimit(12.7) // 12
 * export const atLeastOne = SyncProtocol.clampFetchLimit(0) // 1
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const clampFetchLimit = (limit: number): number =>
	Number.isNaN(limit) ? FETCH_BY_FILTER_MAX_LIMIT : Math.min(FETCH_BY_FILTER_MAX_LIMIT, Math.max(1, Math.floor(limit)))

/**
 * Request for a page of the events matching any of `filters`: `limit` is
 * clamped by {@link clampFetchLimit} on decode, `cursor` is the previous
 * page's `nextCursor`. The response is `FetchByFilterResponseSchema`
 * (`SyncPorts.ts`).
 *
 * @since 0.1.0
 * @experimental
 */
export const FetchByFilterRequestSchema = S.Struct({
	filters: S.Array(SeedFilterSchema),
	limit: S.Number.pipe(
		S.decode({
			decode: SchemaGetter.transform(clampFetchLimit),
			encode: SchemaGetter.passthrough(),
		})
	),
	cursor: S.optional(S.String),
}).annotate({
	identifier: "FetchByFilterRequest",
	title: "Fetch By Filter Request",
	description: "Request for a page of events matching any of the filters",
})

/**
 * A `FetchByFilter` request as code builds it (ids as plain strings).
 *
 * @since 0.1.0
 * @experimental
 */
export type FetchByFilterRequest = typeof FetchByFilterRequestSchema.Encoded

// ============================================================================
// IsProcessed (version 1 only, `docs/spec/sync-protocol.md` §8)
// ============================================================================

/**
 * Version 1's `IsProcessed` request: was this chain acknowledged? Version 1 has
 * left the window; the RPC stays declared, and devices are told it ended at
 * version 1 (`ProtocolTooNew { maximum: 1 }`).
 *
 * @since 0.1.0
 * @experimental
 */
export const IsProcessedRequestSchema = S.Struct({
	chainId: S.String.check(S.isUUID()),
}).annotate({ identifier: "IsProcessedRequest", title: "Is Processed Request (v1)" })

/**
 * Version 1's `IsProcessed` answer.
 *
 * @since 0.1.0
 * @experimental
 */
export const IsProcessedResponseSchema = S.Struct({
	processed: S.Boolean,
}).annotate({ identifier: "IsProcessedResponse", title: "Is Processed Response (v1)" })

// ============================================================================
// Protocol Utilities
// ============================================================================

/**
 * Whether the device should send a chain again after this error: the hub's
 * storage out of reach or busy, a dependency still in flight, or a chain the
 * device could not send. Every other error is final.
 *
 * **Example** (Deciding whether to send a chain again)
 *
 * ```ts
 * import { ChainTooLarge, HubUnreachable, SyncProtocol } from "@causalog/sync"
 *
 * export const retry = SyncProtocol.isRetryable(new HubUnreachable({ message: "offline" }))
 * // true: the device sends the chain again later
 * export const park = SyncProtocol.isRetryable(
 *   new ChainTooLarge({ chainId: "a3f1c2d4-0000-4000-8000-000000000001", bytes: 9_000_000, maxBytes: 4_194_304 })
 * )
 * // false: final
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const isRetryable = (error: SyncError): boolean => {
	switch (error._tag) {
		case "StorageUnreachable":
		case "StorageBusy":
		case "DependencyPending":
		case "HubUnreachable":
			return true
		case "ChainRefused":
		case "ChainMalformed":
		case "DependencyRefused":
		case "DeprecatedEventSubmitted":
		case "Unauthenticated":
		case "AuthorMismatched":
		case "AuthoringClassRefused":
		case "ParentUnavailable":
		case "PathAgreementViolated":
		case "BacklinkTagInvalid":
		case "PayloadNotCanonical":
		case "ContentAddressMismatched":
		case "CausalParentMissing":
		case "BacklinkMissing":
		case "StorageRejected":
		case "EventNotFound":
		case "ChainTooLarge":
			return false
	}
}
