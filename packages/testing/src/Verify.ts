/**
 * `Verify`: the checks of a model (`docs/evaluation/2026-12-10-alchemy-domain-comparison.md` §3.7), each on its
 * own or all at once, printing the report of §3.5 (`laws/Report.ts`).
 *
 *     it.effect("the library keeps its rules", () =>
 *       Verify.model(Library, { setup, budget: Verify.budget.small, seed: 1 }))
 *
 * `Verify.model` is the sum of four checks, each callable on its own with the same options (AE14):
 *
 * 1. **{@link rules}, the rules on one store** (`Rules.evaluate`): every sequence of up to
 *    `search.depth` commands from the setup, each decided against a snapshot up to `search.staleness`
 *    commands back, with the commands no rule can see skipped (the cone of influence) and the
 *    unpinned-filter lint. Always and stable rules go to *Checked*, sometimes rules and the outcomes table
 *    to *Reached*. Then the **walks** (`Explore.walk`, then `Rules.evaluate` over them): seeded sequences
 *    beyond the exhaustive depth, *Sampled*.
 * 2. **{@link orderIndependent}, the queries' order-independence**
 *    (`OrderIndependence.orderIndependent`) of every query of the model and every rule's query: an
 *    `exists`, `count` or `list` fold is *By construction*; any other runs over generated histories, at the
 *    parameters `queries[name].params` gives, or, for a rule's query with `forEach`, at each event of that
 *    tag. A query with parameters and neither is *Not done*.
 * 3. **{@link stores}, the store laws** (`StoreLaws`) on each store, over generated histories:
 *    idempotence, order, missing parent, filter algebra, agreement and conformance, convergence, positions.
 *    A store is a store package's `layerTest` (`Memory.layerTest`, `Sqlite.layerTest`, …), the memory store
 *    by default. Evolution needs two registry revisions and is *Left out*.
 * 4. **{@link underMerge}, the rules under merge** (`Replicas.classify`): each always and stable rule after
 *    replicas merge, with its counterexample; a contradiction with an `underMerge` or `offline` declaration
 *    fails. The rule lock is checked here, since it records each rule's merge class.
 *
 * **The budget and the seed.** How far each check searches is one value of {@link budget} (`small`,
 * `default`, `thorough`), with any group overridden (`search`, `replicas`, `walks`, `orders`,
 * `storeLaws`). One `seed` drives every sampled part; no other option takes a seed. A failing report
 * ends with the line that replays it: `replay: seed 3, budget small`.
 *
 * **A pass means the whole check was done.** A check fails with {@link ModelUnverified} when any of its lines
 * fails: a rule broken or not reached, a query order-dependent, a store law violated, a declaration
 * contradicted under merge, replicas that do not converge, or anything *Not done*: a search the budget cut
 * short (unless `allow: { truncated: true }`), a lint that could not probe a command, a query with no
 * parameters to check at. The report is on the success and on the failure, as text and as a
 * `Report.Summary` (a `Schema` value, the gate's input; {@link encodeSummary} encodes it, and `Report` is
 * `@causalog/testing/internal`'s). The text starts with one line per `Model.make` warning, in
 * `Model.make`'s order.
 *
 * Every broken rule's counterexample (in *Checked* and in *Sampled*) is shrunk (`laws/Shrink.ts`) and
 * printed under its line as a story (`Story.ts`) to paste into a test; {@link CheckReport.counterexamples}
 * also holds its DAG in Mermaid. An under-merge counterexample is not a story: it holds on one store, and
 * its line says what one store does instead.
 *
 * **The rule lock and `require`** (`laws/Lock.ts`). With `lock: path`, after the run under merge, every
 * rule is compared with the model's lock file: a rule deleted, a kind changed, a narrower footprint, a
 * changed merge class or changed source text fails, under *Checked*, with the rule named.
 * `UPDATE_VERIFY_LOCK=1` rewrites the file instead, and is refused when `CI` or `ALCHEMY_PHASE` is set.
 * {@link ModelReport.lock} carries the lock's hash, a `Causalog.Gate` input. `require: { byConstruction,
 * underMerge }` pins expectations: each query named must be order-independent by construction, each rule
 * named must hold under merge, or the run fails.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { Data, Effect, Option, Schema } from "effect"
import { Actor } from "causalog"
import * as fc from "fast-check"
import { Memory } from "causalog/memory"

import { Footprint, paramsFor } from "./internal/coreSource.js"
import * as Explore from "./laws/Explore.js"
import * as History from "./laws/History.js"
import * as Lock from "./laws/Lock.js"
import * as OrderIndependence from "./laws/OrderIndependence.js"
import * as Replicas from "./laws/Replicas.js"
import * as Report from "./laws/Report.js"
import * as Rules from "./laws/Rules.js"
import * as Shrink from "./laws/Shrink.js"
import * as StoreLaws from "./laws/StoreLaws.js"
import * as Story from "./Story.js"

import type { EventStore, Model, Query, Reaction } from "causalog"
import type { AnyRule, FoldKind } from "./internal/coreSource.js"
import type * as Orders from "./laws/Orders.js"

// ============================================================================
// Budgets
// ============================================================================

/**
 * The exhaustive search of {@link rules}.
 *
 * @since 0.1.0
 * @public
 */
export interface SearchBudget {
	/** The longest sequence of commands from the setup. */
	readonly depth: number
	/** How many commands back a command's snapshot may be. */
	readonly staleness: number
	/** The most sequences explored; past it the search is cut short (*Not done*). */
	readonly maxSequences: number
	/** The most down-sets per history for a stable rule. */
	readonly downSets: number
	/** Generated inputs per command when probing footprints. */
	readonly probes: number
}

/**
 * The replicas of {@link underMerge}.
 *
 * @since 0.1.0
 * @public
 */
export interface ReplicasBudget {
	/** Replicas in a sampled schedule. */
	readonly count: number
	/** The longest branch of the two-branch search, in commands. */
	readonly branch: number
	/** The most branches the two-branch search explores. */
	readonly maxBranches: number
	/** Sampled schedules re-checked after convergence. */
	readonly schedules: number
	/** Steps per sampled schedule. */
	readonly steps: number
}

/**
 * The seeded walks of {@link rules}, beyond the exhaustive depth.
 *
 * @since 0.1.0
 * @public
 */
export interface WalksBudget {
	readonly count: number
	/** The longest walk, in commands. */
	readonly length: number
}

/**
 * The generated histories and arrival orders of {@link orderIndependent}.
 *
 * @since 0.1.0
 * @public
 */
export interface OrdersBudget {
	readonly histories: number
	readonly maxEvents: number
	/** Every arrival order of a history up to this many events. */
	readonly exhaustiveUpTo: number
	/** Arrival orders sampled beyond it. */
	readonly samples: number
}

/**
 * The generated histories of {@link stores}.
 *
 * @since 0.1.0
 * @public
 */
export interface StoreLawsBudget {
	readonly histories: number
	readonly maxEvents: number
}

/**
 * How far every check searches: a name for the replay line, and one group per check.
 *
 * @since 0.1.0
 * @public
 */
export interface Budget {
	readonly name: string
	readonly search: SearchBudget
	readonly replicas: ReplicasBudget
	readonly walks: WalksBudget
	readonly orders: OrdersBudget
	readonly storeLaws: StoreLawsBudget
}

/**
 * @since 0.1.0
 * @public
 */
export type BudgetName = "small" | "default" | "thorough"

/**
 * The named budgets. `small` is for a test run on every change (seconds); `default` is what a check runs
 * without one; `thorough` is at least `default` in every number, for a nightly run.
 *
 * @since 0.1.0
 * @public
 */
export const budget: { readonly [K in BudgetName]: Budget & { readonly name: K } } = {
	small: {
		name: "small",
		search: { depth: 2, staleness: 1, maxSequences: 1_000, downSets: 10_000, probes: Footprint.DEFAULT_PROBES },
		replicas: { count: 2, branch: 1, maxBranches: 1_000, schedules: 4, steps: 6 },
		walks: { count: 8, length: 4 },
		orders: { histories: 4, maxEvents: 6, exhaustiveUpTo: 6, samples: 20 },
		storeLaws: { histories: 4, maxEvents: 6 },
	},
	default: {
		name: "default",
		search: { depth: 3, staleness: 1, maxSequences: 10_000, downSets: 10_000, probes: Footprint.DEFAULT_PROBES },
		replicas: { count: 3, branch: 1, maxBranches: 10_000, schedules: 20, steps: 10 },
		walks: { count: 50, length: 8 },
		orders: { histories: 20, maxEvents: 10, exhaustiveUpTo: 8, samples: 200 },
		storeLaws: { histories: 10, maxEvents: 8 },
	},
	thorough: {
		name: "thorough",
		search: { depth: 4, staleness: 2, maxSequences: 100_000, downSets: 100_000, probes: 2 * Footprint.DEFAULT_PROBES },
		replicas: { count: 4, branch: 2, maxBranches: 100_000, schedules: 100, steps: 20 },
		walks: { count: 200, length: 12 },
		orders: { histories: 50, maxEvents: 12, exhaustiveUpTo: 8, samples: 500 },
		storeLaws: { histories: 30, maxEvents: 10 },
	},
}

// ============================================================================
// Options
// ============================================================================

/**
 * A store the store laws run on: a store package's `layerTest` (`Memory.layerTest`, `Sqlite.layerTest`,
 * `Kv.layerTest`, `Postgres.layerTest(options)`), a function from a registry to a layer that builds an empty
 * store every time it is built. Its `storeName`, if it has one, names it in the report.
 *
 * @since 0.1.0
 * @public
 */
export type StoreLayer<R = never> = StoreLaws.StoreLayer<R> & { readonly storeName?: string }

/**
 * A store with a name of your choosing for the report.
 *
 * @since 0.1.0
 * @public
 */
export interface Store<R = never> {
	readonly name: string
	readonly layer: StoreLaws.StoreLayer<R>
}

/**
 * How one query's order-independence is checked.
 *
 * @since 0.1.0
 * @public
 */
export interface QueryOptions {
	/** The parameter values to check each generated history at. */
	readonly params?: (history: OrderIndependence.GeneratedHistory) => ReadonlyArray<unknown>
	/**
	 * The cells of the answer an event touches: two causally unrelated events
	 * with disjoint footprints reorder freely, so one order per class runs. The
	 * report names it as an assumption.
	 */
	readonly footprint?: (event: OrderIndependence.QueryEvent, index: number) => ReadonlyArray<string>
}

/**
 * The options every check takes (each reads what it needs); {@link model} takes them all. `R` is what the
 * `stores` need from outside (`PgClient` for `Postgres.layerTest`), which {@link model} then needs too.
 *
 * @since 0.1.0
 * @public
 */
export interface ModelOptions<R = never> {
	/** Runs on the empty store before every sequence, on every replica (seed events, say), as {@link actor}. */
	readonly setup?: Effect.Effect<unknown, unknown, EventStore | Actor.Actor>
	/** The store command footprints are probed over (default `setup`'s): one holding what every event-id input names. */
	readonly footprintSetup?: Effect.Effect<unknown, unknown, EventStore | Actor.Actor>
	/**
	 * The actor the setups and every checked command run as. Default: the actor the caller provides, else
	 * the system actor `"causalog/verify"`.
	 */
	readonly actor?: Actor.Value<any>
	/** Per command name: how its inputs are formed (`Explore.CommandInputs`). */
	readonly inputs?: Readonly<Record<string, Explore.CommandInputs>>
	/**
	 * The reactions that run in the model (`Reaction.make`): the rules' search and walks take each as a step of
	 * its own after the event that sets it off (`Explore.ExploreOptions.reactions`), and a counterexample names
	 * the reaction and that event. The check under merge leaves them out, and says so.
	 */
	readonly reactions?: ReadonlyArray<Reaction.Reaction<any, any>>
	/** How far every check searches: a named budget or one of your own (default {@link budget}`.default`). */
	readonly budget?: Budget | BudgetName
	/** The one seed of every sampled part: the walks, the replica schedules, the orders, the store laws' histories (default 1). */
	readonly seed?: number
	/** Overrides of the budget's exhaustive search. */
	readonly search?: Partial<SearchBudget>
	/** Overrides of the budget's replicas, and how they reach each other. */
	readonly replicas?: Partial<ReplicasBudget> & {
		/**
		 * How the replicas reach each other (`Replicas.ReplicasOptions.transport`):
		 * `"merge"` (the default) or a transport such as `SyncReplicas.transport()`
		 * of `@causalog/testing/sync`, each replica a device of one hub.
		 */
		readonly transport?: "merge" | Replicas.Transport
	}
	/** Overrides of the budget's walks. */
	readonly walks?: Partial<WalksBudget>
	/** Overrides of the budget's histories and orders for order-independence. */
	readonly orders?: Partial<OrdersBudget>
	/** Overrides of the budget's store-law histories. */
	readonly storeLaws?: Partial<StoreLawsBudget>
	/** Per query name: its parameters and footprint for order-independence. */
	readonly queries?: Readonly<Record<string, QueryOptions>>
	/** The stores the store laws run on (default `[Memory.layerTest]`). */
	readonly stores?: ReadonlyArray<StoreLayer<R> | Store<R>>
	/** What may be left unfinished and still pass: `truncated`, a search the budget cut short. */
	readonly allow?: { readonly truncated?: boolean }
	/** The model's rule lock file (`Lock.check`): its path, or its path and the environment to read. */
	readonly lock?: string | Lock.Options
	/**
	 * Expectations pinned: the queries that must be order-independent by
	 * construction, and the always or stable rules that must hold under merge.
	 * A name that does not get there (or is not in the model) fails the run.
	 */
	readonly require?: {
		readonly byConstruction?: ReadonlyArray<string>
		readonly underMerge?: ReadonlyArray<string>
	}
}

/**
 * The options of {@link stores}: the budget and seed, and the store-law histories overridden at the top level.
 *
 * @since 0.1.0
 * @public
 */
export interface StoresOptions extends Partial<StoreLawsBudget> {
	readonly budget?: Budget | BudgetName
	readonly seed?: number
}

// ============================================================================
// Results
// ============================================================================

/**
 * A broken rule's counterexample, shrunk, as a story and as a DAG.
 *
 * @since 0.1.0
 * @public
 */
export interface Counterexample {
	readonly section: "Checked" | "Sampled"
	readonly rule: string
	/** The shrunk counterexample. */
	readonly counterexample: Rules.Counterexample
	/** Commands in the history before shrinking. */
	readonly from: number
	/** The story's source text (`Story.render`): pasted into a test, it fails the same way. */
	readonly story: string
	/** The counterexample's DAG as a Mermaid flowchart (`Story.mermaid`). */
	readonly mermaid: string
}

/**
 * What every check returns: the report as data, text and summary, and its broken rules' counterexamples.
 *
 * @since 0.1.0
 * @public
 */
export interface CheckReport {
	readonly report: Report.Report
	readonly text: string
	readonly summary: Report.Summary
	/** Every broken rule's counterexample, shrunk, with its story, in report order. */
	readonly counterexamples: ReadonlyArray<Counterexample>
}

/**
 * What {@link rules} returns: the report, and the rules' results over the search and over the walks.
 *
 * @since 0.1.0
 * @public
 */
export interface RulesReport extends CheckReport {
	readonly rules: Rules.RulesReport
	readonly walks: Rules.RulesReport
}

/**
 * What {@link underMerge} returns: the report, the replicas' report and the rule lock's check.
 *
 * @since 0.1.0
 * @public
 */
export interface UnderMergeReport extends CheckReport {
	readonly merge: Replicas.MergeReport | undefined
	/** The rule lock's check (with `lock`): the lock now, the lock checked against and its hash, the gate's input. */
	readonly lock: Lock.Outcome | undefined
}

/**
 * What {@link orderIndependent} returns: the report, and each query checked over generated histories.
 *
 * @since 0.1.0
 * @public
 */
export interface OrderIndependentReport extends CheckReport {
	readonly queries: ReadonlyArray<OrderIndependence.QueryLawReport>
}

/**
 * What {@link model} returns: the report, and what each check returned.
 *
 * @since 0.1.0
 * @public
 */
export interface ModelReport extends RulesReport, UnderMergeReport, OrderIndependentReport {}

/**
 * A check found a line that fails: the report says which.
 *
 * @since 0.1.0
 * @public
 */
export class ModelUnverified<R extends CheckReport = CheckReport> extends Data.TaggedError("ModelUnverified")<{
	readonly model: string
	readonly report: R
}> {
	override get message(): string {
		return this.report.text
	}
}

/**
 * The summary as JSON-ready data, encoded by its schema.
 *
 * **Example** (Writing the summary as JSON)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Verify } from "@causalog/testing"
 * import { Library, verifyOptions } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const { summary } = yield* Verify.model(Library, verifyOptions)
 *   console.log(JSON.stringify(Verify.encodeSummary(summary)))
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const encodeSummary = Schema.encodeSync(Report.Summary)

// ============================================================================
// Helpers
// ============================================================================

const show = (value: unknown): string => JSON.stringify(value) ?? String(value)

const showHistory = (history: ReadonlyArray<Explore.Step>): string =>
	history.length === 0 ? "the setup alone" : history.map(Explore.formatStep).join(" → ")

const plural = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`

/** A broken always or stable rule's counterexample, as the lines under it. */
const counterexampleLines = (example: Rules.Counterexample): ReadonlyArray<string> =>
	example._tag === "Always"
		? [`at ${show(example.params)}: ${show(example.answer)}`]
		: [
				`at ${show(example.params)}`,
				`before  sources ${show(example.before.sources)}: ${show(example.before.answer)}`,
				`after   sources ${show(example.after.sources)}: ${show(example.after.answer)}`,
			]

/**
 * Each broken always or stable rule's counterexample of a rules report,
 * shrunk and written as a story.
 */
const counterexamplesOf = (
	model: Model.Model,
	report: Rules.RulesReport,
	section: Counterexample["section"],
	settings: Settings
): Effect.Effect<ReadonlyArray<Counterexample>> =>
	Effect.forEach(
		report.results.flatMap((result) => (result.verdict._tag === "Broken" ? [{ rule: result.rule, example: result.verdict.counterexample }] : [])),
		({ rule, example }) =>
			Effect.gen(function* () {
				const common = {
					...(settings.setup === undefined ? {} : { setup: settings.setup }),
					...(settings.reactions === undefined ? {} : { reactions: settings.reactions }),
					downSets: settings.search.downSets,
				}
				const shrunk = yield* Shrink.counterexample(model, rule, example, {
					...common,
					...(settings.inputs === undefined ? {} : { inputs: settings.inputs }),
				})
				const story = yield* Story.fromCounterexample(model, shrunk.counterexample.history, common)
				return {
					section,
					rule,
					counterexample: shrunk.counterexample,
					from: shrunk.from,
					story: story.text,
					mermaid: story.mermaid,
				} satisfies Counterexample
			})
	)

/** The always and stable rules' lines of a rules report, a broken one with its shrunk counterexample and story. */
const ruleLines = (report: Rules.RulesReport, where: string, examples: ReadonlyArray<Counterexample>): ReadonlyArray<Report.Line> =>
	report.results.flatMap((result): ReadonlyArray<Report.Line> => {
		const { verdict } = result
		if (result.kind === "sometimes") return []
		const shrunk = examples.find((example) => example.rule === result.rule)
		if (verdict._tag === "Broken") {
			const example = shrunk?.counterexample ?? verdict.counterexample
			const length = example.history.length
			return [
				Report.line("✗", result.rule, `${result.kind}: broken by ${showHistory(example.history)}`, {
					more: [
						...counterexampleLines(example),
						...(shrunk !== undefined && shrunk.from > length
							? [`shrunk from ${plural(shrunk.from, "command")} to ${plural(length, "command")}`]
							: []),
						...(shrunk === undefined ? [] : ["story:", ...shrunk.story.split("\n").map((l) => `  ${l.replaceAll("\t", "  ")}`)]),
					],
				}),
			]
		}
		return [
			Report.line(
				"✓",
				result.rule,
				`${result.kind}: ${where} (${plural(result.checks, "check")}, ${result.distinct} distinct ${result.kind === "stable" ? "down-set pairs" : "answers"})`
			),
		]
	})

/** Every query the model exposes or a rule reads, once, by name. */
const queriesOf = (model: Model.Model): ReadonlyArray<Query<string, unknown, unknown>> => {
	const byName = new Map<string, Query<string, unknown, unknown>>()
	for (const query of model.queries as ReadonlyArray<Query<string, unknown, unknown>>) byName.set(query.name, query)
	for (const rule of model.rules) if (!byName.has(rule.over.name)) byName.set(rule.over.name, rule.over)
	return [...byName.values()]
}

const paramFields = (query: Query<string, unknown, unknown>): ReadonlyArray<string> =>
	Object.keys((query.params as { readonly fields?: Record<string, unknown> }).fields ?? {})

/** The parameters a query is checked at: given, from a rule's `forEach`, `{}` when it takes none, or none found. */
const paramsOf = (
	query: Query<string, unknown, unknown>,
	rules: ReadonlyArray<AnyRule>,
	given: QueryOptions | undefined
): { readonly params: (history: OrderIndependence.GeneratedHistory) => ReadonlyArray<unknown>; readonly from: string } | undefined => {
	if (given?.params !== undefined) return { params: given.params, from: "the given parameters" }
	if (paramFields(query).length === 0) return { params: () => [{}], from: "no parameters" }
	const rule = rules.find((r) => r.over.name === query.name && r.forEach !== undefined)
	if (rule === undefined) return undefined
	const tag = rule.forEach!
	return {
		params: ({ plan, ids }) => plan.events.flatMap((event, i) => (event.tag === tag ? [paramsFor(rule, ids[i])] : [])),
		from: `each ${tag}, as ${rule.name} reads it`,
	}
}

// ============================================================================
// Settings: the options with the budget, its overrides and the seed resolved
// ============================================================================

interface Settings {
	readonly budgetName: string
	readonly seed: number
	/** The budget groups an option overrode, for the replay line. */
	readonly overridden: ReadonlyArray<string>
	readonly search: SearchBudget
	readonly replicas: ReplicasBudget
	readonly walks: WalksBudget
	readonly orders: OrdersBudget
	readonly storeLaws: StoreLawsBudget
	readonly transport: "merge" | Replicas.Transport | undefined
	readonly setup: Effect.Effect<unknown, unknown, EventStore> | undefined
	readonly footprintSetup: Effect.Effect<unknown, unknown, EventStore> | undefined
	readonly inputs: ModelOptions["inputs"]
	readonly reactions: ModelOptions["reactions"]
	readonly queries: ModelOptions["queries"]
	readonly allowTruncated: boolean
	readonly lock: ModelOptions["lock"]
	readonly require: ModelOptions["require"]
}

/** `base`, with each of its keys that `override` sets (other keys of `override`, such as a seed, are ignored). */
const overlay = <A extends object>(base: A, override: object | undefined): { readonly value: A; readonly changed: boolean } => {
	let changed = false
	const value = { ...base } as Record<string, unknown>
	if (override !== undefined)
		for (const key of Object.keys(base)) {
			const given = (override as Record<string, unknown>)[key]
			if (given !== undefined) {
				value[key] = given
				changed = true
			}
		}
	return { value: value as A, changed }
}

const budgetOf = (given: Budget | BudgetName | undefined): Budget =>
	given === undefined ? budget.default : typeof given === "string" ? budget[given] : given

const settingsOf = (
	options: ModelOptions<unknown>,
	setups: Pick<Settings, "setup" | "footprintSetup">,
	storeLawsOverride: object | undefined = options.storeLaws
): Settings => {
	const base = budgetOf(options.budget)
	const search = overlay(base.search, options.search)
	const replicas = overlay(base.replicas, options.replicas)
	const walks = overlay(base.walks, options.walks)
	const orders = overlay(base.orders, options.orders)
	const storeLaws = overlay(base.storeLaws, storeLawsOverride)
	const groups = { search, replicas, walks, orders, storeLaws }
	return {
		budgetName: base.name,
		seed: options.seed ?? 1,
		overridden: Object.entries(groups).flatMap(([name, group]) => (group.changed ? [name] : [])),
		search: search.value,
		replicas: replicas.value,
		walks: walks.value,
		orders: orders.value,
		storeLaws: storeLaws.value,
		transport: options.replicas?.transport,
		...setups,
		inputs: options.inputs,
		reactions: options.reactions,
		queries: options.queries,
		allowTruncated: options.allow?.truncated === true,
		lock: options.lock,
		require: options.require,
	}
}

/** Runs `run` with the options' setups bound to the actor, and the actor provided. */
const asActor = <A, E, R>(
	options: ModelOptions<unknown>,
	run: (setups: Pick<Settings, "setup" | "footprintSetup">) => Effect.Effect<A, E, R>
): Effect.Effect<A, E, Exclude<R, Actor.Actor>> =>
	Effect.flatMap(Effect.serviceOption(Actor.Host.Any), (provided) => {
		const provide = Actor.provide(options.actor ?? Option.getOrElse(provided, () => Actor.system("causalog/verify")))
		return run({
			setup: options.setup === undefined ? undefined : provide(options.setup),
			footprintSetup: options.footprintSetup === undefined ? undefined : provide(options.footprintSetup),
		}).pipe(provide)
	}) as never

// ============================================================================
// The checks' parts of the report
// ============================================================================

type Sections = Record<Report.SectionName, Array<Report.Line>>

const emptySections = (): Sections => ({
	"By construction": [],
	Checked: [],
	"Under merge": [],
	Reached: [],
	Sampled: [],
	"Left out": [],
	Assumed: [],
	"Not done": [],
})

/** What one check adds to the report. */
interface Part {
	readonly sections: Sections
	readonly scopes: Partial<Record<Report.SectionName, string>>
	readonly coverage: Partial<Report.Coverage>
	readonly counterexamples: ReadonlyArray<Counterexample>
}

const rulesPart = (model: Model.Model, settings: Settings) =>
	Effect.gen(function* () {
		const { depth, staleness } = settings.search
		const setup = settings.setup === undefined ? {} : { setup: settings.setup }
		const common = {
			...setup,
			...(settings.inputs === undefined ? {} : { inputs: settings.inputs }),
			...(settings.reactions === undefined ? {} : { reactions: settings.reactions }),
		}
		const footprintSetup = settings.footprintSetup === undefined ? {} : { footprintSetup: settings.footprintSetup }
		const ruleModel: Rules.RuleModel = { events: model.events, commands: model.commands, rules: model.rules }
		const sections = emptySections()
		const scopes: Partial<Record<Report.SectionName, string>> = {}

		// The rules over every explored history.
		const rules = yield* Rules.evaluate(ruleModel, {
			...common,
			depth,
			staleness,
			budget: settings.search.maxSequences,
			downSets: settings.search.downSets,
			probes: settings.search.probes,
			...footprintSetup,
			lint: "warn",
		})
		const exploration = rules.exploration
		scopes.Checked =
			`every history of up to ${plural(depth, "command")} from the setup, each snapshot up to ${plural(staleness, "command")} stale ` +
			`(${plural(exploration.sequences.length, "sequence")}, ${plural(exploration.states, "distinct state")})`
		const checkedExamples = yield* counterexamplesOf(model, rules, "Checked", settings)
		sections.Checked.push(...ruleLines(rules, "on one store", checkedExamples))
		for (const finding of rules.lint) {
			if (finding.probed)
				sections.Checked.push(
					Report.line("✗", finding.rule, `can be broken by ${finding.command}, which pins no filter over its sources`, {
						more: [Rules.describeUnpinned(finding)],
					})
				)
			else
				sections["Not done"].push(
					Report.line("✗", `lint of ${finding.command}`, `no probe reached its captureContext: give a footprintSetup with events its inputs name`)
				)
		}
		if (exploration.truncated) {
			sections["Not done"].push(
				Report.line(
					settings.allowTruncated ? "⚠" : "✗",
					"exhaustive search",
					`stopped at the budget after ${plural(exploration.sequences.length, "sequence")}${settings.allowTruncated ? " (allowed: truncated)" : ""}`,
					{ fails: !settings.allowTruncated }
				)
			)
		}
		for (const name of rules.skipped)
			sections["Left out"].push(Report.line("-", `command ${name}`, "emits nothing a rule, or a command a rule depends on, reads"))

		for (const result of rules.results) {
			if (result.kind !== "sometimes") continue
			const { verdict } = result
			if (verdict._tag === "Reached")
				sections.Reached.push(
					Report.line("✓", result.rule, showHistory(verdict.history), { more: [`at ${show(verdict.params)}: ${show(verdict.answer)}`] })
				)
			else if (verdict._tag === "Unreachable")
				sections.Reached.push(Report.line("✗", result.rule, "unreachable in every explored history"))
			else if (verdict._tag === "NotReached")
				sections.Reached.push(Report.line("✗", result.rule, "not reached (the search was cut short)"))
		}
		for (const command of exploration.outcomes) {
			const rows = [
				...command.events.map((event) => ({ label: `emits ${event.name}`, shortest: event.shortest })),
				...command.refusals.map((refusal) => ({ label: `refuses ${refusal.name}`, shortest: refusal.shortest })),
			]
			const reached = rows.filter((row) => row.shortest !== undefined).length
			sections.Reached.push(
				Report.line(reached === rows.length ? "✓" : "⚠", command.command, `${reached} of ${rows.length} declared outcomes reached`, {
					fails: false,
					more: rows.map(
						(row) =>
							`${row.label}: ${row.shortest === undefined ? (exploration.truncated ? "not reached" : "unreachable") : showHistory(row.shortest)}`
					),
				})
			)
		}

		// The walks.
		const { count, length } = settings.walks
		const walked = yield* Explore.walk(model, {
			...common,
			seed: settings.seed,
			walks: count,
			depth: length,
			staleness,
			commands: Object.keys(model.commands).filter((name) => !rules.skipped.includes(name)),
		})
		const walks = yield* Rules.evaluate(ruleModel, {
			...common,
			exploration: walked,
			downSets: settings.search.downSets,
			probes: settings.search.probes,
			...footprintSetup,
			lint: "warn",
		})
		scopes.Sampled =
			`${plural(count, "walk")} of up to ${plural(length, "command")}, each snapshot up to ` +
			`${plural(staleness, "command")} stale (seed ${settings.seed}; ${plural(walked.sequences.length, "sequence")})`
		const sampledExamples = yield* counterexamplesOf(model, walks, "Sampled", settings)
		sections.Sampled.push(...ruleLines(walks, "in every walk", sampledExamples))

		sections.Assumed.push(
			Report.line("-", "payload values are sampled from their schemas, not solved for: a boundary no sample hits is not tried"),
			Report.line("-", "an event-id input ranges over the ids its snapshot holds; other fields over the given values and seeds"),
			Report.line("-", "a command's time is fixed per command; clock skew between replicas is not explored"),
			Report.line("-", "skipping and the unpinned-filter lint read tag-level footprints, probed over the setup")
		)

		const part: Part = {
			sections,
			scopes,
			coverage: {
				sequences: exploration.sequences.length,
				states: exploration.states,
				truncated: exploration.truncated,
				walked: walked.sequences.length,
			},
			counterexamples: [...checkedExamples, ...sampledExamples],
		}
		return { part, rules, walks }
	})

const ordersPart = (model: Model.Model, settings: Settings) =>
	Effect.gen(function* () {
		const sections = emptySections()
		const queries: Array<OrderIndependence.QueryLawReport> = []
		const readByRule = new Set(model.rules.map((rule) => rule.over.name))
		const { histories, maxEvents, exhaustiveUpTo, samples } = settings.orders
		let orderChecks = 0
		let truncated = false
		for (const query of queriesOf(model)) {
			const kind = query.fold.kind as FoldKind
			if (OrderIndependence.byConstruction.has(kind)) {
				sections["By construction"].push(Report.line("✓", query.name, `order-independent: a ${kind} fold`))
			} else {
				const given = settings.queries?.[query.name]
				const params = paramsOf(query, model.rules, given)
				if (params === undefined) {
					sections["Not done"].push(
						Report.line("✗", `query ${query.name}`, `order-independence: no parameters to check it at (give queries.${query.name}.params)`)
					)
				} else {
					const outcome = yield* Effect.result(
						OrderIndependence.orderIndependent(query as never, {
							registry: model.events,
							params: params.params as never,
							histories,
							history: { maxEvents },
							exhaustiveUpTo,
							samples,
							seed: settings.seed,
							...(given?.footprint === undefined ? {} : { footprint: given.footprint as never }),
						})
					)
					if (outcome._tag === "Failure")
						sections.Checked.push(Report.line("✗", query.name, "order-dependent", { more: outcome.failure.message.split("\n") }))
					else {
						const report = outcome.success
						queries.push(report)
						orderChecks += report.checks.length
						const cut = report.checks.filter((stats) => stats.truncated).length
						sections.Checked.push(
							Report.line("✓", query.name, `order-independent at ${params.from}: ${OrderIndependence.summarise(report.checks)}`)
						)
						if (cut > 0) {
							truncated = true
							sections["Not done"].push(
								Report.line(
									settings.allowTruncated ? "⚠" : "✗",
									`query ${query.name}`,
									`order-independence: ${plural(cut, "check")} cut short at maxRuns${settings.allowTruncated ? " (allowed: truncated)" : ""}`,
									{ fails: !settings.allowTruncated }
								)
							)
						}
						if (given?.footprint !== undefined)
							sections.Assumed.push(Report.line("-", `${query.name}'s footprint`, "events with disjoint footprints reorder freely in its fold"))
					}
				}
			}
			if (!readByRule.has(query.name))
				sections["Left out"].push(Report.line("-", `query ${query.name}`, "no rule reads it (its order-independence is checked)"))
		}
		for (const name of settings.require?.byConstruction ?? []) {
			const query = queriesOf(model).find((q) => q.name === name)
			if (query === undefined) sections["By construction"].push(Report.line("✗", name, "required by construction: no such query in the model"))
			else if (!OrderIndependence.byConstruction.has(query.fold.kind as FoldKind))
				sections["By construction"].push(
					Report.line("✗", name, `required by construction: a ${query.fold.kind} fold is only checked, not order-independent by construction`)
				)
		}
		const part: Part = { sections, scopes: {}, coverage: { orderChecks, truncated }, counterexamples: [] }
		return { part, queries }
	})

const storeNameOf = (store: StoreLayer<any> | Store<any>, index: number): string =>
	typeof store === "function" ? (store.storeName ?? `store ${index + 1}`) : store.name

const layerOf = <R>(store: StoreLayer<R> | Store<R>): StoreLaws.StoreLayer<R> => (typeof store === "function" ? store : store.layer)

/** The store laws on one store over generated histories: the first violation, or the tally. */
const storeLaws = <R>(registry: Model.Model["events"], layer: StoreLaws.StoreLayer<R>, settings: Settings) =>
	Effect.gen(function* () {
		const seed = settings.seed
		const plans = fc.sample(History.accepted(registry, { maxEvents: settings.storeLaws.maxEvents }).arbitrary, {
			numRuns: settings.storeLaws.histories,
			seed,
		})
		const tally = StoreLaws.emptyTally()
		const choose: Orders.ChooseOptions = { exhaustiveUpTo: 6, samples: 20, seed }
		for (const [h, plan] of plans.entries()) {
			yield* StoreLaws.idempotence(registry, layer, plan)
			const coverage = yield* StoreLaws.order(registry, layer, plan, choose)
			const tried = yield* StoreLaws.missingParent(registry, layer, plan, { seed: seed + h })
			const filters = yield* StoreLaws.filters(registry, layer, plan, "algebra", { seed: seed + h })
			yield* StoreLaws.filters(registry, layer, plan, "agreement", { seed: seed + h })
			yield* StoreLaws.filters(registry, layer, plan, "conformance", { seed: seed + h })
			yield* StoreLaws.convergence(registry, layer, plan, { seed: seed + h })
			const positions = yield* StoreLaws.positions(registry, layer, plan, { seed: seed + h })
			StoreLaws.record(tally, plan, coverage, tried, { filters, converged: true, positions })
		}
		return { tally, choose }
	})

const storesPart = <R>(model: Model.Model, stores: ReadonlyArray<StoreLayer<R> | Store<R>>, settings: Settings) =>
	Effect.gen(function* () {
		const sections = emptySections()
		let storeHistories = 0
		for (const [i, store] of stores.entries()) {
			const name = storeNameOf(store, i)
			const outcome = yield* Effect.result(storeLaws(model.events, layerOf(store), settings))
			if (outcome._tag === "Failure") {
				const violation = outcome.failure
				sections.Checked.push(Report.line("✗", name, `store law ${violation.law} violated`, { more: violation.message.split("\n") }))
			} else {
				const { tally, choose } = outcome.success
				storeHistories += tally.histories
				const lines = StoreLaws.describeTally(name, tally, choose).split("\n")
				sections.Checked.push(
					Report.line(
						"✓",
						name,
						`idempotence, order, missing parent, filters, convergence, positions on ${plural(tally.histories, "generated history", "generated histories")} (${plural(tally.events, "event")})`,
						{ more: lines.slice(1).map((l) => l.trim()) }
					)
				)
			}
		}
		sections["By construction"].push(
			Report.line("✓", "event sets converge", "ids are content hashes; append is idempotent (checked on each store below)")
		)
		sections["Left out"].push(Report.line("-", "registry evolution", "needs two registry revisions (StoreLaws.evolution)"))
		sections.Assumed.push(Report.line("-", "the store laws run on generated histories of the registry, not only those the commands reach"))
		const part: Part = { sections, scopes: {}, coverage: { storeHistories }, counterexamples: [] }
		return { part, names: stores.map(storeNameOf) }
	})

const mergePart = (model: Model.Model, settings: Settings) =>
	Effect.gen(function* () {
		const sections = emptySections()
		const scopes: Partial<Record<Report.SectionName, string>> = {}
		const ruleModel: Rules.RuleModel = { events: model.events, commands: model.commands, rules: model.rules }
		let merge: Replicas.MergeReport | undefined
		if (model.rules.some((rule) => rule.kind !== "sometimes")) {
			const replicas = settings.replicas
			const outcome = yield* Effect.result(
				Replicas.classify(ruleModel, {
					...(settings.setup === undefined ? {} : { setup: settings.setup }),
					...(settings.inputs === undefined ? {} : { inputs: settings.inputs }),
					replicas: replicas.count,
					branch: replicas.branch,
					budget: replicas.maxBranches,
					schedules: replicas.schedules,
					steps: replicas.steps,
					seed: settings.seed,
					...(settings.transport === undefined ? {} : { transport: settings.transport }),
					downSets: settings.search.downSets,
				})
			)
			if (outcome._tag === "Failure")
				sections["Under merge"].push(Report.line("✗", "replicas", "did not converge", { more: outcome.failure.message.split("\n") }))
			else {
				merge = outcome.success
				const [header, ...rest] = merge.text.split("\n")
				scopes["Under merge"] = header!.replace(/^Under merge: /, "")
				// Each rule's line of the under-merge text starts with `  ✓` or `  ✗`; what follows it, indented, is its counterexample.
				const groups: Array<Array<string>> = []
				for (const text of rest) {
					if (/^ {2}[✓✗] /.test(text)) groups.push([])
					else if (groups.length > 0) groups.at(-1)!.push(text.replace(/^ {6}/, ""))
				}
				for (const [i, result] of merge.results.entries()) {
					const declared = result.declared === undefined ? "" : ` (underMerge: ${result.declared})`
					const holds = result.classification === "holds"
					sections["Under merge"].push(
						Report.line(holds ? "✓" : "✗", result.rule, `${result.kind}${declared}: ${holds ? "holds under merge" : "needs coordination"}`, {
							fails: result.contradiction !== undefined,
							more: groups[i] ?? [],
						})
					)
				}
			}
		}

		if ((settings.reactions ?? []).length > 0)
			sections["Left out"].push(
				Report.line("-", "reactions under merge", "the replicas run commands only; the rules on one store run the reactions")
			)

		for (const name of settings.require?.underMerge ?? []) {
			const rule = model.rules.find((r) => r.name === name)
			const result = merge?.results.find((r) => r.rule === name)
			if (rule === undefined) sections["Under merge"].push(Report.line("✗", name, "required under merge: no such rule in the model"))
			else if (rule.kind === "sometimes")
				sections["Under merge"].push(Report.line("✗", name, "required under merge: a sometimes rule is not checked under merge"))
			else if (result === undefined)
				sections["Under merge"].push(Report.line("✗", name, "required under merge: the replicas did not classify it"))
			else if (result.classification !== "holds")
				sections["Under merge"].push(Report.line("✗", name, "required under merge, but needs coordination"))
		}

		// The rule lock: it records each rule's merge class, so it is checked after the run under merge.
		let lock: Lock.Outcome | undefined
		if (settings.lock !== undefined) {
			lock = yield* Lock.check(model, merge, typeof settings.lock === "string" ? { path: settings.lock } : settings.lock)
			sections.Checked.push(...lock.lines)
		}

		const part: Part = {
			sections,
			scopes,
			coverage: { mergedPairs: merge?.pairs ?? 0, schedules: merge?.schedules ?? 0 },
			counterexamples: [],
		}
		return { part, merge, lock }
	})

// ============================================================================
// The report of one or more parts
// ============================================================================


/** The model's `Model.make` warnings, one line each, in `Model.make`'s order. */
const warningLines = (model: Model.Model): ReadonlyArray<string> =>
	model.warnings.map((warning) => `⚠ ${warning.query}: ${warning._tag}: ${warning.message.replaceAll("\n", " ")}`)

/** The parts' sections joined in order (no two parts write the same line), the report rendered, and the run failed when a line fails. */
const finish = <A extends CheckReport>(
	model: Model.Model,
	check: string | undefined,
	parts: ReadonlyArray<Part>,
	settings: Settings,
	storeNames: ReadonlyArray<string> | undefined,
	extra: Omit<A, keyof CheckReport>
): Effect.Effect<A, ModelUnverified<A>> => {
	const sections = Report.SECTIONS.map((name): Report.Section => {
		const lines = parts.flatMap((part) => part.sections[name])
		const scope = parts.map((part) => part.scopes[name]).find((s) => s !== undefined)
		return { name, scope, lines }
	})
	const sum = (key: Exclude<keyof Report.Coverage, "truncated">): number =>
		parts.reduce((total, part) => total + (part.coverage[key] ?? 0), 0)
	const coverage: Report.Coverage = {
		sequences: sum("sequences"),
		states: sum("states"),
		truncated: parts.some((part) => part.coverage.truncated === true),
		walked: sum("walked"),
		mergedPairs: sum("mergedPairs"),
		schedules: sum("schedules"),
		orderChecks: sum("orderChecks"),
		storeHistories: sum("storeHistories"),
	}
	const passed = sections.every((section) => section.lines.every((l) => !l.fails))
	const overridden = settings.overridden.length === 0 ? "" : `, with ${settings.overridden.join(", ")} overridden`
	const report: Report.Report = {
		model: model.name,
		warnings: warningLines(model),
		header:
			`${model.name}: ${plural(Object.keys(model.commands).length, "command")}, ` +
			`${plural(model.queries.length, "query", "queries")}, ${plural(model.rules.length, "rule")}` +
			(storeNames === undefined ? "" : `; stores ${storeNames.join(", ")}`) +
			(check === undefined ? "" : ` (Verify.${check})`),
		sections,
		coverage,
		passed,
		replay: passed ? undefined : `replay: seed ${settings.seed}, budget ${settings.budgetName}${overridden}`,
	}
	const result = {
		...extra,
		report,
		text: Report.render(report),
		summary: Report.summarise(report),
		counterexamples: parts.flatMap((part) => part.counterexamples),
	} as unknown as A
	return passed ? Effect.succeed(result) : Effect.fail(new ModelUnverified<A>({ model: model.name, report: result }))
}

const defaultStores: ReadonlyArray<StoreLayer> = [Memory.layerTest]

// ============================================================================
// The checks
// ============================================================================

/**
 * The rules on one store, then the seeded walks: *Checked* (always and stable rules, the unpinned-filter
 * lint), *Reached* (sometimes rules, each command's declared outcomes), *Sampled* (the walks).
 *
 * **Example** (Checking the rules alone)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Verify } from "@causalog/testing"
 * import { Library, setup } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const checked = yield* Verify.rules(Library, { setup, budget: "small", seed: 1 })
 *   console.log(checked.text)
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const rules = (model: Model.Model, options: ModelOptions<unknown> = {}): Effect.Effect<RulesReport, ModelUnverified<RulesReport>> =>
	asActor(options, (setups) =>
		Effect.gen(function* () {
			const settings = settingsOf(options, setups)
			const { part, rules, walks } = yield* rulesPart(model, settings)
			return yield* finish<RulesReport>(model, "rules", [part], settings, undefined, { rules, walks })
		})
	).pipe(Effect.withSpan("Verify.rules", { attributes: { "model.name": model.name } }))

/**
 * Each always and stable rule after replicas merge (*Under merge*), and the rule lock (with `lock`).
 *
 * **Example** (Which rules hold after replicas merge)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Verify } from "@causalog/testing"
 * import { Library, verifyOptions } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const { merge } = yield* Verify.underMerge(Library, verifyOptions)
 *   for (const result of merge?.results ?? []) console.log(result.rule, result.classification)
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const underMerge = (
	model: Model.Model,
	options: ModelOptions<unknown> = {}
): Effect.Effect<UnderMergeReport, ModelUnverified<UnderMergeReport>> =>
	asActor(options, (setups) =>
		Effect.gen(function* () {
			const settings = settingsOf(options, setups)
			const { part, merge, lock } = yield* mergePart(model, settings)
			return yield* finish<UnderMergeReport>(model, "underMerge", [part], settings, undefined, { merge, lock })
		})
	).pipe(Effect.withSpan("Verify.underMerge", { attributes: { "model.name": model.name } }))

/**
 * The order-independence of every query of the model and every rule's query: *By construction* for an
 * `exists`, `count` or `list` fold, *Checked* over generated histories for any other.
 *
 * **Example** (Checking that no query depends on arrival order)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Verify } from "@causalog/testing"
 * import { Library } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const checked = yield* Verify.orderIndependent(Library, { seed: 1 })
 *   console.log(checked.text)
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const orderIndependent = (
	model: Model.Model,
	options: ModelOptions<unknown> = {}
): Effect.Effect<OrderIndependentReport, ModelUnverified<OrderIndependentReport>> =>
	Effect.gen(function* () {
		const settings = settingsOf(options, { setup: undefined, footprintSetup: undefined })
		const { part, queries } = yield* ordersPart(model, settings)
		return yield* finish<OrderIndependentReport>(model, "orderIndependent", [part], settings, undefined, { queries })
	}).pipe(Effect.withSpan("Verify.orderIndependent", { attributes: { "model.name": model.name } }))

/**
 * The store laws on each of `stores` (a store package's `layerTest`, or `{ name, layer }`), over generated
 * histories of the model's registry: one *Checked* line per store. `options` takes the budget and seed, and
 * the store-law histories at its top level (`{ histories: 4, maxEvents: 6 }`).
 *
 * **Example** (Running the store laws over the model's events)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Memory } from "causalog/memory"
 * import { Verify } from "@causalog/testing"
 * import { Library } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const checked = yield* Verify.stores(Library, [Memory.layerTest], { histories: 4, maxEvents: 6, seed: 1 })
 *   console.log(checked.text)
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const stores = <R = never>(
	model: Model.Model,
	stores: ReadonlyArray<StoreLayer<R> | Store<R>>,
	options: StoresOptions = {}
): Effect.Effect<CheckReport, ModelUnverified, R> =>
	Effect.gen(function* () {
		const { histories, maxEvents } = options
		const settings = settingsOf(
			{ ...(options.budget === undefined ? {} : { budget: options.budget }), ...(options.seed === undefined ? {} : { seed: options.seed }) },
			{ setup: undefined, footprintSetup: undefined },
			{ histories, maxEvents }
		)
		const { part, names } = yield* storesPart(model, stores, settings)
		return yield* finish<CheckReport>(model, "stores", [part], settings, names, {})
	}).pipe(Effect.withSpan("Verify.stores", { attributes: { "model.name": model.name } }))

/**
 * Verifies `model`: the sum of {@link rules}, {@link orderIndependent}, {@link stores} (on `options.stores`,
 * the memory store by default) and {@link underMerge}, in one report. Succeeds with the report when every
 * line passes; fails with {@link ModelUnverified}, carrying the same report, otherwise.
 *
 * **Example** (Verifying the guide's model)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Verify } from "@causalog/testing"
 * import { Library, setup } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const verified = yield* Verify.model(Library, { setup, budget: "small", seed: 1 })
 *   console.log(verified.text)
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export function model<R = never>(
	model: Model.Model,
	options: ModelOptions<R>
): Effect.Effect<ModelReport, ModelUnverified<ModelReport>, R>
// Last, so `Parameters<typeof Verify.model>` reads the options of stores that need nothing.
export function model(model: Model.Model, options?: ModelOptions): Effect.Effect<ModelReport, ModelUnverified<ModelReport>>
export function model<R>(model: Model.Model, options: ModelOptions<R> = {}): Effect.Effect<ModelReport, ModelUnverified<ModelReport>, R> {
	return asActor(options, (setups) =>
		Effect.gen(function* () {
			const settings = settingsOf(options, setups)
			const ruled = yield* rulesPart(model, settings)
			const ordered = yield* ordersPart(model, settings)
			const stored = yield* storesPart<R>(model, options.stores ?? defaultStores, settings)
			const merged = yield* mergePart(model, settings)
			return yield* finish<ModelReport>(model, undefined, [ruled.part, ordered.part, stored.part, merged.part], settings, stored.names, {
				rules: ruled.rules,
				walks: ruled.walks,
				queries: ordered.queries,
				merge: merged.merge,
				lock: merged.lock,
			})
		})
	).pipe(Effect.withSpan("Verify.model", { attributes: { "model.name": model.name } }))
}
