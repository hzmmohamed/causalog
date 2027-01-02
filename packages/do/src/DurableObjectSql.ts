/**
 * A `SqlClient` over a Durable Object's SQL storage, built on `@effect/sql-sqlite-do`. The SQLite store runs on it
 * unchanged: `Sqlite.layerDurableObject(registry)` over `DurableObjectSql.layer({ storage: ctx.storage })`.
 *
 * @since 0.1.0
 * @experimental
 */
import { SqliteClient } from "@effect/sql-sqlite-do"
import { Context, Effect, Exit, Layer, Scheduler } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import { SqlClient, SqlError } from "effect/sql"

import type { DurableObjectStorage } from "./Storage.js"

/**
 * What {@link layer} takes: the object's storage, `ctx.storage` as the platform gives it (in a test, the shim of
 * `@causalog/do/testing`).
 *
 * @since 0.1.0
 * @experimental
 */
export interface Options {
	readonly storage: DurableObjectStorage
}

/**
 * A `SqlClient` over the object's SQL storage. It runs one statement at a time, and gives a blob back as a
 * `Uint8Array`.
 *
 * `sql.withTransaction` is one synchronous commit: it sends no transaction SQL, which the object refuses, and runs
 * its effect inside one `storage.transactionSync()`, start to end, so no other task of the object runs in between
 * and what the effect wrote is kept when it succeeds and discarded, all of it, when it fails, the failure coming out
 * as it went in. Callbacks given to `sql.afterCommit`, and the invalidations of `Reactivity`, run once the commit has
 * returned. A transaction inside another is a nested `transactionSync`: when it fails it discards only its own
 * writes, and the outer one goes on if the failure is caught.
 *
 * A commit cannot wait: a step inside it that is not synchronous (a promise, a sleep) ends it at once with a defect
 * saying so, and nothing it wrote is kept. Wait before the transaction or after it. Two waits are not stopped, only
 * left behind: one inside an uninterruptible region (`Effect.uninterruptible`, the acquire of `acquireRelease`) and
 * one in a fibre started with `Effect.forkDetach`. The commit still ends as it would without them (with the defect,
 * or kept without the detached fibre's work), and what they do afterwards is outside it: a statement of this client
 * there fails, since its transaction has ended, and the fibre's finalizers may never run. An interrupt that reaches
 * the caller while the commit runs does not undo it: once `transactionSync` has returned, the commit is kept, its
 * `afterCommit` callbacks run, and the interrupt comes after. A statement the object refuses (over 100 bound parameters, a value over 8 MiB,
 * transaction SQL) fails with a `SqlError`, and the client answers the next one.
 *
 * **Example** (The SQLite store of a Durable Object)
 *
 * ```ts
 * import { Layer, Schema as S } from "effect"
 * import { DurableObjectSql, type DurableObjectStorage } from "@causalog/do"
 * import { Sqlite } from "@causalog/sqlite"
 * import { Registry } from "causalog"
 *
 * const parcels = Registry.define({
 *   Shipping: { ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
 * })
 *
 * // `storage` is the object's `ctx.storage`.
 * export const storeOf = (storage: DurableObjectStorage) =>
 *   Sqlite.layerDurableObject(parcels).pipe(Layer.provide(DurableObjectSql.layer({ storage })))
 * ```
 *
 * **Example** (Two writes in one commit)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { SqlClient } from "effect/sql"
 *
 * // Both rows or neither; a `yield* Effect.sleep(...)` between them would end the commit with a defect.
 * export const moveParcel = (ref: string, from: string, to: string) =>
 *   Effect.flatMap(SqlClient.SqlClient, (sql) =>
 *     sql.withTransaction(
 *       Effect.gen(function* () {
 *         yield* sql`DELETE FROM shelves WHERE ref = ${ref} AND shelf = ${from}`
 *         yield* sql`INSERT INTO shelves (ref, shelf) VALUES (${ref}, ${to})`
 *       })
 *     )
 *   )
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layer = (options: Options): Layer.Layer<SqlClient.SqlClient> =>
	Layer.effect(
		SqlClient.SqlClient,
		Effect.gen(function* () {
			// The adopted client types its options with `@cloudflare/workers-types`; the port has the platform's shape,
			// so the object's storage (or the shim) is what it takes.
			const client = yield* SqliteClient.make({ storage: options.storage as never })
			// The client's one connection: a transaction of another client on the same fibre holds another.
			const connection = yield* Effect.orDie(Effect.scoped(client.reserve))
			const transaction = SqlClient.makeWithTransaction({
				transactionService: client.transactionService,
				spanAttributes: [["db.system.name", "sqlite"]],
				// `withTransaction` has taken the connection already (see below).
				acquireConnection: () => Effect.succeed(connection),
				// The commit is `storage.transactionSync` around the body (`commitNow`): nothing to send here.
				begin: () => Effect.void,
				savepoint: () => Effect.void,
				commit: () => Effect.void,
				rollback: () => Effect.void,
				rollbackSavepoint: () => Effect.void,
			})
			const commitNow = synchronousCommit(options.storage)
			return Object.assign(client, {
				withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
					Effect.withFiber<A, E | SqlError.SqlError, R>((fiber) => {
						const open = Context.getOrUndefined(fiber.context, client.transactionService)
						if (open !== undefined && open[0] !== connection) return Effect.fail(otherClient)
						// Once `transactionSync` has returned, the commit is kept: nothing after it may be interrupted,
						// so the caller is told it succeeded and its `afterCommit` callbacks run. The body runs on
						// fibres of its own, and the wait for the connection (outside a transaction) stays
						// interruptible.
						const commit = transaction(commitNow(effect))
						return Effect.uninterruptibleMask((restore) =>
							open !== undefined ? commit : Effect.scoped(Effect.andThen(restore(client.reserve), commit))
						)
					}),
			}) as SqlClient.SqlClient
		})
	).pipe(Layer.provide(Reactivity.layer))

/** Thrown inside `transactionSync` to discard what a failed body wrote. */
const discard = Symbol("causalog/DurableObjectSqlDiscard")

/**
 * Runs `effect` inside one `storage.transactionSync`, all of it before the call returns: kept when it succeeds,
 * discarded when it fails. A body that waits is stopped, discarded, and dies with {@link cannotWait}.
 */
const synchronousCommit =
	(storage: DurableObjectStorage) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError.SqlError, R> =>
		Effect.withFiber<A, E | SqlError.SqlError, R>((fiber) => {
			let exit: Exit.Exit<A, E> | undefined
			try {
				storage.transactionSync(() => {
					exit = runNow(fiber.context as Context.Context<R>, effect)
					if (Exit.isFailure(exit)) throw discard
				})
			} catch (cause) {
				if (cause !== discard) {
					return Effect.fail(
						new SqlError.SqlError({
							reason: SqlError.classifySqliteError(cause, { message: "Failed transaction", operation: "transaction" }),
						})
					)
				}
			}
			return exit!
		})

/**
 * Runs `effect`, and the fibres it forks as its children, to its end before returning, on a dispatcher that only this
 * call drains. When it is still waiting once nothing is left to run, it is interrupted and the result is
 * {@link cannotWait}. A wait in an uninterruptible region defers that interrupt, and its fibre resumes when the wait
 * settles, after the commit has ended; a detached fibre that waits is left on the dispatcher and never resumes.
 */
const runNow = <A, E, R>(context: Context.Context<R>, effect: Effect.Effect<A, E, R>): Exit.Exit<A, E> => {
	const dispatcher = new Scheduler.MixedScheduler("sync", () => () => {}).makeDispatcher()
	const scheduler: Scheduler.Scheduler = {
		executionMode: "sync",
		shouldYield: () => false,
		makeDispatcher: () => dispatcher,
	}
	const fiber = Effect.runForkWith(context)(effect, { scheduler })
	dispatcher.flush()
	const exit = fiber.pollUnsafe()
	if (exit !== undefined) return exit
	fiber.interruptUnsafe()
	dispatcher.flush()
	return Exit.die(new Error(cannotWait))
}

const cannotWait =
	"A Durable Object's commit cannot wait: a step inside sql.withTransaction did not finish at once (a promise, a " +
	"sleep, a statement waiting for the connection), so the commit was stopped and nothing it wrote is kept. Wait " +
	"before the transaction or after it."

/** The failure of a transaction of this client inside one of another client. */
const otherClient = new SqlError.SqlError({
	reason: new SqlError.UnknownError({
		cause: new Error("transaction of another client"),
		message: "A transaction cannot use a connection from a different SQLite client",
		operation: "transaction",
	}),
})
