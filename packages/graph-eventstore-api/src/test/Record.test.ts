// AE06 (DR-67): a command derived from a fact is an ordinary command in the Api. Its RPC procedure, its
// `POST /commands/<Tag>` route, its OpenAPI operation and its MCP tool are all named by the tag (no separate group
// for facts), described by the sentence made from the event's description, and its body is the derived input.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema as S } from "effect"
import { RpcTest } from "effect/rpc"
import { CommandRegistry, Model, Registry } from "graph-eventstore"
import { Memory } from "graph-eventstore/memory"

import { Ai, Api, Http } from "../index.js"

const depots = Registry.define({
	Org: {
		DepotOpened: { payload: { name: S.String, city: S.String }, oneFactPer: ["name"] },
		CourierOnboarded: {
			payload: { name: S.String },
			backlinks: { depot: "DepotOpened" },
			oneFactPer: ["name"],
			description: "a courier's onboarding at a depot",
		},
	},
})

const { Command } = Model.kit(depots)

const DepotOpened = Command.record("DepotOpened", { offline: true })
const CourierOnboarded = Command.record("CourierOnboarded", { offline: true })

const DepotsApi = Api.make(
	Model.make("Depots", {
		registry: depots,
		commands: new CommandRegistry(depots).add(DepotOpened).add(CourierOnboarded),
		queries: [],
	}),
	{ expose: { commands: ["DepotOpened", "CourierOnboarded"], queries: [] } }
)

type Json = { readonly [key: string]: any }

describe("Command.record in the Api (AE06)", () => {
	it("is an operation under /commands named by the tag, with the derived description and body", () => {
		const document = Http.openApi(DepotsApi) as unknown as Json
		expect(Object.keys(document.paths).sort()).toEqual(["/commands/CourierOnboarded", "/commands/DepotOpened"])
		const operation = document.paths["/commands/CourierOnboarded"].post
		expect(operation.description).toBe("Records a courier's onboarding at a depot.")
		expect(document.paths["/commands/DepotOpened"].post.description).toBe("Records a depot opened.")
		const resolve = (schema: Json): Json =>
			schema.$ref === undefined ? schema : resolve(document.components.schemas[schema.$ref.split("/").pop()])
		const body = resolve(operation.requestBody.content["application/json"].schema)
		expect(Object.keys(body.properties).sort()).toEqual(["depot", "name"])
		expect([...body.required].sort()).toEqual(["depot", "name"])
	})

	it("is an MCP tool named by the tag, with the same description", () => {
		const tools = Ai.toToolkit(DepotsApi).tools as unknown as Record<string, { readonly description?: string }>
		expect(Object.keys(tools)).toEqual(["DepotOpened", "CourierOnboarded"])
		expect(tools["CourierOnboarded"]?.description).toBe("Records a courier's onboarding at a depot.")
	})

	it.effect("is an RPC procedure named by the tag: the flat input in, the event named in camel case out", () =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(DepotsApi.group)
			const depot = (yield* client.DepotOpened({ name: "Cairo East", city: "Cairo" })).namedIds.depotOpened
			const courier = yield* client.CourierOnboarded({ name: "Ada", depot })
			expect(Object.keys(courier.namedIds)).toEqual(["courierOnboarded"])
			const missing = yield* Effect.flip(client.CourierOnboarded({ name: "Bo", depot: "bafyreinotanevent" } as never))
			expect(missing._tag).toBe("InvalidInput")
		}).pipe(Effect.scoped, Effect.provide(DepotsApi.handlers.pipe(Layer.provideMerge(Memory.layer(depots)))))
	)
})
