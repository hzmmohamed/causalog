/**
 * The model at a stage. A registry can't gain a domain or a tag once `Registry.define` has run, so each stage
 * exports its fragment, and the registry at stage n is one `define` of the fragments of stages 1..n spread
 * together, then each stage's evolution (`revisePayload`, `addBacklink`) applied in order.
 */
import { Model, Registry } from "causalog"
import { Api } from "@causalog/api"
import { stage1Registry } from "./kit.ts"
import { stage as qa } from "./stages/1-qa/index.ts"

/** Every stage, in order. */
export const STAGES = [qa] as const

/** How many stages the example plans: stages past the built ones are listed on the site, not run. */
export const PLANNED_STAGES = 6

type Stage = (typeof STAGES)[number]

const upTo = (n: number): ReadonlyArray<Stage> => {
	if (!Number.isInteger(n) || n < 1 || n > STAGES.length) throw new Error(`stage ${n} isn't built: stages 1 to ${STAGES.length} are`)
	return STAGES.slice(0, n)
}

/**
 * The registry at stage `n`: the fragments of stages 1..n in one `define`, then their evolutions in order. A store
 * types its reads by a registry only if it holds the same definitions, so stage 1 is the kit's own registry, which
 * its commands and queries are typed by.
 */
export const registryAt = (n: number) => {
	const stages = upTo(n)
	if (n === 1) return stage1Registry
	const domains = Object.assign({}, ...stages.map((s) => s.domains)) as typeof qa.domains
	return Registry.define(domains)
}

/** The model at stage `n`. */
export const modelAt = (n: number) => {
	const stages = upTo(n)
	return Model.make("QaArchive", {
		events: registryAt(n),
		commands: stages.flatMap((s) => s.commands) as unknown as typeof qa.commands,
		queries: stages.flatMap((s) => s.queries) as unknown as typeof qa.queries,
		rules: [],
	})
}

/** The queries the Api exposes at stage `n`. */
export const queriesAt = (n: number) => upTo(n).flatMap((s) => s.queries) as unknown as typeof qa.queries

/** The Api at stage `n`: queries only, since there is no sign-in to run a command behind. */
export const apiAt = (n: number) => Api.make(modelAt(n), { expose: { queries: queriesAt(n) } })
