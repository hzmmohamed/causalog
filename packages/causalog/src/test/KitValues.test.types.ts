/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for #499 (FL-1, CM-6, CM-7), the type-level halves of `KitValues.test.ts`: the root names the types
// of `Filter`, `Requirement`, `Rule` and `Command` and has none of their values (a model is defined with the
// kit's), and a command's types are read from the command under `Commands`. Checked by `pnpm typecheck`.

import type { Effect } from "effect"

import { BookIsAvailable, LoanBook, OpenLoans } from "../../examples/library/commands-lending.js"
import * as Root from "../index.js"
import { libraryRegistry } from "./libraryFixture.js"

import type { Command, Commands, Filter, Requirement, Rule } from "../index.js"
import type { EventIdBrand } from "../GraphNode.js"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

type Library = typeof libraryRegistry

// --- The root: types only ------------------------------------------------------

// The types are named through the root's namespaces.
export const tagFilter: Filter.TagFilter<Library, "BookLoaned"> = Root.Model.kit(libraryRegistry).Filter.tag("BookLoaned")
export const anyBound: Requirement.AnyBound = BookIsAvailable.for({ book: null as unknown as EventIdBrand<"BookAdded"> })
export const refused: Requirement.Refused = new (Root.Model.kit(libraryRegistry).Requirement.Refused)({ name: "BookAlreadyLoaned" })
export const make: Command.Make<Library> = Root.Model.kit(libraryRegistry).Command.make

// The kit's rule is a root `Rule.Rule` and a `Rule.AnyRule`.
const { Rule: KitRule } = Root.Model.kit(libraryRegistry)
const oneOpenLoan = KitRule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (loans) => loans.length <= 1,
})
export const always: Rule.Rule<"always", "OneOpenLoanPerBook", { readonly book: EventIdBrand<"BookAdded"> }, ReadonlyArray<EventIdBrand<"BookLoaned">>, Library> =
	oneOpenLoan
export const anyRule: Rule.AnyRule = oneOpenLoan
// The kit's `forEach` names a tag of the kit's registry.
// @ts-expect-error -- "Nope" is not a tag of the library
KitRule.always("Nope", { over: OpenLoans, forEach: "Nope", holds: () => true })

// None is a value at the root.
// @ts-expect-error -- the root's Rule is a type: rules come from the kit
export const noRule = Root.Rule.always
// @ts-expect-error -- the root's Filter is a type: filters come from the kit
export const noFilter = Root.Filter.tag
// @ts-expect-error -- the root's Requirement is a type: requirements come from the kit
export const noRequirement = Root.Requirement.make
// @ts-expect-error -- the root's Command is a type: commands come from the kit
export const noCommand = Root.Command.make
// @ts-expect-error -- the registry-and-name helpers left the root
export type Gone = Root.InputOf<typeof LoanBook, "LoanBook">

// --- A command's types, from the command ------------------------------------------

type LoanInput = Commands.InputOf<typeof LoanBook>
export const input: Equals<
	LoanInput,
	{ readonly book: EventIdBrand<"BookAdded">; readonly member: EventIdBrand<"MemberRegistered"> }
> = true
// `InputOf` is the input `Commands.run` takes.
export const runs: Equals<Parameters<typeof Root.Commands.run<typeof LoanBook>>[1], LoanInput> = true

type LoanSuccess = Commands.SuccessOf<typeof LoanBook>
export const success: Equals<
	LoanSuccess,
	Effect.Success<ReturnType<typeof Root.Commands.run<typeof LoanBook>>>
> = true
export const loanId: Equals<LoanSuccess["ids"]["loan"], EventIdBrand<"BookLoaned">> = true

type LoanFailure = Commands.FailureOf<typeof LoanBook>
export const refusal: Equals<Extract<LoanFailure, { readonly _tag: "BookAlreadyLoaned" }>["_tag"], "BookAlreadyLoaned"> = true
export const failures: Equals<
	Exclude<Effect.Error<ReturnType<typeof Root.Commands.run<typeof LoanBook>>>, Root.CommandInfrastructureError>,
	LoanFailure
> = true
