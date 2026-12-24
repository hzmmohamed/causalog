/**
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * The setup gate: a projector's setup runs only when what it declares
 * changed since it last ran against the schema. One gate for both kinds of
 * projector: the declared ones ({@link runSetup}) and the old builders
 * ({@link runBuilderSetup}). The gate takes the setup lock
 * ({@link lockForSetup}), compares the recorded hash, runs the setup and
 * records it, under one version string.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Clock, Data, Duration, Effect, Option } from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"

import { hashDdl } from "../../causalog/src/internal/DdlHash.js"
import * as Catalog from "./Catalog.js"
import { checkpointTableDdl } from "./Checkpoint.js"
import { transactionLock } from "./ProjectionLocks.js"
import type { ProjectorDeclaration } from "./Declaration.js"
import * as Diff from "./Diff.js"
import type { DdlPlan, DeclarationDriftError, Step } from "./Diff.js"
import { quoteIdent } from "../../projection/src/SqlText.js"
import { appliedLogName } from "./statements/Delta.js"
import type { FreshnessRecord } from "../../projection/src/Freshness.js"
import type { DdlParseError } from "../../projection/src/Ast.js"
import type * as SmartTags from "./postgraphile/SmartTags.js"
import * as Tombstone from "./Tombstone.js"

/**
 * The gate's version string, the first part of every setup hash. Bump it to
 * re-run every projector's setup once, e.g. when the gate itself changes
 * what it creates.
 */
const SETUP_VERSION = "projector-setup/v3"

/**
 * The version strings the hashes were taken under before there was one gate:
 * an old builder's under the first, a declared projector's under the second.
 * A row recorded under one of them, whose hash is this code's setup taken
 * under it, is current: no setup runs, and the row's hash is restamped under
 * {@link SETUP_VERSION}.
 */
const OLD_BUILDER_VERSION = "projector-setup/v1"
const OLD_DECLARED_VERSION = "projector-declared-setup/v2"

/**
 * Advisory-lock key shared by every projector's setup, in every process: at
 * most one setup runs DDL at a time, so two setups never take their locks in
 * opposite orders against each other.
 */
const SETUP_LOCK_KEY = "projector-setup"

/**
 * How long one DDL statement of a setup waits for a table lock before giving
 * up with 55P03 (lock_not_available). An `ALTER TABLE` waiting for ACCESS
 * EXCLUSIVE also queues every later reader of that table behind it, so the
 * wait is kept short and the whole setup is retried with backoff instead
 * (see retryTransient).
 */
const DEFAULT_LOCK_TIMEOUT = Duration.seconds(5)

/** What the last completed setup of a projector recorded. */
export interface SetupRecord {
	readonly hash: string
	/** The declared `.version(n)` it ran for; for the old builders, the replay generation (0 without one). */
	readonly version: number
	/**
	 * The declared model's hash ({@link modelHash}: the declaration's DDL text,
	 * the same in every bundle), when a declared projector recorded one; null
	 * for the old builders.
	 */
	readonly modelHash: string | null
	readonly appliedAt: string
	/** What the setup did (the declared projector's catalog plan), when it said. */
	readonly details: unknown
}

/**
 * The record of the last setup that completed for this projector, or None
 * when there is none (a fresh database, or its schema was dropped). Reads the
 * row as JSON, so a table from before the `version` and `details` columns
 * reads too. Takes no lock stronger than ACCESS SHARE on `projection_setup`.
 */
export const readSetupRecord = (schema: string, projectorId: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.gen(function* () {
			const [present] = yield* sql<{ present: boolean }>`
				SELECT to_regclass(format('%I.projection_setup', ${schema}::text)) IS NOT NULL AS present
			`
			if (present?.present !== true) return Option.none<SetupRecord>()
			const rows = yield* sql<{ row: Record<string, unknown> }>`
				SELECT to_jsonb(s) AS row FROM ${sql(schema)}.projection_setup s
				WHERE projection_id = ${projectorId}
			`.withoutTransform
			return Option.map(
				Option.fromNullishOr(rows[0]?.row),
				(row): SetupRecord => ({
					hash: String(row["setup_hash"] ?? ""),
					version: Number(row["version"] ?? 0),
					modelHash: typeof row["model_hash"] === "string" ? row["model_hash"] : null,
					appliedAt: String(row["applied_at"] ?? ""),
					details: row["details"] ?? null,
				})
			)
		})
	)

/**
 * Inside a setup transaction: waits for every other setup (process- and
 * instance-wide advisory lock), then caps each statement's wait for a table
 * lock (`lock_timeout`).
 */
export const lockForSetup = (lockTimeout: Duration.Input = DEFAULT_LOCK_TIMEOUT) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.gen(function* () {
			yield* transactionLock(SETUP_LOCK_KEY)
			// After the advisory lock: waiting for another setup is fine, waiting
			// on a table lock behind readers is not.
			const ms = Math.max(1, Math.round(Duration.toMillis(lockTimeout)))
			yield* sql.unsafe(`SET LOCAL lock_timeout = '${String(ms)}ms'`)
		})
	)

/** What a setup records beside its hash. */
interface RecordFields {
	/** Left as it was when not given. */
	readonly version?: number
	readonly modelHash?: string
	readonly details?: unknown
}

/**
 * Records a completed setup in `<schema>.projection_setup` (created, or given
 * its newer columns, on the way). `version` and `details` are left as they
 * were when not given (the old builders give no details).
 */
const recordSetup = (
	schema: string,
	projectorId: string,
	record: RecordFields & { readonly hash: string },
	/** `postgraphile`: the table is `@omit` (the default, as the old builders write it). */
	options: { readonly postgraphile?: boolean } = {}
) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.gen(function* () {
			yield* sql`
				CREATE TABLE IF NOT EXISTS ${sql(schema)}.projection_setup (
					projection_id TEXT PRIMARY KEY,
					setup_hash TEXT NOT NULL,
					applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
				)
			`
			const [columns] = yield* sql<{ n: number }>`
				SELECT count(*)::int AS n FROM pg_attribute
				WHERE attrelid = to_regclass(format('%I.projection_setup', ${schema}::text))
				  AND attname IN ('version', 'model_hash', 'details') AND NOT attisdropped
			`
			// Only when missing: ADD COLUMN IF NOT EXISTS takes ACCESS EXCLUSIVE anyway.
			if ((columns?.n ?? 0) < 3) {
				yield* sql`
					ALTER TABLE ${sql(schema)}.projection_setup
						ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 0,
						ADD COLUMN IF NOT EXISTS model_hash TEXT,
						ADD COLUMN IF NOT EXISTS details JSONB
				`
			}
			yield* options.postgraphile === false
				? sql`COMMENT ON TABLE ${sql(schema)}.projection_setup IS 'The setup DDL last applied per projector (hash, declared version, what it did), so unchanged setups are skipped at start'`
				: sql`COMMENT ON TABLE ${sql(schema)}.projection_setup IS E'@omit\nThe setup DDL last applied per projector (hash, declared version, what it did), so unchanged setups are skipped at start'`
			const version = record.version ?? null
			const details = record.details === undefined ? null : JSON.stringify(record.details)
			yield* sql`
				INSERT INTO ${sql(schema)}.projection_setup (projection_id, setup_hash, version, model_hash, details)
				VALUES (${projectorId}, ${record.hash}, COALESCE(${version}::int, 0), ${record.modelHash ?? null}, ${details}::jsonb)
				ON CONFLICT (projection_id) DO UPDATE
					SET setup_hash = EXCLUDED.setup_hash,
						applied_at = now(),
						version = COALESCE(${version}::int, projection_setup.version),
						model_hash = COALESCE(EXCLUDED.model_hash, projection_setup.model_hash),
						details = COALESCE(EXCLUDED.details, projection_setup.details)
			`
		})
	)

/** A setup's hash under the gate's version, and the hashes of the same setup under the old ones. */
export interface SetupHashes {
	readonly hash: string
	/** Recorded under an old version string: the setup is current, and the row is restamped with {@link hash}. */
	readonly accepted: ReadonlyArray<string>
}

/** Whether `recorded` is this setup's hash, under the gate's version or an old one. */
export const isCurrentHash = (hashes: SetupHashes, recorded: string): boolean =>
	recorded !== "" && (recorded === hashes.hash || hashes.accepted.includes(recorded))

/**
 * A row recorded under an old version string, restamped with the setup's
 * hash under the gate's: only the hash changes (not `applied_at`, the
 * version or the details), and only when the row still holds the old one.
 */
const restamp = (schema: string, projectorId: string, hashes: SetupHashes, recorded: string) =>
	recorded === hashes.hash
		? Effect.void
		: Effect.flatMap(SqlClient.SqlClient, (sql) =>
				Effect.andThen(
					sql`
						UPDATE ${sql(schema)}.projection_setup SET setup_hash = ${hashes.hash}
						WHERE projection_id = ${projectorId} AND setup_hash = ${recorded}
					`,
					Effect.logInfo(
						`Setup of ${schema}.${projectorId} recorded under an older gate version; restamped, no DDL run`
					)
				)
			)

/**
 * `SET LOCAL search_path` to `schema`, quoted (the declared projectors), or
 * as written (`asWritten`: the old builders, whose handlers set it the same
 * way, unquoted, so a name with capitals folds alike in both).
 */
const setSearchPath = (schema: string, options: { readonly asWritten?: boolean } = {}) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql`SET LOCAL search_path TO ${sql.literal(options.asWritten === true ? schema : quoteIdent(schema))}, public`.pipe(
			Effect.asVoid
		)
	)

/** What a setup that ran gives the gate: its result, and what to record. */
interface Applied<A> {
	readonly result: A
	readonly record: RecordFields
	/**
	 * False when work remains after the transaction (a concurrent index
	 * build): the row is recorded with an empty hash, and the caller stamps
	 * the hash once that work is done (so an interrupted build is redone).
	 */
	readonly complete: boolean
}

/**
 * The one setup gate.
 *
 * Setups are written as idempotent DDL, but idempotent is not lock-free:
 * `ADD COLUMN IF NOT EXISTS` takes ACCESS EXCLUSIVE on its table even when
 * the column exists. Run on every start against tables that a read API
 * queries and other projectors' restates read, that deadlocks. So:
 * - Common case, nothing changed: one catalog lookup and one read of
 *   `<schema>.projection_setup` (ACCESS SHARE). No DDL, no exclusive lock.
 *   A row recorded under an old version string is restamped.
 * - Changed (or first run): one transaction that takes the setup lock
 *   ({@link lockForSetup}), re-checks the record, creates the schema, sets
 *   `search_path` to it, runs `apply` and records the setup. A deadlock or
 *   lock timeout rolls it all back and fails transiently; the projector's
 *   retry runs it again with backoff.
 *
 * The record lives in the projector's own schema, so dropping the schema
 * (a rebuild) also forgets it and the next start runs the setup again.
 * None: the setup was current.
 */
const gate = <A, E, R>(options: {
	readonly schema: string
	readonly projectorId: string
	readonly hashes: SetupHashes
	readonly lockTimeout?: Duration.Input | undefined
	readonly postgraphile?: boolean
	/** `search_path` set to the schema as written, unquoted (the old builders, as their handlers set it). */
	readonly searchPathAsWritten?: boolean
	/** Runs in the gate's transaction, given the record it found (none on a first run). */
	readonly apply: (record: Option.Option<SetupRecord>) => Effect.Effect<Applied<A>, E, R>
}): Effect.Effect<Option.Option<A>, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const { schema, projectorId, hashes } = options
		const current = (record: Option.Option<SetupRecord>) =>
			Option.filter(record, (r) => isCurrentHash(hashes, r.hash))

		const found = current(yield* readSetupRecord(schema, projectorId))
		if (Option.isSome(found)) {
			yield* restamp(schema, projectorId, hashes, found.value.hash)
			yield* Effect.logDebug(`Setup of ${schema}.${projectorId} unchanged; skipping its DDL`)
			return Option.none<A>()
		}

		return yield* Effect.gen(function* () {
			yield* lockForSetup(options.lockTimeout)
			// Another instance may have run this very setup while we waited.
			const record = yield* readSetupRecord(schema, projectorId)
			const applied = current(record)
			if (Option.isSome(applied)) {
				yield* restamp(schema, projectorId, hashes, applied.value.hash)
				yield* Effect.logInfo(`Setup of ${schema}.${projectorId} already applied by another instance`)
				return Option.none<A>()
			}
			if (schema !== "public") yield* sql`CREATE SCHEMA IF NOT EXISTS ${sql(schema)}`
			yield* setSearchPath(schema, { asWritten: options.searchPathAsWritten === true })
			const done = yield* options.apply(record)
			yield* recordSetup(
				schema,
				projectorId,
				{ ...done.record, hash: done.complete ? hashes.hash : "" },
				options.postgraphile === undefined ? {} : { postgraphile: options.postgraphile }
			)
			return Option.some(done.result)
		}).pipe(sql.withTransaction)
	})

const setupSpan = (schema: string, projectorId: string) =>
	Effect.withSpan("projector.setup", {
		attributes: { "projector.schema": schema, "projector.id": projectorId },
	})

/**
 * The declared projectors' layout, as numbered steps (the migrations' conventions):
 * step 1 is the baseline (the declaration's tables as declared), step 2 the
 * stored tombstones (`Tombstone.migrate`). Every step is re-runnable: it
 * looks at the catalog and changes only what is not in its shape yet, so a
 * step runs at every setup and an already migrated schema is left alone. They
 * run inside the setup's transaction, under its lock, before the catalog
 * diff; what each changed is recorded in `projection_setup.details.layout`.
 */
export interface LayoutStep {
	readonly id: number
	readonly name: string
	readonly run: (
		schema: string,
		declaration: ProjectorDeclaration
	) => Effect.Effect<ReadonlyArray<string>, SqlError.SqlError, SqlClient.SqlClient>
}

export const LAYOUT: ReadonlyArray<LayoutStep> = [
	{ id: 1, name: "baseline", run: () => Effect.succeed([]) },
	{ id: 2, name: "tombstones", run: Tombstone.migrate },
]

export const LAYOUT_VERSION = LAYOUT.length

/** Runs every layout step; what each changed, by step. */
export const migrateLayout = (
	schema: string,
	declaration: ProjectorDeclaration
): Effect.Effect<
	ReadonlyArray<{ readonly id: number; readonly name: string; readonly changed: ReadonlyArray<string> }>,
	SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.forEach(LAYOUT, (step) =>
		Effect.map(step.run(schema, declaration), (changed) => ({ id: step.id, name: step.name, changed }))
	)

export interface Migration {
	/** Runs when upgrading from this version (or an older one) to a newer. */
	readonly from: number
	readonly sql: string
}

export interface Escape {
	/** Hashed: a new name re-runs the setup. What `run` runs is not hashed (its source text differs per bundle). */
	readonly name: string
	readonly run: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>
	/**
	 * The run function's source text, when the builder had one: only to
	 * recognise a row recorded when escapes were hashed by their text.
	 */
	readonly source?: string
}

export interface SetupSpec {
	readonly schema: string
	readonly projectorId: string
	readonly declaration: ProjectorDeclaration
	readonly version: number
	readonly escapes: ReadonlyArray<Escape>
	readonly migrations: ReadonlyArray<Migration>
	/**
	 * The PostGraphile layer: its smart tags are rendered into the comments,
	 * and the bookkeeping tables are `@omit`. Without it, plain comments.
	 */
	readonly smartTags?: SmartTags.Layer | undefined
	/** The declared latency requirement: a change is a recorded setup change, not a replay. */
	readonly freshness?: FreshnessRecord
}

export interface SetupOutcome {
	/** Whether the DDL ran (false: the declaration was unchanged). */
	readonly ran: boolean
	/** Whether a version bump truncated the tables and reset the checkpoint. */
	readonly replay: boolean
	readonly fromVersion: Option.Option<number>
	readonly plan: ReadonlyArray<string>
	readonly durationMs: number
}

/**
 * The model's hash: what the declaration says, and its PostGraphile layer
 * when it has one, without the version and escapes.
 */
export const modelHash = (declaration: ProjectorDeclaration, smartTags?: SmartTags.Layer): string =>
	hashDdl([
		JSON.stringify({
			tables: declaration.tables,
			indexes: declaration.indexes,
			views: declaration.views,
			enums: declaration.enums,
			...(smartTags === undefined ? {} : { smartTags }),
		}),
	])

const postgraphile = (spec: Pick<SetupSpec, "smartTags">) => ({
	postgraphile: spec.smartTags !== undefined,
})

const declaredHash = (spec: SetupSpec, version: string, escapes: ReadonlyArray<string>): string =>
	hashDdl([
		version,
		spec.schema,
		spec.projectorId,
		modelHash(spec.declaration, spec.smartTags),
		String(spec.version),
		...escapes,
		...Arr.map(spec.migrations, (m) => `${m.from}:${m.sql}`),
		...checkpointTableDdl(postgraphile(spec)),
		...(spec.freshness === undefined ? [] : [`freshness:${JSON.stringify(spec.freshness)}`]),
	])

/**
 * The gate's hash of a declared projector: the model, the smart tags, the
 * version, the escapes' names, the migrations, the checkpoint DDL.
 */
export const setupHash = (spec: SetupSpec): string =>
	declaredHash(
		spec,
		SETUP_VERSION,
		Arr.map(spec.escapes, (e) => `escape:${e.name}`)
	)

/**
 * {@link setupHash}, and the same setup's hash as it was recorded before the
 * gate was one: under the old version string, with each escape's source
 * text. A spec with an escape whose source is not known has no old hash.
 */
export const setupHashes = (spec: SetupSpec): SetupHashes => {
	const sources = Arr.map(spec.escapes, (e) => e.source)
	return {
		hash: setupHash(spec),
		accepted: sources.every((t) => t !== undefined)
			? [declaredHash(spec, OLD_DECLARED_VERSION, sources as ReadonlyArray<string>)]
			: [],
	}
}

/**
 * The gate's hash of an old builder's setup: what it is for and the text of
 * what it runs (its declared setup identity, or the setup's source text), and
 * the same under the old builders' version string.
 */
export const builderSetupHashes = (parts: {
	readonly schema: string
	readonly projectorId: string
	/** The setup's identity text, or its source text (`setupFn.toString()`). */
	readonly setupSource: string
	/** DDL the builder adds around the setup (checkpoint table). */
	readonly builderDdl: string
}): SetupHashes => {
	const under = (version: string) =>
		hashDdl([version, parts.schema, parts.projectorId, parts.builderDdl, parts.setupSource])
	return { hash: under(SETUP_VERSION), accepted: [under(OLD_BUILDER_VERSION)] }
}

const run = (statement: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement).withoutTransform)

/** Reads the catalog and plans; inside a transaction with `search_path` set. */
export const planFor = (
	spec: Pick<SetupSpec, "schema" | "projectorId" | "declaration" | "smartTags">
): Effect.Effect<
	DdlPlan,
	DeclarationDriftError | DdlParseError | SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.gen(function* () {
		const catalog = yield* Catalog.read(spec.schema)
		const physical = yield* Tombstone.physical(spec.declaration)
		const rendered = yield* Catalog.renderViews(physical.views)
		return yield* Diff.plan({
			projectorId: spec.projectorId,
			schema: spec.schema,
			declaration: spec.declaration,
			catalog,
			rendered,
			smartTags: spec.smartTags,
		})
	})

/** Carries a dry run's plan out of the transaction it rolls back. */
class RolledBack extends Data.TaggedError("RolledBack")<{ readonly plan: DdlPlan }> {}

/**
 * The plan the declaration would run against `schema` now, read in a
 * transaction that is rolled back (the view rendering makes temporary views).
 * Writes nothing: what a port checks against dev before it is switched on.
 */
export const dryRun = (
	spec: Pick<SetupSpec, "schema" | "projectorId" | "declaration" | "smartTags">
): Effect.Effect<
	DdlPlan,
	DeclarationDriftError | DdlParseError | SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.withTransaction(
				Effect.andThen(setSearchPath(spec.schema), planFor(spec)).pipe(
					Effect.flatMap((plan) => Effect.fail(new RolledBack({ plan })))
				)
			)
			.pipe(Effect.catchTag("RolledBack", (r) => Effect.succeed(r.plan)))
	)

const isEmpty = (schema: string, table: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{
				empty: boolean
			}>(`SELECT NOT EXISTS (SELECT 1 FROM ${quoteIdent(schema)}.${quoteIdent(table)}) AS empty`)
			.withoutTransform.pipe(Effect.map((rows) => rows[0]?.empty === true))
	)

const indexValid = (schema: string, name: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ valid: boolean | null }>`
			SELECT (SELECT ix.indisvalid FROM pg_index ix
			        WHERE ix.indexrelid = to_regclass(format('%I.%I', ${schema}::text, ${name}::text))) AS valid
		`.withoutTransform.pipe(Effect.map((rows) => rows[0]?.valid === true))
	)

/** A concurrent step: an index drop, or a build checked valid (rebuilt once if not). */
const runConcurrent = (schema: string, s: Step) =>
	Option.match(Option.fromNullishOr(s.index), {
		onNone: () => Effect.asVoid(run(s.sql)),
		onSome: (index) =>
			Effect.gen(function* () {
				const build = (yield* isEmpty(schema, index.table)) ? index.plain : s.sql
				yield* run(build)
				if (yield* indexValid(schema, index.name)) return
				yield* Effect.logWarning(
					`Index ${schema}.${index.name} is invalid after its build (a failed earlier build?); rebuilding it`
				)
				yield* run(
					`DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(schema)}.${quoteIdent(index.name)}`
				)
				yield* run(build)
				if (!(yield* indexValid(schema, index.name))) {
					return yield* Effect.die(
						new Error(`index ${schema}.${index.name} is still invalid after a rebuild`)
					)
				}
			}),
	})

/** Runs the declared setup when the declaration changed (through the gate). */
export const runSetup = (
	spec: SetupSpec
): Effect.Effect<
	SetupOutcome,
	DeclarationDriftError | DdlParseError | SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const hashes = setupHashes(spec)
		const start = yield* Clock.currentTimeMillis
		const skipped: SetupOutcome = {
			ran: false,
			replay: false,
			fromVersion: Option.none(),
			plan: [],
			durationMs: 0,
		}

		const applied = yield* gate({
			schema: spec.schema,
			projectorId: spec.projectorId,
			hashes,
			postgraphile: postgraphile(spec).postgraphile,
			apply: (record) =>
				Effect.gen(function* () {
					yield* Effect.forEach(checkpointTableDdl(postgraphile(spec)), run, { discard: true })

					const fromVersion = Option.map(record, (r) => r.version)
					const replay = Option.exists(fromVersion, (v) => v < spec.version)
					if (Option.exists(fromVersion, (v) => v > spec.version)) {
						yield* Effect.logWarning(
							`${spec.schema}.${spec.projectorId}: declared version ${spec.version} is below the recorded ${Option.getOrThrow(fromVersion)}; no replay`
						)
					}
					if (replay) {
						const from = Option.getOrElse(fromVersion, () => 0)
						yield* Effect.forEach(
							Arr.filter(spec.migrations, (m) => m.from >= from && m.from < spec.version),
							(m) => run(m.sql),
							{ discard: true }
						)
					}

					// Escapes first: a type or extension they create (an enum in `public`)
					// may be used by the declared tables the plan creates.
					yield* Effect.forEach(spec.escapes, (e) => e.run, { discard: true })
					const layout = yield* migrateLayout(spec.schema, spec.declaration)
					const plan = yield* planFor(spec)
					yield* Effect.forEach(
						Arr.filter(plan.steps, (s) => s.phase === "transaction"),
						(s) => run(s.sql),
						{ discard: true }
					)

					if (replay) {
						const tables = [
							...Arr.map(spec.declaration.tables, Tombstone.relationOf),
							...Arr.map(
								Arr.filter(spec.declaration.tables, (t) => t.deltas?.undo === true),
								(t) => appliedLogName(t.name)
							),
						]
						if (tables.length > 0) {
							yield* run(
								`TRUNCATE ${Arr.map(tables, (t) => `${quoteIdent(spec.schema)}.${quoteIdent(t)}`).join(", ")}`
							)
						}
						yield* sql`
							UPDATE ${sql(spec.schema)}.projection_checkpoints
							SET last_sequence_number = 0
							WHERE projection_id = ${spec.projectorId}
						`
					}
					const concurrent = Arr.filter(plan.steps, (s) => s.phase === "concurrent")
					const described = Diff.describe(plan)
					yield* Effect.logInfo(
						`Setup of ${spec.schema}.${spec.projectorId} applied: ${described.length === 0 ? "nothing to change" : described.join("; ")}${replay ? `; version ${Option.getOrNull(fromVersion)} → ${spec.version}: tables truncated, checkpoint reset` : ""}`
					)
					return {
						result: { concurrent, replay, fromVersion, plan: described },
						// The hash is recorded once the concurrent steps are done, so an
						// interrupted build is redone at the next start.
						complete: concurrent.length === 0,
						record: {
							version: spec.version,
							modelHash: modelHash(spec.declaration, spec.smartTags),
							details: {
								plan: described,
								layout: {
									version: LAYOUT_VERSION,
									changed: Arr.filter(layout, (l) => l.changed.length > 0),
								},
								undeclared: plan.undeclared,
								replay,
								fromVersion: Option.getOrNull(fromVersion),
								toVersion: spec.version,
							},
						},
					}
				}),
		})

		return yield* Option.match(applied, {
			onNone: () => Effect.succeed(skipped),
			onSome: (done) =>
				Effect.gen(function* () {
					yield* Effect.forEach(done.concurrent, (s) => runConcurrent(spec.schema, s), {
						discard: true,
					})
					if (done.concurrent.length > 0) {
						yield* sql`
							UPDATE ${sql(spec.schema)}.projection_setup SET setup_hash = ${hashes.hash}
							WHERE projection_id = ${spec.projectorId}
						`
					}
					return {
						ran: true,
						replay: done.replay,
						fromVersion: done.fromVersion,
						plan: done.plan,
						durationMs: (yield* Clock.currentTimeMillis) - start,
					}
				}),
		})
	}).pipe(setupSpan(spec.schema, spec.projectorId))

export interface BuilderSetupOptions<E, R> {
	readonly schema: string
	readonly projectorId: string
	/** From {@link builderSetupHashes}. */
	readonly hashes: SetupHashes
	/**
	 * The DDL to run, with `search_path` already set to the schema. Runs in
	 * the gate's transaction.
	 */
	readonly apply: Effect.Effect<void, E, R>
	/** Per-statement lock wait; default 5 seconds. */
	readonly lockTimeout?: Duration.Input
	/**
	 * An old builder's replay generation (`SetupIdentity.replay`), recorded
	 * as the setup's `version`. When the recorded one is lower (an old
	 * builder records 0), the setup also truncates `tables` and resets the
	 * checkpoint, in the same transaction: a replay from the first event,
	 * as a declared projector's `.version` bump does ({@link runSetup}).
	 * No record (a fresh schema) is no replay: there is nothing to redo.
	 * `apply` must create `projection_checkpoints` (the old builders' does).
	 */
	readonly replay?: {
		readonly generation: number
		/** The setup's tables, unqualified (all of them: a replay truncates every one). */
		readonly tables: ReadonlyArray<string>
		/**
		 * The unit's lease key (`projector/Checkpoint.ts` `leaseKey`): before
		 * truncating, the replay waits (under `lock_timeout`) for the lock every
		 * step try-locks and a runner holds as its session lease, so no step that
		 * read the old checkpoint commits rows or a checkpoint after the reset.
		 * Left out by a caller that holds that lease itself (the runner's tenure).
		 */
		readonly leaseKey?: string
	}
}

/** What an old builder's setup did. */
export interface BuilderSetupOutcome {
	/** Whether the DDL ran (false: the setup was unchanged). */
	readonly ran: boolean
	/** Whether a raised replay generation truncated the tables and reset the checkpoint. */
	readonly replay: boolean
}

/**
 * Runs an old builder's schema setup (idempotent DDL: `CREATE TABLE IF NOT
 * EXISTS`, `ALTER TABLE … ADD COLUMN IF NOT EXISTS`, `CREATE OR REPLACE
 * VIEW`, `COMMENT ON …`) through the gate, only when it changed. Returns
 * whether the DDL ran, and whether it set up a replay
 * ({@link BuilderSetupOptions.replay}).
 */
export const runBuilderSetup = <E, R>(
	options: BuilderSetupOptions<E, R>
): Effect.Effect<BuilderSetupOutcome, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
	Effect.map(
		gate({
			schema: options.schema,
			projectorId: options.projectorId,
			hashes: options.hashes,
			lockTimeout: options.lockTimeout,
			searchPathAsWritten: true,
			apply: (record) =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					const { schema, projectorId } = options
					yield* Effect.logInfo(`Setup of ${schema}.${projectorId} changed; applying its DDL`)
					yield* options.apply

					const replayOf = Option.fromNullishOr(options.replay)
					const replay = Option.exists(replayOf, (r) =>
						Option.exists(record, (recorded) => recorded.version < r.generation)
					)
					if (
						Option.exists(replayOf, (r) =>
							Option.exists(record, (recorded) => recorded.version > r.generation)
						)
					) {
						yield* Effect.logWarning(
							`${schema}.${projectorId}: declared replay generation is below the recorded one; no replay`
						)
					}
					if (replay) {
						const leaseKey = Option.flatMapNullishOr(replayOf, (r) => r.leaseKey)
						if (Option.isSome(leaseKey)) {
							yield* transactionLock(leaseKey.value)
						}
						const tables = Option.match(replayOf, { onNone: () => [], onSome: (r) => r.tables })
						if (tables.length > 0) {
							yield* sql.unsafe(
								`TRUNCATE ${tables.map((t) => `${quoteIdent(schema)}.${quoteIdent(t)}`).join(", ")}`
							)
						}
						yield* sql`
							UPDATE ${sql(schema)}.projection_checkpoints
							SET last_sequence_number = 0
							WHERE projection_id = ${projectorId}
						`
					}
					yield* Effect.logInfo(
						`Setup of ${schema}.${projectorId} applied${replay ? "; replay generation raised: tables truncated, checkpoint reset" : ""}`
					)
					return {
						result: { ran: true, replay },
						complete: true,
						record: Option.match(replayOf, {
							onNone: () => ({}),
							onSome: (r) => ({ version: r.generation }),
						}),
					}
				}),
		}),
		Option.getOrElse((): BuilderSetupOutcome => ({ ran: false, replay: false }))
	).pipe(setupSpan(options.schema, options.projectorId))

/**
 * Brings `schema` to `declaration` without the gate, the record or the
 * version: the layout steps, then plan against the catalog and run every
 * step (concurrent ones plainly). For tests and the harness, inside a
 * transaction with `search_path` set to the schema. `smartTags`: the
 * PostGraphile layer, as in {@link SetupSpec}.
 */
export const install = (
	schema: string,
	declaration: ProjectorDeclaration,
	projectorId = "install",
	smartTags?: SmartTags.Layer
): Effect.Effect<
	DdlPlan,
	DeclarationDriftError | DdlParseError | SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.gen(function* () {
		yield* migrateLayout(schema, declaration)
		const plan = yield* planFor({ schema, projectorId, declaration, smartTags })
		yield* Effect.forEach(
			plan.steps,
			(s) => run(s.phase === "concurrent" && s.index !== undefined ? s.index.plain : s.sql),
			{ discard: true }
		)
		return plan
	})
