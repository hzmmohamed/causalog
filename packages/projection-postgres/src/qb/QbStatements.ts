/**
 * The emitter's statements for a table declared with effect-qb, as
 * effect-qb plans rendered by its Postgres renderer: on a tombstoned table
 * (`Tombstone.ts`), the upsert and the delete, each an
 * `INSERT … SELECT * FROM unnest(…) ON CONFLICT (key) DO UPDATE SET … WHERE …
 * RETURNING …` plan with the same meaning as the string renderer's
 * (`statements/Upsert.ts`, `statements/Delete.ts`).
 *
 * The plan's target is the relation the emitter writes, as an effect-qb
 * table made from the model ({@link relationTable}): the stored table with
 * its hidden columns, every column typed by its declared Postgres type, so
 * the `unnest` casts are the declared types. What effect-qb has no node for
 * is written as `Fragment.expression` (its typed escape hatch): the stamp
 * comparison `(at, event COLLATE "C") > (…)`, `GREATEST`, the unwritten
 * stamp constants and `(xmax = 0)`.
 *
 * Two parts stay outside the plan:
 *
 * - the counting wrapper, `WITH w AS (<plan>) SELECT count(*) … FROM w`:
 *   the counts are this emitter's, and effect-qb's `with` names a select
 *   plan, not a data-modifying statement;
 * - parameter binding: effect-qb binds each `unnest` array as the plain
 *   array it was given, which `@effect/sql-pg` types by its values (and
 *   rejects for mixed integers and fractions), so each array parameter is
 *   replaced by `Carriers.arrayParam`'s typed one. The plan has exactly one
 *   parameter per column, in order; anything else is a defect.
 *
 * A statement this module does not render (a plain table, an array or
 * PostGIS column, the `recordset` carrier) stays with the string renderer:
 * {@link supports}.
 *
 * @module
 */
import { Column, Fragment, Query, Table, Type } from "effect-qb"
import * as Pg from "effect-qb/postgres"
import * as Schema from "effect/Schema"
import { Option } from "effect"
import * as Arr from "effect/Array"

import { arrayParam, isArrayType } from "../Carriers.js"
import type { Carrier, SourceColumn } from "../Carriers.js"
import { baseType } from "../Declaration.js"
import type { TableModel } from "../Declaration.js"
import * as Tombstone from "../Tombstone.js"
import { register } from "./QbLoaded.js"
import { emptySql, groupColumnsOf, isOrdered, orderOf } from "../statements/Statement.js"
import type { Rendered, TombstonedPlan } from "../statements/Statement.js"

// ============================================================================
// The relation as an effect-qb table
// ============================================================================

/** An effect-qb expression or column; the plans here are built untyped. */
type Expr = unknown

/** A column of the given Postgres type whose values pass through as given. */
const column = (pgType: string) =>
	Column.custom(Schema.Unknown, {
		dialect: "standard",
		kind: baseType(pgType),
		family: "other",
		runtime: "unknown",
		compareGroup: "other",
		castTargets: [],
		traits: {},
	} as never) as unknown as { readonly pipe: (f: unknown) => unknown }

const relations = new WeakMap<TableModel, Readonly<Record<string, Expr>>>()

/**
 * The relation the emitter writes, as an effect-qb table: the model's columns
 * (and, tombstoned, the hidden ones) under `Tombstone.relationOf`, keyed by
 * the primary key. Made once per model.
 */
export const relationTable = (model: TableModel): Readonly<Record<string, Expr>> => {
	const cached = relations.get(model)
	if (cached !== undefined) return cached
	const columns = model.tombstones ? [...model.columns, ...Tombstone.hiddenColumns] : model.columns
	const single = model.primaryKey.length === 1
	const fields = Object.fromEntries(
		Arr.map(columns, (c) => [
			c.name,
			single && Arr.contains(model.primaryKey, c.name)
				? column(c.pgType).pipe(Column.primaryKey)
				: column(c.pgType).pipe(Column.nullable),
		])
	)
	const made = Table.make(
		Tombstone.relationOf(model),
		fields as Parameters<typeof Table.make>[1]
	) as unknown as { readonly pipe: (option: unknown) => Readonly<Record<string, Expr>> }
	const table = single
		? (made as unknown as Readonly<Record<string, Expr>>)
		: made.pipe(Table.option({ kind: "primaryKey", columns: model.primaryKey as [string, ...string[]] }))
	relations.set(model, table)
	return table
}

// ============================================================================
// Expressions
// ============================================================================

/** `Fragment.expression` over parts: text is SQL as written, the rest typed expressions. */
const fragment = (parts: ReadonlyArray<string | { readonly expr: Expr }>): Expr => {
	const strings: Array<string> = [""]
	const values: Array<Expr> = []
	for (const part of parts) {
		if (typeof part === "string") strings[strings.length - 1] += part
		else {
			values.push(part.expr)
			strings.push("")
		}
	}
	const tag = Fragment.expression({
		dbType: Type.boolean(),
		schema: Schema.Unknown,
		nullability: "maybe",
	} as never) as unknown as (s: TemplateStringsArray, ...v: ReadonlyArray<Expr>) => Expr
	return tag(Object.assign([...strings], { raw: [...strings] }), ...values)
}

const e = (expr: Expr) => ({ expr })

type Side = "excluded" | "target"

const ref = (table: Readonly<Record<string, Expr>>, side: Side, name: string): Expr => {
	const target = table[name]
	return side === "target" ? target : Query.excluded(target as Parameters<typeof Query.excluded>[0])
}

/** `(at, event COLLATE "C")` on one side: a stamp compared by bytes, like `Intent.StampOrder`. */
const stamp = (table: Readonly<Record<string, Expr>>, side: Side, at: string, event: string) => [
	"(",
	e(ref(table, side, at)),
	", ",
	e(ref(table, side, event)),
	` COLLATE "C")`,
]

const compare = (
	table: Readonly<Record<string, Expr>>,
	left: readonly [Side, string, string],
	op: ">" | "<" | "<=",
	right: readonly [Side, string, string]
): Expr => fragment([...stamp(table, ...left), ` ${op} `, ...stamp(table, ...right)])

/**
 * The excluded write of `group` beats the stored one (`Statement.beatsSql`):
 * a greater stamp, or for an ordered group a greater (`latest`) or
 * lesser (`earliest`) `(rank, stamp)`, an unwritten stored group losing.
 */
const beats = (
	table: Readonly<Record<string, Expr>>,
	model: TableModel,
	group: string,
	at: string,
	event: string
): Expr => {
	const order = orderOf(model, group)
	if (!isOrdered(order)) return compare(table, ["excluded", at, event], ">", ["target", at, event])
	const isText = (c: string) =>
		Arr.some(model.columns, (m) => m.name === c && (m.pgType === "text" || m.pgType.startsWith("character varying")))
	const tuple = (side: Side) => [
		"(",
		...Arr.flatMap(order.rank, (c) => [e(ref(table, side, c)), isText(c) ? ` COLLATE "C", ` : ", "]),
		e(ref(table, side, at)),
		", ",
		e(ref(table, side, event)),
		` COLLATE "C")`,
	]
	return fragment([
		"(",
		e(ref(table, "target", event)),
		" = '' OR ",
		...tuple("excluded"),
		order.wins === "earliest" ? " < " : " > ",
		...tuple("target"),
		")",
	])
}

const or = (conditions: ReadonlyArray<Expr>): Expr =>
	conditions.length === 1
		? conditions[0]
		: (Query.or as (...c: ReadonlyArray<Expr>) => Expr)(...conditions)

const caseWhen = (when: Expr, then: Expr, otherwise: Expr): Expr =>
	(
		Query.case() as unknown as {
			readonly when: (w: Expr, t: Expr) => { readonly else: (o: Expr) => Expr }
		}
	)
		.when(when, then)
		.else(otherwise)

/** `GREATEST(…)`: nulls ignored, as Postgres does. */
const greatest = (parts: ReadonlyArray<Expr>): Expr =>
	fragment(["GREATEST(", ...Arr.flatMap(parts, (p, i) => (i === 0 ? [e(p)] : [", ", e(p)])), ")"])

const isNull = (table: Readonly<Record<string, Expr>>, name: string): Expr =>
	fragment([e(ref(table, "target", name)), " IS NULL"])

// ============================================================================
// Rendering a plan
// ============================================================================

const renderer = Pg.Renderer.make()

interface InsertPlan {
	readonly model: TableModel
	readonly columns: ReadonlyArray<SourceColumn>
	readonly set: Readonly<Record<string, Expr>>
	readonly where: Option.Option<Expr>
	readonly returning: Readonly<Record<string, Expr>>
}

/**
 * `INSERT INTO <relation> (cols) SELECT * FROM unnest(…) ON CONFLICT (key) DO
 * UPDATE SET … [WHERE …] RETURNING …`, rendered, with the array parameters
 * bound by the carrier.
 */
const renderInsert = (plan: InsertPlan): { readonly sql: string; readonly params: ReadonlyArray<unknown> } => {
	const table = relationTable(plan.model)
	const insert = (Query.insert as (t: unknown) => { readonly pipe: (...fs: ReadonlyArray<unknown>) => unknown })(
		table
	)
	const unnest = (Query.unnest as (c: unknown, alias: string) => unknown)(
		Object.fromEntries(Arr.map(plan.columns, (c) => [c.name, c.values])),
		"u"
	)
	const conflict = (Pg.Query.onConflict as (target: unknown, options: unknown) => unknown)(
		plan.model.primaryKey,
		{
			update: plan.set,
			...Option.match(plan.where, { onNone: () => ({}), onSome: (where) => ({ where }) }),
		}
	)
	const returning = (Query.returning as (s: unknown) => unknown)(plan.returning)
	const built = insert.pipe((Query.from as (s: unknown) => unknown)(unnest), conflict, returning)
	const rendered = renderer.render(built as Parameters<typeof renderer.render>[0])
	if (rendered.params.length !== plan.columns.length) {
		throw new Error(
			`effect-qb rendered ${rendered.params.length} parameters for ${plan.columns.length} unnest columns of ${plan.model.name}`
		)
	}
	return {
		sql: rendered.sql,
		params: Arr.map(plan.columns, (c) => arrayParam(c.pgType, c.values)),
	}
}

// ============================================================================
// Statements
// ============================================================================

/**
 * Whether this module renders a table's statements: an effect-qb table,
 * tombstoned, whose columns `unnest` carries as declared (no array, no
 * PostGIS column) under the `auto` or `unnest` carrier.
 */
export const supports = (
	model: TableModel,
	columns: ReadonlyArray<SourceColumn>,
	carrier: Carrier
): boolean =>
	model.source === "effect-qb" &&
	model.tombstones &&
	carrier !== "recordset" &&
	Arr.every(columns, (c) => {
		const base = baseType(c.pgType)
		return !isArrayType(c.pgType) && base !== "geometry" && base !== "geography"
	})

/** The written groups of an upsert statement, as `Upsert.ts` computes them. */
export interface Written {
	readonly group: string
	readonly stamped: boolean
	readonly columns: ReadonlyArray<string>
}

/**
 * The tombstoned upsert (`Upsert.ts`'s `renderTombstoned`, same meaning) as an
 * effect-qb plan. `columns` are the key, insert-only, group and touch columns;
 * `created` the creating intents' stamps (empty when no upsert creates).
 */
export const tombstonedUpsert = (input: {
	readonly model: TableModel
	readonly columns: ReadonlyArray<SourceColumn>
	readonly created: ReadonlyArray<SourceColumn>
	readonly insertNames: ReadonlyArray<string>
	readonly written: ReadonlyArray<Written>
	readonly touch: Option.Option<string>
	readonly rows: number
	readonly stampColumns: (group: string) => readonly [string, string]
	readonly plan: TombstonedPlan
}): Rendered => {
	const { model, written, rows } = input
	const table = relationTable(model)
	const creating = input.created.length > 0
	const fill = (value: unknown) => Arr.makeBy(rows, () => value)
	const absent = Arr.filter(model.lww, (g) => !Arr.some(written, (w) => w.group === g))
	const columns: ReadonlyArray<SourceColumn> = [
		...input.columns,
		...input.created,
		...Arr.flatMap(absent, (g) => {
			const [at, event] = input.stampColumns(g)
			return [
				{ name: at, pgType: "timestamp with time zone", values: fill("-infinity") },
				{ name: event, pgType: "text", values: fill("") },
			]
		}),
		...(creating
			? []
			: [
					{ name: Tombstone.CREATED_AT, pgType: "timestamp with time zone", values: fill(null) },
					{ name: Tombstone.CREATED_EVENT, pgType: "text", values: fill(null) },
				]),
	]
	const tombstone = ["target", Tombstone.DELETED_AT, Tombstone.DELETED_EVENT] as const
	const groupWins = (group: string): Expr => {
		const [at, event] = input.stampColumns(group)
		return fragment([
			"(",
			e(beats(table, model, group, at, event)),
			" AND (",
			e(isNull(table, Tombstone.DELETED_AT)),
			" OR ",
			e(compare(table, ["excluded", at, event], ">", tombstone)),
			"))",
		])
	}
	const insertWins = fragment([
		"(",
		e(isNull(table, Tombstone.CREATED_EVENT)),
		" OR ",
		e(
			compare(
				table,
				["excluded", Tombstone.CREATED_AT, Tombstone.CREATED_EVENT],
				"<",
				["target", Tombstone.CREATED_AT, Tombstone.CREATED_EVENT]
			)
		),
		")",
	])
	const when = (condition: Expr, c: string, value: Expr = ref(table, "excluded", c)) =>
		[c, caseWhen(condition, value, ref(table, "target", c))] as const
	const winner = (condition: Expr, c: string) =>
		caseWhen(condition, ref(table, "excluded", c), ref(table, "target", c))
	const touchParts: ReadonlyArray<Expr> = [
		creating ? winner(insertWins, Tombstone.CREATED_AT) : ref(table, "target", Tombstone.CREATED_AT),
		...Arr.map(input.plan.stamps, ({ group, at, written: isWritten }) =>
			isWritten ? winner(groupWins(group), at) : ref(table, "target", at)
		),
	]
	const set = Object.fromEntries([
		...Arr.flatMap(written, ({ group, stamped, columns: cs }) =>
			Arr.map(cs, (c) =>
				stamped ? when(groupWins(group), c) : ([c, ref(table, "excluded", c)] as const)
			)
		),
		...Arr.map(input.plan.omitted, ({ group, column: c }) =>
			when(groupWins(group), c, fragment([emptySql(model, c)]))
		),
		...(creating
			? Arr.map([...input.insertNames, Tombstone.CREATED_AT, Tombstone.CREATED_EVENT], (c) =>
					when(insertWins, c)
				)
			: []),
		...Option.match(input.touch, {
			onNone: () => [],
			onSome: (t) => [[t, greatest(touchParts)] as const],
		}),
	])
	// Restated groups write unconditionally, so a statement that has one has no guard.
	const guarded = Arr.every(written, (w) => w.stamped)
	const guard = [
		...Arr.map(
			Arr.filter(written, (w) => w.stamped),
			(w) => groupWins(w.group)
		),
		...(creating ? [insertWins] : []),
	]
	const statement = renderInsert({
		model,
		columns,
		set,
		where: guarded && guard.length > 0 ? Option.some(or(guard)) : Option.none(),
		returning: { inserted: fragment(["(xmax = 0)"]) },
	})
	return {
		table: model.name,
		kind: creating ? "upsert" : "update",
		text: `WITH w AS (${statement.sql}) SELECT count(*)::int AS touched, ${creating ? "0" : `(count(*) FILTER (WHERE "inserted"))::int`} AS missed FROM w`,
		params: statement.params,
		rows,
	}
}

/**
 * The tombstoned delete (`Delete.ts`, same meaning) as an effect-qb plan:
 * the tombstone is the greatest delete stamp; stamped groups written at or
 * below it are reset to unwritten; a delete before anything else leaves a
 * tombstone-only row.
 */
export const tombstonedDelete = (input: {
	readonly model: TableModel
	readonly keys: ReadonlyArray<SourceColumn>
	readonly deletedAt: ReadonlyArray<unknown>
	readonly deletedEvent: ReadonlyArray<unknown>
	readonly rows: number
	readonly stampColumns: (group: string) => readonly [string, string]
}): Rendered => {
	const { model, rows } = input
	const table = relationTable(model)
	const fill = (value: unknown) => Arr.makeBy(rows, () => value)
	const columns: ReadonlyArray<SourceColumn> = [
		...input.keys,
		{ name: Tombstone.DELETED_AT, pgType: "timestamp with time zone", values: input.deletedAt },
		{ name: Tombstone.DELETED_EVENT, pgType: "text", values: input.deletedEvent },
		{ name: Tombstone.CREATED_AT, pgType: "timestamp with time zone", values: fill(null) },
		{ name: Tombstone.CREATED_EVENT, pgType: "text", values: fill(null) },
		...Arr.flatMap(model.lww, (g) => {
			const [at, event] = input.stampColumns(g)
			return [
				{ name: at, pgType: "timestamp with time zone", values: fill("-infinity") },
				{ name: event, pgType: "text", values: fill("") },
			]
		}),
	]
	const tombstone = ["excluded", Tombstone.DELETED_AT, Tombstone.DELETED_EVENT] as const
	const dominated = (g: string) => {
		const [at, event] = input.stampColumns(g)
		return compare(table, ["target", at, event], "<=", tombstone)
	}
	const resetTo = (g: string, c: string, value: string) =>
		[c, caseWhen(dominated(g), fragment([value]), ref(table, "target", c))] as const
	// A reset group is unwritten: its stamp, and every column it owns empty (T36c).
	const reset = Arr.flatMap(model.lww, (g) => {
		const [at, event] = input.stampColumns(g)
		return [
			resetTo(g, at, Tombstone.UNWRITTEN_AT),
			resetTo(g, event, Tombstone.UNWRITTEN_EVENT),
			...Arr.map(groupColumnsOf(model, g), (c) => resetTo(g, c, emptySql(model, c))),
		]
	})
	// The touch column: the greatest stamp time among the parts the delete leaves visible.
	const touch = Option.match(Option.fromNullishOr(model.touch), {
		onNone: () => [],
		onSome: (t) => [
			[
				t,
				greatest([
					ref(table, "target", Tombstone.CREATED_AT),
					...Arr.map(model.lww, (g) =>
						caseWhen(dominated(g), fragment(["NULL"]), ref(table, "target", input.stampColumns(g)[0]))
					),
				]),
			] as const,
		],
	})
	const statement = renderInsert({
		model,
		columns,
		set: Object.fromEntries([
			[Tombstone.DELETED_AT, ref(table, "excluded", Tombstone.DELETED_AT)],
			[Tombstone.DELETED_EVENT, ref(table, "excluded", Tombstone.DELETED_EVENT)],
			...reset,
			...touch,
		]),
		where: Option.some(
			or([
				isNull(table, Tombstone.DELETED_AT),
				compare(table, tombstone, ">", ["target", Tombstone.DELETED_AT, Tombstone.DELETED_EVENT]),
			])
		),
		returning: { one: fragment(["1"]) },
	})
	return {
		table: model.name,
		kind: "delete",
		text: `WITH d AS (${statement.sql}) SELECT count(*)::int AS touched, 0 AS missed FROM d`,
		params: statement.params,
		rows,
	}
}

// The root's statements find these renderers through `QbLoaded.ts`, which imports no effect-qb.
register({ supports, tombstonedUpsert, tombstonedDelete })
