/**
 * #366 (G3a): a client of an `Api` sees a storage failure by its cause. A store it cannot reach, or one that is
 * busy, is a retryable tag (HTTP 503); a statement the store rejected is an internal error (a defect over RPC,
 * HTTP 500), and its text never leaves the server.
 */
import { expect, it } from "@effect/vitest"
import { Cause, Context, Effect, Exit, Layer } from "effect"
import { RpcTest } from "effect/rpc"
import * as Causalog from "causalog"
import { EventStore } from "causalog"
import { Memory } from "causalog/memory"

import { Api, Http } from "../index.js"
import { AddBook, library, libraryRegistry } from "./fixture.js"

const LibraryApi = Api.make(library, { expose: { commands: [AddBook] } })

/** A memory store whose every append fails with `failure`. */
const failingAppend = (failure: unknown) => {
	const memory = Memory.layer(libraryRegistry)
	return Layer.effectContext(
		Effect.map(Effect.context<Layer.Success<typeof memory>>(), (context) =>
			Context.add(context, EventStore, {
				...Context.get(context, EventStore),
				append: () => Effect.fail(failure as never),
			})
		)
	).pipe(Layer.provide(memory))
}

const book = { title: "Seeing Like a State", member: "Mary" }

/** `AddBook` run over RPC (the in-process test client) while append fails with `failure`: its exit. */
const overRpc = (failure: unknown) =>
	Effect.gen(function* () {
		const client = yield* RpcTest.makeClient(LibraryApi.group)
		return yield* Effect.exit(client.AddBook(book))
	}).pipe(Effect.scoped, Effect.provide(LibraryApi.handlers.pipe(Layer.provideMerge(failingAppend(failure)))))

/** `AddBook` posted over plain HTTP while append fails with `failure`: the status and the body's text. */
const overHttp = (failure: unknown) =>
	Effect.promise(async () => {
		const web = Http.toWebHandler(LibraryApi, failingAppend(failure))
		try {
			const response = await web.fetch(
				new Request("http://library.test/commands/AddBook", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(book),
				})
			)
			return { status: response.status, text: await response.text() }
		} finally {
			await web.dispose()
		}
	})

it.effect.fails(
	"#366: a client sees an unreachable store as retryable and a rejected statement as an internal error",
	() =>
		Effect.gen(function* () {
			// @ts-expect-error #366: not built yet
			const unreachable = new Causalog.StorageUnreachable({ message: "connect ECONNREFUSED 10.0.0.5:5432" })
			// @ts-expect-error #366: not built yet
			const busy = new Causalog.StorageBusy({ message: "deadlock detected" })
			// @ts-expect-error #366: not built yet
			const rejected = new Causalog.StorageRejected({ message: 'relation "events" does not exist' })

			// Over RPC.
			const rpcUnreachable = yield* overRpc(unreachable)
			expect(Exit.isFailure(rpcUnreachable) && Cause.squash(rpcUnreachable.cause)).toMatchObject({
				_tag: "StorageUnreachable",
			})
			const rpcBusy = yield* overRpc(busy)
			expect(Exit.isFailure(rpcBusy) && Cause.squash(rpcBusy.cause)).toMatchObject({ _tag: "StorageBusy" })
			const rpcRejected = yield* overRpc(rejected)
			expect(Exit.isFailure(rpcRejected)).toBe(true)
			if (Exit.isFailure(rpcRejected)) {
				expect(Cause.hasDies(rpcRejected.cause)).toBe(true)
				expect(Cause.hasFails(rpcRejected.cause)).toBe(false)
				expect(Cause.pretty(rpcRejected.cause)).not.toContain("relation")
			}

			// Over HTTP.
			const httpUnreachable = yield* overHttp(unreachable)
			const httpBusy = yield* overHttp(busy)
			const httpRejected = yield* overHttp(rejected)
			expect([httpUnreachable.status, httpBusy.status, httpRejected.status]).toEqual([503, 503, 500])
			expect(httpRejected.text).not.toContain("relation")
		})
)
