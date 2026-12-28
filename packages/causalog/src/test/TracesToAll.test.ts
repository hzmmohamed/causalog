/**
 * #503 (FL-3): several ancestors are named by intent. `tracesToAll(ids, path)` selects the events that trace to
 * every id (the one leaf whose lineage holds them all), `tracesToAny(ids, path)` those that trace to one of them,
 * and `tracesTo` takes one id: an array is refused, naming the two. A query's sources name an array parameter with
 * `tracesToAll`, and its template is detected with the parameter's slot there.
 */
import { describe, expect, it } from "vitest"
import { Schema as S } from "effect"

import { filterMatcher } from "../FilterMatch.js"
import * as Model from "../Model.js"
import * as SourceTemplate from "../SourceTemplate.js"
import { Filter, shipping } from "./fluentFixture.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { MatchableEvent } from "../FilterMatch.js"
import type { FilterExpr, LineageEventFilter } from "../LineageEventFilter.js"

const pkg1 = "pkg-1" as EventIdBrand<"PackageRegistered">
const pkg2 = "pkg-2" as EventIdBrand<"PackageRegistered">
const depot1 = "depot-1" as EventIdBrand<"DepotOpened">
const depot2 = "depot-2" as EventIdBrand<"DepotOpened">

/** The leaf a one-tag filter is. */
const leafOf = (filter: unknown): LineageEventFilter<typeof shipping> => {
	const expr = filter as FilterExpr<typeof shipping>
	if (expr._tag !== "LineageEventFilter") throw new Error(`not a leaf: ${expr._tag}`)
	return expr as never
}

/** A scan whose ancestors are `ancestors` (path-free lineage reads only these). */
const scanUnder = (id: string, ancestors: ReadonlyArray<string>): MatchableEvent => ({
	id,
	tag: "PackageScanned",
	occurredAt: 0,
	payload: { at: "Hub", by: "ann" },
	ancestors: [...ancestors],
})

/** Which of `events` the filter admits. */
const admitted = (filter: unknown, events: ReadonlyArray<MatchableEvent>): ReadonlyArray<string> => {
	const matches = filterMatcher(filter as FilterExpr<typeof shipping>)
	return events.filter((event) => matches(event)).map((event) => event.id)
}

/** The message of the error `f` throws, or undefined when it throws none. */
const thrown = (f: () => unknown): string | undefined => {
	try {
		f()
		return undefined
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
}

describe("#503: several ancestors (FL-3)", () => {
	it.fails("#503: tracesToAll selects the events that trace to every id, tracesToAny to one of them", () => {
		const scans = Filter.tag("PackageScanned")

		// Depots: the first scan traces to both, the second to depot-1 only.
		const depots = [scanUnder("both-depots", ["depot-1", "depot-2"]), scanUnder("depot-1-only", ["depot-1"])]
		// @ts-expect-error #503: not built yet
		const allDepots = scans.tracesToAll([depot1, depot2], { anyRole: "DepotOpened" })
		expect(admitted(allDepots, depots)).toEqual(["both-depots"])
		expect(admitted(scans.tracesToAny([depot1, depot2], { anyRole: "DepotOpened" }), depots)).toEqual([
			"both-depots",
			"depot-1-only",
		])
		expect(admitted(scans.tracesTo(depot1, { anyRole: "DepotOpened" }), depots)).toEqual(["both-depots", "depot-1-only"])
		expect(admitted(scans.tracesTo(depot2, { anyRole: "DepotOpened" }), depots)).toEqual(["both-depots"])
		expect(leafOf(allDepots).lineage).toEqual({ DepotOpened: { ids: [depot1, depot2], anyRole: true } })

		// Second pair: packages.
		const packages = [scanUnder("both-packages", ["pkg-1", "pkg-2"]), scanUnder("pkg-1-only", ["pkg-1"])]
		// @ts-expect-error #503: not built yet
		const allPackages = scans.tracesToAll([pkg1, pkg2], { anyRole: "PackageRegistered" })
		expect(admitted(allPackages, packages)).toEqual(["both-packages"])
		expect(admitted(scans.tracesToAny([pkg1, pkg2], { anyRole: "PackageRegistered" }), packages)).toEqual([
			"both-packages",
			"pkg-1-only",
		])
		expect(admitted(scans.tracesTo(pkg1, { anyRole: "PackageRegistered" }), packages)).toEqual([
			"both-packages",
			"pkg-1-only",
		])
		expect(admitted(scans.tracesTo(pkg2, { anyRole: "PackageRegistered" }), packages)).toEqual(["both-packages"])
		expect(leafOf(allPackages).lineage).toEqual({ PackageRegistered: { ids: [pkg1, pkg2], anyRole: true } })

		// It composes with tracesTo: both lineages hold on the one leaf.
		// @ts-expect-error #503: not built yet
		const composed = scans.tracesToAll([depot1, depot2], { anyRole: "DepotOpened" }).tracesTo(pkg1, { via: "assignment.package" })
		expect(leafOf(composed).lineage).toEqual({
			DepotOpened: { ids: [depot1, depot2], anyRole: true },
			PackageRegistered: { ids: [pkg1], via: "assignment.package" },
		})
	})

	it.fails("#503: a query's sources may name an array parameter with tracesToAll", () => {
		const { Query, Filter: KitFilter, Id } = Model.kit(shipping)
		const Scans = Query.make("ScansUnderDepots", {
			description: "The scans under every one of these depots.",
			params: { depots: S.Array(Id("DepotOpened")) },
			sources: ({ depots }) => {
				// @ts-expect-error #503: not built yet
				return KitFilter.tag("PackageScanned").tracesToAll(depots, { anyRole: "DepotOpened" })
			},
			fold: (f) => f.count(),
		})
		expect(Scans.template).toBeDefined()
		const template = Scans.template as FilterExpr<typeof shipping>
		expect(SourceTemplate.slotNames(template as never)).toEqual(["depots"])

		for (const depots of [
			["depot-1"],
			["depot-1", "depot-2", "depot-3"],
		] as unknown as ReadonlyArray<ReadonlyArray<EventIdBrand<"DepotOpened">>>) {
			const filled = SourceTemplate.fill("ScansUnderDepots", template, { depots })
			expect(Scans.sources({ depots })).toEqual(filled)
			expect(leafOf(filled).lineage).toEqual({ DepotOpened: { ids: depots, anyRole: true } })
		}
	})

	it.fails("#503: tracesTo takes one id, and an array is refused naming tracesToAll and tracesToAny", () => {
		const scans = Filter.tag("PackageScanned")
		const untypedTracesTo = scans.tracesTo as unknown as (ids: unknown, path: { readonly via: string }) => unknown

		for (const ids of [[pkg1, pkg2], [pkg1]]) {
			const message = thrown(() => untypedTracesTo.call(scans, ids, { via: "assignment.package" }))
			expect(message, JSON.stringify(ids)).toBeDefined()
			expect(message).toContain("tracesToAll")
			expect(message).toContain("tracesToAny")
		}

		expect(leafOf(scans.tracesTo(pkg1, { via: "assignment.package" })).lineage).toEqual({
			PackageRegistered: { ids: [pkg1], via: "assignment.package" },
		})
	})
})
