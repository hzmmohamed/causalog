/**
 * A command's conflicts (#496, CM-2, ST-6, CM-10, D-3): a conflict that
 * outlives the command's retries is `AppendConflicted { attempts }` at the
 * root, with no sequence numbers; the store's own is `ContextChanged`, in
 * `causalog/store`. Each message names the read that changed. Over the
 * library example (`examples/library`).
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema } from "effect"

import { BookIsAvailable, OpenLoans } from "../../examples/library/commands-lending.js"
import { libraryRegistry } from "../../examples/library/registry.js"
import * as Actor from "../Actor.js"
import * as Commands from "../Commands.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { ErrorCatalogue } from "../ErrorCatalogue.js"
import { EventStore } from "../EventStore.js"
import type { EventIdBrand } from "../GraphNode.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Store from "../store.js"

const { Command, Id } = Model.kit(libraryRegistry)

/** A book and a member. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore.for(libraryRegistry)
	const { ids } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
	)
	return ids
})

/**
 * Another member's loan of `book`, and its return, through the store: it
 * changes the book's `OpenLoans` sources and leaves the book on the shelf,
 * so a retry's requirement holds again and only its append conflicts. The
 * return is dated after its loan: `OpenLoans` folds in `(occurredAt, id)`
 * order, and the two would otherwise tie.
 */
let borrowers = 0
const anotherLoan = (book: EventIdBrand<"BookAdded">) =>
	Effect.flatMap(EventStore.for(libraryRegistry), (store) =>
		Effect.orDie(
			store.append(
				DraftEventChain.create(libraryRegistry)
					.add("member", { tag: "MemberRegistered", payload: { name: `borrower ${(borrowers += 1)}` }, backlinks: {} })
					.add("loan", (ctx) => ({
						tag: "BookLoaned",
						payload: {},
						backlinks: { book, member: ctx.refs.member },
						occurredAt: DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + borrowers * 2_000),
					}))
					.add("return", (ctx) => ({
						tag: "BookReturned",
						payload: {},
						backlinks: { loan: ctx.refs.loan },
						occurredAt: DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + borrowers * 2_000 + 1_000),
					}))
			)
		)
	)

/** `LoanBook`, whose handler lands another loan of the same book on every attempt, as `CommandBuilder.test.ts`'s racing command does. */
const racingLoan = (runs: { count: number }, retryOnConflict?: number) =>
	Command.make("LoanBook", {
		description: "Loans a book while another loan of it races every attempt.",
		offline: false,
		input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
		requires: (input) => [BookIsAvailable.for({ book: input.book })],
		emits: ["BookLoaned"],
		handle: (input, chain) =>
			Effect.gen(function* () {
				runs.count += 1
				yield* anotherLoan(input.book)
				return chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } })
			}),
		...(retryOnConflict === undefined ? {} : { retryOnConflict }),
	})

/** The conflict a racing `LoanBook` fails with, and how many times its handler ran. */
const conflictOf = (retryOnConflict?: number) =>
	Effect.gen(function* () {
		const { book, member } = yield* seed
		const runs = { count: 0 }
		const error = yield* Effect.flip(Commands.run(racingLoan(runs, retryOnConflict), { book, member }))
		return { error, runs: runs.count }
	}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))

describe("A command's conflicts (#496)", () => {
	it.effect.fails("#496: a conflict is AppendConflicted at the root and ContextChanged in the store", () =>
		Effect.gen(function* () {
			// No retries: one attempt. Two retries: three.
			for (const [retries, attempts] of [
				[undefined, 1],
				[2, 3],
			] as const) {
				const { error, runs } = yield* conflictOf(retries)
				expect(error).toMatchObject({ _tag: "AppendConflicted", attempts })
				expect(runs).toBe(attempts)
				expect(Object.keys(error).filter((key) => /sequence/i.test(key))).toEqual([])
			}

			const root = yield* Effect.promise(() => import("../index.js"))
			expect(Object.keys(root)).toContain("AppendConflicted")
			expect(Object.keys(root)).not.toContain("OptimisticLockError")
			expect(Object.keys(root)).not.toContain("ContextChanged")
			expect(Object.keys(Store)).toContain("ContextChanged")
			// @ts-expect-error #496: not built yet
			expect(Schema.isSchema(Store.ContextChanged)).toBe(true)

			// @ts-expect-error #496: not built yet
			expect(ErrorCatalogue.AppendConflicted).toMatchObject({ http: 409, retryable: true })
		})
	)

	it.effect.fails("#496: a conflict says which read changed and to run the command again", () =>
		Effect.gen(function* () {
			const { error } = yield* conflictOf(2)
			expect(error._tag).toBe("AppendConflicted")
			expect(error.message).toContain("LoanBook")
			expect(error.message).toContain("OpenLoans")
			expect(error.message).toContain("run the command again")

			// The store's own path: a context captured under the query's name, changed before the append.
			const changed = yield* Effect.gen(function* () {
				const { book, member } = yield* seed
				const store = yield* EventStore.for(libraryRegistry)
				const context = yield* store.captureContext({ OpenLoans: OpenLoans.sources({ book }) })
				yield* anotherLoan(book)
				return yield* Effect.flip(
					store.append(
						DraftEventChain.create(libraryRegistry).add("loan", {
							tag: "BookLoaned",
							payload: {},
							backlinks: { book, member },
						}),
						{ validatedAgainst: context }
					)
				)
			}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
			expect(changed._tag).toBe("ContextChanged")
			expect(changed.message).toContain("OpenLoans")
		})
	)
})
