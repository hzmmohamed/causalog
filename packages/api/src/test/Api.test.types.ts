// U01 (first half) at the type level: the group's procedures carry each
// exposed command's encoded input, result and declared refusals, and each
// exposed query's parameters and answer; an unexposed name is no procedure.
import { expectTypeOf } from "vitest"

import { Api } from "../index.js"
import { AddBook, library, LoanBook, LoansOf, Titles } from "./fixture.js"

import type { Refusal } from "../index.js"
import type { InputInvalid } from "causalog"
import { Effect } from "effect"
import type { Layer, Stream } from "effect"
import type { Rpc, RpcClient } from "effect/rpc"

const LibraryApi = Api.make(library, {
	expose: { commands: [AddBook, LoanBook], queries: [LoansOf, Titles] },
})
declare const client: RpcClient.RpcClient<Api.RpcsOf<typeof LibraryApi>>

expectTypeOf<Parameters<typeof client.AddBook>[0]>().toEqualTypeOf<{
	readonly title: string
	readonly member: string
}>()
type LoanError = Effect.Error<ReturnType<typeof client.LoanBook>>
expectTypeOf<Extract<LoanError, { readonly _tag: "BookAlreadyLoaned" }>>().toEqualTypeOf<
	Refusal<"BookAlreadyLoaned">
>()
expectTypeOf<InputInvalid>().toExtend<LoanError>()
// AddBook declares no requirement, so it has no refusal.
type AddError = Effect.Error<ReturnType<typeof client.AddBook>>
expectTypeOf<Extract<AddError, { readonly _tag: "BookAlreadyLoaned" }>>().toEqualTypeOf<never>()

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

// AP-7: an `Api` keeps its handlers to itself. `Api.layerHandlers` gives the group's handlers as a layer, and
// `Api.tap` is an `Api` of the same type.
// @ts-expect-error -- the RPC group's handlers are `Api.layerHandlers(api)`
export const handlers = LibraryApi.handlers
// @ts-expect-error -- the handlers by name are the Api's own: `Api.clientInProcess(api)` calls them
export const procedures = LibraryApi.procedures
// @ts-expect-error -- the watch handlers are the Api's own: a client's `<name>.watch` calls them
export const watchers = LibraryApi.watchers
// @ts-expect-error -- the planners are the Api's own: `Api.layerMcp`'s confirmation calls them
export const planners = LibraryApi.planners
// @ts-expect-error -- the plan runners are the Api's own: `Api.confirm` calls them
export const planRunners = LibraryApi.planRunners
expectTypeOf(Api.tap(LibraryApi, { command: () => Effect.void })).toEqualTypeOf<typeof LibraryApi>()
expectTypeOf<Layer.Success<ReturnType<typeof Api.layerHandlers<typeof LibraryApi>>>>().toEqualTypeOf<
	Rpc.ToHandler<Api.RpcsOf<typeof LibraryApi>>
>()
expectTypeOf<Layer.Services<ReturnType<typeof Api.layerHandlers<typeof LibraryApi>>>>().toEqualTypeOf<
	Api.Services<typeof LibraryApi>
>()
// The hook sees each command's name and its success's commit token.
Api.tap(LibraryApi, {
	command: (name, success) => {
		expectTypeOf(name).toEqualTypeOf<string>()
		expectTypeOf(success.position).toExtend<string>()
		return Effect.void
	},
})
