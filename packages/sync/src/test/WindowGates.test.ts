/**
 * #494: protocol 10's window is [10, 10], so a comparison with the version a feature arrived at (aliases at 4, the
 * watermark at 5, budgets at 9, …) is always true. The hub keeps none, and still answers what they gated.
 */
import { readdirSync, readFileSync } from "node:fs"

import { RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { Memory } from "../../../causalog/src/memory.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { EventSyncHandlers } from "../hub/SyncRpcServer.js"
import { SyncServerLive } from "../hub/SyncServer.js"
import { handshakeRequest } from "../protocol/SyncProtocol.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { syncProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import { TestAuth, TestAuthClient } from "./testAuthentication.js"

const gate = /[<>]=?\s*(ALIASES|WATERMARK|AUTHORSHIP|ADMISSION|CLOCK|BUDGETS)_PROTOCOL_VERSION/

const hubDir = new URL("../hub/", import.meta.url)
const sources = [
	...readdirSync(hubDir)
		.filter((name) => name.endsWith(".ts"))
		.map((name) => new URL(name, hubDir)),
	new URL("../protocol/SyncHub.ts", import.meta.url),
	new URL("./hubInProcess.ts", import.meta.url),
]

describe("#494: the version gates", () => {
	it.effect.fails("#494: the hub keeps no gate for a version below its window", () =>
		Effect.gen(function* () {
			expect(sources.length).toBeGreaterThan(2)
			const gated = sources.filter((url) => gate.test(readFileSync(url, "utf8"))).map((url) => url.pathname.split("/src/")[1])
			expect(gated).toEqual([])

			// A version 10 handshake still answers what the comparisons gated.
			const client = yield* RpcTest.makeClient(EventSyncRpcs)
			const answer = yield* client.Handshake(handshakeRequest(libraryRegistry, "phone-1"))
			expect(answer.protocolVersion).toBe(10)
			expect(answer.aliasVersion).toBe(0)
			expect(answer.budgets).toBeDefined()
		}).pipe(
			Effect.scoped,
			Effect.provide(
				EventSyncHandlers.pipe(
					Layer.provideMerge(Layer.fresh(SyncServerLive).pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))),
					Layer.provideMerge(TestAuth),
					Layer.provideMerge(TestAuthClient),
					Layer.provideMerge(syncProtocolClient(10))
				)
			)
		)
	)
})
