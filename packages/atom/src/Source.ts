/**
 * What the query and command atoms share: the sources they read and write
 * through, and the last commit token per source.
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
 */
export type Client = { readonly [procedure: string]: (input: any) => unknown }

/**
 * A client holding procedure `P`: what an atom's `source` must be. A client of
 * an `Api` (`Api.Client<typeof api>`) holds only what the `Api` exposes, so an
 * atom over a query or command it does not expose is a type error.
 */
export type ClientWith<P extends string> = { readonly [K in P]: (input: any) => unknown }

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

/**
 * The runtime a client's calls run in: required when they need services
 * (`clientInProcess` needs the store), optional when they need none
 * (`clientHttp`).
 */
export type ClientRuntime<C, P extends string, ER> = [ClientRequirements<C, P>] extends [never]
	? { readonly runtime?: Atom.AtomRuntime<never, ER> | undefined }
	: { readonly runtime: Atom.AtomRuntime<ClientRequirements<C, P>, ER> }

/**
 * Where an atom reads and writes: `"local"` (the in-process engine, over the
 * store its `runtime` provides) or a client. The token a command leaves is
 * kept per source: the runtime for `"local"`, the client object otherwise.
 */
export const keyOf = (options: { readonly source: "local" | Client; readonly runtime?: unknown }): object =>
	options.source === "local" ? (options.runtime as object) : options.source

const tokens = new WeakMap<object, Atom.Writable<Option.Option<Queries.CommitToken>>>()

/**
 * The last commit token a command atom of `key`'s source left, in each
 * registry (an atom's value lives in the registry that reads it).
 */
export const tokenAtom = (key: object): Atom.Writable<Option.Option<Queries.CommitToken>> => {
	let atom = tokens.get(key)
	if (atom === undefined) {
		atom = Atom.keepAlive(Atom.make(Option.none<Queries.CommitToken>()))
		tokens.set(key, atom)
	}
	return atom
}
