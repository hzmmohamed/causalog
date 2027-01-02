/**
 * Shrinking a rule's counterexample, after
 * `docs/evaluation/2026-12-10-alchemy-domain-comparison.md` §3.5.
 *
 * A counterexample is a sequence of commands from the setup (`Explore.Step`s)
 * after which an always or stable rule fails. A seeded walk's is rarely the
 * shortest; an exhaustive search's is the shortest but may still decide
 * against stale snapshots or carry drawn payloads. {@link counterexample}
 * replays candidates (`Story.play`) and keeps one whenever the same rule
 * still fails the same way (an always failure stays an always failure, a
 * stable one stable), passes in this order, until none applies:
 *
 * 1. **Drop a command with everything that depended on its events**: a later
 *    command naming one of its events in its input, a reaction's step its
 *    events set off, and so on. A reaction's step is dropped on its own too,
 *    as any command is; it is never made stale or smaller. What remains
 *    is a sub-history; events of the setup and of the commands kept keep
 *    their ids (an id is the event's content and its ancestors', and each
 *    command keeps its input and logical time, unless a dropped command had
 *    the same name and input).
 * 2. **Reduce staleness toward sequential**: a stale command's lag to 0, else
 *    one less.
 * 3. **Shrink payloads**: a command's other input fields to its first base
 *    input (the first combination of `values`, drawn at seed 0), the
 *    smallest the explorer tries.
 *
 * Dropping a replica (merge counterexamples, `Replicas.ts`) and reducing a
 * linear extension (`OrderIndependence.ts` already reduces an order
 * dependence to one swap) belong to their laws; this module shrinks the
 * one-store histories of `Rules.ts`.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Effect } from "effect"

import * as Story from "../Story.js"
import * as Explore from "./Explore.js"

import type { Actor, EventStore, Reaction } from "causalog"
import type * as Rules from "./Rules.js"

/**
 * @since 0.1.0
 * @experimental
 */
export interface ShrinkOptions {
	/** The setup the counterexample was found from (run at logical time 0, as the caller's actor, else the system actor `"causalog/testing"`). */
	readonly setup?: Effect.Effect<unknown, unknown, EventStore | Actor.Actor>
	/** Per command name: how its inputs are formed (`Explore.CommandInputs`), for payload shrinking. */
	readonly inputs?: Readonly<Record<string, Explore.CommandInputs>>
	/** The most candidates replayed (default 1 000). */
	readonly attempts?: number
	/** The most down-sets enumerated for a stable rule (default 10 000). */
	readonly downSets?: number
	/** The reactions the counterexample's reaction steps name (`Explore.ExploreOptions.reactions`). */
	readonly reactions?: ReadonlyArray<Reaction.Reaction<any, any>>
}

/**
 * A shrunk counterexample: the smaller history, the failure there, and what it took.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Shrunk {
	readonly counterexample: Rules.Counterexample
	/** Commands in the history before shrinking. */
	readonly from: number
	/** Candidates replayed. */
	readonly attempts: number
	/** Candidates kept. */
	readonly steps: number
}

/** A step of a candidate: what the explorer chose, with event ids from earlier steps as refs. */
type Candidate = ReadonlyArray<Story.When & { readonly bind: string }>

/** The refs of a value, by name. */
const refsIn = (value: unknown): ReadonlyArray<string> => {
	if (Story.isRef(value)) return [value.name]
	if (Array.isArray(value)) return value.flatMap(refsIn)
	if (typeof value === "object" && value !== null) return Object.values(value).flatMap(refsIn)
	return []
}

/** `value` with each id `names` knows replaced by a ref. */
const toRefs = (value: unknown, names: ReadonlyMap<string, string>): unknown => {
	if (typeof value === "string") {
		const name = names.get(value)
		return name === undefined ? value : Story.ref(name)
	}
	if (Array.isArray(value)) return value.map((v) => toRefs(v, names))
	if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toRefs(v, names)]))
	return value
}

/** The prefix a step's events are bound under: `s3.0` is step 3's first event, whatever step 3 ends up as. */
const bindOf = (i: number) => `s${i}.`

/**
 * Shrinks `example`, a counterexample of the rule named `rule` of `model`
 * (see the module comment). The result's history is a sub-history of the
 * original with each kept command as small as the passes make it; when no
 * candidate keeps the failure, it is the original, replayed.
 *
 * **Example** (Making a broken rule's history smaller)
 *
 * ```ts
 * import { Actor } from "causalog"
 * import { Effect } from "effect"
 * import { Rules, Shrink } from "@causalog/testing/internal"
 * import { Library, OneOpenLoanPerBook, setup } from "./library.js"
 *
 * const asTest = Actor.provide(Actor.system("test"))
 * const setupAs = asTest(setup)
 *
 * const program = Effect.gen(function* () {
 *   const { results } = yield* Rules.evaluate(Library, { setup: setupAs })
 *   for (const { rule, verdict } of results) {
 *     if (verdict._tag !== "Broken") continue
 *     const shrunk = yield* Shrink.counterexample(Library, rule, verdict.counterexample, { setup: setupAs })
 *     console.log(`${shrunk.from} commands down to ${shrunk.counterexample.history.length}`)
 *   }
 * }).pipe(asTest)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const counterexample = (
	model: Story.StoryModel,
	rule: string,
	example: Rules.Counterexample,
	options: ShrinkOptions = {}
): Effect.Effect<Shrunk> =>
	Effect.gen(function* () {
		const limit = options.attempts ?? 1_000
		const play = { ...(options.downSets === undefined ? {} : { downSets: options.downSets }) }
		const givens: ReadonlyArray<Story.Given> = options.setup === undefined ? [] : [{ _tag: "Setup", setup: options.setup }]
		let attempts = 0
		let steps = 0

		/** The failure of `rule` after `candidate`, when it fails the same way. */
		const failing = (candidate: Candidate) =>
			Effect.map(Story.play(new Story.Story(model, givens, candidate), play), (played) => {
				attempts++
				if (played.steps.length !== candidate.length) return undefined
				const found = played.broken.find((b) => b.rule === rule)
				return found !== undefined && found.failure._tag === example._tag ? { played, failure: found.failure } : undefined
			})

		// The history as a candidate: each id an earlier step appended becomes a ref to it.
		const names = new Map<string, string>()
		const reactionOf = (step: Explore.Step) => {
			const trigger = step.plan.reaction
			return trigger === undefined ? undefined : options.reactions?.find((reaction) => reaction.name === trigger.name)
		}
		let current: Candidate = example.history.map((step, i) => {
			const when = {
				command: step.plan.command,
				input: toRefs(step.input, names),
				stale: step.plan.lag,
				expected: undefined,
				bind: bindOf(i),
				reaction: reactionOf(step),
			}
			if (step.outcome._tag === "Accepted") for (const [k, event] of step.outcome.events.entries()) names.set(event.id, `${bindOf(i)}${k}`)
			return when
		})
		let best = yield* failing(current)
		if (best === undefined) return { counterexample: example, from: example.history.length, attempts, steps }

		const bases = new Map<string, { readonly ids: ReadonlySet<string>; readonly base: Readonly<Record<string, unknown>> | undefined }>()
		for (const name of new Set(current.flatMap((when) => (when.reaction === undefined ? [when.command] : [])))) {
			const command = model.commands[name]
			if (command === undefined) continue
			const shape = yield* Explore.modelOf(command, options.inputs?.[name])
			bases.set(name, { ids: new Set(shape.ids.map(([field]) => field)), base: shape.bases[0] })
		}

		/** The candidates one pass offers from `from`, in order. */
		const candidates = (from: Candidate): ReadonlyArray<Candidate> => {
			const out: Array<Candidate> = []
			// 1. Drop a command and everything that depended on its events, last first.
			for (let i = from.length - 1; i >= 0; i--) {
				const dropped = new Set([from[i]!.bind])
				for (const when of from.slice(i + 1))
					if (refsIn(when.input).some((name) => [...dropped].some((prefix) => name.startsWith(prefix)))) dropped.add(when.bind)
				out.push(from.filter((when) => !dropped.has(when.bind)))
			}
			// 2. Staleness toward sequential.
			for (const [i, when] of from.entries()) {
				if (when.stale === 0) continue
				out.push(from.map((w, j) => (j === i ? { ...w, stale: 0 } : w)))
				if (when.stale > 1) out.push(from.map((w, j) => (j === i ? { ...w, stale: w.stale - 1 } : w)))
			}
			// 3. Payloads: the other fields to the first base input.
			for (const [i, when] of from.entries()) {
				const shape = when.reaction === undefined ? bases.get(when.command) : undefined
				if (shape?.base === undefined || typeof when.input !== "object" || when.input === null) continue
				const input = when.input as Readonly<Record<string, unknown>>
				const smaller = Object.fromEntries(
					Object.entries(input).map(([field, value]) => [field, shape.ids.has(field) || !(field in shape.base!) ? value : shape.base![field]])
				)
				if (JSON.stringify(smaller) !== JSON.stringify(input)) out.push(from.map((w, j) => (j === i ? { ...w, input: smaller } : w)))
			}
			return out
		}

		let progress = true
		while (progress && attempts < limit) {
			progress = false
			for (const candidate of candidates(current)) {
				if (attempts >= limit) break
				const found = yield* failing(candidate)
				if (found !== undefined) {
					current = candidate
					best = found
					steps++
					progress = true
					break
				}
			}
		}
		return {
			counterexample: { ...best.failure, history: best.played.steps } as Rules.Counterexample,
			from: example.history.length,
			attempts,
			steps,
		}
	})
