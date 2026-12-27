/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for the replicator's stream state (#368, SY-11): `Replicator.layer` requires a `StreamStateStore`
// beside the `Hub` and the `SyncInbox`, so a device that forgets one does not compile (it used to restart every
// selection from the beginning, silently). `StreamState.layerMemory` and `StreamState.layerKv(kv)` provide it.
// Checked by `pnpm typecheck`.

import { Layer } from "effect"

import { Memory } from "../../../causalog/src/memory.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { Replicator, layer as replicatorLayer } from "../device/Replicator.js"
import * as StreamState from "../device/StreamState.js"

import type { Hub, StreamStateKV, SyncInbox } from "causalog/sync-ports"
import type { StreamStateStore } from "../device/StreamState.js"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const holds = <T extends true>(): T | undefined => undefined

// What the replicator's layer requires: the hub, the inbox and the stream state.
holds<Equals<Layer.Success<typeof replicatorLayer>, Replicator>>()
holds<Equals<Layer.Error<typeof replicatorLayer>, never>>()
holds<Equals<Layer.Services<typeof replicatorLayer>, Hub | SyncInbox | StreamStateStore>>()

// The two state layers: a StreamStateStore, no error, no requirement.
export const inMemory: Layer.Layer<StreamStateStore> = StreamState.layerMemory
declare const kv: StreamStateKV
export const overKv: Layer.Layer<StreamStateStore> = StreamState.layerKv(kv)

declare const hub: Layer.Layer<Hub>
const store = Memory.layer(libraryRegistry)

// With a state store, the device's replicator needs nothing more.
export const device: Layer.Layer<Replicator> = replicatorLayer.pipe(
	Layer.provide(StreamState.layerMemory),
	Layer.provide(Layer.mergeAll(store, hub))
)

// Forgetting it is a type error.
// @ts-expect-error the replicator requires a StreamStateStore
export const forgot: Layer.Layer<Replicator> = replicatorLayer.pipe(Layer.provide(Layer.mergeAll(store, hub)))
