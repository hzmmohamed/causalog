/**
 * `causalog/store`: what a user of a store needs (DR-71, ST-5): the reader and
 * writer services, positions and subscriptions, capabilities, the host
 * ports (`Wake`, `Budget`), the draft event chain, filters as data, export and import, retention, the layout error,
 * what a store's layer provides (`Store`), what a surface serves a model by
 * (the query registry, footprints, the error catalogue), and the store errors.
 *
 * What only a store or sync author calls (the store implementation kit,
 * hashing and ids on the wire, the reference matcher, the registry's shape
 * helpers, backlink migrations, path agreement, pending chains, local-only
 * tags, the alias table, `ReducerSql` and the ancestor walk) is
 * `causalog/store/authoring`'s.
 *
 * It re-exports nothing from the root entry (one home per name): `EventStore`,
 * `EventId`, `StoredEvent` and the errors a command caller handles are the
 * root's.
 *
 * @module
 */

// The reader and writer services.
export { EventStoreReader, EventStoreWriter, UndecodableEvent } from "./EventStore.js"
export type { AppendResult, OnUndecodable, QueryOptions, UndecodableReason } from "./EventStore.js"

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

// Appending: the draft event chain (`DraftPayloadInvalid` and `ChainRefUnresolved` are the root's).
export { DraftEventChain, type ChainBacklinks, type ChainTypeError } from "./DraftEventChain.js"
export type { ChainResolutionFailure } from "./ChainResolution.js"

// Stored events.
export type { Backlinks, StoredAt, StoredEventSingle } from "./Event.js"

// Filters as data.
export {
	makeLineageEventFilter,
	type FilterAnd,
	type FilterExpr,
	type FilterOr,
	type LineageEventFilter,
	type OccurredAtWindow,
	type TagsOfFilter,
} from "./LineageEventFilter.js"
export { PredicateThrew } from "./FilterMatch.js"
export { PayloadNotCanonical } from "./EventHash.js"

// The registry, as a store is given it.
export type { IdentityMode, SealedEventRegistry } from "./EventRegistry.js"

// Retention and the store layout.
export type { RetentionOptions } from "./Retention.js"
export { StoreLayoutTooNew } from "./Migrations.js"

// The ports a host provides (L03): the append notification for drains (`Wake`), and the invocation's time left
// (`Budget`, read by a drain run without its own budget).
export { Wake } from "./Wake.js"
export { Budget } from "./Budget.js"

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

// Store errors (those a command caller handles are the root's): `ContextChanged` is an append's
// conflict, which a command turns into the root's `AppendConflicted`.
export {
	BacklinkMigrationAnswerRejected,
	type BacklinkMigrationFailure,
	BacklinkMigrationThrew,
	ContentAddressMismatched,
	ContextChanged,
	DeletionRefusalReason,
	EventDeletionRefused,
	StoreLayoutNotMigrated,
	EventTagMismatched,
	type StoreError,
	StoreRegistryMismatched,
	StoredPayloadUndecodable,
	StoredTagUndeclared,
} from "./StoreErrors.js"
