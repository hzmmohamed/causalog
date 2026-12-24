// U01 (first half) at the type level: the group's procedures carry each
// exposed command's encoded input, result and declared refusals, and each
// exposed query's parameters and answer; an unexposed name is no procedure.
import { expectTypeOf } from "vitest"

import { Api } from "../index.js"
import { AddBook, library, LoanBook, LoansOf, Titles } from "./fixture.js"

import type { Refusal } from "../index.js"
import type { InputInvalid } from "causalog"
import type { Effect, Stream } from "effect"
import type { RpcClient } from "effect/rpc"

const LibraryApi = Api.make(library, {
	expose: { commands: [AddBook, LoanBook], queries: [LoansOf, Titles] },
})
declare const client: RpcClient.RpcClient<Api.RpcsOf<typeof LibraryApi>>

expectTypeOf<Parameters<typeof client.AddBook>[0]>().toEqualTypeOf<{
	readonly title: string
	readonly member: string
}>()
type LoanError = Effect.Error<ReturnType<typeof client.LoanBook>>
expectTypeOf<Extract<LoanError, { readonly _tag: "RequirementFailed" }>>().toEqualTypeOf<
	Refusal<"BookAlreadyLoaned">
>()
expectTypeOf<InputInvalid>().toExtend<LoanError>()
// AddBook declares no requirement, so it has no refusal.
type AddError = Effect.Error<ReturnType<typeof client.AddBook>>
expectTypeOf<Extract<AddError, { readonly _tag: "RequirementFailed" }>>().toEqualTypeOf<never>()

expectTypeOf<Effect.Success<ReturnType<typeof client.LoansOf>>["value"]>().toEqualTypeOf<number>()
expectTypeOf<Effect.Success<ReturnType<typeof client.Titles>>["value"]>().toEqualTypeOf<
	ReadonlyArray<string>
>()
expectTypeOf<Effect.Success<ReturnType<typeof client.AddBook>>["ids"]["book"]>().toExtend<string>()

expectTypeOf<keyof typeof client>().toEqualTypeOf<
	"AddBook" | "LoanBook" | "LoansOf" | "Titles" | "LoansOf.watch" | "Titles.watch"
>()
// A query's watch: its parameters under `params`, a stream of its answers.
const titles = client["Titles.watch"]({ params: {} })
expectTypeOf<Stream.Success<typeof titles>["value"]>().toEqualTypeOf<ReadonlyArray<string>>()
expectTypeOf<Parameters<typeof client["LoansOf.watch"]>[0]["params"]>().toEqualTypeOf<Parameters<typeof client.LoansOf>[0]>()

// @ts-expect-error -- `expose` takes the definitions, not their names
Api.make(library, { expose: { commands: ["AddBook"] } })
// @ts-expect-error -- "AddBook" is a command, not a query
Api.make(library, { expose: { queries: [AddBook] } })
