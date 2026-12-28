/**
 * #500 (API G4d): the filter's and the query's shapes. `Filter.tag` takes its tags as arguments (FL-2), its
 * options become narrowings (`.where` with operators, `.within`, `.wherePredicate`), an answer says its
 * position and is accepted as `upTo` and `after` (QR-4), and the kit prints a query with `Query.toCypher`
 * (QR-7). FL-5's `{ anyRole: true }` is not done (D-1): a brand is erased at run time, so the ancestor's tag
 * stays the caller's.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { filterMatcher } from "../FilterMatch.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import { describe as cypherOf } from "../Pattern.js"
import * as Queries from "../Queries.js"
import { Filter as ShippingFilter, shipping } from "./fluentFixture.js"
import { libraryRegistry, seedLibrary } from "./libraryFixture.js"

import type { MatchableEvent } from "../FilterMatch.js"
import type { FilterExpr, FilterOr, LineageEventFilter } from "../LineageEventFilter.js"

const { Query, Filter, Id } = Model.kit(libraryRegistry)

/** A book's loans, counted. */
const Loans = Query.make("Loans", {
	description: "How many times a book was loaned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

/** The leaf a one-tag filter is. */
const leafOf = <F extends FilterExpr<typeof shipping>>(filter: F): LineageEventFilter<typeof shipping> => {
	if (filter._tag !== "LineageEventFilter") throw new Error(`not a leaf: ${filter._tag}`)
	return filter as never
}

/** The leaves of a filter over several tags. */
const leavesOf = (filter: { readonly _tag: string }): ReadonlyArray<LineageEventFilter<never>> => {
	if (filter._tag !== "FilterOr") throw new Error(`not an or: ${filter._tag}`)
	return (filter as FilterOr<never>).filters as never
}

/** The tags an `or` names. */
const eventTagsOf = (filter: object): unknown => (filter as { readonly eventTags?: unknown }).eventTags

/** A package registration as the matcher reads it. */
const registered = (ref: string, weight: number): MatchableEvent => ({
	id: ref,
	tag: "PackageRegistered",
	occurredAt: 0,
	payload: { ref, weight },
	ancestors: [],
})

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/** The repository's tracked files. */
const tracked = (): ReadonlyArray<string> =>
	execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\0")
		.filter((path) => path !== "")

/** Whether a repository path is shipped text, as `ShippedText.test.ts` counts it. */
const shipped = (path: string): boolean =>
	(/^packages\/[^/]+\/src\//.test(path) && !/^packages\/[^/]+\/src\/test\//.test(path)) ||
	/^packages\/[^/]+\/README\.md$/.test(path) ||
	/^packages\/[^/]+\/package\.json$/.test(path) ||
	path.startsWith("packages/create-causalog/files/") ||
	path.startsWith("examples/") ||
	(path.startsWith("docs-site/") && !path.startsWith("docs-site/.vitepress/cache/") && !path.startsWith("docs-site/reference/")) ||
	path === "README.md"

/** Each match of `pattern` (global, across lines) in `files`, as `path:line: text` of the line it starts on. */
const matchesOf = (
	pattern: RegExp,
	files: ReadonlyArray<{ readonly path: string; readonly text: string }>
): Array<string> =>
	files.flatMap(({ path, text }) =>
		[...text.matchAll(pattern)].map((match) => {
			const line = text.slice(0, match.index).split("\n").length
			return `${path}:${line}: ${text.split("\n")[line - 1]!.trim()}`
		})
	)

/** An array of tags given to `.tag(`, the kit's or the registry-first function's. */
const TAG_ARRAY = /\.tag\(\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?\[/g
const QUERY_DESCRIBE = /Query\.describe\b/g

describe("#500: filter and query shapes", () => {
	it.effect.fails("#500: Filter.tag takes its tags as arguments, any of them", () =>
		Effect.gen(function* () {
			// @ts-expect-error #500: not built yet
			const two = Filter.tag("BookLoaned", "BookReturned")
			expect(two._tag).toBe("FilterOr")
			expect(eventTagsOf(two)).toEqual(["BookLoaned", "BookReturned"])
			expect(leavesOf(two)).toEqual([
				makeLineageEventFilter(libraryRegistry, "BookLoaned"),
				makeLineageEventFilter(libraryRegistry, "BookReturned"),
			])

			// @ts-expect-error #500: not built yet
			const three = Filter.tag("BookAdded", "MemberRegistered", "BookLoaned")
			expect(leavesOf(three).map((leaf) => leaf.eventTag)).toEqual(["BookAdded", "MemberRegistered", "BookLoaned"])
			expect(leavesOf(three)).toEqual([
				makeLineageEventFilter(libraryRegistry, "BookAdded"),
				makeLineageEventFilter(libraryRegistry, "MemberRegistered"),
				makeLineageEventFilter(libraryRegistry, "BookLoaned"),
			])

			// On a store: the loan and its return, by the book they trace to.
			const { book, loan } = yield* seedLibrary
			const store = yield* EventStore
			const { ids } = yield* store.append(
				DraftEventChain.make(libraryRegistry).add("returned", {
					tag: "BookReturned",
					payload: {},
					backlinks: { loan },
				})
			)
			// @ts-expect-error #500: not built yet
			const ofBook = Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { anyRole: "BookAdded" })
			for (const leaf of leavesOf(ofBook)) expect(leaf.lineage).toEqual({ BookAdded: { ids: [book], anyRole: true } })
			const events = Array.from(yield* Stream.runCollect(yield* store.query(ofBook)))
			expect(events.map((event) => event.id).sort()).toEqual([loan, ids.returned].sort())
			expect(events.map((event) => event.tag).sort()).toEqual(["BookLoaned", "BookReturned"])
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.fails("#500: where takes a value or a comparison for each field, as the JSON Logic the stores evaluate", () => {
		// @ts-expect-error #500: not built yet
		const heavy = ShippingFilter.tag("PackageRegistered").where({ weight: { gt: 20 } })
		expect(leafOf(heavy).payloadPredicate).toEqual({ ">": [{ var: "weight" }, 20] })
		// @ts-expect-error #500: not built yet
		const light = ShippingFilter.tag("PackageRegistered").where({ ref: "P-1", weight: { lte: 5 } })
		expect(leafOf(light).payloadPredicate).toEqual({
			and: [{ "==": [{ var: "ref" }, "P-1"] }, { "<=": [{ var: "weight" }, 5] }],
		})
		// @ts-expect-error #500: not built yet
		const between = ShippingFilter.tag("PackageRegistered").where({ weight: { gte: 2, lt: 10 } })
		expect(leafOf(between).payloadPredicate).toEqual({
			and: [{ ">=": [{ var: "weight" }, 2] }, { "<": [{ var: "weight" }, 10] }],
		})

		// What the stores evaluate: the reference matcher.
		expect(filterMatcher(heavy)(registered("P-1", 21))).toBe(true)
		expect(filterMatcher(heavy)(registered("P-2", 20))).toBe(false)
		// @ts-expect-error #500: not built yet
		const among = filterMatcher(ShippingFilter.tag("PackageRegistered").where({ ref: { in: ["P-1", "P-2"] } }))
		expect(among(registered("P-2", 1))).toBe(true)
		expect(among(registered("P-3", 1))).toBe(false)
		// @ts-expect-error #500: not built yet
		const other = filterMatcher(ShippingFilter.tag("PackageRegistered").where({ ref: { ne: "P-1" } }))
		expect(other(registered("P-2", 1))).toBe(true)
		expect(other(registered("P-1", 1))).toBe(false)

		// Equality stays as it is.
		expect(leafOf(ShippingFilter.tag("PackageRegistered").where({ ref: "P-1", weight: 2 })).payloadPredicate).toEqual({
			and: [{ "==": [{ var: "ref" }, "P-1"] }, { "==": [{ var: "weight" }, 2] }],
		})
	})

	it.fails("#500: within narrows by a window on occurredAt, and wherePredicate takes JSON Logic", () => {
		const from = DateTime.makeUnsafe("2026-12-24T10:00:00Z")
		const to = DateTime.makeUnsafe("2026-12-24T11:00:00Z")
		// @ts-expect-error #500: not built yet
		const window = ShippingFilter.tag("PackageRegistered").within({ from, to })
		expect(window).toEqual(makeLineageEventFilter(shipping, "PackageRegistered", { occurredAt: { from, to } }))

		// @ts-expect-error #500: not built yet
		const both = ShippingFilter.tag("PackageRegistered", "DepotOpened").within({ from })
		expect(leavesOf(both).map((leaf) => [leaf.eventTag, leaf.occurredAt])).toEqual([
			["PackageRegistered", { from }],
			["DepotOpened", { from }],
		])
		// Every narrowing holds: two windows are their intersection.
		// @ts-expect-error #500: not built yet
		const twice = ShippingFilter.tag("PackageRegistered").within({ from }).within({ to })
		expect(leafOf(twice).occurredAt).toEqual({ from, to })

		// @ts-expect-error #500: not built yet
		const raw = ShippingFilter.tag("PackageRegistered").wherePredicate({ ">": [{ var: "weight" }, 1] }).where({ ref: "P-1" })
		expect(leafOf(raw).payloadPredicate).toEqual({
			and: [{ ">": [{ var: "weight" }, 1] }, { "==": [{ var: "ref" }, "P-1"] }],
		})
	})

	it.effect.fails("#500: an answer says its position, and an answer or a command's result is accepted as upTo and after", () =>
		Effect.gen(function* () {
			const { book } = yield* seedLibrary
			const first = yield* Queries.run(Loans, { book })
			expect(first.value).toBe(1)
			// @ts-expect-error #500: not built yet
			expect(typeof first.position).toBe("string")
			expect("frontier" in first).toBe(false)

			// A second member's loan of the book (one fact per book and member).
			const store = yield* EventStore
			const second = yield* store.append(
				DraftEventChain.make(libraryRegistry)
					.add("member", { tag: "MemberRegistered", payload: { name: "Tom" }, backlinks: {} })
					.add("loan", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book, member: ctx.refs.member } }))
			)

			// @ts-expect-error #500: not built yet
			const asOfFirst = yield* Queries.run(Loans, { book }, { upTo: first })
			expect(asOfFirst.value).toBe(1)
			// @ts-expect-error #500: not built yet
			expect(asOfFirst.position).toBe(first.position)
			// @ts-expect-error #500: not built yet
			expect((yield* Queries.run(Loans, { book }, { upTo: second })).value).toBe(2)
			// @ts-expect-error #500: not built yet
			expect((yield* Queries.run(Loans, { book }, { after: first })).value).toBe(2)
			const now = yield* Queries.run(Loans, { book })
			expect(now.value).toBe(2)
			// @ts-expect-error #500: not built yet
			expect(now.position).toBe(second.position)

			const [watched] = Array.from(yield* Stream.runCollect(Queries.watch(Loans, { book }).pipe(Stream.take(1))))
			expect(watched!.value).toBe(2)
			// @ts-expect-error #500: not built yet
			expect(watched!.position).toBe(second.position)
			expect("frontier" in watched!).toBe(false)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.fails("#500: the kit prints a query as Cypher with Query.toCypher", () => {
		const Metis = Query.make("Metis", {
			description: "How many books are titled Metis.",
			params: {},
			sources: () => Filter.tag("BookAdded").where({ title: "Metis" }),
			fold: (f) => f.count(),
		})
		// @ts-expect-error #500: not built yet
		const loans = Query.toCypher(Loans)
		expect(loans).toBe(cypherOf(Loans))
		// @ts-expect-error #500: not built yet
		const metis = Query.toCypher(Metis)
		expect(metis).toBe(cypherOf(Metis))
		expect(metis).not.toBe(loans)
		expect("describe" in Query).toBe(false)
		expect("toCypher" in Query).toBe(true)
	})

	it.fails("#500: the shipped text writes several tags as arguments and prints with toCypher", () => {
		// The matcher reports planted lines, so an empty result below is not a matcher that matches nothing.
		const planted = [{ path: "planted.ts", text: 'const a = 1\nFilter.tag(["A", "B"])\nQuery.describe(q)\n' }]
		expect(matchesOf(TAG_ARRAY, planted)).toEqual(['planted.ts:2: Filter.tag(["A", "B"])'])
		expect(matchesOf(QUERY_DESCRIBE, planted)).toEqual(["planted.ts:3: Query.describe(q)"])
		// Across lines, and with the registry first.
		expect(matchesOf(TAG_ARRAY, [{ path: "p.ts", text: "Filter.tag(\n\tregistry,\n\t[\"A\"]\n)" }])).toEqual([
			"p.ts:1: Filter.tag(",
		])

		const paths = tracked().filter((path) => shipped(path) || path === "packages/causalog/AGENTS.md")
		// The walk reaches each listed place, so an empty result is not an empty walk.
		for (const prefix of ["packages/causalog/src/", "packages/testing/src/", "packages/api/src/", "examples/", "docs-site/"])
			expect(paths.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		expect(paths).toContain("packages/causalog/AGENTS.md")
		const files = paths.flatMap((path) => {
			const text = readFileSync(join(root, path), "utf8")
			return text.includes("\0") ? [] : [{ path, text }]
		})
		expect({ tagArrays: matchesOf(TAG_ARRAY, files), queryDescribe: matchesOf(QUERY_DESCRIBE, files) }).toEqual({
			tagArrays: [],
			queryDescribe: [],
		})
	})

	it("#500: the core's module comments name the kit as Model.kit, never queryKit", () => {
		const paths = tracked().filter(
			(path) => /^packages\/causalog\/src\/.*\.ts$/.test(path) && !path.startsWith("packages/causalog/src/test/")
		)
		expect(paths.length).toBeGreaterThanOrEqual(50)
		expect(paths).toContain("packages/causalog/src/Query.ts")
		expect(paths).toContain("packages/causalog/src/Model.ts")
		const named = paths.flatMap((path) =>
			readFileSync(join(root, path), "utf8")
				.split("\n")
				.flatMap((line, i) => (/^\s*(\*|\/\/)/.test(line) && /queryKit\(/.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []))
		)
		expect(named).toEqual([])
	})
})
