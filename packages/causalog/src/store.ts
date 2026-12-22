/**
 * `causalog/store`: the store contract (DR-71), for the store
 * packages and for code that appends or reads directly. The reader and writer
 * services and their shape, positions and capabilities, the draft event chain,
 * filters as data and their reference matcher, hashing and event ids on the
 * wire, the registry's shape as a store reads it, read-time backlink
 * migrations, pending chains, layouts, export and import, what a store's layer
 * provides (`Store`), what a surface serves a model by (the query registry,
 * footprints, the error catalogue), and the store errors.
 *
 * It re-exports nothing from the root entry (one home per name): `EventStore`,
 * `EventId`, `StoredEvent` and the errors a command caller handles are the
 * root's.
 *
 * @module
 */

// The reader and writer services, and what a store implements.
export { EventStoreReader, EventStoreWriter, UndecodableEvent, projectLayer, readerOf, writerOf } from "./EventStore.js"
export type {
	AppendResult,
	EncodedEventNode,
	EncodedQueryOptions,
	EventStoreShape,
	GetById,
	Resolved,
	OnUndecodable,
	QueryOptions,
	UndecodableReason,
} from "./EventStore.js"
export type { AdvisoryRead, CaptureOptions, ReadContext } from "./ReadContext.js"

// Positions and subscriptions.
export {
	Position,
	PositionAhead,
	sequencePosition,
	PositionFromAnotherInstance,
	type Delivered,
	type QueryBounds,
	type SubscribeFrom,
	type SubscribeOptions,
} from "./Position.js"

// Capabilities a store may provide, and what a store's layer provides (`Store.Core`, `Store.Hub`, `Store.Device`).
export { Prunable, Sequenced } from "./StoreCapabilities.js"
export type { Store } from "./StoreCapabilities.js"
export { ReducerSql, type ReducerStatement } from "./ReducerSql.js"
// The alias table every store keeps (RW02, PR141).
export { AliasTable } from "./AliasTable.js"
export type { RewriteRecord, SwapRequest, SwapResult } from "./AliasTable.js"
export type {
	RangeItem,
	RangeRead,
	RangeReadOptions,
	SequenceNumber,
	UnregisteredTagCount,
} from "./StoreCapabilities.js"

// Appending: the draft event chain (`ChainExecutionError` is the root's).
export { DraftEventChain, isInputSlot, isNodeRef, type ChainBacklinks, type ChainTypeError } from "./DraftEventChain.js"
export { ensureEmittable } from "./AppendChecks.js"

// Stored events, and the opt-in walk over their ancestors.
export type { Parents, StoredAt, StoredEventSingle } from "./Event.js"
export type { DistributedEventIdBrand } from "./GraphNode.js"
export { liveEventNodeSchema } from "./StoreSchemas.js"
export {
	withAncestors,
	type AncestorError,
	type Ancestors,
	type GhostNode,
	type WithAncestors,
} from "./Ancestors.js"

// Filters as data, and the reference semantics every store matches.
export * from "./LineageEventFilter.js"
export * from "./FilterMatch.js"

// Hashing and event ids on the wire.
export {
	EventIdSchema,
	EventIdString,
	CanonicalRefusal,
	PayloadNotCanonical,
	canonicalStringify,
	hashCanonical,
	hashEvent,
} from "./EventHash.js"

// The registry as a store reads it.
export {
	backlinkTagMismatch,
	backlinkTargets,
	EventTagSchema,
	ghostTagOf,
	isOptionalBacklink,
	isRequiredFromNow,
	isUnionBacklink,
	type EmittableTag,
	type IdentityMode,
	type OptionalBacklink,
	type ReadOptionalBacklinkKeys,
	type ReadRequiredBacklinkKeys,
	type RequiredFromNow,
	type SchemaNoContext,
	type SealedEventRegistry,
	type UnwrapBacklinkTarget,
	type WritePayloadEncoded,
} from "./EventRegistry.js"
export {
	type AnyTypedPathAgreement,
	type PathAgreement,
	type PathBuilder,
	type PathStep,
	type TypedPathAgreement,
} from "./PathAgreement.js"
export {
	backlinkMigrationsOf,
	type BacklinkMigrationSpec,
	type ClosureBacklinks,
	type ClosureNode,
	type ClosureNodeSingle,
} from "./BacklinkMigration.js"

// Pending chains, local-only tags and the store layout.
// `buildPendingChains` and `isPending` are the stores' own (T19), in `./internal`.
export {
	chainBounds,
	selectPendingChains,
	takeWithinBudget,
	type ChainBounds,
	type PendingChainsOptions,
} from "./PendingChains.js"
export { resolveLocalOnlyTags, type LocalOnlyOptions } from "./LocalOnly.js"
export type { RetentionOptions } from "./Retention.js"
export { StoreLayoutTooNew, type StoreLayout } from "./Migrations.js"

// The device clock (TM01): an NTP-corrected `Clock`.
export * as DeviceClock from "./DeviceClock.js"

// Backup and restore (BK01): the log as NDJSON segments, out of any store and into any store.
export * as Export from "./Export.js"
export * as Import from "./Import.js"

// What a surface serves a model by: its queries by name, what a query reads (`describeQuery`), what each command
// pins, reads and emits (`Footprint`), and how each error maps to HTTP and MCP (`ErrorCatalogue`).
export * as QueryRegistry from "./QueryRegistry.js"
export { describe as describeQuery } from "./Pattern.js"
export * as Footprint from "./Footprint.js"
export { ErrorCatalogue, type ErrorCatalogueEntry, type ErrorLayer } from "./ErrorCatalogue.js"

// Store errors (those a command caller handles are the root's).
export {
	BacklinkMigrationError,
	ContentAddressMismatch,
	DeletionRefusalReason,
	EventDeletionRefused,
	EventStoreSchemaPendingError,
	EventTagMismatchError,
	type StoreError,
	StoreRegistryMismatch,
	StoredPayloadUndecodable,
} from "./StoreErrors.js"
