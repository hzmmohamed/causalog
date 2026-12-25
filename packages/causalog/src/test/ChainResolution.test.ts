/**
 * #495 (G3c): `ChainExecutionError` split by cause. A chain whose reference names no node it defines is
 * `ChainRefUnresolved`, naming the reference; a payload that does not decode is `DraftPayloadInvalid`, naming the
 * node; a payload with no canonical form is the core's `PayloadNotCanonical`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import { libraryRegistry } from "./libraryFixture.js"

/**
 * A reference to the node named `name`, as `ctx.refs` gives one (`DraftEventChain.ts`'s `NodeRef`), for a name the
 * chain does not define: cast, since the chain's type admits only the names it defines.
 */
const refTo = <Ref>(name: string, tag: string): Ref => ({ _brand: "NodeRef", name, tag }) as unknown as Ref

describe("#495: a chain's failures, by cause", () => {
	it.effect.fails("#495: a chain that does not resolve says which reference, and a bad payload which event", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const failures: Array<{ readonly _tag: string }> = []
			const record = <E extends { readonly _tag: string }>(failure: E): E => {
				failures.push(failure)
				return failure
			}

			// A reference to "missing": the chain defines `member` and `book`, never `missing`.
			const unresolved = yield* store
				.append(
					DraftEventChain.create(libraryRegistry)
						.add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
						.add("book", { tag: "BookAdded", payload: { title: "Metis", isbn: "978-0300078153" }, backlinks: {} })
						.add("loan", (ctx) => ({
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: refTo<typeof ctx.refs.book>("missing", "BookAdded"), member: ctx.refs.member },
						}))
				)
				.pipe(Effect.flip, Effect.map(record))
			expect(unresolved).toMatchObject({ _tag: "ChainRefUnresolved", ref: "missing" })

			const undecodable = yield* store
				.append(
					DraftEventChain.create(libraryRegistry).add("member", {
						tag: "MemberRegistered",
						payload: { name: 42 as unknown as string },
						backlinks: {},
					})
				)
				.pipe(Effect.flip, Effect.map(record))
			expect(undecodable).toMatchObject({ _tag: "DraftPayloadInvalid", node: "member" })

			const notCanonical = yield* store
				.append(
					DraftEventChain.create(libraryRegistry).add("member", {
						tag: "MemberRegistered",
						payload: { name: "Jose\u0301" },
						backlinks: {},
					})
				)
				.pipe(Effect.flip, Effect.map(record))
			expect(notCanonical).toMatchObject({ _tag: "PayloadNotCanonical", reason: "not NFC" })

			expect(failures.map((failure) => failure._tag)).not.toContain("ChainExecutionError")
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})
