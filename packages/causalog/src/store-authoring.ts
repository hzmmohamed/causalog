/**
 * `causalog/store/authoring`: the store author's kit (ST-5). What only a store
 * package, `@causalog/sync` or a conformance suite calls: the store
 * implementation kit (`projectLayer`, `readerOf`, `writerOf`, the read context,
 * the range read), the append checks, the reference matcher every store
 * matches, hashing and event ids on the wire, the registry's shape as a store
 * reads it, read-time backlink migrations, path agreement, pending chains,
 * local-only tags, the alias table, `ReducerSql` and the ancestor walk.
 *
 * What a user of a store needs (the services, positions, filters as data, the
 * draft chain, export and import, the store errors) is `causalog/store`'s, and
 * this entry re-exports none of it (one home per name).
 *
 * @module
 */

// Implementing a store: the shape a store implements, and the layers made from it.
export { projectLayer, readerOf, writerOf } from "./EventStore.js"
export type { EncodedEventNode, EncodedQueryOptions, EventStoreShape, GetById, Resolved } from "./EventStore.js"
export type { AdvisoryRead, CaptureOptions, ReadContext } from "./ReadContext.js"
export type {
	RangeItem,
	RangeRead,
	RangeReadOptions,
	SequenceNumber,
	UnregisteredTagCount,
} from "./StoreCapabilities.js"
export type { StoreLayout } from "./Migrations.js"
export { ReducerSql, type ReducerStatement } from "./ReducerSql.js"
// The alias table every store keeps (RW02, PR141).
export { AliasTable } from "./AliasTable.js"
export type { RewriteRecord, SwapRequest, SwapResult } from "./AliasTable.js"
export type { DistributedEventIdBrand } from "./GraphNode.js"

// A driver's failure named by its cause, and what a key-value backing threw.
export { backingFailureOf, isStorageFailure, storageFailureOf } from "./StorageFailure.js"

// Appending, as a store checks it.
export { isInputSlot, isNodeRef } from "./DraftEventChain.js"
export { ensureEmittable } from "./AppendChecks.js"

// The reference semantics every store matches.
export {
	filterMatcher,
	matchesPayload,
	windowContains,
	type FilterMatcher,
	type MatchableEvent,
} from "./FilterMatch.js"
export type { GetLineageRecord, LineageIds, RegistryOfFilter } from "./LineageEventFilter.js"

// Hashing and event ids on the wire.
export {
	EventIdSchema,
	EventIdString,
	CanonicalRefusal,
	canonicalStringify,
	hashCanonical,
	hashEvent,
} from "./EventHash.js"

// The registry's shape, as a store reads it.
export {
	backlinkTagMismatch,
	backlinkTargets,
	EventTagSchema,
	isOptionalBacklink,
	isRequiredFromNow,
	isUnionBacklink,
	type EmittableTag,
	type OptionalBacklink,
	type ReadOptionalBacklinkKeys,
	type ReadRequiredBacklinkKeys,
	type RequiredFromNow,
	type SchemaNoContext,
	type UnwrapBacklinkTarget,
	type WritePayloadEncoded,
} from "./EventRegistry.js"

// Read-time backlink migrations, and path agreement.
export {
	backlinkMigrationsOf,
	type BacklinkMigrationSpec,
	type ClosureBacklinks,
	type ClosureNode,
	type ClosureNodeSingle,
} from "./BacklinkMigration.js"
export {
	type AnyTypedPathAgreement,
	type PathAgreement,
	type PathBuilder,
	type PathStep,
	type TypedPathAgreement,
} from "./PathAgreement.js"

// Pending chains and local-only tags.
// `buildPendingChains` and `isPending` are the stores' own (T19), in `./internal`.
export {
	chainBounds,
	selectPendingChains,
	takeWithinBudget,
	type ChainBounds,
	type PendingChainsOptions,
} from "./PendingChains.js"
export { resolveLocalOnlyTags, type LocalOnlyOptions } from "./LocalOnly.js"

// The opt-in walk over a stored event's ancestors.
export {
	withAncestors,
	type AncestorError,
	type AncestorNode,
	type Ancestors,
	type WithAncestors,
} from "./Ancestors.js"
