/**
 * What the query and command atoms share: the client they may call, and the
 * last commit token per source (a runtime for `Atoms.local`, a client for
 * `Atoms.client`).
 *
 * @module
 */
import { Option } from "effect"
import { Atom } from "effect/reactivity"
import type { Stream } from "effect"
import type { Effect } from "effect"

import type { Queries } from "causalog"

/**
 * A client of an `Api` (`Api.clientHttp` or `Api.clientInProcess` of
 * `@causalog/api`), as the atoms call it: one procedure per exposed command
 * and query, and `<query>.watch` per query.
 *
 * @since 0.1.0
 * @experimental
 */
export type Client = { readonly [procedure: string]: (input: any) => unknown }

/** The `R` a client's procedure `P` needs (the store, for `clientInProcess`). */
export type ClientRequirements<C, P extends string> = C extends {
	readonly [K in P]: (input: any) => Stream.Stream<any, any, infer R> | Effect.Effect<any, any, infer R>
}
	? R
	: never

/** The error a client's procedure `P` fails with. */
export type ClientError<C, P extends string> = C extends {
	readonly [K in P]: (input: any) => Stream.Stream<any, infer E, any> | Effect.Effect<any, infer E, any>
}
	? E
	: never

const tokens = new WeakMap<object, Atom.Writable<Option.Option<Queries.CommitToken>>>()

/**
 * The last commit token a command atom of `key` (its runtime or its client)
 * left, in each registry (an atom's value lives in the registry that reads it).
 */
export const tokenAtom = (key: object): Atom.Writable<Option.Option<Queries.CommitToken>> => {
	let atom = tokens.get(key)
	if (atom === undefined) {
		atom = Atom.keepAlive(Atom.make(Option.none<Queries.CommitToken>()))
		tokens.set(key, atom)
	}
	return atom
}
