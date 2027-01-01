/** The SQLite store's reads: queries, counts, the conflict check, `getById` and the latest sequence number. */
import { storageFailureOf } from "causalog/store/authoring"
import { Cache, Effect, Filter, identity, Metric, Stream } from "effect"
import { buildEncodedEventNode, getByIdWithTag, leavesOf, lineageIds, pinnedFilters, positionSequence, reportUndecodable, sequenceBounds } from "causalog/internal"
import { EventNotFound, type StorageFailure } from "causalog"
import { ContextChanged } from "causalog/store"
import type { StoredEvent } from "causalog"
import type { FilterExpr, Position, QueryBounds, QueryOptions, TagsOfFilter } from "causalog/store"
import type { Registry } from "causalog"
import type { ReadContext } from "causalog/store/authoring"
import { allOf, fitStatement, placeholders } from "./FilterSql.js"
import type { SqlWithParams } from "./FilterSql.js"
import { SEQUENCE_KEY } from "./Schema.js"
import { decodeEntry, parseJsonFields, rawOfRow, decodeStoredEvent } from "./Decode.js"
import type { SqliteStoreConfig } from "./Config.js"
import type { Caches } from "./Caches.js"
import type { SqliteFilterCompiler } from "./FilterSql.js"

export const makeReads = <Reg extends Registry.Any>(
	config: SqliteStoreConfig<Reg>,
	deps: {
		readonly instanceId: string
		readonly eventPosition: (seq: number) => Position
		readonly schemaMetaTable: string
		readonly compileFilter: SqliteFilterCompiler["compileFilter"]
		readonly cache: Caches<Reg>["cache"]
		readonly migrator: Caches<Reg>["migrator"]
	}
) => {
	const { eventRegistry, sql, table, maxBound, queriesTotal, cacheHitsTotal } = config
	const { instanceId, eventPosition, schemaMetaTable, compileFilter, cache, migrator } = deps

	/** The condition of a read: the expression within the read's sequence bounds. */
	const readCondition = (
		expr: FilterExpr<Registry.Any, string>,
		maxSequenceNumber?: number,
		fromSequenceNumber?: number
	): SqlWithParams => compileFilter(expr, { from: fromSequenceNumber, to: maxSequenceNumber })

	const checkConflicts = Effect.fn("causalog.sqlite.check_conflicts")(function* <
		F extends Record<string, FilterExpr<Registry.Any>>,
	>(
		context: ReadContext<Registry.Any, F>,
		/**
		 * Content-addressed ids of the chain being appended, excluded from
		 * the scan. If an earlier attempt of this same append already landed
		 * them they sit above `at`, and an identical retry would
		 * otherwise conflict against its own prior work — defeating the
		 * idempotence the content-addressed insert provides. Writes by other
		 * actors hash differently and still conflict.
		 */
		chainIds: ReadonlyArray<string>
	) {
		// The context's `at`: another instance's (a restore changes the
		// instance id) is refused, never compared, before anything is read
		// or written.
		const atSequence = yield* Effect.fromResult(positionSequence(context.at, instanceId))
		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "check_conflicts",
			"context.at_sequence": atSequence,
		})

		// Only the pinned filters: an advisory read never conflicts, and a
		// context that pinned none of its reads, or read nothing, has
		// nothing to be stale about (B4).
		const pinned = pinnedFilters(context)
		if (pinned.length === 0) return

		// The pinned reads as one `or`, each evaluated as a read evaluates
		// it, windows included (B39).
		const where = compileFilter(
			{
				_tag: "FilterOr",
				filters: pinned,
				eventTags: [],
			} as FilterExpr<Registry.Any, string>,
			{ from: atSequence + 1 }
		)
		const chainIdExclusion: ReadonlyArray<SqlWithParams> =
			chainIds.length > 0
				? [{ sql: `id NOT IN (${placeholders(chainIds)})`, params: chainIds }]
				: []
		const condition = allOf([where, ...chainIdExclusion])

		yield* Effect.logDebug("SQLite conflict check", { whereClause: condition.sql })

		const statement = fitStatement(
			{
				sql: `
						SELECT COUNT(*) as count, MAX(sequence_number) as max_seq
						FROM ${table}
						WHERE ${condition.sql}
					`,
				params: condition.params,
			},
			maxBound
		)
		const rows = yield* sql
			.unsafe(statement.sql, statement.params)
			.pipe(Effect.mapError((e) => storageFailureOf(e)))

		const row = rows[0] as { count: number; max_seq: number | null } | undefined
		const count = Number(row?.count ?? 0)
		const max_seq = row?.max_seq ?? null

		if (count > 0) {
			return yield* new ContextChanged({
				reads: Object.keys(context.filters).filter((key) => context.advisory?.[key] === undefined),
				expectedSequence: atSequence,
				actualSequence: Number(max_seq),
			})
		}
	})

	/** The stored rows `queryDecoded` and `queryEncoded` return, in sequence order. */
	const selectMatchingRows = Effect.fnUntraced(function* (
		filter: FilterExpr<Registry.Any, string>,
		maxSequenceNumber?: number,
		fromSequenceNumber?: number
	) {
		const where = readCondition(filter, maxSequenceNumber, fromSequenceNumber)

		yield* Effect.logDebug("SQLite query", { whereClause: where.sql })

		// SQLite doesn't stream like PostgreSQL: read every row.
		const statement = fitStatement(
			{
				sql: `
					SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at, rev
					FROM ${table}
					WHERE ${where.sql}
					ORDER BY sequence_number ASC
				`,
				params: where.params,
			},
			maxBound
		)
		return yield* sql
			.unsafe(statement.sql, statement.params)
			.pipe(Effect.mapError((e) => storageFailureOf(e)))
	})

	const queryDecoded = Effect.fn("causalog.sqlite.queryDecoded")(function* <
		R extends Reg,
		T extends keyof R["events"] & string,
		F extends FilterExpr<R, T>,
	>(
		filter: F,
		bounds?: QueryBounds,
		readOptions?: QueryOptions
	) {
		const { to: maxSequenceNumber, from: fromSequenceNumber } = yield* Effect.fromResult(
			sequenceBounds(bounds, instanceId)
		)
		const leaves = leavesOf(filter as FilterExpr<Registry.Any, string>)
		const allAncestors = leaves.flatMap((f) => lineageIds(f.lineage as never))
		const allEventTags = leaves.map((f) => f.eventTag)

		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "query",
			"query.event_tag": allEventTags,
			"query.has_lineage_filter": allAncestors.length > 0,
			"query.ancestor_count": allAncestors.length,
			"query.at_sequence": maxSequenceNumber,
		})

		const rows = yield* selectMatchingRows(
			filter as FilterExpr<Registry.Any, string>,
			maxSequenceNumber,
			fromSequenceNumber
		)

		yield* Metric.update(queriesTotal, 1)
		yield* Effect.annotateCurrentSpan({
			"query.result_count": rows.length,
		})

		yield* Effect.logDebug("QueryStream completed", {
			eventTags: allEventTags,
			resultCount: rows.length,
		})

		// Convert array to Stream
		return Stream.fromIterable(rows).pipe(
			Stream.map((row) => parseJsonFields(row as Record<string, unknown>)),
			Stream.mapEffect((row) => decodeEntry(row)),
			// Decoded with the registry (rule 4). A row that does not decode
			// is reported and left out when the caller asks
			// (`readOptions.onUndecodable`); otherwise the read dies with the
			// named defect.
			Stream.mapEffect((decoded) =>
				reportUndecodable(
					decodeStoredEvent<Reg, TagsOfFilter<F>>(eventRegistry, decoded, eventPosition),
					readOptions?.onUndecodable
				)
			),
			Stream.filterMap(Filter.fromPredicateOption(identity)),
			Stream.mapEffect(migrator.apply),
			Stream.mapError((e) => storageFailureOf(e))
		)
	})

	/** `queryDecoded`'s rows as stored: the payload is never decoded, added backlinks not derived. */
	const queryEncoded = Effect.fn("causalog.sqlite.queryEncoded")(function* <
		R extends Reg,
		T extends keyof R["events"] & string,
		F extends FilterExpr<R, T>,
	>(filter: F, bounds?: QueryBounds) {
		const { to: maxSequenceNumber, from: fromSequenceNumber } = yield* Effect.fromResult(
			sequenceBounds(bounds, instanceId)
		)
		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "query",
			"query.event_tag": leavesOf(filter as FilterExpr<Registry.Any, string>).map(
				(f) => f.eventTag
			),
			"query.at_sequence": maxSequenceNumber,
		})
		const rows = yield* selectMatchingRows(
			filter as FilterExpr<Registry.Any, string>,
			maxSequenceNumber,
			fromSequenceNumber
		)
		yield* Metric.update(queriesTotal, 1)
		return Stream.fromIterable(rows).pipe(
			Stream.map((row) => parseJsonFields(row as Record<string, unknown>)),
			Stream.mapEffect((row) => decodeEntry(row)),
			Stream.map((row) =>
				buildEncodedEventNode<TagsOfFilter<F>>(
					rawOfRow(row, eventPosition),
					row.payload
				)
			),
			Stream.mapError((e) => storageFailureOf(e))
		)
	})

	const countMatching = Effect.fn("causalog.sqlite.countMatching")(function* <
		R extends Reg,
		T extends keyof R["events"] & string,
		F extends FilterExpr<R, T>,
	>(filter: F, bounds?: QueryBounds) {
		const { to: maxSequenceNumber, from: fromSequenceNumber } = yield* Effect.fromResult(
			sequenceBounds(bounds, instanceId)
		)
		const leaves = leavesOf(filter as FilterExpr<Registry.Any, string>)
		const allAncestors = leaves.flatMap((f) => lineageIds(f.lineage as never))
		const allEventTags = leaves.map((f) => f.eventTag)

		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "count",
			"query.event_tag": allEventTags,
			"query.has_lineage_filter": allAncestors.length > 0,
			"query.ancestor_count": allAncestors.length,
			"query.at_sequence": maxSequenceNumber,
		})

		const where = readCondition(
			filter as FilterExpr<Registry.Any, string>,
			maxSequenceNumber,
			fromSequenceNumber
		)

		const statement = fitStatement(
			{
				sql: `
						SELECT COUNT(*) as count
						FROM ${table}
						WHERE ${where.sql}
					`,
				params: where.params,
			},
			maxBound
		)
		const result = yield* sql
			.unsafe(statement.sql, statement.params)
			.pipe(Effect.mapError((e) => storageFailureOf(e)))

		const row = result[0] as { count: number } | undefined
		yield* Effect.logDebug("QueryCount completed", {
			eventTags: allEventTags,
			count: row?.count,
		})

		return Number(row?.count ?? 0) as number
	})

	/**
	 * The last sequence number handed out, from the counter (layout 2):
	 * it does not move back when the newest event is deleted (B11).
	 */
	const latestSequenceNumber = Effect.gen(function* () {
		const rows = yield* sql<{ value: string }>`
					SELECT value FROM ${sql(schemaMetaTable)} WHERE key = ${SEQUENCE_KEY}
				`
		return Number(rows[0]?.value ?? 0)
	}).pipe(
		Effect.mapError(
			(e) =>
				storageFailureOf(e, "error getting latest sequence number")
		)
	)

	/**
	 * Events no read delivers (their tags are not this registry's), per tag, in `(after, upTo]`: the export
	 * refuses while any is held (BK01), and the projector runtimes name them when they advance past them.
	 */
	const unregisteredTagsBetween = (after: number, upTo: number) => {
		const declared = Object.keys(eventRegistry.events)
		const statement = fitStatement(
			{
				sql: `
					SELECT tag, count(*) AS count, max(sequence_number) AS last
					FROM "${table}"
					WHERE sequence_number > ? AND sequence_number <= ?
					${declared.length === 0 ? "" : `AND tag NOT IN (${placeholders(declared)})`}
					GROUP BY tag
					ORDER BY tag
				`,
				params: [after, upTo, ...declared],
			},
			maxBound
		)
		return sql.unsafe<{ tag: string; count: number | string; last: number | string }>(statement.sql, statement.params).pipe(
			Effect.map((rows) =>
				rows.map((row) => ({ tag: row.tag, count: Number(row.count), lastSequenceNumber: Number(row.last) }))
			),
			Effect.mapError((e) => storageFailureOf(e, "error counting events of unknown tags"))
		)
	}

	/** One event by id, as `getById` reads it before aliases (`Aliases.ts`) and the tag check. */
	const lookupById = (id: string) =>
		Effect.gen(function* () {
			yield* Effect.logDebug("Getting event by ID", { id })
			yield* Effect.annotateCurrentSpan({
				"eventstore.operation": "getById",
				"cache.key": id,
			})

			// The cache's lookup fails with the driver's `SqlError` too: classified here.
			const result = yield* (
				Cache.get(cache, id) as Effect.Effect<StoredEvent<Registry.Any, string>, unknown, never>
			).pipe(
				Effect.mapError((e): StorageFailure | EventNotFound =>
					e instanceof EventNotFound ? e : storageFailureOf(e)
				)
			)

			// Track cache hit
			yield* Metric.update(cacheHitsTotal, 1)
			yield* Effect.annotateCurrentSpan({
				"cache.operation": "hit",
				"cache.event_tag": result.tag,
			})

			yield* Effect.logDebug("Event retrieved", {
				id,
				tag: result.tag,
				fromCache: true,
			})

			return yield* migrator.apply(result)
		}).pipe(
			Effect.withSpan("causalog.sqlite.getById", {
				attributes: {
					"eventstore.table": table,
					"cache.key": id,
				},
			})
		)

	const getById = getByIdWithTag(lookupById)

	return {
		checkConflicts,
		countMatching,
		queryDecoded,
		queryEncoded,
		latestSequenceNumber,
		unregisteredTagsBetween,
		getById,
		lookupById,
	}
}

/** A store's {@link makeReads}. */
export type Reads<Reg extends Registry.Any> = ReturnType<typeof makeReads<Reg>>
