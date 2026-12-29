/**
 * Random, well-formed history *plans* from any registry — the input to every
 * law.
 *
 * A plan is a list of events, each naming its tag, its parents as indices of
 * earlier events in the plan, a payload seed and a logical time. It holds no
 * payloads and no ids: `History.realise` turns a plan into
 * `DraftEventChain`s, drawing payloads from `Arbitrary.schema` by the seeds.
 *
 * Every plan this module produces is well-formed against the registry:
 *
 * - each parent index points at an earlier event whose tag the backlink allows
 *   (any member of a union backlink);
 * - every required backlink is filled; an optional one may be absent;
 * - deprecated tags never appear;
 * - every path agreement (`{ pathA, pathB }` and
 *   `{ convergesTo, via }`) holds, or is skipped exactly as the store skips it
 *   (an optional backlink absent on the way, a `narrow` step meeting another
 *   variant, an empty `convergesTo` set).
 *
 * Rules are satisfied by construction, not by rejection: for each rule the
 * generator first chooses the meeting ancestor (or the way the rule is
 * skipped), then restricts the candidates of the two backlinks the rule's paths
 * start from to those that lead to it. Restrictions only narrow candidate
 * sets, so a later rule never undoes an earlier one.
 *
 * The arbitrary interprets raw random choices (plain numbers) into a plan, so
 * whatever fast-check shrinks them to still interprets to a well-formed plan.
 *
 * The registry is a plain value read at run time: its full type is not
 * threaded through the plan (the type cost of a registry-generic signature).
 *
 * @since 0.1.0
 * @experimental
 */
import { Arbitrary, DateTime, Effect, Option, Schema } from "effect"
import * as fc from "fast-check"

import { EventStore } from "causalog"
import { DraftEventChain } from "causalog/store"
import { backlinkTargets, isOptionalBacklink, isRequiredFromNow } from "causalog/store/authoring"
import { Memory } from "causalog/memory"
import { deprecationOf, isCanonicalValue } from "../internal/coreSource.js"
import type { PathAgreementViolated } from "causalog"
import type { Registry } from "causalog"
import type { PathAgreement, PathStep } from "causalog/store/authoring"


// ============================================================================
// Plan
// ============================================================================

/**
 * One planned event.
 *
 * @since 0.1.0
 * @experimental
 */
export interface PlannedEvent {
	readonly tag: string
	/**
	 * Present backlinks: key → index of an earlier event of this plan. An absent
	 * optional backlink has no entry.
	 */
	readonly parents: Readonly<Record<string, number>>
	/** The seed `realise` draws this event's payload from (`Arbitrary.schema`). */
	readonly payloadSeed: number
	/** Logical time: non-decreasing along the plan, so never before a parent's. */
	readonly time: number
}

/**
 * A history plan: events in a topological order (every parent comes first).
 *
 * @since 0.1.0
 * @experimental
 */
export interface HistoryPlan {
	readonly events: ReadonlyArray<PlannedEvent>
}

/**
 * Bounds of the generated plans.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ArbitraryOptions {
	/** The most events a plan holds (default 20). */
	readonly maxEvents?: number
	/**
	 * The most events of each root tag — a tag with no required backlink —
	 * a plan holds (default 3). Keeps plans from being all roots.
	 */
	readonly maxRootsPerTag?: number
	/**
	 * In `[0, 1]` (default 0.5): the chance that a backlink picks among earlier
	 * events that are already some event's parent, when there are such
	 * candidates. Higher values give more fan-in (shared ancestors, siblings).
	 */
	readonly sharing?: number
}

/**
 * The part of a registry the generator reads.
 *
 * @since 0.1.0
 * @experimental
 */
export type HistoryRegistry = Pick<Registry.Any, "events">

// ============================================================================
// Registry model
// ============================================================================

interface KeyModel {
	readonly key: string
	readonly targets: ReadonlyArray<string>
	readonly optional: boolean
	/**
	 * May the plan leave it absent while it has candidates? Not an optional key
	 * `addBacklink` added: those are filled whenever they can be.
	 */
	readonly mayBeAbsent: boolean
}

interface TagModel {
	readonly tag: string
	readonly keys: ReadonlyArray<KeyModel>
	readonly rules: ReadonlyArray<PathAgreement>
	readonly isRoot: boolean
}

const modelOf = (registry: HistoryRegistry): ReadonlyArray<TagModel> =>
	Object.entries(registry.events)
		.filter(([tag]) => Option.isNone(deprecationOf(registry as Registry.Any, tag)))
		.map(([tag, definition]) => {
			// A writer may omit an optional key, never a `"from-now"` one.
			const isWriteOptionalBacklink = (raw: unknown) => isOptionalBacklink(raw) && !isRequiredFromNow(raw)
			// A writer may omit an optional key `addBacklink` added, but readers
			// (and the path-agreement check) then derive it with `migrate`, which
			// the plan cannot run. Filling it keeps the plan's view the store's.
			const added = new Set((definition.backlinkMigrations ?? []).map((spec) => spec.key))
			const keys = Object.entries(definition.backlinks).map(
				([key, raw]): KeyModel => ({
					key,
					targets: backlinkTargets(raw),
					optional: isWriteOptionalBacklink(raw),
					mayBeAbsent: isWriteOptionalBacklink(raw) && !added.has(key),
				})
			)
			return {
				tag,
				keys,
				rules: definition.agree ?? [],
				isRoot: Object.values(definition.backlinks).every(isWriteOptionalBacklink),
			}
		})

// ============================================================================
// Interpretation of random choices
// ============================================================================

/** One step of raw randomness; it becomes at most one planned event. */
interface Step {
	readonly tag: number
	readonly choices: ReadonlyArray<number>
	readonly payloadSeed: number
	readonly tick: number
}

/** An optional backlink left absent. */
const ABSENT = -1
/** A rule side that does not resolve, so the rule is skipped. */
const SKIP = -1

interface Built extends PlannedEvent {
	/** This event and every ancestor, by index. */
	readonly closure: ReadonlySet<number>
}

const stepKey = (step: PathStep): string => (typeof step === "string" ? step : step.key)

/** Draws from the step's choices in order; 0 once they run out (what shrinking aims at). */
const chooser = (choices: ReadonlyArray<number>) => {
	let at = 0
	return (bound: number): number => {
		const raw = at < choices.length ? choices[at] : 0
		at++
		return bound <= 0 ? 0 : raw % bound
	}
}

type Choose = ReturnType<typeof chooser>

/**
 * The event a path reaches when its first step lands on `first`, or `SKIP`.
 * Later steps follow parents already in the plan.
 */
const walk = (events: ReadonlyArray<Built>, first: number, path: ReadonlyArray<PathStep>): number => {
	let at = SKIP
	for (const [i, step] of path.entries()) {
		const next = i === 0 ? first : events[at].parents[stepKey(step)]
		if (next === undefined || next === ABSENT) return SKIP
		if (typeof step !== "string" && events[next].tag !== step.narrow) return SKIP
		at = next
	}
	return at
}

/** The tokens one side of a rule yields for a candidate of its first key: meeting points, or `[SKIP]`. */
const sideTokens = (
	events: ReadonlyArray<Built>,
	rule: PathAgreement,
	side: 0 | 1
): ((candidate: number) => ReadonlyArray<number>) => {
	if ("convergesTo" in rule) {
		return (candidate) => {
			if (candidate === ABSENT) return [SKIP]
			const meets = [...events[candidate].closure].filter((i) => events[i].tag === rule.convergesTo)
			return meets.length === 0 ? [SKIP] : meets
		}
	}
	const path = side === 0 ? rule.pathA : rule.pathB
	return (candidate) => [candidate === ABSENT ? SKIP : walk(events, candidate, path)]
}

const ruleKeys = (rule: PathAgreement): readonly [string, string] =>
	"convergesTo" in rule ? rule.via : [stepKey(rule.pathA[0]), stepKey(rule.pathB[0])]

const satisfied = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): boolean =>
	a.includes(SKIP) || b.includes(SKIP) || a.some((token) => b.includes(token))

/**
 * Narrows the key domains so that every rule holds for any pick from them, or
 * returns `false` when a rule cannot hold.
 */
const applyRules = (
	events: ReadonlyArray<Built>,
	model: TagModel,
	domains: Map<string, ReadonlyArray<number>>,
	choose: Choose
): boolean => {
	for (const rule of model.rules) {
		const [keyA, keyB] = ruleKeys(rule)
		const domainA = domains.get(keyA)
		const domainB = domains.get(keyB)
		// A path from an undeclared key never resolves: the rule is skipped.
		if (domainA === undefined || domainB === undefined) continue
		const tokensA = sideTokens(events, rule, 0)
		const tokensB = sideTokens(events, rule, 1)

		if (keyA === keyB) {
			const kept = domainA.filter((c) => satisfied(tokensA(c), tokensB(c)))
			if (kept.length === 0) return false
			domains.set(keyA, kept)
			continue
		}

		// The meeting ancestor first: every point both sides can reach, then the
		// ways to skip the rule.
		const reachA = new Set(domainA.flatMap(tokensA))
		const reachB = new Set(domainB.flatMap(tokensB))
		type Choice = { readonly meet: number } | { readonly skip: "A" | "B" }
		const options: Array<Choice> = [...reachA]
			.filter((token) => token !== SKIP && reachB.has(token))
			.sort((x, y) => x - y)
			.map((meet) => ({ meet }))
		if (reachA.has(SKIP)) options.push({ skip: "A" })
		if (reachB.has(SKIP)) options.push({ skip: "B" })
		if (options.length === 0) return false

		const picked = options[choose(options.length)]
		if ("meet" in picked) {
			domains.set(keyA, domainA.filter((c) => tokensA(c).includes(picked.meet)))
			domains.set(keyB, domainB.filter((c) => tokensB(c).includes(picked.meet)))
		} else if (picked.skip === "A") {
			domains.set(keyA, domainA.filter((c) => tokensA(c).includes(SKIP)))
		} else {
			domains.set(keyB, domainB.filter((c) => tokensB(c).includes(SKIP)))
		}
	}
	return true
}

/** One candidate: among already-shared parents with probability `sharing`, else among all. */
const pick = (
	domain: ReadonlyArray<number>,
	shared: ReadonlySet<number>,
	sharing: number,
	choose: Choose
): number => {
	const sharedHere = domain.filter((c) => c !== ABSENT && shared.has(c))
	const useShared = sharedHere.length > 0 && choose(100) < Math.round(sharing * 100)
	const from = useShared ? sharedHere : domain
	return from[choose(from.length)]
}

/** The parents of an event of `model`'s tag, or `undefined` when the tag cannot be placed now. */
const planParents = (
	events: ReadonlyArray<Built>,
	model: TagModel,
	shared: ReadonlySet<number>,
	sharing: number,
	choose: Choose
): Record<string, number> | undefined => {
	const domains = new Map<string, ReadonlyArray<number>>()
	for (const key of model.keys) {
		const candidates = events.flatMap((event, i) => (key.targets.includes(event.tag) ? [i] : []))
		if (candidates.length === 0 && !key.optional) return undefined
		domains.set(key.key, candidates.length === 0 || key.mayBeAbsent ? [...candidates, ABSENT] : candidates)
	}
	if (!applyRules(events, model, domains, choose)) return undefined

	const parents: Record<string, number> = {}
	for (const key of model.keys) {
		const chosen = pick(domains.get(key.key) ?? [], shared, sharing, choose)
		if (chosen !== ABSENT) parents[key.key] = chosen
	}
	return parents
}

const interpret = (
	models: ReadonlyArray<TagModel>,
	steps: ReadonlyArray<Step>,
	maxRootsPerTag: number,
	sharing: number
): HistoryPlan => {
	const events: Array<Built> = []
	const roots = new Map<string, number>()
	const shared = new Set<number>()
	let time = 0
	for (const step of steps) {
		time += step.tick
		const eligible = models.filter((m) => !m.isRoot || (roots.get(m.tag) ?? 0) < maxRootsPerTag)
		const choose = chooser(step.choices)
		// From the drawn tag on, the first one that can be placed now.
		for (let k = 0; k < eligible.length; k++) {
			const model = eligible[(step.tag + k) % eligible.length]
			const parents = planParents(events, model, shared, sharing, choose)
			if (parents === undefined) continue
			const closure = new Set([events.length])
			for (const parent of Object.values(parents)) {
				shared.add(parent)
				for (const ancestor of events[parent].closure) closure.add(ancestor)
			}
			events.push({ tag: model.tag, parents, payloadSeed: step.payloadSeed, time, closure })
			if (model.isRoot) roots.set(model.tag, (roots.get(model.tag) ?? 0) + 1)
			break
		}
	}
	return { events: events.map(({ closure: _, ...event }) => event) }
}

// ============================================================================
// Arbitrary
// ============================================================================

/**
 * Random, well-formed history plans of `registry` (see the module comment for
 * what well-formed means). Shrinks to shorter plans and earlier parents.
 *
 * **Example** (Sampling history plans of the library)
 *
 * ```ts
 * import * as fc from "fast-check"
 * import { History } from "@causalog/testing/internal"
 * import { library } from "./library.js"
 *
 * const plans = fc.sample(History.arbitrary(library, { maxEvents: 10 }), { numRuns: 3, seed: 1 })
 * for (const plan of plans) console.log(plan.events.map((event) => event.tag))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const arbitrary = (
	registry: HistoryRegistry,
	options: ArbitraryOptions = {}
): fc.Arbitrary<HistoryPlan> => {
	const maxEvents = options.maxEvents ?? 20
	const maxRootsPerTag = options.maxRootsPerTag ?? 3
	const sharing = Math.min(1, Math.max(0, options.sharing ?? 0.5))
	const models = modelOf(registry)
	const step: fc.Arbitrary<Step> = fc.record({
		tag: fc.nat(),
		choices: fc.array(fc.nat(), { maxLength: 32 }),
		payloadSeed: fc.integer(),
		tick: fc.nat({ max: 3 }),
	})
	return fc
		.array(step, { maxLength: maxEvents, size: "max" })
		.map((steps) => interpret(models, steps, maxRootsPerTag, sharing))
}

// ============================================================================
// Realise
// ============================================================================

/**
 * The name of plan event `index`'s node in its realised chain.
 *
 * **Example** (Finding a plan event in its chain)
 *
 * ```ts
 * import { History } from "@causalog/testing/internal"
 *
 * declare const realised: History.RealisedChain
 *
 * // The chain names its nodes by their index in the plan.
 * for (const index of realised.events) console.log(History.nodeName(index))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const nodeName = (index: number): string => `e${index}`

/**
 * One realised chain: a connected part of the plan, satisfied (no input
 * slots) because every backlink of its events points at a node of the same
 * chain. `events` are the plan indices it holds, in plan order; event `i` is
 * the node named {@link nodeName}`(i)`.
 *
 * @since 0.1.0
 * @experimental
 */
export interface RealisedChain {
	readonly events: ReadonlyArray<number>
	readonly chain: DraftEventChain<Registry.Any>
}

/** Logical time 0, as `occurredAt`; one logical tick is one second. */
const EPOCH = Date.UTC(2026, 0, 1)

/** Plan indices grouped into connected parts (backlinks as undirected edges), each in plan order. */
const parts = (plan: HistoryPlan): ReadonlyArray<ReadonlyArray<number>> => {
	const root = plan.events.map((_, i) => i)
	const find = (i: number): number => {
		while (root[i] !== i) i = root[i] = root[root[i]]
		return i
	}
	plan.events.forEach((event, i) => {
		for (const parent of Object.values(event.parents)) root[find(parent)] = find(i)
	})
	const groups = new Map<number, Array<number>>()
	plan.events.forEach((_, i) => {
		const at = find(i)
		const group = groups.get(at)
		if (group === undefined) groups.set(at, [i])
		else group.push(i)
	})
	return [...groups.values()]
}

/** The payload of `tag` drawn by `seed` from `Arbitrary.schema` of its current shape, encoded. */
const payloadDrawer = (registry: HistoryRegistry) => {
	const cache = new Map<string, (seed: number) => unknown>()
	return (tag: string, seed: number): unknown => {
		let draw = cache.get(tag)
		if (draw === undefined) {
			const definition = registry.events[tag]
			const schema = (definition.currentPayload ?? definition.payload) as Schema.Top
			const arbitrary = Arbitrary.schema(schema)
			const encode = Schema.encodeUnknownSync(schema as Schema.Codec<unknown, unknown>)
			const drawOnce = (s: number) =>
				encode(Effect.runSync(Arbitrary.sampleEffect(arbitrary, { count: 1, seed: s }))[0])
			// A payload an append would refuse (U+0000, a lone surrogate, a
			// string not NFC: `docs/spec/event-id.md` §3) is drawn again from a
			// further seed, so every drawn payload appends as drawn.
			draw = (s) => {
				let payload = drawOnce(s)
				for (let retry = 1; retry <= 32 && !isCanonicalValue(payload); retry++) payload = drawOnce(s + retry * 1_000_003)
				return payload
			}
			cache.set(tag, draw)
		}
		return draw(seed)
	}
}

/**
 * The plan as satisfied `DraftEventChain`s, one per connected part of the plan,
 * in the order of each part's first event. Payloads are drawn from
 * `Arbitrary.schema` of each tag's current payload by the event's seed;
 * `occurredAt` is the logical time in seconds after 2026-01-01. Deterministic:
 * the same plan realises to the same chains.
 *
 * **Example** (Turning a plan into event chains)
 *
 * ```ts
 * import { History } from "@causalog/testing/internal"
 * import { library } from "./library.js"
 *
 * const plan: History.HistoryPlan = {
 *   events: [
 *     { tag: "BookAdded", parents: {}, payloadSeed: 1, time: 0 },
 *     { tag: "MemberRegistered", parents: {}, payloadSeed: 2, time: 0 },
 *     { tag: "BookLoaned", parents: { book: 0, member: 1 }, payloadSeed: 3, time: 1 },
 *   ],
 * }
 * for (const { events, chain } of History.realise(library, plan)) console.log(events, chain)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const realise = (registry: HistoryRegistry, plan: HistoryPlan): ReadonlyArray<RealisedChain> => {
	const drafts = draftsOf(registry, plan)
	return parts(plan).map((events) => {
		let chain: DraftEventChain<Registry.Any> = DraftEventChain.make(registry as Registry.Any)
		for (const i of events) {
			const draft = drafts[i]
			const add = chain.add as unknown as (
				name: string,
				fn: (ctx: { readonly refs: Readonly<Record<string, unknown>> }) => object
			) => DraftEventChain<Registry.Any>
			chain = add.call(chain, nodeName(i), (ctx) => ({
				tag: draft.tag,
				payload: draft.payload,
				backlinks: Object.fromEntries(
					Object.entries(draft.parents).map(([key, parent]) => [key, ctx.refs[nodeName(parent)]])
				),
				occurredAt: draft.occurredAt,
			}))
		}
		return { events, chain }
	})
}

/**
 * One plan event with its payload and `occurredAt` drawn, its parents still plan indices.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DraftedEvent {
	readonly tag: string
	readonly payload: unknown
	readonly parents: Readonly<Record<string, number>>
	readonly occurredAt: DateTime.Utc
}

/**
 * Each plan event as {@link realise} draws it (payload by its seed,
 * `occurredAt` from its logical time), by plan index: for appending a plan's
 * events in another grouping or order than its chains (each parent first).
 *
 * **Example** (The payload and time of each planned event)
 *
 * ```ts
 * import { History } from "@causalog/testing/internal"
 * import { library } from "./library.js"
 *
 * declare const plan: History.HistoryPlan
 *
 * // One entry per plan event, to append in an order of your own (parents first).
 * for (const draft of History.draftsOf(library, plan)) {
 *   console.log(draft.tag, draft.payload, draft.occurredAt, draft.parents)
 * }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const draftsOf = (registry: HistoryRegistry, plan: HistoryPlan): ReadonlyArray<DraftedEvent> => {
	const draw = payloadDrawer(registry)
	return plan.events.map((event) => ({
		tag: event.tag,
		payload: draw(event.tag, event.payloadSeed),
		parents: event.parents,
		occurredAt: DateTime.makeUnsafe(EPOCH + event.time * 1000),
	}))
}

/**
 * Appends realised chains in order and returns each plan event's id, by plan
 * index. Fails as the store's `append` fails.
 *
 * **Example** (Appending a plan to the memory store)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Memory } from "causalog/memory"
 * import { History } from "@causalog/testing/internal"
 * import { library } from "./library.js"
 *
 * declare const plan: History.HistoryPlan
 *
 * const program = History.append(History.realise(library, plan)).pipe(
 *   // The id of plan event `i` is `ids[i]`.
 *   Effect.tap((ids) => Effect.log(ids)),
 *   Effect.provide(Memory.layer(library))
 * )
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const append = (chains: ReadonlyArray<RealisedChain>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const ids: Array<string> = []
		for (const { events, chain } of chains) {
			const byName = (yield* store.append(chain)).ids as Readonly<Record<string, string>>
			for (const i of events) ids[i] = byName[nodeName(i)]
		}
		return ids as ReadonlyArray<string>
	})

// ============================================================================
// Rejection fallback
// ============================================================================

/**
 * How many plans the memory store was asked to take, and how many it refused.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DiscardStats {
	readonly attempts: number
	readonly discards: number
	/** `discards / attempts` (0 before any attempt). */
	readonly rate: number
}

/**
 * The outcome of appending a realised plan to a fresh memory store.
 *
 * @since 0.1.0
 * @experimental
 */
export type Acceptance =
	| { readonly _tag: "Accepted"; readonly ids: ReadonlyArray<string> }
	| { readonly _tag: "Refused"; readonly error: PathAgreementViolated }

/**
 * Realises `plan` and appends it to a fresh memory store. A path agreement
 * refusal is `Refused` (the rejection fallback); any other failure is a bug in
 * the generator or the store and throws.
 *
 * **Example** (Whether the store takes a plan)
 *
 * ```ts
 * import { History } from "@causalog/testing/internal"
 * import { library } from "./library.js"
 *
 * declare const plan: History.HistoryPlan
 *
 * const acceptance = History.tryAppend(library, plan)
 * if (acceptance._tag === "Accepted") console.log(acceptance.ids)
 * else console.log(acceptance.error.message)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const tryAppend = (registry: HistoryRegistry, plan: HistoryPlan): Acceptance =>
	Effect.runSync(
		append(realise(registry, plan)).pipe(
			Effect.map((ids): Acceptance => ({ _tag: "Accepted", ids })),
			Effect.catchTag("PathAgreementViolated", (error) =>
				Effect.succeed<Acceptance>({ _tag: "Refused", error })
			),
			Effect.provide(Memory.layer(registry as Registry.Any))
		) as Effect.Effect<Acceptance>
	)

/**
 * Plans of {@link arbitrary} that the memory store takes: the rejection
 * fallback for any path agreement construction misses. `stats()` reports
 * the discard rate so far. Shrinking goes through the same filter, so a shrunk
 * plan is one the store takes too.
 *
 * **Example** (A property over the plans the store takes)
 *
 * ```ts
 * import * as fc from "fast-check"
 * import { History } from "@causalog/testing/internal"
 * import { library } from "./library.js"
 *
 * const { arbitrary, stats } = History.accepted(library, { maxEvents: 10 })
 * fc.assert(
 *   fc.property(arbitrary, (plan) => plan.events.length <= 10),
 *   { numRuns: 20 }
 * )
 * console.log(stats().rate) // the share of generated plans the store refused
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const accepted = (
	registry: HistoryRegistry,
	options: ArbitraryOptions = {}
): { readonly arbitrary: fc.Arbitrary<HistoryPlan>; readonly stats: () => DiscardStats } => {
	let attempts = 0
	let discards = 0
	const plans = arbitrary(registry, options).filter((plan) => {
		attempts++
		const outcome = tryAppend(registry, plan)
		if (outcome._tag === "Refused") discards++
		return outcome._tag === "Accepted"
	})
	return {
		arbitrary: plans,
		stats: () => ({ attempts, discards, rate: attempts === 0 ? 0 : discards / attempts }),
	}
}
