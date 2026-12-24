/**
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Effect, Option, Schema as S } from "effect"
import * as Arr from "effect/Array"

import { ProjectorLeaseLostError } from "../../projection/src/LeaseLost.js"
import type { Sequenced } from "../../causalog/src/StoreCapabilities.js"
import { warnUnregistered } from "./Undecodable.js"

/** The advisory-lock key of one projector in one schema (the checkpoint row's identity). */
export { leaseKey } from "./ProjectionLocks.js"

/** The checkpoint table with its fencing column, unqualified (run with `search_path` set). */
/**
 * The checkpoint table's DDL. With `postgraphile`, the table is `@omit`;
 * without, its comment says what it is.
 */
export const checkpointTableDdl = (options: {
	readonly postgraphile: boolean
}): ReadonlyArray<string> => [
	`CREATE TABLE IF NOT EXISTS projection_checkpoints (
		projection_id TEXT PRIMARY KEY,
		last_sequence_number BIGINT NOT NULL
	)`,
	`ALTER TABLE projection_checkpoints
		ADD COLUMN IF NOT EXISTS owner_epoch BIGINT NOT NULL DEFAULT 0`,
	// Freshness (freshness SLA §1.1): written by the declared runtime on the
	// shared feed; NULL elsewhere. The exporter computes the current latency as
	// COALESCE(now() - oldest_pending_persisted_at, 0) without the runner.
	`ALTER TABLE projection_checkpoints
		ADD COLUMN IF NOT EXISTS advanced_at TIMESTAMPTZ,
		ADD COLUMN IF NOT EXISTS oldest_pending_persisted_at TIMESTAMPTZ,
		ADD COLUMN IF NOT EXISTS requirement_ms INTEGER,
		ADD COLUMN IF NOT EXISTS paused BOOLEAN`,
	options.postgraphile
		? `COMMENT ON TABLE projection_checkpoints IS E'@omit'`
		: `COMMENT ON TABLE projection_checkpoints IS 'Each projection''s checkpoint, owner epoch and freshness'`,
]

/** The checkpoint table's DDL as the builders before the declared runtime write it: `@omit`. */
export const CHECKPOINT_TABLE_DDL: ReadonlyArray<string> = checkpointTableDdl({ postgraphile: true })

export interface Claim {
	readonly checkpoint: number
	readonly epoch: number
}

/**
 * Called once the lease is held: bumps the row's `owner_epoch` and returns it
 * with the checkpoint to resume from. The bump waits for any in-flight
 * checkpoint write of a previous holder (row lock), and every later write by
 * that holder is fenced off by {@link advanceCheckpoint}.
 */
export const claimCheckpointEpoch = (schema: string, projectorId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql<{ last_sequence_number: string | number; owner_epoch: string | number }>`
			INSERT INTO ${sql(schema)}.projection_checkpoints (projection_id, last_sequence_number, owner_epoch)
			VALUES (${projectorId}, 0, 1)
			ON CONFLICT (projection_id) DO UPDATE
				SET owner_epoch = projection_checkpoints.owner_epoch + 1
			RETURNING last_sequence_number, owner_epoch
		`.withoutTransform
	).pipe(
		Effect.map(
			(rows): Claim => ({
				checkpoint: Number(rows[0]?.last_sequence_number ?? 0),
				epoch: Number(rows[0]?.owner_epoch ?? 1),
			})
		)
	)

interface CheckpointAdvance {
	readonly schema: string
	readonly projectorId: string
	readonly leaseKey: string
	readonly epoch: number
	readonly sequenceNumber: number
}

const fenced = (options: CheckpointAdvance) =>
	new ProjectorLeaseLostError({
		leaseKey: options.leaseKey,
		reason: `checkpoint fenced: another instance holds a newer epoch than ${options.epoch}`,
	})

/**
 * {@link advanceCheckpoint}'s statement, to send in a batch with others
 * (`sql.batch`); {@link advanceCheckpointWritten} reads its rows.
 */
export const advanceCheckpointStatement = (sql: SqlClient.SqlClient, options: CheckpointAdvance) =>
	sql.withoutTransforms()`
		INSERT INTO ${sql(options.schema)}.projection_checkpoints (projection_id, last_sequence_number, owner_epoch)
		VALUES (${options.projectorId}, ${options.sequenceNumber}, ${options.epoch})
		ON CONFLICT (projection_id) DO UPDATE
			SET last_sequence_number = GREATEST(projection_checkpoints.last_sequence_number, EXCLUDED.last_sequence_number)
			WHERE projection_checkpoints.owner_epoch = EXCLUDED.owner_epoch
		RETURNING projection_id
	`

/**
 * What {@link advanceCheckpointStatement}'s rows say: no row is a newer
 * epoch's, {@link ProjectorLeaseLostError}, which rolls back the enclosing
 * transaction.
 */
export const advanceCheckpointWritten =
	(options: CheckpointAdvance) =>
	(rows: ReadonlyArray<unknown>): Effect.Effect<void, ProjectorLeaseLostError> =>
		rows.length > 0 ? Effect.void : Effect.fail(fenced(options))

/**
 * Advances the checkpoint only if `epoch` is still current; otherwise fails
 * with {@link ProjectorLeaseLostError}, which rolls back the enclosing
 * transaction: a stale holder cannot commit. Never moves it backwards.
 */
export const advanceCheckpoint = (options: CheckpointAdvance) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) => advanceCheckpointStatement(sql, options)).pipe(
		Effect.flatMap(advanceCheckpointWritten(options))
	)

interface CheckpointAdvanceMeasured extends CheckpointAdvance {
	readonly oldestPendingPersistedAtMs: number | null
}

/**
 * {@link advanceCheckpointMeasured}'s statement, to send in a batch with
 * others; {@link advanceCheckpointMeasuredWritten} reads its rows.
 */
export const advanceCheckpointMeasuredStatement = (
	sql: SqlClient.SqlClient,
	options: CheckpointAdvanceMeasured
) =>
	sql.withoutTransforms()`
		INSERT INTO ${sql(options.schema)}.projection_checkpoints
			(projection_id, last_sequence_number, owner_epoch, advanced_at, oldest_pending_persisted_at)
		VALUES (
			${options.projectorId}, ${options.sequenceNumber}, ${options.epoch}, clock_timestamp(),
			to_timestamp(${options.oldestPendingPersistedAtMs}::float8 / 1000.0)
		)
		ON CONFLICT (projection_id) DO UPDATE
			SET last_sequence_number = GREATEST(projection_checkpoints.last_sequence_number, EXCLUDED.last_sequence_number),
			    advanced_at = EXCLUDED.advanced_at,
			    oldest_pending_persisted_at = EXCLUDED.oldest_pending_persisted_at
			WHERE projection_checkpoints.owner_epoch = EXCLUDED.owner_epoch
		RETURNING (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS committed_at_ms
	`

/**
 * What {@link advanceCheckpointMeasuredStatement}'s rows say: the commit
 * time in epoch milliseconds, or {@link ProjectorLeaseLostError} when a
 * newer epoch holds the row.
 */
export const advanceCheckpointMeasuredWritten =
	(options: CheckpointAdvance) =>
	(rows: ReadonlyArray<unknown>): Effect.Effect<number, ProjectorLeaseLostError> =>
		Arr.match(rows as ReadonlyArray<{ committed_at_ms: string | number }>, {
			onEmpty: () => Effect.fail(fenced(options)),
			onNonEmpty: (ne) => Effect.succeed(Number(Arr.headNonEmpty(ne).committed_at_ms)),
		})

/**
 * {@link advanceCheckpoint} with the freshness columns (freshness SLA §1.1,
 * §3.5): `advanced_at` and the returned commit time are the database's
 * `clock_timestamp()`; `oldest_pending_persisted_at` is the persisted_at of
 * the first event of the projector's tags still to apply (NULL when none).
 * Returns the commit time in epoch milliseconds.
 */
export const advanceCheckpointMeasured = (options: CheckpointAdvanceMeasured) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) => advanceCheckpointMeasuredStatement(sql, options)).pipe(
		Effect.flatMap(advanceCheckpointMeasuredWritten(options))
	)

/** The declared requirement and the paused flag on the checkpoint row (read APIs and exporters read them). */
export const markFreshness = (options: {
	readonly schema: string
	readonly projectorId: string
	readonly requirementMs: number
	readonly paused: boolean
}) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
			UPDATE ${sql(options.schema)}.projection_checkpoints
			SET requirement_ms = ${options.requirementMs}, paused = ${options.paused}
			WHERE projection_id = ${options.projectorId}
		`.withoutTransform
	).pipe(Effect.asVoid)

/**
 * Pauses or resumes a projector's row: the backfill pauses it for a
 * `.version` replay (steps elsewhere report `Paused`, read-your-writes stops
 * waiting on it) and resumes it once caught up (inline projections design §8).
 */
export const setPaused = (schema: string, projectorId: string, paused: boolean) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
			INSERT INTO ${sql(schema)}.projection_checkpoints (projection_id, last_sequence_number, paused)
			VALUES (${projectorId}, 0, ${paused})
			ON CONFLICT (projection_id) DO UPDATE SET paused = EXCLUDED.paused
		`.withoutTransform
	).pipe(Effect.asVoid)

/** {@link notifyAdvanced}'s statement, to send in a batch with others. */
export const notifyAdvancedStatement = (sql: SqlClient.SqlClient, schema: string, sequence: number) =>
	sql.withoutTransforms()`SELECT pg_notify('projection_checkpoint_advanced', ${JSON.stringify({ schema, sequence })})`

/** Tells a read-your-writes waiter that `schema` reached `sequence` (delivered on commit). */
export const notifyAdvanced = (schema: string, sequence: number) =>
	Effect.asVoid(Effect.flatMap(SqlClient.SqlClient, (sql) => notifyAdvancedStatement(sql, schema, sequence)))

/** The stored checkpoint, 0 when there is none. */
export const readCheckpoint = (schema: string, projectorId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql<{ last_sequence_number: string | number }>`
			SELECT last_sequence_number FROM ${sql(schema)}.projection_checkpoints
			WHERE projection_id = ${projectorId}
		`.withoutTransform
	).pipe(Effect.map((rows) => Number(rows[0]?.last_sequence_number ?? 0)))

// ============================================================================
// The step's checkpoint (inline projections design §5.2, `CatchUp.ts`)
// ============================================================================

/** The checkpoint row as a step reads it, in its locked transaction. */
export const CheckpointState = S.Struct({ checkpoint: S.Finite, paused: S.Boolean })
export type CheckpointState = typeof CheckpointState.Type

const decodeCheckpointState = S.decodeUnknownEffect(CheckpointState)

/** The row's checkpoint and paused flag; None when the projector has no row yet. */
export const readCheckpointState = (schema: string, projectorId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
			SELECT last_sequence_number::float8 AS checkpoint, COALESCE(paused, false) AS paused
			FROM ${sql(schema)}.projection_checkpoints
			WHERE projection_id = ${projectorId}
		`.withoutTransform
	).pipe(
		Effect.flatMap((rows) =>
			Option.match(Arr.head(rows), {
				onNone: () => Effect.succeedNone,
				onSome: (row) => Effect.asSome(decodeCheckpointState(row)),
			})
		)
	)

const StepAdvance = S.Struct({ checkpoint: S.Finite, committed_at_ms: S.Finite })
const decodeStepAdvance = S.decodeUnknownEffect(S.NonEmptyArray(StepAdvance))

/**
 * A step's checkpoint write: never backwards (`GREATEST`), and NOT fenced:
 * the step holds the projector's lock for its transaction instead of an
 * epoch, so `owner_epoch` is left as it is (a new row starts at 0) and a
 * long-running holder elsewhere is never fenced by it. `advanced_at` is the
 * database's clock; `oldest_pending_persisted_at` is kept when the row was
 * already ahead. Returns the row's checkpoint after the write and the
 * database's time of it (epoch ms).
 */
export const advanceCheckpointStep = (options: {
	readonly schema: string
	readonly projectorId: string
	readonly sequenceNumber: number
	readonly oldestPendingPersistedAtMs: number | null
}) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
			INSERT INTO ${sql(options.schema)}.projection_checkpoints
				(projection_id, last_sequence_number, advanced_at, oldest_pending_persisted_at)
			VALUES (
				${options.projectorId}, ${options.sequenceNumber}, clock_timestamp(),
				to_timestamp(${options.oldestPendingPersistedAtMs}::float8 / 1000.0)
			)
			ON CONFLICT (projection_id) DO UPDATE
				SET last_sequence_number = GREATEST(projection_checkpoints.last_sequence_number, EXCLUDED.last_sequence_number),
				    advanced_at = EXCLUDED.advanced_at,
				    oldest_pending_persisted_at = CASE
				        WHEN EXCLUDED.last_sequence_number >= projection_checkpoints.last_sequence_number
				        THEN EXCLUDED.oldest_pending_persisted_at
				        ELSE projection_checkpoints.oldest_pending_persisted_at
				    END
			RETURNING last_sequence_number::float8 AS checkpoint,
			          (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS committed_at_ms
		`.withoutTransform
	).pipe(
		Effect.flatMap(decodeStepAdvance),
		Effect.map(([row]) => ({ checkpoint: row.checkpoint, committedAtMs: row.committed_at_ms }))
	)

// ============================================================================
// The idle advance
// ============================================================================

/**
 * The idle advance, the one way a projector moves its checkpoint without
 * applying an event: over `(checkpoint, to]` when nothing of its tags is
 * left to apply there, saying first how many events of tags the registry
 * does not know it passes. `to` is at or below the store's head. A caller
 * that has not read the range itself gives `pending`, the count of its own
 * events still to apply in it; the advance waits while there are any.
 * Whether it advanced.
 */
export const idleAdvance = <E, R, EP = never, RP = never>(options: {
	readonly projector: string
	readonly sequenced: Sequenced["Service"]
	readonly checkpoint: number
	readonly to: number
	readonly pending?: (after: number, upTo: number) => Effect.Effect<number, EP, RP>
	readonly advance: (seq: number) => Effect.Effect<void, E, R>
}): Effect.Effect<boolean, E | EP, R | RP> =>
	Effect.gen(function* () {
		const { checkpoint, to } = options
		if (to <= checkpoint) return false
		if (options.pending !== undefined && (yield* options.pending(checkpoint, to)) > 0) return false
		yield* warnUnregistered(options.sequenced, options.projector, checkpoint, to)
		yield* options.advance(to)
		return true
	})
