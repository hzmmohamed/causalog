/**
 * The SQLite store's alias table (`AliasTable`): the `<table>_aliases`
 * side table (layout 9), one row per id a rewrite changed, and one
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
import type { SealedEventRegistry } from "causalog/store"
import type { AliasTable, RewriteRecord, SwapRequest, SwapResult } from "causalog/store/authoring"
import type { ReplicatedEventRefused } from "causalog/internal"
import type { FetchEventResponse } from "causalog/sync-ports"
import { Cache, Effect, Option } from "effect"
import type { SqlError } from "effect/sql"

import { chunksOf } from "./Schema.js"
import type { Caches } from "./Caches.js"
import type { SqliteStoreConfig } from "./Config.js"
import type { Writes } from "./Append.js"

interface NotifyRow {
	readonly id: string
	readonly tag: string
	readonly sequence_number: number
}

export const makeAliases = <Reg extends SealedEventRegistry>(
	config: SqliteStoreConfig<Reg>,
	deps: {
		readonly writes: Writes
		readonly cache: Caches<Reg>["cache"]
		readonly schemaMetaTable: string
		readonly insertReplicatedRows: (
			events: ReadonlyArray<FetchEventResponse>
		) => Effect.Effect<ReadonlyArray<NotifyRow>, StorageFailure | ReplicatedEventRefused | SqlError.SqlError>
	}
): AliasTable["Service"] => {
	const { sql, table, maxBound } = config
	const { cache, schemaMetaTable, insertReplicatedRows } = deps
	const { byIdChunks, publishInserted } = deps.writes
	const aliases = aliasesTableOf(table)
	const storageError = (e: unknown) => storageFailureOf(e, String(e))

	const records = sql<{ readonly key: string; readonly value: string }>`
		SELECT key, value FROM ${sql(schemaMetaTable)} WHERE key LIKE ${`${REWRITE_META_PREFIX}%`} ORDER BY key
	`.pipe(Effect.map((rows) => rows.map((row) => decodeRewriteRecord(row.value))))

	const step = (id: string) =>
		sql<{ readonly new_id: string }>`
			SELECT new_id FROM ${sql(aliases)} WHERE old_id = ${id} ORDER BY rewrite DESC LIMIT 1
		`.pipe(
			Effect.map((rows) => Option.fromUndefinedOr(rows[0]?.new_id)),
			Effect.mapError(storageError)
		)

	/**
	 * One transaction: the new events checked and inserted, each taking the
	 * sync columns of the event it replaces; the replaced events deleted; the
	 * aliases and the rewrite's record written. Subscribers hear the new
	 * events after the commit.
	 */
	const swap = (rewrite: SwapRequest): Effect.Effect<SwapResult, StorageFailure | ReplicatedEventRefused> =>
		Effect.gen(function* (): Effect.fn.Return<
			{ readonly result: SwapResult; readonly inserted: ReadonlyArray<NotifyRow>; readonly removed: ReadonlyArray<string> },
			StorageFailure | ReplicatedEventRefused | SqlError.SqlError
		> {
			const held = yield* records
			const recorded = held.find((record) => record.id === rewrite.id)
			if (recorded !== undefined) {
				return { result: { record: recorded, applied: false, inserted: 0, removed: 0 }, inserted: [], removed: [] }
			}
			const asked = [...new Set([...rewrite.events.map((event) => event.id as string), ...rewrite.aliases.keys()])]
			const heldIds = new Set(
				(
					yield* byIdChunks(asked, 0, (chunk) =>
						sql<{ readonly id: string }>`SELECT id FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}`
					)
				).map((row) => row.id)
			)
			const steps = swapSteps(rewrite, (id) => heldIds.has(id))
			const inserted = yield* insertReplicatedRows(steps.insert)
			for (const [newId, oldId] of steps.inherits) {
				yield* sql`
					UPDATE ${sql(table)} SET
						is_replicated = (SELECT is_replicated FROM ${sql(table)} WHERE id = ${oldId}),
						is_synced = (SELECT is_synced FROM ${sql(table)} WHERE id = ${oldId}),
						sync_verdict = (SELECT sync_verdict FROM ${sql(table)} WHERE id = ${oldId}),
						sync_reason = (SELECT sync_reason FROM ${sql(table)} WHERE id = ${oldId})
					WHERE id = ${newId}
				`
			}
			yield* Effect.forEach(
				chunksOf(steps.remove, maxBound),
				(chunk) => sql`DELETE FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}`,
				{ discard: true }
			)
			const n = held.length + 1
			yield* Effect.forEach(
				chunksOf(steps.aliases, Math.floor(maxBound / 3)),
				(chunk) =>
					sql`INSERT OR REPLACE INTO ${sql(aliases)} ${sql.insert(
						chunk.map(([oldId, newId]) => ({ old_id: oldId, rewrite: n, new_id: newId })) as never
					)}`,
				{ discard: true }
			)
			const record: RewriteRecord = {
				id: rewrite.id,
				transform: rewrite.transform,
				appliedAt: rewrite.appliedAt,
				aliases: steps.aliases.length,
			}
			yield* sql`
				INSERT INTO ${sql(schemaMetaTable)} (key, value) VALUES (${rewriteMetaKey(n)}, ${encodeRewriteRecord(record)})
			`
			return {
				result: { record, applied: true, inserted: inserted.length, removed: steps.remove.length },
				inserted,
				removed: steps.remove,
			}
		}).pipe(
			sql.withTransaction,
			Effect.tap(({ inserted }) => publishInserted(inserted)),
			Effect.tap(({ removed }) => Effect.forEach(removed, (id) => Cache.invalidate(cache, id), { discard: true })),
			Effect.map(({ result }) => result),
			Effect.catchTag("SqlError", (e) => Effect.fail(storageError(e))),
			Effect.withSpan("causalog.sqlite.swap", { attributes: { "rewrite.id": rewrite.id } })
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
				`
				return rows.map((row) => [row.old_id, row.new_id] as const)
			}).pipe(Effect.mapError(storageError)),
		swap,
	}
}
