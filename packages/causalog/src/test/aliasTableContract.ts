/**
 * The alias table (`AliasTable`, RW02 second half), as every store keeps it: a
 * rewrite swapped in answers its old ids (`getById(old)` is the new event with
 * `aliasOf: old`), names itself in the store's layout record, keeps each
 * event's sync state under its new id, follows two rewrites in a row, is
 * idempotent by its id, and, for a store that outlives its process, is still
 * there when the store is opened again.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema as S, Stream } from "effect"

import { AliasTable } from "../AliasTable.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { tag as tagFilter } from "../Filter.js"
import * as Registry from "../Registry.js"
import * as Rewrite from "../Rewrite.js"
import { SyncQueue } from "../SyncPorts.js"

import type { Context } from "effect"
import type { SyncedStoreServices } from "../StoreCapabilities.js"

export const aliasRegistry = Registry.define({
	Notes: {
		ProjectOpened: { payload: { name: S.String }, oneFactPer: ["name"], authoring: "device" },
		AuthorJoined: { payload: { name: S.String }, oneFactPer: ["name"], authoring: "device" },
		NoteWritten: {
			payload: { text: S.String },
			backlinks: { project: "ProjectOpened", by: Registry.optional("AuthorJoined") },
			oneFactPer: ["text"],
			authoring: "device",
		},
		NoteCommented: { payload: { text: S.String }, backlinks: { note: "NoteWritten" }, oneFactPer: ["text"], authoring: "device" },
	},
})

/** Drops `by` from every note that has it: a mid-history change, so its comment's id changes too. */
export const dropAuthor = Rewrite.transform("DropNoteAuthor", {
	registry: aliasRegistry,
	tags: ["NoteWritten"],
	map: (event) => {
		if (event.backlinks.by === undefined) return undefined
		const { by: _, ...rest } = event.backlinks
		return { backlinks: rest }
	},
})

/** Upper-cases every comment: run after {@link dropAuthor}, it changes `c1`'s id a second time. */
export const shoutComments = Rewrite.transform("ShoutComments", {
	registry: aliasRegistry,
	tags: ["NoteCommented"],
	map: (event) => ({ payload: { text: event.payload.text.toUpperCase() } }),
})

/** A project, an author, a note by the author with a comment, a note by nobody. */
export const seedNotes = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(aliasRegistry)
			.add("project", { tag: "ProjectOpened", payload: { name: "Bridge" }, backlinks: {} })
			.add("author", { tag: "AuthorJoined", payload: { name: "Ada" }, backlinks: {} })
			.add("n1", (ctx) => ({
				tag: "NoteWritten",
				payload: { text: "cables" },
				backlinks: { project: ctx.refs.project, by: ctx.refs.author },
			}))
			.add("c1", (ctx) => ({ tag: "NoteCommented", payload: { text: "agreed" }, backlinks: { note: ctx.refs.n1 } }))
			.add("n2", (ctx) => ({ tag: "NoteWritten", payload: { text: "piers" }, backlinks: { project: ctx.refs.project } }))
	)
	return ids
})

type StoreLayer = Layer.Layer<SyncedStoreServices, unknown>

export interface AliasTableContractOptions {
	/** A store layer over a fresh backing, of {@link aliasRegistry}, keeping a sync queue; called once per test. */
	readonly fresh: () => StoreLayer
	/** Two layers over one durable backing, for a store that outlives its process. */
	readonly reopened?: () => readonly [StoreLayer, StoreLayer]
}

const pendingIds = (origin = "phone") =>
	Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains(origin)).pipe(
		Effect.map((chains) => chains.flatMap((chain) => chain.events.map((event) => event.id as string)).sort())
	)

export const aliasTableContract = (name: string, options: AliasTableContractOptions): void => {
	describe(`${name}: the alias table (RW02)`, () => {
		it.effect("a swapped rewrite answers its old ids with aliasOf, and names itself in the layout record", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* Layer.build(options.fresh())
					const ids = yield* Effect.provide(seedNotes, store)
					const plan = yield* Rewrite.plan(store, dropAuthor)
					const swapped = yield* Rewrite.swap(store, plan, { id: "rewrite-1", appliedAt: 1_000 })
					expect(swapped).toMatchObject({ applied: true, inserted: 2, removed: 2 })
					expect(swapped.record).toEqual({ id: "rewrite-1", transform: "DropNoteAuthor", appliedAt: 1_000, aliases: 2 })

					yield* Effect.gen(function* () {
						const events = yield* EventStore
						const aliases = yield* AliasTable
						const newNote = plan.aliases.get(ids.n1)!
						const newComment = plan.aliases.get(ids.c1)!

						const note = yield* events.getById(ids.n1)
						expect(note.id).toBe(newNote)
						expect(note.aliasOf).toBe(ids.n1)
						expect(Object.keys(note.backlinks).sort()).toEqual(["project"])
						const comment = yield* events.getById(ids.c1, "NoteCommented")
						expect(comment).toMatchObject({ id: newComment, aliasOf: ids.c1, payload: { text: "agreed" } })
						expect(comment.backlinks.note).toBe(newNote)

						// The new ids answer as themselves; an unchanged id has no alias.
						expect((yield* events.getById(newNote)).aliasOf).toBeUndefined()
						expect((yield* events.getById(ids.n2)).aliasOf).toBeUndefined()
						// A wrong expected tag is still refused, naming the id asked for.
						const mismatch = yield* Effect.flip(events.getById(ids.n1, "NoteCommented"))
						expect(mismatch).toMatchObject({ _tag: "EventTagMismatchError", id: ids.n1 })
						// An id no rewrite knows is still not found.
						expect((yield* Effect.flip(events.getById("bafkreinotheld")))._tag).toBe("EventNotFoundError")

						// The old events are gone, the new ones held once.
						const all = yield* Effect.flatMap(
							events.query(tagFilter(aliasRegistry, ["ProjectOpened", "AuthorJoined", "NoteWritten", "NoteCommented"]), {
								decode: false,
							}),
							(stream) => Effect.map(Stream.runCollect(stream), (chunk) => [...chunk].map((e) => e.id as string).sort())
						)
						expect(all).toEqual([ids.project, ids.author, newNote, newComment, ids.n2].sort())

						expect(yield* aliases.rewrites()).toEqual([swapped.record])
						expect(Option.getOrThrow(yield* aliases.resolve(ids.c1))).toBe(newComment)
						expect(Option.isNone(yield* aliases.resolve(ids.n2))).toBe(true)
						expect([...(yield* aliases.aliasesOf("rewrite-1"))].sort()).toEqual(
							[
								[ids.n1, newNote],
								[ids.c1, newComment],
							].sort()
						)
						expect(yield* aliases.aliasesOf("rewrite-unknown")).toEqual([])

						// The same rewrite again changes nothing.
						const again = yield* Rewrite.swap(store, plan, { id: "rewrite-1", appliedAt: 2_000 })
						expect(again).toMatchObject({ applied: false, inserted: 0, removed: 0, record: swapped.record })
					}).pipe(Effect.provide(store))
				})
			)
		)

		it.effect("each new event keeps the sync state of the event it replaces", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* Layer.build(options.fresh())
					const ids = yield* Effect.provide(seedNotes, store)
					// Everything but the comment reached the hub; the comment is still pending.
					yield* Effect.flatMap(SyncQueue, (queue) =>
						queue.recordSyncOutcome([ids.project, ids.author, ids.n1, ids.n2], { _tag: "Synced" })
					).pipe(Effect.provide(store))
					expect(yield* Effect.provide(pendingIds(), store)).toEqual([ids.c1])

					const plan = yield* Rewrite.plan(store, dropAuthor)
					yield* Rewrite.swap(store, plan, { id: "rewrite-1" })
					// The comment is pending under its new id, the note synced under its.
					expect(yield* Effect.provide(pendingIds(), store)).toEqual([plan.aliases.get(ids.c1)!])
				})
			)
		)

		it.effect("an id two rewrites changed resolves through both", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* Layer.build(options.fresh())
					const ids = yield* Effect.provide(seedNotes, store)
					const first = yield* Rewrite.plan(store, dropAuthor)
					yield* Rewrite.swap(store, first, { id: "rewrite-1", appliedAt: 1 })
					const second = yield* Rewrite.plan(store, shoutComments)
					yield* Rewrite.swap(store, second, { id: "rewrite-2", appliedAt: 2 })
					const latest = second.aliases.get(first.aliases.get(ids.c1)!)!

					yield* Effect.gen(function* () {
						const comment = yield* (yield* EventStore).getById(ids.c1)
						expect(comment).toMatchObject({ id: latest, aliasOf: ids.c1, payload: { text: "AGREED" } })
						const rewrites = yield* (yield* AliasTable).rewrites()
						expect(rewrites.map((r) => [r.id, r.transform])).toEqual([
							["rewrite-1", "DropNoteAuthor"],
							["rewrite-2", "ShoutComments"],
						])
					}).pipe(Effect.provide(store))
				})
			)
		)

		const reopened = options.reopened
		if (reopened !== undefined) {
			it.effect("the aliases and the rewrite's record outlive the process", () =>
				Effect.gen(function* () {
					const [first, second] = reopened()
					const { ids, plan } = yield* Effect.scoped(
						Effect.gen(function* () {
							const store: Context.Context<SyncedStoreServices> = yield* Layer.build(first)
							const ids = yield* Effect.provide(seedNotes, store)
							const plan = yield* Rewrite.plan(store, dropAuthor)
							yield* Rewrite.swap(store, plan, { id: "rewrite-1", appliedAt: 7 })
							return { ids, plan }
						})
					)
					yield* Effect.scoped(
						Effect.gen(function* () {
							const store = yield* Layer.build(second)
							yield* Effect.gen(function* () {
								const note = yield* (yield* EventStore).getById(ids.n1)
								expect(note).toMatchObject({ id: plan.aliases.get(ids.n1), aliasOf: ids.n1 })
								expect(yield* (yield* AliasTable).rewrites()).toEqual([
									{ id: "rewrite-1", transform: "DropNoteAuthor", appliedAt: 7, aliases: 2 },
								])
							}).pipe(Effect.provide(store))
						})
					)
				})
			)
		}
	})
}
