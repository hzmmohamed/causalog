/** The SQLite store's event cache, and the backlink migrators that read through it. */
import { storageFailureOf } from "causalog/store/authoring"
import * as SqlClient from "effect/sql/SqlClient"
import { Cache, DateTime, Duration, Effect, Exit, Metric } from "effect"
import * as Schema from "effect/Schema"
import { EventNotFound, type ReadFailure, type StorageFailure } from "causalog"
import type { Position } from "causalog/store"
import type { Registry } from "causalog"
import { makeBacklinkMigrator, presentBacklinks } from "causalog/internal"
import type { PathAgreementReader } from "causalog/internal"
import { EntrySql, parseJsonFields, toStoredEvent } from "./Decode.js"
import type { SqliteStoreConfig } from "./Config.js"

/**
 * Creates the Cached Lookup logic for SQLite.
 */
const makeCachedLookup = <Reg extends Registry.Any>(
	registry: Reg,
	sql: SqlClient.SqlClient,
	table: string,
	positionOf: (seq: number) => Position,
	cacheHitsTotal: Metric.Counter<number>,
	cacheMissesTotal: Metric.Counter<number>,
	capacity: number
) => {
	/** The stored event, uncached. */
	const fetchStored = (id: string) =>
		sql`
			SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at, rev
			FROM ${sql(table)}
			WHERE id = ${id}
		`.pipe(
			Effect.flatMap((rows) =>
				rows[0] === undefined
					? Effect.logDebug("Event not found in database", { id }).pipe(
							Effect.andThen(Effect.fail(new EventNotFound({ id })))
						)
					: Effect.sync(() =>
							toStoredEvent(
								registry,
								Schema.decodeUnknownSync(EntrySql)(
									parseJsonFields(rows[0] as Record<string, unknown>)
								),
								positionOf
							)
						)
			)
		)

	const lookup = Effect.fn("causalog.sqlite.cache_lookup")(function* (id: string) {
		yield* Effect.annotateCurrentSpan("cache.key", id)
		const startTime = yield* DateTime.now

		yield* Metric.update(cacheMissesTotal, 1)
		yield* Effect.logDebug("Cache miss, fetching from database", { id })

		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "cache_lookup",
			"cache.operation": "miss",
		})

		const node = yield* fetchStored(id)
		const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))

		yield* Effect.annotateCurrentSpan({
			"cache.fetch_duration_ms": durationMs,
			"cache.event_tag": node.tag,
		})

		yield* Effect.logDebug("Cache entry fetched from database", {
			id,
			tag: node.tag,
			durationMs,
		})

		return node
	})

	// A failed lookup is not kept: the event may be stored a moment later (B11).
	return Cache.makeWith(lookup, {
		capacity,
		timeToLive: (exit) => (Exit.isSuccess(exit) ? "5 minutes" : Duration.zero),
	}).pipe(Effect.map((cache) => ({ cache, fetchStored })))
}

export const makeCaches = <Reg extends Registry.Any>(
	config: SqliteStoreConfig<Reg>,
	deps: { readonly eventPosition: (seq: number) => Position }
) =>
	Effect.gen(function* () {
		const { eventRegistry, sql, table, cacheHitsTotal, cacheMissesTotal } = config
		const { eventPosition } = deps

		// Create the cache
		const { cache, fetchStored } = yield* makeCachedLookup(
			eventRegistry,
			sql,
			table,
			eventPosition,
			cacheHitsTotal,
			cacheMissesTotal,
			Math.max(1, config.options?.cacheCapacity ?? 10_000)
		)

		// Added backlinks (EventRegistry.addBacklink) are derived at read time
		// for events stored before them, from their causal past only, and
		// cached per event. The cache above holds the stored (raw) nodes.
		const migrator = yield* makeBacklinkMigrator(eventRegistry, {
			fetchRaw: (id) =>
				Cache.get(cache, id).pipe(
					Effect.mapError((e) =>
						e._tag === "EventNotFound" ? e : storageFailureOf(e)
					)
				),
		})

		// Rule checking runs inside append's transaction, which holds the only
		// connection; the cache's lookup would wait for it, so read uncached.
		const readUncached = (id: string) =>
			fetchStored(id).pipe(
				Effect.mapError((e) =>
					e._tag === "EventNotFound" ? e : storageFailureOf(e)
				)
			)
		const transactionMigrator = yield* makeBacklinkMigrator(eventRegistry, {
			fetchRaw: readUncached,
		})

		/** Stored events as rule checking reads them: added backlinks derived. */
		const agreementReader: PathAgreementReader<EventNotFound | ReadFailure> = {
			node: (id) =>
				readUncached(id).pipe(
					Effect.flatMap(transactionMigrator.apply),
					Effect.map((node) => ({
						id,
						tag: node.tag,
						backlinks: presentBacklinks(node.backlinks),
						backlinkPaths: {},
						ancestorClosure: node.ancestors,
					}))
				),
			withTag: (ids, tag) =>
				ids.length === 0
					? Effect.succeed([])
					: sql<{ id: string }>`
								SELECT id FROM ${sql(table)} WHERE tag = ${tag} AND id IN ${sql.in(ids)}
							`.pipe(
							Effect.map((rows) => rows.map((row) => String(row.id))),
							Effect.mapError((e) => storageFailureOf(e))
						),
		}

		return { cache, migrator, transactionMigrator, agreementReader }
	})

/** A store's {@link makeCaches}. */
export type Caches<Reg extends Registry.Any> = Effect.Success<ReturnType<typeof makeCaches<Reg>>>
