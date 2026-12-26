/**
 * #495 (G3c, carried from G3a #520): the memory store's error channel. A payload predicate that throws is a
 * defect of its own (`PredicateThrew`), and a backlink migration that fails is told by its own tag
 * (`BacklinkMigrationThrew`, `BacklinkMigrationAnswerRejected`), never folded into `StorageRejected`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Stream } from "effect"

import type { Layer } from "effect"

import { EventStore } from "../EventStore.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { Memory } from "../memory.js"
import { SyncInbox } from "../SyncPorts.js"
import { BOOK, libraryRegistry, MARY, seedLibrary } from "./libraryFixture.js"
import * as Evolution from "./registryEvolutionFixtures.js"

/** A filter whose predicate json-logic throws on: built past `makeLineageEventFilter`, which refuses it, as FilterMatch.test.ts does. */
const throwingFilter = {
	...makeLineageEventFilter(libraryRegistry, "MemberRegistered", {}),
	payloadPredicate: { nonsense: [1] } as never,
}

/** The query's exit, its stream run to the end. */
const queryExit = Effect.gen(function* () {
	const store = yield* EventStore
	yield* seedLibrary
	return yield* Effect.exit(Effect.flatMap(store.query(throwingFilter), Stream.runCollect))
})

/** Whether `exit` died with a `PredicateThrew` and its cause holds no `StorageRejected`. */
const diesWithPredicateThrew = (exit: Exit.Exit<unknown, unknown>) => {
	expect(Exit.isFailure(exit)).toBe(true)
	if (Exit.isFailure(exit)) {
		expect(Cause.hasFails(exit.cause)).toBe(false)
		expect(exit.cause.reasons.filter(Cause.isDieReason).map((reason) => (reason.defect as { _tag?: unknown })._tag)).toContain(
			"PredicateThrew"
		)
		expect(Cause.pretty(exit.cause)).not.toContain("StorageRejected")
	}
}

/**
 * `@causalog/kv`, from its source. The core does not depend on it, and its tsconfig holds only its own files, so
 * the KV store is loaded by path when the test runs; the shape below is the part of its entry the test uses.
 */
interface KvEntry {
	readonly Kv: {
		readonly layer: (registry: typeof libraryRegistry, options: { readonly store: unknown }) => Layer.Layer<EventStore>
	}
	readonly ListenableKeyValueStore: { readonly memory: () => unknown }
}
const kvSource = new URL("../../../kv/src/index.ts", import.meta.url).href
const loadKv = Effect.promise(() => import(/* @vite-ignore */ kvSource) as Promise<KvEntry>)

const BOOK2 = { title: "The Death and Life of Great American Cities", isbn: "978-0679741954" }

/** Events as a build before `BookReturned` gained `book` stored them: a return names its loan alone. */
const book = Evolution.stored("BookAdded", BOOK, {})
const book2 = Evolution.stored("BookAdded", BOOK2, {})
const member = Evolution.stored("MemberRegistered", MARY, {})
const loan = Evolution.stored("BookLoaned", {}, { book: book.id, member: member.id })
const returned = Evolution.stored("BookReturned", {}, { loan: loan.id })

/** `getById` of the old return, over a registry whose added `book` backlink is derived by `migrate`: its failure. */
const migrationFailure = (migrate: () => Effect.Effect<unknown, unknown>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const inbox = yield* SyncInbox
		yield* Effect.forEach([book, book2, member, loan, returned], (event) => inbox.insertReplicatedEvent(event), {
			discard: true,
		})
		return yield* store.getById(returned.id, "BookReturned").pipe(Effect.flip)
	}).pipe(
		Effect.provide(
			Memory.layer(
				libraryRegistry.addBacklink("BookReturned", {
					key: "book",
					target: "BookAdded",
					required: true,
					migrate: migrate as never,
				})
			)
		)
	)

describe("#495: the memory store's error channel", () => {
	it.effect.fails("#495: the memory store dies on a throwing predicate and fails a migration by its own tag", () =>
		Effect.gen(function* () {
			diesWithPredicateThrew(yield* queryExit.pipe(Effect.provide(Memory.layer(libraryRegistry))))

			const where = { eventId: returned.id, tag: "BookReturned", key: "book" }
			const threw = yield* migrationFailure(() => Effect.fail("no"))
			expect(threw).toMatchObject({ _tag: "BacklinkMigrationThrew", ...where })
			const notAnId = yield* migrationFailure(() => Effect.succeed("not-an-id"))
			expect(notAnId).toMatchObject({ _tag: "BacklinkMigrationAnswerRejected", ...where, reason: "notAnId" })
			// A stored book, but not one in the return's causal past.
			const outside = yield* migrationFailure(() => Effect.succeed(book2.id))
			expect(outside).toMatchObject({ _tag: "BacklinkMigrationAnswerRejected", ...where, reason: "outsideCausalPast" })
			for (const failure of [threw, notAnId, outside]) {
				expect((failure as { _tag: string })._tag).not.toBe("StorageRejected")
				expect(JSON.stringify(failure)).not.toContain("StorageRejected")
			}

			// Second set: a KV store wraps the same predicate the same way.
			const { Kv, ListenableKeyValueStore } = yield* loadKv
			diesWithPredicateThrew(
				yield* queryExit.pipe(Effect.provide(Kv.layer(libraryRegistry, { store: ListenableKeyValueStore.memory() })))
			)
		})
	)
})
