/**
 * A declared projector read as a query: {@link query} turns the tables a projector's handlers write into a query that
 * `Queries.run` answers, at the projector's checkpoint, once `Warm.layer` keeps the projector.
 *
 * @module
 */
import { Pipeable, Schema as S } from "effect"
import type { Effect } from "effect"
import type * as SqlClient from "effect/sql/SqlClient"
import { Materialize, Model } from "causalog"
import type { Fold, Query, Registry } from "causalog"
import type { BuiltRuntimeProjector } from "./Runtime.js"

/** Where a declared query keeps its projector and read function, for `Warm.layer` (not enumerable, not hashed). */
const DECLARED = Symbol.for("@causalog/projection-postgres/Projector.query")

/** What `Warm.layer` needs of a declared query: the projector to keep, and the read to answer with. */
interface DeclaredRead {
	readonly projector: BuiltRuntimeProjector
	readonly read: (params: unknown) => Effect.Effect<unknown, unknown, SqlClient.SqlClient>
}

/**
 * A declared query's parameters as {@link query} takes them: plain fields, or a schema.
 *
 * @since 0.1.0
 * @public
 */
export type Params = S.Struct.Fields | S.Top

/**
 * The parameters' type of `P`.
 *
 * @since 0.1.0
 * @public
 */
export type ParamsType<P extends Params> = P extends S.Top
	? P["Type"]
	: P extends S.Struct.Fields
		? S.Struct<P>["Type"]
		: never

/**
 * A query read from a declared projector's tables: a core `Query` whose `declared` names the projector.
 *
 * @since 0.1.0
 * @public
 */
export type DeclaredQuery<Name extends string, P, A> = Query<Name, P, A, Registry.Any> & {
	readonly declared: { readonly projector: string; readonly declaration: unknown }
}

/**
 * Options of {@link query}.
 *
 * @since 0.1.0
 * @public
 */
export interface QueryOptions<P extends Params, A, E> {
	/** The parameters: plain fields (`{ book: Id("BookAdded") }`), or a schema. */
	readonly params: P
	/**
	 * Reads the answer from the projector's tables, with the warm layer's connection. It runs in one read-only
	 * transaction with the read of the checkpoint, so the answer is the tables' as of that checkpoint. A SQL failure
	 * is the run's `StorageFailure`; another failure is a defect.
	 */
	readonly read: (params: ParamsType<P>) => Effect.Effect<A, E, SqlClient.SqlClient>
	/** One sentence on what it answers (the OpenAPI operation's and MCP tool's description). */
	readonly description?: string
	/** The answer's schema: the Api encodes the answer with it. Absent, the answer travels as it is. */
	readonly answer?: S.Top
	/**
	 * When the projector runs: `Materialize.alwaysWarm()` (the default) for as long as the layer does,
	 * `Materialize.warmOnActivity({ idle })` from the query's first read until `idle` passes with none. Its
	 * `freshness` is the query's requirement in `Warm.health`.
	 */
	readonly materialize?: Materialize.AlwaysWarm | Materialize.WarmOnActivity
}

/** The declaration as plain data: what the fingerprint hashes. */
const plain = (value: unknown): unknown => {
	try {
		return JSON.parse(JSON.stringify(value)) as unknown
	} catch {
		return String(value)
	}
}

/** A declared query has no fold: only the warm layer answers it. */
const unfoldable = (name: string): Fold<never, never> => ({
	_tag: "Fold",
	kind: "list",
	run: () => {
		throw new Error(`query "${name}" is read from a declared projector's tables: only Warm.layer answers it`)
	},
})

/**
 * A query read from a declared projector's tables. `Queries.run` answers it by `read`, run against the projector's
 * tables, and the answer's frontier is the projector's checkpoint: the position up to which its tables include
 * every event, which may be behind the store's head. A read-your-writes token (`{ after }`) past the checkpoint
 * fails with `PositionAhead` rather than being answered behind it.
 *
 * The query is answered only under `Warm.layer` of a model that holds it: the layer keeps the projector (by its own
 * id, in its own schema, one run for every query over it) as `materialize` says, and reports the query's freshness in
 * `Warm.health`. Elsewhere `Queries.run` refuses it with `QueryUnserved`. It takes no `upTo` and no `explain`, and
 * `Queries.watch` does not take it.
 *
 * Its fingerprint (`Deployment.queryFingerprint`) covers its name, its parameters and the projector's declaration
 * (its schema, tables, events and version), so a changed table is a changed query; the read function is a function,
 * and is not part of it.
 *
 * **Example** (The open loans of a book, from a projector's table)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { SqlClient } from "effect/sql"
 * import { Model, Queries } from "causalog"
 * import { Ddl, Freshness, Intent } from "@causalog/projection"
 * import { Builder, Projector } from "@causalog/projection-postgres"
 * import { Id, library } from "./library.js"
 *
 * const loans = Builder.Projector.for(library)
 *   .withId("open_loans")
 *   .withName("Open loans")
 *   .withSchema("lending")
 *   .freshness(Freshness.NEAR)
 *   .table("open_loans", Ddl.ddl`CREATE TABLE open_loans (id TEXT PRIMARY KEY, book_id TEXT NOT NULL)`, { lww: ["row"] })
 *   .events(["BookLoaned", "BookReturned"])
 *   .on("BookLoaned", (e) =>
 *     Effect.succeed([Intent.upsert("open_loans", { id: e.id }, { book_id: e.backlinks.book }, Intent.stamp(e), { insert: {} })])
 *   )
 *   .on("BookReturned", (e) => Effect.succeed([Intent.del("open_loans", { id: e.backlinks.loan }, Intent.stamp(e))]))
 *   .build()
 *
 * export const OpenLoansOf = Projector.query(loans, "OpenLoansOf", {
 *   description: "The open loans of a book.",
 *   params: { book: Id("BookAdded") },
 *   read: ({ book }) =>
 *     Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ readonly id: string }>`SELECT id FROM lending.open_loans WHERE book_id = ${book}`)
 * })
 * export const Lending = Model.make("Lending", { events: library, commands: [], queries: [OpenLoansOf] })
 *
 * // Under `Warm.layer(Lending, { schema: "lending" })`: the rows at the projector's checkpoint, and that checkpoint.
 * export const program = (book: typeof OpenLoansOf.params.Type["book"]) => Queries.run(OpenLoansOf, { book })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const query = <const Name extends string, P extends Params, A, E>(
	projector: BuiltRuntimeProjector,
	name: Name,
	options: QueryOptions<P, A, E>
): DeclaredQuery<Name, ParamsType<P>, A> => {
	const registry = projector.spec.registry
	const tags = [...projector.eventTags]
	if (tags.length === 0) throw new Error(`Projector.query "${name}": projector "${projector.id}" reads no events`)
	const { Filter } = Model.kit(registry)
	const sources = () => Filter.tag(...(tags as unknown as ReadonlyArray<never>))
	const declaration = plain({
		schema: projector.schema,
		version: projector.version,
		events: [...tags].sort(),
		items: projector.declarationItems,
	})
	const made = Object.assign(Object.create(Pipeable.Prototype) as Pipeable.Pipeable, {
		_tag: "Query" as const,
		name,
		description: options.description ?? `Read from the tables of the projector "${projector.name}".`,
		registry,
		params: S.isSchema(options.params) ? options.params : S.Struct(options.params as S.Struct.Fields),
		sources,
		fold: unfoldable(name),
		...(options.answer === undefined ? {} : { answer: options.answer }),
		materialize: options.materialize ?? Materialize.alwaysWarm(),
		declared: { projector: projector.id, declaration },
	})
	const read: DeclaredRead = { projector, read: options.read as DeclaredRead["read"] }
	Object.defineProperty(made, DECLARED, { value: read, enumerable: false })
	return made as unknown as DeclaredQuery<Name, ParamsType<P>, A>
}
