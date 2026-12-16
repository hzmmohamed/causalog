import {
	Array as Arr,
	Context,
	DateTime,
	Duration,
	Effect,
	Option,
	Predicate,
	Result,
	Schema as S,
	Schema,
} from "effect"

import { Stream } from "effect"

import * as Actor from "./Actor.js"
import { readContext } from "./ContextReads.js"
import { DraftEventChain, isNodeRef } from "./DraftEventChain.js"
import { drawCommandSeed } from "./EventHash.js"
import { actorPrincipalsOf, identityOf, isWriteOptionalBacklink } from "./EventRegistry.js"
import { EventStore, EventStoreReader } from "./EventStore.js"

import type {
	AnyBoundRequirement,
	FactReader,
	MaterializedContext,
	RequirementMetadata,
} from "./CommandRegistry.js"
import type { ChainExecutionError } from "./DraftEventChain.js"
import type * as Requirement from "./Requirement.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { AdvisoryRead } from "./ReadContext.js"
import type { AppendResult, EventStoreReaderShape } from "./EventStore.js"
import type {
	BacklinkMissing,
	PathAgreementViolated,
	DeprecatedEventEmitted,
	EventNotFoundError,
	InvalidBacklinkTag,
	MissingCausalParent,
	OptimisticLockError,
	PersistedStorageError,
} from "./StoreErrors.js"
import type { StoredEvent } from "./Event.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { Position } from "./Position.js"

/**
 * Domain outcomes — the system worked correctly, the command was rejected
 * for business or input reasons. These are returned as Either.Left in the
 * success channel so OTEL spans stay UNSET (not ERROR).
 *
 * - RequirementFailed: business rules rejected the command (every
 *   failed one, in declaration order)
 * - OptimisticLockError: concurrent modification, client should refresh and retry (HTTP 409)
 * - Schema.SchemaError: invalid input from the client (HTTP 400), an
 *   `Id.existing` id that names no event of its tag among them
 */
export type CommandDomainError =
	| RequirementFailed
	| OptimisticLockError
	| Schema.SchemaError

/**
 * Infrastructure errors — external system failures.
 * These remain in the Effect error channel so OTEL spans get status ERROR.
 */
export type CommandInfrastructureError = PersistedStorageError | ChainExecutionError

/**
 * Developer bugs — defects in command handler or event definitions.
 * These are converted to Effect.die (defects) at the command execution boundary.
 * They indicate code that needs fixing, not runtime conditions.
 *
 * - MissingCausalParent: handler referenced a non-existent parent event
 * - InvalidBacklinkTag: handler pointed a backlink at an event of a tag the
 *   registry doesn't declare for that key — the input's `Id.existing(tag)`
 *   brand says what it should be; this is the runtime backstop
 * - BacklinkMissing: handler's chain omits a `"from-now"` backlink (the type
 *   level requires it; this is the runtime backstop)
 * - PathAgreementViolated: handler violated path agreements
 * - EventNotFoundError: the store could not find an event the command needed
 *   (an `Id.existing` miss is a SchemaError, not this)
 * - DeprecatedEventEmitted: handler emitted a deprecated event (the type level
 *   rejects it in `emits`; this is the runtime backstop)
 * - UndeclaredEventEmitted: handler's chain holds a tag the command does not
 *   declare in `emits` (the type level rejects it in `handle`; this
 *   is the runtime backstop)
 * - ActorBacklinkMismatch: an actor backlink of the handler's chain is not the
 *   running actor's principal (the handler set it; the type level does not let
 *   it), or a required one could not be filled (the actor has no principal of
 *   its kind)
 */
export type CommandHandlerDefect =
	| MissingCausalParent
	| InvalidBacklinkTag
	| BacklinkMissing
	| PathAgreementViolated
	| EventNotFoundError
	| DeprecatedEventEmitted
	| UndeclaredEventEmitted
	| ActorBacklinkMismatch

/** One failed requirement: which, the error it refused with, and why. */
export const RequirementViolation = S.Struct({
	requirementName: S.NonEmptyString,
	errorTypeName: S.NonEmptyString,
	message: S.String.pipe(S.optional),
	/** The entity the rule ran into, when the rule names one. */
	subjectId: S.String.pipe(S.optional),
})
export type RequirementViolation = S.Schema.Type<typeof RequirementViolation>

/**
 * The command's requirements refused it. Every requirement is evaluated, so
 * `violations` holds each one that failed, in declaration order; the fields
 * beside it are the first's.
 */
export class RequirementFailed extends S.TaggedError<RequirementFailed>()(
	"RequirementFailed",
	{
		requirementName: S.NonEmptyString,
		errorTypeName: S.NonEmptyString,
		message: S.String.pipe(S.optional),
		/** The entity the rule ran into, when the rule names one. */
		subjectId: S.String.pipe(S.optional),
		/** Every failed requirement, in declaration order (at least one). */
		violations: S.Array(RequirementViolation),
	}
) {}

/**
 * A handler built a chain holding a tag its command does not declare in
 * `emits`: a defect in the handler, raised as `Effect.die` before
 * anything is appended.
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
 */
export class ActorBacklinkMismatch extends S.TaggedError<ActorBacklinkMismatch>()(
	"ActorBacklinkMismatch",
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
 */
export interface CommandSuccess<
	EReg extends SealedEventRegistry,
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

export interface RequirementErrorInfo<ErrorTypeName extends string = string> {
	readonly errorTypeName: ErrorTypeName
	readonly defaultMessage: string
}

export interface CommandDefinition<
	EReg extends SealedEventRegistry,
	Input extends S.Top = S.Top,
	Named extends DraftEventChain.Defined = DraftEventChain.Defined,
	Reply = unknown,
	R = never,
	Name extends string = string,
	Emits extends keyof EReg["events"] & string = keyof EReg["events"] & string,
	Errors extends string = string,
> {
	readonly name: Name
	readonly metadata: CommandMetadata
	readonly inputSchema: Input
	readonly emits: ReadonlyArray<Emits>
	/** The schema the command's `reply` declares, if any. */
	readonly replySchema: S.Top | undefined
	/** The errors the command's requirements refuse with (`ErrorsOf`), in declaration order. */
	readonly requirementErrors: ReadonlyArray<RequirementErrorInfo<Errors>>
	/** The orchestrated execution logic.
	 *
	 * Returns Result.succeed(CommandSuccess) on success, Result.fail(CommandDomainError)
	 * on domain rejection. Infrastructure errors remain in the Effect error channel.
	 * Handler defects (MissingCausalParent, etc.) become Effect.die.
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
		Result.Result<CommandSuccess<EReg, Named, Reply>, CommandDomainError>,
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
	) => Effect.Effect<Result.Result<CommandPlan, CommandDomainError>, CommandInfrastructureError, EventStore | R>
}

/**
 * What a command would append (`CommandDefinition.plan`, `Commands.plan`):
 * the draft events in chain order, payloads encoded with their event's
 * schema and backlinks as event ids or `{ ref }` to an earlier node; the
 * requirements that held; and the position its reads were taken at, if it
 * read (a run appends against it).
 */
export interface CommandPlan {
	readonly events: ReadonlyArray<{
		readonly name: string | null
		readonly tag: string
		readonly payload: unknown
		readonly backlinks: Readonly<Record<string, string | ReadonlyArray<string> | { readonly ref: string }>>
	}>
	readonly requirements: ReadonlyArray<string>
	/** Absent when the command read nothing. */
	readonly at?: Position
	/** The handler's reply, when the command declares one. */
	readonly reply?: unknown
}

/** One run's end inside `build`: appended (a run) or planned (a plan). */
type RunOutcome =
	| { readonly _tag: "Appended"; readonly success: CommandSuccess<any> }
	| { readonly _tag: "Planned"; readonly plan: CommandPlan }

const describeBacklink = (value: unknown): string | ReadonlyArray<string> | { readonly ref: string } =>
	isNodeRef(value)
		? { ref: value.name }
		: Array.isArray(value)
			? value.map((v) => (isNodeRef(v) ? `ref:${v.name}` : String(v)))
			: String(value)

/** Requirements validated at once unless the command sets `requirementConcurrency`. */
export const DEFAULT_REQUIREMENT_CONCURRENCY = 8

/** How a command runs, set with its `limits`. */
export interface CommandLimits {
	/**
	 * Requirements resolved and validated at once ({@link DEFAULT_REQUIREMENT_CONCURRENCY}
	 * by default). Every requirement runs either way; the violations come back
	 * in declaration order.
	 */
	readonly requirementConcurrency?: number
	/** Rows the command's context may memoize (`ContextReads.ts`'s budget by default). */
	readonly contextRowBudget?: number
}

interface ExecutionSettings extends CommandLimits {
	/** Re-runs of the whole pipeline on an `OptimisticLockError`. */
	readonly retryOnConflict: number
}

const positiveInteger = (command: string, option: string, value: number, min: number): number => {
	if (!Number.isInteger(value) || value < min)
		throw new Error(`Command "${command}": ${option} must be an integer of at least ${min}, got ${value}`)
	return value
}

/** A requirement with its input computed and its filters resolved. */
interface ResolvedRequirement<EReg extends SealedEventRegistry> {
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
const resolveRequirements = <EReg extends SealedEventRegistry>(
	requirements: Record<string, AnyBoundRequirement>,
	payload: unknown,
	facts: FactReader<EReg>,
	concurrency: number
): Effect.Effect<Array<ResolvedRequirement<EReg>>> =>
	// Concurrently: a requirement whose filters resolve facts first
	// (`.resolvedFilters`) shares a batching resolver's read with its siblings.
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
const makeFactReader = <EReg extends SealedEventRegistry>(
	reader: EventStoreReaderShape<EReg>
): FactReader<EReg> => {
	return {
		getById: (id, tag) => reader.getById(id, tag),
		// TS limitation: `parents` is a mapped type over the registry's keys for
		// the event's tag; read here by a runtime key, as the id it holds.
		follow: (event, key) =>
			reader.getById((event.parents as Readonly<Record<string, string>>)[key] as string) as never,
		followOptional: (event, key) => {
			const id = (event.parents as Readonly<Record<string, string | undefined>>)[key]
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

type ContextStream<EReg extends SealedEventRegistry> = Stream.Stream<StoredEvent<EReg>>

/**
 * Runs a requirement's effect in a context without the `Actor` (DR-29):
 * requirements never read it, not even through `Effect.serviceOption`.
 */
const withoutActor = <A, E>(self: Effect.Effect<A, E>): Effect.Effect<A, E> =>
	Effect.updateContext(self, (context: Context.Context<never>) => Context.omit(Actor.Any)(context))

/** A chain with every input slot filled: one a handler may return. */
export type SatisfiedChain<EReg extends SealedEventRegistry> = DraftEventChain<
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
export type PipelineHandler<EReg extends SealedEventRegistry> = (
	input: {
		readonly payload: unknown
		readonly reads: Readonly<Record<string, Stream.Stream<StoredEvent<EReg>>>>
		readonly answers: Readonly<Record<string, unknown>>
	},
	chain: DraftEventChain<EReg, {}, {}>
) => Effect.Effect<{ readonly chain: SatisfiedChain<EReg>; readonly reply: unknown }>

/**
 * A command as `Command.make` hands it to the pipeline (AE05): the builder
 * chain that assembled it before 0.1 is gone (DR-68), and nothing outside
 * the core builds one.
 */
export interface CommandSpec<EReg extends SealedEventRegistry> {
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
	/** Re-runs of the whole pipeline on an `OptimisticLockError` (default 0). */
	readonly retryOnConflict?: number
	readonly limits?: CommandLimits
}

/**
 * The command pipeline: decode the input, resolve the requirements, capture
 * the context, validate the requirements, run the handler, append (and
 * retry on a conflict when asked). Internal: `Command.make` is the only
 * caller.
 */
export const buildCommand = <EReg extends SealedEventRegistry>(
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
		...(spec.limits?.requirementConcurrency === undefined
			? {}
			: {
					requirementConcurrency: positiveInteger(
						name,
						"requirementConcurrency",
						spec.limits.requirementConcurrency,
						1
					),
				}),
		...(spec.limits?.contextRowBudget === undefined
			? {}
			: { contextRowBudget: positiveInteger(name, "contextRowBudget", spec.limits.contextRowBudget, 0) }),
	}
	const requirementConcurrency =
		execution.requirementConcurrency ?? DEFAULT_REQUIREMENT_CONCURRENCY

	// Erased here; the metadata's `errorTypeName`s are the literals
	// `ErrorsOfRequires` reads (`Command.ts`).
	const requirementErrors = Object.values(requirements).flatMap(
		(bound): ReadonlyArray<RequirementErrorInfo> => [
			{
				errorTypeName: bound.description.metadata.errorTypeName,
				defaultMessage: bound.description.metadata.defaultMessage,
			},
			...(bound.description.metadata.alsoRefusesWith ?? []),
		]
	)

	const execute = Effect.fn(`command.${name}.execute`)(
		function* (_payload: unknown, runSeed: () => Uint8Array, mode: "execute" | "plan") {
			const startTime = yield* DateTime.now

			yield* Effect.annotateCurrentSpan({
				"command.name": name,
				...(metadata.version === undefined ? {} : { "command.version": metadata.version }),
				"command.emits": emitTags.join(","),
			})

			yield* Effect.logTrace("Command execution started", {
				command: name,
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
			)(_payload).pipe(Effect.provideService(EventStoreReader, store))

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
							return Option.none<RequirementViolation>()
						}
						yield* Effect.logTrace("Requirement validation failed", {
							requirement: key,
						})
						const named = outcome === false ? undefined : outcome
						// The refusal names one of the errors the requirement declares.
						const refusal = yield* Option.match(Option.fromNullishOr(named?.errorTypeName), {
							onNone: () => Effect.succeed(metadata),
							onSome: (errorTypeName) =>
								Option.match(
									Arr.findFirst(
										[metadata, ...(metadata.alsoRefusesWith ?? [])],
										(error) => error.errorTypeName === errorTypeName
									),
									{
										onNone: () =>
											Effect.die(
												new Error(
													`Requirement "${key}" refused with ${errorTypeName}, which it does not declare.`
												)
											),
										onSome: Effect.succeed,
									}
								),
						})
						return Option.some<RequirementViolation>({
							requirementName: key,
							errorTypeName: refusal.errorTypeName,
							message: named?.message ?? refusal.defaultMessage,
							...(named?.subjectId === undefined ? {} : { subjectId: named.subjectId }),
						})
					}),
				{ concurrency: requirementConcurrency }
			).pipe(withoutActor)

			const violations = Arr.getSomes(outcomes)
			if (Arr.isReadonlyArrayNonEmpty(violations)) {
				return yield* Effect.fail(
					new RequirementFailed({ ...violations[0], violations })
				)
			}

			yield* Effect.annotateCurrentSpan({
				"command.requirements_validated": true,
			})

			// 4. Build EventChain from handler, with the streams of its reads
			yield* Effect.logTrace("Building event chain from handler")
			// The actor's principals pre-fill the chain's actor backlinks (I05).
			const principals = Option.match(yield* Effect.serviceOption(Actor.Any), {
				onNone: () => ({}),
				onSome: (actor) => actor.principals,
			})
			const chainBuilder = DraftEventChain.create(eventRegistry, { principals })

			const answers: Record<string, unknown> = {}
			for (const [index, { key }] of runtimeRequirements.entries()) answers[key] = checkedAnswers[index]
			const { chain: handlerChain, reply } = yield* chainHandlerFn(
				{ payload, reads: queryResults, answers },
				chainBuilder
			)
			// A node composed in from a chain built elsewhere is filled too.
			const eventChain = handlerChain.withActor(principals)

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
						new ActorBacklinkMismatch({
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

			// An occurrence tag's nonce comes from the run's seed (spec §4.1).
			const seeded = eventChain.nodes.some((node) => identityOf(eventChain.registry, node.tag) === "occurrence")
				? { seed: runSeed() }
				: {}

			// 5. A plan ends here: what the run would append, nothing appended.
			if (mode === "plan") {
				const events = eventChain.nodes.map((node) => {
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
					}
				})
				return Result.succeed<RunOutcome>({
					_tag: "Planned",
					plan: {
						events,
						requirements: requirementNames,
						...Option.match(captured, { onNone: () => ({}), onSome: ({ context }) => ({ at: context.at }) }),
						...(reply === undefined ? {} : { reply }),
					},
				})
			}

			// 6. Execute the EventChain
			yield* Effect.logTrace("Executing event chain")
			const appended = yield* Option.match(
				Option.filter(captured, () => pinsSomething),
				{
					onNone: () => store.append(eventChain, seeded),
					onSome: ({ context }) => store.append(eventChain, { validatedAgainst: context, ...seeded }),
				}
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
								while: (e) => Predicate.isTagged(e, "OptimisticLockError"),
							}),
				// 1. Domain errors → Either.left (span stays UNSET)
				Effect.catchTag("RequirementFailed", (e) =>
					Effect.gen(function* () {
						yield* Effect.annotateCurrentSpan({
							"command.success": false,
							"command.outcome": "requirement_failed",
							"command.requirement_error": e.errorTypeName,
							"command.requirement_message": e.message ?? "",
						})
						return Result.fail(e as CommandDomainError)
					})
				),
				Effect.catchTag("OptimisticLockError", (e) =>
					Effect.gen(function* () {
						yield* Effect.annotateCurrentSpan({
							"command.success": false,
							"command.outcome": "optimistic_lock",
						})
						return Result.fail(e as CommandDomainError)
					})
				),
				Effect.catchTag("SchemaError", (e) =>
					Effect.gen(function* () {
						yield* Effect.annotateCurrentSpan({
							"command.success": false,
							"command.outcome": "parse_error",
							"command.parse_error": String(e),
						})
						return Result.fail(e as CommandDomainError)
					})
				),
				// 2. Developer bugs → defects (span ERROR — correct, it's a bug)
				Effect.catchTags({
					MissingCausalParent: (e) => Effect.die(e),
					InvalidBacklinkTag: (e) => Effect.die(e),
					BacklinkMissing: (e) => Effect.die(e),
					PathAgreementViolated: (e) => Effect.die(e),
					EventNotFoundError: (e) => Effect.die(e),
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

	return {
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
			let seed: Uint8Array | undefined
			return execute(payload, () => (seed ??= drawCommandSeed()), "execute").pipe(
				Effect.flatMap(
					(result): Effect.Effect<Result.Result<CommandSuccess<EReg>, CommandDomainError>> =>
						Result.isFailure(result)
							? Effect.succeed(Result.fail(result.failure))
							: result.success._tag === "Appended"
								? Effect.succeed(Result.succeed(result.success.success as CommandSuccess<EReg>))
								: Effect.die(new Error(`command ${name}: a run answered a plan`))
				)
			)
		},
		plan: (payload: unknown) =>
			execute(payload, drawCommandSeed, "plan").pipe(
				Effect.flatMap(
					(result): Effect.Effect<Result.Result<CommandPlan, CommandDomainError>> =>
						Result.isFailure(result)
							? Effect.succeed(Result.fail(result.failure))
							: result.success._tag === "Planned"
								? Effect.succeed(Result.succeed(result.success.plan))
								: Effect.die(new Error(`command ${name}: a plan appended`))
				)
			),
	}
}

export interface CommandMetadata {
	/** Optional: a command needs no version to run. */
	readonly version?: string
	readonly summary?: string
	/**
	 * Whether the command may be decided on a replica that cannot reach the
	 * others (V07): `true` says it runs offline, `false` that it runs online
	 * only. The under-merge check (`laws/Replicas.ts`) reads it: a rule
	 * declared `underMerge: "needsCoordination"` that commands all marked `offline: true`
	 * can break under merge is a contradiction. Unset, the command is not
	 * counted as offline.
	 */
	readonly offline?: boolean
}
