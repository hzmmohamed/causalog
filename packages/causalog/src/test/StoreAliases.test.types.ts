/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for what a store's layer provides (#368, G5-2): `Store.Core`, `Store.Hub` and `Store.Device` in
// `causalog/store` are PG-1's sets, and the memory store's layer is a device's store that cannot fail and needs
// nothing. Checked by `pnpm typecheck`.

import type { Layer } from "effect"

import type { AliasTable } from "../AliasTable.js"
import type { EventStore, EventStoreReader, EventStoreWriter } from "../EventStore.js"
import { Memory } from "../memory.js"
import type { Store } from "../store.js"
import type { Prunable, Sequenced } from "../StoreCapabilities.js"
import type {
	DeviceLedger,
	QuarantineStore,
	SyncInbox,
	SyncQueue,
	SyncStatus,
	SyncWatermark,
} from "../sync-ports.js"
import { libraryRegistry } from "./libraryFixture.js"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const holds = <T extends true>(): T | undefined => undefined

// The three sets, each the one before it and the ports it adds.
holds<Equals<Store.Core, EventStore | EventStoreReader | EventStoreWriter | Sequenced | Prunable | AliasTable>>()
holds<Equals<Exclude<Store.Hub, Store.Core>, SyncInbox | SyncStatus | DeviceLedger | QuarantineStore>>()
holds<Equals<Exclude<Store.Device, Store.Hub>, SyncQueue | SyncWatermark>>()

// The memory store's layer: Layer<Store.Device>, no error, no requirement.
const memory: Layer.Layer<Store.Device> = Memory.layer(libraryRegistry)
holds<Equals<typeof memory, ReturnType<typeof Memory.layer>>>()

// A hub's store does not provide what a device pushes with.
declare const hubStore: Layer.Layer<Store.Hub>
// @ts-expect-error a hub's store has no SyncQueue
const _device: Layer.Layer<Store.Device> = hubStore
