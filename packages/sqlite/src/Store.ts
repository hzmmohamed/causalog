/**
 * The SQLite event store: one instance built from its parts (config, schema
 * migration, caches, reads, writes and append, sync columns, subscriptions,
 * contexts). The layer that provides it is in `Layers.ts`.
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Effect } from "effect"
import { ensureMetaTable, getByIdWithTag, ID_FORMAT_VERSION, queryOf, runMigrations, seqPositionFor } from "causalog/internal"
import type { StoreInstance } from "causalog/internal"
import { storageFailureOf } from "causalog/store/authoring"
import { EventStore, type StorageFailure } from "causalog"
import { StoreLayoutTooNew } from "causalog/store"
import type { SealedEventRegistry } from "causalog/store"
import { makeSqliteFilterCompiler } from "./FilterSql.js"
import type { Context } from "effect"
import type { SqliteStoreOptions } from "./Options.js"
import { makeConfig } from "./Config.js"
import { makeMigrations } from "./Schema.js"
import { makeDeviceLedger } from "./DeviceLedger.js"
import { makeQuarantine } from "./Quarantine.js"
import { makeCaches } from "./Caches.js"
import { makeReads } from "./Read.js"
import { makeAppend, makeWrites } from "./Append.js"
import { makeSyncColumns } from "./SyncColumns.js"
import { makeAliases } from "./Aliases.js"
import { makeSubscribe } from "./Subscribe.js"
import { makeCaptureContext } from "./CaptureContext.js"
import { makeSqliteReducerSql } from "./ReducerSql.js"

export const make = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options?: SqliteStoreOptions
): Effect.Effect<
	StoreInstance,
	StorageFailure | StoreLayoutTooNew,
	SqlClient.SqlClient
> =>
	Effect.withSpan("causalog.sqlite.client.make", { root: true })(
		Effect.gen(function* () {
			const config = yield* makeConfig(eventRegistry, options)
			const { sql, table } = config
			const { schemaMetaTable, migrationSteps, knownLayout } = makeMigrations(config)

			yield* ensureMetaTable(sql, schemaMetaTable).pipe(
				Effect.withSpan("causalog.sqlite.init.create_schema_meta_table", {
					attributes: { "db.table": schemaMetaTable },
				})
			)

			yield* sql`INSERT OR IGNORE INTO ${sql(schemaMetaTable)} (key, value) VALUES ('instance_id', lower(hex(randomblob(16))))`
			const instanceId =
				yield* sql`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'instance_id'`.pipe(
					Effect.map((rows) => String(rows[0]?.value))
				)
			/** A stored event's position in this store instance. */
			const eventPosition = seqPositionFor(instanceId)

			// SQLite's transactions begin IMMEDIATE: a step's transaction is its lock.
			yield* runMigrations(sql, {
				table,
				metaTable: schemaMetaTable,
				steps: migrationSteps,
				lock: Effect.void,
			}).pipe(
				Effect.withSpan("causalog.sqlite.init.migrate_schema", {
					attributes: { "db.table": table, "db.layout_version": knownLayout },
				})
			)

			/** Reads, counts and the conflict check build their WHERE clause here. */
			const { compileFilter } = makeSqliteFilterCompiler(eventRegistry)

			const { cache, migrator, transactionMigrator, agreementReader } = yield* makeCaches(config, { eventPosition })
			const reads = makeReads(config, { instanceId, eventPosition, schemaMetaTable, compileFilter, cache, migrator })
			const writes = makeWrites(config, { schemaMetaTable, latestSequenceNumber: reads.latestSequenceNumber })
			const sync = makeSyncColumns(config, { writes, cache, compileFilter, schemaMetaTable })
			const aliasTable = makeAliases(config, {
				writes,
				cache,
				schemaMetaTable,
				insertReplicatedRows: sync.insertReplicatedRows,
			})
			const append = makeAppend(config, {
				instanceId,
				writes,
				checkConflicts: reads.checkConflicts,
				agreementReader,
				transactionMigrator,
				latestSequenceNumber: reads.latestSequenceNumber,
			})
			const { subscribe, head } = makeSubscribe(config, {
				instanceId,
				eventPosition,
				migrator,
				latestSequenceNumber: reads.latestSequenceNumber,
			})
			const { captureContext } = makeCaptureContext(config, {
				instanceId,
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
				syncProgress: sync.syncProgress,
				hubToken: sync.hubToken,
				syncWatermark: sync.syncWatermark,
				deleteEvents: sync.deleteEvents,
				getPendingChains: sync.getPendingChains,
				authoredStates: sync.authoredStates,
				append,
				// Each read fails with `PositionFromAnotherInstance` only in its position form.
				query: queryOf(reads.queryDecoded, reads.queryEncoded),
				count: reads.countMatching as Context.Service.Shape<typeof EventStore>["count"],
				subscribe,
				getById: getByIdWithTag(reads.lookupById, aliasTable.resolve),
				captureContext,
				head,
				unregisteredTagsBetween: reads.unregisteredTagsBetween,
				deviceLedger: makeDeviceLedger(sql, table),
				reducerSql: makeSqliteReducerSql(sql, table, compileFilter, instanceId),
				aliasTable,
				quarantine: makeQuarantine(sql, table),
			}
		}).pipe(
			// The store's own statements at build (its schema, its migrations, its
			// instance id) fail with the driver's error: named by its cause here.
			Effect.catchTag("SqlError", (e) => Effect.fail(storageFailureOf(e, "building the SQLite store failed")))
		)
	)
