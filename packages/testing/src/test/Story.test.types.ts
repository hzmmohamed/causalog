/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for `Story` by value (#436, TE-6): a story names a command of its model by value, and the command
// types its input, the tags `then` may name (its `emits`), the errors `refused` may name (its requirements'
// refusals) and the names `given`'s `as` record may use. Each expected error fails for the reason above it.
// Checked by `pnpm typecheck`.

import * as Story from "../Story.js"
import { Library, loanBook, registerMember, returnBook } from "./libraryModel.js"

const given = Story.make(Library).given((chain) =>
	chain
		.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
		.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
)
const input = { book: Story.ref("book"), member: Story.ref("mary") }

// What compiles: the command by value, its input with refs for ids, `then` by its emits, `refused` by its refusals.
given.when(loanBook, input).then({ loan: "BookLoaned" })
given.when(Library.commands.LoanBook, input).then(["BookLoaned"]).when(loanBook, input).refused("BookAlreadyLoaned")
given.when(returnBook, { loan: Story.ref("loan") }).refused("LoanAlreadyReturned")
given.when(registerMember, { name: "Ali" }).then([]).when(loanBook, input, { stale: 1 }).conflict()
given.given(registerMember, { name: "Ali" }, { as: "ali" }).given(registerMember, { name: "Bob" }, { as: { member: "bob" } })

// The input is decoded, as `Commands.run` takes it: an id is a ref or a typed id, never a plain string (CM-3).
// @ts-expect-error a plain string is not a BookLoaned id
given.when(returnBook, { loan: "an id, as a string" })

// The name form is gone: `when` takes the command's definition.
// @ts-expect-error a command's name is not a command
given.when("LoanBook", input)

// A tag `then` names must be one the command emits: LoanBook emits BookLoaned only.
// @ts-expect-error BookReturned is not in loanBook's emits
given.when(loanBook, input).then({ loan: "BookReturned" })
// @ts-expect-error BookReturned is not in loanBook's emits, in a list either
given.when(loanBook, input).then(["BookLoaned", "BookReturned"])

// A refusal must be one the command's requirements raise: LoanBook requires BookIsAvailable (BookAlreadyLoaned).
// @ts-expect-error LoanAlreadyReturned is ReturnBook's refusal, not LoanBook's
given.when(loanBook, input).refused("LoanAlreadyReturned")
// @ts-expect-error RegisterMember requires nothing, so it can name no refusal
given.when(registerMember, { name: "Ali" }).refused("BookAlreadyLoaned")

// The input is the command's: a misspelt field does not compile.
// @ts-expect-error `memebr` is not a field of LoanBook's input
given.when(loanBook, { book: Story.ref("book"), memebr: Story.ref("mary") })
// @ts-expect-error `nmae` is not a field of RegisterMember's input
given.given(registerMember, { nmae: "Ali" }, { as: "ali" })

// `as` as a record uses the names the command's chain gives its events: RegisterMember's is `member`.
// @ts-expect-error RegisterMember's chain names its event `member`, not `reader`
given.given(registerMember, { name: "Ali" }, { as: { reader: "ali" } })

// An outcome needs a `when` before it.
// @ts-expect-error no command ran yet, so there is nothing to emit
given.then({ loan: "BookLoaned" })
