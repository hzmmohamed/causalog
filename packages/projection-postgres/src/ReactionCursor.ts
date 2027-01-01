/**
 * A reaction's cursor over Postgres (`docs/architecture/queries.md` §8): `Reaction.Cursor` kept as a row of a
 * schema's `projection_checkpoints`, under the reaction's name, with the projectors' lease. One replica runs each
 * reaction; the others stand by, and one of them takes over from the cursor when it stops.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Effect, Layer, Option, Ref } from "effect"
import type { Duration } from "effect"
import { Reaction } from "causalog"
import { sequencePosition } from "causalog/store"
import { decodePosition } from "causalog/internal"
import { SqlText } from "@causalog/projection/internal"

import { advanceCheckpoint, checkpointTableDdl } from "./Checkpoint.js"
import { leaseKey, transactionLock } from "./ProjectionLocks.js"
import { runWhileLeased } from "./Lease.js"

/**
 * Options of {@link layer}.
 *
 * @since 0.1.0
 * @public
 */
export interface ReactionCursorOptions {
	/** The schema whose `projection_checkpoints` holds the cursors: created with the table when absent. */
	readonly schema: string
	/** How often a replica on standby tries for a reaction's lease. Default 5 s. */
	readonly pollInterval?: Duration.Input
}

/** The stored checkpoint of a reaction that has none yet: a new row, below every sequence number. */
const NONE = -1

/**
 * `Reaction.Cursor` over Postgres: each reaction's position is a row of `schema`'s `projection_checkpoints` under
 * the reaction's name, and each reaction runs while this process holds its lease (the projectors' advisory lock,
 * on a session of its own). A replica without the lease stands by (`Reaction.status` answers `Standby`) and tries
 * again every `pollInterval`. A holder's writes are fenced by the row's epoch, so one that lost its lease cannot
 * move the cursor. The store is any sequence store: a position is saved as its sequence number.
 *
 * A reaction shares the projectors' row and lease names: a reaction named like a projector of the same schema would
 * take that projector's checkpoint. Give the reactions a schema of their own (as `"reactions"` below), or names no
 * projector has. A reaction whose name a projector of the schema has set up (`projection_setup`) is refused: it
 * stops before it takes the lease, and `Reaction.status` answers `Stopped` with a message that says so.
 *
 * Not for a function host: the lease needs a process that stays up.
 *
 * **Example** (Reactions over Postgres, one replica at a time)
 *
 * ```ts
 * import { PgClient } from "@effect/sql-pg"
 * import { Config, Effect, Layer, Redacted } from "effect"
 * import { Reaction } from "causalog"
 * import { Postgres } from "@causalog/postgres"
 * import { ReactionCursor } from "@causalog/projection-postgres"
 * import { Filter, library } from "./library.js"
 *
 * const NoteLoan = Reaction.make("NoteLoan", { on: Filter.tag("BookLoaned"), run: () => Effect.logInfo("a loan") })
 *
 * const Database = PgClient.layerConfig({ url: Config.Redacted("DATABASE_URL") })
 * const Store = Postgres.layer(library, { tableName: "library_events" })
 * // The key: 32 bytes or more, the same on every replica, kept as a secret (here hex, from the environment).
 * const key = Effect.map(Config.Redacted("REACTION_KEY"), (hex) => Uint8Array.from(Buffer.from(Redacted.value(hex), "hex")))
 *
 * export const Live = Layer.unwrap(Effect.map(key, (key) => Reaction.layer([NoteLoan], { key }))).pipe(
 *   Layer.provide(ReactionCursor.layer({ schema: "reactions" })),
 *   Layer.provideMerge(Store),
 *   Layer.provideMerge(Database)
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layer = (options: ReactionCursorOptions): Layer.Layer<Reaction.Cursor, unknown, SqlClient.SqlClient> =>
	Layer.effect(
		Reaction.Cursor,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const schema = options.schema
			// The table, as a projector's setup writes it; one replica at a time, so two never race on its catalog rows.
			yield* sql.withTransaction(
				Effect.gen(function* () {
					yield* transactionLock(`reaction-cursor-setup:${schema}`)
					yield* sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${SqlText.quoteIdent(schema)}`)
					yield* sql.unsafe(`SET LOCAL search_path TO ${SqlText.quoteIdent(schema)}`)
					for (const statement of checkpointTableDdl({ postgraphile: false })) yield* sql.unsafe(statement)
				})
			)
			/** Per reaction held: its epoch and the checkpoint it claimed with it. */
			const claims = yield* Ref.make(new Map<string, { readonly epoch: number; readonly checkpoint: number }>())

			const claim = (reaction: string) =>
				Effect.flatMap(
					sql<{ last_sequence_number: string | number; owner_epoch: string | number }>`
						INSERT INTO ${sql(schema)}.projection_checkpoints (projection_id, last_sequence_number, owner_epoch)
						VALUES (${reaction}, ${NONE}, 1)
						ON CONFLICT (projection_id) DO UPDATE SET owner_epoch = projection_checkpoints.owner_epoch + 1
						RETURNING last_sequence_number, owner_epoch
					`.withoutTransform,
					(rows) =>
						Ref.update(claims, (held) =>
							new Map(held).set(reaction, {
								checkpoint: Number(rows[0]?.last_sequence_number ?? NONE),
								epoch: Number(rows[0]?.owner_epoch ?? 1),
							})
						)
				)

			/** Dies when a projector of the schema has the reaction's name: its row and its lease would be the projector's. */
			const refuseProjector = (reaction: string) =>
				Effect.flatMap(
					sql<{ projector: boolean }>`
						SELECT to_regclass(format('%I.projection_setup', ${schema}::text)) IS NOT NULL AS projector
					`.withoutTransform,
					(rows) =>
						rows[0]?.projector !== true
							? Effect.void
							: Effect.flatMap(
									sql<{ n: number }>`
										SELECT count(*)::int AS n FROM ${sql(schema)}.projection_setup WHERE projection_id = ${reaction}
									`.withoutTransform,
									(found) =>
										(found[0]?.n ?? 0) === 0
											? Effect.void
											: Effect.die(
													new Error(
														`ReactionCursor: the reaction ${reaction} has the name of a projector of the schema ${schema}, whose checkpoint and lease it would take; give the reactions a schema of their own, or the reaction another name`
													)
												)
								)
				)

			const held = (reaction: string) =>
				Effect.flatMap(Ref.get(claims), (all) => {
					const found = all.get(reaction)
					return found === undefined
						? Effect.die(new Error(`ReactionCursor: the reaction ${reaction} is read outside its lease`))
						: Effect.succeed(found)
				})

			return {
				hold: (reaction, body, { onStandby }) =>
					Effect.andThen(
						refuseProjector(reaction),
						runWhileLeased(leaseKey(schema, reaction), Effect.andThen(claim(reaction), body), {
							onStandby,
							...(options.pollInterval === undefined ? {} : { pollInterval: options.pollInterval }),
						})
					).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
				load: (reaction) =>
					Effect.map(held(reaction), ({ checkpoint }) =>
						checkpoint === NONE ? Option.none() : Option.some(sequencePosition(checkpoint))
					),
				save: (reaction, position) =>
					Effect.gen(function* () {
						const envelope = decodePosition(position)
						if (Option.isNone(envelope)) {
							return yield* Effect.die(new Error(`ReactionCursor: the store issued a position it cannot read: ${position}`))
						}
						const { epoch } = yield* held(reaction)
						yield* advanceCheckpoint({
							schema,
							projectorId: reaction,
							leaseKey: leaseKey(schema, reaction),
							epoch,
							sequenceNumber: envelope.value.seq,
						}).pipe(Effect.provideService(SqlClient.SqlClient, sql))
					}),
			}
		})
	)
