// The tools at the type level: in catalogue mode the toolkit and its handlers are
// the catalogue's two tools, not one per operation; `confirm` fails with its
// own errors, typed.
import { expectTypeOf } from "vitest"

import { Api } from "../index.js"
import { AddBook, library, LoanBook, LoansOf, Titles } from "./fixture.js"

import type { Effect, Layer } from "effect"
import type { Tool } from "effect/ai"

const LibraryApi = Api.make(library, {
	expose: { commands: [AddBook, LoanBook], queries: [LoansOf, Titles] },
})

const perOperation = Api.toToolkit(LibraryApi)
expectTypeOf<keyof typeof perOperation.tools>().toEqualTypeOf<"AddBook" | "LoanBook" | "LoansOf" | "Titles">()

const catalogue = Api.toToolkit(LibraryApi, { mode: "catalogue" })
expectTypeOf<keyof typeof catalogue.tools>().toEqualTypeOf<"find_operations" | "run_operation">()
// @ts-expect-error: in catalogue mode there is no per-operation tool
void catalogue.tools.LoanBook

type CatalogueHandlers = Layer.Success<ReturnType<typeof Api.layerToolkit<typeof LibraryApi, { readonly mode: "catalogue" }>>>
expectTypeOf<CatalogueHandlers>().toEqualTypeOf<Tool.HandlersFor<Api.CatalogueTools>>()

type ConfirmFailureOf = Effect.Error<ReturnType<typeof Api.confirm<typeof LibraryApi>>>
expectTypeOf<ConfirmFailureOf>().toEqualTypeOf<Api.ConfirmFailure>()
expectTypeOf<Extract<ConfirmFailureOf, { readonly _tag: "PlanChanged" }>["reason"]>().toEqualTypeOf<"events" | "moved">()
expectTypeOf<Api.ProposalNotFound>().toExtend<ConfirmFailureOf>()
