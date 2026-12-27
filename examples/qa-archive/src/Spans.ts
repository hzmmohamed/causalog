/**
 * What each `Queries.run` did, read from its span. `Queries.run` reports the fold cache's outcome only as the span
 * attribute `foldCache.outcome`, so a page or a benchmark runs its queries under a tracer that keeps those spans.
 */
import { Effect, Tracer } from "effect"

/** What a fold cache did on a run (`Queries.FoldCacheOutcome`). */
export type CacheOutcome = "miss" | "advanced" | "refold" | "dropped" | "behind"

/** One `Queries.run`, as its span recorded it. */
export interface QueryRun {
	readonly query: string
	readonly ms: number
	readonly cache?: CacheOutcome
}

/** Runs `effect` under a tracer that records its `Queries.run` spans, and gives them with its result. */
export const withQueryRuns = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<readonly [A, ReadonlyArray<QueryRun>], E, R> =>
	Effect.suspend(() => {
		const spans: Array<Tracer.NativeSpan> = []
		const tracer = Tracer.make({
			span: (options) => {
				const span = new Tracer.NativeSpan(options)
				if (options.name === "Queries.run") spans.push(span)
				return span
			},
		})
		return Effect.withTracer(effect, tracer).pipe(
			Effect.map((value) => [value, spans.map(runOf)] as const)
		)
	})

const runOf = (span: Tracer.NativeSpan): QueryRun => {
	const cache = span.attributes.get("foldCache.outcome") as CacheOutcome | undefined
	const ms = span.status._tag === "Ended" ? Number(span.status.endTime - span.status.startTime) / 1e6 : Number.NaN
	return { query: String(span.attributes.get("query.name") ?? "?"), ms, ...(cache === undefined ? {} : { cache }) }
}
