/**
 * #497 (G3e, AP-10): an `Api` made with `debug: true` keeps an internal error's detail on the wire, for
 * development: a statement the store rejected, and a handler's defect. Without it, neither leaves the server.
 */
import { expect, it } from "@effect/vitest"
import { Cause, Context, Effect, Exit, Layer, Schema as S } from "effect"
import { RpcTest } from "effect/rpc"
import * as Causalog from "causalog"
import { EventStore, Model } from "causalog"
import { Memory } from "causalog/memory"

import { Api, Http } from "../index.js"
import { AddBook, commands, libraryRegistry, LoansOf, Titles } from "./fixture.js"

const { Command } = Model.kit(libraryRegistry)

/** A command whose handler dies. */
const Broken = Command.make("Broken", {
	description: "Dies in its handler.",
	offline: true,
	input: { title: S.String },
	emits: ["BookAdded"],
	handle: () => Effect.die(new Error("handler broke")),
})

const library = Model.make("Library", { events: libraryRegistry, commands: [...commands, Broken], queries: [LoansOf, Titles] })

/** A memory store whose every append fails with a statement the store rejected. */
const rejectingAppend = (() => {
	const memory = Memory.layer(libraryRegistry)
	return Layer.effectContext(
		Effect.map(Effect.context<Layer.Success<typeof memory>>(), (context) =>
			Context.add(context, EventStore, {
				...Context.get(context, EventStore),
				append: () => Effect.fail(new Causalog.StorageRejected({ message: 'relation "events" does not exist' }) as never),
			})
		)
	).pipe(Layer.provide(memory))
})()

const book = { title: "Seeing Like a State", member: "Mary" }

/** The text a client sees of `AddBook` (the store rejects it) and of `Broken`, over HTTP and over RPC. */
const seen = (api: Api.Any) =>
	Effect.gen(function* () {
		const overHttp = yield* Effect.promise(async () => {
			const web = Http.toWebHandler(api, rejectingAppend as never)
			const post = async (name: string, body: unknown) => {
				const response = await web.fetch(
					new Request(`http://library.test/commands/${name}`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body),
					})
				)
				return { status: response.status, text: await response.text() }
			}
			try {
				return { rejected: await post("AddBook", book), broken: await post("Broken", { title: "Metis" }) }
			} finally {
				await web.dispose()
			}
		})
		const overRpc = yield* Effect.gen(function* () {
			const client = (yield* RpcTest.makeClient(api.group)) as unknown as Record<
				string,
				(input: unknown) => Effect.Effect<unknown, unknown>
			>
			const defect = (exit: Exit.Exit<unknown, unknown>) => {
				expect(Exit.isFailure(exit)).toBe(true)
				return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""
			}
			return {
				rejected: defect(yield* Effect.exit(client.AddBook!(book))),
				broken: defect(yield* Effect.exit(client.Broken!({ title: "Metis" }))),
			}
		}).pipe(Effect.scoped, Effect.provide(api.handlers.pipe(Layer.provideMerge(rejectingAppend)) as never))
		return { overHttp, overRpc }
	})

it.effect.fails("#497: an Api made with debug keeps the detail of an internal error on the wire", () =>
	Effect.gen(function* () {
		// @ts-expect-error #497: not built yet
		const debug = Api.make(library, { expose: { commands: [AddBook, Broken] }, debug: true })
		const withDetail = yield* seen(debug)
		expect([withDetail.overHttp.rejected.status, withDetail.overHttp.broken.status]).toEqual([500, 500])
		expect(withDetail.overHttp.rejected.text).toContain("relation")
		expect(withDetail.overHttp.broken.text).toContain("handler broke")
		expect(withDetail.overRpc.rejected).toContain("relation")
		expect(withDetail.overRpc.broken).toContain("handler broke")

		const plain = yield* seen(Api.make(library, { expose: { commands: [AddBook, Broken] } }))
		expect([plain.overHttp.rejected.status, plain.overHttp.broken.status]).toEqual([500, 500])
		expect(plain.overHttp.rejected.text).not.toContain("relation")
		expect(plain.overHttp.broken.text).not.toContain("handler broke")
		expect(plain.overRpc.rejected).not.toContain("relation")
		expect(plain.overRpc.broken).not.toContain("handler broke")
	})
)
