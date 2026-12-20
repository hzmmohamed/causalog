/**
 * The weakened library of `fixture-rules-weakened.ts` with `AddBook` too, and
 * no `verify` export (#206): `causalog inspect --verify` runs it on
 * `Verify.model`'s defaults. With no setup, `AddBook` is what puts a book on
 * the shelf, so the defaults still reach the broken `OneOpenLoanPerBook`.
 */
import { Model } from "causalog"

import { AddBook, libraryRegistry } from "./fixture.js"
import { OneOpenLoanPerBook, OpenLoans, withShelfRule } from "./fixture-rules.js"

export const library = Model.make("Library", {
	events: libraryRegistry,
	commands: [AddBook, withShelfRule(1).commands.LoanBook],
	queries: [OpenLoans],
	rules: [OneOpenLoanPerBook],
})
