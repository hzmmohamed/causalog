/**
 * A minimal story: **given** a chain or a command, **when** a command,
 * **then** the events it appends or its refusal, on a fresh memory store,
 * strict about what is not asserted. Commands are named by value (the
 * model's `commands`, or the definitions themselves), so a story's input,
 * `then` and `refused` are typed by the command. A counterexample of
 * `Verify.model` is printed as one ({@link fromCounterexample}), to paste
 * into a test.
 *
 *     yield* Story.make(Library)
 *       .given((chain) => chain.add("book", { tag: "BookAdded", payload: { title: "…", isbn: "…" }, backlinks: {} }))
 *       .given(Library.commands.RegisterMember, { name: "Mary" }, { as: "mary" })
 *       .when(Library.commands.LoanBook, { book: Story.ref("book"), member: Story.ref("mary") })
 *       .then({ loan: "BookLoaned" })
 *       .run()
 *
 * - **Given** runs at logical time 0 (`Explore.EPOCH`), as `Verify.model`'s
 *   setup does, so the same chain gets the same ids. Each named node of the
 *   chain is a ref. `given(command, input, { as })` runs a command of the
 *   model instead: `as` names the one event it appends, or is a record from
 *   the names its chain gives its events to refs (`{ member: "mary" }`).
 *   Givens that append the same event, whatever their commands, append it
 *   once, so a given naming it again under another name fails the run, as
 *   does a name given twice to different events. `given(setup)` takes an
 *   effect (names nothing).
 * - **When** runs the command as the explorer does (`Explore.runDecision`):
 *   its logical time is how many earlier accepted commands had the same name
 *   and input, its seed derives from both and that time (so an occurrence has
 *   the id the explorer gave it), and `{ stale: n }` decides it against the store as it was `n`
 *   commands back (the given counts as the first position). An input value
 *   `Story.ref(name)` is the id of a named event, anywhere in the input. The
 *   first `when` of a command and input runs at logical time 0, as the givens
 *   do, so a `when` with a given's command and input appends nothing new; the
 *   failure says which given holds its events.
 * - **React** runs a reaction on an event (`react(reaction, Story.ref(name))`),
 *   as `Reaction.layer` delivers one: it is a step, asserted like a `when`, and
 *   the same event given again appends the same events.
 * - **Then** is strict. Every `when` is followed by exactly one of `then`
 *   (the events it appended, in chain order, by a tag of the command's
 *   `emits`: a record names them as refs for later inputs, a list does not),
 *   `refused` (the violated requirements' errors, among the command's
 *   refusals, in declaration order) or `conflict` (the optimistic lock). An
 *   outcome that differs, or a `when` with nothing asserted, fails the story.
 * - **Rules.** After the last step every always and stable rule of the model
 *   is checked on the store (`Rules.failuresHere`); a broken one fails the
 *   story with its instance and answer. A counterexample's story therefore
 *   fails the way `Verify.model` did.
 *
 * {@link mermaid} draws a played story's DAG. Out of scope (later todos):
 * clocks, stubs and the rest of Alchemy's `Story`.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { Clock, Data, Effect, Result, Stream } from "effect"
import { EventStore, Model } from "causalog"
import type { Actor } from "causalog"

import { asSetupActor } from "./internal/setupActor.js"
import { DraftEventChain, makeLineageEventFilter, Sequenced } from "causalog/store"
import { encodeInput, sequenceOf } from "causalog/internal"
import { Memory } from "causalog/memory"

import * as Explore from "./laws/Explore.js"
import * as Rules from "./laws/Rules.js"

import type { AnyCommandDefinition, CommandDefinition, Reaction } from "causalog"
import type { Registry } from "causalog"
import type { Schema } from "effect"
import type { AnyRule } from "./internal/coreSource.js"

// ============================================================================
// Refs
// ============================================================================

const RefTypeId: unique symbol = Symbol.for("@causalog/testing/Story/Ref")

/**
 * The id of a named event, resolved when the step runs.
 *
 * @since 0.1.0
 * @public
 */
export interface Ref {
	readonly [RefTypeId]: typeof RefTypeId
	readonly name: string
}

/**
 * The id of the event named `name` (a named node of the given chain, or a name a `then` bound).
 *
 * **Example** (Referring to an event a given named)
 *
 * ```ts
 * import { Story } from "@causalog/testing"
 * import { Library } from "./library.js"
 *
 * const story = Story.make(Library)
 *   .given(Library.commands.BookAdded, { title: "Emma", isbn: "978-0141439587" }, { as: "book" })
 *   .given(Library.commands.MemberRegistered, { name: "Mary" }, { as: "member" })
 *   .when(Library.commands.LoanBook, { book: Story.ref("book"), member: Story.ref("member"), day: "2026-12-14" })
 *   .then({ loan: "BookLoaned" })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const ref = (name: string): Ref => ({ [RefTypeId]: RefTypeId, name })

/**
 *
 * **Example** (Listing the names an input refers to)
 *
 * ```ts
 * import { Story } from "@causalog/testing"
 *
 * const input = { book: Story.ref("book"), member: Story.ref("mary"), day: "2026-12-14" }
 *
 * const names = Object.values(input).flatMap((value) => (Story.isRef(value) ? [value.name] : []))
 * console.log(names) // ["book", "mary"]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const isRef = (value: unknown): value is Ref =>
	typeof value === "object" && value !== null && (value as { [RefTypeId]?: unknown })[RefTypeId] === RefTypeId

// ============================================================================
// The story
// ============================================================================

/**
 * What a story reads of a model: its commands and its rules (a `Model.Model` is one).
 *
 * @since 0.1.0
 * @public
 */
export interface StoryModel {
	readonly name?: string
	readonly events: Explore.ModelCommands["events"]
	readonly commands: Explore.ModelCommands["commands"]
	readonly rules: ReadonlyArray<AnyRule>
}

/**
 * What a `when` is expected to do.
 *
 * @since 0.1.0
 * @public
 */
export type Expected =
	| { readonly _tag: "Events"; readonly events: ReadonlyArray<readonly [name: string | undefined, tag: string]> }
	| {
			readonly _tag: "Refused"
			/** The refusals' names (each violation's `_tag`), in declaration order. */
			readonly names: ReadonlyArray<string>
	  }
	| { readonly _tag: "Conflict" }

/**
 * One event of a given written as data (what {@link fromCounterexample} prints): backlinks name earlier events.
 *
 * @since 0.1.0
 * @public
 */
export interface GivenEvent {
	readonly name: string
	readonly tag: string
	/** The encoded payload. */
	readonly payload: unknown
	/** Role → the name of an earlier event of the given, or a list of them. */
	readonly backlinks: Readonly<Record<string, string | ReadonlyArray<string>>>
}

/**
 * @since 0.1.0
 * @public
 */
export type Given =
	| { readonly _tag: "Chain"; readonly build: (chain: DraftEventChain<Registry.Any, {}, {}, never>) => unknown }
	| { readonly _tag: "Setup"; readonly setup: Effect.Effect<unknown, unknown, EventStore | Actor.Actor> }
	| { readonly _tag: "Events"; readonly events: ReadonlyArray<GivenEvent> }
	| {
			readonly _tag: "Command"
			/** The command's name in the model. */
			readonly command: string
			readonly input: unknown
			/** The name of its one event, or the chain's names of its events → refs. */
			readonly as: string | Readonly<Record<string, string>> | undefined
	  }

// ============================================================================
// What a command types
// ============================================================================

/**
 * `T` with a {@link Ref} allowed wherever it holds a string (an id).
 *
 * @since 0.1.0
 * @public
 */
export type WithRefs<T> = T extends string
	? T | Ref
	: T extends ReadonlyArray<infer U>
		? ReadonlyArray<WithRefs<U>>
		: T extends object
			? { readonly [K in keyof T]: WithRefs<T[K]> }
			: T

/**
 * A story's input for `command`: its decoded input, as `Commands.run` takes it, with a ref wherever it takes a string (an id).
 *
 * @since 0.1.0
 * @public
 */
export type InputOf<C extends AnyCommandDefinition> = WithRefs<Schema.Schema.Type<C["inputSchema"]>>

/**
 * The tags `command` may append (its `emits`).
 *
 * @since 0.1.0
 * @public
 */
export type EmitsOf<C extends AnyCommandDefinition> = C["emits"][number]

/**
 * The errors `command`'s requirements refuse with.
 *
 * @since 0.1.0
 * @public
 */
export type RefusalsOf<C extends AnyCommandDefinition> = C["requirementErrors"][number]["tag"]

/**
 * The names `command`'s chain gives the events it appends.
 *
 * @since 0.1.0
 * @public
 */
export type NodesOf<C extends AnyCommandDefinition> =
	C extends CommandDefinition<any, any, infer Named, any, any, any, any, any> ? keyof Named & string : string

/**
 * What a `given` by command names: its one event, or its chain's names of its events → refs.
 *
 * @since 0.1.0
 * @public
 */
export type GivenAs<C extends AnyCommandDefinition> = string | { readonly [K in NodesOf<C>]?: string }

/**
 * @since 0.1.0
 * @public
 */
export interface When {
	/** The command's name in the model; on a reaction's step, the reaction's. */
	readonly command: string
	/** The command's input; on a reaction's step, the event that sets it off (its id, or a {@link Ref}). */
	readonly input: unknown
	/** How many commands back its snapshot is (0: the current store). */
	readonly stale: number
	readonly expected: Expected | undefined
	/**
	 * When nothing is expected (a story built by the shrinker), the prefix the
	 * appended events are bound under: `${bind}0`, `${bind}1`, … in chain order.
	 */
	readonly bind?: string
	/** On a reaction's step ({@link Story.react}): the reaction, run on the event `input` names. */
	readonly reaction?: Reaction.Reaction<any, any> | undefined
}

/**
 * A story: a model, what is given, and the steps. Immutable; each method
 * returns a new story. `Commands` are the model's command definitions, and
 * `Last` the one the last `when` ran, which types `then` and `refused`.
 *
 * @since 0.1.0
 * @public
 */
export class Story<
	Reg extends Registry.Any = Registry.Any,
	Commands extends AnyCommandDefinition = AnyCommandDefinition,
	Last extends AnyCommandDefinition = never,
> {
	constructor(
		readonly model: StoryModel,
		readonly givens: ReadonlyArray<Given> = [],
		readonly steps: ReadonlyArray<When> = []
	) {}

	/** Appends a chain built from an empty one, at logical time 0; its named nodes become refs. */
	given(build: (chain: DraftEventChain<Reg, {}, {}, never>) => unknown): Story<Reg, Commands, Last>
	/** Runs an effect on the store at logical time 0 (a model's setup, say), as the caller's actor, else the system actor `"causalog/testing"`; it names nothing. */
	given(setup: Effect.Effect<unknown, unknown, EventStore | Actor.Actor>): Story<Reg, Commands, Last>
	/**
	 * Runs `command` with `input` (refs resolved) at logical time 0; `as`
	 * names the one event it appends (`{ as: "mary" }`), or maps the names its
	 * chain gives its events to refs (`{ as: { member: "mary" } }`). A given
	 * that is refused, or whose `as` does not fit what it appended, fails the
	 * story's run. Every given runs at logical time 0, so givens that append
	 * the same event append it once: an `as` that would name an event an
	 * earlier given named, under another name, fails the run too, as does a
	 * name an earlier given gave another event.
	 */
	given<C extends Commands>(command: C, input: InputOf<C>, options?: { readonly as?: GivenAs<C> }): Story<Reg, Commands, Last>
	given(
		first: ((chain: DraftEventChain<Reg, {}, {}, never>) => unknown) | Effect.Effect<unknown, unknown, EventStore | Actor.Actor> | Commands,
		input?: unknown,
		options: { readonly as?: string | Readonly<Record<string, string>> } = {}
	): Story<Reg, Commands, Last> {
		const given: Given =
			typeof first === "function"
				? { _tag: "Chain", build: first as never }
				: Effect.isEffect(first)
					? { _tag: "Setup", setup: first as Effect.Effect<unknown, unknown, EventStore | Actor.Actor> }
					: { _tag: "Command", command: nameOf(this.model, first as AnyCommandDefinition, "given"), input, as: options.as }
		return new Story(this.model, [...this.givens, given], this.steps)
	}

	/**
	 * Runs `command`, a command of the model (`Library.commands.LoanBook`),
	 * with `input` (refs resolved), against the store `stale` commands back.
	 */
	when<C extends Commands>(command: C, input: InputOf<C>, options: { readonly stale?: number } = {}): Story<Reg, Commands, C> {
		return new Story(this.model, this.givens, [
			...this.steps,
			{ command: nameOf(this.model, command, "when"), input, stale: options.stale ?? 0, expected: undefined },
		])
	}

	/**
	 * Runs `reaction` on the event `trigger` names, as `Reaction.layer` delivers one event: its command drafts
	 * with a seed derived from the event and the reaction's name, so the same event given again appends the same
	 * events. Assert its outcome with `then`, `refused` or `conflict`, as a `when`'s.
	 */
	react(reaction: Reaction.Reaction<any, any>, trigger: Ref | string): Story<Reg, Commands, AnyCommandDefinition> {
		return new Story(this.model, this.givens, [
			...this.steps,
			{ command: reaction.name, input: trigger, stale: 0, expected: undefined, reaction },
		])
	}

	/**
	 * The last `when` appended exactly these events, in chain order, by tags
	 * of its command's `emits`: a record (`{ loan: "BookLoaned" }`) names each
	 * as a ref, a list only gives tags.
	 */
	// The step is named after given/when/then; a story is not a promise, and `await story` fails here rather than hanging.
	// oxlint-disable-next-line unicorn/no-thenable
	then(events: Readonly<Record<string, EmitsOf<Last>>> | ReadonlyArray<EmitsOf<Last>>): Story<Reg, Commands, Last> {
		if (typeof events === "function") throw new Error("Story: a story is not a promise; run it with `.run()` or `Story.run`")
		const list: ReadonlyArray<readonly [string | undefined, string]> = Array.isArray(events)
			? (events as ReadonlyArray<string>).map((tag) => [undefined, tag] as const)
			: Object.entries(events as Readonly<Record<string, string>>)
		return expect(this, { _tag: "Events", events: list })
	}

	/** The last `when` was refused, violating exactly these requirements (their errors, among its command's refusals, in declaration order). */
	refused(...names: ReadonlyArray<RefusalsOf<Last>>): Story<Reg, Commands, Last> {
		return expect(this, { _tag: "Refused", names })
	}

	/** The last `when` met the optimistic lock: its stale snapshot no longer held. */
	conflict(): Story<Reg, Commands, Last> {
		return expect(this, { _tag: "Conflict" })
	}

	/** Plays the story and fails with {@link StoryDeviated} on the first outcome that differs, or a rule broken at the end. */
	run(options: PlayOptions = {}): Effect.Effect<Played, StoryDeviated> {
		return run(this, options)
	}

}

/** `story` with its last `when`'s outcome asserted. */
const expect = <S extends Story<any, any, any>>(story: S, expected: Expected): S => {
	const last = story.steps.at(-1)
	if (last === undefined) throw new Error("Story: an outcome needs a `when` before it")
	if (last.expected !== undefined) throw new Error(`Story: the outcome of ${last.command} is already asserted`)
	return new Story(story.model, story.givens, [...story.steps.slice(0, -1), { ...last, expected }]) as S
}

/** The name of `command`, a command of `model`; it throws on anything else (a name among them). */
const nameOf = (model: StoryModel, command: AnyCommandDefinition, step: "given" | "when"): string => {
	const name = model.name ?? "model"
	if (typeof command !== "object" || command === null || typeof command.name !== "string")
		throw new Error(
			`Story.${step}: takes a command of the model (${name}.commands.${typeof command === "string" ? command : "Name"}), not ${show(command)}`
		)
	if (model.commands[command.name] !== command)
		throw new Error(`Story.${step}: ${command.name} is not a command of ${name}; pass ${name}.commands.${command.name}`)
	return command.name
}

type ModelRegistry<M extends StoryModel> = M["events"]
type ModelCommands<M extends StoryModel> = M["commands"][keyof M["commands"]]

/**
 * A story of `model`, with nothing given yet.
 *
 * **Example** (A story that expects a refusal)
 *
 * ```ts
 * import { Story } from "@causalog/testing"
 * import { Library } from "./library.js"
 *
 * const mary = { book: Story.ref("book"), member: Story.ref("mary") }
 * const refusedTwice = Story.make(Library)
 *   .given(Library.commands.BookAdded, { title: "Emma", isbn: "978-0141439587" }, { as: "book" })
 *   .given(Library.commands.MemberRegistered, { name: "Mary" }, { as: "mary" })
 *   .given(Library.commands.LoanBook, { ...mary, day: "2026-12-14" })
 *   .when(Library.commands.LoanBook, { ...mary, day: "2026-12-15" })
 *   .refused("BookAlreadyLoaned")
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const make = <M extends StoryModel>(model: M): Story<ModelRegistry<M>, ModelCommands<M>> => new Story(model)

// ============================================================================
// Playing a story
// ============================================================================

/**
 * @since 0.1.0
 * @public
 */
export interface PlayOptions {
	/** The most down-sets enumerated for a stable rule (default 10 000). */
	readonly downSets?: number
}

/**
 * One event of a played story, in sequence order.
 *
 * @since 0.1.0
 * @public
 */
export interface PlayedEvent {
	readonly id: string
	readonly tag: string
	/** The encoded payload. */
	readonly payload: unknown
	/** Its backlinks: role → parent id(s). */
	readonly backlinks: Readonly<Record<string, string | ReadonlyArray<string>>>
	/** The step (0-based) that appended it; `undefined` for the given. */
	readonly step: number | undefined
}

/**
 * What playing a story did.
 *
 * @since 0.1.0
 * @public
 */
export interface Played {
	/** Each step as the explorer records one (input with ids, snapshot, time, outcome). */
	readonly steps: ReadonlyArray<Explore.Step>
	/** Every event, in sequence order. */
	readonly events: ReadonlyArray<PlayedEvent>
	/** Name → id, for every ref the story bound. */
	readonly refs: ReadonlyMap<string, string>
	/** The first step whose outcome was not the one asserted (or nothing asserted), and why. */
	readonly problem: { readonly step: number; readonly reason: string } | undefined
	/** The always and stable rules broken on the final store, in the model's order (only when every step ran). */
	readonly broken: ReadonlyArray<{ readonly rule: string; readonly failure: Rules.Failure }>
}

/**
 * A story did not go as written: a step's outcome, or a rule broken at the end.
 *
 * @since 0.1.0
 * @public
 */
export class StoryDeviated extends Data.TaggedError("StoryDeviated")<{
	readonly story: string
	/** The step (0-based) that differed; `undefined` for a rule broken at the end. */
	readonly step: number | undefined
	readonly reason: string
	readonly broken: ReadonlyArray<{ readonly rule: string; readonly failure: Rules.Failure }>
	readonly played: Played
}> {
	override get message(): string {
		return `${this.story}: ${this.step === undefined ? "" : `step ${this.step + 1}: `}${this.reason}`
	}
}

const show = (value: unknown): string => JSON.stringify(value) ?? String(value)

/**
 * A rule failure in one line.
 *
 * **Example** (Printing the rules a played story broke)
 *
 * ```ts
 * import { Story } from "@causalog/testing"
 *
 * declare const played: Story.Played
 *
 * for (const { rule, failure } of played.broken) {
 *   console.log(Story.describeFailure(rule, failure))
 * }
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const describeFailure = (rule: string, failure: Rules.Failure): string =>
	failure._tag === "Always"
		? `${rule} broken (always) at ${show(failure.params)}: ${show(failure.answer)}`
		: `${rule} broken (stable) at ${show(failure.params)}: ${show(failure.before.answer)} before, ${show(failure.after.answer)} after`

/** Every event of the store in context, in sequence order, with its encoded payload and backlinks. */
const storedEvents = (registry: Registry.Any) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const nodes = (yield* Effect.forEach(Object.keys(registry.events), (tag) =>
			Effect.orDie(Stream.runCollect(store.queryEncoded(makeLineageEventFilter(registry, tag, {}))))
		))
			.flat()
			.sort((a, b) => sequenceOf(a) - sequenceOf(b))
		return nodes.map((node) => ({
			id: node.id as string,
			tag: node.tag as string,
			sequence: sequenceOf(node),
			payload: node.encodedPayload as unknown,
			backlinks: node.parents as Readonly<Record<string, string | ReadonlyArray<string>>>,
		}))
	})

/** `value` with every ref replaced by its id; the first unknown name when one is not bound. */
const resolve = (value: unknown, refs: ReadonlyMap<string, string>): { readonly value: unknown } | { readonly unknown: string } => {
	let missing: string | undefined
	const go = (v: unknown): unknown => {
		if (isRef(v)) {
			const id = refs.get(v.name)
			if (id === undefined) missing ??= v.name
			return id
		}
		if (Array.isArray(v)) return v.map(go)
		if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, go(x)]))
		return v
	}
	const out = go(value)
	return missing === undefined ? { value: out } : { unknown: missing }
}

const describeOutcome = (outcome: Explore.Outcome): string => {
	switch (outcome._tag) {
		case "Accepted":
			return outcome.events.length === 0 ? "appended no events" : `appended ${outcome.events.map((e) => e.tag).join(", ")}`
		case "Refused":
			return `refused ${outcome.violations.map((v) => v._tag).join(", ")}`
		case "Conflict":
			return `a conflict (expected sequence ${outcome.expectedSequence}, found ${outcome.actualSequence})`
	}
}

const describeExpected = (expected: Expected): string => {
	switch (expected._tag) {
		case "Events":
			return expected.events.length === 0 ? "no events" : expected.events.map(([, tag]) => tag).join(", ")
		case "Refused":
			return expected.names.length === 0 ? "refused (no requirement named)" : `refused ${expected.names.join(", ")}`
		case "Conflict":
			return "a conflict"
	}
}

/** Whether `outcome` is what was expected; the reason when not. */
const mismatch = (expected: Expected | undefined, outcome: Explore.Outcome): string | undefined => {
	if (expected === undefined) return `nothing asserted, and it ${describeOutcome(outcome)}`
	const ok =
		expected._tag === "Events"
			? outcome._tag === "Accepted" &&
				outcome.events.length === expected.events.length &&
				outcome.events.every((event, i) => event.tag === expected.events[i]![1])
			: expected._tag === "Refused"
				? outcome._tag === "Refused" &&
					outcome.violations.length === expected.names.length &&
					outcome.violations.every((v, i) => v._tag === expected.names[i])
				: outcome._tag === "Conflict"
	return ok ? undefined : `expected ${describeExpected(expected)}, but it ${describeOutcome(outcome)}`
}

/**
 * Plays `story` on a fresh memory store without failing: every step's
 * outcome, the events, the refs, the first step that differed from its
 * assertion (a step with nothing asserted and no `bind` counts), and the
 * rules broken at the end. It stops at the first step that cannot run (an
 * unknown command or ref, a snapshot further back than the story goes).
 *
 * **Example** (Reading what a story did without failing on it)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Story } from "@causalog/testing"
 * import { Library } from "./library.js"
 *
 * const story = Story.make(Library).when(Library.commands.MemberRegistered, { name: "Mary" })
 *
 * const program = Effect.gen(function* () {
 *   const played = yield* Story.play(story)
 *   console.log(played.events.map((event) => event.tag), played.problem?.reason)
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const play = <Reg extends Registry.Any, Commands extends AnyCommandDefinition>(
	story: Story<Reg, Commands, any>,
	options: PlayOptions = {}
): Effect.Effect<Played> =>
	Effect.gen(function* () {
		const { events: registry, commands, rules } = story.model
		const store = yield* EventStore
		const sequenced = yield* Sequenced
		const position = Effect.orDie(sequenced.head.current)
		const refs = new Map<string, string>()
		const atTimeZero = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(Clock.Clock, Explore.fixedClock(0)))

		// Which given appended each event, to name it when a later given or a `when` appends it again.
		const owners = new Map<string, string>()
		const own = (label: string, ids: ReadonlyArray<string>) => {
			for (const id of ids) if (!owners.has(id)) owners.set(id, label)
		}
		for (const [g, given] of story.givens.entries()) {
			if (given._tag === "Setup") yield* Effect.orDie(atTimeZero(asSetupActor(given.setup)))
			else if (given._tag === "Command") {
				const label = `given ${g + 1} (${given.command})`
				const { named, all } = yield* runGiven(given, commands, refs, atTimeZero)
				yield* bindGiven(label, named, refs, owners)
				own(label, all)
			} else {
				const chain =
					given._tag === "Chain"
						? given.build(DraftEventChain.make(registry))
						: given.events.reduce(
								(chain, event) =>
									(chain as DraftEventChain<Registry.Any, {}, {}, never>).add(event.name as never, ((ctx: { refs: Record<string, unknown> }) => ({
										tag: event.tag,
										payload: event.payload,
										backlinks: Object.fromEntries(
											Object.entries(event.backlinks).map(([role, names]) => [
												role,
												typeof names === "string" ? ctx.refs[names] : names.map((name) => ctx.refs[name]),
											])
										),
									})) as never) as unknown,
								DraftEventChain.make(registry) as unknown
							)
				const result = yield* Effect.orDie(atTimeZero(store.append(chain as never)))
				const label = `given ${g + 1} (a chain)`
				yield* bindGiven(label, Object.entries(result.ids as Record<string, string>), refs, owners)
				own(label, result.all as ReadonlyArray<string>)
			}
		}
		const givenIds = new Set((yield* storedEvents(registry)).map((event) => event.id))

		const positions = [yield* position]
		const steps: Array<Explore.Step> = []
		const keys: Array<string> = []
		const stepOf = new Map<string, number>()
		let problem: Played["problem"]
		let complete = true
		/** Records which step appended each event of `outcome`, and binds the names its `when` gives them. */
		const bindOutcome = (when: When, i: number, outcome: Explore.Outcome) => {
			if (outcome._tag !== "Accepted") return
			for (const [k, event] of outcome.events.entries()) {
				stepOf.set(event.id, i)
				const name =
					when.expected?._tag === "Events" ? when.expected.events[k]?.[0] : when.bind === undefined ? undefined : `${when.bind}${k}`
				if (name !== undefined) refs.set(name, event.id)
			}
		}

		for (const [i, when] of story.steps.entries()) {
			if (when.reaction !== undefined) {
				const resolved = resolve(when.input, refs)
				const id = "unknown" in resolved ? undefined : resolved.value
				const before = yield* storedEvents(registry)
				const trigger = before.find((event) => event.id === id)
				if (trigger === undefined) {
					problem = {
						step: i,
						reason: `${when.reaction.name}: ${"unknown" in resolved ? `no event named "${resolved.unknown}"` : `no event ${show(id)} in the store`} to react to`,
					}
					complete = false
					break
				}
				const snapshot = Explore.snapshotAt(positions, 0)
				const { outcome, time } = yield* Explore.runReactionOn(when.reaction, trigger.id)
				positions.push(yield* position)
				const pick = before.filter((event) => event.tag === trigger.tag).findIndex((event) => event.id === trigger.id)
				const reaction = { name: when.reaction.name, event: { id: trigger.id, tag: trigger.tag } }
				steps.push({ plan: { command: when.reaction.name, input: 0, picks: { event: pick }, lag: 0, reaction }, input: trigger.id, snapshot, time, outcome })
				keys.push(`reaction ${when.reaction.name} ${trigger.id}`)
				bindOutcome(when, i, outcome)
				if (problem === undefined && !(when.expected === undefined && when.bind !== undefined)) {
					const reason = mismatch(when.expected, outcome)
					if (reason !== undefined) problem = { step: i, reason: `${Explore.formatStep(steps[i]!)}: ${reason}` }
				}
				continue
			}
			const command = commands[when.command]
			if (command === undefined) {
				problem = { step: i, reason: `no command "${when.command}" in the model` }
				complete = false
				break
			}
			if (when.stale > positions.length - 1) {
				problem = { step: i, reason: `stale ${when.stale}, but only ${positions.length - 1} commands run before it` }
				complete = false
				break
			}
			const resolved = resolve(when.input, refs)
			if ("unknown" in resolved) {
				problem = { step: i, reason: `no event named "${resolved.unknown}"` }
				complete = false
				break
			}
			const input = resolved.value as Readonly<Record<string, unknown>>
			const snapshot = Explore.snapshotAt(positions, when.stale)
			const key = `${when.command} ${JSON.stringify(input)}`
			const time = steps.filter((step, j) => keys[j] === key && step.outcome._tag === "Accepted").length
			const before = yield* storedEvents(registry)
			// The input is decoded, as `Commands.run` takes it; the command's run takes it encoded.
			const encoded = (yield* Effect.orDie(encodeInput(command, input))) as Readonly<Record<string, unknown>>
			const { outcome } = yield* Explore.runDecision({ model: { command }, input: encoded, snapshot }, time, { derivedSeed: true })
			positions.push(yield* position)

			// The picks the report prints (`#n`): an id field's index among its tag's events at the snapshot.
			const visible = before.filter((event) => event.sequence <= snapshot)
			const picks: Record<string, number> = {}
			if (typeof input === "object" && input !== null)
				for (const [field, value] of Object.entries(input)) {
					const event = typeof value === "string" ? visible.find((e) => e.id === value) : undefined
					if (event !== undefined) picks[field] = visible.filter((e) => e.tag === event.tag).findIndex((e) => e.id === value)
				}
			steps.push({ plan: { command: when.command, input: 0, picks, lag: when.stale }, input, snapshot, time, outcome })
			keys.push(key)

			bindOutcome(when, i, outcome)
			if (problem === undefined && !(when.expected === undefined && when.bind !== undefined)) {
				const reason = mismatch(when.expected, outcome)
				if (reason !== undefined) {
					const cause =
						outcome._tag === "Accepted" && outcome.events.length === 0 && when.stale === 0
							? yield* heldByGiven(command, encoded, time, givenIds, owners)
							: ""
					problem = { step: i, reason: `${Explore.formatStep(steps[i]!)}: ${reason}${cause}` }
				}
			}
		}

		const events = (yield* storedEvents(registry)).map(
			({ id, tag, payload, backlinks }): PlayedEvent => ({ id, tag, payload, backlinks, step: stepOf.get(id) })
		)
		const failures = complete
			? yield* Rules.failuresHere(rules, registry, options.downSets === undefined ? {} : { downSets: options.downSets })
			: []
		const broken = failures.flatMap((failure, i) => (failure === undefined ? [] : [{ rule: rules[i]!.name, failure }]))
		return { steps, events, refs, problem, broken } satisfies Played
	}).pipe(Effect.provide(Memory.layer(story.model.events)))

/**
 * Runs a given by command at logical time 0: the names its `as` binds, to
 * ids. It dies when the story cannot go on (an unknown ref, a refusal, an
 * `as` that does not fit what the command appended).
 */
const runGiven = (
	given: Extract<Given, { readonly _tag: "Command" }>,
	commands: StoryModel["commands"],
	refs: ReadonlyMap<string, string>,
	atTimeZero: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
): Effect.Effect<{ readonly named: ReadonlyArray<readonly [string, string]>; readonly all: ReadonlyArray<string> }, never, EventStore> =>
	Effect.gen(function* () {
		const fail = (reason: string) => Effect.die(new Error(`Story: given ${given.command}: ${reason}`))
		const command = commands[given.command]
		if (command === undefined) return yield* fail("no such command in the model")
		const resolved = resolve(given.input, refs)
		if ("unknown" in resolved) return yield* fail(`no event named "${resolved.unknown}"`)
		const encoded = yield* Effect.result(encodeInput(command, resolved.value))
		if (Result.isFailure(encoded)) return yield* fail(encoded.failure.message)
		const result = yield* Effect.orDie(
			atTimeZero(
				command.execute(encoded.success) as Effect.Effect<
					Result.Result<{ readonly ids: Readonly<Record<string, string>>; readonly all: ReadonlyArray<string> }, { readonly _tag: string }>,
					unknown,
					EventStore
				>
			)
		)
		if (Result.isFailure(result)) {
			const failure = result.failure
			const { Requirement } = Model.kit((yield* EventStore).registry)
			return yield* fail(
				Requirement.isRefusal(failure)
					? `refused ${[failure._tag, ...failure.others.map((other) => other._tag)].join(", ")}`
					: failure._tag
			)
		}
		const { ids, all } = result.success
		const as = given.as
		if (as === undefined) return { named: [], all }
		const named: Array<readonly [string, string]> = []
		if (typeof as === "string") {
			if (all.length !== 1) return yield* fail(`as "${as}" names one event, but it appended ${all.length}; name them with a record`)
			named.push([as, all[0]!])
		} else
			for (const [node, name] of Object.entries(as)) {
				const id = ids[node]
				if (id === undefined) return yield* fail(`its chain names no event "${node}" (it names ${Object.keys(ids).join(", ") || "none"})`)
				named.push([name, id])
			}
		return { named, all }
	})

/**
 * Why a `when` that appended nothing did so, when the events it would append
 * are a given's: both ran at logical time 0, so the store holds them once.
 * Runs the command again as it ran (it appended nothing, so the store is the
 * same) to read the ids of its chain; empty when none is a given's.
 */
const heldByGiven = (
	command: AnyCommandDefinition,
	input: unknown,
	time: number,
	given: ReadonlySet<string>,
	owners: ReadonlyMap<string, string>
): Effect.Effect<string, never, EventStore> =>
	Effect.gen(function* () {
		const result = yield* Effect.orDie(
			(command.execute(input) as Effect.Effect<Result.Result<{ readonly all: ReadonlyArray<string> }, unknown>, unknown, EventStore>).pipe(
				Effect.provideService(Clock.Clock, Explore.fixedClock(time))
			)
		)
		if (Result.isFailure(result)) return ""
		const held = result.success.all.filter((id) => given.has(id))
		if (held.length === 0) return ""
		const by = [...new Set(held.map((id) => owners.get(id) ?? "a given"))].join(", ")
		return ` (its events are the ones ${by} appended: this when ran at logical time ${time}, as every given does, so the same command with the same input appends the same events, which the store holds once; change this input, or the given's)`
	})

/**
 * Binds the names a given gives its events, refusing (as a defect) a second
 * name for an event an earlier given named, and a name already bound to
 * another event. Every given runs at logical time 0, so givens that append
 * the same event, whatever their commands, append it once: without this the
 * second name would silently share the first's event.
 */
const bindGiven = (
	label: string,
	named: ReadonlyArray<readonly [string, string]>,
	refs: Map<string, string>,
	owners: ReadonlyMap<string, string>
): Effect.Effect<void> =>
	Effect.gen(function* () {
		for (const [name, id] of named) {
			const earlier = [...refs].find(([other, held]) => held === id && other !== name)?.[0]
			if (earlier !== undefined)
				return yield* Effect.die(
					new Error(
						`Story: ${label}: "${name}" would name the event "${earlier}" already names (${owners.get(id) ?? "an earlier given"}): every given runs at logical time 0, so givens that append the same event append it once, whatever their commands; change this given's input, or name it "${earlier}" here`
					)
				)
			const held = refs.get(name)
			if (held !== undefined && held !== id)
				return yield* Effect.die(
					new Error(`Story: ${label}: "${name}" already names another event (${owners.get(held) ?? "an earlier given"}); give this one another name`)
				)
			refs.set(name, id)
		}
	})

/**
 * Plays `story` (see {@link play}); fails with {@link StoryDeviated} on the first step that differed, or a rule broken at the end.
 *
 * **Example** (Running a story as a test)
 *
 * ```ts
 * import { it } from "@effect/vitest"
 * import { Story } from "@causalog/testing"
 * import { Library } from "./library.js"
 *
 * const story = Story.make(Library)
 *   .when(Library.commands.BookAdded, { title: "Emma", isbn: "978-0141439587" })
 *   .then(["BookAdded"])
 *
 * it.effect("adds a book", () => Story.run(story))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const run = <Reg extends Registry.Any, Commands extends AnyCommandDefinition>(
	story: Story<Reg, Commands, any>,
	options: PlayOptions = {}
): Effect.Effect<Played, StoryDeviated> =>
	Effect.flatMap(play(story, options), (played) => {
		const name = story.model.name ?? "story"
		if (played.problem !== undefined)
			return Effect.fail(
				new StoryDeviated({ story: name, step: played.problem.step, reason: played.problem.reason, broken: played.broken, played })
			)
		if (played.broken.length > 0)
			return Effect.fail(
				new StoryDeviated({
					story: name,
					step: undefined,
					reason: played.broken.map(({ rule, failure }) => describeFailure(rule, failure)).join("; "),
					broken: played.broken,
					played,
				})
			)
		return Effect.succeed(played)
	})

// ============================================================================
// Counterexamples as stories
// ============================================================================

/** Short names for ids: a tag's capitals, lower-cased, and a count per tag (`BookLoaned` → `bl1`), as the under-merge report names them. */
const aliasesOf = (events: ReadonlyArray<{ readonly id: string; readonly tag: string }>): ReadonlyMap<string, string> => {
	const names = new Map<string, string>()
	const counts = new Map<string, number>()
	for (const { id, tag } of events) {
		const prefix = (tag.match(/[A-Z]/g) ?? [tag.charAt(0)]).join("").toLowerCase()
		const n = (counts.get(prefix) ?? 0) + 1
		counts.set(prefix, n)
		names.set(id, `${prefix}${n}`)
	}
	return names
}

/** `value` with every string that is a known id replaced by a ref to its alias. */
const withRefs = (value: unknown, aliases: ReadonlyMap<string, string>): unknown => {
	if (typeof value === "string") {
		const alias = aliases.get(value)
		return alias === undefined ? value : ref(alias)
	}
	if (Array.isArray(value)) return value.map((v) => withRefs(v, aliases))
	if (typeof value === "object" && value !== null && !isRef(value))
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withRefs(v, aliases)]))
	return value
}

/** A value as source text: JSON, with refs as `Story.ref("name")`. */
const source = (value: unknown): string => {
	if (isRef(value)) return `Story.ref(${JSON.stringify(value.name)})`
	if (Array.isArray(value)) return `[${value.map(source).join(", ")}]`
	if (typeof value === "object" && value !== null) {
		const entries = Object.entries(value)
		return entries.length === 0
			? "{}"
			: `{ ${entries.map(([k, v]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${source(v)}`).join(", ")} }`
	}
	return JSON.stringify(value) ?? "undefined"
}

/**
 * `story` as source text to paste into a test: `Story.make(<model name>)`,
 * then each step. A given must be data (`Events`, as {@link fromCounterexample}
 * writes it); a chain or an effect cannot be printed back.
 *
 * **Example** (Printing a story as source text)
 *
 * ```ts
 * import { Story } from "@causalog/testing"
 * import { Library } from "./library.js"
 *
 * const story = Story.make(Library)
 *   .when(Library.commands.MemberRegistered, { name: "Mary" })
 *   .then({ mary: "MemberRegistered" })
 *
 * console.log(Story.render(story))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const render = <Reg extends Registry.Any, Commands extends AnyCommandDefinition>(
	story: Story<Reg, Commands, any>
): string => {
	const model = story.model.name ?? "model"
	const commandOf = (name: string) => `${model}.commands${/^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`}`
	const lines = [`Story.make(${model})`]
	for (const given of story.givens) {
		if (given._tag === "Command") {
			const as = given.as === undefined ? "" : `, { as: ${typeof given.as === "string" ? JSON.stringify(given.as) : source(given.as)} }`
			lines.push(`\t.given(${commandOf(given.command)}, ${source(given.input)}${as})`)
			continue
		}
		if (given._tag !== "Events") throw new Error(`Story.render: a given ${given._tag === "Chain" ? "chain" : "effect"} cannot be printed`)
		lines.push("\t.given((chain) => chain")
		for (const event of given.events) {
			const links = Object.entries(event.backlinks)
			const body = (backlinks: string) => `{ tag: ${JSON.stringify(event.tag)}, payload: ${source(event.payload)}, backlinks: ${backlinks} }`
			lines.push(
				links.length === 0
					? `\t\t.add(${JSON.stringify(event.name)}, ${body("{}")})`
					: `\t\t.add(${JSON.stringify(event.name)}, (ctx) => (${body(
							`{ ${links
								.map(([role, names]) => `${role}: ${typeof names === "string" ? `ctx.refs.${names}` : `[${names.map((n) => `ctx.refs.${n}`).join(", ")}]`}`)
								.join(", ")} }`
						)}))`
			)
		}
		lines.push("\t)")
	}
	for (const when of story.steps) {
		lines.push(
			when.reaction !== undefined
				? `\t.react(${/^[A-Za-z_$][\w$]*$/.test(when.reaction.name) ? when.reaction.name : "reaction"}, ${source(when.input)})`
				: `\t.when(${commandOf(when.command)}, ${source(when.input)}${when.stale > 0 ? `, { stale: ${when.stale} }` : ""})`
		)
		const expected = when.expected
		if (expected === undefined) continue
		if (expected._tag === "Events")
			lines.push(
				expected.events.every(([name]) => name !== undefined)
					? `\t.then(${source(Object.fromEntries(expected.events))})`
					: `\t.then(${source(expected.events.map(([, tag]) => tag))})`
			)
		else if (expected._tag === "Refused") lines.push(`\t.refused(${expected.names.map((n) => JSON.stringify(n)).join(", ")})`)
		else lines.push("\t.conflict()")
	}
	return lines.join("\n")
}

/**
 * A counterexample as a story: the story, its source text, its DAG in Mermaid, and how it played.
 *
 * @since 0.1.0
 * @public
 */
export interface CounterexampleStory {
	readonly story: Story
	readonly text: string
	readonly mermaid: string
	readonly played: Played
}

/**
 * Writes the history of a counterexample (`Rules.Counterexample`, or any
 * explored sequence) as a story of `model`: the setup's events as a given
 * chain (each named after its tag, `ba1`, `mr1`, …), each step as a `when`
 * with its event-id inputs as refs and its stale snapshot, a reaction's step
 * as a `react` on a ref to its trigger (`options.reactions` holds the
 * reactions named), and each outcome asserted (the events it appended named
 * the same way). Played, it reaches
 * the same store, so a rule the history breaks fails the story the same way.
 *
 * **Example** (Turning an explored history into a story)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Story } from "@causalog/testing"
 * import { Library } from "./library.js"
 *
 * // The steps of a played story, or of a broken rule's counterexample.
 * declare const played: Story.Played
 *
 * const program = Effect.gen(function* () {
 *   const found = yield* Story.fromCounterexample(Library, played.steps)
 *   console.log(found.text)
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const fromCounterexample = (
	model: StoryModel,
	history: ReadonlyArray<Explore.Step>,
	options: PlayOptions & {
		readonly setup?: Effect.Effect<unknown, unknown, EventStore | Actor.Actor>
		/** The reactions the history's reaction steps name. */
		readonly reactions?: ReadonlyArray<Reaction.Reaction<any, any>>
	} = {}
): Effect.Effect<CounterexampleStory> =>
	Effect.gen(function* () {
		const reactionOf = (step: Explore.Step) => {
			const trigger = step.plan.reaction
			if (trigger === undefined) return undefined
			const reaction = options.reactions?.find((r) => r.name === trigger.name)
			if (reaction === undefined) throw new Error(`Story.fromCounterexample: no reaction "${trigger.name}" in the options' reactions`)
			return reaction
		}
		// Play the history as recorded (ids literal), to read what it appends.
		const raw = new Story(
			model,
			options.setup === undefined ? [] : [{ _tag: "Setup", setup: options.setup }],
			history.map((step, i) => ({
				command: step.plan.command,
				input: step.input,
				stale: step.plan.lag,
				expected: undefined,
				bind: `#${i}.`,
				reaction: reactionOf(step),
			}))
		)
		const recorded = yield* play(raw, options)
		const aliases = aliasesOf(recorded.events)
		const given = recorded.events.filter((event) => event.step === undefined)
		const story = new Story(
			model,
			given.length === 0
				? []
				: [
						{
							_tag: "Events",
							events: given.map(
								(event): GivenEvent => ({
									name: aliases.get(event.id)!,
									tag: event.tag,
									payload: event.payload,
									backlinks: Object.fromEntries(
										Object.entries(event.backlinks).map(([role, ids]) => [
											role,
											typeof ids === "string" ? aliases.get(ids)! : ids.map((id) => aliases.get(id)!),
										])
									),
								})
							),
						},
					],
			recorded.steps.map((step): When => {
				const outcome = step.outcome
				const expected: Expected =
					outcome._tag === "Accepted"
						? { _tag: "Events", events: outcome.events.map((event) => [aliases.get(event.id), event.tag] as const) }
						: outcome._tag === "Refused"
							? { _tag: "Refused", names: outcome.violations.map((v) => v._tag) }
							: { _tag: "Conflict" }
				return {
					command: step.plan.command,
					input: withRefs(step.input, aliases),
					stale: step.plan.lag,
					expected,
					reaction: reactionOf(step),
				}
			})
		)
		const played = yield* play(story, options)
		return { story, text: render(story), mermaid: mermaid(played, aliases), played }
	})

// ============================================================================
// Mermaid
// ============================================================================

/**
 * A played story's DAG as a Mermaid flowchart: one node per event (its
 * alias and tag), grouped by the step that appended it (the given first),
 * an edge from each event to each parent labelled with the backlink's role,
 * and the events a broken rule's instance names marked `broken`. A
 * reaction's step is labelled with the reaction and the event that set it
 * off, and a dotted edge labelled with the reaction joins each of its events
 * to that event.
 *
 * **Example** (Drawing a played story)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Story } from "@causalog/testing"
 * import { Library } from "./library.js"
 *
 * const story = Story.make(Library)
 *   .when(Library.commands.MemberRegistered, { name: "Mary" })
 *   .then(["MemberRegistered"])
 *
 * const program = Effect.gen(function* () {
 *   const played = yield* Story.run(story)
 *   console.log(Story.mermaid(played))
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const mermaid = (played: Played, aliases: ReadonlyMap<string, string> = aliasesOf(played.events)): string => {
	const name = (id: string) => aliases.get(id) ?? `e_${id.slice(-8)}`
	const lines = ["flowchart BT"]
	const node = (event: PlayedEvent) => `    ${name(event.id)}["${name(event.id)} · ${event.tag}"]`
	const given = played.events.filter((event) => event.step === undefined)
	if (given.length > 0) lines.push(`  subgraph given["given"]`, ...given.map(node), "  end")
	for (const [i, step] of played.steps.entries()) {
		const appended = played.events.filter((event) => event.step === i)
		const trigger = step.plan.reaction
		const what = trigger === undefined ? Explore.formatStep(step) : `${trigger.name} on ${name(trigger.event.id)} · ${trigger.event.tag}`
		const label = `${i + 1}. ${what}${step.outcome._tag === "Accepted" ? "" : ` · ${step.outcome._tag.toLowerCase()}`}`
		lines.push(`  subgraph step${i + 1}["${label.replaceAll('"', "#quot;")}"]`)
		if (appended.length === 0) lines.push(`    step${i + 1}_none[" "]`, `    style step${i + 1}_none fill:none,stroke:none`)
		lines.push(...appended.map(node), "  end")
	}
	for (const event of played.events)
		for (const [role, ids] of Object.entries(event.backlinks))
			for (const id of typeof ids === "string" ? [ids] : ids) lines.push(`  ${name(event.id)} -->|${role}| ${name(id)}`)
	// A reaction's events, a dotted edge to the event that set it off.
	for (const [i, step] of played.steps.entries()) {
		const trigger = step.plan.reaction
		if (trigger === undefined) continue
		for (const event of played.events.filter((e) => e.step === i)) lines.push(`  ${name(event.id)} -.->|${trigger.name}| ${name(trigger.event.id)}`)
	}
	const marked = new Set(
		played.broken.flatMap(({ failure }) =>
			typeof failure.params === "object" && failure.params !== null
				? Object.values(failure.params).filter((v): v is string => typeof v === "string" && aliases.has(v))
				: []
		)
	)
	if (marked.size > 0) {
		lines.push("  classDef broken stroke:#c00,stroke-width:3px")
		lines.push(`  class ${[...marked].map(name).join(",")} broken`)
	}
	return lines.join("\n")
}
