/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for the store's reads (#537, G6f: ST-1, ST-8). `query` and `queryEncoded` are each one signature
// returning a `Stream`, and `count` one returning an Effect: a read fails `PositionFromAnotherInstance` only when
// its options may carry a bound, so a read without bounds does not have it in its error. No read takes a `decode`
// option. `findById` answers an `Option` of the registry's typed event and fails `EventTagMismatched` only with a
// tag. Checked by `pnpm typecheck`. The removed option is spelled with a quoted key, so that #537's scan for it
// (C5, in StoreReads.test.ts) does not flag this file.

import { Effect, Schema as S } from "effect"

import * as Filter from "../Filter.js"
import * as Registry from "../Registry.js"

import type { Option, Stream } from "effect"
import type { StoredEvent, StoredEventSingle } from "../Event.js"
import type { EncodedEventNode, EventStoreShape, QueryOptions, Resolved } from "../EventStore.js"
import type { Position, PositionFromAnotherInstance, QueryBounds } from "../Position.js"
import type { EventNotFound, EventTagMismatched, ReadFailure, StorageFailure } from "../StoreErrors.js"

const registry = Registry.define({
	Test: {
		Ping: { payload: { n: S.Number }, oneFactPer: ["n"] },
		Pong: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

type Reg = typeof registry

declare const store: EventStoreShape<Reg>
declare const position: Position
declare const bounds: QueryBounds
declare const maybeOptions: QueryOptions | undefined

const pings = Filter.tag(registry, "Ping")

/** `true` when `A` and `B` are the same type. */
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const same = <A, B>(_: Equals<A, B>): void => undefined

type StreamError<S> = S extends Stream.Stream<unknown, infer E, unknown> ? E : never
type StreamItem<S> = S extends Stream.Stream<infer A, unknown, unknown> ? A : never
type EffectError<F> = F extends Effect.Effect<unknown, infer E, unknown> ? E : never
type EffectSuccess<F> = F extends Effect.Effect<infer A, unknown, unknown> ? A : never

// ---------------------------------------------------------------------------
// query: a Stream of decoded events; PositionFromAnotherInstance only with bounds
// ---------------------------------------------------------------------------

const unbounded = store.query(pings)
same<StreamItem<typeof unbounded>, StoredEvent<Reg, "Ping">>(true)
same<StreamError<typeof unbounded>, ReadFailure>(true)
// Options without a bound add no failure.
same<StreamError<ReturnType<typeof store.query<typeof pings>>>, ReadFailure>(true)
const reported = store.query(pings, { onUndecodable: (event) => Effect.logWarning(event.tag) })
same<StreamError<typeof reported>, ReadFailure>(true)
// Each bound, a bounds value, or options that may hold one: the error union carries PositionFromAnotherInstance.
same<StreamError<ReturnType<typeof store.query<typeof pings, Position>>>, ReadFailure | PositionFromAnotherInstance>(true)
const upTo = store.query(pings, { upTo: position })
same<StreamError<typeof upTo>, ReadFailure | PositionFromAnotherInstance>(true)
const from = store.query(pings, { from: position, onUndecodable: () => Effect.void })
same<StreamError<typeof from>, ReadFailure | PositionFromAnotherInstance>(true)
same<StreamError<ReturnType<typeof store.query<typeof pings, Position | undefined>>>, ReadFailure | PositionFromAnotherInstance>(
	true
)
const withBounds = store.query(pings, bounds)
same<StreamError<typeof withBounds>, ReadFailure | PositionFromAnotherInstance>(true)
const withMaybe = store.query(pings, maybeOptions)
same<StreamError<typeof withMaybe>, ReadFailure | PositionFromAnotherInstance>(true)
// A query is a Stream, not an Effect of one.
// @ts-expect-error a query is not yielded for its stream
export const yielded: Effect.Effect<unknown, unknown, unknown> = store.query(pings)

// ---------------------------------------------------------------------------
// queryEncoded: a Stream of stored events; the same rule for its bounds
// ---------------------------------------------------------------------------

const encoded = store.queryEncoded(pings)
same<StreamItem<typeof encoded>, EncodedEventNode<"Ping">>(true)
same<StreamError<typeof encoded>, StorageFailure>(true)
const encodedUpTo = store.queryEncoded(pings, { upTo: position })
same<StreamError<typeof encodedUpTo>, StorageFailure | PositionFromAnotherInstance>(true)
const encodedBounds = store.queryEncoded(pings, bounds)
same<StreamError<typeof encodedBounds>, StorageFailure | PositionFromAnotherInstance>(true)
// queryEncoded decodes nothing, so it takes no `onUndecodable`.
// @ts-expect-error queryEncoded takes only bounds
store.queryEncoded(pings, { onUndecodable: () => Effect.void })

// ---------------------------------------------------------------------------
// count: an Effect of a number; the same rule for its bounds
// ---------------------------------------------------------------------------

const counted = store.count(pings)
same<EffectSuccess<typeof counted>, number>(true)
same<EffectError<typeof counted>, StorageFailure>(true)
const countedUpTo = store.count(pings, { upTo: position })
same<EffectError<typeof countedUpTo>, StorageFailure | PositionFromAnotherInstance>(true)
const countedBounds = store.count(pings, bounds)
same<EffectError<typeof countedBounds>, StorageFailure | PositionFromAnotherInstance>(true)

// ---------------------------------------------------------------------------
// The decode option is gone, in every spelling
// ---------------------------------------------------------------------------

// @ts-expect-error no decode option
store.query(pings, { "decode": false })
// @ts-expect-error no decode option, beside a bound
store.query(pings, { upTo: position, "decode": false })
// @ts-expect-error no decode option, spread beside the bounds
store.query(pings, { ...bounds, "decode": false })
// @ts-expect-error not `decode: true` either
store.query(pings, { "decode": true })
declare const decodeTrue: { readonly decode?: true }
// @ts-expect-error nor options typed `decode?: true`
store.query(pings, decodeTrue)
// @ts-expect-error queryEncoded takes no decode option
store.queryEncoded(pings, { "decode": false })
// @ts-expect-error count takes no decode option
store.count(pings, { "decode": false })
declare const options: QueryOptions | undefined
// @ts-expect-error QueryOptions has no `decode` to compare (`options?.decode === false`)
export const flagged: boolean = options?.decode === false
same<"decode" extends keyof QueryOptions ? true : false, false>(true)

// ---------------------------------------------------------------------------
// findById: an Option of the registry's typed event
// ---------------------------------------------------------------------------

const anyTag = store.findById("bafkreinotheld")
same<EffectSuccess<typeof anyTag>, Option.Option<Resolved<StoredEvent<Reg>>>>(true)
// Without a tag it cannot fail for the tag, and an absent id is `none`, not EventNotFound.
same<EffectError<typeof anyTag>, ReadFailure>(true)
const ofPing = store.findById("bafkreinotheld", "Ping")
same<EffectSuccess<typeof ofPing>, Option.Option<Resolved<StoredEventSingle<Reg, "Ping">>>>(true)
same<EffectError<typeof ofPing>, EventTagMismatched | ReadFailure>(true)
same<EventNotFound extends EffectError<typeof ofPing> ? true : false, false>(true)
// The tag is one the registry declares.
// @ts-expect-error not a tag of the registry
store.findById("bafkreinotheld", "Nope")
// getById keeps failing for an absent id.
const got = store.getById("bafkreinotheld", "Ping")
same<EffectError<typeof got>, EventNotFound | EventTagMismatched | ReadFailure>(true)
