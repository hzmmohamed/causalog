// The model on the memory store: a command, a query, the Api over HTTP, and `Verify.model`.
import { Effect } from "effect"
import { Actor, Commands, Queries } from "causalog"
import { Memory } from "causalog/memory"
import { Http } from "@causalog/api"
import { Verify } from "@causalog/testing"
import { afterAll, describe, expect, it } from "vitest"

import { AppApi } from "../src/api.ts"
import { ItemAdded } from "../src/commands.ts"
import { events } from "../src/events.ts"
import { App, verifyOptions } from "../src/model.ts"
import { Items } from "../src/queries.ts"

const handler = Http.toWebHandler(AppApi, Memory.layer(events))
afterAll(() => handler.dispose())

describe("app", () => {
	it("records an item and reads it back", async () => {
		const items = await Effect.runPromise(
			Effect.gen(function* () {
				const { ids } = yield* Commands.run(ItemAdded, { name: "a first item" })
				const answer = yield* Queries.run(Items, {})
				return { id: ids.itemAdded, value: answer.value }
			}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(events)))
		)
		expect(items.value).toEqual([{ item: items.id, name: "a first item" }])
	})

	it("serves the command over HTTP", async () => {
		const response = await handler.fetch(
			new Request("http://localhost/commands/ItemAdded", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name: "over HTTP" }),
			})
		)
		expect(response.status).toBe(200)
	})

	// Next: a test per command and query you add; `Verify.model` below checks every rule against them all.
	it("passes Verify.model", async () => {
		await Effect.runPromise(Verify.model(App, verifyOptions))
	}, 120_000)
})
