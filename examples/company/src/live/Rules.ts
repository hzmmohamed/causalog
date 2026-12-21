/**
 * The rules a merge breaks, for the live demo: every `always` rule of the model that has a `forEach`, checked at
 * each event of that tag on the store in context. The rule's query is answered at that event, sources read from
 * the store and folded in `(occurredAt, id)` order; a rule whose `holds` is false there is a break.
 */
import { EventStore } from "causalog"
import { paramsFor } from "causalog/internal"
import { makeLineageEventFilter } from "causalog/store"
import { Effect, Stream, DateTime } from "effect"

import type { Rule } from "causalog"
import type { AnyModel } from "./Link.ts"
import type { RuleBreak } from "./Network.ts"

type Node = { readonly id: string; readonly tag: string; readonly occurredAt: DateTime.DateTime }

const byOccurredAtThenId = (a: Node, b: Node): number => {
	const at = DateTime.toEpochMillis(a.occurredAt) - DateTime.toEpochMillis(b.occurredAt)
	return at !== 0 ? at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** The ids an answer names, when it is a list of ids (a set fold); none otherwise. */
const idsOf = (answer: unknown): ReadonlyArray<string> =>
	Array.isArray(answer) ? answer.filter((item): item is string => typeof item === "string") : []

/**
 * The `always` rules of `model` that the store in context breaks, one entry per `forEach` event where the rule's
 * answer fails `holds`. `events` are the source events that make up the answer (the open cases for a rule over
 * open cases), each with the device that authored it, which the caller supplies through `originOf`.
 */
export const ruleBreaks = (
	model: AnyModel,
	originOf: (id: string) => RuleBreak["events"][number]["origin"]
): Effect.Effect<ReadonlyArray<RuleBreak>, never, EventStore> =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const read = (filter: unknown) =>
			Effect.map(
				Effect.orDie(Effect.flatMap(store.query(filter as never), Stream.runCollect)),
				(events) => Array.from(events) as unknown as ReadonlyArray<Node>
			)
		const breaks: Array<RuleBreak> = []
		for (const rule of model.rules as ReadonlyArray<Rule.AnyRule>) {
			if (rule.kind !== "always" || rule.forEach === undefined) continue
			const holds = rule.holds as (value: unknown, params: unknown) => boolean
			const targets = yield* read(makeLineageEventFilter(model.registry, rule.forEach as never, {}))
			for (const target of targets) {
				const params = paramsFor(rule, target.id)
				const sources = [...(yield* read(rule.over.sources(params)))].sort(byOccurredAtThenId)
				const answer = rule.over.fold.run(sources)
				if (holds(answer, params)) continue
				const named = new Set(idsOf(answer))
				const answering = sources.filter((event) => named.has(event.id))
				breaks.push({
					rule: rule.name,
					about: target.id,
					events: (answering.length > 0 ? answering : sources).map((event) => ({ id: event.id, origin: originOf(event.id) })),
				})
			}
		}
		return breaks
	})
