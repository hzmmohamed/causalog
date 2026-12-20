/**
 * The store kit: what the store packages (`@causalog/postgres`, `@causalog/sqlite`, `@causalog/kv`) need
 * from the core beyond its root and `./store` entries (T44a), what @causalog/testing's conformance
 * suite and laws need besides (T47), and the command and query plumbing the Api package and the testing
 * package read (the type helpers over a model's commands, the query registry, the error catalogue; AE10).
 * Not public API: no semver promise covers this entry, it may change in any release, and only the store
 * packages, the Api package and the testing package of this repository import it.
 *
 * It exports no symbol another entry exports (one entry per symbol). The sync ports (`SyncPorts.ts`: the
 * `Hub` port, the sync queue, inbox and status, the wire schemas they name) are here as values: the stores
 * implement them and `@causalog/sync` (T44b) uses them. The sync client, hub and protocol are that package's.
 *
 * @internal
 */
export { backlinkPathEntry, pathAgreementViolations, presentBacklinks } from "../AppendChecks.js"
export type { PathAgreementNode, PathAgreementReader } from "../AppendChecks.js"
export { planAppend } from "../AppendPlan.js"
export {
	aliasesTableDdl,
	aliasesTableOf,
	decodeRewriteRecord,
	encodeRewriteRecord,
	followAliases,
	REWRITE_META_PREFIX,
	rewriteMetaKey,
	swapSteps,
} from "../AliasTable.js"
export type { SwapSteps } from "../AliasTable.js"
export { lacksMigratedKey, makeBacklinkMigrator } from "../BacklinkMigration.js"
export type { BacklinkMigrator } from "../BacklinkMigration.js"
export { resolveChain } from "../ChainResolution.js"
export type { ResolvedEvent } from "../ChainResolution.js"
export { buildEncodedEventNode, buildStoredEvent, decodeStoredPayload, reportUndecodable } from "../Event.js"
export type { RawEventRecord } from "../Event.js"
export { actorPrincipalsOf, authoringOf, deprecationOf, writeRelationOf } from "../EventRegistry.js"
export type { DeprecationInfo } from "../EventRegistry.js"
export type { EventChain, PersistedEvent } from "../EventChain.js"
export { aboveBackupWatermark, backlinkIdsOf, descendantsFirst, refusalOf } from "../EventDeletion.js"
export { resolveNegatingTags } from "../Retention.js"
export { checkCanonical, isCanonicalValue, toWireBacklinks, toWireEventId, toWireEventIds } from "../EventHash.js"
export { coreOf, getByIdWithTag, queryOf } from "../EventStore.js"
export type { AppendableChain, AppendError, AppendOptions } from "../EventStore.js"
export type { FoldKind } from "../Fold.js"
export {
	compareCodePoints,
	compareValues,
	keyAlong,
	runBatched,
	stateOf,
	tripleOf,
	witnessOf,
	type Triple,
	type ReducerEvent,
} from "../Reducer.js"
export { keyPathSteps, planReducers, type ReducerPlan } from "../ReducerSql.js"
export { describe as describeQuery } from "../Pattern.js"
export * as Footprint from "../Footprint.js"
export { leavesOf, lineageConditions, lineageIds } from "../FilterLeaves.js"
export type { LineageCondition } from "../FilterLeaves.js"
export { ID_FORMAT_VERSION, ensureMetaTable, knownLayoutVersion, readLayoutVersion, runMigrations } from "../Migrations.js"
export type { MigrationRun, MigrationStep } from "../Migrations.js"
export { buildPendingChains, closeOverPendingAncestors, isPending } from "../PendingChains.js"
export type { PendingMeta } from "../PendingChains.js"
export {
	decodePosition,
	encodePosition,
	ownPositions,
	positionSequence,
	seqPositionFor,
	sequenceBounds,
	sequenceOf,
	sequenceRange,
	sequenceStart,
} from "../Position.js"
export type { ParamsOf } from "../Query.js"
export { pinnedFilters } from "../ReadContext.js"
export { paramsFor } from "../RuleParams.js"
export { checkReplicated, checkReplicatedChain, checkRequiredFrom, parentIdsOf, replicateFromRemote } from "../Replication.js"
export { deviceLedgerOver, LEDGER_ORIGIN_POSITION } from "../DeviceLedger.js"
export type { DeviceRecords } from "../DeviceLedger.js"
export { decodeQuarantinedEvent, encodeQuarantinedEvent, quarantineOver } from "../QuarantineRecords.js"
export type { QuarantineRecords } from "../QuarantineRecords.js"
export type { RecordedEvent, ReplicatedEventRefused, ReplicatedParent } from "../Replication.js"
export { allSyncPorts, sequencedOf, storeLayer, unregisteredTagCounts } from "../StoreCapabilities.js"
export type { DeviceStoreServices, SequencedPrunableServices, StoreInstance, SyncedStoreServices } from "../StoreCapabilities.js"
export { eventIdFields } from "../StoreSchemas.js"
// The sync ports (values: the stores implement them, @causalog/sync uses them), and the key-value surface
// replication state is kept in, which a key-value store package adapts its backing to (T31).
export * from "../SyncPorts.js"
export { hashDdl } from "./DdlHash.js"

// Command and query plumbing: what the Api and testing packages read to type and serve a model's
// commands and queries (AE10; a model author names commands with the root's `CommandName`, `InputOf`,
// `ErrorsOf` and `ReplyOf`).
export { DEFAULT_REQUIREMENT_CONCURRENCY, type CommandLimits } from "../CommandBuilder.js"
export type {
	AnyBoundRequirement,
	AnyCommandDefinition,
	AnyCommands,
	BoundRequirement,
	CommandsByName,
	CommandsOf,
	DefinitionOf,
	EmitsOf,
	ErrorTypeNamesOf,
	FactReader,
	InputEncodedOf,
	MaterializedContext,
	RequirementDescription,
	RequirementMetadata,
} from "../CommandRegistry.js"
export { queryKit, type QueryKit } from "../Query.js"
export { foldKit, type FoldKit } from "../Fold.js"
export * as QueryRegistry from "../QueryRegistry.js"
export { ErrorCatalogue, type ErrorCatalogueEntry, type ErrorLayer } from "../ErrorCatalogue.js"
