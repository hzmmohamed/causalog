/**
 * Footprints: what each command of a model pins, reads and emits,
 * derived without declarations (P03, `docs/architecture/dynamic-placement.md`
 * §2.3 and §7.4). The one owner of `Footprint`: the rules' lint reads it, storage
 * classes read the free-tag list from it.
 *
 * A command's filters are functions of its input, so the concrete keys exist
 * only per command instance; the *shape* of each pinned leaf is fixed by the
 * code. {@link of} finds the shapes by probing: it runs the command's own
 * pipeline on generated inputs (drawn from `Arbitrary.schema` of its input
 * schema by fixed seeds, as `@causalog/testing`'s `laws/History.ts` draws payloads) against a store
 * whose `captureContext` records the filters and stops the run there. Nothing
 * is appended and no handler runs.
 *
 * Probing can miss a branch: an input that never takes it, an input that fails
 * to decode (an `Id.existing` field names no stored event), a requirement
 * whose filters read facts that are absent. The record says how many
 * probes reached `captureContext`, and {@link recorder} is the backstop: a
 * layer over a real store that logs the shapes every captured context pins.
 * A `setup` ({@link ProbeOptions}) seeds each probe's store first, and an
 * event-id field (`Id.existing`) takes an id of its tag from that store, so
 * a command whose input names stored events can be probed too.
 *
 * A rule's footprint ({@link of} given a rule) is what it reads: the tags
 * its query's sources select (probed as `Model.make` probes them) and its
 * `forEach` tag. `laws/Rules.ts` reads both kinds to skip commands that cannot
 * affect a rule and to lint a command that can break one without pinning.
 *
 * **Templates.** A query whose sources place its parameters only where ids
 * go has a template (`Query.template`, detected when it is made), its shape
 * as data, so it is read, not probed: {@link of} given a query reads its template; given a command
 * whose reads are all requirements over such queries (no `reads` of its own),
 * it reads their templates and runs nothing
 * (`from: "templates"`, zero probes). Anything else is probed as above.
 *
 * Out of scope here (later todos): role paths and refinements of a shape
 * (P02 extends {@link WatchShape}), the placement laws (law:placement-12).
 *
 * @module
 * @since 0.1.0
 * @public
 */
import { sequenceOf } from "./Position.js"
import { Arbitrary, Effect, Exit, Layer, Option, Result, Schema, Stream } from "effect"

import { isCanonicalValue } from "./EventHash.js"
import { EventStore } from "./EventStore.js"
import { Memory } from "./memory.js"
import { leavesOf } from "./FilterLeaves.js"
import { makeLineageEventFilter } from "./LineageEventFilter.js"
import { declaredReads } from "./DeclaredReads.js"
import { PROBES, probeSources, sourceTags } from "./QueryProbe.js"
import { eventIdFields } from "./StoreSchemas.js"

import type { AnyCommandDefinition } from "./CommandRegistry.js"
import type { AnyRegistry } from "./EventRegistry.js"
import type { FilterExpr, LineageEventFilter } from "./LineageEventFilter.js"
import type { CaptureOptions } from "./ReadContext.js"
import type { AnyQuery } from "./QueryRegistry.js"
import type { AnyRule } from "./Rule.js"

// ============================================================================
// Watch shapes
// ============================================================================

/**
 * What a pinned leaf is anchored by: an ancestor of the named tag (a
 * `tracesTo` key), the event itself (an `ids` leaf), or nothing (`Any`, ⊤:
 * the leaf watches every event of its tag).
 *
 * @since 0.1.0
 * @public
 */
export type Anchor =
	| { readonly _tag: "Ancestor"; readonly tag: string }
	| { readonly _tag: "Self" }
	| { readonly _tag: "Any" }

/**
 * `(event tag, anchor)`: the shape of a key some command pins, a property of
 * the model's commands (dynamic-placement §2.1). Defined here for 0.1; P02
 * adds role paths and `field = value` refinements.
 *
 * @since 0.1.0
 * @public
 */
export interface WatchShape {
	readonly tag: string
	readonly anchor: Anchor
}

const anchorText = (anchor: Anchor): string =>
	anchor._tag === "Ancestor" ? anchor.tag : anchor._tag === "Self" ? "self" : "⊤"

/**
 * `(BookLoaned, BookAdded)`, `(BookLoaned, self)`, `(BookAdded, ⊤)`.
 *
 * **Example** (A watch shape as the report prints it)
 *
 * ```ts
 * import { Footprint } from "causalog/store"
 *
 * export const text = Footprint.formatShape({ tag: "BookLoaned", anchor: { _tag: "Ancestor", tag: "BookAdded" } })
 * // "(BookLoaned, BookAdded)"
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const formatShape = (shape: WatchShape): string => `(${shape.tag}, ${anchorText(shape.anchor)})`

/** Shapes without duplicates, sorted by their printed form (stable across runs). */
const normalise = (shapes: Iterable<WatchShape>): ReadonlyArray<WatchShape> => {
	const byKey = new Map<string, WatchShape>()
	for (const shape of shapes) byKey.set(formatShape(shape), shape)
	return [...byKey.keys()].sort().map((key) => byKey.get(key)!)
}

/**
 * The shapes one leaf pins: one per `lineage` key it names ids under, `self`
 * when it names its own ids, ⊤ when it names neither.
 */
const leafShapes = (leaf: LineageEventFilter<AnyRegistry>): ReadonlyArray<WatchShape> => {
	const lineage = leaf.lineage as Readonly<Record<string, unknown>>
	const shapes: Array<WatchShape> = Object.entries(lineage)
		.filter(([, entry]) => entry !== undefined)
		.map(([ancestor]) => ({ tag: leaf.eventTag, anchor: { _tag: "Ancestor", tag: ancestor } }))
	if (leaf.ids !== undefined) shapes.push({ tag: leaf.eventTag, anchor: { _tag: "Self" } })
	if (shapes.length === 0) shapes.push({ tag: leaf.eventTag, anchor: { _tag: "Any" } })
	return shapes
}

/**
 * The watch shapes a context's filters pin: the shapes of the leaves of each
 * filter the context does not read advisory (`CaptureOptions.advisory`).
 *
 * **Example** (The shapes a context's filters pin)
 *
 * ```ts
 * import { Footprint } from "causalog/store"
 * import { Filter, Id } from "./library.js"
 *
 * const book = Id("BookAdded").make("bciqbook")
 *
 * export const shapes = Footprint.shapesOfFilters({ loans: Filter.tag("BookLoaned").tracesTo(book, { via: "book" }) })
 * // [{ tag: "BookLoaned", anchor: { _tag: "Ancestor", tag: "BookAdded" } }]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const shapesOfFilters = (
	filters: Readonly<Record<string, FilterExpr<AnyRegistry>>>,
	options?: CaptureOptions<AnyFilters>
): ReadonlyArray<WatchShape> =>
	normalise(
		Object.entries(filters).flatMap(([key, filter]) =>
			options?.advisory?.[key] === undefined ? leavesOf(filter).flatMap(leafShapes) : []
		)
	)

/** Every tag a context's filters read, pinned or advisory, sorted. */
const tagsRead = (filters: Readonly<Record<string, FilterExpr<AnyRegistry>>>): ReadonlyArray<string> =>
	[...new Set(Object.values(filters).flatMap((f) => leavesOf(f).map((leaf) => leaf.eventTag)))].sort()

// ============================================================================
// Recorder
// ============================================================================

type AnyFilters = Readonly<Record<string, FilterExpr<AnyRegistry>>>

/**
 * The run-time backstop for what probing misses: `layer` wraps the
 * `EventStore` it is given and logs the shapes every `captureContext` pins,
 * then captures as the store would. `shapes()` is what it has seen so far.
 *
 * @since 0.1.0
 * @public
 */
export interface Recorder {
	readonly layer: Layer.Layer<EventStore, never, EventStore>
	readonly shapes: () => ReadonlyArray<WatchShape>
	readonly reads: () => ReadonlyArray<string>
}

/** A store whose `captureContext` passes its filters and options to `onCapture` first. */
const recording = (
	onCapture: (filters: AnyFilters, options: CaptureOptions<AnyFilters> | undefined) => Option.Option<Effect.Effect<never>>
): Layer.Layer<EventStore, never, EventStore> =>
	Layer.effect(
		EventStore,
		Effect.map(Effect.service(EventStore), (store) => ({
			...store,
			captureContext: ((filters: AnyFilters, options?: CaptureOptions<AnyFilters>) =>
				Option.getOrElse(onCapture(filters, options), () =>
					store.captureContext(filters, options)
				)) as typeof store.captureContext,
		}))
	)

/**
 * A fresh {@link Recorder}.
 *
 * **Example** (The shapes a real run pins)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { Footprint } from "causalog/store"
 * import { library, LoanBook, setup } from "./library.js"
 *
 * const recorder = Footprint.recorder()
 *
 * export const pinned = Effect.gen(function* () {
 *   const { book, member } = yield* setup
 *   yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" }).pipe(Effect.provide(recorder.layer))
 *   return recorder.shapes().map(Footprint.formatShape) // ["(BookLoaned, BookAdded)", "(BookReturned, BookAdded)"]
 * }).pipe(Actor.asSystem("desk"), Effect.provide(Memory.layer(library)))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const recorder = (): Recorder => {
	const seen: Array<WatchShape> = []
	const read = new Set<string>()
	return {
		layer: recording((filters, options) => {
			seen.push(...shapesOfFilters(filters, options))
			for (const tag of tagsRead(filters)) read.add(tag)
			return Option.none()
		}),
		shapes: () => normalise(seen),
		reads: () => [...read].sort(),
	}
}

// ============================================================================
// Probing
// ============================================================================

/**
 * How many generated inputs each command is probed with by default.
 *
 * @since 0.1.0
 * @public
 */
export const DEFAULT_PROBES = 32

/**
 * How `Footprint.of` probes each command: how many inputs it generates, the seed it starts from, and what it runs
 * first.
 *
 * @since 0.1.0
 * @public
 */
export interface ProbeOptions {
	/** Generated inputs per command ({@link DEFAULT_PROBES} by default). */
	readonly probes?: number
	/** The first seed; probe `i` draws its input with seed `seed + i` (0 by default). */
	readonly seed?: number
	/**
	 * Runs on each probe's fresh store before the command (seed events, say);
	 * probe `i` fills each event-id field with the `i`-th id of its tag there,
	 * cycling. None by default: the store is empty and such a field fails to
	 * decode.
	 */
	readonly setup?: Effect.Effect<unknown, unknown, EventStore>
}

/**
 * One command's footprint, with ids abstracted to tags (the record of
 * dynamic-placement §7.4, without P19's reach):
 *
 * - `pins`: the watch shapes of the filters it pins;
 * - `reads`: every tag its context reads, pinned or advisory;
 * - `emits`: the tags it declares in `emits`;
 * - `from`: `"templates"` when it was read from its requirements' query
 *   templates without running the command, else `"probes"`;
 * - `probes`: how many generated inputs ran, how many reached
 *   `captureContext`, and why the others did not (distinct reasons, sorted);
 *   none, read from templates.
 *
 * @since 0.1.0
 * @public
 */
export interface CommandFootprint {
	readonly command: string
	readonly pins: ReadonlyArray<WatchShape>
	readonly reads: ReadonlyArray<string>
	readonly emits: ReadonlyArray<string>
	readonly from: "templates" | "probes"
	readonly probes: {
		readonly total: number
		readonly captured: number
		readonly missed: ReadonlyArray<string>
	}
}

/** Thrown into the run once its context is recorded: nothing after the capture runs. */
class ProbeStop {
	readonly _tag = "ProbeStop"
}

/** Why a probe ended without reaching `captureContext`, in a few words. */
const missReason = (exit: Exit.Exit<unknown, unknown>): string => {
	if (Exit.isSuccess(exit)) {
		const value = exit.value
		if (Result.isResult(value)) {
			if (Result.isSuccess(value)) return "ran to completion without a context read"
			const failure = value.failure as { readonly _tag?: string }
			return `refused before the capture (${failure._tag ?? "unknown"})`
		}
		return "ran to completion without a context read"
	}
	return "failed before the capture (input decoding, a resolve step or a defect)"
}

/** How many times an input with non-canonical strings is drawn again, and the seed step between draws. */
const CANONICAL_REDRAWS = 16
const REDRAW_STRIDE = 1_000_003

/** The command's inputs, generated from its input schema by seeds and encoded. */
const generatedInputs = (command: AnyCommandDefinition, count: number, seed: number) =>
	Effect.gen(function* () {
		const schema = command.inputSchema as Schema.Codec<unknown, unknown, unknown, unknown>
		const arbitrary = Arbitrary.schema(schema)
		const encode = Schema.encodeUnknownEffect(schema)
		const inputs: Array<Option.Option<unknown>> = []
		const draw = (s: number) =>
			Effect.gen(function* () {
				const drawn = yield* Effect.option(Arbitrary.sampleEffect(arbitrary, { count: 1, seed: s }))
				return yield* Option.match(Option.flatMap(drawn, (values) => Option.fromNullishOr(values[0])), {
					onNone: () => Effect.succeedNone,
					onSome: (value) => Effect.option(encode(value) as Effect.Effect<unknown, unknown>),
				})
			})
		for (let i = 0; i < count; i++) {
			// An input whose strings an append would refuse (U+0000, a lone
			// surrogate, not NFC: `docs/spec/event-id.md` §3) is drawn again from
			// a further seed, a bounded number of times.
			let encoded = yield* draw(seed + i)
			for (let retry = 1; retry <= CANONICAL_REDRAWS && Option.exists(encoded, (v) => !isCanonicalValue(v)); retry++) {
				encoded = yield* draw(seed + i + retry * REDRAW_STRIDE)
			}
			inputs.push(encoded)
		}
		return inputs
	})

/**
 * What a rule reads, with ids abstracted to tags:
 *
 * - `sources`: the tags its query's sources select, across generated
 *   parameters; `undefined` when no parameters reached them (`Model.make`
 *   warns `RuleSourcesUnprobed`);
 * - `forEach`: the tag whose events the rule is checked for, if any;
 * - `reads`: both together, sorted (`undefined` with `sources`).
 *
 * Tag-level and therefore conservative: a command emitting a source tag may
 * affect the rule's answer, never certainly does.
 *
 * @since 0.1.0
 * @public
 */
export interface RuleFootprint {
	readonly rule: string
	readonly sources: ReadonlyArray<string> | undefined
	readonly forEach: string | undefined
	readonly reads: ReadonlyArray<string> | undefined
}

const tagOf = (subject: object): unknown => (subject as { readonly _tag?: unknown })._tag

/**
 * What a query's sources pin and read, with ids abstracted to tags: what a
 * command requiring it pins through it.
 *
 * - `shapes`: the watch shapes of its sources' leaves; `undefined` when no
 *   generated parameters reached them;
 * - `reads`: the tags they select, sorted (`undefined` with `shapes`);
 * - `from`: `"template"` when read from its template, `"probes"` when its
 *   sources were called on generated parameters;
 * - `probes`: how many times its sources were called (0 for a template).
 *
 * @since 0.1.0
 * @public
 */
export interface QueryFootprint {
	readonly query: string
	readonly shapes: ReadonlyArray<WatchShape> | undefined
	readonly reads: ReadonlyArray<string> | undefined
	readonly from: "template" | "probes"
	readonly probes: number
}

const tagsOfExpr = (expr: FilterExpr<AnyRegistry>): ReadonlyArray<string> =>
	[...new Set(leavesOf(expr).map((leaf) => leaf.eventTag))].sort()

const queryFootprint = (query: AnyQuery): QueryFootprint => {
	const template = query.template as FilterExpr<AnyRegistry> | undefined
	if (template !== undefined)
		return {
			query: query.name,
			shapes: normalise(leavesOf(template).flatMap(leafShapes)),
			reads: tagsOfExpr(template),
			from: "template",
			probes: 0,
		}
	const probed = Option.getOrUndefined(probeSources(query))
	return {
		query: query.name,
		shapes: probed === undefined ? undefined : normalise(probed.flatMap((p) => leavesOf(p.sources).flatMap(leafShapes))),
		reads:
			probed === undefined ? undefined : [...new Set(probed.flatMap((p) => tagsOfExpr(p.sources)))].sort(),
		from: "probes",
		probes: PROBES,
	}
}

/**
 * A command's footprint read from its requirements' query templates, when
 * every read it makes is one (no `reads`, no requirement over a query
 * without a template): the probe-free path of a template. `undefined` otherwise.
 */
const templateFootprint = (command: AnyCommandDefinition): CommandFootprint | undefined => {
	const declared = declaredReads(command)
	if (declared === undefined || declared.reads) return undefined
	const templates: Array<{ readonly template: FilterExpr<AnyRegistry>; readonly advisory: boolean }> = []
	for (const { requirement, advisory } of declared.requirements) {
		const template = requirement.over?.template as FilterExpr<AnyRegistry> | undefined
		if (template === undefined) return undefined
		templates.push({ template, advisory })
	}
	return {
		command: command.name,
		pins: normalise(templates.flatMap((t) => (t.advisory ? [] : leavesOf(t.template).flatMap(leafShapes)))),
		reads: [...new Set(templates.flatMap((t) => tagsOfExpr(t.template)))].sort(),
		emits: [...command.emits].sort(),
		from: "templates",
		probes: { total: 0, captured: 0, missed: [] },
	}
}

const ruleFootprint = (rule: AnyRule): RuleFootprint => {
	const sources = Option.getOrUndefined(sourceTags(rule.over))
	const forEach = rule.forEach as string | undefined
	return {
		rule: rule.name,
		sources,
		forEach,
		reads:
			sources === undefined
				? undefined
				: [...new Set([...sources, ...(forEach === undefined ? [] : [forEach])])].sort(),
	}
}

/** Fills each event-id field of an encoded input with the `n`-th id of its tag in `pools`, cycling; an empty pool leaves it. */
const fillIds = (
	input: unknown,
	fields: ReadonlyArray<readonly [string, string]>,
	pools: ReadonlyMap<string, ReadonlyArray<string>>,
	n: number
): unknown => {
	if (fields.length === 0 || typeof input !== "object" || input === null) return input
	const filled: Record<string, unknown> = { ...(input as Record<string, unknown>) }
	for (const [field, tag] of fields) {
		const pool = pools.get(tag) ?? []
		if (pool.length > 0) filled[field] = pool[n % pool.length]
	}
	return filled
}

/** The ids of each of `tags` in the store, in sequence order. */
const idPools = (eventRegistry: AnyRegistry, tags: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const pools = new Map<string, ReadonlyArray<string>>()
		for (const tag of new Set(tags)) {
			const nodes = yield* Effect.orDie(
				Stream.runCollect(store.query(makeLineageEventFilter(eventRegistry, tag, {})))
			)
			pools.set(
				tag,
				Array.from(nodes)
					.sort((a, b) => sequenceOf(a) - sequenceOf(b))
					.map((node) => node.id as string)
			)
		}
		return pools
	})

/**
 * The footprint of one command, read from its requirements' query templates
 * when it can be, else by probing it (see the module comment) over a
 * fresh memory store of `eventRegistry`, the registry its commands are typed
 * by; given a rule, the rule's footprint ({@link RuleFootprint}); given a
 * query, what its sources pin ({@link QueryFootprint}).
 *
 * **Example** (What a command pins, and what a query's sources pin)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Footprint } from "causalog/store"
 * import { library, LoanBook, LoansOfMember } from "./library.js"
 *
 * export const command = Footprint.of(LoanBook, library).pipe(Effect.map((f) => [f.from, f.pins.map(Footprint.formatShape)]))
 * // ["templates", ["(BookLoaned, BookAdded)", "(BookReturned, BookAdded)"]]
 *
 * export const query = Footprint.of(LoansOfMember).pipe(Effect.map((f) => f.shapes?.map(Footprint.formatShape)))
 * // ["(BookLoaned, MemberRegistered)"]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export function of(rule: AnyRule): Effect.Effect<RuleFootprint>
export function of(query: AnyQuery): Effect.Effect<QueryFootprint>
export function of(
	command: AnyCommandDefinition,
	eventRegistry: AnyRegistry,
	options?: ProbeOptions
): Effect.Effect<CommandFootprint>
export function of(
	subject: AnyRule | AnyQuery | AnyCommandDefinition,
	eventRegistry?: AnyRegistry,
	options: ProbeOptions = {}
): Effect.Effect<RuleFootprint | QueryFootprint | CommandFootprint> {
	switch (tagOf(subject)) {
		case "Rule":
			return Effect.sync(() => ruleFootprint(subject as AnyRule))
		case "Query":
			return Effect.sync(() => queryFootprint(subject as AnyQuery))
		default: {
			const command = subject as AnyCommandDefinition
			const read = templateFootprint(command)
			return read === undefined ? commandFootprint(command, eventRegistry!, options) : Effect.succeed(read)
		}
	}
}

const commandFootprint = (
	command: AnyCommandDefinition,
	eventRegistry: AnyRegistry,
	options: ProbeOptions
): Effect.Effect<CommandFootprint> =>
	Effect.gen(function* () {
		const total = options.probes ?? DEFAULT_PROBES
		const pins: Array<WatchShape> = []
		const reads = new Set<string>()
		const missed = new Set<string>()
		let captured = 0
		const probeStore = recording((filters, options) => {
			pins.push(...shapesOfFilters(filters, options))
			for (const tag of tagsRead(filters)) reads.add(tag)
			captured++
			return Option.some(Effect.die(new ProbeStop()))
		})
		const idFields = eventIdFields(command.inputSchema as Schema.Top)

		const inputs = yield* generatedInputs(command, total, options.seed ?? 0)
		for (const [n, input] of inputs.entries()) {
			if (Option.isNone(input)) {
				missed.add("no input could be generated from the input schema")
				continue
			}
			const before = captured
			// Each probe on a fresh store: the setup, then the command with its
			// event-id fields taken from the store. The command's own services
			// are only read by its handler, which a probe never
			// reaches; a probe that gets there dies here.
			const probe = Effect.gen(function* () {
				if (options.setup !== undefined) yield* Effect.orDie(options.setup)
				const pools = yield* idPools(
					eventRegistry,
					idFields.map(([, tag]) => tag)
				)
				return yield* (
					command.execute(fillIds(input.value, idFields, pools, n)) as Effect.Effect<unknown, unknown, EventStore>
				).pipe(Effect.provide(probeStore))
			}).pipe(Effect.provide(Memory.layer(eventRegistry)))
			const exit = yield* Effect.exit(probe)
			if (captured === before) missed.add(missReason(exit))
		}
		return {
			command: command.name,
			pins: normalise(pins),
			reads: [...reads].sort(),
			emits: [...command.emits].sort(),
			from: "probes" as const,
			probes: { total, captured, missed: [...missed].sort() },
		}
	})

/**
 * What footprints read of a model: its event registry and its commands by name.
 *
 * @since 0.1.0
 * @public
 */
export interface ModelCommands {
	readonly events: AnyRegistry
	readonly commands: Readonly<Record<string, AnyCommandDefinition>>
}

/**
 * Every command's footprint, by name in registration order.
 *
 * **Example** (Every command's footprint)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Footprint } from "causalog/store"
 * import { Library } from "./library.js"
 *
 * export const commands = Footprint.all(Library).pipe(Effect.map((all) => all.map((f) => `${f.command}: ${f.from}`)))
 * // ["BookAdded: templates", "MemberRegistered: templates", "LoanBook: templates", "ReturnBook: templates"]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const all = (
	model: ModelCommands,
	options: ProbeOptions = {}
): Effect.Effect<ReadonlyArray<CommandFootprint>> =>
	Effect.forEach(Object.values(model.commands), (command) => of(command, model.events, options))

/**
 * The watch-shape set of a model's commands: every shape some command pins.
 *
 * **Example** (Every key some command pins)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Footprint } from "causalog/store"
 * import { Library } from "./library.js"
 *
 * export const shapes = Footprint.shapes(Library).pipe(Effect.map((shapes) => shapes.map(Footprint.formatShape)))
 * // ["(BookLoaned, BookAdded)", "(BookReturned, BookAdded)", "(BookReturned, BookLoaned)"]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const shapes = (
	model: ModelCommands,
	options: ProbeOptions = {}
): Effect.Effect<ReadonlyArray<WatchShape>> =>
	Effect.map(all(model, options), (footprints) => normalise(footprints.flatMap((f) => f.pins)))

/** The registry's tags that no shape in `watched` has as its event tag, sorted. */
const freeOf = (eventRegistry: AnyRegistry, watched: ReadonlyArray<WatchShape>): ReadonlyArray<string> => {
	const pinned = new Set(watched.map((shape) => shape.tag))
	return Object.keys(eventRegistry.events)
		.filter((tag) => !pinned.has(tag))
		.sort()
}

/**
 * The free tags of a model: its event registry's tags that no
 * command pins (no watch shape has them as its event tag). An event of a free
 * tag is a free append: any unit may take it (dynamic-placement §2.3).
 *
 * **Example** (The tags any unit may append)
 *
 * ```ts
 * import { Footprint } from "causalog/store"
 * import { Library } from "./library.js"
 *
 * export const free = Footprint.freeTags(Library) // ["BookAdded", "MemberRegistered"]: no command pins them
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const freeTags = (
	model: ModelCommands,
	options: ProbeOptions = {}
): Effect.Effect<ReadonlyArray<string>> =>
	Effect.map(shapes(model, options), (watched) => freeOf(model.events, watched))

/**
 * The printed report: one footprint record per command, then the watch-shape
 * set and the free tags. A command some probes missed says so: probing can
 * miss a branch, and the {@link recorder} is the backstop.
 *
 * **Example** (The printed report)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Footprint } from "causalog/store"
 * import { Library } from "./library.js"
 *
 * // A record per command (pins, reads, emits, probes), then the watch shapes and the free tags.
 * export const printed = Footprint.report(Library).pipe(Effect.tap(Effect.log))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const report = (
	model: ModelCommands,
	options: ProbeOptions = {}
): Effect.Effect<string> =>
	Effect.map(all(model, options), (footprints) => {
		const watched = normalise(footprints.flatMap((f) => f.pins))
		const list = (items: ReadonlyArray<string>) => (items.length === 0 ? "—" : items.join(" "))
		const lines: Array<string> = []
		for (const footprint of footprints) {
			const { total, captured, missed } = footprint.probes
			lines.push(footprint.command)
			lines.push(`  pins     ${list(footprint.pins.map(formatShape))}`)
			lines.push(`  reads    ${list(footprint.reads)}`)
			for (const tag of footprint.emits.length === 0 ? [undefined] : footprint.emits) {
				const registers = watched.filter((shape) => shape.tag === tag).map(formatShape)
				lines.push(
					tag === undefined
						? "  emits    —"
						: `  emits    ${tag}${registers.length === 0 ? " (free)" : ` → registers under ${registers.join(" ")}`}`
				)
			}
			if (footprint.from === "templates")
				lines.push(
					footprint.reads.length === 0
						? "  probes   none: it reads nothing"
						: "  probes   none: read from its requirements' query templates"
				)
			else lines.push(`  probes   ${captured}/${total} reached captureContext`)
			if (footprint.from === "probes" && captured < total)
				for (const reason of missed) lines.push(`    missed: ${reason} — probing can miss a branch; the recorder is the backstop`)
		}
		lines.push("")
		lines.push(`watch shapes  ${list(watched.map(formatShape))}`)
		lines.push(`free tags     ${list(freeOf(model.events, watched))}`)
		return lines.join("\n")
	})
