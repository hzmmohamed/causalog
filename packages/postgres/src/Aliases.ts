/**
 * The Postgres store's alias table (`AliasTable`): the `<table>_aliases`
 * side table (layout 7), one row per id a rewrite changed, and one
 * `rewrite:<n>` row per rewrite in the layout record (`<table>_schema_meta`).
 */
import { storageFailureOf } from "causalog/store/authoring"
import { type StorageFailure } from "causalog"
import {
	aliasesTableOf,
	decodeRewriteRecord,
	encodeRewriteRecord,
	followAliases,
	REWRITE_META_PREFIX,
	rewriteMetaKey,
	swapSteps,
} from "causalog/internal"
import type { ReplicatedEventRefused } from "causalog/internal"
import type { FetchEventResponse } from "causalog/sync-ports"
import type { SealedEventRegistry } from "causalog/store"
import type { AliasTable, RewriteRecord, SwapRequest, SwapResult } from "causalog/store/authoring"
import { Cache, Effect, Option } from "effect"
import type { SqlError } from "effect/sql"

import type { Caches } from "./Caches.js"
import type { PgStoreConfig } from "./Config.js"
import { quoteIdentifier } from "./Schema.js"
import { describeSqlError } from "./SqlErrors.js"

export const makeAliases = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: {
		readonly cache: Caches["cache"]
		readonly parentMetaCache: Caches["parentMetaCache"]
		readonly schemaMetaTable: string
		readonly insertReplicatedEvents: (
			events: ReadonlyArray<FetchEventResponse>
		) => Effect.Effect<void, StorageFailure | ReplicatedEventRefused>
	}
): AliasTable["Service"] => {
	const { sql, table, syncStatusTable, trackPending, migrationsTable } = config
	const { cache, parentMetaCache, schemaMetaTable, insertReplicatedEvents } = deps
	const aliases = aliasesTableOf(table)
	const storageError = (e: unknown) =>
		storageFailureOf(e, describeSqlError(e as SqlError.SqlError))

	const records = sql<{ readonly key: string; readonly value: string }>`
		SELECT key, value FROM ${sql(schemaMetaTable)} WHERE key LIKE ${`${REWRITE_META_PREFIX}%`} ORDER BY key
	`.withoutTransform.pipe(Effect.map((rows) => rows.map((row) => decodeRewriteRecord(row.value))))

	const step = (id: string) =>
		sql<{ readonly new_id: string }>`
			SELECT new_id FROM ${sql(aliases)} WHERE old_id = ${id} ORDER BY rewrite DESC LIMIT 1
		`.withoutTransform.pipe(
			Effect.map((rows) => Option.fromUndefinedOr(rows[0]?.new_id)),
			Effect.mapError(storageError)
		)

	/**
	 * One transaction under the append lock: the new events checked and
	 * inserted (`insertReplicatedEvents`, a savepoint of this transaction),
	 * each taking the sync-status row of the event it replaces; the replaced
	 * events deleted (their sync-status rows cascade, their migrated
	 * backlinks go); the aliases and the rewrite's record written.
	 */
	const swap = (rewrite: SwapRequest): Effect.Effect<SwapResult, StorageFailure | ReplicatedEventRefused> =>
		Effect.gen(function* (): Effect.fn.Return<
			{ readonly result: SwapResult; readonly removed: ReadonlyArray<string> },
			StorageFailure | ReplicatedEventRefused | SqlError.SqlError
		> {
			yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`causalog.append:${table}`}))`.withoutTransform
			const held = yield* records
			const recorded = held.find((record) => record.id === rewrite.id)
			if (recorded !== undefined) {
				return { result: { record: recorded, applied: false, inserted: 0, removed: 0 }, removed: [] }
			}
			const asked = [...new Set([...rewrite.events.map((event) => event.id as string), ...rewrite.aliases.keys()])]
			const heldIds = new Set(
				(
					yield* sql.unsafe<{ readonly id: string }>(
						`SELECT id FROM ${quoteIdentifier(table)} WHERE id = ANY($1::text[])`,
						[asked]
					).withoutTransform
				).map((row) => row.id)
			)
			const steps = swapSteps(rewrite, (id) => heldIds.has(id))
			yield* insertReplicatedEvents(steps.insert)
			if (trackPending && steps.inherits.size > 0) {
				const pairs = [...steps.inherits]
				yield* sql.unsafe(
					`INSERT INTO ${quoteIdentifier(syncStatusTable)} (event_id, verdict, reason)
					 SELECT p.new_id, s.verdict, s.reason
					 FROM unnest($1::text[], $2::text[]) AS p(new_id, old_id)
					 JOIN ${quoteIdentifier(syncStatusTable)} s ON s.event_id = p.old_id
					 ON CONFLICT (event_id) DO NOTHING`,
					[pairs.map(([newId]) => newId), pairs.map(([, oldId]) => oldId)]
				).withoutTransform
			}
			if (steps.remove.length > 0) {
				yield* sql.unsafe(`DELETE FROM ${quoteIdentifier(migrationsTable)} WHERE event_id = ANY($1::text[])`, [
					steps.remove,
				]).withoutTransform
				yield* sql.unsafe(`DELETE FROM ${quoteIdentifier(table)} WHERE id = ANY($1::text[])`, [steps.remove])
					.withoutTransform
			}
			const n = held.length + 1
			if (steps.aliases.length > 0) {
				yield* sql.unsafe(
					`INSERT INTO ${quoteIdentifier(aliases)} (old_id, rewrite, new_id)
					 SELECT old_id, $3, new_id FROM unnest($1::text[], $2::text[]) AS a(old_id, new_id)
					 ON CONFLICT (old_id, rewrite) DO UPDATE SET new_id = EXCLUDED.new_id`,
					[steps.aliases.map(([oldId]) => oldId), steps.aliases.map(([, newId]) => newId), n]
				).withoutTransform
			}
			const record: RewriteRecord = {
				id: rewrite.id,
				transform: rewrite.transform,
				appliedAt: rewrite.appliedAt,
				aliases: steps.aliases.length,
			}
			yield* sql`
				INSERT INTO ${sql(schemaMetaTable)} (key, value) VALUES (${rewriteMetaKey(n)}, ${encodeRewriteRecord(record)})
			`.withoutTransform
			return {
				result: { record, applied: true, inserted: steps.insert.length, removed: steps.remove.length },
				removed: steps.remove,
			}
		}).pipe(
			sql.withTransaction,
			Effect.catchTag("SqlError", (e) => Effect.fail(storageError(e))),
			Effect.tap(({ removed }) =>
				Effect.forEach(
					removed,
					(id) => Effect.andThen(Cache.invalidate(cache, id), Cache.invalidate(parentMetaCache, id)),
					{ discard: true }
				)
			),
			Effect.map(({ result }) => result),
			Effect.withSpan("postgres_eventstore.swap", { attributes: { "db.table": table, "rewrite.id": rewrite.id } })
		)

	return {
		resolve: followAliases(step),
		rewrites: () => records.pipe(Effect.mapError(storageError)),
		aliasesOf: (rewriteId) =>
			Effect.gen(function* () {
				const n = (yield* records).findIndex((record) => record.id === rewriteId) + 1
				if (n === 0) return []
				const rows = yield* sql<{ readonly old_id: string; readonly new_id: string }>`
					SELECT old_id, new_id FROM ${sql(aliases)} WHERE rewrite = ${n} ORDER BY old_id
				`.withoutTransform
				return rows.map((row) => [row.old_id, row.new_id] as const)
			}).pipe(Effect.mapError(storageError)),
		swap,
	}
}
