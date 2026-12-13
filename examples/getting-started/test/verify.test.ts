// docs-site/guide/verify.md: `Verify.model` over the library keeps its rule; with `LoanBook` decided offline, it
// finds the merge that breaks `OneOpenLoanPerBook`.
import { Effect, Result, Schema as S } from "effect"
import { Model } from "graph-eventstore"
import { Verify } from "graph-eventstore-testing"
import { describe, expect, it } from "vitest"

import { BookAdded, BookIsAvailable, Command, Id, MemberRegistered, ReturnBook } from "../src/commands.ts"
import { library } from "../src/events.ts"
import { Library, OneOpenLoanPerBook, verifyOptions } from "../src/model.ts"
import { queries } from "../src/queries.ts"

describe("verify", () => {
	it("keeps the library's rule", async () => {
		// #region verify
		const report = await Effect.runPromise(Verify.model(Library, verifyOptions))
		// #endregion verify
		expect(report.rules.results.every((r) => r.verdict._tag !== "Broken")).toBe(true)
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
		const merged = (result.failure as Verify.VerifyFailed).report.merge?.results.find((r) => r.rule === "OneOpenLoanPerBook")
		expect(merged?.contradiction).toBeDefined()
		expect(merged?.counterexample?._tag).toBe("TwoBranches")
	}, 120_000)
})
