/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for `Sync.layerDevice` (#432, SY-4): the device is one layer, `Layer<Sync.Device, never, Store.Device>`,
// over the device store; reaching its hub over HTTP adds the `HttpClient` it takes from context. `Sync.rpc` takes
// the Effect that makes the client and provides the device's middlewares itself, so they are no requirement.
// Checked by `pnpm typecheck`.

import { Effect, Layer } from "effect"
import { RpcTest } from "effect/rpc"

import { Memory } from "../../../causalog/src/memory.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { Sync } from "../device.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"

import type { HttpClient } from "effect/http"
import type { Rpc, RpcGroup } from "effect/rpc"
import type { Store } from "causalog/store"
import type { StreamStateKV } from "causalog/sync-ports"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const holds = <T extends true>(): T | undefined => undefined

/** The hub's side of an in-process client: its handlers and its middlewares (the test's hub layer provides them). */
type HubSide = Rpc.ToHandler<RpcGroup.Rpcs<typeof EventSyncRpcs>> | Rpc.Middleware<RpcGroup.Rpcs<typeof EventSyncRpcs>>
declare const hubSide: Layer.Layer<HubSide>
const inProcess = RpcTest.makeClient(EventSyncRpcs).pipe(Effect.provide(hubSide))

declare const kv: StreamStateKV

// In process: the device's layer requires the device store, and nothing else.
export const phone: Layer.Layer<Sync.Device, never, Store.Device> = Sync.layerDevice(libraryRegistry, {
	origin: "phone-17",
	hub: Sync.rpc(inProcess, { bearer: "phone-token" }),
	push: { selectors: [], holdBack: "2 hours" },
	pull: [],
	state: Sync.layerStateInBacking(kv),
})

// Over HTTP: the HttpClient it takes from context, too.
const overHttp = Sync.layerDevice(libraryRegistry, {
	origin: "phone-17",
	hub: Sync.http("https://hub.example/rpc", { bearer: "phone-token" }),
	push: { selectors: [] },
	pull: [],
	state: Sync.layerStateInMemory,
})
holds<Equals<Layer.Success<typeof overHttp>, Sync.Device>>()
holds<Equals<Layer.Error<typeof overHttp>, never>>()
holds<Equals<Layer.Services<typeof overHttp>, Store.Device | HttpClient.HttpClient>>()
export const http: Layer.Layer<Sync.Device, never, Store.Device | HttpClient.HttpClient> = overHttp

// A device store provides everything the device needs.
export const assembled: Layer.Layer<Sync.Device> = phone.pipe(Layer.provide(Memory.layer(libraryRegistry)))

// Without the device store, it does not compile.
// @ts-expect-error the device requires the device store
export const storeless: Layer.Layer<Sync.Device> = phone

// The drain and the health read the device.
holds<Equals<Effect.Services<ReturnType<typeof Sync.drain>>, Sync.Device>>()
holds<Equals<Effect.Success<typeof Sync.health>, Sync.SyncHealth>>()
