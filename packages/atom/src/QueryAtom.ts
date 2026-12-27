/**
 * Query atoms (`docs/architecture/queries.md` §9): a query's live
 * answer as an `effect/reactivity` atom.
 *
 *     const runtime = Atom.runtime(Memory.layer(registry))
 *     const loans = QueryAtom.make(OpenLoans, { book }, { source: "local", runtime })
 *     const remote = QueryAtom.make(OpenLoans, { book }, { source: client })
 *
 * The atom's value is an `AsyncResult` of {@link Value}: the answer, its
 * `frontier`, and on a device store the events authored here that the hub
 * has not acknowledged (`pendingLocal`); while there are any the answer is
 * `provisional`. With `source: "local"` it watches the query with the
 * in-process engine (`Queries.watch`) over the store the runtime provides;
 * with a client (`Api.clientHttp`, `Api.clientInProcess`) it calls the
 * query's `<name>.watch`. After a command atom of the same source succeeds
 * in the same registry, the atom watches again with `{ after: token }`, so
 * its next answer includes that command's events.
 *
 * `make` builds a new atom on each call: keep the atom (or build it with
 * `Atom.family`) where a UI needs the same one twice.
 *
 * @module
 */
import { Context, DateTime, Effect, Option, Stream } from "effect"
import type { Cause } from "effect"
import { Atom } from "effect/reactivity"
import type { AsyncResult } from "effect/reactivity"

import { Queries } from "causalog"
import type { AnswerOf, InputInvalid, StorageFailure, Query } from "causalog"
import type { EventStoreReader, Position, PositionAhead, PositionFromAnotherInstance } from "causalog/store"
import type { LocalTagStats, SyncStatus } from "causalog/sync-ports"
import type { ParamsOf } from "causalog"

import { keyOf, tokenAtom } from "./Source.js"
import type { Client, ClientError, ClientRuntime, ClientWith } from "./Source.js"

/** What a query atom holds once it has an answer. */
export interface Value<A> {
	/** The query's answer. */
	readonly value: A
	/** What the answer includes: every event of the query's sources at or before this store position. */
	readonly frontier: Position
	/**
	 * Events authored on this store that the hub has not acknowledged (pending
	 * or blocked; `SyncStatus.syncProgress`), read with each answer. 0 on a
	 * store without sync ports and through a client.
	 */
	readonly pendingLocal: number
	/**
	 * When this store last synced with the hub. None on a store without sync
	 * ports and through a client; no store records it yet (the sync device
	 * does, from milestone 0.2's sync track).
	 */
	readonly lastSyncedAt: Option.Option<DateTime.Utc>
	/** `pendingLocal > 0`: the answer may still change when the hub admits or rejects this store's events. */
	readonly provisional: boolean
}

/** Any query an atom can watch. */
export type AnyQuery = Query<string, never, unknown, any>

/** The errors of a local query atom: `Queries.watch`'s and the stream's end without an answer. */
export type LocalError =
	| StorageFailure
	| PositionFromAnotherInstance
	| PositionAhead
	| InputInvalid
	| Cause.NoSuchElementError

/** `source: "local"`: the in-process engine, over the store `runtime` provides. */
export interface LocalOptions<ER> {
	readonly source: "local"
	/** The runtime whose layer provides the store (`Atom.runtime(Memory.layer(registry))`, say). */
	readonly runtime: Atom.AtomRuntime<EventStoreReader, ER>
}

/** `source: client`: the client's `<name>.watch`, run in `runtime` when the client needs services. */
export type ClientOptions<C extends Client, N extends string, ER> = {
	/** A client holding the query's `<name>.watch`: one of an `Api` that exposes the query. */
	readonly source: C & ClientWith<`${N}.watch`>
} & ClientRuntime<C, `${N}.watch`, ER>

/**
 * The store's `SyncStatus` port, by its key: the core exports its class as a
 * type only until the sync code has a package of its own, and a
 * service is looked up by its key.
 */
const SyncStatusPort = Context.Service<SyncStatus, SyncStatus["Service"]>("causalog/SyncStatus")

/** The answer as an atom value, with what the store says of sync. */
const withSync = <A>(
	answer: Queries.Answer<A>,
	sync: Option.Option<SyncStatus["Service"]>
): Effect.Effect<Value<A>, StorageFailure> =>
	Option.match(sync, {
		onNone: () => Effect.succeed(valueOf(answer, 0)),
		onSome: (status) =>
			Effect.map(status.syncProgress(), (tags) =>
				valueOf(
					answer,
					tags.reduce((sum: number, tag: LocalTagStats) => sum + tag.pending + tag.blocked, 0)
				)
			),
	})

const valueOf = <A>(answer: Queries.Answer<A>, pendingLocal: number): Value<A> => ({
	value: answer.value,
	frontier: answer.frontier,
	pendingLocal,
	lastSyncedAt: Option.none(),
	provisional: pendingLocal > 0,
})

/**
 * An atom of the query's live answer for `params`: watched with the
 * in-process engine over the runtime's store (`source: "local"`), or through
 * a client's `<name>.watch`.
 */
export function make<Q extends AnyQuery, ER = never>(
	query: Q,
	params: ParamsOf<Q>,
	options: LocalOptions<ER>
): Atom.Atom<AsyncResult.AsyncResult<Value<AnswerOf<Q>>, LocalError | ER>>
export function make<Q extends AnyQuery, C extends Client, ER = never>(
	query: Q,
	params: ParamsOf<Q>,
	options: ClientOptions<C, Q["name"], ER>
): Atom.Atom<
	AsyncResult.AsyncResult<Value<AnswerOf<Q>>, ClientError<C, `${Q["name"]}.watch`> | Cause.NoSuchElementError | ER>
>
export function make(
	query: AnyQuery,
	params: unknown,
	options: { readonly source: "local" | Client; readonly runtime?: Atom.AtomRuntime<any, any> | undefined }
): Atom.Atom<AsyncResult.AsyncResult<Value<unknown>, unknown>> {
	const token = tokenAtom(keyOf(options))
	const answers = (get: Atom.AtomContext): Stream.Stream<Value<unknown>, unknown, any> => {
		const after = Option.getOrUndefined(get(token))
		if (options.source === "local") {
			return Stream.unwrap(
				Effect.map(Effect.serviceOption(SyncStatusPort), (sync) =>
					Queries.watch(query, params as never, after === undefined ? undefined : { after }).pipe(
						Stream.mapEffect((answer) => withSync(answer, sync))
					)
				)
			)
		}
		const watch = options.source[`${query.name}.watch`] as (input: unknown) => Stream.Stream<Queries.Answer<unknown>>
		return Stream.map(
			watch({ params, ...(after === undefined ? {} : { after: after.position }) }),
			(answer) => valueOf(answer, 0)
		)
	}
	return (options.runtime === undefined ? Atom.make(answers) : options.runtime.atom(answers)) as never
}
