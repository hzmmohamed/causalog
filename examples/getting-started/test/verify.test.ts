// docs-site/guide/verify.md: `Verify.model` over the library keeps its rule; with `LoanBook` decided offline, it
// finds the merge that breaks `OneOpenLoanPerBook`. docs-site/guide/store-authors.md: the store laws alone, on a
// store's `layerTest`.
import { Effect, Result, Schema as S } from "effect"
import { Model } from "causalog"
import { Memory } from "causalog/memory"
import { Verify } from "@causalog/testing"
import { describe, expect, it } from "vitest"

import { BookAdded, BookIsAvailable, Command, Id, MemberRegistered, ReturnBook } from "../src/commands.ts"
import { library } from "../src/events.ts"
import { Library, OneOpenLoanPerBook, verifyOptions } from "../src/model.ts"
import { queries } from "../src/queries.ts"

describe("verify", () => {
	it("keeps the library's rule", async () => {
		// #region verify
		// `Verify.model` fails when a rule breaks, a law fails or a search is cut short: nothing to assert after it.
		await Effect.runPromise(Verify.model(Library, verifyOptions))
		// #endregion verify
	}, 120_000)

	it("checks one part alone: the store laws on the memory store", async () => {
		// #region stores
		// One check of the four `Verify.model` sums: the store laws, on each store's `layerTest`.
		await Effect.runPromise(Verify.stores(Library, [Memory.layerTest], { budget: "small", seed: 1 }))
		// #endregion stores
	}, 120_000)

	it("finds the merge that breaks the rule when loans are decided offline", async () => {
		// #region offline
		const OfflineLoan = Command.make("LoanBook", {
			description: "Lends a book to a member, even without a network.",
			offline: true,
			input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered"), day: S.String },
			requires: (input) => [BookIsAvailable.for({ book: input.book })],
			emits: ["BookLoaned"],
			handle: (input, chain) =>
				chain.add("loan", {
					tag: "BookLoaned",
					payload: { day: input.day },
					backlinks: { book: input.book, member: input.member },
				}),
		})
		const Offline = Model.make("Library", {
			events: library,
			commands: [BookAdded, MemberRegistered, OfflineLoan, ReturnBook],
			queries,
			rules: [OneOpenLoanPerBook],
		})
		const result = await Effect.runPromise(Effect.result(Verify.model(Offline, verifyOptions)))
		// #endregion offline
		expect(Result.isFailure(result)).toBe(true)
		if (!Result.isFailure(result)) return
		const merged = result.failure.report.merge?.results.find((r) => r.rule === "OneOpenLoanPerBook")
		expect(merged?.contradiction).toBeDefined()
		expect(merged?.counterexample?._tag).toBe("TwoBranches")
	}, 120_000)
})
