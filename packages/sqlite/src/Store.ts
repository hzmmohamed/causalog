/**
 * The SQLite event store: one instance built from its parts (config, schema
 * migration, caches, reads, writes and append, sync columns, subscriptions,
 * contexts). The layer that provides it is in `Layers.ts`.
 */
import * as SqlClient from "effect/sql/SqlClient"
import * as SqlError from "effect/sql/SqlError"
import { Effect } from "effect"
import { ensureMetaTable, findByIdOf, getByIdWithTag, ID_FORMAT_VERSION, queryOf, runMigrations, seqPositionFor } from "causalog/internal"
import type { StoreInstance } from "causalog/internal"
import { storageFailureOf } from "causalog/store/authoring"
import { EventStore, StorageRejected, type StorageFailure } from "causalog"
import { sequencePosition, StoreLayoutTooNew } from "causalog/store"
import type { Registry } from "causalog"
import { makeSqliteFilterCompiler } from "./FilterSql.js"
import type { Context } from "effect"
import type { SqliteStoreOptions } from "./Options.js"
import { makeConfig } from "./Config.js"
import { makeMigrations } from "./Schema.js"
import { makeDeviceLedger } from "./DeviceLedger.js"
import { makeQuarantine } from "./Quarantine.js"
import { makeCaches } from "./Caches.js"
import { makeReads } from "./Read.js"
import { makeAppend, makeWrites, type Writes } from "./Append.js"
import { makeSyncColumns } from "./SyncColumns.js"
import { makeAliases } from "./Aliases.js"
import { makeSubscribe } from "./Subscribe.js"
import { makeCaptureContext } from "./CaptureContext.js"
import { makeSqliteReducerSql } from "./ReducerSql.js"
import type { NotifyPayload } from "./Config.js"

/**
 * The layout this build's migrations bring a database to (`Schema.ts`): what `Sqlite.describe` reports without a
 * database. A store that is made checks it against its steps, so the two cannot disagree.
 */
export const SQLITE_LAYOUT_VERSION = 11

/** `n` with its thousands grouped: `8,388,608`. */
const grouped = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")

/** A size in bytes, and in GB or MiB when it is a whole number of them: `8,388,608 bytes (8 MiB)`. */
export const bytesText = (n: number): string => {
	const unit =
		n >= 1e9 && n % 1e9 === 0 ? ` (${n / 1e9} GB)` : n >= 1024 * 1024 && n % (1024 * 1024) === 0 ? ` (${n / (1024 * 1024)} MiB)` : ""
	return `${grouped(n)} bytes${unit}`
}

const encoder = new TextEncoder()

/** The bytes a row of the events table takes: its text as UTF-8, and 8 for each number. */
const rowBytes = (row: Readonly<Record<string, string | number | null>>): number => {
	let total = 0
	for (const value of Object.values(row)) {
		if (typeof value === "string") total += encoder.encode(value).length
		else if (typeof value === "number") total += 8
	}
	return total
}

/**
 * `writes` with the store's options applied: inserts refuse a row over `maxRowBytes` before any is written, and
 * `onAppended` is told of the rows a commit inserted, once it has committed.
 */
const withOptions = (sql: SqlClient.SqlClient, writes: Writes, options: SqliteStoreOptions | undefined): Writes => {
	const maxRowBytes = options?.maxRowBytes
	const onAppended = options?.onAppended
	const insertRows: Writes["insertRows"] =
		maxRowBytes === undefined
			? writes.insertRows
			: (rows) =>
					Effect.suspend(() => {
						for (const row of rows) {
							const size = rowBytes(row)
							if (size > maxRowBytes) {
								const message =
									`The event ${String(row.tag)} (${String(row.id)}) takes ${bytesText(size)} as a row, over the ` +
									`${bytesText(maxRowBytes)} the database stores in one row: nothing of this write is stored. ` +
									"Store a large payload elsewhere and keep its reference in the event."
								return Effect.fail(
									new SqlError.SqlError({
										reason: new SqlError.UnknownError({ message, operation: "insert", cause: new Error(message) }),
									})
								)
							}
						}
						return writes.insertRows(rows)
					})
	const publishInserted = (rows: ReadonlyArray<NotifyPayload>) =>
		onAppended === undefined || rows.length === 0
			? writes.publishInserted(rows)
			: Effect.andThen(
					writes.publishInserted(rows),
					sql.afterCommit(
						Effect.suspend(() =>
							onAppended({
								position: sequencePosition(Math.max(...rows.map((row) => row.sequence_number))),
								tags: [...new Set(rows.map((row) => row.tag))],
							})
						).pipe(
							Effect.catchCause((cause) =>
								Effect.logWarning("The store's onAppended hook failed; the write it followed is kept.", cause)
							)
						)
					)
				)
	return { ...writes, insertRows, publishInserted }
}

/** Whether `failure` is, along its `cause` chain, the database refusing a write as full (`SQLITE_FULL`). */
const isFull = (failure: unknown): boolean => {
	const seen = new Set<unknown>()
	for (let link: unknown = failure; typeof link === "object" && link !== null && !seen.has(link); ) {
		seen.add(link)
		const { code, message } = link as { readonly code?: unknown; readonly message?: unknown }
		if (code === "SQLITE_FULL" || (typeof message === "string" && /SQLITE_FULL|database or disk is full/i.test(message))) return true
		link = (link as { readonly cause?: unknown }).cause
	}
	return false
}

/** `effect` with a failure of a full database named by `maxDatabaseBytes`, when it is set. */
const namingFull =
	(maxDatabaseBytes: number | undefined) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | StorageRejected, R> =>
		maxDatabaseBytes === undefined
			? effect
			: Effect.mapError(effect, (failure) =>
					isFull(failure)
						? new StorageRejected({
								message:
									`The database is full: it holds at most ${bytesText(maxDatabaseBytes)}, and this write is not stored. ` +
									"Reads still answer; delete or move events to make room.",
								cause: failure,
							})
						: failure
				)

export const make = <Reg extends Registry.Any>(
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
			if (knownLayout !== SQLITE_LAYOUT_VERSION) {
				return yield* Effect.die(
					new Error(`The SQLite store's steps reach layout ${knownLayout}, but SQLITE_LAYOUT_VERSION says ${SQLITE_LAYOUT_VERSION}`)
				)
			}

			yield* ensureMetaTable(sql, schemaMetaTable).pipe(
				Effect.withSpan("causalog.sqlite.init.create_schema_meta_table", {
					attributes: { "db.table": schemaMetaTable },
				})
			)

			yield* sql`INSERT OR IGNORE INTO ${sql(schemaMetaTable)} (key, value) VALUES ('instance_id', lower(hex(randomblob(16))))`
			const storedInstanceId =
				yield* sql`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'instance_id'`.pipe(
					Effect.map((rows) => String(rows[0]?.value))
				)
			// The epoch is part of the instance every position names: a restored database opened under a raised epoch
			// refuses the positions issued before, though its stored id is the one they name.
			const instanceId = options?.epoch === undefined ? storedInstanceId : `${storedInstanceId}.${options.epoch}`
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
			const writes = withOptions(
				sql,
				makeWrites(config, { schemaMetaTable, latestSequenceNumber: reads.latestSequenceNumber }),
				options
			)
			const full = namingFull(options?.maxDatabaseBytes)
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
				replicateFromRemote: (...args: Parameters<typeof sync.replicateFromRemote>) => full(sync.replicateFromRemote(...args)),
				insertReplicatedEvent: (...args: Parameters<typeof sync.insertReplicatedEvent>) => full(sync.insertReplicatedEvent(...args)),
				insertReplicatedEvents: (...args: Parameters<typeof sync.insertReplicatedEvents>) => full(sync.insertReplicatedEvents(...args)),
				recordSyncOutcome: sync.recordSyncOutcome,
				syncProgress: sync.syncProgress,
				hubToken: sync.hubToken,
				syncWatermark: sync.syncWatermark,
				deleteEvents: sync.deleteEvents,
				getPendingChains: sync.getPendingChains,
				authoredStates: sync.authoredStates,
				append: ((chain, appendOptions) => full(append(chain, appendOptions))) as typeof append,
				...queryOf(reads.queryDecoded, reads.queryEncoded),
				count: reads.countMatching as Context.Service.Shape<typeof EventStore>["count"],
				subscribe,
				getById: getByIdWithTag(reads.lookupById, aliasTable.resolve),
				findById: findByIdOf(getByIdWithTag(reads.lookupById, aliasTable.resolve)),
				captureContext,
				head,
				unregisteredTagsBetween: reads.unregisteredTagsBetween,
				deviceLedger: makeDeviceLedger(sql, table),
				reducerSql: makeSqliteReducerSql(sql, table, compileFilter, instanceId, config.maxBound),
				aliasTable,
				quarantine: makeQuarantine(sql, table),
			}
		}).pipe(
			// The store's own statements at build (its schema, its migrations, its
			// instance id) fail with the driver's error: named by its cause here.
			Effect.catchTag("SqlError", (e) => Effect.fail(storageFailureOf(e, "building the SQLite store failed")))
		)
	)
