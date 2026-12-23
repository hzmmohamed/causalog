/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for what the SQLite store's layer provides (#368, G5-2): a device's store (`Store.Device`), failing
// with `Sqlite.LayerError`, needing a `SqlClient`. Checked by `pnpm typecheck`.

import { Schema as S } from "effect"

import * as Registry from "../../../causalog/src/Registry.js"
import { Sqlite } from "../index.js"

import type { Layer } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { StorageFailure } from "causalog"
import type { Store, StoreLayoutTooNew } from "causalog/store"

/** `true` only when `A` and `B` are the same type. */
type Equals<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const holds = <T extends true>(): T | undefined => undefined

const registry = Registry.define({ Test: { Thing: { payload: { name: S.String }, oneFactPer: ["name"] } } })

export const device: Layer.Layer<Store.Device, Sqlite.LayerError, SqlClient> = Sqlite.layer(registry)
holds<Equals<ReturnType<typeof Sqlite.layer>, Layer.Layer<Store.Device, Sqlite.LayerError, SqlClient>>>()
holds<Equals<Sqlite.LayerError, StorageFailure | StoreLayoutTooNew>>()
