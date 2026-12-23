/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for what the key-value store's layer provides (#368, G5-2): a device's store (`Store.Device`),
// failing with `Kv.LayerError` and needing nothing. Checked by `pnpm typecheck`.

import { Schema as S } from "effect"

import * as Registry from "../../../causalog/src/Registry.js"
import { Kv, ListenableKeyValueStore } from "../index.js"

import type { Layer } from "effect"
import type { StorageFailure, StoredRowUndecodable } from "causalog"
import type { Store, StoreLayoutTooNew } from "causalog/store"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const holds = <T extends true>(): T | undefined => undefined

const registry = Registry.define({ Test: { Thing: { payload: { name: S.String }, oneFactPer: ["name"] } } })

export const device: Layer.Layer<Store.Device, Kv.LayerError> = Kv.layer(registry, { store: ListenableKeyValueStore.memory() })
holds<Equals<ReturnType<typeof Kv.layer>, Layer.Layer<Store.Device, Kv.LayerError>>>()
holds<Equals<Kv.LayerError, StorageFailure | StoredRowUndecodable | StoreLayoutTooNew>>()
