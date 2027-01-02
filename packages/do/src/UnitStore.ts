/**
 * The unit store: one whole causalog store on one Cloudflare Durable Object, built from the object's `ctx.storage`.
 * `UnitStore.layer` is the one way to put a store on a Durable Object. It is the SQLite store over the object's SQL
 * storage (`DurableObjectSql.layer`), each write one synchronous commit, fitted to the object's limits
 * ({@link Limits}): at most 100 bound parameters a statement, 8 MB a row and 10 GB an object.
 *
 * One object is one single-threaded writer, so one unit serves about 1,000 requests a second. A unit that grows
 * past 8 GB logs a warning, once each time the object wakes; at 10 GB the object refuses every write, and reads still answer.
 *
 * @since 0.1.0
 * @experimental
 */
import { Context, Effect, Layer } from "effect"
import { Sqlite } from "@causalog/sqlite"
import { SyncQueue, SyncWatermark } from "causalog/sync-ports"

import * as DurableObjectSql from "./DurableObjectSql.js"
import { Limits } from "./Limits.js"

import type { Registry } from "causalog"
import type { RetentionOptions, Store, Wake } from "causalog/store"
import type { DurableObjectStorage } from "./Storage.js"

/**
 * What {@link layer} takes: the object's storage, its epoch, a hook after each commit, and the retention options.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Options extends RetentionOptions {
	/** The object's `ctx.storage` (in a test, the shim of `@causalog/do/testing`). */
	readonly storage: DurableObjectStorage
	/**
	 * The unit's epoch, part of every position it issues. Default 1. Raise it in the deploy after a point-in-time
	 * restore of the object: the restored unit then refuses the positions issued before, with
	 * `PositionFromAnotherInstance`, where under the same epoch it would accept positions that name events the restore
	 * took away. Never lower it.
	 */
	readonly epoch?: number
	/**
	 * Runs after each commit that stored at least one event (an append, or the events a device pushed), with the last
	 * position it stored and the tags of the events it stored; the events can be read when it runs. A hook that fails
	 * or dies does not fail the write: it is logged as a warning.
	 */
	readonly onAppended?: (signal: Wake.Signal) => Effect.Effect<void>
}

/**
 * Why {@link layer} fails to build: a statement of the store's own failed, or the unit records a layout newer than
 * this build knows (`StoreLayoutTooNew`, naming both), when a newer version of the application wrote it. The unit is
 * left as it was.
 *
 * @since 0.1.0
 * @experimental
 */
export type LayerError = Sqlite.LayerError

/** The table of a unit's events; the store's side tables are named from it. */
const table = "events"

/** The share of {@link Limits.objectBytes} past which a unit warns that it is nearly full. */
const nearlyFull = 0.8

/** The events a unit's cache keeps: an object has 128 MB of memory. */
const cacheCapacity = 1_000

/** `n` with its thousands grouped: `8,100,000,000`. */
const grouped = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")

/**
 * The store of a Durable Object, from its storage: `EventStore`, its reader and writer views, `Sequenced`,
 * `Prunable`, the alias table and what a hub receives devices' events with (`SyncInbox`, `SyncStatus`, the
 * `DeviceLedger`, the `QuarantineStore`), all of {@link Store.Hub}, from one instance. It needs nothing else. A unit
 * has no hub of its own to push to, so it has no `SyncQueue`.
 *
 * Built again on the same storage (the object woke again), it has every event, the same head, and accepts the
 * positions it issued before. It takes its layout from its own code ({@link describe}), brings an older unit to it,
 * and refuses one a newer build wrote. An event whose row would be over 8 MB is refused, with `StorageRejected`
 * naming its tag, its size and the limit, before anything of the write is stored; so is a write the object refuses
 * as full, naming its 10 GB.
 *
 * **Example** (The store of a Durable Object)
 *
 * ```ts
 * import { Effect, Schema as S } from "effect"
 * import { UnitStore, type DurableObjectStorage } from "@causalog/do"
 * import { EventStore, Model, Registry } from "causalog"
 *
 * const parcels = Registry.define({
 *   Shipping: { ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
 * })
 * const kit = Model.kit(parcels)
 *
 * // `storage` is the object's `ctx.storage`; the deploy raises `epoch` after a point-in-time restore.
 * export const parcelsHeld = (storage: DurableObjectStorage, epoch: number) =>
 *   Effect.flatMap(EventStore, (store) => store.count(kit.Filter.tag("ParcelRegistered"))).pipe(
 *     Effect.provide(UnitStore.layer(parcels, { storage, epoch }))
 *   )
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layer = (registry: Registry.Any, options: Options): Layer.Layer<Store.Hub, LayerError> =>
	Layer.unwrap(
		Effect.sync(() => {
			const { storage, epoch, onAppended, ...retention } = options
			// Once per build, that is each time the object wakes: the unit warns the first time a commit leaves it nearly full.
			let warned = false
			const sizeCheck = Effect.suspend(() => {
				if (warned) return Effect.void
				let size: number
				try {
					size = storage.sql.databaseSize
				} catch {
					return Effect.void
				}
				if (size <= Limits.objectBytes * nearlyFull) return Effect.void
				warned = true
				return Effect.logWarning(
					`The Durable Object's unit holds ${grouped(size)} bytes, over ${nearlyFull * 100}% of the ` +
						`${grouped(Limits.objectBytes)} bytes (10 GB) one object stores. At 10 GB every write is refused; ` +
						"delete events or move them out of this unit."
				).pipe(Effect.annotateLogs({ databaseBytes: size, objectBytes: Limits.objectBytes }))
			})
			const store = Sqlite.layer(registry, {
				...retention,
				tableName: table,
				maxBoundParameters: Limits.boundParameters,
				maxRowBytes: Limits.rowBytes,
				maxDatabaseBytes: Limits.objectBytes,
				cacheCapacity,
				epoch: epoch ?? 1,
				onAppended: (signal) =>
					onAppended === undefined ? sizeCheck : Effect.andThen(sizeCheck, Effect.suspend(() => onAppended(signal))),
			}).pipe(Layer.provide(DurableObjectSql.layer({ storage })))
			return Layer.effectContext(
				Effect.map(Layer.build(store), (services) => Context.omit(SyncQueue, SyncWatermark)(services) as Context.Context<Store.Hub>)
			)
		})
	)

/**
 * What a unit's store puts in its object, as data, without a storage: its table, the layout this build brings it
 * to, and a hash of both. A deployment manifest records it (`Deployment.manifest(model, { store: UnitStore.describe() })`),
 * and it equals what a fresh unit records.
 *
 * **Example** (The layout a deployment manifest records)
 *
 * ```ts
 * import { Deployment, Model, Registry } from "causalog"
 * import { UnitStore } from "@causalog/do"
 * import { Schema as S } from "effect"
 *
 * const parcels = Registry.define({
 *   Shipping: { ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
 * })
 * const Shipping = Model.make("Shipping", { events: parcels, commands: [], queries: [], rules: [] })
 *
 * // No object: the layout is this build's.
 * export const manifest = Deployment.manifest(Shipping, { store: UnitStore.describe() })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const describe = (): Sqlite.Layout => Sqlite.describe({ tableName: table })
