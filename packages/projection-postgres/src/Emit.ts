/**
 * The emitter: renders a segment's combined data as statements, in order
 * (deletes children first, upserts parents first, then undos and deltas), and
 * runs them as one `sql.batch`. Each statement family renders in its own module under
 * `statements/`; how columns travel is `Carriers.ts`; quoting is `SqlText.ts`.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Effect, Result, HashMap, Metric, Option } from "effect"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"
import type * as SqlError from "effect/sql/SqlError"
import type * as Statement from "effect/sql/Statement"

import type { Carrier } from "./Carriers.js"
import { pruneDeleted } from "../../projection/src/Combine.js"
import type { TableIntents } from "../../projection/src/Combine.js"
import type { TableModel } from "./Declaration.js"
import type { TableName } from "../../projection/src/Intent.js"
import { renderDeletes } from "./statements/Delete.js"
import { renderDeltas, renderUndos } from "./statements/Delta.js"
import { EmitError } from "./statements/Statement.js"
import type { Rendered, StatementKind } from "./statements/Statement.js"
import { renderUpserts } from "./statements/Upsert.js"

export type { Carrier } from "./Carriers.js"
export { EmitError } from "./statements/Statement.js"
export type { Rendered, StatementKind } from "./statements/Statement.js"

export interface StatementResult {
	readonly table: TableName
	readonly kind: StatementKind
	readonly rows: number
	readonly touched: number
	readonly missed: number
}

export interface EmitOptions {
	/** Force a carrier (benchmarks, tests). Default `auto`: `recordset` only for statements with an array column. */
	readonly carrier?: Carrier
}

// ============================================================================
// A segment's data, ordered
// ============================================================================

/** Parent tables a table declares (`dependsOn`), among `declared`. */
const parentsOf = (model: TableModel, declared: HashMap.HashMap<string, TableModel>) =>
	Arr.filter(model.dependsOn, (name) => name !== model.name && HashMap.has(declared, name))

/** Depth in the FK forest: 0 for a table with no declared parent. Cycles are cut. */
const depthOf = (
	name: string,
	declared: HashMap.HashMap<string, TableModel>,
	path: ReadonlyArray<string> = []
): number =>
	Option.match(HashMap.get(declared, name), {
		onNone: () => 0,
		onSome: (model) =>
			Arr.reduce(
				Arr.filter(parentsOf(model, declared), (p) => !Arr.contains(path, p)),
				0,
				(max, parent) => Math.max(max, 1 + depthOf(parent, declared, [...path, name]))
			),
	})

/**
 * Renders a segment's combined data: deletes (children first), upserts
 * (parents first), then undos and deltas. Tables in the segment that are not
 * declared are an `EmitError`.
 */
export const render = (
	declared: HashMap.HashMap<string, TableModel>,
	tables: HashMap.HashMap<TableName, TableIntents>,
	options: EmitOptions = {}
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const carrier = options.carrier ?? "auto"
	return Result.gen(function* () {
		const entries = yield* Result.all(
			Arr.map(Arr.fromIterable(tables), ([name, intents]) =>
				Result.map(
					Result.fromOption(
						HashMap.get(declared, name),
						() =>
							new EmitError({
								table: name,
								reason: "UNDECLARED_TABLE",
								detail: `${name} is not a declared table`,
							})
					),
					// A tombstoned table's statements are joins with the stored row,
					// so nothing is pruned (the insert part of a creating upsert
					// stamped below a delete still counts: insert-once = min by
					// stamp). A plain table deletes causally: the row is removed and
					// the batch's upserts at or below the delete stamp are dropped
					// first; a later batch's older upsert is not guarded, and an
					// upsert reaching no row is a miss.
					(model) => ({
						model,
						intents: model.tombstones ? intents : pruneDeleted(intents),
						depth: depthOf(name, declared),
					})
				)
			)
		)
		const byDepth = Order.mapInput(
			Order.Tuple([Order.Number, Order.String]),
			(e: (typeof entries)[number]) => [e.depth, e.model.name] as const
		)
		const parentsFirst = Arr.sort(entries, byDepth)
		const childrenFirst = Arr.sort(entries, Order.flip(byDepth))
		const deletes = yield* Result.all(
			Arr.map(childrenFirst, (e) => renderDeletes(e.model, e.intents, carrier))
		)
		const upserts = yield* Result.all(
			Arr.map(parentsFirst, (e) => renderUpserts(e.model, e.intents, carrier))
		)
		const deltas = yield* Result.all(
			Arr.map(parentsFirst, (e) =>
				Result.map(
					Result.all([renderUndos(e.model, e.intents), renderDeltas(e.model, e.intents, carrier)]),
					Arr.flatten
				)
			)
		)
		return [...Arr.flatten(deletes), ...Arr.flatten(upserts), ...Arr.flatten(deltas)]
	})
}

// ============================================================================
// Execution
// ============================================================================

/**
 * Upserts without an insert part that found no row: a shadow row on a
 * tombstoned table (kept, hidden until its creation), a lost write on a plain
 * one.
 */
export const upsertMisses = Metric.counter("projector_upsert_misses", {
	description:
		"Upserts without an insert part whose row did not exist: kept as hidden shadow rows on tombstoned tables, lost on plain ones",
})

/** What a statement's first row says: the rows it touched, the upserts that found no row. */
const resultOf = (r: Rendered, rows: ReadonlyArray<unknown> | undefined): StatementResult => {
	const first = rows?.[0] as { touched?: unknown; missed?: unknown } | undefined
	return {
		table: r.table,
		kind: r.kind,
		rows: r.rows,
		touched: Number(first?.touched ?? 0),
		missed: Number(first?.missed ?? 0),
	}
}

/** The rows of each statement sent around the rendered ones (`executeBatch`'s `before` and `after`). */
export type BatchRows = ReadonlyArray<ReadonlyArray<unknown>>

/**
 * Runs rendered statements in order as one `sql.batch`, one round trip, on
 * the current connection: inside the caller's transaction when there is one
 * (a failing statement aborts it), otherwise as one implicit transaction
 * that keeps nothing when a statement fails. `before` and `after` go in the
 * same batch around them (`SET LOCAL search_path`, the checkpoint write);
 * their rows are returned as they came. Counts upsert misses per table.
 */
export const executeBatch = (
	rendered: ReadonlyArray<Rendered>,
	options: {
		readonly projector: string
		readonly before?: ReadonlyArray<Statement.Statement<unknown>>
		readonly after?: ReadonlyArray<Statement.Statement<unknown>>
	}
): Effect.Effect<
	{ readonly results: ReadonlyArray<StatementResult>; readonly before: BatchRows; readonly after: BatchRows },
	SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const before = options.before ?? []
		const after = options.after ?? []
		const plain = sql.withoutTransforms()
		const rows: BatchRows = yield* sql.batch([
			...before,
			...Arr.map(rendered, (r) => plain.unsafe(r.text, r.params)),
			...after,
		])
		const results = Arr.map(rendered, (r, i) => resultOf(r, rows[before.length + i]))
		yield* Effect.forEach(
			results,
			(result) =>
				result.missed > 0
					? Metric.update(
							upsertMisses.pipe(
								Metric.withAttributes({ projector: options.projector }),
								Metric.withAttributes({ table: result.table })
							),
							result.missed
						)
					: Effect.void,
			{ discard: true }
		)
		return {
			results,
			before: rows.slice(0, before.length),
			after: rows.slice(before.length + rendered.length),
		}
	})

/**
 * Runs rendered statements in order as one batch (`executeBatch`): in the
 * caller's transaction when called inside one.
 */
export const execute = (
	rendered: ReadonlyArray<Rendered>,
	options: { readonly projector: string }
): Effect.Effect<ReadonlyArray<StatementResult>, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.map(executeBatch(rendered, options), (sent) => sent.results)

/** Renders and runs a segment's data. */
export const emit = (
	declared: HashMap.HashMap<string, TableModel>,
	tables: HashMap.HashMap<TableName, TableIntents>,
	options: EmitOptions & { readonly projector: string }
): Effect.Effect<
	ReadonlyArray<StatementResult>,
	EmitError | SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.flatMap(Effect.fromResult(render(declared, tables, options)), (rendered) =>
		execute(rendered, options)
	)
