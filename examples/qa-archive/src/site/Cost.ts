/**
 * What a page's queries cost: each section's query, its kind, its time and the fold cache's outcome (read from the
 * run's span, `src/Spans.ts`). A section's heading carries its chip; the foot carries the one-line total.
 */
import { Effect } from "effect"
import { withQueryRuns, type CacheOutcome } from "../Spans.ts"
import { escape } from "./Html.ts"

/** The kinds of query the site and the benchmarks name. */
export type Kind = "lineage" | "tag" | "tag + payload" | "fold"

export interface Cost {
	readonly section: string
	readonly query: string
	readonly kind: Kind
	readonly ms: number
	readonly cache?: CacheOutcome
}

/** Runs `run`, a page section's queries, and gives its answer with what it cost. */
export const timed = <A, E, R>(section: string, kind: Kind, run: Effect.Effect<A, E, R>): Effect.Effect<readonly [A, Cost], E, R> =>
	Effect.gen(function* () {
		const t0 = performance.now()
		const [value, runs] = yield* withQueryRuns(run)
		const ms = performance.now() - t0
		const cache = runs.find((r) => r.cache !== undefined)?.cache
		const query = [...new Set(runs.map((r) => r.query))].join(" + ") || "none"
		return [value, { section, query, kind, ms, ...(cache === undefined ? {} : { cache }) }] as const
	})

const time = (ms: number) => (ms >= 100 ? `${Math.round(ms)} ms` : `${ms.toFixed(1)} ms`)

const badge: Record<CacheOutcome, string> = { advanced: "success", miss: "", refold: "warning", dropped: "warning", behind: "warning" }

/** A section's chip: the kind, the time (or "same query"), and the cache's outcome when a cache answered. */
export const chip = (cost: Cost, options: { readonly same?: boolean } = {}): string =>
	`<span class="cost"><span class="chip">${escape(cost.kind)}</span><span class="chip"><span class="mono">${
		options.same === true ? "same query" : time(cost.ms)
	}</span></span>${
		cost.cache === undefined ? "" : `<span class="badge ${badge[cost.cache]}" style="line-height:20px">cache ${cost.cache}</span>`
	}</span>`

/** The foot's one line: how many queries, their total time, and each query's share. */
export const total = (costs: ReadonlyArray<Cost>): string => {
	const byQuery = new Map<string, { n: number; ms: number }>()
	for (const c of costs) {
		const entry = byQuery.get(c.query) ?? { n: 0, ms: 0 }
		byQuery.set(c.query, { n: entry.n + 1, ms: entry.ms + c.ms })
	}
	const sum = costs.reduce((s, c) => s + c.ms, 0)
	const parts = [...byQuery].map(([q, { n, ms }]) => `<span>${escape(q)}${n > 1 ? ` ×${n}` : ""} ${time(ms)}</span>`)
	return `<div class="costbar"><b style="color:var(--vp-c-text-1)">${costs.length} ${costs.length === 1 ? "query" : "queries"} · ${time(sum)}</b>${parts.join("")}</div>`
}
