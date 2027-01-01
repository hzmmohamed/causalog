/**
 * The root entry: what a model is written and run with (DR-71). The
 * store contract (readers, writers, positions, capabilities, the draft chain,
 * filters as data, hashing, store errors) is `causalog/store`; the
 * memory store is `causalog/memory`. One home per name: no name is
 * exported by two entries.
 *
 * @module
 */

// Writing a model: the registry, the model and its kit, and the actor a command
// runs as. Definitions come from the kit, running from the root: the kit of a
// registry (`Model.kit(registry)`) makes every command, query, requirement,
// rule and filter, and the root names their types only.
export * as Registry from "./Registry.js"
export * as Model from "./Model.js"
/** A rule's types (`Rule.AnyRule`); a rule is made with the kit's `Rule.always`, `stable` or `sometimes`. */
export type * as Rule from "./Rule.js"
/** A requirement's types (`Requirement.Bound`); a requirement is made with the kit's `Requirement.make`. */
export type * as Requirement from "./Requirement.js"
/** A filter's types (`Filter.TagFilter`); a filter is made with the kit's `Filter.tag`. */
export type * as Filter from "./Filter.js"
/** A command's types (`Command.Make`); a command is made with the kit's `Command.make` or `Command.record`. */
export type * as Command from "./Command.js"
export * as Actor from "./Actor.js"
export * as Authentication from "./Authentication.js"
// The type of a registry `Registry.define` returns, named at the root so a
// package that exports one can name its type in its declarations.
export type { DefinedRegistry } from "./RegistryDefine.js"
export { type Fold } from "./Fold.js"
export * as Reducers from "./Reducers.js"
export { type AnswerOf, type ParamsOf, type Query, QueryBoundExceeded, QueryUnserved, ShadowReadDiffered } from "./Query.js"
// A query's own SQL for a `list` or `reduce` fold (Q07b).
export * as Accelerate from "./Accelerate.js"
// How a query's answer is kept: its materialisation policy (Q07).
export * as Materialize from "./Materialize.js"

// Running it: commands and queries against the store service.
export * as Commands from "./Commands.js"
export * as Reaction from "./Reaction.js"
export * as Queries from "./Queries.js"
export * as Rewrite from "./Rewrite.js"
export { EventStore } from "./EventStore.js"
export type { EventId, EventTagBrand } from "./GraphNode.js"
export type { StoredEvent } from "./Event.js"
export {
	ActorBacklinkMismatched,
	type CommandDefinition,
	type CommandDomainError,
	type CommandInfrastructureError,
	type CommandHandlerDefect,
	type CommandSuccess,
	AppendConflicted,
	UndeclaredEventEmitted,
} from "./CommandBuilder.js"
// A command's own types are read from it under `Commands`: `Commands.InputOf<typeof LoanBook>`.
export type { AnyCommandDefinition } from "./CommandRegistry.js"

// The errors a caller handles: a command's refusals, its infrastructure
// failures, and the handler defects it dies with.
export { ChainRefUnresolved, DraftPayloadInvalid } from "./DraftEventChain.js"
// An input or a query's parameters that do not decode: the same tag in process and over the wire.
export { InputInvalid } from "./InputInvalid.js"
export {
	BacklinkMissing,
	DeprecatedEventEmitted,
	EventNotFound,
	BacklinkTagInvalid,
	CausalParentMissing,
	PathAgreementViolated,
	StorageBusy,
	StorageRejected,
	StorageUnreachable,
	StoredRowUndecodable,
	type ReadFailure,
	type StorageFailure,
} from "./StoreErrors.js"
// A history rewrite's failures (RW02).
export { RewriteEventsMismatched, RewriteAnswerChanged, RewriteTargetNotEmpty, RewriteTransformInvalid } from "./Rewrite.js"
// Authentication's two failures (I03): a bad credential, a provider out of reach. Exported here only.
export { AuthenticationUnavailable, Unauthenticated } from "./StoreErrors.js"

// Deploying and checking it: the deployment manifest and the domain map.
export * as Deployment from "./Deployment.js"
export * as DomainMap from "./DomainMap.js"
export * as DomainLint from "./DomainLint.js"

// Sync is the package @causalog/sync (T44b); the ports the stores implement for
// it are `causalog/sync-ports`. Not exported by any entry point (DR-15, T43):
// leases and the relational and in-memory projectors stay in the source tree,
// compiled and tested, until later milestones rebuild them.
