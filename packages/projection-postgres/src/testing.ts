/**
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { PgClient } from "@effect/sql-pg"
import { Config, Effect, Layer, Random, Redacted } from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"
import type { Context, Scope } from "effect"
import * as Runtime from "./Runtime.js"
import type { BuiltRuntimeProjector, RuntimeSpec } from "./Runtime.js"
import type { SealedEventRegistry } from "causalog/store"
import type { SequencedPrunableServices } from "causalog/internal"
import { Memory } from "causalog/memory"
import { SqlText } from "@causalog/projection/internal"

/** Whether the SQL integration tests run: `GES_PG_URL` names their Postgres. Read when called, never at import. */
export const enabled = (): boolean => (globalThis.process?.env?.["GES_PG_URL"] ?? "") !== ""

/** The prefix of every schema the harness creates, and the only kind it drops. */
export const SCHEMA_PREFIX = "zz_projtest_"

/**
 * The Postgres at `url`, for the harness: a host that has its own database
 * (the Alchemy test, a server's `postgres` database) passes its URL.
 */
export const layerFor = (
	url: string | Redacted.Redacted<string>
): Layer.Layer<SqlClient.SqlClient | PgClient.PgClient, unknown> =>
	PgClient.layer({ url: Redacted.isRedacted(url) ? url : Redacted.make(url), maxConnections: 8 })

/** The Postgres the integration tests use: {@link layerFor} of `GES_PG_URL`, read when built (fails to build without it). */
export const layer: Layer.Layer<SqlClient.SqlClient | PgClient.PgClient, unknown> = Layer.unwrap(
	Effect.gen(function* () {
		return layerFor(yield* Config.Redacted("GES_PG_URL"))
	})
)

const assertScratch = (schema: string) =>
	schema.startsWith(SCHEMA_PREFIX) && /^[a-z0-9_]+$/.test(schema)
		? Effect.void
		: Effect.die(new Error(`refusing to touch schema ${schema}: not a harness schema`))

/** A fresh schema name: `zz_projtest_<id>_<random>`, at most 63 characters. */
export const scratchName = (id: string): Effect.Effect<string> =>
	Effect.map(Random.nextIntBetween(0, 36 ** 6, { halfOpen: true }), (n) => {
		const slug = id
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "_")
			.slice(0, 32)
		return `${SCHEMA_PREFIX}${slug}_${n.toString(36).padStart(6, "0")}`
	})

/** Creates a scratch schema, runs `body` with its name, and drops it afterwards (also on failure). */
export const withScratchSchema = <A, E, R>(
	id: string,
	body: (schema: string) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.acquireUseRelease(
			Effect.flatMap(scratchName(id), (schema) =>
				assertScratch(schema).pipe(
					Effect.andThen(sql.unsafe(`CREATE SCHEMA ${SqlText.quoteIdent(schema)}`)),
					Effect.as(schema)
				)
			),
			body,
			(schema) =>
				assertScratch(schema).pipe(
					Effect.andThen(sql.unsafe(`DROP SCHEMA IF EXISTS ${SqlText.quoteIdent(schema)} CASCADE`)),
					Effect.orDie
				)
		)
	)

// ============================================================================
// Reading tables
// ============================================================================

export type JsonRow = Readonly<Record<string, unknown>>

/**
 * A table's rows as JSON (`to_jsonb`), ordered by `orderBy` (default: every
 * column): timestamps as Postgres prints them, PostGIS values as hex EWKB
 * (select `ST_AsEWKT` yourself for text), so rows compare with `toEqual`.
 */
export const rows = (
	schema: string,
	table: string,
	options: { readonly orderBy?: ReadonlyArray<string> } = {}
): Effect.Effect<ReadonlyArray<JsonRow>, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{
				row: JsonRow
			}>(
				`SELECT to_jsonb(t) AS row FROM ${SqlText.quoteIdent(schema)}.${SqlText.quoteIdent(table)} AS t ORDER BY ${options.orderBy === undefined ? "to_jsonb(t)::text" : Arr.map(options.orderBy, (c) => `t.${SqlText.quoteIdent(c)}`).join(", ")}`
			)
			.withoutTransform.pipe(Effect.map((rs) => Arr.map(rs, (r) => r.row)))
	)

export interface TableDiff {
	readonly table: string
	readonly onlyInA: number
	readonly onlyInB: number
	/** Up to 20 rows of each side that the other lacks. */
	readonly samplesA: ReadonlyArray<JsonRow>
	readonly samplesB: ReadonlyArray<JsonRow>
}

/**
 * `EXCEPT ALL` both ways, per table, between two schemas: counts and the first
 * 20 differing rows of each side. Every column is compared as text: each
 * scratch schema has its own copy of a projector's enums, and `EXCEPT` cannot
 * unify two enum types of one name. `ignore` leaves columns out; `round`
 * rounds a numeric column to so many digits (then compares the text).
 */
export const diffSchemas = (
	a: string,
	b: string,
	tables: ReadonlyArray<string>,
	options: {
		readonly ignore?: ReadonlyArray<string>
		readonly round?: Readonly<Record<string, number>>
	} = {}
): Effect.Effect<ReadonlyArray<TableDiff>, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.forEach(tables, (table) =>
			Effect.gen(function* () {
				const columns = yield* sql<{ name: string }>`
					SELECT a.attname AS name FROM pg_attribute a
					WHERE a.attrelid = to_regclass(format('%I.%I', ${a}::text, ${table}::text))
					  AND a.attnum > 0 AND NOT a.attisdropped
					ORDER BY a.attnum
				`.withoutTransform
				const kept = Arr.filter(
					Arr.map(columns, (c) => c.name),
					(c) => !Arr.contains(options.ignore ?? [], c)
				)
				const list = Arr.map(kept, (c) =>
					options.round?.[c] === undefined
						? `${SqlText.quoteIdent(c)}::text AS ${SqlText.quoteIdent(c)}`
						: `round(${SqlText.quoteIdent(c)}::numeric, ${options.round[c]})::text AS ${SqlText.quoteIdent(c)}`
				).join(", ")
				const side = (x: string, y: string) =>
					`SELECT ${list} FROM ${SqlText.quoteIdent(x)}.${SqlText.quoteIdent(table)} EXCEPT ALL SELECT ${list} FROM ${SqlText.quoteIdent(y)}.${SqlText.quoteIdent(table)}`
				const count = (x: string, y: string) =>
					sql
						.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM (${side(x, y)}) AS d`)
						.withoutTransform.pipe(Effect.map((rs) => rs[0]?.n ?? 0))
				const samples = (x: string, y: string) =>
					sql
						.unsafe<{
							row: JsonRow
						}>(
							`SELECT to_jsonb(d) AS row FROM (${side(x, y)}) AS d ORDER BY to_jsonb(d)::text LIMIT 20`
						)
						.withoutTransform.pipe(Effect.map((rs) => Arr.map(rs, (r) => r.row)))
				return {
					table,
					onlyInA: yield* count(a, b),
					onlyInB: yield* count(b, a),
					samplesA: yield* samples(a, b),
					samplesB: yield* samples(b, a),
				}
			})
		)
	)

// ============================================================================
// Running a projector
// ============================================================================

/** The services a projector reads from a store: the core, its views, `Sequenced` and `Prunable` (no sync port). */
export type StoreContext = SequencedPrunableServices

export interface Harness {
	readonly schema: string
	readonly projector: BuiltRuntimeProjector
	/** Runs an effect against the test's in-memory store (`EventStore`, its reader and writer). */
	readonly withStore: <A, E, R>(
		effect: Effect.Effect<A, E, R>
	) => Effect.Effect<A, E, Exclude<R, StoreContext>>
	/** Runs the projector until it has caught up with the store; returns the checkpoint. */
	readonly run: Effect.Effect<
		number,
		Effect.Error<BuiltRuntimeProjector["runUntilCaughtUp"]>,
		SqlClient.SqlClient
	>
	readonly rows: (
		table: string,
		options?: { readonly orderBy?: ReadonlyArray<string> }
	) => Effect.Effect<ReadonlyArray<JsonRow>, SqlError.SqlError, SqlClient.SqlClient>
	readonly checkpoint: Effect.Effect<number, SqlError.SqlError, SqlClient.SqlClient>
}

/** A fresh in-memory store for `registry`, built in the current scope. */
export const memoryStore = (
	registry: SealedEventRegistry
): Effect.Effect<Context.Context<StoreContext>, never, Scope.Scope> =>
	Layer.build(Memory.layer(registry))

/**
 * Builds the projector of `spec` in a scratch schema with a fresh in-memory
 * store, runs `body` with the harness, and drops the schema afterwards.
 */
export const withProjector = <A, E, R>(
	spec: Omit<RuntimeSpec, "schema">,
	body: (harness: Harness) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError.SqlError, Exclude<R, Scope.Scope> | SqlClient.SqlClient> =>
	Effect.scoped(Effect.flatMap(memoryStore(spec.registry), (store) => withStore(spec, store, body)))

/** {@link withProjector} over a given store, so several projectors (schemas) can share one. */
export const withStore = <A, E, R>(
	spec: Omit<RuntimeSpec, "schema">,
	store: Context.Context<StoreContext>,
	body: (harness: Harness) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
	withScratchSchema(spec.id, (schema) => {
		const projector = Runtime.make({ ...spec, schema })
		return body({
			schema,
			projector,
			withStore: (effect) => Effect.provide(effect, store),
			run: Effect.provide(projector.runUntilCaughtUp, store),
			rows: (table, options) => rows(schema, table, options),
			checkpoint: projector.getCheckpoint,
		})
	})

/**
 * {@link withStore} for a built projector (`Projector.for(…)…build()`): the
 * same projector rebound to a scratch schema. Its smart tags still name its
 * home schema (lint keeps `spec.lint.schema`).
 */
export const withBuilt = <A, E, R>(
	projector: BuiltRuntimeProjector,
	store: Context.Context<StoreContext>,
	body: (harness: Harness) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
	withStore(
		{
			...projector.spec,
			lint: { ...projector.spec.lint, schema: projector.spec.lint?.schema ?? projector.schema },
		},
		store,
		body
	)
