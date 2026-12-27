// U01 (second half) at the type level: both clients are typed from the
// declaration, and request-context middleware removes what it provides from
// what the handlers need.
import { expectTypeOf } from "vitest"
import { Layer } from "effect"
import { Memory } from "causalog/memory"

import { Api } from "../index.js"
import { JoinLibrary, library, libraryRegistry, LoanBook, Titles } from "./fixture.js"

import type { Refusal } from "../index.js"
import type { Context, Effect, Stream } from "effect"
import type { HttpRouter } from "effect/http"
import type { Actor, EventStore } from "causalog"
import type { EventStoreReader } from "causalog/store"

const bare = Api.make(library, {
	expose: { commands: [LoanBook, JoinLibrary], queries: [Titles] },
})
declare const fromRequest: Api.RequestContext<Actor.Identifier>
const served = Api.withRequestContext(bare, fromRequest)

// Without middleware the handlers need the Actor; with it, only the store.
expectTypeOf<Api.Services<typeof bare>>().toEqualTypeOf<
	EventStore | EventStoreReader | Actor.Identifier
>()
expectTypeOf<Api.Services<typeof served>>().toEqualTypeOf<EventStore | EventStoreReader>()

// So serving the bare `Api` with only a store does not compile.
// @ts-expect-error -- the Actor is missing
Api.toWebHandler(bare, Memory.layer(libraryRegistry))
Api.toWebHandler(served, Memory.layer(libraryRegistry))

// Middleware needing a service of its own passes the need on.
declare const Verifier: Context.Service<"Verifier", { readonly verify: (token: string) => string }>
declare const verified: Api.RequestContext<Actor.Identifier, Context.Service.Identifier<typeof Verifier>>
expectTypeOf<Api.Services<Api.WithRequestContext<typeof bare, Actor.Identifier, "Verifier">>>().toEqualTypeOf<
	EventStore | EventStoreReader | "Verifier"
>()
expectTypeOf(Api.withRequestContext(bare, verified)).toEqualTypeOf<
	Api.WithRequestContext<typeof bare, Actor.Identifier, "Verifier">
>()

// In process: the declaration's inputs, answers and refusals; the handlers' needs.
const local = Api.clientInProcess(served)
expectTypeOf<keyof typeof local>().toEqualTypeOf<"LoanBook" | "JoinLibrary" | "Titles" | "Titles.watch">()
// A watch in process is a stream of answers, needing what the handlers need.
type TitlesWatch = ReturnType<typeof local["Titles.watch"]>
expectTypeOf<Stream.Success<TitlesWatch>["value"]>().toEqualTypeOf<ReadonlyArray<string>>()
expectTypeOf<Stream.Services<TitlesWatch>>().toEqualTypeOf<EventStore | EventStoreReader>()
type Join = ReturnType<typeof local.JoinLibrary>
expectTypeOf<Effect.Success<Join>["reply"]>().toEqualTypeOf<{ readonly name: string }>()
expectTypeOf<Effect.Services<Join>>().toEqualTypeOf<EventStore | EventStoreReader>()
type LoanError = Effect.Error<ReturnType<typeof local.LoanBook>>
expectTypeOf<Extract<LoanError, { readonly _tag: "BookAlreadyLoaned" }>>().toEqualTypeOf<
	Refusal<"BookAlreadyLoaned">
>()
expectTypeOf<Effect.Success<ReturnType<typeof local.Titles>>["value"]>().toEqualTypeOf<ReadonlyArray<string>>()
const bareLocal = Api.clientInProcess(bare)
expectTypeOf<Effect.Services<ReturnType<typeof bareLocal.JoinLibrary>>>().toEqualTypeOf<
	Actor.Identifier | EventStore | EventStoreReader
>()

// Over HTTP: the same procedures, needing nothing but a scope to make.
declare const remote: Effect.Success<ReturnType<typeof Api.clientHttp<typeof served>>>
expectTypeOf<keyof typeof remote>().toEqualTypeOf<"LoanBook" | "JoinLibrary" | "Titles" | "Titles.watch">()
expectTypeOf<Effect.Success<ReturnType<typeof remote.JoinLibrary>>["reply"]>().toEqualTypeOf<{
	readonly name: string
}>()
expectTypeOf<Parameters<typeof remote.LoanBook>[0]>().toEqualTypeOf<Parameters<typeof local.LoanBook>[0]>()

// `Api.Client<A>` is the client `clientHttp` gives: only what `A` exposes, so a query it does not expose is a
// type error.
expectTypeOf(remote).toEqualTypeOf<Api.Client<typeof served>>()
const titlesOnly = Api.make(library, { expose: { queries: [Titles] } })
declare const titlesClient: Api.Client<typeof titlesOnly>
expectTypeOf<keyof typeof titlesClient>().toEqualTypeOf<"Titles" | "Titles.watch">()
// @ts-expect-error -- titlesOnly does not expose LoanBook
void titlesClient.LoanBook

// `Api.Services<A>` is what `toWebHandler`'s layer provides, and with confirmation on, `Api.Proposals` too.
declare const servicesOnly: Layer.Layer<Api.Services<typeof served>>
Api.toWebHandler(served, servicesOnly)
// @ts-expect-error -- confirmation keeps proposals in `Api.Proposals`, which the layer does not provide
Api.toWebHandler(served, servicesOnly, { mcp: { tools: { confirm: ["LoanBook"] } } })
Api.toWebHandler(served, Layer.mergeAll(servicesOnly, Api.Proposals.layerMemory), {
	mcp: { tools: { confirm: ["LoanBook"] } },
})
expectTypeOf<Layer.Services<ReturnType<typeof Api.layer<typeof served, { readonly mcp: false }>>>>().toEqualTypeOf<
	HttpRouter.HttpRouter | EventStore | EventStoreReader
>()
