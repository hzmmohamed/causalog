/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for T28: a capability is a Layer requirement, so a program that
// needs one a layer does not provide does not compile against that layer, and
// the conformance suite's capability flags are fixed by the layer type.
// Checked by `pnpm typecheck`.

import { Effect, Layer, Schema as S } from "effect"

import * as Registry from "../../../causalog/src/Registry.js"
import { Memory } from "../../../causalog/src/memory.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Postgres } from "../index.js"
import { Prunable, Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { SyncInbox, SyncQueue, SyncStatus } from "../../../causalog/src/SyncPorts.js"

import type { PgClient } from "@effect/sql-pg"
import type { CapabilitiesOf, Capability } from "@causalog/testing/store"
import type { PostgresStoreOptions } from "../index.js"

const registry = Registry.define({
	Test: {
		Thing: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})

/** Needs the core and `Prunable`. */
const prune = Effect.flatMap(Prunable, (prunable) => prunable.deleteEvents(["x"]))

/** Needs `Sequenced`. */
const head = Effect.flatMap(Sequenced, (sequenced) => sequenced.head.current)

// The memory layer provides the core, `Sequenced` and `Prunable`: nothing is left to provide.
export const onMemory: Effect.Effect<number, unknown, never> = Effect.provide(
	Effect.andThen(head, prune),
	Memory.layer(registry)
)

// A layer without `Prunable` (the Postgres reader: `EventStoreReader` and
// `Sequenced`) leaves the requirement unmet: the program does not compile
// where nothing else provides it.
export const headOnReader: Effect.Effect<number, unknown, PgClient.PgClient> = Effect.provide(
	head,
	Postgres.layerReader(registry)
)
// @ts-expect-error -- `Prunable` is not provided by the reader layer
export const pruneOnReader: Effect.Effect<number, unknown, PgClient.PgClient> = Effect.provide(
	prune,
	Postgres.layerReader(registry)
)

// A core-only layer satisfies neither capability.
declare const coreOnly: Layer.Layer<EventStore>
// @ts-expect-error -- `Sequenced` is not provided by a core-only layer
export const headOnCore: Effect.Effect<number, unknown, never> = Effect.provide(head, coreOnly)

// The sync ports are Layer requirements too (T28, part 3). The memory layer
// provides all three; of the Postgres layers only `Postgres.layerQueue`
// provides `SyncQueue`.
/** Needs `SyncQueue`. */
const pending = Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains("device"))
/** Needs `SyncInbox` and `SyncStatus`. */
const progress = Effect.andThen(SyncInbox, Effect.flatMap(SyncStatus, (status) => status.syncProgress()))

export const pendingOnMemory: Effect.Effect<unknown, unknown, never> = Effect.provide(
	Effect.andThen(pending, progress),
	Memory.layer(registry)
)
export const pendingOnTrackingPostgres: Effect.Effect<unknown, unknown, PgClient.PgClient> = Effect.provide(
	pending,
	Postgres.layerQueue(registry, Postgres.options({ syncQueue: true }))
)
export const progressOnPostgres: Effect.Effect<unknown, unknown, PgClient.PgClient> = Effect.provide(
	progress,
	Postgres.layer(registry)
)
// @ts-expect-error -- `SyncQueue` is not provided by `Postgres.layer`
export const pendingOnPostgres: Effect.Effect<unknown, unknown, PgClient.PgClient> = Effect.provide(
	pending,
	Postgres.layer(registry)
)
// @ts-expect-error -- nor by `Postgres.layer` over a layout that keeps the queue
export const pendingOnQueuedLayout: Effect.Effect<unknown, unknown, PgClient.PgClient> = Effect.provide(
	pending,
	Postgres.layer(registry, Postgres.options({ syncQueue: true }))
)
// @ts-expect-error -- nor by the serverless store
export const pendingOnServerless: Effect.Effect<unknown, unknown, PgClient.PgClient> = Effect.provide(
	pending,
	Postgres.layerServerless(registry, Postgres.options({ syncQueue: true }))
)

// `Postgres.layerQueue` takes only options whose layout keeps the queue (`syncQueue: true`).
// @ts-expect-error -- options without `syncQueue`
export const queueWithoutSyncQueue = Postgres.layerQueue(registry, { tableName: "events" })
// @ts-expect-error -- options with `syncQueue: false`
export const queueWithSyncQueueFalse = Postgres.layerQueue(registry, { syncQueue: false })
const plainOptions: PostgresStoreOptions = { syncQueue: true }
// @ts-expect-error -- a value whose type does not say `syncQueue: true`
export const queueWithWidenedOptions = Postgres.layerQueue(registry, plainOptions)
export const queueWithCheckedLayout = Postgres.layerQueue(registry, { ...Postgres.options({ syncQueue: true }), layout: "check" })

// The serverless store neither migrates nor checks the layout: `layout` is refused.
// @ts-expect-error -- `layout: "check"`
export const serverlessChecking = Postgres.layerServerless(registry, { layout: "check" })
const checking = { tableName: "events", layout: "check" } as const
// @ts-expect-error -- a value that carries `layout`
export const serverlessFromChecking = Postgres.layerServerless(registry, checking)
// @ts-expect-error -- `layout` takes "migrate" or "check" only
export const layerWithOtherLayout = Postgres.layer(registry, { layout: "trust" })
// @ts-expect-error -- the core carries no sync member
export const pendingOnCore = Effect.flatMap(EventStore, (store) => store.getPendingChains("device"))

// The conformance flags follow the layer type.
export const memoryFlags: CapabilitiesOf<Capability> = {
	sequenced: true,
	prunable: true,
	syncQueue: true,
	syncInbox: true,
	syncStatus: true,
}
export const coreFlags: CapabilitiesOf<never> = {
	// @ts-expect-error -- a store whose layer lacks `Sequenced` cannot declare it
	sequenced: true,
	prunable: false,
	// @ts-expect-error -- nor a sync port it lacks
	syncQueue: true,
	syncInbox: false,
	syncStatus: false,
}
