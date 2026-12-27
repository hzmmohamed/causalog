/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for what the key-value store's layer provides (#368, G5-2): a device's store (`Store.Device`),
// failing with `Kv.LayerError` and needing nothing. Checked by `pnpm typecheck`.

import { Schema as S } from "effect"

import * as Registry from "../../../causalog/src/Registry.js"
import { Kv } from "../index.js"

import type { Layer } from "effect"
import type { StorageFailure, StoredRowUndecodable } from "causalog"
import type { Store, StoreLayoutTooNew } from "causalog/store"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const holds = <T extends true>(): T | undefined => undefined

const registry = Registry.define({ Test: { Thing: { payload: { name: S.String }, oneFactPer: ["name"] } } })

export const device: Layer.Layer<Store.Device, Kv.LayerError> = Kv.layer(registry, { backing: Kv.Backing.memory() })
holds<Equals<ReturnType<typeof Kv.layer>, Layer.Layer<Store.Device, Kv.LayerError>>>()
holds<Equals<Kv.LayerError, StorageFailure | StoredRowUndecodable | StoreLayoutTooNew>>()

// `Kv.Backing` is a type as well as the backings the package ships: an application's own storage is any object
// with its members (`setMany` optional), and the memory backing is one.
const values = new Map<string, string>()
export const own: Kv.Backing = {
	get: (key) => values.get(key),
	set: (key, value) => void values.set(key, value),
	delete: (key) => values.delete(key),
	keys: (prefix) => [...values.keys()].filter((key) => key.startsWith(prefix)),
	listen: () => () => undefined,
}
export const memory: Kv.Backing = Kv.Backing.memory()
export const overOwn: Layer.Layer<Store.Device, Kv.LayerError> = Kv.layer(registry, { backing: own })
// @ts-expect-error -- a backing that cannot list its keys
export const partial: Kv.Backing = { get: () => undefined, set: () => undefined, delete: () => false, listen: () => () => undefined }
// @ts-expect-error -- the option is `backing`
export const oldOption = Kv.layer(registry, { store: Kv.Backing.memory() })
// @ts-expect-error -- the backing is not constructed
export const constructed = new Kv.Backing()

// The metrics `onMetric` receives, and their label.
export const metric = (m: Kv.Metric): Kv.MetricOp => m.op
holds<Equals<typeof Kv.Metrics.UNLABELLED, "UNLABELLED">>()
