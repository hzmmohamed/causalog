/**
 * The root entry: what a model is written and run with (DR-71, AE10). The
 * store contract (readers, writers, positions, capabilities, the draft chain,
 * filters as data, hashing, store errors) is `graph-eventstore/store`; the
 * memory store is `graph-eventstore/memory`. One home per name: no name is
 * exported by two entries.
 *
 * @module
 */

// Writing a model: the registry, the model and its kit, rules, requirements,
// filters, and the actor a command runs as.
export * as Registry from "./Registry.js"
export * as Model from "./Model.js"
export * as Rule from "./Rule.js"
export * as Requirement from "./Requirement.js"
export * as Filter from "./Filter.js"
export * as Actor from "./Actor.js"
// The type of a registry `Registry.define` returns, named at the root so a
// package that exports one can name its type in its declarations.
export type { DefinedRegistry } from "./RegistryDefine.js"
export { type Fold, type FoldContext, type FoldKind } from "./Fold.js"
export {
	ReducerKeyUnresolved,
	ReducerValueNotInteger,
	type AnswerOfReducer,
	type Excludable,
	type Exclusion,
	type FoldSpec,
	type ListSpec,
	type Reducer,
	type ReducerSpec,
	type Selected,
	type Selector,
	type Witness,
} from "./Reducer.js"
export { type AnswerOf, type Query } from "./Query.js"

// Running it: commands and queries against the store service.
export * as Commands from "./Commands.js"
export * as Queries from "./Queries.js"
export { EventStore } from "./EventStore.js"
export type { EventId } from "./EventHash.js"
export type { EventIdBrand } from "./GraphNode.js"
export type { StoredEvent } from "./Event.js"
export {
	type CommandDefinition,
	type CommandDomainError,
	type CommandInfrastructureError,
	type CommandHandlerDefect,
	type CommandSuccess,
	type RequirementErrorInfo,
	RequirementViolation,
	RequirementFailed,
	UndeclaredEventEmitted,
} from "./CommandBuilder.js"
export type { CommandName, ErrorsOf, InputOf, ReplyOf } from "./CommandRegistry.js"

// The errors a caller handles: a command's refusals, its infrastructure
// failures, and the handler defects it dies with.
export { ChainExecutionError } from "./DraftEventChain.js"
export {
	DeprecatedEventEmitted,
	EventNotFoundError,
	InvalidBacklinkTag,
	MissingCausalParent,
	OptimisticLockError,
	PathAgreementViolated,
	PersistedStorageError,
} from "./StoreErrors.js"

// Deploying and checking it: the deployment manifest and the domain map.
export * as Deployment from "./Deployment.js"
export * as DomainMap from "./DomainMap.js"
export * as DomainLint from "./DomainLint.js"

// Not exported by any entry point (DR-15, T43): sync and its ports, the
// replicator, the push scheduler, leases, and the relational and in-memory
// projectors stay in the source tree, compiled and tested, until later
// milestones rebuild them.
