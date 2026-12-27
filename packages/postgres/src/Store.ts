/**
 * The Postgres event store: one instance built from its parts (config, schema
 * migration, caches, backlink migrations, reads, sync ports, live delivery,
 * append, contexts). The layers that provide it are in `Layers.ts`.
 */
import { PgClient } from "@effect/sql-pg"
import { Context, Effect, Scope } from "effect"
import { getByIdWithTag, ID_FORMAT_VERSION, queryOf, seqPositionFor } from "causalog/internal"
import type { StoreInstance } from "causalog/internal"
import { storageFailureOf } from "causalog/store/authoring"
import { describeSqlError } from "./SqlErrors.js"
import { EventStore, type StorageFailure } from "causalog"
import { StoreLayoutNotMigrated, StoreLayoutTooNew } from "causalog/store"
import type { SealedEventRegistry } from "causalog/store"
import { makePostgresFilterCompiler } from "./FilterSql.js"
import type * as SqlError from "effect/sql/SqlError"
import type { PostgresStoreOptions } from "./Options.js"
import { makeConfig } from "./Config.js"
import type { StoreStart } from "./Config.js"
import { makeMigrations } from "./Migrate.js"
import { makeDeviceLedger } from "./DeviceLedger.js"
import { makeAliases } from "./Aliases.js"
import { makeQuarantine } from "./Quarantine.js"
import { makeCaches } from "./Caches.js"
import { makeBacklinks, runBacklinkBackfill } from "./Backlinks.js"
import { makeRangeRead, makeReads } from "./Read.js"
import { makeSyncTables } from "./SyncTables.js"
import { makeSubscribe, startLiveDelivery } from "./Subscribe.js"
import { makeAppend } from "./Append.js"
import { makeCaptureContext } from "./CaptureContext.js"
import { makePostgresReducerSql } from "./ReducerSql.js"

export const make = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options: PostgresStoreOptions | undefined,
	start: StoreStart
): Effect.Effect<
	StoreInstance,
	StorageFailure | StoreLayoutNotMigrated | StoreLayoutTooNew,
	// The scope of the layer that builds the store: its background loops live in it.
	PgClient.PgClient | Scope.Scope
> =>
	Effect.withSpan("causalog.client.make", { root: true })(
		Effect.gen(function* () {
			const config = yield* makeConfig(eventRegistry, options, start)
			const { sql, table, runMigrate, awaitLayout } = config
			const { schemaMetaTable, knownLayout, indexState, migrateSchema, awaitMigrated } = makeMigrations(config)

			if (runMigrate) yield* migrateSchema
			else if (awaitLayout) yield* awaitMigrated

			// A store that has not migrated yet has no meta table or no instance
			// id: for a store that does not migrate (the serverless one waits for
			// nothing) that is the layout still pending, not a raw SqlError.
			const schemaPending = new StoreLayoutNotMigrated({ table, expectedLayout: knownLayout })
			const instanceId =
				yield* sql`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'instance_id'`.withoutTransform.pipe(
					Effect.catchTag(
						"SqlError",
						(e): Effect.Effect<never, SqlError.SqlError | StoreLayoutNotMigrated> =>
							Effect.fail(runMigrate ? e : schemaPending)
					),
					Effect.flatMap((rows) =>
						rows[0] === undefined
							? Effect.fail(schemaPending)
							: Effect.succeed(String(rows[0]["value"]))
					)
				)
			/** A stored event's position in this store instance. */
			const eventPosition = seqPositionFor(instanceId)

			// One WHERE builder for reads, counts, conflict checks and context
			// batches (T23): each leaf on its own, `or` as OR, `and` as AND.
			const { compileFilter } = makePostgresFilterCompiler(sql, eventRegistry)

			const { parentMetaCache, rememberParents, cache, getCached } = yield* makeCaches(config, { eventPosition })
			const { migrator, getByIdMigrated, agreementReader, materialiseMigrations } = yield* makeBacklinks(
				config,
				{ getCached }
			)
			const reads = makeReads(config, { instanceId, eventPosition, compileFilter, migrator, getCached })
			const sync = makeSyncTables(config, {
				materialiseMigrations,
				cache,
				parentMetaCache,
				compileFilter,
				schemaMetaTable,
			})
			const aliasTable = makeAliases(config, {
				cache,
				parentMetaCache,
				schemaMetaTable,
				insertReplicatedEvents: sync.insertReplicatedEvents,
			})
			const delivery = yield* startLiveDelivery(config)
			yield* runBacklinkBackfill(config, { schemaMetaTable, getByIdMigrated })
			const { readRange } = yield* makeRangeRead(config, {
				indexState,
				liveQueryRetrySchedule: delivery.liveQueryRetrySchedule,
				migrator,
				eventPosition,
			})
			const { subscribe, head } = makeSubscribe(config, {
				instanceId,
				eventPosition,
				delivery,
				migrator,
				latestSequenceNumber: reads.latestSequenceNumber,
			})
			const append = makeAppend(config, {
				instanceId,
				checkConflicts: reads.checkConflicts,
				parentMetaCache,
				rememberParents,
				migrator,
				agreementReader,
				materialiseMigrations,
			})
			const { captureContext } = makeCaptureContext(config, {
				instanceId,
				eventPosition,
				compileFilter,
				migrator,
				latestSequenceNumber: reads.latestSequenceNumber,
				queryDecoded: reads.queryDecoded,
			})

			return {
				registry: eventRegistry,
				layout: { version: knownLayout, idFormat: ID_FORMAT_VERSION },
				replicateFromRemote: sync.replicateFromRemote,
				insertReplicatedEvent: sync.insertReplicatedEvent,
				insertReplicatedEvents: sync.insertReplicatedEvents,
				recordSyncOutcome: sync.recordSyncOutcome,
				hubToken: sync.hubToken,
				deleteEvents: sync.deleteEvents,
				syncProgress: sync.syncProgress,
				getPendingChains: sync.getPendingChains,
				authoredStates: sync.authoredStates,
				append,
				// Each read fails with `PositionFromAnotherInstance` only in its position form.
				query: queryOf(reads.queryDecoded, reads.queryEncoded),
				count: reads.countMatching as Context.Service.Shape<typeof EventStore>["count"],
				subscribe,
				head,
				readRange,
				unregisteredTagsBetween: reads.unregisteredTagsBetween,
				getById: getByIdWithTag(reads.lookupById, aliasTable.resolve),
				captureContext,
				deviceLedger: makeDeviceLedger(sql, table),
				reducerSql: makePostgresReducerSql(sql, table, compileFilter, instanceId),
				aliasTable,
				quarantine: makeQuarantine(sql, table),
			}
		}).pipe(
			// The store's own statements at build (its schema, its migrations, its
			// instance id) fail with the driver's error: named by its cause here.
			Effect.catchTag("SqlError", (e) => Effect.fail(storageFailureOf(e, describeSqlError(e))))
		)
	)
