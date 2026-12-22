/**
 * The SQLite store's sync ports: replicated inserts, the `is_synced` and
 * `is_replicated` columns, pending chains, sync progress and event deletion.
 */
import {
	aboveBackupWatermark,
	backlinkIdsOf,
	buildPendingChains,
	checkReplicatedChain,
	closeOverPendingAncestors,
	isPending,
	parentIdsOf,
	refusalOf,
	replicateFromRemote as replicateShared,
} from "causalog/internal"
import { HubCommitTokenSchema, hubSequenceOf, verdictReasons } from "causalog/sync-ports"
import type { ReplicatedEventRefused, ReplicatedParent } from "causalog/internal"
import type {
	AuthoredSyncState,
	EventChain,
	FetchEventResponse,
	HubCommitToken,
	HubWatermark,
	LocalTagStats,
	PersistedEvent,
	ReplicatedInsertOptions,
	SyncOutcome,
} from "causalog/sync-ports"
import { PersistedStorageError } from "causalog"
import type { EventDeletionRefused, Position, SealedEventRegistry } from "causalog/store"
import type { PendingChainsOptions } from "causalog/store/authoring"
import { Cache, DateTime, Effect, Option, Result } from "effect"
import * as Arr from "effect/Array"
import * as Schema from "effect/Schema"
import { placeholders } from "./FilterSql.js"
import { type StoredPaths, BACKUP_WATERMARK_KEY, HUB_TOKEN_KEY, parsePaths, backlinkPathsOf, chunksOf } from "./Schema.js"
import { EntrySql, decodeReplicateRow, parseJsonFields } from "./Decode.js"
import type { SqliteStoreConfig } from "./Config.js"
import type { Caches } from "./Caches.js"
import type { Writes } from "./Append.js"
import type { SqliteFilterCompiler } from "./FilterSql.js"

/** The pending rule (`isPending`) in SQL, before the local-only condition. */
const PENDING_SQL = "is_replicated = 0 AND is_synced = 0 AND sync_verdict IS NULL"

/**
 * A replicated event's sync columns: received, or authored here in `authored`'s state (an import, BK01).
 * Every row names the same columns, as one multi-row insert needs; `hub_seq` stays null (its hub position
 * unknown: not yet known to be backed up).
 */
const syncColumnsOf = (authored: AuthoredSyncState | undefined) => {
	switch (authored?.state) {
		case undefined:
			return { is_replicated: 1, is_synced: 1, sync_verdict: null, sync_reason: null }
		case "pending":
			return { is_replicated: 0, is_synced: 0, sync_verdict: null, sync_reason: null }
		case "uploaded":
			return { is_replicated: 0, is_synced: 1, sync_verdict: null, sync_reason: authored.flag ?? null }
		case "refused":
			return { is_replicated: 0, is_synced: 0, sync_verdict: "Refused", sync_reason: authored.reason }
		case "quarantined":
			return { is_replicated: 0, is_synced: 0, sync_verdict: "Quarantined", sync_reason: authored.reason }
	}
}

export const makeSyncColumns = <Reg extends SealedEventRegistry>(
	config: SqliteStoreConfig<Reg>,
	deps: {
		readonly writes: Writes
		readonly cache: Caches<Reg>["cache"]
		readonly compileFilter: SqliteFilterCompiler["compileFilter"]
		readonly schemaMetaTable: string
	}
) => {
	const { eventRegistry, sql, table, localOnly, negating, isLocalOnly, maxBound } = config
	const { cache, compileFilter, schemaMetaTable } = deps
	const { allocateSequenceNumbers, byIdChunks, insertRows, publishInserted } = deps.writes

	// ================================================================
	// Distributed Capabilities
	// ================================================================

	/**
	 * Insert a chain of replicated events in one transaction, deriving each
	 * one's ancestor closure from its parents (earlier events of the chain
	 * or stored ones) rather than accepting the sender's.
	 *
	 * Reachability is what scopes are built on, so a store that restated a
	 * remote's claim about it would let a peer place an event in scopes it
	 * does not belong to, and out of ones it does. Deriving needs the
	 * parents present, so absence is a typed refusal — closure-soundness as
	 * a guarantee rather than a hope. The first event that fails the checks
	 * fails the call, and nothing of the chain is stored.
	 *
	 * The write lock is held for the whole batch, so callers bound it: the
	 * hub passes at most `maxEventsPerBatch` (500) events per call.
	 */
	const insertReplicatedEvents = (
		events: ReadonlyArray<FetchEventResponse>,
		options?: ReplicatedInsertOptions
	): Effect.Effect<void, PersistedStorageError | ReplicatedEventRefused> =>
		events.length === 0
			? Effect.void
			: insertReplicatedRows(events, options).pipe(
					Effect.withSpan("causalog.sqlite.insert_replicated_events", {
						attributes: { "event.count": events.length },
					}),
					sql.withTransaction,
					// After the commit, never inside it.
					Effect.flatMap(publishInserted),
					Effect.catchTag("SqlError", (e) => Effect.fail(new PersistedStorageError({ cause: e })))
				)

	/**
	 * The rows of {@link insertReplicatedEvents}, inside the caller's
	 * transaction: checks and inserts the events the store does not hold, and
	 * returns them for the caller to publish after its commit. `swap`
	 * (`Aliases.ts`) shares it.
	 */
	const insertReplicatedRows = (events: ReadonlyArray<FetchEventResponse>, options?: ReplicatedInsertOptions) =>
		Effect.gen(function* () {
					const now = yield* DateTime.now

					// `tag` rides along with `flat_ids` in the same batched lookup, so
					// the tag check below costs no extra query.
					const parentRows = yield* byIdChunks(
						parentIdsOf(events),
						0,
						(chunk) => sql<{ id: string; tag: string; flat_ids: string; backlink_paths: string }>`
							SELECT id, tag, flat_ids, backlink_paths FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}
						`
					).pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))

					// `checkReplicatedChain` before the "already held" shortcut.
					const derived = checkReplicatedChain(
						eventRegistry,
						events,
						new Map(
							parentRows.map((row): [string, ReplicatedParent] => [
								row.id,
								{ tag: row.tag, flatIds: JSON.parse(row.flat_ids) as ReadonlyArray<string> },
							])
						)
					)
					if (Result.isFailure(derived)) return yield* Effect.fail(derived.failure)
					const closures = derived.success
					const parentPaths = new Map<string, StoredPaths>(
						parentRows.map((row) => [row.id, { tag: row.tag, paths: parsePaths(row.backlink_paths) }])
					)
					// An event already held is ignored: no sequence number, no notification (B8).
					const heldRows = yield* byIdChunks(
						[...new Set(events.map((event) => event.id))],
						0,
						(chunk) => sql<{ id: string }>`SELECT id FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}`
					)
					const seen = new Set(heldRows.map((row) => row.id))
					const toInsert = events.flatMap((event, i) => {
						if (seen.has(event.id)) return []
						seen.add(event.id)
						// Every parent is held or earlier in the chain (checked above), so its paths are complete.
						const paths = backlinkPathsOf(
							eventRegistry,
							event.tag,
							event.backlinks as Record<string, unknown>,
							(id) => parentPaths.get(id)
						)
						parentPaths.set(event.id, { tag: event.tag, paths })
						return [{ event, closure: closures[i]!, paths }]
					})
					if (toInsert.length === 0) return []

					const first = yield* allocateSequenceNumbers(toInsert.length)
					yield* insertRows(
						toInsert.map(({ event, closure, paths }, k) => ({
							id: event.id,
							sequence_number: first + k,
							tag: event.tag,
							payload: JSON.stringify(event.payload),
							backlinks: JSON.stringify(event.backlinks),
							flat_ids: JSON.stringify(closure),
							backlink_paths: JSON.stringify(paths),
							occurred_at: DateTime.formatIso(event.occurredAt),
							persisted_at: DateTime.formatIso(event.persistedAt ?? now),
							synced_at: DateTime.formatIso(now),
							rev: event.rev ?? null,
							// Authored here, in its sync state, when an import says so (BK01).
							...syncColumnsOf(localOnly.has(event.tag) ? undefined : options?.authored?.get(event.id)),
						}))
					)
					return toInsert.map(({ event }, k) => ({ id: event.id, tag: event.tag, sequence_number: first + k }))
				})

	/** The sync state of every event authored here, local-only ones aside (`SyncQueue.authoredStates`, BK01). */
	const authoredStates = () =>
		sql<{ id: string; tag: string; is_synced: number; sync_verdict: string | null; sync_reason: string | null }>`
			SELECT id, tag, is_synced, sync_verdict, sync_reason FROM ${sql(table)} WHERE is_replicated = 0
		`.pipe(
			Effect.map((rows) => {
				const states = new Map<string, AuthoredSyncState>()
				for (const row of rows) {
					if (localOnly.has(row.tag)) continue
					states.set(
						row.id,
						row.is_synced === 1
							? row.sync_reason === null
								? { state: "uploaded" }
								: { state: "uploaded", flag: row.sync_reason }
							: row.sync_verdict === "Refused"
								? { state: "refused", reason: row.sync_reason ?? "" }
								: row.sync_verdict === "Quarantined"
									? { state: "quarantined", reason: row.sync_reason ?? "" }
									: { state: "pending" }
					)
				}
				return states as ReadonlyMap<string, AuthoredSyncState>
			}),
			Effect.mapError((e) => new PersistedStorageError({ cause: e, message: "error reading sync states" }))
		)

	/** {@link insertReplicatedEvents} with one event. */
	const insertReplicatedEvent = (
		event: FetchEventResponse
	): Effect.Effect<void, PersistedStorageError | ReplicatedEventRefused> =>
		insertReplicatedEvents([event]).pipe(
			Effect.withSpan("causalog.sqlite.insert_replicated_event", {
				attributes: { "event.id": event.id },
			})
		)

	/**
	 * Record what became of sent events (`SyncOutcome`), in one transaction
	 * with the hub token: `Synced` sets `is_synced`, clears a verdict and
	 * keeps the hub's flag, if any, in `sync_reason` (`Flagged`), `Refused` and `Quarantined` set `sync_verdict` on events still
	 * unsynced. Received and local-only events are left as they are.
	 */
	const recordSyncOutcome = (
		eventIds: ReadonlyArray<string>,
		outcome: SyncOutcome
	): Effect.Effect<void, PersistedStorageError> =>
		Effect.gen(function* () {
			const hubSeq =
				outcome._tag === "Synced" && outcome.token !== undefined ? hubSequenceOf(outcome.token.position) : undefined
			const [set, setParams, guard] =
				outcome._tag === "Synced"
					? hubSeq === undefined
						? ["is_synced = 1, sync_verdict = NULL, sync_reason = ?", [outcome.flag ?? null], "is_replicated = 0"]
						: [
								"is_synced = 1, sync_verdict = NULL, sync_reason = ?, hub_seq = ?",
								[outcome.flag ?? null, hubSeq],
								"is_replicated = 0",
							]
					: ["sync_verdict = ?, sync_reason = ?", [outcome._tag, outcome.reason], PENDING_SQL]
			yield* byIdChunks([...new Set(eventIds)], setParams.length + isLocalOnly.params.length, (chunk) =>
				sql.unsafe(
					`
						UPDATE ${table}
						SET ${set}
						WHERE id IN (${placeholders(chunk)}) AND ${guard} AND NOT ${isLocalOnly.sql}
					`,
					[...setParams, ...chunk, ...isLocalOnly.params]
				)
			)
			if (outcome._tag === "Synced" && outcome.token !== undefined) {
				const value = JSON.stringify(Schema.encodeSync(HubCommitTokenSchema)(outcome.token))
				yield* sql`
					INSERT INTO ${sql(schemaMetaTable)} (key, value) VALUES (${HUB_TOKEN_KEY}, ${value})
					ON CONFLICT (key) DO UPDATE SET value = excluded.value
				`
			}
		}).pipe(
			sql.withTransaction,
			Effect.mapError((e) => new PersistedStorageError({ message: String(e), cause: e })),
			Effect.withSpan("causalog.sqlite.record_sync_outcome", {
				attributes: { "event.count": eventIds.length, "sync.outcome": outcome._tag },
			})
		)

	/** The last hub token recorded (`SyncStatus.hubToken`). */
	const hubToken = (): Effect.Effect<Option.Option<HubCommitToken>, PersistedStorageError> =>
		sql<{ value: string }>`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = ${HUB_TOKEN_KEY}`.pipe(
			Effect.map((rows) =>
				Option.map(Arr.head(rows), (row) =>
					Schema.decodeUnknownSync(HubCommitTokenSchema)(JSON.parse(row.value))
				)
			),
			Effect.mapError((e) => new PersistedStorageError({ message: String(e), cause: e }))
		)

	/** `backup_watermark`'s value in the meta table (layout 10). */
	interface RecordedWatermark {
		readonly hubInstance: string
		readonly backupSafe: string
		readonly seq: number
	}

	/** The watermark last recorded, or `undefined`. */
	const readWatermark = sql<{ value: string }>`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = ${BACKUP_WATERMARK_KEY}`.pipe(
		Effect.map((rows) => (rows[0] === undefined ? undefined : (JSON.parse(rows[0].value) as RecordedWatermark)))
	)

	/**
	 * `SyncWatermark.recordWatermark`, in one transaction: on a restore the
	 * synced events at or below the old watermark get `hub_seq = 0` (below
	 * every watermark), the others are pending again, then the watermark is
	 * replaced.
	 */
	const recordWatermark = (watermark: HubWatermark): Effect.Effect<number, PersistedStorageError> =>
		Effect.gen(function* () {
			const seq = hubSequenceOf(watermark.backupSafe) ?? 0
			const next: RecordedWatermark = { hubInstance: watermark.hubInstance, backupSafe: watermark.backupSafe, seq }
			const write = sql`
				INSERT INTO ${sql(schemaMetaTable)} (key, value) VALUES (${BACKUP_WATERMARK_KEY}, ${JSON.stringify(next)})
				ON CONFLICT (key) DO UPDATE SET value = excluded.value
			`
			const recorded = yield* readWatermark
			if (recorded !== undefined && recorded.hubInstance === watermark.hubInstance) {
				if (seq > recorded.seq) yield* write
				return 0
			}
			if (recorded === undefined) {
				yield* write
				return 0
			}
			const own = `is_replicated = 0 AND is_synced = 1 AND NOT ${isLocalOnly.sql}`
			yield* sql.unsafe(`UPDATE ${table} SET hub_seq = 0 WHERE ${own} AND hub_seq IS NOT NULL AND hub_seq <= ?`, [
				...isLocalOnly.params,
				recorded.seq,
			])
			const reoffered = yield* sql.unsafe<{ id: string }>(
				`UPDATE ${table} SET is_synced = 0, hub_seq = NULL WHERE ${own} AND (hub_seq IS NULL OR hub_seq > ?) RETURNING id`,
				[...isLocalOnly.params, recorded.seq]
			)
			yield* write
			return reoffered.length
		}).pipe(
			sql.withTransaction,
			Effect.mapError((e) => new PersistedStorageError({ message: String(e), cause: e })),
			Effect.withSpan("causalog.sqlite.record_watermark")
		)

	/** The watermark last recorded (`SyncWatermark.watermark`). */
	const watermark = (): Effect.Effect<Option.Option<HubWatermark>, PersistedStorageError> =>
		readWatermark.pipe(
			Effect.map((recorded) =>
				recorded === undefined
					? Option.none()
					: Option.some({ hubInstance: recorded.hubInstance, backupSafe: recorded.backupSafe as Position })
			),
			Effect.mapError((e) => new PersistedStorageError({ message: String(e), cause: e }))
		)

	/**
	 * Discover ready-to-sync chains using DAG forward traversal from roots.
	 */
	// Budget and window applied after the fact (`buildPendingChains`):
	// this store builds every chain anyway, and does not run on a UI thread.
	const getPendingChains = (
		origin: string,
		options?: PendingChainsOptions
	): Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError> =>
		Effect.gen(function* () {
					// 1. Fetch all pending events
					const rows = yield* sql
						.unsafe(
							`SELECT id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at, rev, sequence_number
							FROM ${table}
							WHERE ${PENDING_SQL} AND NOT ${isLocalOnly.sql}
							ORDER BY sequence_number ASC`,
							isLocalOnly.params
						)
						.pipe(Effect.mapError((e) => new PersistedStorageError({ message: String(e) })))

					if (rows.length === 0) return []

					// EntrySql already decodes id/backlinks/flat_ids as branded EventIds.
					const entries = rows.map((row) =>
						Schema.decodeUnknownSync(EntrySql)(parseJsonFields(row as Record<string, unknown>))
					)

					// 2. A filter selects the pending events it matches, as a read
					// does (the read's compiler), and their pending ancestors.
					const filter = options?.filter
					const seeds =
						filter === undefined
							? undefined
							: yield* Effect.gen(function* () {
									const where = compileFilter(filter)
									const matched = yield* sql
										.unsafe(
											`SELECT id FROM ${table} WHERE ${PENDING_SQL} AND NOT ${isLocalOnly.sql} AND ${where.sql}`,
											[...isLocalOnly.params, ...where.params]
										)
										.pipe(Effect.mapError((e) => new PersistedStorageError({ message: String(e) })))
									return new Set(matched.map((row) => String((row as { id: unknown }).id)))
								})
					const selected =
						seeds === undefined
							? entries
							: closeOverPendingAncestors(
									entries,
									(entry) => String(entry.id),
									(entry) => entry.flat_ids.map(String),
									(entry) => seeds.has(String(entry.id))
								)

					// 3. Group them (the shared builder; rows are in queue order)
					return yield* buildPendingChains(
						selected.map((entry): PersistedEvent => {
							return {
								id: entry.id,
								tag: entry.tag,
								payload: entry.payload,
								backlinks: entry.backlinks,
								occurredAt: entry.occurred_at,
								...(entry.rev == null ? {} : { rev: entry.rev }),
							}
						}),
						{ ...options, origin }
					)
				}).pipe(
					Effect.withSpan("causalog.sqlite.get_pending_chains", {
						attributes: { "db.table": table },
					})
				)

	const replicateFromRemote = (eventId: string) =>
		replicateShared(
			{
				has: (id) =>
					sql`
								SELECT id, tag, payload, backlinks, occurred_at, persisted_at, rev
								FROM ${sql(table)} WHERE id = ${id} LIMIT 1
							`.pipe(
						Effect.mapError((e) => new PersistedStorageError({ message: String(e), cause: e })),
						Effect.map((rows) =>
							Option.map(Arr.head(rows), (row): FetchEventResponse => {
								const raw = decodeReplicateRow(row)
								return {
									id: raw.id,
									tag: raw.tag,
									payload: raw.payload,
									occurredAt: raw.occurred_at,
									persistedAt: raw.persisted_at,
									backlinks: raw.backlinks,
									...(raw.rev == null ? {} : { rev: raw.rev }),
								}
							})
						)
					),
				insertReplicated: insertReplicatedEvent,
			},
			eventId
		)

	/**
	 * Delete events (Prunable.deleteEvents, rules in EventDeletion.ts):
	 * checked and deleted in one transaction. The descendant check reads
	 * the `flat_ids` of every row (SQLite has no index into a JSON array),
	 * so it is O(store); this store runs no phone.
	 */
	const deleteEvents = (
		eventIds: ReadonlyArray<string>
	): Effect.Effect<number, EventDeletionRefused | PersistedStorageError> =>
		Effect.gen(function* () {
			const ids = [...new Set(eventIds)]
			if (ids.length === 0) return []
			const idSet = new Set(ids)
			const rows = yield* byIdChunks(ids, 0, (chunk) =>
				sql<{
					readonly id: string
					readonly tag: string
					readonly is_replicated: number | string
					readonly is_synced: number | string
					readonly sync_verdict: string | null
					readonly backlinks: string
					readonly hub_seq: number | null
				}>`SELECT id, tag, is_replicated, is_synced, sync_verdict, backlinks, hub_seq FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}`
			)
			const recorded = yield* readWatermark
			// Stored descendants of the ids, outside the call.
			const descendants = yield* byIdChunks(ids, 0, (chunk) =>
				sql<{ readonly ancestor: string; readonly child: string }>`
							SELECT DISTINCT j.value AS ancestor, e.id AS child
							FROM ${sql(table)} e, json_each(e.flat_ids) j
							WHERE j.value IN ${sql.in(chunk)}
						`
			)
			const refusal = refusalOf(
				rows.map((row) => ({
					id: row.id,
					tag: row.tag,
					pending: isPending(
						{
							isReplicated: Number(row.is_replicated) !== 0,
							isSynced: Number(row.is_synced) !== 0,
							verdict: row.sync_verdict as "Refused" | "Quarantined" | null,
							tag: row.tag,
						},
						localOnly
					),
					aboveWatermark: aboveBackupWatermark(
						{
							tag: row.tag,
							isReplicated: Number(row.is_replicated) !== 0,
							isSynced: Number(row.is_synced) !== 0,
							hubSeq: row.hub_seq === null ? null : Number(row.hub_seq),
						},
						localOnly,
						recorded?.seq
					),
					// Parsed only for a negating tag: the only rows the rule reads it of.
					...(negating.has(row.tag) ? { backlinks: backlinkIdsOf(JSON.parse(row.backlinks)) } : {}),
				})),
				new Set(descendants.filter((row) => !idSet.has(row.child)).map((row) => row.ancestor)),
				negating
			)
			if (refusal !== null) return yield* refusal
			if (rows.length === 0) return []
			const deleted = rows.map((row) => row.id)
			yield* Effect.forEach(
				chunksOf(deleted, maxBound),
				(chunk) => sql`DELETE FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}`,
				{ discard: true }
			)
			return deleted
		}).pipe(
			sql.withTransaction,
			// After the commit: a deleted event is not served from the cache (B11).
			Effect.tap((deleted) =>
				Effect.forEach(deleted, (id) => Cache.invalidate(cache, id), { discard: true })
			),
			Effect.map((deleted) => deleted.length),
			Effect.catchTag("SqlError", (e) =>
				Effect.fail(new PersistedStorageError({ message: String(e), cause: e }))
			),
			Effect.withSpan("causalog.sqlite.delete_events", {
				attributes: { "event.count": eventIds.length },
			})
		)

	// No parking in this store, so nothing is ever blocked.
	const syncProgress = () =>
		sql
			.unsafe(
				`SELECT tag,
							        SUM(CASE WHEN is_replicated = 0 AND NOT is_local AND is_synced = 1 THEN 1 ELSE 0 END) AS uploaded,
							        SUM(CASE WHEN is_replicated = 0 AND NOT is_local AND is_synced = 0 AND sync_verdict IS NULL THEN 1 ELSE 0 END) AS pending,
							        SUM(CASE WHEN is_replicated = 0 AND NOT is_local AND is_synced = 0 AND sync_verdict = 'Refused' THEN 1 ELSE 0 END) AS refused,
							        SUM(CASE WHEN is_replicated = 0 AND NOT is_local AND is_synced = 0 AND sync_verdict = 'Quarantined' THEN 1 ELSE 0 END) AS quarantined,
							        SUM(CASE WHEN is_replicated = 1 THEN 1 ELSE 0 END) AS received,
							        SUM(CASE WHEN is_replicated = 0 AND is_local THEN 1 ELSE 0 END) AS local_only,
							        MIN(CASE WHEN is_replicated = 0 AND NOT is_local AND is_synced = 0 AND sync_verdict IS NULL THEN occurred_at END) AS oldest_pending_at
							 FROM (SELECT tag, is_replicated, is_synced, sync_verdict, occurred_at, ${isLocalOnly.sql} AS is_local FROM ${table})
							 GROUP BY tag`,
				isLocalOnly.params
			)
			.pipe(
				Effect.flatMap((rows) =>
					sql
						.unsafe(
							// Refusals and quarantines of unsynced events, and the hub's flags on synced ones.
							`SELECT tag, CASE WHEN is_synced = 1 THEN 'Flagged' ELSE sync_verdict END AS outcome,
							        COALESCE(sync_reason, '') AS reason, COUNT(*) AS n
							 FROM ${table}
							 WHERE is_replicated = 0 AND NOT ${isLocalOnly.sql}
							   AND ((is_synced = 0 AND sync_verdict IS NOT NULL) OR (is_synced = 1 AND sync_reason IS NOT NULL))
							 GROUP BY tag, outcome, sync_reason`,
							isLocalOnly.params
						)
						.pipe(Effect.map((reasons) => ({ rows, reasons })))
				),
				Effect.map(({ rows, reasons }) => {
					const byTag = new Map<string, Array<{ outcome: "Refused" | "Quarantined" | "Flagged"; reason: string; count: number }>>()
					for (const r of reasons as ReadonlyArray<{ tag: string; outcome: "Refused" | "Quarantined" | "Flagged"; reason: string; n: number }>) {
						const list = byTag.get(r.tag) ?? []
						list.push({ outcome: r.outcome, reason: r.reason, count: Number(r.n) })
						byTag.set(r.tag, list)
					}
					return (
						rows as ReadonlyArray<{
							tag: string
							uploaded: number
							pending: number
							refused: number
							quarantined: number
							received: number
							local_only: number
							// `DateTime.formatIso` text, fixed-width UTC: its MIN is the earliest.
							oldest_pending_at: string | null
						}>
					).map(
						(r): LocalTagStats => ({
							tag: r.tag,
							uploaded: Number(r.uploaded),
							pending: Number(r.pending),
							blocked: 0,
							refused: Number(r.refused),
							quarantined: Number(r.quarantined),
							reasons: verdictReasons(byTag.get(r.tag) ?? []),
							received: Number(r.received),
							localOnly: Number(r.local_only),
							oldestPendingAt: r.oldest_pending_at === null ? null : Date.parse(r.oldest_pending_at),
						})
					)
				}),
				Effect.mapError((e) => new PersistedStorageError({ message: String(e) }))
			)

	return {
		insertReplicatedEvent,
		insertReplicatedEvents,
		authoredStates,
		insertReplicatedRows,
		recordSyncOutcome,
		hubToken,
		syncWatermark: { recordWatermark, watermark },
		getPendingChains,
		replicateFromRemote,
		deleteEvents,
		syncProgress,
	}
}
