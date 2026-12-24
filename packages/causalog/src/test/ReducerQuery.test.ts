// QL03a: reducers in queries. What `Model.make` says about a fold (`QueryFoldUnanalysed`, `ReducerPathMissing`),
// what a fingerprint hashes (DR-76: a data fold's spec and the read tags' revisions; 0.1's folds unchanged), how a
// reducer prints (`reducers.md` §7.1), and `Queries.run`'s witnesses and fold cache with reducers.
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option, Schema as S } from "effect"

import { queryFingerprint } from "../Deployment.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { FoldCache } from "../FoldCache.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import { queryKit } from "../Query.js"
import { shipping } from "./fluentFixture.js"
import { BOOK, libraryRegistry, MARY } from "./libraryFixture.js"

const { Query, Filter, Id } = queryKit(shipping)

const scansOf = (pkg: never) => Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })

describe("Model.make on reducer folds", () => {
	it("warns QueryFoldUnanalysed on a reduce, not on a list or a reducer", () => {
		const reduce = Query.make("R", { description: "r", params: {}, sources: () => Filter.tag("PackageRegistered"), fold: (f) => f.reduce(0, (n) => n + 1), bound: { events: 1 } })
		const list = Query.make("L", { description: "l", params: {}, sources: () => Filter.tag("PackageRegistered"), fold: (f) => f.list((e) => e.id), bound: { events: 1 } })
		const reducer = Query.make("S", { description: "s", params: {}, sources: () => Filter.tag("PackageRegistered"), fold: (f) => f.max("PackageRegistered", "payload.weight"), bound: { events: 1 } })
		const model = Model.make("M", { events: shipping, commands: [], queries: [reduce, list, reducer] })
		expect(model.warnings.map((w) => [w._tag, w.query])).toEqual([["QueryFoldUnanalysed", "R"]])
	})

	it("refuses a groupBy whose inner reducer reads a tag with no path, or a path that does not reach the key", () => {
		const noPath = Query.make("NoPath", {
			description: "x",
			params: {},
			sources: () => Filter.tag(["PackageScanned", "PackageAssigned"]),
			fold: (f) => f.groupBy("PackageRegistered", { PackageAssigned: "package" }, { scans: f.count("PackageScanned") }),
			bound: { events: 1 },
		})
		const tagless = Query.make("Tagless", {
			description: "x",
			params: {},
			sources: () => Filter.tag(["PackageScanned", "PackageAssigned"]),
			fold: (f) => f.groupBy("PackageRegistered", { PackageAssigned: "package" }, f.count()),
			bound: { events: 1 },
		})
		const wrong = Query.make("Wrong", {
			description: "x",
			params: {},
			sources: () => Filter.tag("PackageAssigned"),
			// The type would refuse this path; a cast stands in for a registry the type cannot see.
			fold: (f) => f.groupBy("DepotOpened", { PackageAssigned: "package" as never }, f.count()),
			bound: { events: 1 },
		})
		const fine = Query.make("Fine", {
			description: "x",
			params: {},
			sources: () => Filter.tag(["PackageScanned", "PackageAssigned"]),
			fold: (f) =>
				f.groupBy("PackageRegistered", { PackageAssigned: "package", PackageScanned: "assignment.package" }, f.count()),
			bound: { events: 1 },
		})
		const problems = (query: typeof noPath | typeof tagless | typeof wrong | typeof fine) => {
			try {
				Model.make("M", { events: shipping, commands: [], queries: [query] })
				return []
			} catch (e) {
				return (e as Model.ModelInvalid).problems.map((p) => [p._tag, "tag" in p ? p.tag : ""])
			}
		}
		expect(problems(noPath)).toEqual([["ReducerPathMissing", "PackageScanned"]])
		expect(problems(tagless)).toEqual([["ReducerPathMissing", "PackageScanned"]])
		expect(problems(wrong)).toEqual([["ReducerPathMissing", "PackageAssigned"]])
		expect(problems(fine)).toEqual([])
	})
})

describe("fingerprints of reducer folds (DR-76)", () => {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- every fold kind, one helper
	const make = (fold: (f: any) => any) =>
		Query.make("F", { description: "f", params: { pkg: Id("PackageRegistered") }, sources: ({ pkg }) => scansOf(pkg as never), fold })

	it("leaves 0.1's folds as they were, and hashes a data fold's spec", () => {
		const exists = queryFingerprint(make((f) => f.exists()))
		expect(queryFingerprint(make((f) => f.count()))).toBe(exists)
		expect(queryFingerprint(make((f) => f.list((e: { readonly id: string }) => e.id)))).toBe(exists)
		expect(queryFingerprint(make((f) => f.reduce(0, (n: number) => n)))).toBe(exists)
		const latest = queryFingerprint(make((f) => f.latest("PackageScanned", "payload.at")))
		expect(latest).not.toBe(exists)
		expect(queryFingerprint(make((f) => f.latest("PackageScanned", "payload.at")))).toBe(latest)
		expect(queryFingerprint(make((f) => f.latest("PackageScanned", "payload.by")))).not.toBe(latest)
		expect(queryFingerprint(make((f) => f.first("PackageScanned", "payload.at")))).not.toBe(latest)
		const rows = queryFingerprint(make((f) => f.list({ at: "payload.at" })))
		expect(rows).not.toBe(exists)
		expect(queryFingerprint(make((f) => f.list({ at: "payload.by" })))).not.toBe(rows)
	})

	it("hashes the revision count of each tag the sources read", () => {
		const revised = shipping.revisePayload("PackageScanned", {
			payload: S.Struct({ at: S.String, by: S.String, note: S.optional(S.String) }),
			upcast: (old) => old,
		})
		const kit = queryKit(revised)
		const scans = (pkg: never) => kit.Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })
		const before = queryFingerprint(make((f) => f.latest("PackageScanned", "payload.at")))
		const after = queryFingerprint(
			kit.Query.make("F", { description: "f", params: { pkg: kit.Id("PackageRegistered") }, sources: ({ pkg }) => scans(pkg as never), fold: (f) => f.latest("PackageScanned", "payload.at") })
		)
		expect(after).not.toBe(before)
		// A function fold hashes no revisions: it is never kept beyond one process instead.
		const list = queryFingerprint(make((f) => f.list((e: { readonly id: string }) => e.id)))
		const listAfter = queryFingerprint(
			kit.Query.make("F", { description: "f", params: { pkg: kit.Id("PackageRegistered") }, sources: ({ pkg }) => scans(pkg as never), fold: (f) => f.list((e) => e.id) })
		)
		expect(listAfter).toBe(list)
	})
})

describe("Query.describe of reducers (§7.1)", () => {
	it("prints a record with CASE per tag, exclude as NOT EXISTS, a parents leg, and the legend", () => {
		const q = Query.make("Q", {
			description: "q",
			params: { pkg: Id("PackageRegistered") },
			sources: ({ pkg }) =>
				Filter.or(Filter.tag("PackageAssigned").tracesTo(pkg, { via: "package" }), scansOf(pkg as never)),
			fold: (f) =>
				f.all({
					scans: f.count("PackageScanned"),
					by: f.set("PackageScanned", "payload.by"),
					courier: f.latest("PackageAssigned", "parents.courier").exclude("PackageScanned", "assignment"),
					any: f.exists(),
				}),
		})
		expect(Query.describe(q)).toBe(
			[
				"CALL {",
				"  MATCH (e:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg}) RETURN e",
				"  UNION MATCH (e:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg}) RETURN e",
				"}",
				"OPTIONAL MATCH (e)-[:courier]->(courier)",
				"RETURN count(CASE WHEN e:PackageScanned THEN e END) AS scans, collect(DISTINCT CASE WHEN e:PackageScanned THEN e.`by` END) AS `by`, " +
					"latest(CASE WHEN e:PackageAssigned AND NOT EXISTS { (:PackageScanned)-[:assignment]->(e) } THEN courier.id END) AS courier, count(e) > 0 AS any",
				"// latest(x), first(x): x of the row with the greatest, least (e.occurredAt, e.id)",
			].join("\n")
		)
	})

	it("prints groupBy's key leg, in the MATCH for one path and coalesced for several", () => {
		const one = Query.make("One", {
			description: "q",
			params: {},
			sources: () => Filter.tag("PackageScanned"),
			fold: (f) => f.groupBy("PackageRegistered", { PackageScanned: "assignment.package" }, f.max("PackageScanned", "payload.at")),
		})
		expect(Query.describe(one)).toBe(
			[
				"MATCH (e:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(k:PackageRegistered)",
				"RETURN k.id AS key, max(e.at) AS value",
			].join("\n")
		)
		const several = Query.make("Several", {
			description: "q",
			params: {},
			sources: () => Filter.tag(["PackageScanned", "PackageAssigned"]),
			fold: (f) =>
				f.groupBy(
					"PackageRegistered",
					{ PackageScanned: "assignment.package", PackageAssigned: "package" },
					{ scans: f.count("PackageScanned"), assigned: f.exists("PackageAssigned") }
				),
		})
		expect(Query.describe(several)).toBe(
			[
				"CALL {",
				"  MATCH (e:PackageScanned) RETURN e",
				"  UNION MATCH (e:PackageAssigned) RETURN e",
				"}",
				"OPTIONAL MATCH (e:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(k1:PackageRegistered)",
				"OPTIONAL MATCH (e:PackageAssigned)-[:package]->(k2:PackageRegistered)",
				"WITH e, coalesce(k1, k2) AS k WHERE k IS NOT NULL",
				"RETURN k.id AS key, count(CASE WHEN e:PackageScanned THEN e END) AS scans, count(CASE WHEN e:PackageAssigned THEN e END) > 0 AS assigned",
			].join("\n")
		)
	})

	it("prints a list of selectors as its rows, in order", () => {
		const q = Query.make("Rows", {
			description: "q",
			params: { pkg: Id("PackageRegistered") },
			sources: ({ pkg }) => scansOf(pkg as never),
			fold: (f) => f.list({ at: "payload.at", shift: "parents.shift" }),
		})
		expect(Query.describe(q)).toBe(
			[
				"MATCH (e:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg}), (e)-[:shift]->(shift)",
				"RETURN e.at AS at, shift.id AS shift ORDER BY e.occurredAt, e.id",
			].join("\n")
		)
	})
})

describe("Queries.run with reducers", () => {
	const seed = Effect.gen(function* () {
		const store = yield* EventStore
		const { ids } = yield* store.append(
			DraftEventChain.create(shipping)
				.add("pkg", { tag: "PackageRegistered", payload: { ref: "P", weight: 2 }, backlinks: {} })
				.add("depot", { tag: "DepotOpened", payload: { name: "D" }, backlinks: {} })
				.add("account", { tag: "AccountOpened", payload: { email: "a@b" }, backlinks: {} })
				.add("courier", (c) => ({ tag: "CourierOnboarded", payload: { name: "C" }, backlinks: { depot: c.refs.depot, account: c.refs.account } }))
				.add("assign", (c) => ({ tag: "PackageAssigned", payload: {}, backlinks: { package: c.refs.pkg, courier: c.refs.courier } }))
				.add("shift", (c) => ({ tag: "ShiftStarted", payload: { day: "Mon" }, backlinks: { courier: c.refs.courier, supervisor: c.refs.account } }))
				.add("scan1", (c) => ({ tag: "PackageScanned", payload: { at: "hub", by: "x" }, backlinks: { assignment: c.refs.assign, shift: c.refs.shift } }))
				.add("scan2", (c) => ({ tag: "PackageScanned", payload: { at: "door", by: "y" }, backlinks: { assignment: c.refs.assign, shift: c.refs.shift } }))
		)
		return ids
	})

	const ScanPlaces = Query.make("ScanPlaces", {
		description: "q",
		params: { pkg: Id("PackageRegistered") },
		sources: ({ pkg }) => scansOf(pkg as never),
		fold: (f) => f.all({ n: f.count(), places: f.set("PackageScanned", "payload.at") }),
	})
	const ScansPerPackage = Query.make("ScansPerPackage", {
		description: "q",
		params: {},
		sources: () => Filter.tag("PackageScanned"),
		fold: (f) => f.groupBy("PackageRegistered", { PackageScanned: "assignment.package" }, f.count()),
	})

	it.effect("explains an answer with its witness, and reads a groupBy's ancestors itself", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const answer = yield* Queries.run(ScanPlaces, { pkg: ids.pkg }, { explain: true })
			expect(answer.value).toEqual({ n: 2, places: ["door", "hub"] })
			expect(answer.witness?._tag).toBe("Fields")
			const grouped = yield* Queries.run(ScansPerPackage, {})
			expect(grouped.value).toEqual({ [ids.pkg]: 2 })
			const listed = yield* Queries.run(
				Query.make("L", { description: "l", params: {}, sources: () => Filter.tag("PackageScanned"), fold: (f) => f.list((e) => e.id) }),
				{},
				{ explain: true }
			)
			expect(listed.witness).toEqual({ _tag: "Folded", ids: listed.value })
		}).pipe(Effect.provide(Memory.layer(shipping)))
	)

	it("derives the answer's schema: an Option is null on the wire (DR-77)", () => {
		const q = Query.make("Wire", {
			description: "w",
			params: {},
			sources: () => Filter.tag("PackageScanned"),
			fold: (f) => f.all({ n: f.count(), last: f.latest("PackageScanned", "payload.at"), at: f.max("PackageScanned", "occurredAt") }),
		})
		const encode = S.encodeUnknownSync(q.answer as S.Codec<unknown, unknown>)
		expect(encode({ n: 0, last: Option.none(), at: Option.none() })).toEqual({ n: 0, last: null, at: null })
		expect(encode({ n: 1, last: Option.some("hub"), at: Option.some(DateTime.makeUnsafe(0)) })).toEqual({
			n: 1,
			last: "hub",
			at: "1970-01-01T00:00:00.000Z",
		})
		expect(Query.make("Fn", { description: "f", params: {}, sources: () => Filter.tag("PackageScanned"), fold: (f) => f.list((e) => e.id) }).answer).toBeUndefined()
	})

	it.effect("keeps a reducer's state in a fold cache and advances it", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const cache = FoldCache.makeMemory()
			const first = yield* Queries.run(ScansPerPackage, {}).pipe(Effect.provideService(FoldCache, cache))
			expect(first.value).toEqual({ [ids.pkg]: 2 })
			const store = yield* EventStore
			yield* store.append(
				DraftEventChain.create(shipping).add({ tag: "PackageScanned", payload: { at: "van", by: "z" }, backlinks: { assignment: ids.assign, shift: ids.shift } })
			)
			const second = yield* Queries.run(ScansPerPackage, {}).pipe(Effect.provideService(FoldCache, cache))
			expect(second.value).toEqual({ [ids.pkg]: 3 })
		}).pipe(Effect.provide(Memory.layer(shipping)))
	)
})

describe("#367: backlinks.<key> selectors", () => {
	const library = Model.kit(libraryRegistry)
	const ALI = { name: "Ali" }
	const BOOK2 = { title: "The Death and Life of Great American Cities", isbn: "978-0679741954" }
	const at = (second: number) => DateTime.makeUnsafe(`2026-01-01T00:00:0${second}Z`)

	/** Two books, Mary and Ali; Mary borrows both, then Ali borrows the first. */
	const seedLoans = Effect.gen(function* () {
		const store = yield* EventStore
		const { ids } = yield* store.append(
			DraftEventChain.create(libraryRegistry)
				.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {}, occurredAt: at(0) })
				.add("book2", { tag: "BookAdded", payload: BOOK2, backlinks: {}, occurredAt: at(0) })
				.add("mary", { tag: "MemberRegistered", payload: MARY, backlinks: {}, occurredAt: at(0) })
				.add("ali", { tag: "MemberRegistered", payload: ALI, backlinks: {}, occurredAt: at(0) })
				.add("loan1", (c) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: c.refs.book, member: c.refs.mary }, occurredAt: at(1) }))
				.add("loan2", (c) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: c.refs.book2, member: c.refs.mary }, occurredAt: at(2) }))
				.add("loan3", (c) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: c.refs.book, member: c.refs.ali }, occurredAt: at(3) }))
		)
		return ids
	})

	it.effect.fails("#367: a fold selects a backlink as backlinks.<key>", () =>
		Effect.gen(function* () {
			const ids = yield* seedLoans
			// @ts-expect-error #367: not built yet
			const Borrowers = library.Query.make("Borrowers", { description: "q", params: {}, sources: () => library.Filter.tag("BookLoaned"), fold: (f) => f.all({ last: f.latest("BookLoaned", "backlinks.member"), members: f.set("BookLoaned", "backlinks.member") }) })
			const borrowers = yield* Queries.run(Borrowers, {})
			expect(borrowers.value).toEqual({ last: Option.some(ids.ali), members: [ids.mary, ids.ali].sort() })

			// Second set: a list of rows, one per loan, each naming its book.
			// @ts-expect-error #367: not built yet
			const LoanRows = library.Query.make("LoanRows", { description: "q", params: {}, sources: () => library.Filter.tag("BookLoaned"), fold: (f) => f.list({ loan: "id", book: "backlinks.book" }) })
			const rows = (yield* Queries.run(LoanRows, {})).value as ReadonlyArray<{ readonly loan: string; readonly book: string }>
			expect([...rows].sort((a, b) => (a.loan < b.loan ? -1 : 1))).toEqual(
				[
					{ loan: ids.loan1, book: ids.book },
					{ loan: ids.loan2, book: ids.book2 },
					{ loan: ids.loan3, book: ids.book },
				].sort((a, b) => (a.loan < b.loan ? -1 : 1))
			)

			// The old prefix is refused when the query is defined, and the message names the new one.
			expect(() =>
				library.Query.make("OldPrefix", {
					description: "q",
					params: {},
					sources: () => library.Filter.tag("BookLoaned"),
					// The type refuses the old prefix; a cast stands in for code written before the rename.
					fold: (f) => f.latest("BookLoaned", "parents.member" as never),
				})
			).toThrow(/backlinks\.<key>/)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})
