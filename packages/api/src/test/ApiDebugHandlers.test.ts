/**
 * `Api.make`'s `debug` reaches every handler that hides an internal error's detail: a query's, a watch's, and
 * the request-context middleware of `Api.withRequestContext`. With it, the detail reaches the caller (the 500
 * body, the RPC defect); without it, neither does.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Context, Effect, Exit, Layer, Stream } from "effect"
import { RpcTest } from "effect/rpc"
import { StorageRejected } from "causalog"
import { EventStoreReader } from "causalog/store"
import { Memory } from "causalog/memory"

import { Api } from "../index.js"
import { AddBook, library, libraryRegistry, Titles } from "./fixture.js"

/** A memory store whose every read fails with a statement the store rejected. */
const rejectingReads = (() => {
	const memory = Memory.layer(libraryRegistry)
	return Layer.effectContext(
		Effect.map(Effect.context<Layer.Success<typeof memory>>(), (context) =>
			Context.add(context, EventStoreReader, {
				...Context.get(context, EventStoreReader),
				query: () => Stream.fail(new StorageRejected({ message: 'relation "events" does not exist' })) as never,
			})
		)
	).pipe(Layer.provide(memory))
})()

type Procedures = Record<string, (input: unknown) => Effect.Effect<unknown, unknown>>
type Watchers = Record<string, (input: unknown) => Stream.Stream<unknown, unknown>>

/** The text of a failed exit's cause, as a client sees it; a success fails the test. */
const defectOf = (exit: Exit.Exit<unknown, unknown>): string => {
	expect(Exit.isFailure(exit)).toBe(true)
	return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""
}

/** POSTs `body` to `path` of the Api's HTTP endpoints over `layer`: the status and the body's text. */
const post = (api: Api.Any, layer: Layer.Layer<any>, path: string, body: unknown) =>
	Effect.promise(async () => {
		const web = Api.toWebHandler(api, layer as never)
		try {
			const response = await web.fetch(
				new Request(`http://library.test${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				})
			)
			return { status: response.status, text: await response.text() }
		} finally {
			await web.dispose()
		}
	})

/** What a client sees of the query `Titles` (its store rejects the read): over HTTP, over RPC, and its watch. */
const querySeen = (api: Api.Any) =>
	Effect.gen(function* () {
		const overHttp = yield* post(api, rejectingReads, "/queries/Titles", {})
		const { overRpc, watched } = yield* Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(api.group)
			const procedures = client as unknown as Procedures
			const watchers = client as unknown as Watchers
			return {
				overRpc: defectOf(yield* Effect.exit(procedures.Titles!({}))),
				watched: defectOf(yield* Effect.exit(Stream.runCollect(Stream.take(watchers["Titles.watch"]!({ params: {} }), 1)))),
			}
		}).pipe(Effect.scoped, Effect.provide(Api.layerHandlers(api).pipe(Layer.provideMerge(rejectingReads)) as never))
		return { overHttp, overRpc, watched }
	})

/** A request context that dies building the request's services. */
const broken = (api: Api.Any) => Api.withRequestContext(api, () => Effect.die(new Error("context broke")))

/** What a client sees of `AddBook` when the request context dies: over HTTP and over RPC. */
const contextSeen = (api: Api.Any) =>
	Effect.gen(function* () {
		const book = { title: "Seeing Like a State", member: "Mary" }
		const memory = Memory.layer(libraryRegistry)
		const overHttp = yield* post(api, memory, "/commands/AddBook", book)
		const overRpc = yield* Effect.gen(function* () {
			const client = (yield* RpcTest.makeClient(api.group)) as unknown as Procedures
			return defectOf(yield* Effect.exit(client.AddBook!(book)))
		}).pipe(Effect.scoped, Effect.provide(Api.layerHandlers(api).pipe(Layer.provideMerge(memory)) as never))
		return { overHttp, overRpc }
	})

describe("Api.make's debug, beyond a command's handler", () => {
	it.effect("a query's and a watch's rejected statement reach the caller with debug, and only then", () =>
		Effect.gen(function* () {
			const debug = yield* querySeen(Api.make(library, { expose: { queries: [Titles] }, debug: true }))
			expect(debug.overHttp.status).toBe(500)
			expect(debug.overHttp.text).toContain("relation")
			expect(debug.overRpc).toContain("relation")
			expect(debug.watched).toContain("relation")

			const plain = yield* querySeen(Api.make(library, { expose: { queries: [Titles] } }))
			expect(plain.overHttp.status).toBe(500)
			expect(plain.overHttp.text).not.toContain("relation")
			expect(plain.overRpc).not.toContain("relation")
			expect(plain.watched).not.toContain("relation")
		})
	)

	it.effect("a request context's defect reaches the caller with debug, and only then", () =>
		Effect.gen(function* () {
			const debug = yield* contextSeen(broken(Api.make(library, { expose: { commands: [AddBook] }, debug: true })))
			expect(debug.overHttp.status).toBe(500)
			expect(debug.overHttp.text).toContain("context broke")
			expect(debug.overRpc).toContain("context broke")

			const plain = yield* contextSeen(broken(Api.make(library, { expose: { commands: [AddBook] } })))
			expect(plain.overHttp.status).toBe(500)
			expect(plain.overHttp.text).not.toContain("context broke")
			expect(plain.overRpc).not.toContain("context broke")
		})
	)
})
