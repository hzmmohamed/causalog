import {
	Array as Arr,
	Context,
	Data,
	DateTime,
	Duration,
	Effect,
	Option,
	Predicate,
	Result,
	Schema as S,
	Schema,
} from "effect"

import { Pipeable, Stream } from "effect"

import * as Actor from "./Actor.js"
import { readContext } from "./ContextReads.js"
import { PlanChanged } from "./Commands.js"
import { DraftEventChain, isNodeRef } from "./DraftEventChain.js"
import { drawCommandSeed } from "./EventHash.js"
import { actorPrincipalsOf, identityOf, isWriteOptionalBacklink } from "./EventRegistry.js"
import { EventStore, EventStoreReader } from "./EventStore.js"
import { InputInvalid } from "./InputInvalid.js"

import type {
	AnyBoundRequirement,
	FactReader,
	MaterializedContext,
	RequirementMetadata,
} from "./CommandRegistry.js"
import type { ChainResolutionFailure } from "./ChainResolution.js"
import type * as Requirement from "./Requirement.js"
import type { AnyRegistry } from "./EventRegistry.js"
import type { AdvisoryRead, ReadContext } from "./ReadContext.js"
import type { AppendResult, EventStoreReaderShape } from "./EventStore.js"
import type {
	BacklinkMissing,
	PathAgreementViolated,
	DeprecatedEventEmitted,
	EventNotFound,
	BacklinkTagInvalid,
	CausalParentMissing,
	ContextChanged,
	ReadFailure,
	StorageFailure,
} from "./StoreErrors.js"
import type { StoredEvent } from "./Event.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { Position } from "./Position.js"

/**
 * Domain outcomes — the system worked correctly, the command was rejected
 * for business or input reasons. These are returned as Either.Left in the
 * success channel so OTEL spans stay UNSET (not ERROR).
 *
 * - a refusal, tagged by the name its requirement gave `refuse` (one of
 *   `Errors`): the first failed requirement's, the others in its `others`
 *   (HTTP 409)
 * - AppendConflicted: the command's reads changed before its append on every
 *   attempt its retries allow; run it again (HTTP 409, retryable)
 * - InputInvalid: an input that does not decode with the command's schema
 *   (HTTP 400), an `Id.existing` id that names no event of its tag among them
 *
 * @since 0.1.0
 * @public
 */
export type CommandDomainError<Errors extends string = string> =
	| Requirement.RefusalOf<Errors>
	| AppendConflicted
	| InputInvalid

/**
 * Infrastructure errors — external system failures.
 * These remain in the Effect error channel so OTEL spans get status ERROR.
 *
 * @since 0.1.0
 * @public
 */
export type CommandInfrastructureError = ReadFailure | ChainResolutionFailure

/**
 * Developer bugs — defects in command handler or event definitions.
 * These are converted to Effect.die (defects) at the command execution boundary.
 * They indicate code that needs fixing, not runtime conditions.
 *
 * - CausalParentMissing: handler referenced a non-existent parent event
 * - BacklinkTagInvalid: handler pointed a backlink at an event of a tag the
 *   registry doesn't declare for that key — the input's `Id.existing(tag)`
 *   brand says what it should be; this is the runtime backstop
 * - BacklinkMissing: handler's chain omits a `"from-now"` backlink (the type
 *   level requires it; this is the runtime backstop)
 * - PathAgreementViolated: handler violated path agreements
 * - EventNotFound: the store could not find an event the command needed
 *   (an `Id.existing` miss is an InputInvalid, not this)
 * - DeprecatedEventEmitted: handler emitted a deprecated event (the type level
 *   rejects it in `emits`; this is the runtime backstop)
 * - UndeclaredEventEmitted: handler's chain holds a tag the command does not
 *   declare in `emits` (the type level rejects it in `handle`; this
 *   is the runtime backstop)
 * - ActorBacklinkMismatched: an actor backlink of the handler's chain is not the
 *   running actor's principal (the handler set it; the type level does not let
 *   it), or a required one could not be filled (the actor has no principal of
 *   its kind)
 *
 * @since 0.1.0
 * @public
 */
export type CommandHandlerDefect =
	| CausalParentMissing
	| BacklinkTagInvalid
	| BacklinkMissing
	| PathAgreementViolated
	| EventNotFound
	| DeprecatedEventEmitted
	| UndeclaredEventEmitted
	| ActorBacklinkMismatched

/**
 * A command's append found its reads changed (the store's `ContextChanged`)
 * on every attempt its retries allow (`retryOnConflict`, plus the first):
 * another append landed an event one of its pinned reads matches between its
 * read and its append. Nothing was appended; running the command again can
 * succeed. `command` names it, `attempts` is how many runs it made and
 * `reads` the reads it had pinned (a requirement's query by its name, a
 * `reads` key by its key). Its row:
 * https://hzmmohamed.github.io/causalog/reference/errors#appendconflicted
 *
 * @since 0.1.0
 * @public
 */
export class AppendConflicted extends S.TaggedError<AppendConflicted>()("AppendConflicted", {
	command: S.String,
	attempts: S.Number,
	reads: S.Array(S.String),
}) {
	override get message(): string {
		return `${this.command}: what it read (${this.reads.join(", ") || "its reads"}) changed before its append, on ${this.attempts === 1 ? "its one attempt" : `each of its ${this.attempts} attempts`}; nothing was appended, run the command again`
	}
}

/**
 * A handler built a chain holding a tag its command does not declare in
 * `emits`: a defect in the handler, raised as `Effect.die` before
 * anything is appended.
 *
 * @since 0.1.0
 * @public
 */
export class UndeclaredEventEmitted extends S.TaggedError<UndeclaredEventEmitted>()(
	"UndeclaredEventEmitted",
	{
		command: S.String,
		/** The chain's tags outside `emits`. */
		tags: S.Array(S.String),
		/** The tags the command declares. */
		emits: S.Array(S.String),
	}
) {}

/**
 * An actor backlink of a handler's chain (`Registry.define`'s `actor`) is not
 * the running actor's principal of its kind: the handler set it to something
 * else, or the actor has no such principal and the backlink is required. A
 * defect in the handler or in who runs the command, raised as `Effect.die`
 * before anything is appended. The pipeline fills actor backlinks; a handler
 * never sets them.
 *
 * @since 0.1.0
 * @public
 */
export class ActorBacklinkMismatched extends S.TaggedError<ActorBacklinkMismatched>()(
	"ActorBacklinkMismatched",
	{
		command: S.String,
		tag: S.String,
		key: S.String,
		/** The principal kind the backlink is filled from. */
		principal: S.String,
		/** The actor's principal of that kind, when it has one. */
		expected: S.optional(S.String),
		/** What the chain held, when it held an id. */
		actual: S.optional(S.String),
	}
) {
	override get message(): string {
		return this.expected === undefined
			? `${this.command}: ${this.tag}.${this.key} is an actor backlink filled from the actor's ${this.principal}, and the running actor has none`
			: `${this.command}: ${this.tag}.${this.key} is an actor backlink filled from the actor's ${this.principal} (${this.expected}); the handler set it to ${this.actual ?? "something else"}`
	}
}

/**
 * What a command returns when it succeeds: the ids of the chain it appended
 * (all of them, by name, and the ones this run wrote) and the commit token.
 *
 * `ids` and `position` together are the commit token (`docs/architecture/queries.md`
 * §4): `position` is the store's position after the append, issued by the
 * store and opaque to callers. `reply` is the value the handler
 * produced for a command that declares `reply`; `undefined` otherwise.
 *
 * @since 0.1.0
 * @public
 */
export interface CommandSuccess<
	EReg extends AnyRegistry,
	Named extends DraftEventChain.Defined = DraftEventChain.Defined,
	Reply = unknown,
> {
	/** The chain's named events' ids, by the name given in the chain. */
	readonly ids: AppendResult<EReg, Named>["ids"]
	/** Every id of the chain, in chain order. */
	readonly all: AppendResult<EReg, Named>["all"]
	/** The ids this run stored, in chain order (the rest were already held). */
	readonly appended: AppendResult<EReg, Named>["appended"]
	readonly position: Position
	readonly reply: Reply
}

/**
 * @since 0.1.0
 * @public
 */
export interface CommandDefinition<
	EReg extends AnyRegistry,
	Input extends S.Top = S.Top,
	Named extends DraftEventChain.Defined = DraftEventChain.Defined,
	Reply = unknown,
	R = never,
	Name extends string = string,
	Emits extends keyof EReg["events"] & string = keyof EReg["events"] & string,
	Errors extends string = string,
> extends Pipeable.Pipeable {
	readonly name: Name
	readonly metadata: CommandMetadata
	readonly inputSchema: Input
	readonly emits: ReadonlyArray<Emits>
	/** The schema the command's `reply` declares, if any. */
	readonly replySchema: S.Top | undefined
	/** The refusals the command's requirements give (`Commands.FailureOf` names them), in declaration order. */
	readonly requirementErrors: ReadonlyArray<Requirement.RefusalClass<Errors>>
	/** The orchestrated execution logic.
	 *
	 * Returns Result.succeed(CommandSuccess) on success, Result.fail(CommandDomainError)
	 * on domain rejection. Infrastructure errors remain in the Effect error channel.
	 * Handler defects (CausalParentMissing, etc.) become Effect.die.
	 *
	 * This separation ensures OTEL spans are only marked ERROR for infrastructure
	 * failures, not business rule rejections (per OTEL semantic conventions).
	 *
	 * `R` is the services the command's `handle` reads: the caller
	 * provides them (the `Actor` among them, per request) besides the store.
	 */
	readonly execute: (
		input: unknown
	) => Effect.Effect<
		Result.Result<CommandSuccess<EReg, Named, Reply>, CommandDomainError<Errors>>,
		CommandInfrastructureError,
		EventStore | R
	>
	/**
	 * The run up to its append, exactly (decode, requirements, handler), then
	 * what the run would append instead of appending it: {@link CommandPlan}.
	 * Nothing is stored. The same refusals as `execute`, as `Result.fail`.
	 */
	readonly plan: (
		input: unknown
	) => Effect.Effect<Result.Result<CommandPlan, CommandDomainError<Errors>>, CommandInfrastructureError, EventStore | R>
	/**
	 * Appends exactly the events of `plan` (one `plan` answered for this
	 * `input`), or nothing (DR-80). The run is `execute`'s up to its append,
	 * as whoever runs it now; its draft must be the plan's events, field for
	 * field, and it appends against `plan.at`, so an event a pinned read
	 * matches stored since the plan refuses it. Refuses with
	 * {@link PlanChanged} when the draft differs (`reason: "events"`; a
	 * handler-set `occurredAt` included) or the store moved under the plan's
	 * reads (`reason: "moved"`), and with `execute`'s refusals otherwise;
	 * never retried on a conflict.
	 *
	 * `options.onAppend` runs just before the append starts: a caller that
	 * must know whether a failure may have followed a commit (`Api.confirm` of `@causalog/api`)
	 * marks it there. A failure before it appended nothing.
	 */
	readonly runPlan: (
		input: unknown,
		plan: CommandPlan,
		options?: RunPlanOptions
	) => Effect.Effect<
		Result.Result<CommandSuccess<EReg, Named, Reply>, CommandDomainError<Errors> | PlanChanged>,
		CommandInfrastructureError,
		EventStore | R
	>
}

/** Options of `runPlan`. */
export interface RunPlanOptions {
	/** Runs just before the append starts (after the draft matched the plan); nothing was appended before it. */
	readonly onAppend?: Effect.Effect<void>
}

/**
 * A backlink of a planned event: an event id, or `{ ref }`, the name of an
 * earlier event of the same plan (its id is known only once appended).
 */
export type PlannedBacklink = string | { readonly ref: string }

/** One event of a {@link CommandPlan}. */
export interface PlannedEvent {
	/** Its name in the chain; `null` for an anonymous node. */
	readonly name: string | null
	readonly tag: string
	/** Encoded with its event's payload schema. */
	readonly payload: unknown
	/** By key: one {@link PlannedBacklink}, or an array of them for a many-valued backlink. */
	readonly backlinks: Readonly<Record<string, PlannedBacklink | ReadonlyArray<PlannedBacklink>>>
	/**
	 * When the event happened, as the handler set it (ISO 8601, UTC; part of
	 * the event's id). Absent when the store sets it at append.
	 */
	readonly occurredAt?: string
}

/**
 * What a command would append (`CommandDefinition.plan`, `Commands.plan`):
 * the draft events in chain order ({@link PlannedEvent}: payloads encoded
 * with their event's schema, backlinks as event ids or `{ ref }` to an
 * earlier event of the plan, in arrays too); the requirements that held; the
 * position its reads were taken at, if it read (`runPlan` appends against
 * it); and the reply, encoded with the command's reply schema.
 */
export interface CommandPlan {
	readonly events: ReadonlyArray<PlannedEvent>
	readonly requirements: ReadonlyArray<string>
	/** Absent when the command read nothing. */
	readonly at?: Position
	/** The handler's reply, encoded with the command's `reply` schema, when it declares one. */
	readonly reply?: unknown
}

/**
 * A reaction's run of a command (`Reaction.ts`, `docs/spec/event-id.md` §4.1): the seed its events derive their
 * nonces and salts from, the `occurredAt` an event the handler leaves undated takes (the triggering event's), and
 * `start`, called as each command of the run starts, which dies on the second.
 *
 * @internal
 */
export interface ReactionRunShape {
	readonly seed: Uint8Array
	readonly occurredAt: DateTime.Utc
	readonly start: (command: string) => Effect.Effect<void>
}

/**
 * The reaction whose run is running, if any: `Reaction.layer` provides it around each run, and `execute` reads it.
 *
 * @internal
 */
export const ReactionRun = Context.Reference<ReactionRunShape | undefined>("causalog/ReactionRun", {
	defaultValue: () => undefined,
})

/** `chain` with each event the handler left undated dated `occurredAt` (a reaction's trigger's time). */
const datedChain = <C extends { readonly nodes: ReadonlyArray<{ readonly occurredAt?: DateTime.Utc | undefined }> }>(
	chain: C,
	occurredAt: DateTime.Utc
): C =>
	chain.nodes.every((node) => node.occurredAt !== undefined)
		? chain
		: // The chain's constructor is private: the same chain, its own fields copied, with dated nodes.
			Object.assign(Object.create(Object.getPrototypeOf(chain) as object) as C, chain, {
				nodes: chain.nodes.map((node) => (node.occurredAt === undefined ? { ...node, occurredAt } : node)),
			})

/** How a pipeline run ends: `execute` appends, `plan` answers the draft, `runPlan` appends only the plan's draft. */
type RunMode = (
	| { readonly _tag: "execute" }
	| { readonly _tag: "plan" }
	| { readonly _tag: "runPlan"; readonly plan: CommandPlan; readonly onAppend: Effect.Effect<void> }
) & {
	/** The reaction whose run this is, if any: its seed and its trigger's time, for every mode alike. */
	readonly reaction?: ReactionRunShape | undefined
}

/** One run's end inside `build`: appended (a run) or planned (a plan). */
type RunOutcome =
	| { readonly _tag: "Appended"; readonly success: CommandSuccess<any> }
	| { readonly _tag: "Planned"; readonly plan: CommandPlan }

const describeBacklink = (value: unknown): PlannedBacklink | ReadonlyArray<PlannedBacklink> => {
	const one = (v: unknown): PlannedBacklink => (isNodeRef(v) ? { ref: v.name } : String(v))
	return Array.isArray(value) ? value.map(one) : one(value)
}

/** Two planned values the same as JSON carries them (a plan's encoded payloads and backlinks). */
const samePlanned = (a: unknown, b: unknown): boolean => {
	if (a === b) return true
	if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => samePlanned(v, b[i]))
	if (typeof a !== "object" || a === null || typeof b !== "object" || b === null || Array.isArray(b)) return false
	const defined = (o: object) => Object.entries(o).filter(([, v]) => v !== undefined)
	const left = defined(a)
	const right = new Map(defined(b))
	return left.length === right.size && left.every(([k, v]) => right.has(k) && samePlanned(v, right.get(k)))
}

/** Requirements validated at once unless the command sets `requirementConcurrency`. */
export const DEFAULT_REQUIREMENT_CONCURRENCY = 8

/** How a command runs, set with its `tuning`. */
export interface CommandTuning {
	/**
	 * Requirements resolved and validated at once ({@link DEFAULT_REQUIREMENT_CONCURRENCY}
	 * by default). Every requirement runs either way; the violations come back
	 * in declaration order.
	 */
	readonly requirementConcurrency?: number
	/** Rows the command's context may memoize (`ContextReads.ts`'s budget by default). */
	readonly contextRowBudget?: number
}

interface ExecutionSettings extends CommandTuning {
	/** Re-runs of the whole pipeline on a `ContextChanged`. */
	readonly retryOnConflict: number
}

/** A run's `ContextChanged`, with the reads it pinned by name: retried, then an `AppendConflicted`. */
class ContextChangedIn extends Data.TaggedError("ContextChangedIn")<{
	readonly changed: ContextChanged
	readonly reads: ReadonlyArray<string>
}> {}

const positiveInteger = (command: string, option: string, value: number, min: number): number => {
	if (!Number.isInteger(value) || value < min)
		throw new Error(`Command "${command}": ${option} must be an integer of at least ${min}, got ${value}`)
	return value
}

/** A requirement with its input computed and its filters resolved. */
interface ResolvedRequirement<EReg extends AnyRegistry> {
	readonly key: string
	readonly input: unknown
	readonly rule: {
		readonly filters: Readonly<Record<string, FilterExpr<EReg>>>
		readonly validate: (
			input: unknown,
			ctx: MaterializedContext<EReg, Record<string, FilterExpr<EReg>>>
		) => Effect.Effect<Requirement.Checked>
	}
	readonly metadata: RequirementMetadata
	/** Declared advisory: its reads are left out of the conflict check. */
	readonly advisory: AdvisoryRead | undefined
}

/** Resolves requirement inputs and rules, in declaration order. */
const resolveRequirements = <EReg extends AnyRegistry>(
	requirements: Record<string, AnyBoundRequirement>,
	payload: unknown,
	facts: FactReader<EReg>,
	concurrency: number
): Effect.Effect<Array<ResolvedRequirement<EReg>>> =>
	// Concurrently: a requirement that reads facts while it resolves shares a
	// batching resolver's read with its siblings.
	Effect.forEach(
		Object.entries(requirements),
		([key, bound]) => {
			const { description } = bound
			const input = bound.map(payload)
			return Effect.map(description.definition(input, facts), (rule) => ({
				key,
				input,
				rule,
				metadata: description.metadata,
				advisory: bound.advisory,
			}))
		},
		{ concurrency }
	)

/** The reader a requirement's `resolve` gets: events by id and their backlinks (B-14). */
const makeFactReader = <EReg extends AnyRegistry>(
	reader: EventStoreReaderShape<EReg>
): FactReader<EReg> => {
	return {
		getById: (id, tag) => reader.getById(id, tag),
		// TS limitation: `backlinks` is a mapped type over the registry's keys for
		// the event's tag; read here by a runtime key, as the id it holds.
		follow: (event, key) =>
			reader.getById((event.backlinks as Readonly<Record<string, string>>)[key] as string) as never,
		followOptional: (event, key) => {
			const id = (event.backlinks as Readonly<Record<string, string | undefined>>)[key]
			return (id === undefined ? Effect.succeedNone : Effect.asSome(reader.getById(id))) as never
		},
	}
}

/**
 * Where a context read's stream goes: a `reads` key, or one of a
 * requirement's own filters (by the requirement's position and
 * the filter's key). The context is captured under each read's position.
 */
type ReadSlot =
	| { readonly _tag: "Query"; readonly key: string }
	| { readonly _tag: "Requirement"; readonly requirement: number; readonly key: string }

type ContextStream<EReg extends AnyRegistry> = Stream.Stream<StoredEvent<EReg>>

/**
 * Runs a requirement's effect in a context without the `Actor` (DR-29):
 * requirements never read it, not even through `Effect.serviceOption`.
 */
const withoutActor = <A, E>(self: Effect.Effect<A, E>): Effect.Effect<A, E> =>
	Effect.updateContext(self, (context: Context.Context<never>) => Context.omit(Actor.Host.Any)(context))

/**
 * A chain with every input slot filled: one a handler may return, whatever
 * tags its `add` accepts (`handle`'s chain takes only the command's `emits`).
 */
export type SatisfiedChain<EReg extends AnyRegistry> = DraftEventChain<
	EReg,
	DraftEventChain.Defined,
	{},
	string
>

/** Every tag a chain appends: its named nodes' tags and its anonymous ones. */
export type ChainTags<C> =
	| DraftEventChain.InferDefined<C>[keyof DraftEventChain.InferDefined<C>]
	| DraftEventChain.InferAppended<C>

/**
 * `unknown` when every tag the chain appends is in `Emits`; otherwise an
 * object type the chain lacks, so returning it fails to compile with the
 * undeclared tags in the message.
 */
export type EmitsWithin<C, Emits extends string> = [Exclude<ChainTags<C>, Emits>] extends [never]
	? unknown
	: { readonly "undeclared tags (add them to emits)": Exclude<ChainTags<C>, Emits> }

/**
 * The handler as the pipeline runs it: types erased (`Command.make` states
 * them), given the decoded input, the streams of the command's reads and the
 * answers its requirements were checked against (by requirement name), and
 * returning `{ chain, reply }`.
 */
export type PipelineHandler<EReg extends AnyRegistry> = (
	input: {
		readonly payload: unknown
		readonly reads: Readonly<Record<string, Stream.Stream<StoredEvent<EReg>>>>
		readonly answers: Readonly<Record<string, unknown>>
	},
	chain: DraftEventChain<EReg, {}, {}>
) => Effect.Effect<{ readonly chain: SatisfiedChain<EReg>; readonly reply: unknown }>

/**
 * A command as `Command.make` hands it to the pipeline: the builder
 * chain that assembled it before 0.1 is gone (DR-68), and nothing outside
 * the core builds one.
 */
export interface CommandSpec<EReg extends AnyRegistry> {
	readonly name: string
	readonly metadata: CommandMetadata
	/** The input's struct; an `Id.existing` field reads the store as it decodes. */
	readonly inputSchema: S.Codec<unknown, unknown, EventStoreReader | never, never>
	readonly emits: ReadonlyArray<string>
	/** The requirements, by name, in the order `requires` lists them. */
	readonly requirements: Readonly<Record<string, AnyBoundRequirement>>
	/** The reads besides the requirements', by key, from the decoded input. */
	readonly reads: (payload: unknown) => Readonly<Record<string, FilterExpr<EReg>>>
	/** The `reads` keys declared advisory, with why. */
	readonly readAdvisory: Readonly<Record<string, AdvisoryRead>>
	readonly handler: PipelineHandler<EReg>
	readonly replySchema: S.Top | undefined
	/** Re-runs of the whole pipeline on a `ContextChanged` (default 0). */
	readonly retryOnConflict?: number
	readonly tuning?: CommandTuning
}

/**
 * The command pipeline: decode the input, resolve the requirements, capture
 * the context, validate the requirements, run the handler, append (and
 * retry on a conflict when asked). Internal: `Command.make` is the only
 * caller.
 */
export const buildCommand = <EReg extends AnyRegistry>(
	eventRegistry: EReg,
	spec: CommandSpec<EReg>
): CommandDefinition<EReg> => {
	const {
		name,
		metadata,
		inputSchema,
		emits: emitTags,
		requirements,
		reads: queryFilters,
		readAdvisory,
		handler: chainHandlerFn,
		replySchema,
	} = spec
	const execution: ExecutionSettings = {
		retryOnConflict: positiveInteger(name, "retryOnConflict", spec.retryOnConflict ?? 0, 0),
		...(spec.tuning?.requirementConcurrency === undefined
			? {}
			: {
					requirementConcurrency: positiveInteger(
						name,
						"requirementConcurrency",
						spec.tuning.requirementConcurrency,
						1
					),
				}),
		...(spec.tuning?.contextRowBudget === undefined
			? {}
			: { contextRowBudget: positiveInteger(name, "contextRowBudget", spec.tuning.contextRowBudget, 0) }),
	}
	const requirementConcurrency =
		execution.requirementConcurrency ?? DEFAULT_REQUIREMENT_CONCURRENCY

	// Erased here; the refusals' tags are the literals `ErrorsOfRequires`
	// reads (`Command.ts`).
	const requirementErrors = Object.values(requirements).flatMap(
		(bound): ReadonlyArray<Requirement.RefusalClass> => [
			bound.description.metadata.otherwise,
			...bound.description.metadata.or,
		]
	)

	// One pipeline, three spans: `command.<name>.execute`, `.plan` and `.runPlan`.
	const runner = (span: string) => Effect.fn(span)(
		function* (_payload: unknown, runSeed: () => Uint8Array, mode: RunMode) {
			const startTime = yield* DateTime.now

			yield* Effect.annotateCurrentSpan({
				"command.name": name,
				"command.mode": mode._tag,
				...(metadata.version === undefined ? {} : { "command.version": metadata.version }),
				"command.emits": emitTags.join(","),
			})

			yield* Effect.logTrace(mode._tag === "plan" ? "Command plan started" : "Command execution started", {
				command: name,
				mode: mode._tag,
				version: metadata.version,
			})

			const store = yield* EventStore.for(eventRegistry)

			// 0. Parse the command payload
			yield* Effect.logTrace("Parsing command payload")
			// The schemas may need the reader (`eventId(tag)` looks the id up);
			// their service channel is generic here, so it is fixed to the reader
			// and provided in full. The fields decode concurrently, so the lookups
			// overlap and a field that reads through a batching resolver (the
			// accounts of auth ids, commands.ts) shares one read with its siblings.
			const payload = yield* Schema.decodeUnknownEffect(
				inputSchema as S.Codec<unknown, unknown, EventStoreReader>,
				{ concurrency: "unbounded" }
			)(_payload).pipe(
				Effect.provideService(EventStoreReader, store),
				Effect.mapError((error) => InputInvalid.fromSchemaError(error, { command: name }, inputSchema))
			)

			yield* Effect.annotateCurrentSpan({ "command.payload_parsed": true })

			// 1. Resolve the requirements' inputs and filters (without the
			// Actor). A `resolve` step reads only immutable facts (B-14).
			const runtimeRequirements = yield* resolveRequirements(
				requirements,
				payload,
				makeFactReader(store),
				requirementConcurrency
			).pipe(withoutActor)

			const requirementNames = runtimeRequirements.map((i) => i.key)
			yield* Effect.annotateCurrentSpan({
				"command.requirement_count": runtimeRequirements.length,
				"command.requirements": requirementNames.join(","),
			})

			yield* Effect.logTrace("Resolved runtime requirements", {
				requirementCount: runtimeRequirements.length,
				requirements: requirementNames,
			})

			// Every read of the context, by where its stream goes: the
			// command's `reads` and each requirement's own filters.
			const queries = queryFilters(payload)
			const reads: ReadonlyArray<{
				readonly slot: ReadSlot
				readonly filter: FilterExpr<EReg>
				readonly advisory: AdvisoryRead | undefined
			}> = [
				...Object.entries(queries).map(([key, filter]) => ({
					slot: { _tag: "Query" as const, key },
					filter,
					advisory: readAdvisory[key],
				})),
				...runtimeRequirements.flatMap(({ rule, advisory }, requirement) =>
					Object.entries(rule.filters).map(([key, filter]) => ({
						slot: { _tag: "Requirement" as const, requirement, key },
						filter,
						advisory,
					}))
				),
			]
			// A command that pins nothing is checked against nothing: no
			// `validatedAgainst`, and with no reads at all no capture (B4).
			const pinsSomething = reads.some(({ advisory }) => advisory === undefined)
			// The context is captured by position; a conflict names the reads
			// it pinned as the command declares them: a requirement's query by
			// its name, a `reads` key by its key.
			const readName = (index: string): string => {
				const read = reads[Number(index)]
				return read === undefined ? index : read.slot.key
			}

			yield* Effect.annotateCurrentSpan({
				"command.filter_count": reads.length,
			})

			// 2. Capture Context. Equal filters are read once and each read runs
			// at most once (ContextReads.ts): a fold per direction replays the
			// first run's rows instead of querying again.
			yield* Effect.logTrace("Capturing causal context", { filterCount: reads.length })
			const captured =
				reads.length === 0
					? Option.none()
					: Option.some(
							yield* readContext(
								(filters, options) => store.captureContext(filters, options),
								Object.fromEntries(reads.map(({ filter }, index) => [String(index), filter])),
								{
									advisory: Object.fromEntries(
										reads.flatMap(({ advisory }, index) =>
											advisory === undefined ? [] : [[String(index), advisory] as const]
										)
									),
									...(execution.contextRowBudget === undefined
										? {}
										: { rowBudget: execution.contextRowBudget }),
								}
							)
						)

			if (Option.isSome(captured)) {
				yield* Effect.annotateCurrentSpan({
					"command.context_at": captured.value.context.at,
					"command.distinct_reads": captured.value.distinctReads,
				})
			}

			// Each read's stream, to the slot that declared it.
			const queryResults: Record<string, ContextStream<EReg>> = {}
			const requirementStreams: Array<Record<string, ContextStream<EReg>>> =
				runtimeRequirements.map(() => ({}))
			for (const [index, { slot }] of reads.entries()) {
				// The context's rows are the nodes its filters matched.
				const stream = Option.match(captured, {
					onNone: () => Stream.empty,
					onSome: ({ streams }) => streams[String(index)] ?? Stream.empty,
				}) as ContextStream<EReg>
				switch (slot._tag) {
					case "Query":
						queryResults[slot.key] = stream
						break
					case "Requirement":
						requirementStreams[slot.requirement]![slot.key] = stream
				}
			}

			// 3. Validate every requirement (without the Actor), with bounded
			// concurrency; the violations keep declaration order.
			yield* Effect.logTrace("Validating requirements", {
				requirementCount: runtimeRequirements.length,
			})

			// The answer each requirement was checked against, by position: the
			// handler gets them by name (AE12), with no second fold.
			const checkedAnswers: Array<unknown> = runtimeRequirements.map(() => undefined)
			const outcomes = yield* Effect.forEach(
				runtimeRequirements,
				({ key, input, rule, metadata }, index) =>
					Effect.gen(function* () {
						const { outcome, answer } = yield* rule.validate(input, requirementStreams[index]!)
						checkedAnswers[index] = answer
						if (outcome === true) {
							yield* Effect.logTrace("Requirement validated", { requirement: key })
							return Option.none<{
								readonly refusal: Requirement.RefusalClass
								readonly fields: Omit<Requirement.RefusalFields, "others">
							}>()
						}
						yield* Effect.logTrace("Requirement validation failed", {
							requirement: key,
						})
						const named = outcome === false ? undefined : outcome
						// The refusal is one the requirement declares: `otherwise`, or one of `or`.
						const refusal = yield* Option.match(Option.fromNullishOr(named?.name), {
							onNone: () => Effect.succeed(metadata.otherwise),
							onSome: (refusalName) =>
								Option.match(
									Arr.findFirst([metadata.otherwise, ...metadata.or], (declared) => declared.tag === refusalName),
									{
										onNone: () =>
											Effect.die(
												new Error(
													`Requirement "${key}" refused with ${refusalName}, which it does not declare (its otherwise or one of its or).`
												)
											),
										onSome: Effect.succeed,
									}
								),
						})
						return Option.some({
							refusal,
							fields: {
								requirement: key,
								message: named?.message ?? refusal.defaultMessage,
								...(named?.subjectId === undefined ? {} : { subjectId: named.subjectId }),
							},
						})
					}),
				{ concurrency: requirementConcurrency }
			).pipe(withoutActor)

			// The first failed requirement's refusal, in declaration order, with the others beside it.
			const [first, ...others] = Arr.getSomes(outcomes)
			if (first !== undefined) {
				const refused = new first.refusal({
					...first.fields,
					others: others.map(({ refusal, fields }) => ({ _tag: refusal.tag, ...fields })),
				})
				yield* Effect.annotateCurrentSpan({
					"command.success": false,
					"command.outcome": "requirement_failed",
					"command.requirement_error": refused._tag,
					"command.requirement_message": refused.message,
				})
				return Result.fail<Requirement.Refusal>(refused)
			}

			yield* Effect.annotateCurrentSpan({
				"command.requirements_validated": true,
			})

			// 4. Build EventChain from handler, with the streams of its reads
			yield* Effect.logTrace("Building event chain from handler")
			// The actor's principals pre-fill the chain's actor backlinks (I05).
			const principals = Option.match(yield* Effect.serviceOption(Actor.Host.Any), {
				onNone: () => ({}),
				onSome: (actor) => actor.principals,
			})
			const chainBuilder = DraftEventChain.make(eventRegistry, { principals })

			const answers: Record<string, unknown> = {}
			for (const [index, { key }] of runtimeRequirements.entries()) answers[key] = checkedAnswers[index]
			const { chain: handlerChain, reply } = yield* chainHandlerFn(
				{ payload, reads: queryResults, answers },
				chainBuilder
			)
			// A node composed in from a chain built elsewhere is filled too. In a
			// reaction's run, an undated event takes the trigger's time.
			const reaction = mode.reaction
			const actorChain = handlerChain.withActor(principals)
			const eventChain = reaction === undefined ? actorChain : datedChain(actorChain, reaction.occurredAt)

			// A tag outside `emits` is a handler defect (the handler's
			// type rejects it; this is the runtime backstop).
			const declared: ReadonlyArray<string> = emitTags
			const undeclared = Arr.dedupe(
				eventChain.nodes.map((node) => node.tag).filter((tag) => !declared.includes(tag))
			)
			if (undeclared.length > 0) {
				return yield* Effect.die(
					new UndeclaredEventEmitted({ command: name, tags: undeclared, emits: [...declared] })
				)
			}

			// An actor backlink is the actor's principal, or a defect (the
			// handler's type does not let it set one; this is the backstop).
			for (const node of eventChain.nodes) {
				for (const [key, principal] of actorPrincipalsOf(eventRegistry, node.tag)) {
					const expected = (principals as Readonly<Record<string, string | undefined>>)[principal]
					const actual: unknown = (node.backlinks as Readonly<Record<string, unknown>>)[key]
					const required = !isWriteOptionalBacklink(eventRegistry.events[node.tag]?.backlinks[key])
					if (actual === expected && (actual !== undefined || !required)) continue
					return yield* Effect.die(
						new ActorBacklinkMismatched({
							command: name,
							tag: node.tag,
							key,
							principal,
							...(expected === undefined ? {} : { expected }),
							...(typeof actual === "string" ? { actual } : {}),
						})
					)
				}
			}

			yield* Effect.annotateCurrentSpan({
				"command.chain_nodes": eventChain.nodes.length,
			})

			yield* Effect.logTrace("Event chain built", {
				nodeCount: eventChain.nodes.length,
				nodeNames: eventChain.nodes.map((n) => n.name),
			})

			// An occurrence tag's nonce comes from the run's seed (spec §4.1); a
			// reaction's seed is always given, derived from its trigger.
			const seeded =
				reaction !== undefined ||
				eventChain.nodes.some((node) => identityOf(eventChain.registry, node.tag) === "occurrence")
				? { seed: runSeed() }
				: {}

			// 5. What the run would append: a plan ends here, nothing appended;
			// `runPlan` goes on only when it is the plan's, field for field (DR-80).
			const planned = (): ReadonlyArray<PlannedEvent> =>
				eventChain.nodes.map((node) => {
					const definition = (eventRegistry.events as Readonly<Record<string, { readonly payload?: S.Top }>>)[
						node.tag
					]
					return {
						name: node.name,
						tag: node.tag,
						payload:
							definition?.payload === undefined
								? node.payload
								: Schema.encodeUnknownSync(definition.payload as S.Codec<unknown, unknown>)(node.payload),
						backlinks: Object.fromEntries(
							Object.entries((node.backlinks ?? {}) as Readonly<Record<string, unknown>>)
								.filter(([, value]) => value !== undefined)
								.map(([key, value]) => [key, describeBacklink(value)])
						),
						// Stored and hashed into the id: in the plan, and so compared (DR-80).
						...(node.occurredAt === undefined ? {} : { occurredAt: DateTime.formatIso(node.occurredAt) }),
					}
				})
			if (mode._tag === "plan") {
				return Result.succeed<RunOutcome>({
					_tag: "Planned",
					plan: {
						events: planned(),
						requirements: requirementNames,
						...Option.match(captured, { onNone: () => ({}), onSome: ({ context }) => ({ at: context.at }) }),
						// Encoded as the run's answer is on the wire (`reply`'s schema).
						...(reply === undefined
							? {}
							: {
									reply:
										replySchema === undefined
											? reply
											: Schema.encodeUnknownSync(replySchema as S.Codec<unknown, unknown>)(reply),
								}),
					},
				})
			}
			if (mode._tag === "runPlan" && !samePlanned(planned(), mode.plan.events)) {
				yield* Effect.annotateCurrentSpan({ "command.plan_changed": "events" })
				return yield* Effect.fail(new PlanChanged({ command: name, reason: "events" }))
			}

			// 6. Execute the EventChain: `runPlan` against the plan's position,
			// so what was stored since the plan, not since this run read, refuses it.
			yield* Effect.logTrace("Executing event chain")
			const against = (context: ReadContext<EReg>): ReadContext<EReg> =>
				mode._tag === "runPlan" && mode.plan.at !== undefined ? { ...context, at: mode.plan.at } : context
			const append = Option.match(
				Option.filter(captured, () => pinsSomething),
				{
					onNone: () => store.append(eventChain, seeded),
					onSome: ({ context }) =>
						store.append(eventChain, { validatedAgainst: against(context as ReadContext<EReg>), ...seeded }),
				}
			)
			if (mode._tag === "runPlan") yield* mode.onAppend
			const appended = yield* mode._tag === "runPlan"
				? append.pipe(
						Effect.catchTags({
							ContextChanged: () => Effect.fail(new PlanChanged({ command: name, reason: "moved" })),
							PositionFromAnotherInstance: () =>
								Effect.fail(new PlanChanged({ command: name, reason: "moved" })),
						})
					)
				: append.pipe(
						Effect.catchTag("ContextChanged", (changed) =>
							Effect.fail(
								new ContextChangedIn({
									changed,
									reads: Arr.dedupe(changed.reads.map(readName)),
								})
							)
						)
					)
			const resolvedIds = appended.all

			const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))

			yield* Effect.annotateCurrentSpan({
				"command.duration_ms": durationMs,
				"command.success": true,
				"command.events_appended": Object.keys(resolvedIds).length,
			})

			yield* Effect.logTrace("Command execution completed", {
				command: name,
				eventsAppended: Object.keys(resolvedIds).length,
				durationMs,
			})

			// The chain's names are the handler's (`Command.make` types them).
			const success: CommandSuccess<EReg> = {
				ids: appended.ids,
				all: appended.all,
				appended: appended.appended,
				position: appended.position,
				reply,
			}
			return Result.succeed<RunOutcome>({ _tag: "Appended", success })
		},
		(effect) =>
			effect.pipe(
				// 0. A conflict re-runs the whole pipeline, when the command asks.
				(self) =>
					execution.retryOnConflict === 0
						? self
						: Effect.retry(self, {
								times: execution.retryOnConflict,
								while: (e) => Predicate.isTagged(e, "ContextChangedIn"),
							}),
				// 1. Domain errors → Either.left (span stays UNSET); a refusal
				// is already one.
				Effect.catchTag("ContextChangedIn", (e) =>
					Effect.gen(function* () {
						yield* Effect.annotateCurrentSpan({
							"command.success": false,
							"command.outcome": "optimistic_lock",
							"command.conflict_reads": e.reads.join(","),
						})
						return Result.fail(
							new AppendConflicted({ command: name, attempts: execution.retryOnConflict + 1, reads: [...e.reads] })
						)
					})
				),
				Effect.catchTag("PlanChanged", (e) =>
					Effect.gen(function* () {
						yield* Effect.annotateCurrentSpan({
							"command.success": false,
							"command.outcome": "plan_changed",
							"command.plan_changed": e.reason,
						})
						return Result.fail(e)
					})
				),
				Effect.catchTag("InputInvalid", (e) =>
					Effect.gen(function* () {
						yield* Effect.annotateCurrentSpan({
							"command.success": false,
							"command.outcome": "parse_error",
							"command.parse_error": e.message,
						})
						return Result.fail(e)
					})
				),
				// 2. Developer bugs → defects (span ERROR — correct, it's a bug)
				Effect.catchTags({
					CausalParentMissing: (e) => Effect.die(e),
					BacklinkTagInvalid: (e) => Effect.die(e),
					BacklinkMissing: (e) => Effect.die(e),
					PathAgreementViolated: (e) => Effect.die(e),
					EventNotFound: (e) => Effect.die(e),
					DeprecatedEventEmitted: (e) => Effect.die(e),
					// The context came from the store the command appends to, so a
					// position from another instance is the store's bug, not the run's.
					PositionFromAnotherInstance: (e) => Effect.die(e),
				}),
				// 3. Infrastructure errors remain in the error channel → span ERROR
				Effect.tapError((e) =>
					Effect.gen(function* () {
						const errorType = "_tag" in e ? (e._tag as string) : "Unknown"

						yield* Effect.annotateCurrentSpan({
							"command.success": false,
							"command.error": String(e),
							"command.error_type": errorType,
						})

						yield* Effect.logError("Command execution failed", {
							command: name,
							error: String(e),
							errorType,
						})
					})
				)
			)
	)
	const execute = runner(`command.${name}.execute`)
	const planRun = runner(`command.${name}.plan`)
	const runPlanRun = runner(`command.${name}.runPlan`)

	// `pipe` on the prototype: a command's own keys stay its definition.
	return Object.assign(Object.create(Pipeable.Prototype) as Pipeable.Pipeable, {
		name,
		metadata,
		inputSchema,
		emits: emitTags,
		replySchema,
		requirementErrors,
		execute: (payload: unknown) => {
			// The run's seed (`docs/spec/event-id.md` §4.1): drawn once per run,
			// when its chain first needs one, and kept across conflict retries, so a
			// retry derives the same occurrence nonces.
			// In a reaction's run, the seed is the reaction's (derived from its
			// trigger), and the run may start only one command.
			let seed: Uint8Array | undefined
			return Effect.flatMap(Effect.service(ReactionRun), (reaction) =>
				Effect.andThen(
					reaction === undefined ? Effect.void : reaction.start(name),
					execute(payload, () => reaction?.seed ?? (seed ??= drawCommandSeed()), { _tag: "execute", reaction })
				)
			).pipe(
				Effect.flatMap(
					(result: Result.Result<RunOutcome, CommandDomainError | PlanChanged>): Effect.Effect<Result.Result<CommandSuccess<EReg>, CommandDomainError>> =>
						Result.isFailure(result)
							? Effect.succeed(Result.fail(result.failure as CommandDomainError))
							: result.success._tag === "Appended"
								? Effect.succeed(Result.succeed(result.success.success as CommandSuccess<EReg>))
								: Effect.die(new Error(`command ${name}: a run answered a plan`))
				)
			)
		},
		// In a reaction's run, a plan drafts with the reaction's seed and the
		// trigger's time, so the plan is what `runPlan` then appends; it appends
		// nothing, so it is not the run's command. `runPlan` is.
		plan: (payload: unknown) =>
			Effect.flatMap(Effect.service(ReactionRun), (reaction) =>
				planRun(payload, () => reaction?.seed ?? drawCommandSeed(), { _tag: "plan", reaction })
			).pipe(
				Effect.flatMap(
					(result: Result.Result<RunOutcome, CommandDomainError | PlanChanged>): Effect.Effect<Result.Result<CommandPlan, CommandDomainError>> =>
						Result.isFailure(result)
							? Effect.succeed(Result.fail(result.failure as CommandDomainError))
							: result.success._tag === "Planned"
								? Effect.succeed(Result.succeed(result.success.plan))
								: Effect.die(new Error(`command ${name}: a plan appended`))
				)
			),
		runPlan: (payload: unknown, plan: CommandPlan, options?: RunPlanOptions) =>
			Effect.flatMap(Effect.service(ReactionRun), (reaction) =>
				Effect.andThen(
					reaction === undefined ? Effect.void : reaction.start(name),
					runPlanRun(payload, () => reaction?.seed ?? drawCommandSeed(), {
						_tag: "runPlan",
						plan,
						onAppend: options?.onAppend ?? Effect.void,
						reaction,
					})
				)
			).pipe(
				Effect.flatMap(
					(result: Result.Result<RunOutcome, CommandDomainError | PlanChanged>): Effect.Effect<Result.Result<CommandSuccess<EReg>, CommandDomainError | PlanChanged>> =>
						Result.isFailure(result)
							? Effect.succeed(Result.fail(result.failure))
							: result.success._tag === "Appended"
								? Effect.succeed(Result.succeed(result.success.success as CommandSuccess<EReg>))
								: Effect.die(new Error(`command ${name}: a run of a plan answered a plan`))
				)
			),
	})
}

export interface CommandMetadata {
	/** Optional: a command needs no version to run. */
	readonly version?: string
	readonly summary?: string
	/**
	 * Whether the command may be decided on a replica that cannot reach the
	 * others: `true` says it runs offline, `false` that it runs online
	 * only. The under-merge check (`laws/Replicas.ts`) reads it: a rule
	 * declared `underMerge: "needsCoordination"` that commands all marked `offline: true`
	 * can break under merge is a contradiction. Unset, the command is not
	 * counted as offline.
	 */
	readonly offline?: boolean
}
