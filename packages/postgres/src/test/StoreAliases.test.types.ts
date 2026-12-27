/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for what the Postgres store's layers provide (#368, G5-2): a hub's store (`Store.Hub`), and with
// `Postgres.layerQueue` also `SyncQueue` (`Store.Hub | SyncQueue`; a `Store.Device` from Postgres is a later
// layer's). Each fails with `Postgres.LayerError` and needs a `PgClient`. Checked by `pnpm typecheck`.

import { Schema as S } from "effect"

import * as Registry from "../../../causalog/src/Registry.js"
import { Postgres } from "../index.js"

import type { PgClient } from "@effect/sql-pg"
import type { Layer } from "effect"
import type { EventStoreReader, EventStoreWriter, Sequenced, Store } from "causalog/store"
import type { SyncQueue } from "causalog/sync-ports"

const registry = Registry.define({ Test: { Thing: { payload: { name: S.String }, oneFactPer: ["name"] } } })

export const hub: Layer.Layer<Store.Hub, Postgres.LayerError, PgClient.PgClient> = Postgres.layer(registry)
export const tracking: Layer.Layer<Store.Hub | SyncQueue, Postgres.LayerError, PgClient.PgClient> = Postgres.layerQueue(registry, {
	syncQueue: true,
})
export const serverless: Layer.Layer<Store.Hub, Postgres.LayerError, PgClient.PgClient> = Postgres.layerServerless(registry)
export const reader: Layer.Layer<EventStoreReader | Sequenced, Postgres.LayerError, PgClient.PgClient> =
	Postgres.layerReader(registry)
export const writer: Layer.Layer<EventStoreWriter, Postgres.LayerError, PgClient.PgClient> = Postgres.layerWriter(registry)

// Not a device's store: no `SyncWatermark`, with or without the queue.
// @ts-expect-error a Postgres layer is not a Store.Device
export const device: Layer.Layer<Store.Device, Postgres.LayerError, PgClient.PgClient> = Postgres.layerQueue(registry, {
	syncQueue: true,
})
