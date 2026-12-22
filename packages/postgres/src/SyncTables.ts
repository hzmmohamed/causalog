/**
 * The Postgres store's sync ports: replicated inserts, the sync-status side
 * table (`trackPending`), pending chains, sync progress and event deletion.
 */
import {
	backlinkIdsOf,
	buildPendingChains,
	checkReplicatedChain,
	closeOverPendingAncestors,
	isPending,
	lacksMigratedKey,
	parentIdsOf,
	refusalOf,
	replicateFromRemote as replicateShared,
} from "causalog/internal"
import { HubCommitTokenSchema, verdictReasons } from "causalog/sync-ports"
import type { PendingMeta, ReplicatedEventRefused, ReplicatedParent } from "causalog/internal"
import type {
	AuthoredSyncState,
	EventChain,
	FetchEventResponse,
	HubCommitToken,
	LocalTagStats,
	PersistedEvent,
	ReplicatedInsertOptions,
	SyncOutcome,
} from "causalog/sync-ports"
import { PersistedStorageError } from "causalog"
import type { EventDeletionRefused, SealedEventRegistry } from "causalog/store"
import type { PendingChainsOptions } from "causalog/store/authoring"
import { Cache, DateTime, Effect, Result, Option } from "effect"
import * as Arr from "effect/Array"
import * as Schema from "effect/Schema"
import { describeSqlError } from "./SqlErrors.js"
import { quoteIdentifier } from "./Schema.js"
import { EntrySql, decodeReplicateRow } from "./Decode.js"
import type { PgStoreConfig } from "./Config.js"
import { type Caches } from "./Caches.js"
import { type Backlinks } from "./Backlinks.js"
import type { PostgresFilterCompiler } from "./FilterSql.js"

/** The meta-table key of the last hub commit token recorded (`SyncOutcome`, layout 4). */
const HUB_TOKEN_KEY = "hub_token"

export const makeSyncTables = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: {
		readonly materialiseMigrations: Backlinks<Reg>["materialiseMigrations"]
		readonly cache: Caches["cache"]
		readonly parentMetaCache: Caches["parentMetaCache"]
		readonly compileFilter: PostgresFilterCompiler["compileFilter"]
		readonly schemaMetaTable: string
	}
) => {
	const { eventRegistry, sql, table, syncStatusTable, trackPending, localOnly, negating, migrationsTable } = config
	const { materialiseMigrations, cache, parentMetaCache, compileFilter, schemaMetaTable } = deps

	// ================================================================
	// Distributed Capabilities
	// ================================================================

	/**
	 * Insert a chain of replicated events (from another store) in one
	 * transaction: one advisory lock, one read of every distinct parent id,
	 * one multi-row insert and one commit. Each event's ancestor
	 * closure is derived from its parents (earlier events of the chain or
	 * stored ones), never accepted from the sender; its parents must be held
	 * and of the backlinks' tags. The first event that fails those checks
	 * fails the call and nothing of the chain is stored. Replicated events
	 * never get a sync-status sidecar row: they are not locally originated,
	 * so they are never pending sync to remotes.
	 *
	 * The append lock is held for the whole batch, so callers bound it: the
	 * hub passes at most `maxEventsPerBatch` (500) events per call.
	 */
	const insertReplicatedEvents = (
		events: ReadonlyArray<FetchEventResponse>,
		options?: ReplicatedInsertOptions
	): Effect.Effect<void, PersistedStorageError | ReplicatedEventRefused> =>
		events.length === 0
			? Effect.void
			: Effect.gen(function* () {
					// The same lock as `append`: replicated inserts also commit in
					// sequence_number order, so no checkpoint overtakes them.
					yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`causalog.append:${table}`}))`.withoutTransform.pipe(
						Effect.mapError(
							(e) =>
								new PersistedStorageError({
									message: describeSqlError(e),
									cause: e,
								})
						)
					)

					const now = yield* DateTime.now

					const parentIds = parentIdsOf(events)
					// `tag` rides along with `flat_ids` in the same batched lookup — one
					// query for every distinct parent id of the chain — so the tag
					// check costs nothing extra. In-chain parents resolve from the
					// chain itself (`checkReplicatedChain`).
					const parentRows =
						parentIds.length === 0
							? []
							: yield* sql<{
									id: string
									tag: string
									flat_ids: ReadonlyArray<string>
								}>`
									SELECT id, tag, flat_ids FROM ${sql(table)}
									WHERE id IN ${sql.in([...parentIds])}
								`.pipe(
									Effect.mapError(
										(e) =>
											new PersistedStorageError({
												message: describeSqlError(e),
												cause: e,
											})
									)
								)

					// Checked before the "already held" shortcut (`ON CONFLICT DO NOTHING`).
					const derived = checkReplicatedChain(
						eventRegistry,
						events,
						new Map(
							parentRows.map((row): [string, ReplicatedParent] => [
								row.id,
								{ tag: row.tag, flatIds: row.flat_ids },
							])
						)
					)
					if (Result.isFailure(derived)) return yield* Effect.fail(derived.failure)
					const closures = derived.success

					// One row per id: a chain that names an event twice inserts it once.
					const seen = new Set<string>()
					const rows = events.flatMap((event, i) => {
						if (seen.has(event.id)) return []
						seen.add(event.id)
						return [
							{
								id: event.id,
								tag: event.tag,
								payload: JSON.stringify(event.payload),
								backlinks: JSON.stringify(event.backlinks),
								flat_ids: JSON.stringify(closures[i]),
								occurred_at: DateTime.formatIso(event.occurredAt),
								persisted_at: DateTime.formatIso(event.persistedAt ?? now),
								synced_at: DateTime.formatIso(now),
								rev: event.rev ?? null,
							},
						]
					})
					if (!Arr.isReadonlyArrayNonEmpty(rows)) return
					const inserted = yield* sql<{ id: string; tag: string }>`
						INSERT INTO ${sql(table)} ${sql.insert(
							rows as unknown as Arr.NonEmptyReadonlyArray<Record<string, unknown>>
						)}
						ON CONFLICT (id) DO NOTHING
						RETURNING id, tag
					`.withoutTransform.pipe(
						Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e }))
					)
					// Authored here, in its sync state, when an import says so (BK01): its sidecar row, as
					// `append` and `recordSyncOutcome` write it (pending: no verdict; refused, quarantined:
					// the verdict and reason; uploaded with the hub's flag: `Flagged`). An uploaded event
					// without a flag has no row, like a received one. Only the events this call stored; one
					// already held keeps its state.
					const authored = options?.authored
					const queued =
						trackPending && authored !== undefined
							? inserted.flatMap((row): Array<{ event_id: string; verdict: string | null; reason: string | null }> => {
									const state = localOnly.has(row.tag) ? undefined : authored.get(row.id)
									switch (state?.state) {
										case "pending":
											return [{ event_id: row.id, verdict: null, reason: null }]
										case "refused":
											return [{ event_id: row.id, verdict: "Refused", reason: state.reason }]
										case "quarantined":
											return [{ event_id: row.id, verdict: "Quarantined", reason: state.reason }]
										case "uploaded":
											return state.flag === undefined ? [] : [{ event_id: row.id, verdict: "Flagged", reason: state.flag }]
										default:
											return []
									}
								})
							: []
					if (Arr.isReadonlyArrayNonEmpty(queued))
						yield* sql`
							INSERT INTO ${sql(syncStatusTable)} ${sql.insert(queued as unknown as Arr.NonEmptyReadonlyArray<Record<string, unknown>>)}
							ON CONFLICT (event_id) DO NOTHING
						`.withoutTransform.pipe(
							Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e }))
						)
				}).pipe(
					sql.withTransaction,
					Effect.catchTag("SqlError", (e) =>
						Effect.fail(
							new PersistedStorageError({
								message: describeSqlError(e),
								cause: e,
							})
						)
					),
					Effect.tap(() => {
						const migrating = events
							.filter((event) =>
								lacksMigratedKey(eventRegistry, event.tag, event.backlinks as Record<string, string>)
							)
							.map((event) => event.id)
						return migrating.length > 0 ? materialiseMigrations([...new Set(migrating)]) : Effect.void
					}),
					Effect.withSpan("postgres_eventstore.insert_replicated_events", {
						attributes: { "event.count": events.length },
					})
				)

	/**
	 * The sync state of every event authored here that the sidecar keeps one for (`SyncQueue.authoredStates`,
	 * BK01): pending, refused, quarantined, or uploaded with the hub's flag. An uploaded event without a flag
	 * has no row, so it is absent. Nothing without `trackPending`.
	 */
	const authoredStates = (): Effect.Effect<ReadonlyMap<string, AuthoredSyncState>, PersistedStorageError> =>
		trackPending
			? sql<{ event_id: string; verdict: string | null; reason: string | null }>`
					SELECT event_id, verdict, reason FROM ${sql(syncStatusTable)}
				`.withoutTransform.pipe(
					Effect.map(
						(rows) =>
							new Map(
								rows.map((row): [string, AuthoredSyncState] => [
									row.event_id,
									row.verdict === "Refused"
										? { state: "refused", reason: row.reason ?? "" }
										: row.verdict === "Quarantined"
											? { state: "quarantined", reason: row.reason ?? "" }
											: row.verdict === "Flagged"
												? { state: "uploaded", flag: row.reason ?? "" }
												: { state: "pending" },
								])
							)
					),
					Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e }))
				)
			: Effect.succeed(new Map())

	/** {@link insertReplicatedEvents} with one event. */
	const insertReplicatedEvent = (
		event: FetchEventResponse
	): Effect.Effect<void, PersistedStorageError | ReplicatedEventRefused> =>
		insertReplicatedEvents([event]).pipe(
			Effect.withSpan("postgres_eventstore.insert_replicated_event", {
				attributes: { "event.id": event.id },
			})
		)

	/**
	 * A row of the sync-status sidecar's join: authored here (replicated
	 * events never enter the sidecar) and not yet acknowledged.
	 */
	const sidecarMeta = (row: Readonly<Record<string, unknown>>): PendingMeta => ({
		isReplicated: false,
		isSynced: false,
		tag: String(row.tag),
		verdict: (row.verdict ?? null) as PendingMeta["verdict"],
	})

	/**
	 * Record what became of sent events (`SyncOutcome`), in one transaction
	 * with the hub token. `Synced` deletes the sidecar rows (the events
	 * table itself is append-only and is never UPDATEd), or, with the hub's
	 * flag, keeps them as verdict `Flagged` (never pending, counted under
	 * `reasons` and as received, as every settled event here); `Refused` and
	 * `Quarantined` set the verdict on sidecar rows that have none, so
	 * they leave the pending events and stay counted. Local-only events
	 * are left as they are.
	 */
	const recordSyncOutcome = (
		eventIds: ReadonlyArray<string>,
		outcome: SyncOutcome
	): Effect.Effect<void, PersistedStorageError> => {
		const ids = Arr.dedupe(eventIds).filter(() => trackPending)
		return Effect.gen(function* () {
			if (ids.length > 0) {
				const localOnlyTags = [...localOnly]
				yield* outcome._tag === "Synced" && outcome.flag !== undefined
					? sql.unsafe(
							`UPDATE ${quoteIdentifier(syncStatusTable)} s
							 SET verdict = 'Flagged', reason = $3
							 FROM ${quoteIdentifier(table)} e
							 WHERE s.event_id = e.id AND s.event_id = ANY($1::text[]) AND NOT (e.tag = ANY($2::text[]))`,
							[ids, localOnlyTags, outcome.flag]
						).withoutTransform
					: outcome._tag === "Synced"
					? sql.unsafe(
							`DELETE FROM ${quoteIdentifier(syncStatusTable)} s
							 USING ${quoteIdentifier(table)} e
							 WHERE s.event_id = e.id AND s.event_id = ANY($1::text[]) AND NOT (e.tag = ANY($2::text[]))`,
							[ids, localOnlyTags]
						).withoutTransform
					: sql.unsafe(
							`UPDATE ${quoteIdentifier(syncStatusTable)} s
							 SET verdict = $3, reason = $4
							 FROM ${quoteIdentifier(table)} e
							 WHERE s.event_id = e.id AND s.event_id = ANY($1::text[]) AND NOT (e.tag = ANY($2::text[]))
							   AND s.verdict IS NULL`,
							[ids, localOnlyTags, outcome._tag, outcome.reason]
						).withoutTransform
			}
			if (outcome._tag === "Synced" && outcome.token !== undefined) {
				const value = JSON.stringify(Schema.encodeSync(HubCommitTokenSchema)(outcome.token))
				yield* sql`
					INSERT INTO ${sql(schemaMetaTable)} (key, value) VALUES (${HUB_TOKEN_KEY}, ${value})
					ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
				`.withoutTransform
			}
		}).pipe(
			sql.withTransaction,
			Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })),
			Effect.withSpan("postgres_eventstore.record_sync_outcome", {
				attributes: { "event.count": eventIds.length, "sync.outcome": outcome._tag },
			})
		)
	}

	/** The last hub token recorded (`SyncStatus.hubToken`). */
	const hubToken = (): Effect.Effect<Option.Option<HubCommitToken>, PersistedStorageError> =>
		sql<{ value: string }>`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = ${HUB_TOKEN_KEY}`.withoutTransform.pipe(
			Effect.map((rows) =>
				Option.map(Arr.head(rows), (row) =>
					Schema.decodeUnknownSync(HubCommitTokenSchema)(JSON.parse(row.value))
				)
			),
			Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e }))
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
		!trackPending
				? Effect.succeed([])
				: Effect.gen(function* () {
					const rows = yield* sql`
						SELECT e.id, e.tag, e.payload, e.backlinks, e.flat_ids, e.occurred_at, e.persisted_at, e.synced_at, e.rev, e.sequence_number
						FROM ${sql(table)} e
						JOIN ${sql(syncStatusTable)} s ON s.event_id = e.id
						WHERE s.verdict IS NULL
						ORDER BY e.sequence_number ASC
					`.pipe(Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })))

					// EntrySql already decodes id/backlinks/flat_ids as branded EventIds.
					const entries = rows
						.filter((row) => isPending(sidecarMeta(row), localOnly))
						.map((row) => Schema.decodeUnknownSync(EntrySql)(row))

					// A filter selects the pending events it matches, as a read
					// does (the read's compiler), and their pending ancestors.
					const filter = options?.filter
					const seeds =
						filter === undefined
							? undefined
							: yield* sql<{ id: string }>`
									SELECT id FROM ${sql(table)}
									WHERE id IN (SELECT event_id FROM ${sql(syncStatusTable)} WHERE verdict IS NULL)
									  AND ${compileFilter(filter)}
								`.pipe(
									Effect.map((matched) => new Set(matched.map((row) => String(row.id)))),
									Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e }))
								)
					const selected =
						seeds === undefined
							? entries
							: closeOverPendingAncestors(
									entries,
									(entry) => String(entry.id),
									(entry) => entry.flat_ids.map(String),
									(entry) => seeds.has(String(entry.id))
								)

					// Rows are in queue order; the shared builder groups them.
					return yield* buildPendingChains(
						selected
							.map((entry): PersistedEvent => {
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
					Effect.withSpan("postgres_eventstore.get_pending_chains", {
						attributes: { "db.table": table },
					})
				)

	/**
	 * Delete events (Prunable.deleteEvents, rules in EventDeletion.ts).
	 * The hub never deletes (its log is what projectors replay); this is
	 * here so the store contract is the same in all four stores.
	 *
	 * One transaction under the append lock, so no child can be appended
	 * between the check and the delete. The descendant check (`flat_ids
	 * ?| ids`) scans the table: no index covers bare `flat_ids` (the
	 * lineage index is on (tag, ancestor) pairs, `jsonb_path_ops`, which
	 * has no `?|`). An index for it is a schema change, left for a later
	 * layout. Pending = a sync-status row on a non-local-only tag; the
	 * row cascades. Migrated backlinks of the
	 * deleted events go too, and both caches forget them after commit.
	 * A reader that has not reached a deleted row's sequence number sees
	 * a gap, closed after `gapTimeout` like any other.
	 */
	const deleteEvents = (
		eventIds: ReadonlyArray<string>
	): Effect.Effect<number, EventDeletionRefused | PersistedStorageError> => {
		const ids = Arr.dedupe(eventIds)
		if (ids.length === 0) return Effect.succeed(0)
		const quoted = quoteIdentifier(table)
		return Effect.gen(function* () {
			yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`causalog.append:${table}`}))`
				.withoutTransform
			const rows = yield* sql.unsafe<{
				readonly id: string
				readonly tag: string
				readonly unsynced: boolean
				readonly verdict?: string | null
				readonly backlinks: unknown
			}>(
				trackPending
					? `SELECT e.id, e.tag, e.backlinks, (s.event_id IS NOT NULL) AS unsynced, s.verdict
						 FROM ${quoted} e
						 LEFT JOIN ${quoteIdentifier(syncStatusTable)} s ON s.event_id = e.id
						 WHERE e.id = ANY($1::text[])`
					: `SELECT e.id, e.tag, e.backlinks, FALSE AS unsynced FROM ${quoted} e WHERE e.id = ANY($1::text[])`,
				[ids]
			).withoutTransform
			const held = yield* sql.unsafe<{ readonly ancestor: string }>(
				`SELECT DISTINCT a.ancestor
						 FROM ${quoted} e, jsonb_array_elements_text(e.flat_ids) AS a(ancestor)
						 WHERE e.flat_ids ?| $1::text[]
						   AND NOT (e.id = ANY($1::text[]))
						   AND a.ancestor = ANY($1::text[])`,
				[ids]
			).withoutTransform
			const refusal = refusalOf(
				rows.map((row) => ({
					id: row.id,
					tag: row.tag,
					// Replicated events never enter the sidecar.
					pending: isPending(
						{
							isReplicated: false,
							isSynced: !row.unsynced,
							verdict: (row.verdict ?? null) as PendingMeta["verdict"],
							tag: row.tag,
						},
						localOnly
					),
					backlinks: backlinkIdsOf(
						typeof row.backlinks === "string" ? JSON.parse(row.backlinks) : row.backlinks
					),
				})),
				new Set(held.map((row) => row.ancestor)),
				negating
			)
			if (refusal !== null) return yield* refusal
			if (rows.length === 0) return 0
			yield* sql.unsafe(
				`DELETE FROM ${quoteIdentifier(migrationsTable)} WHERE event_id = ANY($1::text[])`,
				[ids]
			).withoutTransform
			yield* sql.unsafe(`DELETE FROM ${quoted} WHERE id = ANY($1::text[])`, [ids])
				.withoutTransform
			return rows.length
		}).pipe(
			sql.withTransaction,
			Effect.catchTag("SqlError", (e) =>
				Effect.fail(new PersistedStorageError({ message: describeSqlError(e), cause: e }))
			),
			Effect.tap(() =>
				Effect.forEach(
					ids,
					(id) =>
						Effect.andThen(Cache.invalidate(cache, id), Cache.invalidate(parentMetaCache, id)),
					{ discard: true }
				)
			),
			Effect.withSpan("postgres_eventstore.delete_events", {
				attributes: { "db.table": table, "event.count": ids.length },
			})
		)
	}

	const replicateFromRemote = (eventId: string) =>
		replicateShared(
			{
				has: (id) =>
					sql`
								SELECT id, tag, payload, backlinks, occurred_at, persisted_at, rev
								FROM ${sql(table)} WHERE id = ${id} LIMIT 1
							`.withoutTransform.pipe(
						Effect.mapError(
							(e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })
						),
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

	// The sidecar records only what is still pending (see its design
	// note above), so a settled event's provenance is gone: this store
	// cannot tell uploaded from received and reports it as received —
	// on the hub, that is what nearly all of it is. No parking either.
	// Without `trackPending` nothing is pending: every event counts as received.
	const syncProgress = () =>
		(trackPending
			? sql`
						SELECT e.tag,
						       COUNT(s.event_id) FILTER (WHERE s.verdict IS NULL)::int AS pending,
						       COUNT(s.event_id) FILTER (WHERE s.verdict = 'Refused')::int AS refused,
						       COUNT(s.event_id) FILTER (WHERE s.verdict = 'Quarantined')::int AS quarantined,
						       (COUNT(*) - COUNT(s.event_id) + COUNT(s.event_id) FILTER (WHERE s.verdict = 'Flagged'))::int AS received,
						       (EXTRACT(EPOCH FROM MIN(CASE WHEN s.event_id IS NOT NULL AND s.verdict IS NULL THEN e.occurred_at END)) * 1000)::float8
						         AS oldest_pending_at
						FROM ${sql(table)} e
						LEFT JOIN ${sql(syncStatusTable)} s ON s.event_id = e.id
						GROUP BY e.tag
					`
			: sql`
						SELECT tag, 0 AS pending, 0 AS refused, 0 AS quarantined, COUNT(*)::int AS received,
						       NULL::float8 AS oldest_pending_at
						FROM ${sql(table)}
						GROUP BY tag
					`
		).withoutTransform.pipe(
			Effect.flatMap((rows) =>
				(trackPending
					? sql`
						SELECT e.tag, s.verdict AS outcome, COALESCE(s.reason, '') AS reason, COUNT(*)::int AS n
						FROM ${sql(table)} e
						JOIN ${sql(syncStatusTable)} s ON s.event_id = e.id
						WHERE s.verdict IS NOT NULL
						GROUP BY e.tag, s.verdict, s.reason
					`.withoutTransform
					: Effect.succeed([])
				).pipe(Effect.map((reasons) => ({ rows, reasons })))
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
						pending: number
						refused: number
						quarantined: number
						received: number
						oldest_pending_at: number | null
					}>
				).map(
					(r): LocalTagStats =>
						// One row per tag, so a local-only tag's events are all local-only.
						localOnly.has(r.tag)
							? {
									tag: r.tag,
									uploaded: 0,
									pending: 0,
									blocked: 0,
									refused: 0,
									quarantined: 0,
									reasons: [],
									received: 0,
									localOnly:
										Number(r.pending) + Number(r.refused) + Number(r.quarantined) + Number(r.received),
									oldestPendingAt: null,
								}
							: {
									tag: r.tag,
									uploaded: 0,
									pending: Number(r.pending),
									blocked: 0,
									refused: Number(r.refused),
									quarantined: Number(r.quarantined),
									reasons: verdictReasons(byTag.get(r.tag) ?? []),
									received: Number(r.received),
									localOnly: 0,
									oldestPendingAt: r.oldest_pending_at === null ? null : Number(r.oldest_pending_at),
								}
				)
			}),
			Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e }))
		)

	return {
		insertReplicatedEvent,
		insertReplicatedEvents,
		authoredStates,
		recordSyncOutcome,
		hubToken,
		getPendingChains,
		deleteEvents,
		replicateFromRemote,
		syncProgress,
	}
}
