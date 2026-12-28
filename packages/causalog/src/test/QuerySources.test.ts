/**
 * #503 (QR-2): one form for a query's sources. Sources are a function of the parameters; `Query.make` detects the
 * template by calling it once with the parameters' slots, so the query's shape is read without parameters
 * (`Footprint.of`, a command's footprint) while a run still calls the author's function. Sources that read a
 * parameter's value have no template and stay probed; `{ template }` is refused; under the shadow read a function
 * that differs from its detected template dies naming the query. The shipped text writes the one form.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Schema as S } from "effect"

import * as Footprint from "../Footprint.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import * as SourceTemplate from "../SourceTemplate.js"
import { libraryRegistry, seedLibrary } from "./libraryFixture.js"

import type { FilterExpr } from "../LineageEventFilter.js"
import type { SealedEventRegistry } from "../EventRegistry.js"

const registry = libraryRegistry
const { Command, Query, Filter, Id, Requirement } = Model.kit(registry)

/** The slot names of a query's template, or undefined without one. */
const slotNamesOf = (template: unknown): ReadonlyArray<string> | undefined =>
	template === undefined ? undefined : SourceTemplate.slotNames(template as FilterExpr<SealedEventRegistry>)

/** `Query.make` as untyped code calls it: a cast, so a form the types refuse reaches the run-time check. */
const untypedMake = Query.make as unknown as (name: string, definition: Record<string, unknown>) => unknown

/** The message of the error `f` throws, or undefined when it throws none. */
const thrown = (f: () => unknown): string | undefined => {
	try {
		f()
		return undefined
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
}

/** The message of a run's defect, or undefined when it did not die. */
const defectOf = (exit: Exit.Exit<unknown, unknown>): string | undefined =>
	Exit.isFailure(exit) && Cause.hasDies(exit.cause) ? String(Cause.squash(exit.cause)) : undefined

describe("#503: sources as a function, the template detected (QR-2)", () => {
	it.effect.fails("#503: a query written as a function has a template, read without calling it", () =>
		Effect.gen(function* () {
			let calls = 0
			const Loans = Query.make("Loans", {
				description: "A book's loans.",
				params: { book: Id("BookAdded") },
				sources: ({ book }) => (calls++, Filter.tag("BookLoaned").tracesTo(book, { via: "book" })),
				fold: (f) => f.count(),
			})
			expect(Loans.template).toBeDefined()
			expect(slotNamesOf(Loans.template)).toEqual(["book"])
			// The function ran once, when the query was made.
			expect(calls).toBe(1)
			const footprint = yield* Footprint.of(Loans)
			expect(footprint).toMatchObject({ from: "template", probes: 0 })
			expect(footprint.shapes?.map(Footprint.formatShape)).toEqual(["(BookLoaned, BookAdded)"])
			// Reading the footprint called it no more.
			expect(calls).toBe(1)

			const { book } = yield* seedLibrary
			const answer = yield* Queries.run(Loans, { book })
			expect(answer.value).toBe(1)
			// Run time calls the author's function.
			expect(calls).toBe(2)

			// Second set: two parameters, an or of three leaves.
			const LoanState = Query.make("LoanState", {
				description: "A book's loans, and whether one loan was returned.",
				params: { book: Id("BookAdded"), loan: Id("BookLoaned") },
				sources: ({ book, loan }) =>
					Filter.or(
						Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
						Filter.tag("BookReturned").tracesTo(loan, { via: "loan" }),
						Filter.tag("BookLoaned").only(loan)
					),
				fold: (f) => f.count(),
			})
			expect(slotNamesOf(LoanState.template)).toEqual(["book", "loan"])
			const state = yield* Footprint.of(LoanState)
			expect(state).toMatchObject({ from: "template", probes: 0 })
			expect(state.shapes?.map(Footprint.formatShape)).toEqual([
				"(BookLoaned, BookAdded)",
				"(BookLoaned, self)",
				"(BookReturned, BookLoaned)",
			])
		}).pipe(Effect.provide(Memory.layer(registry)))
	)

	it.effect.fails("#503: a command over function-form queries has its footprint from their templates", () =>
		Effect.gen(function* () {
			const Loans = Query.make("Loans", {
				description: "A book's loans.",
				params: { book: Id("BookAdded") },
				sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
				fold: (f) => f.count(),
			})
			const MembersLoans = Query.make("MembersLoans", {
				description: "A member's loans.",
				params: { member: Id("MemberRegistered") },
				sources: ({ member }) => Filter.tag("BookLoaned").tracesTo(member, { via: "member" }),
				fold: (f) => f.count(),
			})
			const NotOnLoan = Requirement.make("NotOnLoan", {
				over: Loans,
				holds: (loans) => loans === 0,
				otherwise: Requirement.refuse("BookOnLoan", "The book is on loan."),
			})
			const NoLoansYet = Requirement.make("NoLoansYet", {
				over: MembersLoans,
				holds: (loans) => loans === 0,
				otherwise: Requirement.refuse("MemberHasALoan", "The member has a loan."),
			})
			const input = { book: Id("BookAdded"), member: Id("MemberRegistered") }

			const LoanBook = Command.make("LoanBook", {
				description: "Loans a book; refused if it is on loan.",
				offline: false,
				input,
				requires: (i) => [NotOnLoan.for({ book: i.book })],
				emits: ["BookLoaned"],
				handle: (i, chain) =>
					chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: i.book, member: i.member } }),
			})
			const one = yield* Footprint.of(LoanBook, registry)
			expect(one).toMatchObject({ from: "templates", probes: { total: 0, captured: 0, missed: [] } })
			expect(one.pins.map(Footprint.formatShape)).toEqual(["(BookLoaned, BookAdded)"])

			// Second set: two requirements, over a book's loans and a member's.
			const LoanFirstBook = Command.make("LoanFirstBook", {
				description: "Loans a book to a member with no loan yet.",
				offline: false,
				input,
				requires: (i) => [NotOnLoan.for({ book: i.book }), NoLoansYet.for({ member: i.member })],
				emits: ["BookLoaned"],
				handle: (i, chain) =>
					chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: i.book, member: i.member } }),
			})
			const two = yield* Footprint.of(LoanFirstBook, registry)
			expect(two).toMatchObject({ from: "templates", probes: { total: 0, captured: 0, missed: [] } })
			expect(two.pins.map(Footprint.formatShape).sort()).toEqual([
				"(BookLoaned, BookAdded)",
				"(BookLoaned, MemberRegistered)",
			])
		})
	)

	it.fails("#503: Query.make takes sources only as a function", () => {
		const one = thrown(() =>
			untypedMake("Templated", {
				description: "A book's loans, as a template.",
				params: { book: Id("BookAdded") },
				sources: {
					template: (p: { readonly book: never }) => Filter.tag("BookLoaned").tracesTo(p.book, { via: "book" }),
				},
				fold: (f: { readonly count: () => unknown }) => f.count(),
			})
		)
		expect(one).toBeDefined()
		expect(one).toContain("sources")
		expect(one).toContain("function")

		// Second set: two parameters and an or.
		const two = thrown(() =>
			untypedMake("TemplatedState", {
				description: "A book's loans and a loan's returns, as a template.",
				params: { book: Id("BookAdded"), loan: Id("BookLoaned") },
				sources: {
					template: (p: { readonly book: never; readonly loan: never }) =>
						Filter.or(
							Filter.tag("BookLoaned").tracesTo(p.book, { via: "book" }),
							Filter.tag("BookReturned").tracesTo(p.loan, { via: "loan" })
						),
				},
				fold: (f: { readonly count: () => unknown }) => f.count(),
			})
		)
		expect(two).toBeDefined()
		expect(two).toContain("sources")
		expect(two).toContain("function")
	})

	it.effect.fails("#503: under the shadow read, sources that differ from their detected template die naming the query", () =>
		Effect.gen(function* () {
			// The slots cannot see `=== undefined`: the template detected is the BookReturned branch.
			const Opt = Query.make("Opt", {
				description: "A book's loans, or a loan's returns when a loan is given.",
				params: { book: Id("BookAdded"), loan: S.optional(Id("BookLoaned")) },
				sources: ({ book, loan }) =>
					loan === undefined
						? Filter.tag("BookLoaned").tracesTo(book, { via: "book" })
						: Filter.tag("BookReturned").tracesTo(loan, { via: "loan" }),
				fold: (f) => f.count(),
			})
			const { book, loan } = yield* seedLibrary

			// Without the shadow, run time calls the function.
			const plain = yield* Queries.run(Opt, { book })
			expect(plain.value).toBe(1)

			const shadowed = yield* Effect.exit(Queries.run(Opt, { book }).pipe(Effect.provide(Queries.shadow())))
			const defect = defectOf(shadowed)
			expect(defect).toBeDefined()
			expect(defect).toContain("Opt")
			expect(defect).toContain("sources")

			// Second set: with a loan, the function's filter and the filled template agree.
			const agreed = yield* Queries.run(Opt, { book, loan }).pipe(Effect.provide(Queries.shadow()))
			expect(agreed.value).toBe(0)
		}).pipe(Effect.provide(Memory.layer(registry)))
	)

	it.effect("#503: sources that read a parameter's value stay a function, probed", () =>
		Effect.gen(function* () {
			const Reads = Query.make("ReadsTheBook", {
				description: "A book's loans, behind a test of the id's value.",
				params: { book: Id("BookAdded") },
				sources: ({ book }) =>
					book.length >= 0 ? Filter.tag("BookLoaned").tracesTo(book, { via: "book" }) : Filter.tag("BookAdded"),
				fold: (f) => f.count(),
			})
			const Titled = Query.make("Titled", {
				description: "The books with this title.",
				params: { title: S.String },
				sources: ({ title }) => Filter.tag("BookAdded").where({ title }),
				fold: (f) => f.count(),
			})
			expect(Reads.template).toBeUndefined()
			expect(Titled.template).toBeUndefined()
			expect(yield* Footprint.of(Reads)).toMatchObject({ from: "probes", probes: 8 })
			expect(yield* Footprint.of(Titled)).toMatchObject({ from: "probes", probes: 8 })

			const { book } = yield* seedLibrary
			expect((yield* Queries.run(Reads, { book })).value).toBe(1)
			expect((yield* Queries.run(Titled, { title: "x" })).value).toBe(0)
		}).pipe(Effect.provide(Memory.layer(registry)))
	)
})

// ============================================================================
// C10: the shipped text writes the one form
// ============================================================================

const OLD_SOURCES = /sources:\s*\{\s*template/g
const ARRAY_TRACES_TO = /tracesTo\(\s*\[/g

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/** Whether a repository path is shipped text, as `ShippedText.test.ts` counts it. */
const shipped = (path: string): boolean =>
	(/^packages\/[^/]+\/src\//.test(path) && !/^packages\/[^/]+\/src\/test\//.test(path)) ||
	/^packages\/[^/]+\/README\.md$/.test(path) ||
	/^packages\/[^/]+\/package\.json$/.test(path) ||
	path.startsWith("packages/create-causalog/files/") ||
	path.startsWith("examples/") ||
	(path.startsWith("docs-site/") && !path.startsWith("docs-site/.vitepress/cache/") && !path.startsWith("docs-site/reference/")) ||
	path === "README.md"

/** Each match of the old forms in `files`, across lines, as `path:line: form`. */
const oldForms = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>): Array<string> =>
	files.flatMap(({ path, text }) =>
		[
			{ pattern: OLD_SOURCES, form: "sources: { template }" },
			{ pattern: ARRAY_TRACES_TO, form: "tracesTo([…])" },
		].flatMap(({ pattern, form }) =>
			[...text.matchAll(pattern)].map((match) => `${path}:${text.slice(0, match.index).split("\n").length}: ${form}`)
		)
	)

describe("#503: the shipped text", () => {
	it.fails("#503: the shipped text writes sources as a function and several ancestors with tracesToAll or tracesToAny", () => {
		// The matcher reports planted lines, so an empty result below is not a matcher that matches nothing.
		expect(
			oldForms([
				{ path: "planted.ts", text: "first line\nsources: { template: (p) => x }" },
				{ path: "planted.md", text: "a\nb\nFilter.tag(\"A\").tracesTo([a], { via })" },
			])
		).toEqual(["planted.ts:2: sources: { template }", "planted.md:3: tracesTo([…])"])
		// Across lines too.
		expect(oldForms([{ path: "split.ts", text: "sources: {\n\ttemplate: (p) => x }\n.tracesTo(\n\t[a], p)" }])).toEqual([
			"split.ts:1: sources: { template }",
			"split.ts:3: tracesTo([…])",
		])

		const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
			.split("\0")
			.filter((path) => path !== "" && (shipped(path) || path === "packages/causalog/AGENTS.md"))
		// The walk reaches each listed place, so an empty result is not an empty walk.
		for (const prefix of ["packages/causalog/src/", "packages/testing/src/", "examples/", "docs-site/guide/"]) {
			expect(tracked.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		}
		expect(tracked).toContain("packages/causalog/AGENTS.md")

		const files = tracked.flatMap((path) => {
			const text = readFileSync(join(root, path), "utf8")
			return text.includes("\0") ? [] : [{ path, text }]
		})
		expect(oldForms(files)).toEqual([])
	})
})
