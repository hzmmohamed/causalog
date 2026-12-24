/**
 * Reducers as one SQL statement (`docs/architecture/reducers.md` §4): a store that can answer a reducer
 * fold in its database provides {@link ReducerSql}, and `Queries.run` uses it when it is in context. The
 * statement is planned here, from the fold's spec and the registry, as a {@link ReducerStatement}: one column
 * per reducer, an optional group key, and how each selected value is read. A store renders it over its events
 * table with its own filter compiler for the sources' WHERE (`SELECT … FROM events e WHERE <sources> [GROUP BY
 * k]`) and returns the rows; {@link planReducers} decodes them into the answer the in-memory triple gives.
 *
 * A fold the plan cannot express exactly is answered by the reference engine instead: a `payload` selector over a
 * tag whose payload was revised (stored rows may hold an older shape, which only decoding upcasts), a tag with a
 * backlink added after the fact (its `backlinks` are derived on read), `min`, `max`, `set` or `sum` over a field
 * whose stored form is not its value (a transformed schema), and selectors the registry does not declare.
 *
 * @module
 */
import { Context, DateTime, Option, Schema as S, SchemaAST } from "effect"

import { backlinkTargets, isUnionBacklink } from "./EventRegistry.js"
import { compareCodePoints, compareValues, ReducerValueNotInteger } from "./Reducer.js"

import type { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import type { Dialect } from "./Accelerate.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { PositionFromAnotherInstance, QueryBounds } from "./Position.js"
import type { Exclusion, FoldSpec, ReducerSpec } from "./Reducer.js"
import type { StorageFailure } from "./StoreErrors.js"

// ============================================================================
// The statement
// ============================================================================

/**
 * How a selected value is stored and ordered: `string` (ids, backlinks, and string fields, ordered by code
 * point), `number`, `boolean`, `timestamp` (`occurredAt`), or `json` (any other field: read, never ordered).
 */
export type ReducerValueKind = "string" | "number" | "boolean" | "timestamp" | "json"

/** What a column selects from each event: its id, its `occurredAt`, a payload field or a backlink. */
export interface ReducerSelect {
	readonly source: "id" | "occurredAt" | "payload" | "parents"
	/** The payload field or backlink key (an identifier); absent for `id` and `occurredAt`. */
	readonly key?: string
	readonly kind: ReducerValueKind
}

/**
 * One aggregate of the statement (§4.2), over the events of `tag` (every event when absent) whose selected value
 * is not null, and that no revoker excludes (§4.3). The store returns:
 *
 * - `exists`, `count`, `nonInteger` (how many selected values are not integers): a count;
 * - `sum`: the sum, `0` for none, as a number or its decimal text;
 * - `min`, `max`, `latest`, `first`: the chosen value's stored JSON as text, `null` for none (`min`/`max` by
 *   value, ties by `(occurredAt, id)`; `latest`/`first` by `(occurredAt, id)`);
 * - `set`: a JSON array of the distinct stored values, as text.
 */
export interface ReducerColumn {
	readonly name: string
	readonly op: "exists" | "count" | "sum" | "nonInteger" | "min" | "max" | "latest" | "first" | "set"
	readonly tag?: string
	readonly select?: ReducerSelect
	readonly exclude?: Exclusion
}

/**
 * `groupBy`'s key (§4.4): per tag, the `backlink_paths` steps at whose end the key's id is (several when the
 * path crosses a union backlink: the first that is present). A source event of another tag has no key and is
 * left out of the groups (its revocations still count, §4.3). Steps end with `_id`; a union member is `[Tag]`.
 */
export interface ReducerGroupKey {
	readonly arms: ReadonlyArray<{ readonly tag: string; readonly paths: ReadonlyArray<ReadonlyArray<string>> }>
}

/** A reducer fold as one statement: its columns, and its group key when it is a `groupBy` (column `k`). */
export interface ReducerStatement {
	readonly columns: ReadonlyArray<ReducerColumn>
	readonly key?: ReducerGroupKey
}

/** One row of the statement: `k` when grouped, then one value per column, by name. */
export type ReducerRow = Readonly<Record<string, unknown>>

/**
 * The store answers a reducer fold with one SQL statement. `Queries.run` uses it when it is in context
 * and the fold's plan is exact; otherwise it folds in process. The Postgres and SQLite stores provide it.
 */
export class ReducerSql extends Context.Service<
	ReducerSql,
	{
		/**
		 * The SQL dialect of the store's events table. With `table` and `client`, what a query's own accelerator
		 * (`Accelerate.sql`) is run with; without them, a query with one is folded in process.
		 */
		readonly dialect?: Dialect
		/** The store's events table, as its name to put in a statement. */
		readonly table?: string
		/** The store's client: what a query's own accelerator reads with. */
		readonly client?: SqlClient.SqlClient
		/**
		 * The rows of `statement` over the events `sources` selects within `bounds`: one row without a key, one
		 * per key with one.
		 */
		readonly answer: (
			statement: ReducerStatement,
			sources: FilterExpr<SealedEventRegistry, string>,
			bounds: QueryBounds
		) => Effect.Effect<ReadonlyArray<ReducerRow>, StorageFailure | PositionFromAnotherInstance>
	}
>()("causalog/ReducerSql") {}

// ============================================================================
// Planning
// ============================================================================

/** A statement and how its rows become the answer. */
export interface ReducerPlan {
	readonly statement: ReducerStatement
	readonly decode: (rows: ReadonlyArray<ReducerRow>) => unknown
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The field schemas of a tag's current payload. */
/** @internal */
export const payloadFields = (registry: SealedEventRegistry, tag: string): Readonly<Record<string, S.Top>> | undefined => {
	const definition = registry.events[tag]
	const schema = (definition?.currentPayload ?? definition?.payload) as { readonly fields?: unknown } | undefined
	return typeof schema?.fields === "object" && schema.fields !== null
		? (schema.fields as Readonly<Record<string, S.Top>>)
		: undefined
}

/** A field's kind when its stored form is its value (no transformation); `json` otherwise. */
/** @internal */
export const plainKind = (ast: SchemaAST.AST): ReducerValueKind => {
	if (ast.encoding !== undefined) return "json"
	if (SchemaAST.isString(ast)) return "string"
	if (SchemaAST.isNumber(ast)) return "number"
	if (SchemaAST.isBoolean(ast)) return "boolean"
	if (SchemaAST.isLiteral(ast))
		return typeof ast.literal === "string" ? "string" : typeof ast.literal === "number" ? "number" : typeof ast.literal === "boolean" ? "boolean" : "json"
	if (SchemaAST.isUnion(ast)) {
		const kinds = new Set(
			ast.types.filter((t) => !SchemaAST.isUndefined(t) && !SchemaAST.isNull(t)).map(plainKind)
		)
		return kinds.size === 1 ? [...kinds][0]! : "json"
	}
	return "json"
}

/** Every tag a key path passes through from `tag` (its own included). */
const tagsAlong = (registry: SealedEventRegistry, tag: string, via: ReadonlyArray<string>): ReadonlyArray<string> => {
	let current: ReadonlyArray<string> = [tag]
	const seen = new Set(current)
	for (const key of via) {
		current = [...new Set(current.flatMap((t) => backlinkTargets(registry.events[t]?.backlinks[key])))]
		for (const t of current) seen.add(t)
	}
	return [...seen]
}

/** The `backlink_paths` steps of a role path from `tag` that end at `target` (one per union member on the way). */
export const keyPathSteps = (
	registry: SealedEventRegistry,
	tag: string,
	via: ReadonlyArray<string>,
	target: string
): ReadonlyArray<ReadonlyArray<string>> => {
	const walk = (current: string, rest: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> => {
		if (rest.length === 0) return current === target ? [["_id"]] : []
		const [key, ...tail] = rest as readonly [string, ...Array<string>]
		const definition: unknown = registry.events[current]?.backlinks[key]
		const union = isUnionBacklink(definition)
		return backlinkTargets(definition).flatMap((next) =>
			walk(next, tail).map((inner) => (union ? [key, `[${next}]`, ...inner] : [key, ...inner]))
		)
	}
	return walk(tag, via)
}

/** Why a spec has no exact statement: the reference engine answers it. */
class NoPlan extends Error {}

/**
 * The statement of a reducer spec over `registry`, and its decoder; `None` when the statement could not give
 * exactly the in-memory answer (see the module's comment).
 */
export const planReducers = (spec: ReducerSpec, registry: SealedEventRegistry): Option.Option<ReducerPlan> => {
	try {
		return Option.some(plan(spec, registry))
	} catch (e) {
		if (e instanceof NoPlan) return Option.none()
		throw e
	}
}

const plan = (spec: ReducerSpec, registry: SealedEventRegistry): ReducerPlan => {
	const columns: Array<ReducerColumn> = []
	const migrated = (tag: string) => (registry.events[tag]?.backlinkMigrations?.length ?? 0) > 0
	const require = (ok: boolean): void => {
		if (!ok) throw new NoPlan()
	}

	/** One selector of `tag`: its column part and its decoder. */
	const selectOf = (tag: string, selector: string): { readonly select: ReducerSelect; readonly decode: (v: unknown) => unknown } => {
		if (selector === "id") return { select: { source: "id", kind: "string" }, decode: (v) => v }
		if (selector === "occurredAt")
			return { select: { source: "occurredAt", kind: "timestamp" }, decode: (v) => DateTime.toUtc(DateTime.makeUnsafe(v as string)) }
		const backlink = selector.startsWith("backlinks.")
		const key = selector.slice(backlink ? 10 : 8)
		require(IDENTIFIER.test(key))
		if (backlink) {
			require(!migrated(tag) && registry.events[tag]?.backlinks[key] !== undefined)
			return { select: { source: "parents", key, kind: "string" }, decode: (v) => v }
		}
		require((registry.events[tag]?.revision ?? 0) === 0)
		const field = payloadFields(registry, tag)?.[key]
		require(field !== undefined)
		const decodeField = S.decodeUnknownSync(S.Struct({ v: field as S.Codec<unknown, unknown> }) as unknown as S.Codec<{ readonly v: unknown }, unknown>)
		return { select: { source: "payload", key, kind: plainKind(field!.ast) }, decode: (v) => decodeField({ v }).v }
	}

	let next = 0
	const fresh = () => `c${next++}`

	/** A reducer as columns, and how a row gives its answer. */
	const columnsOf = (s: ReducerSpec): ((row: ReducerRow) => unknown) => {
		switch (s._tag) {
			case "All": {
				const fields = Object.entries(s.fields).map(([k, f]) => [k, columnsOf(f)] as const)
				return (row) => Object.fromEntries(fields.map(([k, read]) => [k, read(row)]))
			}
			case "GroupBy":
				throw new TypeError("ReducerSql: groupBy nests only at the top")
			default:
				break
		}
		const exclude = s.exclude
		if (exclude !== undefined) {
			require(IDENTIFIER.test(exclude.via) && !migrated(exclude.revoker))
			require(registry.events[exclude.revoker]?.backlinks[exclude.via] !== undefined)
		}
		const base = { ...(s.tag === undefined ? {} : { tag: s.tag }), ...(exclude === undefined ? {} : { exclude }) }
		switch (s._tag) {
			case "Exists":
			case "Count": {
				const name = fresh()
				columns.push({ name, op: s._tag === "Exists" ? "exists" : "count", ...base })
				return s._tag === "Exists" ? (row) => count(row[name]) > 0 : (row) => count(row[name])
			}
			case "Sum": {
				const { select } = selectOf(s.tag, s.select)
				require(select.kind === "number")
				const name = fresh()
				const nonInteger = fresh()
				columns.push({ name, op: "sum", ...base, select }, { name: nonInteger, op: "nonInteger", ...base, select })
				return (row) => {
					if (count(row[nonInteger]) > 0) throw new ReducerValueNotInteger("(a source event)", "a non-integer")
					const n = Number(row[name] ?? 0)
					if (!Number.isSafeInteger(n)) throw new ReducerValueNotInteger("(the total)", n)
					return n
				}
			}
			case "Min":
			case "Max":
			case "Latest":
			case "First": {
				const { select, decode } = selectOf(s.tag, s.select)
				if (s._tag === "Min" || s._tag === "Max") require(select.kind !== "json")
				const name = fresh()
				columns.push({ name, op: s._tag === "Min" ? "min" : s._tag === "Max" ? "max" : s._tag === "Latest" ? "latest" : "first", ...base, select })
				return (row) => {
					const raw = json(row[name])
					return raw === null || raw === undefined ? Option.none() : Option.some(decode(raw))
				}
			}
			case "Set": {
				const { select, decode } = selectOf(s.tag, s.select)
				require(select.kind === "string" || select.kind === "number" || select.kind === "boolean")
				const name = fresh()
				columns.push({ name, op: "set", ...base, select })
				return (row) => {
					const raw = json(row[name])
					const values = Array.isArray(raw) ? raw.filter((v) => v !== null).map(decode) : []
					return values.sort(compareValues)
				}
			}
		}
	}

	if (spec._tag !== "GroupBy") {
		const read = columnsOf(spec)
		return {
			statement: { columns },
			// No GROUP BY: one row, even over no events.
			decode: (rows) => read(rows[0] ?? {}),
		}
	}
	const arms = Object.entries(spec.via).map(([tag, path]) => {
		const via = path.split(".")
		require(via.every((step) => IDENTIFIER.test(step)))
		require(tagsAlong(registry, tag, via).every((t) => !migrated(t)))
		const paths = keyPathSteps(registry, tag, via, spec.target)
		require(paths.length > 0)
		return { tag, paths }
	})
	const read = columnsOf(spec.inner)
	return {
		statement: { columns, key: { arms } },
		decode: (rows) => {
			const keyed = rows
				.filter((row) => typeof row["k"] === "string")
				.sort((a, b) => compareCodePoints(a["k"] as string, b["k"] as string))
			return Object.fromEntries(keyed.map((row) => [row["k"] as string, read(row)]))
		},
	}
}

const count = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value))

/** A value column: JSON text (as the stores return it), or already parsed (a driver that parses JSON). */
const json = (value: unknown): unknown => (typeof value === "string" ? JSON.parse(value) : value)

// ============================================================================
// The answer's schema (§4.6, DR-77)
// ============================================================================

/** A field's schema as a value schema: an optional field's inner schema. */
const valueSchema = (field: S.Top): S.Top => {
	const context = (field.ast as { readonly context?: { readonly isOptional?: boolean } }).context
	return context?.isOptional === true && "schema" in field ? ((field as unknown as { readonly schema: S.Top }).schema) : field
}

/** The schema of the value `selector` reads from `tag`'s events (`String` when it cannot be told). */
const selectedSchema = (registry: SealedEventRegistry, tags: ReadonlyArray<string>, selector: string): S.Top => {
	if (selector === "id" || selector.startsWith("backlinks.")) return S.String
	if (selector === "occurredAt") return S.DateTimeUtcFromString
	const key = selector.slice(8)
	for (const tag of tags) {
		const field = payloadFields(registry, tag)?.[key]
		if (field !== undefined) return valueSchema(field)
	}
	return S.Unknown
}

/**
 * The answer schema of a fold whose description is data (§4.6, DR-77): an `Option` as `null` on the wire
 * (`OptionFromNullOr`), `set` an array, `all` a struct, `groupBy` a record keyed by id, a `list` of selectors an
 * array of rows, an `occurredAt` as ISO text. The Api encodes a query's answer with it.
 */
export const answerSchema = (spec: FoldSpec, registry: SealedEventRegistry): S.Top => {
	switch (spec._tag) {
		case "Exists":
			return S.Boolean
		case "Count":
		case "Sum":
			return S.Int
		case "Min":
		case "Max":
		case "Latest":
		case "First":
			return S.OptionFromNullOr(selectedSchema(registry, [spec.tag], spec.select) as S.Codec<unknown, unknown>)
		case "Set":
			return S.Array(selectedSchema(registry, [spec.tag], spec.select))
		case "All":
			return S.Struct(Object.fromEntries(Object.entries(spec.fields).map(([k, f]) => [k, answerSchema(f, registry)])))
		case "GroupBy":
			return S.Record(S.String, answerSchema(spec.inner, registry))
		case "List":
			return S.Array(
				S.Struct(
					Object.fromEntries(
						Object.entries(spec.fields).map(([k, selector]) => [
							k,
							S.optional(selectedSchema(registry, Object.keys(registry.events), selector)),
						])
					)
				)
			)
	}
}
