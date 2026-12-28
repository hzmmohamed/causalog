// U01 (first half): an `Api` exposes only what it lists, as an RPC group whose
// procedures run commands and answer queries; a refusal arrives as its error
// catalogue tag, in process and over the `fetch` that serves the group.
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Queue, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { RpcClient, RpcClientError, RpcSerialization, RpcTest } from "effect/rpc"
import { AppendConflicted, InputInvalid, Queries } from "causalog"
import { Memory } from "causalog/memory"

import { Api, httpStatusOf } from "../index.js"
import { AddBook, library, libraryRegistry, LoanBook, LoansOf, OpenLoans, Titles } from "./fixture.js"

import type { EventIdBrand } from "causalog"

const LibraryApi = Api.make(library, {
	expose: { commands: [AddBook, LoanBook], queries: [LoansOf, Titles] },
})

type Client = RpcClient.RpcClient<Api.RpcsOf<typeof LibraryApi>, RpcClientError.RpcClientError>

/** One scenario, run through a client of the group: what each step answered. */
const scenario = (client: Client) =>
	Effect.gen(function* () {
		const added = yield* client.AddBook({ title: "Seeing Like a State", member: "Mary" })
		const { book, member } = added.ids
		const loaned = yield* client.LoanBook({ book, member })
		const refused = yield* Effect.flip(client.LoanBook({ book, member }))
		const invalid = yield* Effect.flip(client.LoanBook({ book: 42, member } as never))
		const loans = yield* client.LoansOf({ book })
		const titles = yield* client.Titles({})
		return {
			added: { ids: added.all.length, inserted: added.appended.length },
			loaned: { ids: loaned.all.length, position: typeof loaned.position },
			refused,
			invalid,
			loans: loans.value,
			titles: titles.value,
		}
	})

/**
 * A watch through a client of the group (U03): the answer at the head, none
 * for an append the query does not read, one for a loan; then resumed from
 * the first answer's position, it answers the loan at once.
 */
const watchScenario = (client: Client) =>
	Effect.gen(function* () {
		const { book, member } = (yield* client.AddBook({ title: "Seeing Like a State", member: "Mary" })).ids
		const answers = yield* Stream.toQueue(client["LoansOf.watch"]({ params: { book } }), { capacity: "unbounded" })
		const first = yield* Queue.take(answers)
		expect(first.value).toBe(0)
		yield* client.AddBook({ title: "Metis", member: "Tom" })
		const loaned = yield* client.LoanBook({ book, member })
		expect(yield* Queue.take(answers)).toEqual({ value: 1, position: loaned.position })
		const [resumed] = yield* client["LoansOf.watch"]({ params: { book }, from: first.position }).pipe(
			Stream.take(1),
			Stream.runCollect
		)
		expect(resumed).toEqual({ value: 1, position: loaned.position })
		const [afterToken] = yield* client["LoansOf.watch"]({ params: { book }, after: loaned.position }).pipe(
			Stream.take(1),
			Stream.runCollect
		)
		expect(afterToken!.value).toBe(1)
	})

const expectScenario = (result: Effect.Success<ReturnType<typeof scenario>>) => {
	expect(result.added).toEqual({ ids: 2, inserted: 2 })
	expect(result.loaned.ids).toBe(1)
	expect(result.loaned.position).toBe("string")
	expect(result.refused).toMatchObject({
		_tag: "BookAlreadyLoaned",
		requirement: "Book on the shelf",
		others: [],
	})
	expect(httpStatusOf(result.refused)).toBe(409)
	expect(result.invalid).toBeInstanceOf(InputInvalid)
	expect(httpStatusOf(result.invalid)).toBe(400)
	expect(result.loans).toBe(1)
	expect(result.titles).toEqual(["Seeing Like a State"])
}

describe("Api.make (U01)", () => {
	it("exposes only the definitions it is given, under their names", () => {
		const procedures = [...LibraryApi.group.requests.keys()]
		expect(procedures).toEqual(["AddBook", "LoanBook", "LoansOf", "Titles", "LoansOf.watch", "Titles.watch"])
		expect(procedures).not.toContain("ReturnBook")
		expect(LibraryApi.exposed).toEqual({
			commands: ["AddBook", "LoanBook"],
			queries: ["LoansOf", "Titles"],
		})
	})

	it("exposes nothing by default", () => {
		const none = Api.make(library, { expose: {} })
		expect([...none.group.requests.keys()]).toEqual([])
	})

	it("refuses a definition the model lacks, one given twice, and a command and query of one name", () => {
		const untyped = Api.make as (model: unknown, options: unknown) => unknown
		expect(() => untyped(library, { expose: { commands: [{ name: "BurnBook" }] } })).toThrow(
			'the model has no command "BurnBook"; list it in Model.make\'s commands'
		)
		// A definition of the same name that is not the model's own is not exposed in its place.
		expect(() => untyped(library, { expose: { commands: [{ ...AddBook }] } })).toThrow(
			'the model\'s command "AddBook" is a different definition from the one exposed'
		)
		expect(() => untyped(library, { expose: { queries: [{ name: "Members" }] } })).toThrow(
			'the model has no query "Members"; list it in Model.make\'s queries'
		)
		expect(() => untyped(library, { expose: { commands: [AddBook, AddBook] } })).toThrow(
			'"AddBook" is exposed twice'
		)
		const clash = { ...library, queries: [{ ...library.queries[1], name: "AddBook" }] }
		expect(() => untyped(clash, { expose: { commands: [AddBook], queries: [AddBook] } })).toThrow(
			'"AddBook" is exposed twice'
		)
		// @ts-expect-error -- `expose` takes the definitions, not their names
		expect(() => Api.make(library, { expose: { commands: ["AddBook"] } })).toThrow()
	})

	it("maps each wire error to its catalogue status", () => {
		expect(httpStatusOf(new AppendConflicted({ command: "LoanBook", attempts: 1, reads: [] }))).toBe(409)
		expect(httpStatusOf({ _tag: "StorageUnreachable" })).toBe(503)
		expect(httpStatusOf({ _tag: "StorageBusy" })).toBe(503)
		expect(httpStatusOf({ _tag: "NoSuchTag" })).toBe(500)
	})

	it("gives a refusal 409, whether its class or the plain object a client decoded", () => {
		const plain = { _tag: "BookWithdrawn", requirement: "Book not withdrawn", message: "Withdrawn.", others: [] }
		expect(httpStatusOf(plain)).toBe(409)
		// A catalogue tag keeps its own status, and an unknown tag without a refusal's fields is still 500.
		const listed = { _tag: "InputInvalid", requirement: "x", others: [] }
		expect(httpStatusOf(listed)).toBe(400)
		const notRefused = { _tag: "BookWithdrawn", message: "no requirement" }
		expect(httpStatusOf(notRefused)).toBe(500)
	})

	it.effect("in process: runs commands and queries; a refusal arrives as its catalogue tag", () =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(LibraryApi.group)
			// @ts-expect-error -- ReturnBook is in the model but not exposed
			expect(client.ReturnBook).toBeUndefined()
			expectScenario(yield* scenario(client))
		}).pipe(
			Effect.scoped,
			Effect.provide(LibraryApi.handlers.pipe(Layer.provideMerge(Memory.layer(libraryRegistry))))
		)
	)

	it.effect("in process: a query's watch streams its answers as they change (U03)", () =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(LibraryApi.group)
			yield* watchScenario(client)
		}).pipe(
			Effect.scoped,
			Effect.provide(LibraryApi.handlers.pipe(Layer.provideMerge(Memory.layer(libraryRegistry))))
		)
	)

	it.effect("LoanBook's rule is a condition on OpenLoans, and the same query runs alone (Q04)", () =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(LibraryApi.group)
			const { book, member } = (yield* client.AddBook({ title: "Seeing Like a State", member: "Mary" })).ids
			const loaned = yield* client.LoanBook({ book, member })
			const refused = yield* Effect.flip(client.LoanBook({ book, member }))
			expect(refused).toMatchObject({ _tag: "BookAlreadyLoaned", requirement: "Book on the shelf" })
			const open = yield* Queries.run(OpenLoans, { book: book as EventIdBrand<"BookAdded"> })
			expect(open.value).toEqual([loaned.ids.loan])
		}).pipe(
			Effect.scoped,
			Effect.provide(LibraryApi.handlers.pipe(Layer.provideMerge(Memory.layer(libraryRegistry))))
		)
	)

	it.effect("over HTTP: the fetch serving the group answers the same", () =>
		Effect.gen(function* () {
			const web = Api.toWebHandler(LibraryApi, Memory.layer(libraryRegistry))
			yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
			// The client's requests go to the handler instead of the network. The
			// fetch client reads `Fetch` from the calling fiber, so it is provided there.
			const viaHandler = ((input: RequestInfo | URL, init?: RequestInit) =>
				web.fetch(new Request(input, init))) as typeof globalThis.fetch
			const client = yield* RpcClient.make(LibraryApi.group).pipe(
				Effect.provide(
					RpcClient.layerProtocolHttp({ url: "http://library.test/rpc" }).pipe(
						Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson])
					)
				)
			)
			const result = yield* scenario(client).pipe(Effect.provideService(FetchHttpClient.Fetch, viaHandler))
			expectScenario(result)
			// The refusal crossed the wire as tagged JSON and decoded to its class.
			expect(result.refused.constructor.name).toBe("BookAlreadyLoaned")
		}).pipe(Effect.scoped)
	)

	it.effect("over HTTP: a query's watch streams the same answers (U03)", () =>
		Effect.gen(function* () {
			const web = Api.toWebHandler(LibraryApi, Memory.layer(libraryRegistry))
			yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
			const viaHandler = ((input: RequestInfo | URL, init?: RequestInit) =>
				web.fetch(new Request(input, init))) as typeof globalThis.fetch
			const client = yield* RpcClient.make(LibraryApi.group).pipe(
				Effect.provide(
					RpcClient.layerProtocolHttp({ url: "http://library.test/rpc" }).pipe(
						Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson])
					)
				)
			)
			yield* watchScenario(client).pipe(Effect.provideService(FetchHttpClient.Fetch, viaHandler))
		}).pipe(Effect.scoped)
	)
})

describe("#506: the Api's own handlers", () => {
	/** The fields an `Api` no longer shows: its handlers, as a layer and by name. */
	const hidden = ["handlers", "procedures", "planners", "planRunners", "watchers"]

	it.effect.fails("#506: an Api keeps its handlers to itself, and Api.layerHandlers runs them", () =>
		Effect.gen(function* () {
			const noServices: Api.RequestContext<never> = () => Effect.succeed(Context.empty())
			for (const api of [LibraryApi, Api.withRequestContext(LibraryApi, noServices)]) {
				const keys = Object.keys(api)
				expect(keys).toEqual(expect.arrayContaining(["model", "exposed", "group"]))
				for (const name of hidden) expect(keys).not.toContain(name)
			}

			// The RPC group's handlers, as a layer: the in-process scenario answers the same.
			// @ts-expect-error #506: not built yet
			const handlers = Api.layerHandlers(LibraryApi)
			const result = yield* Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(LibraryApi.group)
				return yield* scenario(client)
			}).pipe(Effect.scoped, Effect.provide(handlers.pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))))
			expectScenario(result)

			// Second set: an Api exposing only Titles.
			const TitlesApi = Api.make(library, { expose: { queries: [Titles] } })
			const keys = Object.keys(TitlesApi)
			for (const name of hidden) expect(keys).not.toContain(name)
			// @ts-expect-error #506: not built yet
			const titlesHandlers = Api.layerHandlers(TitlesApi)
			const answers = yield* Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(TitlesApi.group)
				const titles = yield* client.Titles({})
				const [first] = yield* client["Titles.watch"]({ params: {} }).pipe(Stream.take(1), Stream.runCollect)
				return { titles: titles.value, watched: first?.value }
			}).pipe(Effect.scoped, Effect.provide(titlesHandlers.pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))))
			expect(answers).toEqual({ titles: [], watched: [] })
		})
	)
})
