/**
 * The testing package's laws fail with names that say what happened (#523, X-4's rule): each entry that exports
 * a law names its failure by the rule, and the order-independence law names an order-dependent fold.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { queryKit } from "causalog/internal"
import * as OrderIndependence from "../laws/OrderIndependence.js"
import { libraryRegistry } from "../libraryRegistry.js"

const { Query, Filter } = queryKit(libraryRegistry)

/** The names an entry exports: its own keys, and the keys of each namespace it exports. */
const namesOf = (entry: Readonly<Record<string, unknown>>): ReadonlyArray<string> =>
	Object.entries(entry).flatMap(([key, value]) =>
		Object.prototype.toString.call(value) === "[object Module]" ? [key, ...Object.keys(value as object)] : [key]
	)

/** A fold that keeps only the first event it is given: its answer depends on arrival order. */
const FirstTitle = Query.make("FirstTitle", {
	description: "The title of the book added first: deliberately order-dependent.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.reduce<string | undefined>(undefined, (first, event) => first ?? event.payload.title),
})

const LAW = { registry: libraryRegistry, histories: 25, seed: 1, history: { maxEvents: 10, maxRootsPerTag: 3 } } as const

describe("the testing package's law names (#523)", () => {
	it.effect.fails("#523: the testing package's laws fail with names that say what happened", () =>
		Effect.gen(function* () {
			const names = [
				...namesOf(yield* Effect.promise(() => import("../index.js"))),
				...namesOf(yield* Effect.promise(() => import("../store.js"))),
				...namesOf(yield* Effect.promise(() => import("../laws/index.js"))),
			]
			for (const name of ["FilterUnpinned", "StoreDifferedFromMemory", "StoreLawViolated", "UnderMergeContradicted", "FoldOrderDependent"]) {
				expect(names).toContain(name)
			}
			for (const name of ["UnpinnedFilter", "DifferentialMismatch", "StoreLawViolation", "MergeContradiction", "OrderDependence"]) {
				expect(names).not.toContain(name)
			}

			const dependent = yield* Effect.flip(OrderIndependence.orderIndependent(FirstTitle, LAW))
			expect(dependent._tag).toBe("FoldOrderDependent")
			expect(dependent.query).toBe("FirstTitle")
			expect(dependent.pair[0]).not.toBe(dependent.pair[1])
		})
	)
})
