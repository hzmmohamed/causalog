/**
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * The lease: at most one process runs a given projector at a time, by a
 * Postgres session advisory lock on its lease key, held on a lease session
 * (one reserved connection that holds every key a process is granted, with
 * one heartbeat for them all). There is one election path: a lease is taken
 * on the process's shared {@link LeaseSession} when one is provided, and on a
 * session of its own, opened for the tenure, when not.
 *
 * Not for a function host (a Lambda, a Worker, a Durable Object's alarm, any
 * host that runs an invocation and then freezes or ends it): a function host
 * must not use the lease ({@link withProjectorLease}, {@link runWhileLeased}),
 * the lease session ({@link LeaseSession}, {@link sessionLayer}) or the
 * long-running runner built on them (`BuiltRuntimeProjector.run`). A session
 * lock lives as long as its connection, and a frozen invocation keeps the
 * connection open while it holds no work, so a lease there either blocks
 * every other instance or is lost between invocations. A function host
 * steps a projector instead (`step`, `runUntilCaughtUp`): each step takes the
 * unit's transaction lock and gives it back when it commits.
 *
 * The lock is taken against the database the projector writes to, directly
 * or through PgBouncer in SESSION mode only; transaction mode hands the
 * session to other clients and the lock means nothing.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import {
	Context,
	Deferred,
	Duration,
	Effect,
	Exit,
	HashMap,
	HashSet,
	Layer,
	Metric,
	Option,
	Ref,
	Schedule,
	Scope,
	Semaphore,
} from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"
import { lockIdOf, SESSION_UNLOCK, TRY_SESSION_LOCK } from "./ProjectionLocks.js"
import { LeaseLost } from "@causalog/projection/internal"

export const ProjectorLeaseLostError: typeof LeaseLost.ProjectorLeaseLostError = LeaseLost.ProjectorLeaseLostError
export type ProjectorLeaseLostError = LeaseLost.ProjectorLeaseLostError

/**
 * Run once on a lease session's connection. The server only notices a
 * vanished client (node loss, partition) through TCP keepalives, and the
 * default is about 2 hours: shortened, a dead holder's locks free in about a
 * minute.
 */
const KEEPALIVE = `SELECT set_config('tcp_keepalives_idle', '30', false),
        set_config('tcp_keepalives_interval', '10', false),
        set_config('tcp_keepalives_count', '3', false)`

// ============================================================================
// The lease session
// ============================================================================

export interface LeaseSessionOptions {
	/** How often the session proves its keys are still granted. Default 10s. */
	readonly heartbeatInterval?: Duration.Input
	/** A heartbeat slower than this ends the generation. Default 5s. */
	readonly heartbeatTimeout?: Duration.Input
}

/** A granted key: `lost` resolves with a reason when the key is no longer held. */
export interface LeaseHandle {
	readonly key: string
	readonly lost: Effect.Effect<string>
	/** Unlocks the key (best effort; a dead generation has nothing to unlock). */
	readonly release: Effect.Effect<void>
}

export class LeaseSession extends Context.Service<
	LeaseSession,
	{
		/** One attempt: the handle when the key was granted, None when another session holds it. */
		readonly tryAcquire: (
			key: string
		) => Effect.Effect<Option.Option<LeaseHandle>, SqlError.SqlError>
		/** The keys this process holds. */
		readonly held: Effect.Effect<HashSet.HashSet<string>>
		/** Whether a generation (the reserved connection) is open. */
		readonly up: Effect.Effect<boolean>
	}
>()("causalog/LeaseSession") {}

export const sessionUpGauge = Metric.gauge("projector_lease_session_up", {
	description:
		"1 while the shared lease session (one reserved connection for every advisory lock) is open",
})

export const sessionKeysGauge = Metric.gauge("projector_lease_session_keys", {
	description: "Advisory locks the shared lease session holds",
})

interface Generation {
	readonly id: number
	readonly query: (
		text: string,
		params?: ReadonlyArray<unknown>
	) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, SqlError.SqlError>
	readonly scope: Scope.Closeable
	/** key → its holder's loss signal. */
	readonly holders: Ref.Ref<HashMap.HashMap<string, Deferred.Deferred<string>>>
	readonly ended: Deferred.Deferred<string>
}

export const makeSession = (
	options?: LeaseSessionOptions,
	/**
	 * `own`: a lease's own session, opened for one tenure when no shared
	 * session is provided. It leaves the shared session's gauges alone, and
	 * its opening and normal close are logged at debug level.
	 */
	kind: { readonly own?: boolean } = {}
): Effect.Effect<
	Context.Service.Shape<typeof LeaseSession>,
	never,
	SqlClient.SqlClient | Scope.Scope
> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const heartbeatInterval = options?.heartbeatInterval ?? "10 seconds"
		const heartbeatTimeout = options?.heartbeatTimeout ?? "5 seconds"
		const current = yield* Ref.make(Option.none<Generation>())
		const opening = yield* Semaphore.make(1)
		const counter = yield* Ref.make(0)

		const own = kind.own === true
		const publishKeys = own
			? Effect.void
			: Effect.flatMap(Ref.get(current), (gen) =>
				Option.match(gen, {
					onNone: () =>
						Effect.all([Metric.update(sessionKeysGauge, 0), Metric.update(sessionUpGauge, 0)]),
					onSome: (g) =>
						Effect.flatMap(Ref.get(g.holders), (holders) =>
							Effect.all([
								Metric.update(sessionKeysGauge, HashMap.size(holders)),
								Metric.update(sessionUpGauge, 1),
							])
						),
				})
			).pipe(Effect.asVoid)

		/** Ends a generation once: every holder loses, the locks are dropped, the connection goes back. */
		const end = (gen: Generation, reason: string) =>
			Effect.gen(function* () {
				const first = yield* Deferred.succeed(gen.ended, reason)
				if (!first) return
				yield* Ref.update(current, (c) =>
					Option.isSome(c) && c.value.id === gen.id ? Option.none() : c
				)
				const holders = yield* Ref.getAndSet(gen.holders, HashMap.empty())
				yield* Effect.forEach(HashMap.values(holders), (d) => Deferred.succeed(d, reason), {
					discard: true,
				})
				// A close with no lease held loses nothing: not a warning.
				const message = `Lease session ${gen.id} ended (${reason}); ${HashMap.size(holders)} lease(s) lost`
				yield* HashMap.size(holders) > 0
					? Effect.logWarning(message)
					: own
						? Effect.logDebug(message)
						: Effect.logInfo(message)
				// The query interruptible inside this masked region, so the timeout can end it.
				yield* Effect.interruptible(gen.query(`SELECT pg_advisory_unlock_all()`)).pipe(
					Effect.timeout("5 seconds"),
					Effect.ignore
				)
				yield* Scope.close(gen.scope, Exit.void)
				yield* publishKeys
			}).pipe(Effect.uninterruptible)

		const heartbeatOf = (gen: Generation) =>
			Effect.gen(function* () {
				const holders = yield* Ref.get(gen.holders)
				const keys = Arr.fromIterable(HashMap.keys(holders))
				const rows = yield* gen.query(
					`SELECT k AS key FROM unnest($1::text[]) AS k
					 WHERE EXISTS (
						SELECT 1 FROM pg_locks l
						WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.granted
						  AND l.objsubid = 1
						  AND ((l.classid::bigint << 32) | l.objid::bigint) = ${lockIdOf("k")}
					 )`,
					[keys]
				)
				const granted = HashSet.fromIterable(Arr.map(rows, (r) => String(r["key"])))
				// Only keys present when the read began can be judged by it.
				const gone = Arr.filter(keys, (k) => !HashSet.has(granted, k))
				yield* Effect.forEach(
					gone,
					(key) =>
						Effect.flatMap(
							Ref.modify(gen.holders, (h) => [HashMap.get(h, key), HashMap.remove(h, key)]),
							(d) =>
								Option.match(d, {
									onNone: () => Effect.void,
									onSome: (deferred) =>
										Deferred.succeed(
											deferred,
											"lock no longer granted to the shared lease session"
										),
								})
						),
					{ discard: true }
				)
				yield* publishKeys
			}).pipe(
				Effect.timeoutOrElse({
					duration: heartbeatTimeout,
					orElse: () =>
						Effect.fail(
							`heartbeat exceeded ${Duration.format(Duration.fromInputUnsafe(heartbeatTimeout))}`
						),
				}),
				Effect.catchTag("SqlError", (e) => Effect.fail(`heartbeat failed: ${e.message}`)),
				Effect.repeat(Schedule.spaced(heartbeatInterval)),
				// Forked: `end` closes the scope this heartbeat fiber runs in, and a
				// fiber cannot await its own interruption.
				Effect.catch((reason) => Effect.forkDetach(end(gen, reason))),
				Effect.asVoid
			)

		const open = Effect.gen(function* () {
			const id = yield* Ref.updateAndGet(counter, (n) => n + 1)
			const scope = yield* Scope.make()
			const conn = yield* Scope.provide(sql.reserve, scope).pipe(
				Effect.tapError(() => Scope.close(scope, Exit.void))
			)
			const query = (text: string, params: ReadonlyArray<unknown> = []) =>
				conn.execute(text, params, undefined) as Effect.Effect<
					ReadonlyArray<Record<string, unknown>>,
					SqlError.SqlError
				>
			yield* query(KEEPALIVE).pipe(Effect.tapError(() => Scope.close(scope, Exit.void)))
			const gen: Generation = {
				id,
				query,
				scope,
				holders: yield* Ref.make(HashMap.empty<string, Deferred.Deferred<string>>()),
				ended: yield* Deferred.make<string>(),
			}
			// Interruptible: a fiber forked in a masked region inherits the mask,
			// and its scope's close would wait on it for ever.
			yield* Effect.forkIn(Effect.interruptible(heartbeatOf(gen)), scope)
			yield* Ref.set(current, Option.some(gen))
			yield* own
				? Effect.logDebug(`Lease session ${id} opened (one lease's own connection, for its tenure)`)
				: Effect.logInfo(`Lease session ${id} opened (one connection for every projector's lease)`)
			yield* publishKeys
			return gen
		})

		const generation = opening.withPermits(1)(
			Effect.flatMap(Ref.get(current), (gen) =>
				Option.match(gen, { onNone: () => open, onSome: Effect.succeed })
			)
		)

		const tryAcquire = (key: string) =>
			Effect.flatMap(generation, (gen) => Effect.uninterruptible(acquireOn(gen, key)))

		const acquireOn = (gen: Generation, key: string) =>
			Effect.gen(function* () {
				if (HashMap.has(yield* Ref.get(gen.holders), key)) return Option.none<LeaseHandle>()
				const lost = yield* Deferred.make<string>()
				const rows = yield* gen
					.query(TRY_SESSION_LOCK, [key])
					.pipe(Effect.tapError((e) => end(gen, `acquire failed: ${e.message}`)))
				if (rows[0]?.["acquired"] !== true) return Option.none<LeaseHandle>()
				yield* Ref.update(gen.holders, HashMap.set(key, lost))
				yield* publishKeys
				const release = Effect.gen(function* () {
					const mine = yield* Ref.modify(gen.holders, (h) =>
						Option.match(HashMap.get(h, key), {
							onNone: () => [false, h] as const,
							onSome: (d) =>
								d === lost ? ([true, HashMap.remove(h, key)] as const) : ([false, h] as const),
						})
					)
					if (!mine) return
					yield* Effect.interruptible(
						gen.query(SESSION_UNLOCK, [key])
					).pipe(Effect.timeout("5 seconds"), Effect.ignore)
					yield* publishKeys
				})
				return Option.some<LeaseHandle>({
					key,
					lost: Effect.raceFirst(Deferred.await(lost), Deferred.await(gen.ended)),
					release,
				})
			})

		yield* Effect.addFinalizer(() =>
			Effect.flatMap(Ref.get(current), (gen) =>
				Option.match(gen, {
					onNone: () => Effect.void,
					onSome: (g) => end(g, "process shutting down"),
				})
			)
		)

		return {
			tryAcquire,
			held: Effect.flatMap(Ref.get(current), (gen) =>
				Option.match(gen, {
					onNone: () => Effect.succeed(HashSet.empty<string>()),
					onSome: (g) =>
						Effect.map(Ref.get(g.holders), (h) => HashSet.fromIterable(HashMap.keys(h))),
				})
			),
			up: Effect.map(Ref.get(current), Option.isSome),
		}
	})

/** The shared session for the process; built once, closed with the layer's scope. */
export const sessionLayer = (
	options?: LeaseSessionOptions
): Layer.Layer<LeaseSession, never, SqlClient.SqlClient> =>
	Layer.effect(LeaseSession, makeSession(options))

// ============================================================================
// The lease
// ============================================================================

export interface ProjectorLeaseOptions {
	/** How often a standby instance retries the lock. Default 5s. */
	readonly pollInterval?: Duration.Input
	/**
	 * How often the lease's own session proves its keys alive. Default 10s.
	 * A shared {@link LeaseSession} keeps the heartbeat it was built with.
	 */
	readonly heartbeatInterval?: Duration.Input
	/** A heartbeat slower than this counts as a lost lease. Default 5s (own session only, as above). */
	readonly heartbeatTimeout?: Duration.Input
	/** Runs when another instance holds the lease and this one stands by (the runner's page shows it). */
	readonly onStandby?: Effect.Effect<void>
}

/**
 * Runs `body` only while this process holds the Postgres session advisory
 * lock for `leaseKey`, so at most one instance runs a given projector at a
 * time (e.g. during a rolling restart, when old and new pods overlap).
 *
 * Election: `pg_try_advisory_lock` on the lease session's connection, retried
 * every `pollInterval` while another instance holds it. The lock belongs to
 * that session, so a crashed or killed holder releases it without cleanup:
 * there is no lock row that can outlive its owner.
 *
 * Liveness: the session's heartbeat checks that the lock is still granted.
 * If it is not, or the heartbeat fails or stalls, `body` is interrupted and
 * this fails with {@link ProjectorLeaseLostError}.
 *
 * The lock alone is not a safety guarantee: if the holder's lock session
 * dies while the process lives, Postgres frees the lock and a new holder may
 * start before the old one notices. Callers must also fence their writes
 * (the relational projectors do it with an epoch on their checkpoint row).
 */
export const withProjectorLease = <A, E, R>(
	leaseKey: string,
	body: Effect.Effect<A, E, R>,
	options?: ProjectorLeaseOptions
): Effect.Effect<A, E | LeaseLost.ProjectorLeaseLostError | SqlError.SqlError, R | SqlClient.SqlClient> =>
	Effect.flatMap(Effect.serviceOption(LeaseSession), (shared) =>
		Option.isSome(shared)
			? leaseOn(shared.value, leaseKey, body, options)
			: // A session of its own for this tenure, closed with it.
				Effect.acquireUseRelease(
					Scope.make(),
					(scope) =>
						Effect.flatMap(
							Scope.provide(
								makeSession({
									...(options?.heartbeatInterval === undefined
										? {}
										: { heartbeatInterval: options.heartbeatInterval }),
									...(options?.heartbeatTimeout === undefined
										? {}
										: { heartbeatTimeout: options.heartbeatTimeout }),
								}, { own: true }),
								scope
							),
							(own) => leaseOn(own, leaseKey, body, options)
						),
					(scope, exit) => Scope.close(scope, exit)
				)
	)

/** The election, standby and loss of one lease on `session`. */
const leaseOn = <A, E, R>(
	session: Context.Service.Shape<typeof LeaseSession>,
	leaseKey: string,
	body: Effect.Effect<A, E, R>,
	options?: ProjectorLeaseOptions
): Effect.Effect<A, E | LeaseLost.ProjectorLeaseLostError | SqlError.SqlError, R> =>
	Effect.scoped(
		Effect.gen(function* () {
			const pollInterval = options?.pollInterval ?? "5 seconds"
			// One attempt; a granted lock's release is registered in the same
			// uninterruptible region, so it is never orphaned. The sleep between
			// attempts stays interruptible, so a standby shuts down promptly.
			const tryAcquire = Effect.uninterruptible(
				session.tryAcquire(leaseKey).pipe(
					Effect.tap(
						Option.match({
							onNone: () => Effect.void,
							onSome: (handle) => Effect.addFinalizer(() => handle.release),
						})
					)
				)
			)
			const first = yield* tryAcquire
			const handle = Option.isSome(first)
				? first.value
				: yield* Effect.gen(function* () {
						yield* Effect.logInfo(`Lease ${leaseKey} is held by another instance; standing by`)
						if (options?.onStandby !== undefined) yield* options.onStandby
						return yield* tryAcquire.pipe(
							Effect.delay(pollInterval),
							Effect.repeat({ until: Option.isSome }),
							Effect.flatMap(
								Option.match({
									onNone: () =>
										Effect.die(new Error(`lease ${leaseKey}: repeat ended without the lock`)),
									onSome: Effect.succeed,
								})
							)
						)
					})
			yield* Effect.logInfo(`Lease ${leaseKey} acquired`)
			const lost = Effect.flatMap(handle.lost, (reason) =>
				Effect.fail(new LeaseLost.ProjectorLeaseLostError({ leaseKey, reason }))
			)
			return yield* Effect.raceFirst(body, lost)
		})
	).pipe(Effect.annotateLogs("lease.key", leaseKey))

/**
 * {@link withProjectorLease}, looping: whenever the lease is lost (lock
 * session gone, heartbeat failed, or a fenced write), wait and stand by for
 * it again. Any other failure of `body` propagates.
 */
export const runWhileLeased = <A, E, R>(
	leaseKey: string,
	body: Effect.Effect<A, E, R>,
	options?: ProjectorLeaseOptions
): Effect.Effect<A, E | LeaseLost.ProjectorLeaseLostError | SqlError.SqlError, R | SqlClient.SqlClient> =>
	withProjectorLease(leaseKey, body, options).pipe(
		Effect.tapError((e) =>
			LeaseLost.isLeaseLost(e)
				? Effect.logWarning(`Lease ${e.leaseKey} lost (${e.reason}); returning to standby`)
				: Effect.void
		),
		Effect.retry({
			while: LeaseLost.isLeaseLost,
			schedule: Schedule.spaced(options?.pollInterval ?? "5 seconds"),
		})
	)
