/**
 * #497 (G3e, E-1): an input that does not decode is the core's `InputInvalid`, the same over RPC, over
 * HTTP and in process; `@causalog/api` keeps no `InvalidInput` of its own.
 */
import { expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer } from "effect"
import { RpcTest } from "effect/rpc"
import * as Causalog from "causalog"
import { Actor, Commands } from "causalog"
import { Memory } from "causalog/memory"

import { Api, Http } from "../index.js"
import { AddBook, library, libraryRegistry } from "./fixture.js"

const LibraryApi = Api.make(library, { expose: { commands: [AddBook] } })

/** An input of AddBook whose title is not a string. */
const undecodable = { title: 42, member: "Mary" }

it.effect.fails("#497: a client gets the same InputInvalid as code in process", () =>
	Effect.gen(function* () {
		// In process.
		const inProcessError = yield* Effect.flip(Commands.run(AddBook, undecodable as never)).pipe(
			Actor.provide(Actor.test()),
			Effect.provide(Memory.layer(libraryRegistry))
		)
		expect(inProcessError._tag).toBe("InputInvalid")
		// @ts-expect-error #497: not built yet
		const inProcess = inProcessError as Causalog.InputInvalid
		expect(inProcess.command).toBe("AddBook")
		expect(inProcess.path).toEqual(["title"])

		// Over RPC: the client's failure.
		const exit = yield* Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(LibraryApi.group)
			return yield* Effect.exit(client.AddBook(undecodable as never))
		}).pipe(Effect.scoped, Effect.provide(LibraryApi.handlers.pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))))
		expect(Exit.isFailure(exit)).toBe(true)
		if (!Exit.isFailure(exit)) return
		expect(Cause.hasDies(exit.cause)).toBe(false)
		const overRpc = Cause.squash(exit.cause)
		expect(overRpc).toMatchObject({ _tag: "InputInvalid", command: "AddBook", path: ["title"] })
		expect((overRpc as { readonly message: string }).message).toBe(inProcess.message)

		// Over HTTP: 400, tagged.
		const overHttp = yield* Effect.promise(async () => {
			const web = Http.toWebHandler(LibraryApi, Memory.layer(libraryRegistry))
			try {
				const response = await web.fetch(
					new Request("http://library.test/commands/AddBook", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(undecodable),
					})
				)
				return { status: response.status, body: (await response.json()) as { readonly _tag?: unknown } }
			} finally {
				await web.dispose()
			}
		})
		expect(overHttp.status).toBe(400)
		expect(overHttp.body._tag).toBe("InputInvalid")

		// One tag, the core's.
		const apiKeys = Object.keys(yield* Effect.promise(() => import("../index.js")))
		expect(apiKeys).not.toContain("InvalidInput")
		const rootKeys = Object.keys(yield* Effect.promise(() => import("causalog")))
		expect(rootKeys).toContain("InputInvalid")
	})
)
