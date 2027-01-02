/**
 * The store kit: what the store packages (`@causalog/postgres`, `@causalog/sqlite`, `@causalog/kv`) and
 * `@causalog/sync` need from the core beyond its public entries, what @causalog/testing's conformance suite and
 * laws need besides, and the command plumbing the testing package reads.
 * Not public API: no semver promise covers this entry, it may change in any release, and only the store
 * packages, the sync package and the testing package of this repository import it.
 *
 * It exports no symbol another entry exports (one entry per symbol). The sync ports and the types their
 * signatures name are `causalog/sync-ports`; what a store layer provides (`Store.Core`, `Store.Hub`,
 * `Store.Device`), the query registry, the error catalogue, `describeQuery` and `Footprint` are
 * `causalog/store`; the definition types (`AnyCommandDefinition`, `ParamsOf`, …) are the root's.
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
export { aboveBackupWatermark, backlinkIdsOf, descendantsFirst, refusalOf } from "../EventDeletion.js"
export { resolveNegatingTags } from "../Retention.js"
export { checkCanonical, isCanonicalValue, toWireBacklinks, toWireEventId, toWireEventIds } from "../EventHash.js"
export { coreOf, findByIdOf, getByIdWithTag, queryOf } from "../EventStore.js"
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
export { leavesOf, lineageConditions, lineageIds } from "../FilterLeaves.js"
export type { LineageCondition } from "../FilterLeaves.js"
export { ID_FORMAT_VERSION, ensureMetaTable, knownLayoutVersion, readLayoutVersion, runMigrations } from "../Migrations.js"
export type { MigrationRun, MigrationStep } from "../Migrations.js"
export { encodeInput } from "../InputInvalid.js"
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
export { pinnedFilters } from "../ReadContext.js"
export { paramsFor } from "../RuleParams.js"
export { checkReplicated, checkReplicatedChain, checkRequiredFrom, parentIdsOf, replicateFromRemote } from "../Replication.js"
export { deviceLedgerOver, LEDGER_ORIGIN_POSITION } from "../DeviceLedger.js"
export type { DeviceRecords } from "../DeviceLedger.js"
export { decodeQuarantinedEvent, encodeQuarantinedEvent, quarantineOver } from "../QuarantineRecords.js"
export type { QuarantineRecords } from "../QuarantineRecords.js"
export type { RecordedEvent, ReplicatedEventRefused, ReplicatedParent } from "../Replication.js"
export { allSyncPorts, sequencedOf, storeLayer, unregisteredTagCounts } from "../StoreCapabilities.js"
export type { StoreInstance } from "../StoreCapabilities.js"
export { eventIdFields } from "../StoreSchemas.js"
export { hashDdl } from "./DdlHash.js"

// Command and query plumbing: what the testing package reads to type a model's commands and queries (AE10; a
// model author and the Api package read a command's types from the command, with the root's
// `Commands.InputOf`, `SuccessOf` and `FailureOf`, `AnyCommandDefinition` and `ParamsOf`).
export { DEFAULT_REQUIREMENT_CONCURRENCY, type CommandTuning } from "../CommandBuilder.js"
// What the command explorer runs a reaction's step with: the seed and time a reaction's run gives its command.
export { ReactionRun, type ReactionRunShape } from "../CommandBuilder.js"
export type {
	AnyBoundRequirement,
	AnyCommands,
	BoundRequirement,
	CommandsByName,
	CommandsOf,
	EmitsOf,
	ErrorTypeNamesOf,
	FactReader,
	MaterializedContext,
	RequirementDescription,
	RequirementMetadata,
} from "../CommandRegistry.js"
export { queryKit, type QueryKit } from "../Query.js"
export { foldKit, type FoldKit } from "../Fold.js"
export { isStorageFailure } from "../StorageFailure.js"

// What @causalog/projection-postgres and @causalog/projection-hosting build on: the warm folds' port, the retries of a
// transient or conflicting failure, the fields of a failure, the reducers' kit and the payload fields they read.
export { WarmFolds } from "../WarmFolds.js"
export { isTransientError, retryConflicts, retryTransient } from "../TransientError.js"
export { failureFields, failureMessage } from "../Failure.js"
export { reducerKit, select } from "../Reducer.js"
export { payloadFields, plainKind } from "../ReducerSql.js"
export { isIdList } from "../FilterLeaves.js"
export type { SequencedPrunableServices } from "../StoreCapabilities.js"
