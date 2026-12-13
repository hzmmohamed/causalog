/**
 * The PostGraphile layer of a declared projector (projector runtime plan
 * P0.2; apart from the declaration in T37).
 *
 * The declaration model (`Declaration.ts`) knows nothing of PostGraphile: a
 * table, view or column has a plain `comment`. This layer holds the smart
 * tags per declared relation (a {@link Layer}), and renders them into the
 * comments the catalog diff writes: {@link annotate} turns a declaration, as
 * stored (`Tombstone.physical`), into one whose comments carry the tags,
 * `@omit create,update,delete\n@foreignKey (a) references s.t (b)|@fieldName x\n<comment>`
 * for a table or view, `@omit\n<comment>` for an omitted column. A projector
 * declared without the layer gets plain comments.
 *
 * What the layer adds beyond the author's tags:
 *
 * - every LWW group's stamp columns (`<g>_at`, `<g>_event`) are `@omit`;
 * - a tombstoned table's stored table (`Tombstone.ts`) is `@omit`, and its
 *   row view takes the table's tags, `@primaryKey` and `@unique` from its
 *   keys, and `@notNull` on the columns the table declares `NOT NULL`;
 * - the `@foreignKey` targets become the table's `dependsOn` (the emitter
 *   writes parents first), and `UNKNOWN_FK_TARGET` checks them ({@link lint}).
 *
 * `@foreignKey` is table-level in PostGraphile, so it is only rendered on
 * tables and views.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Effect, HashSet, Option, pipe } from "effect"
import * as Arr from "effect/Array"

import type { DdlText } from "../Ddl.js"
import { commentLiteral } from "../Ddl.js"
import * as Declaration from "../Declaration.js"
import type {
	ColumnModel,
	ColumnSpec,
	DeclarationItem,
	ProjectorDeclaration,
	TableModel,
	ViewModel,
} from "../Declaration.js"
import type { Diagnostic, LintOptions } from "../Lint.js"
import * as Tombstone from "../Tombstone.js"

const filterSome = <A, B>(
	items: Iterable<A>,
	f: (a: A) => Option.Option<B>
): Array<B> => Arr.getSomes(Arr.map(Arr.fromIterable(items), f))

// ============================================================================
// Tags
// ============================================================================

/** A PostGraphile `@foreignKey` smart tag: `references` is `schema.table (cols)`. */
export interface ForeignKeyTag {
	readonly columns: ReadonlyArray<string>
	readonly references: string
	readonly fieldName?: string
	readonly foreignFieldName?: string
}

/** `true` renders `@omit`; a list renders `@omit create,update,delete`. */
export type OmitTag = true | ReadonlyArray<string>

/** A table's or view's smart tags. */
export interface SmartTagSpec {
	readonly omit?: OmitTag
	readonly primaryKey?: ReadonlyArray<string>
	readonly unique?: ReadonlyArray<ReadonlyArray<string>>
	readonly foreignKey?: ReadonlyArray<ForeignKeyTag>
	readonly name?: string
}

/** A column's smart tags. */
export interface ColumnTags {
	readonly omit?: OmitTag
	/** PostGraphile `@name`. */
	readonly rename?: string
}

/** One relation's tags: its own and its columns'. */
export interface RelationTags {
	readonly tags?: SmartTagSpec
	readonly columns?: Readonly<Record<string, ColumnTags>>
}

/** The PostGraphile layer of a projector: the tags of each declared relation, by name. */
export type Layer = Readonly<Record<string, RelationTags>>

export const empty: Layer = {}

// ============================================================================
// What the author writes: the declaration's options with the tags beside them
// ============================================================================

/** A column's comment, or its comment and tags. */
export type TaggedColumnSpec = string | (ColumnSpec & ColumnTags)

export type TableOptions = Omit<Declaration.TableOptions, "columns"> & {
	readonly tags?: SmartTagSpec
	readonly columns?: Readonly<Record<string, TaggedColumnSpec>>
}

export type ViewOptions = Omit<Declaration.ViewOptions, "columns"> & {
	readonly tags?: SmartTagSpec
	readonly columns?: Readonly<Record<string, TaggedColumnSpec>>
}

/** A declaration item whose table or view options may carry tags. */
export type Item =
	| Exclude<DeclarationItem, { readonly _tag: "Table" | "View" }>
	| {
			readonly _tag: "Table"
			readonly name: string
			readonly ddl: DdlText
			readonly options: TableOptions
	  }
	| {
			readonly _tag: "View"
			readonly name: string
			readonly ddl: DdlText
			readonly options: ViewOptions
	  }

export const table = (name: string, ddl: DdlText, options: TableOptions = {}): Item => ({
	_tag: "Table",
	name,
	ddl,
	options,
})

export const view = (name: string, ddl: DdlText, options: ViewOptions = {}): Item => ({
	_tag: "View",
	name,
	ddl,
	options,
})

/** The table a `@foreignKey` references, unqualified (`network_model.projects (id)` → `projects`). */
const targetOf = (fk: ForeignKeyTag): Option.Option<string> =>
	pipe(
		Arr.head(fk.references.split("(")),
		Option.map((ref) => ref.trim()),
		Option.flatMap((ref) => Arr.last(ref.split(".")))
	)

const splitColumns = (
	columns: Readonly<Record<string, TaggedColumnSpec>> | undefined
): {
	readonly columns: Readonly<Record<string, string | ColumnSpec>>
	readonly tags: Readonly<Record<string, ColumnTags>>
} => {
	const entries = Object.entries(columns ?? {})
	return {
		columns: Object.fromEntries(
			Arr.map(entries, ([name, spec]): readonly [string, string | ColumnSpec] => {
				if (typeof spec === "string") return [name, spec]
				const { omit: _omit, rename: _rename, ...plain } = spec
				return [name, plain]
			})
		),
		tags: Object.fromEntries(
			filterSome(entries, ([name, spec]) => {
				if (typeof spec === "string") return Option.none()
				const tags: ColumnTags = {
					...(spec.omit === undefined ? {} : { omit: spec.omit }),
					...(spec.rename === undefined ? {} : { rename: spec.rename }),
				}
				return Object.keys(tags).length === 0 ? Option.none() : Option.some([name, tags] as const)
			})
		),
	}
}

const relationTags = (
	tags: SmartTagSpec | undefined,
	columns: Readonly<Record<string, ColumnTags>>
): RelationTags => ({
	...(tags === undefined ? {} : { tags }),
	...(Object.keys(columns).length === 0 ? {} : { columns }),
})

/**
 * A table's options without its tags, and its tags. The `@foreignKey`
 * targets join the table's `dependsOn`.
 */
export const splitTable = (
	name: string,
	options: TableOptions
): { readonly options: Declaration.TableOptions; readonly tags: RelationTags } => {
	const { tags, columns: tagged, ...rest } = options
	const { columns, tags: columnTags } = splitColumns(tagged)
	const parents = Arr.filter(
		Arr.getSomes(Arr.map(tags?.foreignKey ?? [], targetOf)),
		(parent) => parent !== name
	)
	const dependsOn = Arr.dedupe([...(rest.dependsOn ?? []), ...parents])
	return {
		options: {
			...rest,
			...(tagged === undefined ? {} : { columns }),
			...(dependsOn.length === 0 ? {} : { dependsOn }),
		},
		tags: relationTags(tags, columnTags),
	}
}

/** A view's options without its tags, and its tags. */
export const splitView = (
	options: ViewOptions
): { readonly options: Declaration.ViewOptions; readonly tags: RelationTags } => {
	const { tags, columns: tagged, ...rest } = options
	const { columns, tags: columnTags } = splitColumns(tagged)
	return {
		options: { ...rest, ...(tagged === undefined ? {} : { columns }) },
		tags: relationTags(tags, columnTags),
	}
}

/** The declaration items without tags, and the layer their tags make. */
export const split = (
	items: ReadonlyArray<Item>
): { readonly items: ReadonlyArray<DeclarationItem>; readonly layer: Layer } => {
	const parts = Arr.map(
		items,
		(item): { readonly item: DeclarationItem; readonly tags: Option.Option<RelationTags> } => {
			switch (item._tag) {
				case "Table": {
					const { options, tags } = splitTable(item.name, item.options)
					return {
						item: Declaration.table(item.name, item.ddl, options),
						tags: Option.some(tags),
					}
				}
				case "View": {
					const { options, tags } = splitView(item.options)
					return { item: Declaration.view(item.name, item.ddl, options), tags: Option.some(tags) }
				}
				default:
					return { item, tags: Option.none() }
			}
		}
	)
	return {
		items: Arr.map(parts, (p) => p.item),
		layer: Object.fromEntries(
			filterSome(parts, (p) =>
				Option.flatMap(p.tags, (tags) =>
					p.item._tag === "Table" || p.item._tag === "View"
						? Option.some([p.item.name, tags] as const)
						: Option.none()
				)
			)
		),
	}
}

/** `Declaration.declare` over items with tags: the declaration, and its layer. */
export const declare = (
	items: ReadonlyArray<Item>
): Effect.Effect<{ readonly declaration: ProjectorDeclaration; readonly layer: Layer }> => {
	const parts = split(items)
	return Effect.map(Declaration.declare(parts.items), (declaration) => ({
		declaration,
		layer: parts.layer,
	}))
}

// ============================================================================
// Rendering
// ============================================================================

const omitLine = (omit: OmitTag): string => (omit === true ? "@omit" : `@omit ${omit.join(",")}`)

/**
 * Key column lists as `a,b`: PostGraphile v5 splits `@primaryKey` / `@unique`
 * on "," without trimming.
 */
const keyList = (columns: ReadonlyArray<string>) => columns.join(",")

export const foreignKeyLine = (fk: ForeignKeyTag): string =>
	[
		`@foreignKey (${fk.columns.join(", ")}) references ${fk.references}`,
		...(fk.fieldName === undefined ? [] : [`@fieldName ${fk.fieldName}`]),
		...(fk.foreignFieldName === undefined ? [] : [`@foreignFieldName ${fk.foreignFieldName}`]),
	].join("|")

const tagLines = (tags: SmartTagSpec): ReadonlyArray<string> => [
	...(tags.omit === undefined ? [] : [omitLine(tags.omit)]),
	...(tags.primaryKey === undefined ? [] : [`@primaryKey ${keyList(tags.primaryKey)}`]),
	...Arr.map(tags.unique ?? [], (u) => `@unique ${keyList(u)}`),
	...Arr.map(tags.foreignKey ?? [], foreignKeyLine),
	...(tags.name === undefined ? [] : [`@name ${tags.name}`]),
]

/** The comment text of a table or view: its tags, then its comment. Empty when it has neither. */
export const render = (tags: SmartTagSpec, comment: string | undefined): string =>
	[...tagLines(tags), ...(comment === undefined ? [] : [comment])].join("\n")

/** The comment text of a column, when it has one. */
export const renderColumn = (
	column: ColumnTags & { readonly comment?: string; readonly notNull?: boolean }
): Option.Option<string> => {
	const lines = [
		...(column.omit === undefined ? [] : [omitLine(column.omit)]),
		...(column.rename === undefined ? [] : [`@name ${column.rename}`]),
		...(column.notNull === true ? ["@notNull"] : []),
		...(column.comment === undefined ? [] : [column.comment]),
	]
	return lines.length === 0 ? Option.none() : Option.some(lines.join("\n"))
}

// ============================================================================
// annotate: the declaration with the tags in its comments
// ============================================================================

const commentField = (text: string): { readonly comment?: string } =>
	text === "" ? {} : { comment: text }

/**
 * Whether `column` is a stamp column of one of `table`'s named LWW groups
 * (`<g>_at`, `<g>_event`): PostGraphile omits them.
 */
const isStamp = (table: Pick<TableModel, "lww" | "stamps">, column: string): boolean =>
	Arr.some(table.lww, (g) => {
		const stamp = table.stamps[g]
		return (
			stamp !== undefined &&
			stamp.at === `${g}_at` &&
			stamp.event === `${g}_event` &&
			(column === stamp.at || column === stamp.event)
		)
	})

const columnTagsOf = (
	layer: Layer,
	relation: string,
	table: Pick<TableModel, "lww" | "stamps"> | undefined,
	column: string
): ColumnTags => {
	const own = layer[relation]?.columns?.[column] ?? {}
	return table !== undefined && isStamp(table, column) ? { ...own, omit: true } : own
}

const annotateColumn = <C extends { readonly name: string; readonly comment?: string }>(
	column: C,
	tags: ColumnTags,
	notNull: boolean
): C => {
	const { comment: _comment, ...rest } = column
	return {
		...rest,
		...Option.match(renderColumn({ ...tags, notNull, ...commentOf(column) }), {
			onNone: () => ({}),
			onSome: (comment) => ({ comment }),
		}),
	} as C
}

const commentOf = (c: { readonly comment?: string }): { readonly comment?: string } =>
	c.comment === undefined ? {} : { comment: c.comment }

/** The comment of a table as PostGraphile reads it (a plain table, not a stored one). */
export const tableComment = (layer: Layer, table: TableModel): string =>
	render(layer[table.name]?.tags ?? {}, table.comment)

/** The comment of one of a plain table's columns as PostGraphile reads it. */
export const columnComment = (
	layer: Layer,
	table: TableModel,
	column: ColumnModel
): Option.Option<string> =>
	renderColumn({ ...columnTagsOf(layer, table.name, table, column.name), ...commentOf(column) })

const annotateTable = (layer: Layer, table: TableModel, stored: boolean): TableModel => {
	const { comment: _comment, ...rest } = table
	return stored
		? { ...rest, ...commentField(render({ omit: true }, table.comment)) }
		: {
				...rest,
				...commentField(tableComment(layer, table)),
				columns: Arr.map(table.columns, (c) =>
					annotateColumn(c, columnTagsOf(layer, table.name, table, c.name), false)
				),
			}
}

/**
 * A row view: the table's tags, `@primaryKey` and `@unique` from its keys
 * unless tagged, and per column its tags and `@notNull` where the table
 * declares `NOT NULL`.
 */
const annotateRowView = (
	layer: Layer,
	view: ViewModel,
	stored: TableModel,
	columns: ReadonlyArray<string>
): ViewModel => {
	const own = layer[view.name]?.tags ?? {}
	const tags: SmartTagSpec = {
		...own,
		...(own.primaryKey === undefined && stored.primaryKey.length > 0
			? { primaryKey: stored.primaryKey }
			: {}),
		...(own.unique === undefined && stored.uniques.length > 0 ? { unique: stored.uniques } : {}),
	}
	const { comment: _comment, ...rest } = view
	return {
		...rest,
		...commentField(render(tags, view.comment)),
		columns: filterSome(columns, (name) => {
			const declared = Arr.findFirst(view.columns, (c) => c.name === name)
			const notNull = Option.exists(declared, (c) => c.notNull === true)
			const text = renderColumn({
				...columnTagsOf(layer, view.name, stored, name),
				notNull,
				...Option.match(declared, { onNone: () => ({}), onSome: commentOf }),
			})
			return Option.isNone(text) && Option.isNone(declared)
				? Option.none()
				: Option.some({
						name,
						...(notNull ? { notNull } : {}),
						...Option.match(text, { onNone: () => ({}), onSome: (comment) => ({ comment }) }),
					})
		}),
	}
}

const annotateView = (layer: Layer, view: ViewModel): ViewModel => {
	const { comment: _comment, ...rest } = view
	return {
		...rest,
		...commentField(render(layer[view.name]?.tags ?? {}, view.comment)),
		columns: Arr.map(view.columns, (c) =>
			annotateColumn(c, columnTagsOf(layer, view.name, undefined, c.name), c.notNull === true)
		),
	}
}

/**
 * The declaration with the layer's tags rendered into its comments. Takes
 * the declaration as stored (`Tombstone.physical`): a stored table is
 * `@omit`, its row view carries the table's tags. Apply it once.
 */
export const annotate = (layer: Layer, declaration: ProjectorDeclaration): ProjectorDeclaration => {
	const rowViews = filterSome(declaration.views, (view) =>
		Option.flatMap(Tombstone.rowViewColumns(view, declaration.tables), (columns) =>
			Option.map(
				Arr.findFirst(declaration.tables, (t) => t.name === Tombstone.storedName(view.name)),
				(stored) => ({ view, stored, columns })
			)
		)
	)
	const storedNames = HashSet.fromIterable(Arr.map(rowViews, (r) => r.stored.name))
	return {
		...declaration,
		tables: Arr.map(declaration.tables, (t) =>
			annotateTable(layer, t, HashSet.has(storedNames, t.name))
		),
		views: Arr.map(declaration.views, (v) =>
			Option.match(
				Arr.findFirst(rowViews, (r) => r.view === v),
				{
					onNone: () => annotateView(layer, v),
					onSome: (r) => annotateRowView(layer, v, r.stored, r.columns),
				}
			)
		),
	}
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`

/**
 * The `COMMENT ON` statements for a table or view of an annotated
 * declaration in `schema`: the relation's comment (always, so a dropped
 * comment is cleared) and each column that has one.
 */
export const statements = (
	schema: string,
	model:
		| { readonly kind: "table"; readonly table: TableModel }
		| { readonly kind: "view"; readonly view: ViewModel }
): ReadonlyArray<string> => {
	const relation = model.kind === "table" ? model.table : model.view
	const qualified = `${quoteIdent(schema)}.${quoteIdent(relation.name)}`
	const objectKind =
		model.kind === "table" ? "TABLE" : model.view.materialized ? "MATERIALIZED VIEW" : "VIEW"
	const columns: ReadonlyArray<{ readonly name: string; readonly comment?: string }> =
		model.kind === "table" ? model.table.columns : model.view.columns
	return [
		`COMMENT ON ${objectKind} ${qualified} IS ${relation.comment === undefined ? "NULL" : commentLiteral(relation.comment)}`,
		...filterSome(columns, (column) =>
			Option.map(
				Option.fromNullishOr(column.comment),
				(body) =>
					`COMMENT ON COLUMN ${qualified}.${quoteIdent(column.name)} IS ${commentLiteral(body)}`
			)
		),
	]
}

// ============================================================================
// lint: UNKNOWN_FK_TARGET
// ============================================================================

const FK_REFERENCE = /^\s*(?:([A-Za-z_][\w$]*)\.)?([A-Za-z_][\w$]*)\s*\(([^)]*)\)\s*$/

const diagnostic = (declaration: string, detail: string): Diagnostic => ({
	kind: "UNKNOWN_FK_TARGET",
	detail,
	declaration,
})

/**
 * `UNKNOWN_FK_TARGET`: a `@foreignKey` into the projector's schema must
 * target a declared relation, one into another schema a known external table
 * (`options.knownExternalTables`). Tables declared `unchecked` are skipped.
 */
export const lint = (
	layer: Layer,
	declaration: ProjectorDeclaration,
	options: LintOptions = {}
): ReadonlyArray<Diagnostic> => {
	const own = HashSet.fromIterable([
		...Arr.map(declaration.tables, (t) => t.name),
		...Arr.map(declaration.views, (v) => v.name),
	])
	const external = HashSet.fromIterable(options.knownExternalTables ?? [])
	const check = (relation: string): ReadonlyArray<Diagnostic> =>
		filterSome(layer[relation]?.tags?.foreignKey ?? [], (fk) =>
			Option.match(Option.fromNullishOr(FK_REFERENCE.exec(fk.references)), {
				onNone: () =>
					Option.some(
						diagnostic(
							relation,
							`cannot read "${fk.references}" (expected "schema.table (columns)")`
						)
					),
				onSome: ([, schema, target]) => {
					const inOwnSchema = schema === undefined || schema === options.schema
					const known = inOwnSchema
						? HashSet.has(own, target ?? "")
						: HashSet.has(external, `${schema}.${target}`)
					return known
						? Option.none()
						: Option.some(
								diagnostic(
									relation,
									inOwnSchema
										? `@foreignKey references ${target}, which this projector does not declare`
										: `@foreignKey references ${schema}.${target}, which is neither declared nor a known external table`
								)
							)
				},
			})
		)
	const checked = Arr.filter(declaration.tables, (t: TableModel) => !t.unchecked)
	return [
		...Arr.flatMap(checked, (t: TableModel) => check(t.name)),
		...Arr.flatMap(declaration.views, (v: ViewModel) => check(v.name)),
	]
}
