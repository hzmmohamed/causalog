// A08: `Filter.tag(…).tracesToAny(ids, path)` is built as `Filter.or` of one
// `tracesTo` leaf per id (contract rule 3), and composes with the other
// narrowings. The stores' agreement with that rewrite is #241's tests.
import { describe, expect, it } from "vitest"

import { or } from "../Filter.js"
import { filterMatcher } from "../FilterMatch.js"
import { slots } from "../SourceTemplate.js"
import { Filter } from "./fluentFixture.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { MatchableEvent } from "../FilterMatch.js"

const pkg1 = "pkg-1" as EventIdBrand<"PackageRegistered">
const pkg2 = "pkg-2" as EventIdBrand<"PackageRegistered">
const pkg3 = "pkg-3" as EventIdBrand<"PackageRegistered">
const depot1 = "depot-1" as EventIdBrand<"DepotOpened">
const depot2 = "depot-2" as EventIdBrand<"DepotOpened">

/** A scan of `pkg` on a shift of `depot`, with its stored backlink paths. */
const scanOf = (pkg: string, depot = "depot-1"): MatchableEvent => ({
	id: `scan-${pkg}-${depot}`,
	tag: "PackageScanned",
	occurredAt: 0,
	payload: { at: "Hub", by: "ann" },
	ancestors: [`assignment-${pkg}`, pkg, "courier-1", depot, "shift-1"],
	backlinkPaths: {
		assignment: { _id: `assignment-${pkg}`, package: { _id: pkg }, courier: { _id: "courier-1" } },
		shift: { _id: "shift-1", courier: { _id: "courier-1", depot: { _id: depot } } },
	},
})

const scans = Filter.tag("PackageScanned")

describe("Filter.tag(…).tracesToAny", () => {
	it("is the or of one tracesTo leaf per id", () => {
		expect(scans.tracesToAny([pkg1, pkg2], { via: "assignment.package" })).toEqual(
			or(scans.tracesTo(pkg1, { via: "assignment.package" }), scans.tracesTo(pkg2, { via: "assignment.package" }))
		)
	})

	it("with one id is that id's tracesTo leaf", () => {
		expect(scans.tracesToAny([pkg1], { via: "assignment.package" })).toEqual(
			scans.tracesTo(pkg1, { via: "assignment.package" })
		)
	})

	it("with no ids selects no event", () => {
		const none = filterMatcher(scans.tracesToAny([], { via: "assignment.package" }))
		expect([pkg1, pkg2].map((p) => none(scanOf(p)))).toEqual([false, false])
	})

	it("keeps each narrowing made before or after it on every leaf", () => {
		const narrowed = scans
			.tracesTo(depot1, { via: "shift.courier.depot" })
			.tracesToAny([pkg1, pkg2], { via: "assignment.package" })
			.where({ at: "Hub" })
		const matches = filterMatcher(narrowed)
		expect(matches(scanOf(pkg1))).toBe(true)
		expect(matches(scanOf(pkg2))).toBe(true)
		expect(matches(scanOf(pkg3))).toBe(false)
		expect(matches(scanOf(pkg1, "depot-2"))).toBe(false)
		expect(matches({ ...scanOf(pkg1), payload: { at: "Gate", by: "ann" } })).toBe(false)
	})

	it("composes with another tracesToAny: one id of each holds", () => {
		const matches = filterMatcher(
			scans
				.tracesToAny([pkg1, pkg2], { via: "assignment.package" })
				.tracesToAny([depot1, depot2], { via: "shift.courier.depot" })
		)
		expect(matches(scanOf(pkg1, "depot-2"))).toBe(true)
		expect(matches(scanOf(pkg2, "depot-1"))).toBe(true)
		expect(matches(scanOf(pkg3, "depot-1"))).toBe(false)
		expect(matches(scanOf(pkg1, "depot-3"))).toBe(false)
	})

	it("over several tags is one leaf per tag and id", () => {
		const filter = Filter.tag(["PackageScanned", "PackageAssigned"]).tracesToAny([pkg1, pkg2], { anyRole: "PackageRegistered" })
		expect(filter._tag).toBe("FilterOr")
		expect(filter._tag === "FilterOr" && filter.filters.length).toBe(4)
	})

	it("refuses a template's parameter", () => {
		const { pkg } = slots("Scans", ["pkg"])
		expect(() => scans.tracesToAny(pkg as never, { via: "assignment.package" })).toThrow(/takes ids/)
		expect(() => scans.tracesToAny([pkg as never], { via: "assignment.package" })).toThrow(/takes ids/)
	})
})
