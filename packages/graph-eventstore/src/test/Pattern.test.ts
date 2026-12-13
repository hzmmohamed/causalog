// QL07: `Query.describe` prints a query's sources as a Cypher/GQL pattern and its fold as the `RETURN`, by the
// rules of `docs/architecture/reducers.md` §7.1. The company queries' printouts are pinned against the note
// itself in `examples/company/test/describe.test.ts`; these cover the rules the company does not use.
import { DateTime, Schema as S } from "effect"
import { describe, expect, it } from "vitest"

import { queryKit } from "../Query.js"
import { shipping } from "./fluentFixture.js"

const { Query, Filter, Id } = queryKit(shipping)

const LIST = "RETURN e ORDER BY e.occurredAt, e.id   // list: each e mapped in TypeScript"

describe("Query.describe (QL07)", () => {
	it("prints anyRole as -[*]-> and a union backlink's ends as a label disjunction", () => {
		const q = Query.make("Q", {
			description: "q",
			params: { account: Id("AccountOpened"), pkg: Id("PackageRegistered") },
			sources: ({ account, pkg }) =>
				Filter.or(
					Filter.tag("ShiftStarted").tracesTo(account, { anyRole: "AccountOpened" }),
					Filter.tag("NoteAdded").tracesTo(pkg, { via: "subject" })
				),
			fold: (f) => f.count(),
		})
		expect(Query.describe(q)).toBe(
			[
				"CALL {",
				"  MATCH (e:ShiftStarted)-[*]->(:AccountOpened {id: $account}) RETURN e",
				"  UNION MATCH (e:NoteAdded)-[:subject]->(:PackageRegistered|DepotOpened {id: $pkg}) RETURN e",
				"}",
				"RETURN count(e)",
			].join("\n")
		)
	})

	it("prints several lineages on one leaf as one comma pattern sharing e", () => {
		const q = Query.make("Q", {
			description: "q",
			params: { pkg: Id("PackageRegistered"), depot: Id("DepotOpened") },
			sources: ({ pkg, depot }) =>
				Filter.tag("PackageScanned")
					.tracesTo(pkg, { via: "assignment.package" })
					.tracesTo(depot, { via: "shift.courier.depot" }),
			fold: (f) => f.exists(),
		})
		expect(Query.describe(q)).toBe(
			"MATCH (e:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg}), " +
				"(e)-[:shift]->(:ShiftStarted)-[:courier]->(:CourierOnboarded)-[:depot]->(:DepotOpened {id: $depot})\n" +
				"RETURN count(e) > 0"
		)
	})

	it("prints .only, .where and a JSON Logic predicate on the selected node", () => {
		const q = Query.make("Q", {
			description: "q",
			params: { pkg: Id("PackageRegistered"), ref: S.String },
			sources: ({ pkg, ref }) =>
				Filter.tag("PackageRegistered", {
					payload: { or: [{ ">": [{ var: "weight" }, 20] }, { "!": { in: [{ var: "ref" }, ["a", "b"]] } }] },
				})
					.only(pkg)
					.where({ ref }),
			fold: (f) => f.list((e) => e.id),
		})
		expect(Query.describe(q)).toBe(
			"MATCH (e:PackageRegistered {id: $pkg, ref: $ref}) WHERE e.weight > 20 OR NOT (e.ref IN ['a', 'b'])\n" + LIST
		)
	})

	it("prints several ids as IN, and a window on occurredAt", () => {
		const from = DateTime.makeUnsafe("2026-01-01T00:00:00Z")
		const q = Query.make("Q", {
			description: "q",
			params: { a: Id("PackageRegistered"), b: Id("PackageRegistered") },
			sources: ({ a, b }) => Filter.tag("PackageRegistered", { occurredAt: { from } }).only(a, b),
			fold: (f) => f.count(),
		})
		expect(Query.describe(q)).toBe(
			"MATCH (e:PackageRegistered) WHERE e.id IN [$a, $b] AND e.occurredAt >= datetime('2026-01-01T00:00:00.000Z')\n" +
				"RETURN count(e)"
		)
	})

	it("prints a window given as parameters as $from and $to", () => {
		const q = Query.make("Q", {
			description: "q",
			params: S.Struct({ from: S.DateTimeUtc, to: S.DateTimeUtc }),
			sources: ({ from, to }) => Filter.tag("DepotOpened", { occurredAt: { from, to } }),
			fold: (f) => f.count(),
		})
		expect(Query.describe(q)).toBe(
			"MATCH (e:DepotOpened) WHERE e.occurredAt >= $from AND e.occurredAt < $to\nRETURN count(e)"
		)
	})

	it("prints Filter.and as the legs of both on one e, and drops pairs of different tags", () => {
		const q = Query.make("Q", {
			description: "q",
			params: { pkg: Id("PackageRegistered"), account: Id("AccountOpened") },
			sources: ({ pkg, account }) =>
				Filter.and(
					Filter.tag(["PackageScanned", "ShiftStarted"]).tracesTo(account, { anyRole: "AccountOpened" }),
					Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })
				),
			fold: (f) => f.count(),
		})
		expect(Query.describe(q)).toBe(
			"MATCH (e:PackageScanned)-[*]->(:AccountOpened {id: $account}), " +
				"(e)-[:assignment]->(:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg})\n" +
				"RETURN count(e)"
		)
	})

	it("prints Filter.and of one tag as one MATCH", () => {
		const q = Query.make("Q", {
			description: "q",
			params: { pkg: Id("PackageRegistered") },
			sources: ({ pkg }) =>
				Filter.and(
					Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" }),
					Filter.tag("PackageScanned").where({ at: "Hub" })
				),
			fold: (f) => f.count(),
		})
		expect(Query.describe(q)).toBe(
			"MATCH (e:PackageScanned {at: 'Hub'})-[:assignment]->(:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg})\n" +
				"RETURN count(e)"
		)
	})

	it("prints reduce as an opaque call, and quotes a parameter named by a keyword", () => {
		const q = Query.make("Q", {
			description: "q",
			params: { match: Id("DepotOpened") },
			sources: (params) => Filter.tag("CourierOnboarded").tracesTo(params.match, { via: "depot" }),
			fold: (f) => f.reduce(0, (n) => n + 1),
		})
		expect(Query.describe(q)).toBe(
			"MATCH (e:CourierOnboarded)-[:depot]->(:DepotOpened {id: $`match`})\n" +
				"WITH e ORDER BY e.occurredAt, e.id RETURN reduce(s = init, x IN collect(e) | step(s, x))   // reduce: opaque"
		)
	})

	it("says so, rather than failing, when the sources compute with a parameter's value", () => {
		const q = Query.make("Q", {
			description: "q",
			params: { day: S.String },
			sources: ({ day }) => Filter.tag("ShiftStarted").where({ day: day.toUpperCase().slice(0, 999) }),
			fold: (f) => f.count(),
		})
		// A string method on a stand-in still gives a string: what can be printed is printed.
		expect(Query.describe(q)).toContain("MATCH (e:ShiftStarted {day: ")
		const broken = Query.make("Broken", {
			description: "q",
			params: { n: S.Number },
			sources: ({ n }) => {
				if (typeof n !== "number") throw new Error("not a number")
				return Filter.tag("ShiftStarted")
			},
			fold: (f) => f.count(),
		})
		expect(Query.describe(broken)).toBe(
			"// Broken: its sources compute with a parameter's value, so they print only for given parameters"
		)
	})
})
